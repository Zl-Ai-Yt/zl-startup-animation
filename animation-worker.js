'use strict';
// Keep the original stroke geometry and both original rendering resolutions.
// Present the completed outline and moving fragments together: independently
// presented DOM layers can expose a moving gap when their clocks miss a frame.
let canvas,
  frameSink,
  compositionSurface,
  outputCtx,
  motionSurface,
  ctx,
  motionWidth = 1,
  motionHeight = 1,
  outline,
  scaleX = 1,
  scaleY = 1,
  pixel = 1,
  classes = [],
  groups = [],
  radius = 0;
let lastProgress = 0,
  lastDrift = 0,
  frameReady = false,
  frame = 0,
  generation = 0,
  absoluteStart = 0;
// Per-frame log of a run (timeline ms, gap ms, draw ms per frame): 24 KB, kept always and
// posted once when the run ends, so a real launch can show where frames were late.
const logLimit = 2048,
  frameLog = new Float32Array(3 * logLimit);
let logged = 0,
  frameCount = 0,
  lastFrame = 0,
  maxGap = 0,
  maxDraw = 0,
  drawTotal = 0,
  slow20 = 0,
  slow33 = 0,
  warmed = false;
// Scattered fragments as ready-made paths in device pixels (see drawMoving).
const flights = typeof Path2D === 'function';
let flightX = 0,
  flightY = 0;
// Geometry shared with the opening's main-thread fallback (contour-geometry.js). The
// injected worker source carries it in front of this file; started from its own file
// (the preview page) the worker loads it next to itself.
if (typeof ZLPreludeWindowsContourGeometry === 'undefined') importScripts('contour-geometry.js');
const { clamp, smooth, pathLength, fragmentSpan, splitPath, sortFragments, strokeMoving } =
  ZLPreludeWindowsContourGeometry;
// ---- GPU path ---------------------------------------------------------------------
// A scene can contain thousands of moving fragments during the opening.
// Stroking them separately on a 2D canvas can exceed the frame budget
// on a high-refresh display. The GPU path draws a quad instance for
// each segment of a fragment. The vertex shader reads the transform
// and vertex selection for each fragment from a small lookup table.
// Each entry holds position, rotation, size and the active vertex set.
// The fragment shader draws a capsule per segment. Its distance field gives
// the same round pen and round joins with a one-pixel antialiasing ramp, in device
// pixels, at the display's own resolution (no 4.2 MP limit). A frame is then one draw
// call per pen class instead of thousands of strokes. Coverage is combined with MAX
// inside a class, so a fragment's own joints never add up, and the classes are then
// laid over the revealed outline in their original order. The 2D path further down
// stays as the fallback (no WebGL 2, a lost context, or renderer: '2d').
const stateWidth = 1024;
// Width of the antialiasing ramp across a pen's edge, in pixels. One pixel would be the
// plain area average; the 2D strokes this replaces (4x multisampled on desktop GPUs) have
// crisper cores than that, and 0.8 matches their share of fully covered pixels while the
// edge still moves continuously. Measured on the real contours, frame against frame:
// total line coverage is 100-104 % of the 2D strokes at every stage, never less, and
// the finished outline is identical pixel for pixel.
const edgeRamp = '0.8';
let gpu = null,
  gpuWanted = true,
  gpuFailure = null;
