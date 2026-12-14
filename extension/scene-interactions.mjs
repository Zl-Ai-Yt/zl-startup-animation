import { pkgFiles } from './pkg-index.mjs';
// Read author data only. SceneScript is never evaluated in the host or settings UI.
const tokens =
  /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|(?<![\w$.])input\s*(?:\??\.\s*(cursor(?:WorldPosition|ScreenPosition|LeftDown|RightDown|MiddleDown))\b|(?:\?\.\s*)?\[\s*['"](cursor(?:WorldPosition|ScreenPosition|LeftDown|RightDown|MiddleDown))['"]\s*\])|\bexport\s+function\s+(cursor(?:Click|Down|Up|Enter|Leave|Move)|update)\b(?=\s*\()/g;
const rippleFile = /(?:^|\/)effects\/cursorripple\/effect\.json$/i;
// Wallpaper Engine's own effects that read the mouse (checked against its assets folder):
// cursorripple, xray and fluidsimulation. Others are an author's; their shaders are read.
const builtInEffect = /(?:^|\/)effects\/(?:cursorripple|xray|fluidsimulation)\/effect\.json$/i;
const outsideWindow = '这项效果需要鼠标直接在 Wallpaper Engine 窗口上';
// Bump this when detection changes so saved interaction lists are checked again.
export const catalogVersion = 1;
// Use the same classification for import results and the saved per-wallpaper list.
// Static support means an input path exists, not that rendering is pixel-identical.
export function interactionMode(entry) {
  return entry.available && entry.kind !== 'ripple' ? 'native-adapted' : 'unavailable';
}
export function summarizeInteractions(entries) {
  const result = { nativeAdapted: 0, unavailable: 0 };
  for (const entry of entries) {
    result[interactionMode(entry) === 'native-adapted' ? 'nativeAdapted' : 'unavailable']++;
  }
  return result;
}
export function nativeInteractionIds(selected) {
  return Array.isArray(selected) ? selected.filter(id => /^(?:position|particle|events|button):\d+$/.test(id)) : [];
}
export function hasNativePointerInteractions(selected, scripts = true) {
  return scripts !== false && nativeInteractionIds(selected).length > 0;
}

function visitScripts(root, fn) {
  const pending = [root];
  while (pending.length) {
    const value = pending.pop();
    for (const [key, child] of Object.entries(value)) {
      if (key === 'script' && typeof child === 'string') fn(value, child);
      else if (child && typeof child === 'object') pending.push(child);
    }
  }
}
function particleData(files, name) {
  const data = typeof name === 'string' && files.get(name.replaceAll('\\', '/').toLowerCase());
  if (!Buffer.isBuffer(data) || data.length > 2 * 1024 * 1024) return null;
  try {
    return JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}
// A particle system whose own children (to a few levels) follow the mouse.
function childFollowsMouse(files, preset, depth = 0, seen = new Map()) {
  if (depth >= 6 || !Array.isArray(preset?.children)) return false;
  return preset.children.some(child => {
    if (typeof child?.name !== 'string' || seen.get(child.name) <= depth) return false;
    seen.set(child.name, depth);
    const data = particleData(files, child?.name);
    return (
      (Array.isArray(data?.controlpoint) && data.controlpoint.some(p => p && p.flags & 1)) ||
      childFollowsMouse(files, data, depth + 1, seen)
    );
  });
}
// Shader files an effect runs: effect.json -> each pass's material -> each material pass's shader.
function materials(definition) {
  const passes = Array.isArray(definition?.passes) ? definition.passes : [];
  return [...new Set([definition?.material, ...passes.map(p => p?.material)].filter(v => typeof v === 'string'))];
}
function shaderPaths(material) {
  const passes = Array.isArray(material?.passes) ? material.passes : [];
  return passes.flatMap(p =>
    typeof p?.shader === 'string' ? ['.frag', '.vert', '.geom'].map(ext => 'shaders/' + p.shader + ext) : []
  );
}
// The mouse uniforms count only when the code uses them, not when an author's template merely
// declares them (one local Workshop scene does exactly that).
export function shaderUsesPointer(source) {
  const code = String(source)
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '')
    .replace(/\buniform\b[^;]*;/g, '');
  return /\bg_Pointer\w*/.test(code);
}
function effectReadsPointer(files, effectFile) {
  return materials(particleData(files, effectFile)).some(path =>
    shaderPaths(particleData(files, path)).some(name => {
      const data = files.get(name.replaceAll('\\', '/').toLowerCase());
      return Buffer.isBuffer(data) && data.length <= 2 * 1024 * 1024 && shaderUsesPointer(data.toString('utf8'));
    })
  );
}
// A layer that draws nothing itself: a pass-through compose layer, a fully transparent one or a
// few pixels, with no effects of its own. Authors use such a layer as an invisible tracking point.
function drawsNothing(layer) {
  if (Array.isArray(layer.effects) && layer.effects.length) return false;
  const alpha =
    layer.alpha && typeof layer.alpha === 'object'
      ? layer.alpha.script || layer.alpha.user
        ? NaN
        : Number(layer.alpha.value)
      : Number(layer.alpha ?? 1);
  const size = vector(layer.size);
  return (
    (/(?:^|\/)models\/util\/composelayer\.json$/i.test(String(layer.image || '')) &&
      layer.config?.passthrough === true) ||
    alpha === 0 ||
    (size.length === 2 && size.every(v => Number.isFinite(v) && v > 0 && v <= 8))
  );
}
function namesLayer(owner, name) {
  const call = new RegExp('getLayer\\(\\s*([\'"])' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\1\\s*\\)');
  let found = false;
  visitScripts(owner, (_, script) => {
    found ||= call.test(script);
  });
  return found;
}
const layerOf = entry => (entry.kind === 'parallax' ? -1 : Number(entry.id.split(':')[1]));
function plainOrigin(layer) {
  const coordinates = vector(layer.origin);
  return coordinates.length === 3 && coordinates.every(Number.isFinite);
}
function flatLayer(layer) {
  return layer.parent == null && !layer.perspective && !layer.model && !layer.attachment;
}
const vector = (v, fallback) =>
  typeof (v ?? fallback) === 'string' ? (v ?? fallback).trim().split(/\s+/).map(Number) : [];
function particlePlan(layer, preset, points) {
  for (const key of ['emitter', 'initializer', 'operator', 'renderer'])
    if (preset[key] != null && (!Array.isArray(preset[key]) || preset[key].some(c => !c || typeof c !== 'object')))
      return null;
  if (
    !flatLayer(layer) ||
    !plainOrigin(layer) ||
    !points.length ||
    points.some(
      p =>
        p.flags !== 1 || !Number.isInteger(p.id) || p.id < 0 || p.id > 7 || vector(p.offset, '0 0 0').some(v => v !== 0)
    )
  )
    return null;
  const scale = vector(layer.scale, '1 1 1'),
    angle = vector(layer.angles, '0 0 0');
  if (
    scale.length !== 3 ||
    !scale.every(v => Number.isFinite(v) && v > 0) ||
    angle.length !== 3 ||
    !angle.every(Number.isFinite) ||
    angle[0] ||
    angle[1]
  )
    return null;
  let spare = null;
  if (points.some(p => p.id === 0)) {
    // CP0 is the layer origin. Moving the layer would move all living particles
    // together. Send its emitters to a spare local control point instead.
    if (
      !Array.isArray(preset.emitter) ||
      !preset.emitter.some(e => !e.controlpoint) ||
      preset.children?.length ||
      (preset.operator || []).some(op => /controlpoint|vortex/i.test(op.name))
    )
      return null;
    const used = new Set(points.map(p => p.id));
    for (const group of [preset.emitter, preset.initializer, preset.operator, preset.renderer])
      for (const component of group || [])
        for (const [key, v] of Object.entries(component))
          if (/controlpoint/i.test(key) && Number.isInteger(v)) used.add(v);
    spare = (preset.controlpoint || []).find(
      p =>
        p?.id > 0 &&
        p.id < 8 &&
        !p.flags &&
        !used.has(p.id) &&
        !Object.hasOwn(layer.instanceoverride || {}, 'controlpoint' + p.id)
    )?.id;
    if (!spare || layer.visible?.script || layer.visible?.animation) return null;
  }
  if (points.some(p => layer.instanceoverride?.['controlpoint' + p.id]?.script)) return null;
  return { points: points.map(p => p.id), spare, scale, angle: angle[2], origin: vector(layer.origin) };
}
function rectangularEvents(layer, objects) {
  const size = vector(layer.size),
    angles = vector(layer.angles, '0 0 0');
  const solid =
    layer.solid === true || /^models\/util\/solidlayer\.json$/i.test(String(layer.image).replaceAll('\\', '/'));
  if (
    !solid ||
    !layer.image ||
    layer.perspective ||
    layer.model ||
    layer.attachment ||
    layer.puppet ||
    layer.puppetwarp ||
    size.length !== 2 ||
    !size.every(v => v > 0 && Number.isFinite(v)) ||
    angles.length !== 3 ||
    !angles.every(Number.isFinite) ||
    angles[0] ||
    angles[1]
  )
    return null;
  const anchor = layer.alignment || 'center';
  if (!['center', 'top', 'bottom', 'left', 'right'].includes(anchor)) return null;
  if (layer.parent != null) {
    const group = objects.find(o => o?.id === layer.parent);
    if (
      !group ||
      !flatLayer(group) ||
      group.image ||
      group.puppet ||
      group.puppetwarp ||
      vector(group.angles, '0 0 0').length !== 3 ||
      vector(group.angles, '0 0 0').some(v => v !== 0)
    )
      return null;
  }
  return {
    size,
    parent: layer.parent != null,
    cos: Math.cos(angles[2]),
    sin: Math.sin(angles[2]),
    ax: anchor === 'left' ? 0 : anchor === 'right' ? size[0] : size[0] / 2,
    ay: anchor === 'bottom' ? 0 : anchor === 'top' ? size[1] : size[1] / 2
  };
}
function sceneEntries(info) {
  const entries = [],
    presets = new Map(),
    files = new Map();
  for (const [key, data] of info.files) files.set(key.replaceAll('\\', '/').toLowerCase(), data);
  const add = (kind, index, title, layer, available, extra = {}) =>
    entries.push({
      id: kind + ':' + index,
      kind,
      label: title,
      layer: String(layer?.name ?? '').slice(0, 120),
      available,
      ...extra
    });
  for (const [i, layer] of info.scene.objects.entries()) {
    if (!layer || typeof layer !== 'object') continue;
    let position = false,
      continuous = false,
      button = false,
      buttonUpdate = false,
      otherButton = false,
      canWrap = true;
    const events = new Set();
    let shortcut = false;
    visitScripts(layer, (_, script) => {
      let usesPosition = false,
        usesButton = false,
        updates = false;
      for (const token of script.matchAll(tokens)) {
        const field = token[1] || token[2];
        if (field === 'cursorLeftDown') usesButton = true;
        else if (field?.endsWith('Down')) otherButton = true;
        else if (field) usesPosition = true;
        if (token[3] === 'update') updates = true;
        else if (token[3]) events.add(token[3]);
      }
      position ||= usesPosition;
      continuous ||= usesPosition && updates;
      button ||= usesButton;
      buttonUpdate ||= usesButton && updates;
      shortcut ||= /\bengine\s*\.\s*openUserShortcut\s*\(/.test(script);
      if (
        /cursor(?:Click|Down|Up|Enter|Leave|Move)/.test(script) &&
        /\bzlpi\w*|\bhitBox\b|export\s+(?:const|let|var|async\s+function)\s+update\b/.test(script)
      )
        canWrap = false;
    });
    if (position) {
      const available = continuous && !!info.scene.general.orthogonalprojection;
      add('position', i, '鼠标位置跟随', layer, available, {
        index: i,
        ...(available ? {} : { reason: '这段脚本不是逐帧读取鼠标位置，或场景用的是透视镜头，输入适配做不到和原版一致' })
      });
    }
    if (button)
      add('button', i, '鼠标左键按住状态', layer, buttonUpdate, {
        index: i,
        ...(buttonUpdate ? {} : { reason: '该脚本未逐帧读取按键状态' })
      });
    if (otherButton) add('aux', i, '鼠标右键或中键', layer, false, { reason: '右键和中键由聊天窗口处理' });
    if (events.size) {
      const labels = [];
      if (events.has('cursorClick')) labels.push('点击');
      if (events.has('cursorDown') || events.has('cursorUp')) labels.push('按下 / 松开');
      if (events.has('cursorMove')) labels.push('移动');
      if (events.has('cursorEnter') || events.has('cursorLeave')) labels.push('悬停');
      const geometry = rectangularEvents(layer, info.scene.objects);
      const available = !!info.scene.general.orthogonalprojection && canWrap && !!geometry && !shortcut;
      const reason = shortcut
        ? '该事件会打开外部快捷方式，聊天背景不转交此操作'
        : events.has('cursorDown') || events.has('cursorUp')
          ? '此图层无法精确判定按下、松开和拖动的范围'
          : '此图层的命中范围或脚本不适用当前输入适配';
      add('events', i, labels.join('、'), layer, available, { index: i, geometry, ...(available ? {} : { reason }) });
    }
    if (layer.particle) {
      if (!presets.has(layer.particle)) presets.set(layer.particle, particleData(files, layer.particle));
      const preset = presets.get(layer.particle);
      const points = Array.isArray(preset?.controlpoint) ? preset.controlpoint.filter(p => p && p.flags & 1) : [];
      if (points.length) {
        const rope = Array.isArray(preset.renderer) && preset.renderer.some(r => r?.name === 'rope');
        const plan = particlePlan(layer, preset, points);
        const available = !!info.scene.general.orthogonalprojection && !!plan;
        add('particle', i, rope ? '鼠标粒子尾迹' : '鼠标控制粒子', layer, available, {
          index: i,
          preset,
          plan,
          ...(available ? {} : { reason: '这组粒子跟随鼠标的方式（图层变换、脚本或场景镜头）输入适配做不到和原版一致' })
        });
      } else if (childFollowsMouse(files, preset))
        add('particle', i, '鼠标控制粒子', layer, false, {
          index: i,
          reason: '跟随鼠标的是它的子粒子系统，输入适配只能转交顶层粒子'
        });
    }
    if (layer.image && effectReadsPointer(files, layer.image))
      add('shader', i + ':image', '鼠标特效（图层材质）', layer, false, { reason: outsideWindow });
    if (Array.isArray(layer.effects))
      layer.effects.forEach((effect, j) => {
        const file = String(effect?.file || '').replaceAll('\\', '/');
        const shader = /(?:^|\/)effects\/(xray|fluidsimulation)\/effect\.json$/i.exec(file);
        if (shader)
          add('shader', i + ':' + j, shader[1].toLowerCase() === 'xray' ? '鼠标透视' : '鼠标流体扰动', layer, false, {
            reason: outsideWindow
          });
        if (rippleFile.test(file)) add('ripple', i + ':' + j, '鼠标水波纹', layer, false, { reason: outsideWindow });
        if (file && !builtInEffect.test(file) && effectReadsPointer(files, file))
          add('shader', i + ':' + j, '鼠标特效（作者自制）', layer, false, { reason: outsideWindow });
      });
  }
  const general = info.scene.general,
    parallax = general.cameraparallax;
  // Also when the author leaves it to a scene option that is off by default.
  const parallaxOn = (parallax?.value ?? parallax) === true,
    parallaxOption = !!(parallax && typeof parallax === 'object' && parallax.user);
  if (
    (parallaxOn || parallaxOption) &&
    Number(general.cameraparallaxmouseinfluence?.value ?? general.cameraparallaxmouseinfluence ?? 1) > 0
  )
    add('parallax', 0, '鼠标视差', null, false, {
      reason: parallaxOn ? outsideWindow : outsideWindow + '（作者在场景选项里可以打开它）'
    });
  // A switch that follows the mouse with an invisible tracking point changes nothing on screen
  // by itself. Say so, name the layers that follow it and what on the same layer is unsupported.
  for (const entry of entries) {
    if (entry.kind !== 'position' || !entry.available) continue;
    const layer = info.scene.objects[entry.index];
    if (
      !drawsNothing(layer) ||
      info.scene.objects.some(o => o && o !== layer && o.parent != null && o.parent === layer.id)
    )
      continue;
    const name = String(layer.name ?? '');
    const followers = name
      ? info.scene.objects
          .filter(o => o && o !== layer && namesLayer(o, name))
          .map(o => String(o.name ?? '').slice(0, 40))
          .filter(Boolean)
      : [];
    const blocked = [...new Set(entries.filter(e => layerOf(e) === entry.index && !e.available).map(e => e.label))];
    const parts = ['这个图层本身看不见，作者用它跟踪鼠标位置'];
    if (followers.length)
      parts.push('跟着它动的是「' + followers.slice(0, 3).join('、') + (followers.length > 3 ? '」等' : '」'));
    if (blocked.length) parts.push('同一图层上的「' + blocked.join('、') + '」目前不支持');
    entry.note = parts.join('；') + (blocked.length || !followers.length ? '。单独开启画面可能没有变化。' : '。');
  }
  return entries;
}
export function detectInteractions(info) {
  return sceneEntries(info).map(({ id, kind, label, layer, available, reason, note }) => ({
    id,
    kind,
    label,
    layer,
    available,
    ...(reason ? { reason } : {}),
    ...(note ? { note } : {})
  }));
}

// Older library items need only the index, scene metadata, referenced particle definitions
// (with their children) and the definitions and shaders of authors' own effects. A large
// texture or video never has to enter memory to open Settings.
export async function detectStoredInteractions(source) {
  const pkg = await pkgFiles(source);
  try {
    const raw = await pkg.read('scene.json', 32 * 1024 * 1024);
    if (!raw) throw Error('壁纸缺少场景数据。');
    const scene = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    const files = await loadInteractionFiles(scene, pkg.read);
    return detectInteractions({ scene, files });
  } finally {
    await pkg.close();
  }
}

// Shared by fresh imports, option changes and rescans. Only referenced definitions
// and shaders are needed; never parse binary textures or execute package code.
export async function loadInteractionFiles(scene, read) {
  const files = new Map(),
    particles = new Map(),
    definitions = new Set();
  const load = async (name, json = true) => {
    if (typeof name !== 'string' || !name) return null;
    const key = name.replaceAll('\\', '/').toLowerCase();
    if (!files.has(key)) files.set(key, await read(key, 2 << 20));
    return json ? particleData(files, key) : null;
  };
  const loadParticle = async (name, depth = 0) => {
    if (typeof name !== 'string' || particles.get(name) <= depth) return;
    particles.set(name, depth);
    const preset = await load(name);
    if (depth < 6 && Array.isArray(preset?.children))
      for (const child of preset.children) await loadParticle(child?.name, depth + 1);
  };
  for (const layer of scene.objects) {
    if (layer?.particle) await loadParticle(layer.particle);
    if (typeof layer?.image === 'string') definitions.add(layer.image);
    for (const effect of Array.isArray(layer?.effects) ? layer.effects : []) {
      const file = String(effect?.file || '').replaceAll('\\', '/');
      if (file && !builtInEffect.test(file)) definitions.add(file);
    }
  }
  for (const file of definitions)
    for (const path of materials(await load(file)))
      for (const shader of shaderPaths(await load(path))) await load(shader, false);
  return files;
}

// Private project properties belong only to this named rendering window.
export function pointerKeys(properties) {
  let prefix = 'zlppointer';
  const parts = ['x', 'y', 'on', 'click', 'cx', 'cy', 'down', 'press', 'px', 'py'];
  while (parts.some(key => Object.hasOwn(properties || {}, prefix + key))) prefix += 'p';
  return parts.map(key => prefix + key);
}
export function pointerProperties(properties) {
  const result = { ...properties };
  for (const [i, key] of pointerKeys(properties).entries())
    result[key] = {
      type: 'slider',
      min: 0,
      max: i === 2 || i === 6 ? 1 : 65535,
      value: [2, 3, 6, 7].includes(i) ? 0 : 32768,
      text: key
    };
  return result;
}
function enableVisibility(layer) {
  // Opting into this layer also enables its own author visibility switch in the
  // playback copy. Keep other layers, shared author properties and callbacks intact.
  if (layer.visible === false) layer.visible = true;
  else if (layer.visible && typeof layer.visible === 'object' && layer.visible.user) {
    const visible = { ...layer.visible, value: true };
    delete visible.user;
    layer.visible = visible;
  }
}
function eventScript(script, geometry, canvas, keys) {
  const handlers = new Set(
    [...script.matchAll(tokens)].map(match => match[3]).filter(name => name && name !== 'update')
  );
  if (!handlers.size) return script;
  const [x, y, on, click, cx, cy, down, press, px, py] = keys;
  const { size, parent, cos, sin, ax, ay } = geometry;
  const inGroup = parent
    ? 'let group = thisLayer.getParent(); if (!group || !group.visible) return { worldPosition: w, localPosition: new Vec3(-1,-1,0) }; let gp = group.origin, gs = group.scale; dx = (dx-gp.x)/gs.x; dy = (dy-gp.y)/gs.y;'
    : '';
  const call = (name, event) => (handlers.has(name) ? name + '(' + event + ');' : '');
  let hasUpdate = false;
  const original = script.replace(tokens, (source, field, bracket, handler) => {
    if (handler !== 'update') return source;
    hasUpdate = true;
    return 'function zlpiUpdate';
  });
  return (
    original +
    `
let zlpiInside = false, zlpiX = -1, zlpiY = -1, zlpiClick = 0, zlpiPress = 0, zlpiPressed = false;
function zlpiEvent(x, y) {
  let w = new Vec3(x / 65535 * ${canvas.width}, (1 - y / 65535) * ${canvas.height}, 0);
  let p = thisLayer.origin, s = thisLayer.scale;
  let dx = w.x, dy = w.y;
  ${inGroup}
  dx -= p.x;
  dy -= p.y;
  return { worldPosition: w, localPosition: new Vec3(
    (dx * (${cos}) + dy * (${sin})) / s.x + ${ax}, (dy * (${cos}) - dx * (${sin})) / s.y + ${ay}, 0) };
}
function zlpiHit(event) {
  let v = event.localPosition;
  return thisLayer.visible && v.x >= 0 && v.y >= 0 && v.x <= ${size[0]} && v.y <= ${size[1]};
}
export function update(v) {
  let x = ${x}, y = ${y}, event = zlpiEvent(x, y), hit = !!${on} && zlpiHit(event);
  if (hit && !zlpiInside) { ${call('cursorEnter', 'event')} }
  if (!hit && zlpiInside) { ${call('cursorLeave', 'event')} }
  if (zlpiPress !== ${press}) {
    zlpiPress = ${press};
    let start = zlpiEvent(${px}, ${py});
    if (!!${on} && zlpiHit(start)) { zlpiPressed = true; ${call('cursorDown', 'start')} }
  }
  if ((hit || (zlpiPressed && !!${on})) && (x !== zlpiX || y !== zlpiY)) { ${call('cursorMove', 'event')} }
  zlpiInside = hit;
  zlpiX = x;
  zlpiY = y;
  let held = !!${on} && !!${down};
  if (!held && zlpiPressed) { zlpiPressed = false; ${call('cursorUp', 'event')} }
  let n = ${click};
  if (n !== zlpiClick) {
    zlpiClick = n;
    let clicked = zlpiEvent(${cx}, ${cy});
    if (zlpiHit(clicked)) { ${call('cursorClick', 'clicked')} }
  }
  return ${hasUpdate ? 'zlpiUpdate(v)' : 'v'};
}`
  );
}

export function adaptInteractions(info, selected, properties, scripts = true) {
  if (!Array.isArray(selected)) return false;
  const enabled = new Set(nativeInteractionIds(selected));
  if (!enabled.size || scripts === false) return false;
  const keys = pointerKeys(properties).map(key => 'engine.userProperties.' + key);
  const [x, y, on] = keys;
  const wx = '(' + x + '/65535*' + info.canvas.width + ')',
    wy = '((1-' + y + '/65535)*' + info.canvas.height + ')';
  const world = '(new Vec3(' + wx + ',' + wy + ',0))';
  const screen = '(new Vec2(' + x + '/65535*engine.screenResolution.x,' + y + '/65535*engine.screenResolution.y))';
  let changed = false;
  for (const entry of sceneEntries(info)) {
    if (!entry.available) continue;
    const layer = info.scene.objects[entry.index];
    if (!enabled.has(entry.id)) continue;
    if (entry.kind !== 'events') enableVisibility(layer);
    if (entry.kind === 'position' || entry.kind === 'button') {
      visitScripts(layer, (owner, script) => {
        owner.script = script.replace(tokens, (original, field, bracket) => {
          const property = field || bracket;
          if (entry.kind === 'button')
            return property === 'cursorLeftDown' ? '(!!' + on + ' && !!' + keys[6] + ')' : original;
          if (!property?.endsWith('Position')) return original;
          return '(' + on + '?' + (property === 'cursorWorldPosition' ? world : screen) + ':' + original + ')';
        });
      });
    } else if (entry.kind === 'events') {
      visitScripts(layer, (owner, script) => {
        owner.script = eventScript(script, entry.geometry, info.canvas, keys);
      });
    } else if (entry.kind === 'particle') {
      const preset = structuredClone(entry.preset);
      const { points, spare, origin, scale, angle } = entry.plan;
      for (const point of points) preset.controlpoint.find(p => p.id === point).flags &= ~1;
      let path = 'particles/zlppointer' + entry.index + '.json';
      while (info.files.has(path)) path = path.replace('.json', 'p.json');
      layer.particle = path;
      if (spare) {
        for (const emitter of preset.emitter) if (!emitter.controlpoint) emitter.controlpoint = spare;
        layer.visible = { value: false, script: 'export function update(){return !!' + on + ';}' };
      }
      info.files.set(path, Buffer.from(JSON.stringify(preset)));
      layer.instanceoverride = { ...layer.instanceoverride };
      const code =
        'export function update(v){if(' +
        on +
        '){let dx=' +
        wx +
        '-(' +
        origin[0] +
        '),dy=' +
        wy +
        '-(' +
        origin[1] +
        ');v.x=(dx*(' +
        Math.cos(angle) +
        ')+dy*(' +
        Math.sin(angle) +
        '))/' +
        scale[0] +
        ';v.y=(dy*(' +
        Math.cos(angle) +
        ')-dx*(' +
        Math.sin(angle) +
        '))/' +
        scale[1] +
        ';}else{' +
        (spare ? '' : 'v.x=-100000;v.y=-100000;') +
        '}return v;}';
      for (const point of points)
        layer.instanceoverride['controlpoint' + (point || spare)] = { value: '0 0 0', script: code };
    }
    changed = true;
  }
  return changed;
}
