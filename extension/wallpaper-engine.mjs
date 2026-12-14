// A local Wallpaper Engine installation: where it is, and bounded read access to its own
// assets folder. Scene packages do not carry the engine's base assets (particle textures, the
// fonts it ships, util models, shader headers); when the engine is installed they are read
// from there at import, otherwise the renderer's built-in approximations are used.
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

const APP_ID = '431960';
const run = (file, args) =>
  new Promise(done =>
    execFile(file, args, { windowsHide: true, timeout: 5000, encoding: 'utf8' }, (error, stdout) =>
      done(error ? '' : stdout)
    )
  );
const isDirectory = async path => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};
async function steamRoots() {
  const roots = [];
  if (process.platform === 'win32')
    for (const [key, name] of [
      ['HKCU\\Software\\Valve\\Steam', 'SteamPath'],
      ['HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'],
      ['HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath']
    ]) {
      const match = new RegExp('\\s' + name + '\\s+REG_SZ\\s+(.+?)\\s*$', 'mi').exec(
        await run('reg', ['query', key, '/v', name])
      );
      if (match) roots.push(match[1]);
    }
  const libraries = [];
  for (const root of roots) {
    libraries.push(root);
    try {
      const text = await readFile(join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const match of text.matchAll(/"path"\s+"([^"]+)"/g)) libraries.push(match[1].replace(/\\\\/g, '\\'));
    } catch {}
  }
  return [...new Set(libraries.map(path => resolve(path)))];
}
let located;
// { root, assets, workshop } of the installed engine, or null. root: the wallpaper_engine
// folder; assets: its assets folder; workshop: the folder with the subscribed items (may be
// null). WALLPAPER_ENGINE_DIR overrides the search (tests, portable copies).
export function locateWallpaperEngine({ refresh = false } = {}) {
  if (!located || refresh)
    located = (async () => {
      const candidates = [];
      if (process.env.WALLPAPER_ENGINE_DIR)
        candidates.push({ root: resolve(process.env.WALLPAPER_ENGINE_DIR), library: null });
      const libraries = await steamRoots();
      for (const library of libraries)
        candidates.push({ root: join(library, 'steamapps', 'common', 'wallpaper_engine'), library });
      for (const { root } of candidates) {
        const assets = join(root, 'assets');
        if (!(await isDirectory(join(assets, 'shaders'))) || !(await isDirectory(join(assets, 'materials')))) continue;
        let workshop = null;
        for (const library of libraries) {
          const path = join(library, 'steamapps', 'workshop', 'content', APP_ID);
          if (await isDirectory(path)) {
            workshop = path;
            break;
          }
        }
        return { root, assets, workshop };
      }
      return null;
    })();
  return located;
}
// The option values the user set for a Workshop wallpaper in Wallpaper Engine itself, read
// (never written) from the engine's config.json: <user>.wproperties["<library>/steamapps/
// workshop/content/431960/<id>/scene.pkg"].Monitor0 = { optionName: value, ... }. An import
// that took only the author's project.json defaults showed what the user had switched off
// there (the Elaina day-night scene's author notice, "提示框 prompt box") and the author's
// placeholder texts instead of the user's own. Returns the raw values (the caller validates
// them against the scene's definitions), or {} when there is no engine, config or entry.
// configPath overrides the search (tests).
export async function wallpaperEngineValues(workshopId, { configPath, user = process.env.USERNAME } = {}) {
  if (!/^\d{1,20}$/.test(String(workshopId ?? ''))) return {};
  try {
    const path = configPath ?? join((await locateWallpaperEngine())?.root ?? '', 'config.json');
    if (!isAbsolute(path)) return {};
    const info = await stat(path);
    if (!info.isFile() || info.size > 16 * 1024 * 1024) return {};
    const config = JSON.parse((await readFile(path, 'utf8')).replace(/^﻿/, ''));
    if (!config || typeof config !== 'object') return {};
    const suffix = `/${APP_ID}/${workshopId}/scene.pkg`;
    // This Windows user's own settings first; the engine keys its sections by user name.
    const sections = Object.entries(config).sort(([a], [b]) => (b === user) - (a === user));
    for (const [, section] of sections) {
      const entries = section && typeof section === 'object' ? section.wproperties : null;
      if (!entries || typeof entries !== 'object') continue;
      for (const [key, monitors] of Object.entries(entries)) {
        if (!key.replace(/\\/g, '/').toLowerCase().endsWith(suffix) || !monitors || typeof monitors !== 'object')
          continue;
        const values = monitors.Monitor0 ?? Object.values(monitors).find(value => value && typeof value === 'object');
        if (values && typeof values === 'object' && !Array.isArray(values)) return { ...values };
      }
    }
  } catch {}
  return {};
}
// The frame-rate cap the user set in Wallpaper Engine (Settings > Performance > FPS), read (never
// written) from its config.json: <user>.general.user.fps. Scenes are drawn by the running engine,
// so they and their mouse interactions never update faster than this. Returns the number, or
// null when there is no engine, config or value. configPath overrides the search (tests).
export async function wallpaperEngineFrameCap({ configPath, user = process.env.USERNAME } = {}) {
  try {
    const path = configPath ?? join((await locateWallpaperEngine())?.root ?? '', 'config.json');
    if (!isAbsolute(path)) return null;
    const info = await stat(path);
    if (!info.isFile() || info.size > 16 * 1024 * 1024) return null;
    const config = JSON.parse((await readFile(path, 'utf8')).replace(/^﻿/, ''));
    if (!config || typeof config !== 'object') return null;
    const sections = Object.entries(config).sort(([a], [b]) => (b === user) - (a === user));
    for (const [, section] of sections) {
      const fps = section && typeof section === 'object' ? section.general?.user?.fps : undefined;
      if (Number.isFinite(fps) && fps > 0 && fps <= 1000) return Math.round(fps);
    }
  } catch {}
  return null;
}
// A reader for files of the engine's assets folder: read(relativePath) gives the bytes, or
// null when the file is not there, is larger than maxBytes, or the path leaves the folder.
export function engineAssetReader(assets, { maxBytes = 48 * 1024 * 1024 } = {}) {
  const base = resolve(assets),
    cache = new Map();
  return function read(path) {
    if (typeof path !== 'string' || !path || path.length > 240 || /[\\\x00-\x1f<>:"|?*]/.test(path))
      return Promise.resolve(null);
    const key = path.toLowerCase();
    if (!cache.has(key))
      cache.set(
        key,
        (async () => {
          const target = resolve(base, ...path.split('/')),
            inside = relative(base, target);
          if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null;
          try {
            const info = await stat(target);
            if (!info.isFile() || info.size > maxBytes) return null;
            return await readFile(target);
          } catch {
            return null;
          }
        })()
      );
    return cache.get(key);
  };
}
