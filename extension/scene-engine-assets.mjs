// Which of the engine's own assets a scene needs. A scene package holds what its author
// made; the base it stands on stays in the engine's assets folder: particle textures (rain
// drops, petals, fog, halos), the fonts the engine ships, the util layer models and their
// materials, base shaders and shader headers. This follows the scene's references the way
// the engine resolves them and returns the files that are not in the package but are in the
// engine folder. Nothing is evaluated; files are only read and parsed as JSON or text.
export const ENGINE_ASSET_PREFIX = 'engine-assets/';
export const ENGINE_ASSET_LIMITS = Object.freeze({ files: 768, bytes: 192 * 1024 * 1024 });
// Always taken when present: the renderer's local-asset loader only starts when at least
// one texture is listed, and these two stand in for every unset sampler.
const ALWAYS = ['materials/util/white.tex', 'materials/util/black.tex'];
const parse = bytes => {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
};
const text = bytes => Buffer.from(bytes).toString('utf8');
const clean = path =>
  typeof path === 'string' && path && path.length <= 240 ? path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '') : null;
// files: Map of package path -> bytes (as from readPkg). scene: the parsed scene.json.
// readEngine: async path -> bytes | null. Returns Map of engine path -> bytes.
export async function collectEngineAssets(files, scene, readEngine, { signal } = {}) {
  const inPackage = new Map([...files.keys()].map(name => [name.toLowerCase(), name])),
    seen = new Set(),
    taken = new Map();
  let bytes = 0;
  // The file at a path: from the package, else from the engine (and then it is taken).
  async function need(raw) {
    const path = clean(raw);
    if (!path) return null;
    const key = path.toLowerCase();
    if (inPackage.has(key)) return seen.has(key) ? null : (seen.add(key), files.get(inPackage.get(key)));
    if (seen.has(key)) return null;
    seen.add(key);
    if (signal?.aborted || taken.size >= ENGINE_ASSET_LIMITS.files) return null;
    const data = await readEngine(path);
    if (!data || bytes + data.length > ENGINE_ASSET_LIMITS.bytes) return null;
    bytes += data.length;
    taken.set(path, data);
    return data;
  }
  const texture = name =>
    typeof name === 'string' && name && !name.startsWith('_rt_') ? need('materials/' + name + '.tex') : null;
  async function source(path) {
    const data = await need(path);
    if (!data) return;
    const code = text(data);
    for (const match of code.matchAll(/#include\s+"([^"\r\n]+)"/g)) await source('shaders/' + match[1]);
    // Sampler defaults are written in the annotation after the uniform: {"default":"util/noise"}.
    for (const match of code.matchAll(/uniform\s+sampler\w*\s+\w+\s*;\s*\/\/\s*(\{.*\})/g)) {
      const annotation = parse(Buffer.from(match[1]));
      if (typeof annotation?.default === 'string') await texture(annotation.default);
    }
  }
  async function shader(name) {
    if (typeof name !== 'string' || !name) return;
    await source('shaders/' + name + '.vert');
    await source('shaders/' + name + '.frag');
  }
  async function material(path) {
    const data = await need(path),
      json = data && parse(data);
    for (const pass of Array.isArray(json?.passes) ? json.passes : []) {
      await shader(pass?.shader);
      for (const name of Array.isArray(pass?.textures) ? pass.textures : []) await texture(name);
    }
  }
  async function model(path) {
    const data = await need(path),
      json = data && parse(data);
    if (typeof json?.material === 'string') await material(json.material);
    if (typeof json?.puppet === 'string') await need(json.puppet);
  }
  async function effect(path, instance) {
    const data = await need(path),
      json = data && parse(data);
    for (const pass of Array.isArray(json?.passes) ? json.passes : [])
      if (typeof pass?.material === 'string') await material(pass.material);
    for (const dependency of Array.isArray(json?.dependencies) ? json.dependencies : [])
      if (typeof dependency === 'string') await (/\.json$/i.test(dependency) ? material(dependency) : need(dependency));
    for (const pass of Array.isArray(instance?.passes) ? instance.passes : [])
      for (const name of Array.isArray(pass?.textures) ? pass.textures : []) await texture(name);
  }
  async function particle(path, depth = 0) {
    const data = await need(path),
      json = data && parse(data);
    if (typeof json?.material === 'string') await material(json.material);
    if (depth < 8)
      for (const child of Array.isArray(json?.children) ? json.children : [])
        if (typeof child?.name === 'string') await particle(child.name, depth + 1);
  }
  for (const path of ALWAYS) await need(path);
  for (const object of Array.isArray(scene?.objects) ? scene.objects : []) {
    if (!object || typeof object !== 'object') continue;
    if (typeof object.image === 'string') await model(object.image);
    if (typeof object.model === 'string') await model(object.model);
    if (typeof object.particle === 'string') await particle(object.particle);
    for (const item of Array.isArray(object.effects) ? object.effects : [])
      if (typeof item?.file === 'string') await effect(item.file, item);
    if (object.text !== undefined) {
      const font =
        typeof object.font === 'string'
          ? object.font
          : typeof object.font?.value === 'string'
            ? object.font.value
            : null;
      if (font && !/^systemfont/i.test(font)) await need(font);
    }
  }
  return taken;
}
