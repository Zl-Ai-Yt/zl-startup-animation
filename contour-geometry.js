// Contour geometry shared by the opening (animation.js) and its line worker
// (animation-worker.js). Sharing the implementation
// guarantees that the main-thread fallback and the worker cut, simplify and stroke the
// moving fragments identically. Loaded as source text before either script: payload.mjs
// puts it in front of both, index.html loads it first, and the worker file imports it
// when it is started on its own (the preview page).
const ZLPreludeWindowsContourGeometry = (() => {
  'use strict';
  const clamp = n => Math.max(0, Math.min(1, n));
  const smooth = n => {
    const t = clamp(n);
    return t * t * (3 - 2 * t);
  };
  const noise = n => {
    const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
    return x - Math.floor(x);
  };
  function pathLength(points) {
    let total = 0;
    for (let i = 1; i < points.length; i++)
      total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    return total;
  }
  // Remove only vertices lying exactly on the same straight segment. Fragment endpoints,
  // seeds, trajectory, full outline and source image stay intact.
  function straightVertices(points) {
    const result = [];
    for (const point of points) {
      result.push(point);
      while (result.length >= 3) {
        const c = result[result.length - 1],
          b = result[result.length - 2],
          a = result[result.length - 3];
        const dx = c[0] - a[0],
          dy = c[1] - a[1],
          px = b[0] - a[0],
          py = b[1] - a[1];
        const length = dx * dx + dy * dy,
          dot = px * dx + py * dy;
        const straight =
          length === 0 ? px === 0 && py === 0 : Math.abs(px * dy - py * dx) < 1e-8 && dot >= 0 && dot <= length;
        if (!straight) break;
        result.splice(result.length - 2, 1);
      }
    }
    return result;
  }
  // Douglas-Peucker on a fragment's local copy for its scattered flight. The ends are kept,
  // so a fragment keeps its span while it flies.
  function coarseVertices(points, tolerance) {
    if (points.length <= 3) return points;
    const keep = new Uint8Array(points.length),
      stack = [0, points.length - 1],
      limit = tolerance * tolerance;
    keep[0] = keep[points.length - 1] = 1;
    while (stack.length) {
      const end = stack.pop(),
        start = stack.pop(),
        a = points[start],
        b = points[end];
      const dx = b[0] - a[0],
        dy = b[1] - a[1],
        length = dx * dx + dy * dy;
      let farthest = -1,
        greatest = limit;
      for (let i = start + 1; i < end; i++) {
        const px = points[i][0] - a[0],
          py = points[i][1] - a[1];
        const t = length ? Math.max(0, Math.min(1, (px * dx + py * dy) / length)) : 0;
        const rx = px - t * dx,
          ry = py - t * dy,
          distance = rx * rx + ry * ry;
        if (distance > greatest) {
          greatest = distance;
          farthest = i;
        }
      }
      if (farthest >= 0) {
        keep[farthest] = 1;
        stack.push(start, farthest, farthest, end);
      }
    }
    return points.filter((_, i) => keep[i]);
  }
  // Fragment length along the contours: about 1400 fragments' worth of the total.
  const fragmentSpan = paths => Math.max(18, paths.reduce((sum, path) => sum + path.total, 0) / 1400);
  function addFragment(result, points, weightClass) {
    if (points.length < 2) return;
    const first = points[0],
      last = points[points.length - 1],
      x = (first[0] + last[0]) / 2,
      y = (first[1] + last[1]) / 2;
    const seed = result.length + 1;
    const maxX = points.reduce((value, point) => Math.max(value, point[0]), -Infinity);
    const radius = points.reduce((value, point) => Math.max(value, Math.abs(point[0] - x)), 0);
    const local = straightVertices(points.map(point => [point[0] - x, point[1] - y]));
    const coarse = coarseVertices(local, 1.2),
      angle = (noise(seed + 563) - 0.5) * Math.PI * 2;
    const cs = Math.cos(angle),
      sn = Math.sin(angle);
    // Until arrival starts, a fragment's rotation and size are constant. Cache exactly the
    // same local coordinates, without rounding or simplifying another vertex; only its
    // drifting translation changes per frame.
    const scattered = coarse.map(point => [
      (point[0] * cs - point[1] * sn) * 0.16,
      (point[0] * sn + point[1] * cs) * 0.16
    ]);
    result.push({
      x,
      y,
      maxX,
      radius,
      weightClass,
      points: local,
      coarse,
      scattered,
      sx: (x + (noise(seed) - 0.5) * 440 + 1536) % 1536,
      sy: (y + (noise(seed + 271) - 0.5) * 300 + 1024) % 1024,
      angle,
      // The scattered rotation and size as one matrix column (the worker's GPU path).
      cs0: cs * 0.16,
      sn0: sn * 0.16,
      seed: noise(seed + 811) * Math.PI * 2
    });
  }
  // Cuts one contour ({points, total, weightClass}) into fragments of `span` and appends
  // them to `result`. Callers that share a thread split path by path and may yield between.
  function splitPath(path, span, result) {
    if (path.points.length < 2) return;
    let chunk = [path.points[0]],
      used = 0;
    for (let i = 1; i < path.points.length; i++) {
      let a = path.points[i - 1];
      const b = path.points[i];
      let length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      while (length > 0 && used + length >= span) {
        const ratio = (span - used) / length,
          cut = [a[0] + (b[0] - a[0]) * ratio, a[1] + (b[1] - a[1]) * ratio];
        chunk.push(cut);
        addFragment(result, chunk, path.weightClass);
        chunk = [cut];
        a = cut;
        used = 0;
        length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      }
      if (length > 0) {
        chunk.push(b);
        used += length;
      }
    }
    addFragment(result, chunk, path.weightClass);
  }
  // Settled fragments form a prefix in x order, so they no longer need per-frame trigonometry.
  const sortFragments = result => result.sort((a, b) => a.x - b.x);
  // Strokes the fragments still in flight at progress p, one stroke per fragment: a single
  // stroke over thousands of overlapping subpaths makes the GPU rasterizer build one
  // canvas-sized coverage mask every frame (~25-35 ms), which caused periodic stalls. Pens
  // are opaque, so only anti-aliased edge pixels where two moving fragments cross can differ.
  // view: {kx, ky, pixel, radius}; a fragment with a prepared `flight` path (in device pixels,
  // see the worker) is stroked under a translation; `grounded` fragments are skipped.
  function strokeMoving(ctx, groups, classes, p, drift, view) {
    const front = p * 1.5 - 0.25,
      threshold = (front - 0.16) * 1536,
      { kx, ky, pixel, radius } = view;
    let translated = false;
    for (let c = 0; c < classes.length; c++) {
      // Groups retain their original drawing order. Search each group once instead of
      // scanning every remaining fragment for every pen class.
      const group = groups[c];
      let first = 0,
        last = group.length;
      while (first < last) {
        const middle = (first + last) >>> 1;
        if (group[middle].x < threshold - radius) first = middle + 1;
        else last = middle;
      }
      ctx.strokeStyle = classes[c].color;
      ctx.lineWidth = classes[c].width * pixel;
      for (let f = first; f < group.length; f++) {
        const fragment = group[f];
        // Keep the right-hand portion of an arrived fragment until the static reveal has
        // covered its whole bounds. Moving fragments remain unclipped.
        if (fragment.maxX <= threshold || fragment.grounded) continue;
        // Arrival time follows target X, so the left edge resolves before the face and right edge.
        const arrival = smooth((front - fragment.x / 1536 + 0.16) / 0.32),
          loose = 1 - arrival;
        if (arrival === 0) {
          const x = fragment.sx + Math.sin(drift * 0.8 + fragment.seed) * 7;
          const y = fragment.sy + Math.cos(drift * 0.6 + fragment.seed) * 7;
          if (fragment.flight) {
            ctx.setTransform(1, 0, 0, 1, x * kx, y * ky);
            ctx.stroke(fragment.flight);
            translated = true;
            continue;
          }
          ctx.beginPath();
          const shape = fragment.scattered;
          for (let i = 0; i < shape.length; i++) {
            const point = shape[i],
              px = (x + point[0]) * kx,
              py = (y + point[1]) * ky;
            if (i) ctx.lineTo(px, py);
            else ctx.moveTo(px, py);
          }
          ctx.stroke();
          continue;
        }
        if (translated) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          translated = false;
        }
        ctx.beginPath();
        const angle = fragment.angle * loose,
          cs = Math.cos(angle),
          sn = Math.sin(angle);
        const x = fragment.sx * loose + fragment.x * arrival + Math.sin(drift * 0.8 + fragment.seed) * 7 * loose;
        const y = fragment.sy * loose + fragment.y * arrival + Math.cos(drift * 0.6 + fragment.seed) * 7 * loose;
        const size = 0.16 + 0.84 * arrival,
          // A small scattered fragment looks the same with fewer vertices; the exact shape
          // takes over well before it lands.
          shape = arrival < 0.75 ? fragment.coarse : fragment.points;
        for (let i = 0; i < shape.length; i++) {
          const point = shape[i];
          const px = (x + (point[0] * cs - point[1] * sn) * size) * kx,
            py = (y + (point[0] * sn + point[1] * cs) * size) * ky;
          if (i) ctx.lineTo(px, py);
          else ctx.moveTo(px, py);
        }
        ctx.stroke();
      }
    }
    if (translated) ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
  return {
    clamp,
    smooth,
    pathLength,
    straightVertices,
    coarseVertices,
    fragmentSpan,
    splitPath,
    sortFragments,
    strokeMoving
  };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = ZLPreludeWindowsContourGeometry;