function penColor(text) {
  let match = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(text);
  if (match) return [match[1] / 255, match[2] / 255, match[3] / 255];
  match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(text);
  return match ? [1, 2, 3].map(i => parseInt(match[i], 16) / 255) : null;
}
const capsuleVertex = `#version 300 es
precision highp float;
precision highp sampler2D;
layout(location=0) in vec4 seg;
layout(location=1) in vec2 info;
uniform sampler2D state;
uniform vec2 scale, viewport;
uniform float halfWidth;
flat out vec4 ends;
void main() {
  int i = int(info.x) * 2;
  ivec2 at = ivec2(i % ${stateWidth}, i / ${stateWidth});
  vec4 a = texelFetch(state, at, 0);
  float shown = texelFetch(state, at + ivec2(1, 0), 0).x;
  ends = vec4(0.0);
  if (abs(shown - info.y) > 0.5) { gl_Position = vec4(2.0, 2.0, 0.0, 1.0); return; }
  vec2 p0 = (a.xy + vec2(seg.x * a.z - seg.y * a.w, seg.x * a.w + seg.y * a.z)) * scale;
  vec2 p1 = (a.xy + vec2(seg.z * a.z - seg.w * a.w, seg.z * a.w + seg.w * a.z)) * scale;
  vec2 d = p1 - p0;
  float len = length(d);
  vec2 t = len > 1e-5 ? d / len : vec2(1.0, 0.0);
  vec2 n = vec2(-t.y, t.x);
  float r = halfWidth + 1.0;
  float u = float(gl_VertexID & 1), v = float(gl_VertexID >> 1) * 2.0 - 1.0;
  vec2 p = mix(p0 - t * r, p1 + t * r, u) + n * (r * v);
  ends = vec4(p0, p1);
  gl_Position = vec4(p.x / viewport.x * 2.0 - 1.0, 1.0 - p.y / viewport.y * 2.0, 0.0, 1.0);
}`;
const capsuleFragment = `#version 300 es
precision highp float;
uniform vec2 viewport;
uniform float halfWidth;
flat in vec4 ends;
out vec4 color;
void main() {
  vec2 p = vec2(gl_FragCoord.x, viewport.y - gl_FragCoord.y);
  vec2 pa = p - ends.xy, ba = ends.zw - ends.xy;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-10), 0.0, 1.0);
  color = vec4(clamp((halfWidth - length(pa - ba * h)) / ${edgeRamp} + 0.5, 0.0, 1.0));
}`;
const composeVertex = `#version 300 es
void main() {
  gl_Position = vec4(float((gl_VertexID << 1) & 2) * 2.0 - 1.0, float(gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0);
}`;
const composeFragment = `#version 300 es
precision highp float;
uniform sampler2D coverage, outline;
uniform vec3 pen[4];
uniform vec2 viewport;
uniform float edge, moving;
out vec4 color;
void main() {
  vec4 c = vec4(0.0);
  float reveal = clamp(edge - floor(gl_FragCoord.x), 0.0, 1.0);
  if (reveal > 0.0)
    c = texture(outline, vec2(gl_FragCoord.x / viewport.x, 1.0 - gl_FragCoord.y / viewport.y)) * reveal;
  if (moving > 0.0) {
    vec4 k = texelFetch(coverage, ivec2(gl_FragCoord.xy), 0);
    c = vec4(pen[0], 1.0) * k.r + c * (1.0 - k.r);
    c = vec4(pen[1], 1.0) * k.g + c * (1.0 - k.g);
    c = vec4(pen[2], 1.0) * k.b + c * (1.0 - k.b);
    c = vec4(pen[3], 1.0) * k.a + c * (1.0 - k.a);
  }
  color = c;
}`;
function createGpu() {
  if (!gpuWanted || !canvas || !classes.length || classes.length > 4) return null;
  const pens = classes.map(item => penColor(item.color));
  if (pens.some(pen => !pen)) return null;
  const surface = new OffscreenCanvas(canvas.width, canvas.height);
  const gl = surface.getContext('webgl2', {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    // A software rasterizer would be slower than the 2D strokes: leave those in place.
    failIfMajorPerformanceCaveat: true
  });
  if (!gl) return null;
  const release = () => gl.getExtension('WEBGL_lose_context')?.loseContext();
  try {
    const shader = (type, source) => {
      const item = gl.createShader(type);
      gl.shaderSource(item, source);
      gl.compileShader(item);
      if (!gl.getShaderParameter(item, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(item) || 'shader');
      return item;
    };
    const program = (vertex, fragment) => {
      const p = gl.createProgram(),
        u = {};
      gl.attachShader(p, shader(gl.VERTEX_SHADER, vertex));
      gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fragment));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'program');
      for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
        const name = gl.getActiveUniform(p, i).name;
        u[name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, name);
      }
      return { p, u };
    };
    const capsule = program(capsuleVertex, capsuleFragment),
      compose = program(composeVertex, composeFragment);
    // One instance per segment: its two ends in the fragment's own coordinates, the
    // fragment's table index, and the vertex set it belongs to (0 coarse, 1 exact).
    let count = 0,
      segments = 0;
    for (const group of groups)
      for (const fragment of group) {
        fragment.index = count++;
        segments += fragment.coarse.length + fragment.points.length - 2;
      }
    const data = new Float32Array(segments * 6),
      ranges = [];
    let o = 0;
    for (const group of groups) {
      const start = o / 6;
      for (const fragment of group)
        for (let set = 0; set < 2; set++) {
          const shape = set ? fragment.points : fragment.coarse;
          for (let i = 1; i < shape.length; i++) {
            data[o++] = shape[i - 1][0];
            data[o++] = shape[i - 1][1];
            data[o++] = shape[i][0];
            data[o++] = shape[i][1];
            data[o++] = fragment.index;
            data[o++] = set;
          }
        }
      ranges.push([start, o / 6 - start]);
    }
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const arrays = ranges.map(([start]) => {
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, start * 24);
      gl.vertexAttribDivisor(0, 1);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, start * 24 + 16);
      gl.vertexAttribDivisor(1, 1);
      return vao;
    });
    const plain = gl.createVertexArray();
    const texture = filter => {
      const item = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, item);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return item;
    };
    // Per fragment two texels: (x, y, cos * size, sin * size) and (vertex set shown, or -1).
    const rows = Math.max(1, Math.ceil((count * 2) / stateWidth)),
      state = new Float32Array(stateWidth * rows * 4),
      stateTexture = texture(gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, stateWidth, rows, 0, gl.RGBA, gl.FLOAT, null);
    const outlineTexture = texture(gl.LINEAR),
      target = gl.createFramebuffer(),
      penValues = new Float32Array(12);
    pens.forEach((pen, i) => penValues.set(pen, i * 3));
    let coverage = null,
      outlined = false;
    function size(width, height) {
      if (surface.width !== width) surface.width = width;
      if (surface.height !== height) surface.height = height;
      if (coverage) gl.deleteTexture(coverage);
      coverage = texture(gl.NEAREST);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, coverage, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('coverage target');
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    size(surface.width, surface.height);
    // The same decisions as drawMoving, written into the table instead of into paths.
    function fill(p, drift) {
      const front = p * 1.5 - 0.25,
        threshold = (front - 0.16) * 1536,
        dx = drift * 0.8,
        dy = drift * 0.6;
      for (const group of groups) {
        let first = 0,
          last = group.length;
        while (first < last) {
          const middle = (first + last) >>> 1;
          if (group[middle].x < threshold - radius) first = middle + 1;
          else last = middle;
        }
        for (let f = 0; f < group.length; f++) {
          const fragment = group[f],
            at = fragment.index * 8;
          if (f < first || fragment.maxX <= threshold) {
            state[at + 4] = -1;
            continue;
          }
          const arrival = smooth((front - fragment.x / 1536 + 0.16) / 0.32),
            loose = 1 - arrival,
            wx = Math.sin(dx + fragment.seed) * 7,
            wy = Math.cos(dy + fragment.seed) * 7;
          if (arrival === 0) {
            state[at] = fragment.sx + wx;
            state[at + 1] = fragment.sy + wy;
            state[at + 2] = fragment.cs0;
            state[at + 3] = fragment.sn0;
            state[at + 4] = 0;
            continue;
          }
          const angle = fragment.angle * loose,
            scaled = 0.16 + 0.84 * arrival;
          state[at] = fragment.sx * loose + fragment.x * arrival + wx * loose;
          state[at + 1] = fragment.sy * loose + fragment.y * arrival + wy * loose;
          state[at + 2] = Math.cos(angle) * scaled;
          state[at + 3] = Math.sin(angle) * scaled;
          state[at + 4] = arrival < 0.75 ? 0 : 1;
        }
      }
    }
    return {
      surface,
      size,
      setOutline(bitmap) {
        // Premultiplied, as the bitmap holds it; shown texel for texel at the same size.
        gl.bindTexture(gl.TEXTURE_2D, outlineTexture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
        outlined = true;
      },
      render(p, drift) {
        if (gl.isContextLost()) throw new Error('Contour GPU context lost');
        const width = surface.width,
          height = surface.height,
          moving = p !== 1;
        if (moving) {
          fill(p, drift);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, stateTexture);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, stateWidth, rows, gl.RGBA, gl.FLOAT, state);
          gl.bindFramebuffer(gl.FRAMEBUFFER, target);
          gl.viewport(0, 0, width, height);
          gl.colorMask(true, true, true, true);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.enable(gl.BLEND);
          gl.blendEquation(gl.MAX);
          gl.useProgram(capsule.p);
          gl.uniform1i(capsule.u.state, 0);
          gl.uniform2f(capsule.u.scale, width / 1536, height / 1024);
          gl.uniform2f(capsule.u.viewport, width, height);
          // Pen widths in output pixels (the 2D path's pixel belongs to its motion layer).
          const pen = (pixel * width) / motionWidth;
          for (let c = 0; c < ranges.length; c++) {
            if (!ranges[c][1]) continue;
            gl.colorMask(c === 0, c === 1, c === 2, c === 3);
            gl.uniform1f(capsule.u.halfWidth, (classes[c].width * pen) / 2);
            gl.bindVertexArray(arrays[c]);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, ranges[c][1]);
          }
          gl.colorMask(true, true, true, true);
          gl.disable(gl.BLEND);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        gl.useProgram(compose.p);
        gl.bindVertexArray(plain);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, outlineTexture);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, coverage);
        gl.uniform1i(compose.u.coverage, 0);
        gl.uniform1i(compose.u.outline, 1);
        gl.uniform2f(compose.u.viewport, width, height);
        gl.uniform3fv(compose.u.pen, penValues);
        // The same reveal boundary as the 2D path's clip.
        gl.uniform1f(compose.u.edge, outlined ? width * (moving ? clamp(p * 1.5 - 0.41) : 1) : 0);
        gl.uniform1f(compose.u.moving, moving ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      },
      dispose: release
    };
  } catch (error) {
    release();
    throw error;
  }
}
function setupGpu() {
  gpu?.dispose();
  gpu = null;
  gpuFailure = null;
  try {
    gpu = createGpu();
    if (gpu && outline) gpu.setOutline(outline);
    if (gpu) compositionSurface = outputCtx = motionSurface = ctx = null;
  } catch (error) {
    dropGpu(error);
    gpuFailure = error?.message || 'GPU contour renderer unavailable';
  }
}
function dropGpu(error) {
  gpuFailure = error?.message || 'GPU contour renderer stopped';
  try {
    gpu?.dispose();
  } catch {}
  gpu = null;
}
function prepare(contours, weights) {
  const paths = contours.map((points, index) => ({
    points,
    total: pathLength(points),
    weightClass: weights ? Math.min(3, Math.max(0, Math.floor(weights[index] * 4))) : 0
  }));
  const cut = [],
    span = fragmentSpan(paths);
  for (const path of paths) splitPath(path, span, cut);
  const fragments = sortFragments(cut);
  groups = classes.map(() => []);
  for (const fragment of fragments) groups[fragment.weightClass].push(fragment);
  radius = fragments.reduce((value, fragment) => Math.max(value, fragment.radius), 0);
  flightX = flightY = 0;
  // The 2D path animates up to 4200 prominent fragments, revealing the rest with
  // the outline. The GPU path animates every fragment.
  let flying = 4200;
  for (let c = groups.length - 1; c >= 0; c--) for (const fragment of groups[c]) fragment.grounded = --flying < 0;
  setupGpu();
  return fragments.length;
}
function buildFlights() {
  // Until its arrival starts, a fragment keeps one shape and only drifts. That shape is
  // built once here, already in device pixels, and then stroked each frame under a
  // plain translation: the same vertices and the same round pen as building the path
  // point by point (a translation does not change the pen), without the per-point calls,
  // and the path object stays the same from frame to frame.
  for (const group of groups)
    for (const fragment of group) {
      const path = new Path2D(),
        shape = fragment.scattered;
      for (let i = 0; i < shape.length; i++) {
        const px = shape[i][0] * scaleX,
          py = shape[i][1] * scaleY;
        if (i) path.lineTo(px, py);
        else path.moveTo(px, py);
      }
      fragment.flight = path;
    }
  flightX = scaleX;
  flightY = scaleY;
}
function drawMoving(p, drift) {
  ctx.clearRect(0, 0, motionSurface.width, motionSurface.height);
  if (p === 1) return;
  ctx.globalAlpha = 1;
  if (flights && (flightX !== scaleX || flightY !== scaleY)) buildFlights();
  // Fragments with a prepared flight path are stroked under a translation; in this path
  // only the most important ones fly (see prepare), the others are grounded.
  strokeMoving(ctx, groups, classes, p, drift, { kx: scaleX, ky: scaleY, pixel, radius });
}
function ensureFallbackSurfaces() {
  // A working GPU path does not need a full-size 2D staging surface or the
  // lower-resolution moving surface. Allocate them only if 2D actually draws.
  if (!compositionSurface) {
    compositionSurface = new OffscreenCanvas(canvas.width, canvas.height);
    outputCtx = compositionSurface.getContext('2d');
  } else {
    if (compositionSurface.width !== canvas.width) compositionSurface.width = canvas.width;
    if (compositionSurface.height !== canvas.height) compositionSurface.height = canvas.height;
  }
  const changedSize = !motionSurface || motionSurface.width !== motionWidth || motionSurface.height !== motionHeight;
  if (!motionSurface) {
    motionSurface = new OffscreenCanvas(motionWidth, motionHeight);
    ctx = motionSurface.getContext('2d');
  } else if (changedSize) {
    if (motionSurface.width !== motionWidth) motionSurface.width = motionWidth;
    if (motionSurface.height !== motionHeight) motionSurface.height = motionHeight;
  }
  if (!ctx || !outputCtx) throw new Error('Worker 2D context unavailable');
  if (changedSize) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }
}
function compose(p, drift) {
  ensureFallbackSurfaces();
  drawMoving(p, drift);
  outputCtx.clearRect(0, 0, canvas.width, canvas.height);
  // Use the same reveal boundary as drawMoving. The cached outline keeps full
  // resolution while the motion texture uses the moving layer's resolution limit.
  const edge = p === 1 ? 1 : clamp(p * 1.5 - 0.41);
  if (outline && edge > 0) {
    outputCtx.save();
    outputCtx.beginPath();
    outputCtx.rect(0, 0, canvas.width * edge, canvas.height);
    outputCtx.clip();
    outputCtx.drawImage(outline, 0, 0, canvas.width, canvas.height);
    outputCtx.restore();
  }
  if (p !== 1) outputCtx.drawImage(motionSurface, 0, 0, canvas.width, canvas.height);
}
function draw(p, drift) {
  // Pause, seek and initial play can request the same opening frame in a burst.
  // Reuse that exact frame instead of filling the compositor's pending queue.
  if (frameReady && p === lastProgress && (p === 1 || drift === lastDrift)) return;
  lastProgress = p;
  lastDrift = drift;
  if (gpu) {
    try {
      gpu.render(p, drift);
      present(gpu.surface);
      frameReady = true;
      return;
    } catch (error) {
      // Carry on with the 2D path in this same frame.
      dropGpu(error);
    }
  }
  compose(p, drift);
  present(compositionSurface);
  frameReady = true;
}
// Hand off the finished frame by ownership transfer, rather than submitting a second
// mutable canvas. No partially composed frame can be displayed. The staging surface
// becomes blank; the next frame repaints it in full.
function present(surface) {
  const bitmap = surface.transferToImageBitmap();
  try {
    frameSink.transferFromImageBitmap(bitmap);
  } finally {
    bitmap.close();
  }
}
function warm() {
  // A first launch compiles GPU programs the first time each drawing state is used,
  // which showed up as 50-110 ms stalls about one second into the lines. Render the
  // arriving, revealed and finished states once, unpresented, while the opaque intro
  // still covers the scene. The bitmaps are discarded; the next draw repaints in full.
  if (warmed || !outline || !canvas) return;
  warmed = true;
  for (const p of [0.35, 0.6, 0.85, 1]) {
    if (gpu) {
      try {
        gpu.render(p, p * 3.02);
        gpu.surface.transferToImageBitmap().close();
        continue;
      } catch (error) {
        dropGpu(error);
      }
    }
    compose(p, p * 3.02);
    compositionSurface.transferToImageBitmap().close();
  }
  frameReady = false;
}
function resize(data) {
  frameReady = false;
  if (canvas.width !== data.outputWidth) canvas.width = data.outputWidth;
  if (canvas.height !== data.outputHeight) canvas.height = data.outputHeight;
  motionWidth = data.width;
  motionHeight = data.height;
  try {
    gpu?.size(data.outputWidth, data.outputHeight);
  } catch (error) {
    dropGpu(error);
  }
  scaleX = data.scaleX;
  scaleY = data.scaleY;
  pixel = data.pixel;
}
function metrics() {
  self.postMessage({
    type: 'metrics',
    summary: {
      frames: frameCount,
      maxGapMs: maxGap,
      maxDrawMs: maxDraw,
      meanDrawMs: frameCount ? drawTotal / frameCount : 0,
      gapsOver20Ms: slow20,
      gapsOver33Ms: slow33,
      renderer: gpu ? 'webgl2' : '2d',
      rendererNote: gpuFailure
    },
    frames: frameLog.slice(0, 3 * logged)
  });
}
function stop() {
  generation++;
  if (frame) self.cancelAnimationFrame(frame);
  frame = 0;
}
function clock(data) {
  stop();
  const t = data.elapsed;
  draw(clamp(t / 3020), t / 1000);
  if (!data.running || t >= 3020) {
    metrics();
    return;
  }
  absoluteStart = data.absoluteStart;
  // The opening may run faster than real time (quick opening); absoluteStart is already scaled.
  const speed = Number.isFinite(data.speed) && data.speed > 0 ? data.speed : 1;
  frameCount = 0;
  lastFrame = 0;
  maxGap = 0;
  maxDraw = 0;
  drawTotal = 0;
  slow20 = 0;
  slow33 = 0;
  logged = 0;
  const token = generation;
  function tick(now) {
    if (token !== generation) return;
    const elapsed = Math.max(0, (performance.timeOrigin + now - absoluteStart) * speed);
    const dt = lastFrame ? now - lastFrame : 0;
    if (lastFrame) {
      maxGap = Math.max(maxGap, dt);
      if (dt > 20) slow20++;
      if (dt > 33) slow33++;
    }
    lastFrame = now;
    frameCount++;
    // Before a planned start the picture does not change, but it is still drawn and
    // presented every frame. Idle until the start, the worker, the frame hand-off and the
    // GPU had to find their rhythm in the first moving frames, which are the frames the
    // mark dissolves over; they now run in step before anything moves.
    if (elapsed === 0) frameReady = false;
    const drawStarted = performance.now();
    draw(clamp(elapsed / 3020), elapsed / 1000);
    const drawMs = performance.now() - drawStarted;
    maxDraw = Math.max(maxDraw, drawMs);
    drawTotal += drawMs;
    if (dt && logged < logLimit) {
      frameLog[3 * logged] = elapsed;
      frameLog[3 * logged + 1] = dt;
      frameLog[3 * logged + 2] = drawMs;
      logged++;
    }
    if (elapsed < 3020) frame = self.requestAnimationFrame(tick);
    else {
      frame = 0;
      metrics();
    }
  }
  frame = self.requestAnimationFrame(tick);
}
self.onmessage = event => {
  const data = event.data;
  try {
    let result = {};
    if (data.type === 'capabilities') {
      const probe = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1) : null;
      const sink = probe ? new OffscreenCanvas(1, 1) : null;
      result.supported =
        !!probe?.getContext('2d') &&
        !!sink?.getContext('bitmaprenderer') &&
        typeof probe.transferToImageBitmap === 'function' &&
        typeof self.requestAnimationFrame === 'function' &&
        typeof self.cancelAnimationFrame === 'function';
    } else if (data.type === 'canvas') {
      canvas = data.canvas;
      frameSink = canvas.getContext('bitmaprenderer');
      if (!frameSink) throw new Error('Worker canvas context unavailable');
      gpuWanted = data.renderer !== '2d';
      resize(data);
    } else if (data.type === 'prepare') {
      stop();
      frameReady = false;
      classes = data.classes;
      const started = performance.now();
      result.fragments = prepare(data.contours, data.weights);
      result.preparationMs = performance.now() - started;
    } else if (data.type === 'resize') {
      resize(data);
      draw(lastProgress, lastDrift);
    } else if (data.type === 'outline') {
      if (outline) outline.close();
      outline = data.bitmap;
      frameReady = false;
      try {
        gpu?.setOutline(outline);
      } catch (error) {
        dropGpu(error);
      }
      warm();
      draw(lastProgress, lastDrift);
    } else if (data.type === 'render') draw(data.progress, data.drift);
    else if (data.type === 'clock') clock(data);
    else throw new Error('Unknown contour worker request');
    self.postMessage({ id: data.id, ...result });
  } catch (error) {
    self.postMessage({ id: data.id, error: error?.message || 'Contour rendering failed' });
  }
};
