// Wallpaper Engine user properties (project.json general.properties) are the author's
// scene options: day/night mode, clock style, visualiser colour and so on. Scenes read
// them through `user` bindings and engine.userProperties. Only plain, bounded data is
// kept: names, types, labels, values, ranges and options. Nothing here is executed.
import { readFile, readdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';

export const PROPERTY_LIMITS = Object.freeze({
  count: 256,
  text: 200,
  value: 1024,
  options: 64,
  condition: 300,
  projectBytes: 1024 * 1024
});
const TYPES = new Set(['bool', 'slider', 'combo', 'color', 'textinput', 'text', 'group']);
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);
const WORKSHOP_APP = '431960';

const label = value => (typeof value === 'string' ? value.slice(0, PROPERTY_LIMITS.text) : '');
const finite = value => {
  if (value === '' || value === null || typeof value === 'boolean') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const optionValue = value =>
  typeof value === 'number' && Number.isFinite(value) ? value : String(value ?? '').slice(0, PROPERTY_LIMITS.value);

// WE stores colours as "r g b" floats in 0..1; a few packs use 0..255.
export function colorValue(value) {
  const parts = (
    Array.isArray(value)
      ? value
      : String(value ?? '')
          .trim()
          .split(/\s+/)
  )
    .slice(0, 3)
    .map(Number);
  if (parts.length < 3 || parts.some(n => !Number.isFinite(n))) return null;
  const scale = parts.some(n => n > 1) ? 255 : 1;
  return parts.map(n => +clamp(n / scale, 0, 1).toFixed(5)).join(' ');
}
function boolValue(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function property(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = String(raw.type || '').toLowerCase();
  if (!TYPES.has(type)) return null;
  const out = { type, text: label(raw.text), order: finite(raw.order) ?? 0 };
  if (typeof raw.condition === 'string' && raw.condition.length <= PROPERTY_LIMITS.condition)
    out.condition = raw.condition;
  if (type === 'group' || type === 'text') return out;
  if (type === 'bool') out.value = boolValue(raw.value);
  else if (type === 'slider') {
    const a = finite(raw.min) ?? 0,
      b = finite(raw.max) ?? 100;
    out.min = Math.min(a, b);
    out.max = Math.max(a, b);
    const step = finite(raw.step);
    if (step > 0) out.step = step;
    if (raw.fraction === true) out.fraction = true;
    const precision = finite(raw.precision);
    if (Number.isInteger(precision) && precision >= 0 && precision <= 6) out.precision = precision;
    out.value = clamp(finite(raw.value) ?? out.min, out.min, out.max);
  } else if (type === 'combo') {
    const options = (Array.isArray(raw.options) ? raw.options : [])
      .slice(0, PROPERTY_LIMITS.options)
      .filter(option => option && typeof option === 'object')
      .map(option => ({ label: label(option.label), value: optionValue(option.value) }));
    if (!options.length) return null;
    out.options = options;
    const match = options.find(option => String(option.value) === String(raw.value));
    out.value = (match || options[0]).value;
  } else if (type === 'color') out.value = colorValue(raw.value) || '1 1 1';
  else if (type === 'textinput') out.value = String(raw.value ?? '').slice(0, PROPERTY_LIMITS.value);
  return out;
}

// project.json → {name: definition}, or null when it declares nothing usable.
export function sanitizeSceneProperties(project) {
  const raw = project && typeof project === 'object' ? project.general?.properties : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  for (const [name, value] of Object.entries(raw)) {
    if (count >= PROPERTY_LIMITS.count) break;
    if (!NAME.test(name) || RESERVED.has(name)) continue;
    const item = property(value);
    if (item) {
      out[name] = item;
      count++;
    }
  }
  return count ? out : null;
}

// Validates stored definitions (they are re-read from disk) with the same rules.
export function validateSceneProperties(value) {
  return value ? sanitizeSceneProperties({ general: { properties: value } }) : null;
}

function coerce(definition, value) {
  if (definition.type === 'bool') return typeof value === 'boolean' ? value : undefined;
  if (definition.type === 'slider') {
    const n = finite(value);
    return n === undefined ? undefined : clamp(n, definition.min, definition.max);
  }
  if (definition.type === 'combo') {
    const match = definition.options.find(option => String(option.value) === String(value));
    return match ? match.value : undefined;
  }
  if (definition.type === 'color') return colorValue(value) ?? undefined;
  if (definition.type === 'textinput')
    return typeof value === 'string' ? value.slice(0, PROPERTY_LIMITS.value) : undefined;
  return undefined;
}

// Keeps only overrides that name a known, editable property and differ from its default.
export function validateSceneValues(definitions, input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input))
    throw Object.assign(new Error('场景选项格式无效。'), {
      status: 400,
      code: 'INVALID_SCENE_PROPERTIES',
      expose: true
    });
  const out = {};
  for (const [name, value] of Object.entries(input).slice(0, PROPERTY_LIMITS.count)) {
    const definition = definitions && Object.hasOwn(definitions, name) ? definitions[name] : null;
    if (!definition || !('value' in definition)) continue;
    const next = coerce(definition, value);
    if (next !== undefined && next !== definition.value) out[name] = next;
  }
  return out;
}

// The engine resolves `user` bindings from these entries; overridden values must win
// over the static value written next to the binding, which `userOverridden` signals.
export function mergeSceneProperties(definitions, values = {}) {
  if (!definitions) return null;
  const out = {};
  for (const [name, definition] of Object.entries(definitions)) {
    out[name] = {
      ...definition,
      ...(definition.options ? { options: definition.options.map(option => ({ ...option })) } : {})
    };
    if (Object.hasOwn(values, name) && 'value' in definition) {
      out[name].value = values[name];
      out[name].userOverridden = true;
    }
  }
  return out;
}

export function userPropertyCount(definitions) {
  return definitions
    ? Object.entries(definitions).filter(([name, item]) => 'value' in item && name !== 'schemecolor').length
    : 0;
}

// Workshop items keep project.json next to scene.pkg. When a user imports only the
// .pkg, the same bytes are looked up in the local Steam Workshop folders (read-only,
// size first, then SHA-256) so the author's options are not silently lost.
async function registrySteamPath() {
  if (process.platform !== 'win32') return null;
  return new Promise(done =>
    execFile(
      'reg',
      ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'],
      { windowsHide: true, timeout: 3000 },
      (error, stdout) => done(error ? null : /SteamPath\s+REG_SZ\s+(.+)/.exec(String(stdout))?.[1]?.trim() || null)
    )
  );
}
export async function steamLibraries({ steamPath } = {}) {
  const roots = [];
  const add = path => {
    if (typeof path !== 'string' || !path.trim()) return;
    const value = resolve(path.trim());
    if (!roots.some(root => root.toLowerCase() === value.toLowerCase())) roots.push(value);
  };
  add(steamPath === undefined ? await registrySteamPath() : steamPath);
  if (steamPath === undefined && process.platform === 'win32') add('C:\\Program Files (x86)\\Steam');
  for (const root of [...roots]) {
    try {
      const vdf = await readFile(join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const match of vdf.slice(0, 256 * 1024).matchAll(/"path"\s+"([^"]{1,400})"/g))
        add(match[1].replace(/\\\\/g, '\\'));
    } catch {}
  }
  return roots.slice(0, 16);
}
async function sha256File(path, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    if (signal?.aborted) throw Object.assign(new Error('已取消。'), { name: 'AbortError' });
    hash.update(chunk);
  }
  return hash.digest('hex');
}
export async function findWorkshopProject({ bytes, sha256 }, { signal, libraries } = {}) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || !/^[a-f0-9]{64}$/.test(sha256 || '')) return null;
  for (const root of libraries || (await steamLibraries())) {
    const folder = join(root, 'steamapps', 'workshop', 'content', WORKSHOP_APP);
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.slice(0, 5000)) {
      if (signal?.aborted) return null;
      if (!entry.isDirectory() || !/^\d{1,20}$/.test(entry.name)) continue;
      const item = join(folder, entry.name);
      let info;
      try {
        info = await stat(join(item, 'scene.pkg'));
      } catch {
        continue;
      }
      if (!info.isFile() || info.size !== bytes) continue;
      try {
        if ((await sha256File(join(item, 'scene.pkg'), signal)) !== sha256) continue;
      } catch {
        continue;
      }
      try {
        const projectInfo = await stat(join(item, 'project.json'));
        if (!projectInfo.isFile() || projectInfo.size > PROPERTY_LIMITS.projectBytes) return null;
        const project = JSON.parse((await readFile(join(item, 'project.json'), 'utf8')).replace(/^\uFEFF/, ''));
        return project && typeof project === 'object' && !Array.isArray(project)
          ? { project, workshopId: entry.name }
          : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}
