// Runtime archives are a deliberately small subset of ZIP. Never extract a
// filename before the central directory, local headers and manifest agree.
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { inflateRawSync } from 'node:zlib';
import { parseStrictJson, isVersion } from './policy.mjs';

// sha256(sorted runtime paths joined with LF, excluding managed-files.json).
// The owner must explicitly review changes in runtime membership when packing.
export const MANAGED_PATHS_SHA256 = 'a7086316c4e94d4706d91a3973563d536a1d57d670ce1de3ab4c0f9dd7d757e0';
export const MANIFEST = 'managed-files.json';
export const HASH = /^[a-f0-9]{64}$/;
export const digest = data => createHash('sha256').update(data).digest('hex');
// CRC-32/ISO-HDLC. Do not require a particular minor version of Node 22.
const table = Uint32Array.from({ length:256 }, (_,value) => {
  let crc = value;
  for (let i=0; i<8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
const MiB = 1024 * 1024;
const MAX_ENTRIES = 512;
const MAX_FILE = 16 * MiB;
const MAX_EXPANDED = 64 * MiB;
const REQUIRED = [
  'product-version.json', 'extension/startup-host.exe', 'extension/app-profile.json',
  'index.template.html', 'brand/zl-prelude.png', 'LICENSE', '安装.bat', '启动动画.bat',
  '修改图片配置.bat', '删除动画.bat', 'tools/setup-brand.mjs', 'tools/settings-server.mjs',
  ...['github.mjs','storage.mjs','policy.mjs','download.mjs','transaction.mjs',
    'transaction-zip.mjs','transaction-helper.mjs','transaction-win.ps1'].map(p => 'extension/update/' + p)
];
const ROOT_FILES = new Set([
  'LICENSE','README.md','README.en.md','THIRD_PARTY_NOTICES.md','THIRD_PARTY_NOTICES.en.md',
  'index.template.html','product-version.json','brand/zl-prelude.png','style.css',
  'extension/app-profile.json','extension/startup-host.exe','extension/native-wallpaper/capture.exe',
  '修改图片配置.bat','删除动画.bat','启动动画.bat','安装.bat','预览动画.bat'
]);
const invalid = () => { throw Object.assign(new Error('Invalid managed runtime package.'), {code:'TX_INVALID'}); };
const requireValid = ok => { if (!ok) invalid(); };
const exact = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj,key));

// This is a deliberately narrow source grammar for the detached runner.
// Module declarations use standalone, semicolon-terminated named/default/
// namespace declarations with literal relative names or explicit Node builtins.
// Unexpected syntax fails closed rather than guessing at a dynamic dependency.
const runnerBase = 'extension/update/';
const runnerMain = runnerBase + 'transaction.mjs';
const runnerRoots = ['transaction-helper.mjs','transaction-win.ps1'];
const moduleName = /^[a-z][a-z0-9-]*\.mjs$/;
const runnerSourceCap = 256 * 1024;
const identifier = '[A-Za-z_$][\\w$]*';
const named = '\\{[\\s\\w$,.]*\\}';
const namespace = '\\*\\s+as\\s+' + identifier;
const binding = '(?:' + identifier + '\\s*,\\s*)?(?:' + named + '|' + namespace + ')|' + identifier;
const decl = new RegExp(
  "^[\\t ]*(?:im" + "port(?:\\s+(?:" + binding + ")\\s+from)?|ex" +
  "port\\s+(?:" + named + "|\\*(?:\\s+as\\s+" + identifier + ")?)\\s+from)" +
  "\\s*(['\"])([a-z0-9:./_-]+)\\1[\\t ]*;[\\t ]*\\r?$", 'gm'
);
function runnerText(bytes) {
  requireValid(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= runnerSourceCap);
  const source = bytes.toString('utf8');
  requireValid(Buffer.from(source,'utf8').equals(bytes));
  return source;
}
export function verifyRunnerClosure(get, expected) {
  const source = runnerText(get(runnerMain));
  const decls = [...source.matchAll(
    /^export const runnerFiles = Object\.freeze\(\[([^\]]+)\]\.map\(name => 'extension\/update\/' \+ name\)\);$/gm
  )];
  requireValid(decls.length === 1);
  const names = decls[0][1].split(',').map(x => x.trim());
  requireValid(names.length <= 32 && names.every(x => /^'[a-z][a-z0-9-]*\.(?:mjs|ps1)'$/.test(x)));
  const declared = new Set(names.map(x => runnerBase + x.slice(1,-1)));
  requireValid(declared.size === names.length &&
    (!expected || (expected.length === declared.size && [...declared].every(p => expected.includes(p)))));
  const visited = new Set();
  function visit(path) {
    if (visited.has(path)) return;
    requireValid(declared.has(path));
    visited.add(path);
    const content = runnerText(get(path));
    if (path.endsWith('.ps1')) {
      requireValid(path === runnerBase + 'transaction-win.ps1');
      return;
    }
    const imports = [];
    const rest = content.replace(decl, (_whole, _quote, specifier) => {
      imports.push(specifier);
      return '';
    }).replace(/\bimpor[t]\.meta\b/g, '');
    requireValid(!/\bimpor[t]\b|\brequir[e]\s*\(|\bcreateRequir[e]\b|\bfro[m]\s*['"]/.test(rest));
    for (const specifier of imports) {
      if (specifier.startsWith('node:')) requireValid(isBuiltin(specifier));
      else {
        requireValid(specifier.startsWith('./') && moduleName.test(specifier.slice(2)));
        visit(runnerBase + specifier.slice(2));
      }
    }
  }
  for (const name of runnerRoots) visit(runnerBase + name);
  requireValid(visited.size === declared.size && visited.has(runnerMain));
}

export function managedPath(path) {
  if (typeof path !== 'string' || !path.length || path.length > 120) return false;
  if (ROOT_FILES.has(path)) return true;
  // No assets or user runtime directories, ADS, short-name aliases, trailing
  // dots/spaces, devices, backslashes, drive/UNC paths or arbitrary nesting.
  if (!/^[a-zA-Z0-9./_-]+$/.test(path) || path.split('/').some(piece =>
    !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(piece) || piece.endsWith('.') ||
    /^(?:aux|nul|prn|con|com[0-9]|lpt[0-9])(?:\.|$)/i.test(piece))) return false;
  return /^(?:[a-z0-9-]+\.js|licenses\/[^/]+\.txt|animation\/[^/]+\.js|shared\/[^/]+\.m?js|extension\/(?:(?:media-library|update)\/)?[^/]+\.(?:m?js|css|ps1)|tools\/(?:(?:impor[t]|library-settings|server)\/)?[^/]+\.(?:m?js|css|html|ps1|psm1))$/.test(path);
}

export function parseManagedManifest(bytes) {
  const m = parseStrictJson(bytes, 160 * 1024);
  requireValid(exact(m,['schema','version','files']) && m.schema === 1 && isVersion(m.version) &&
    Array.isArray(m.files) && m.files.length > 0 && m.files.length < MAX_ENTRIES);
  const paths = new Set(), folded = new Set();
  let previous = '', total = 0;
  for (const f of m.files) {
    requireValid(exact(f,['path','size','sha256']) && managedPath(f.path) && f.path > previous &&
      !folded.has(f.path.toUpperCase()) && Number.isSafeInteger(f.size) && f.size > 0 && f.size <= MAX_FILE &&
      typeof f.sha256 === 'string' && HASH.test(f.sha256));
    total += f.size;
    requireValid(total <= MAX_EXPANDED);
    previous = f.path;
    paths.add(f.path);
    folded.add(f.path.toUpperCase());
  }
  for (const name of REQUIRED) requireValid(paths.has(name));
  return m;
}

export function checkMembership(manifest, pin = MANAGED_PATHS_SHA256) {
  requireValid(HASH.test(pin) && digest(manifest.files.map(f => f.path).join('\n')) === pin);
}

export function membershipPin(source) {
  const matches = [...source.toString('utf8').matchAll(/^export const MANAGED_PATHS_SHA256 = '([0-9a-f]{64})';\r?$/gm)];
  requireValid(matches.length === 1);
  return matches[0][1];
}

export function parseRuntimeZip(bytes) {
  try {
    requireValid(Buffer.isBuffer(bytes) && bytes.length >= 22 && bytes.length <= 32 * MiB);
    const u16 = p => bytes.readUInt16LE(p), u32 = p => bytes.readUInt32LE(p);
    const end = bytes.length - 22;
    const count = u16(end + 10), directory = u32(end + 16);
    requireValid(u32(end) === 0x06054b50 && !u16(end+20) && !u32(end+4) &&
      count === u16(end+8) && count > 0 && count <= MAX_ENTRIES && directory + u32(end+12) === end);
    const files = new Map(), folded = new Set();
    let p = directory, next = 0, total = 0;
    for (let i = 0; i < count; i++) {
      requireValid(p + 46 <= end && u32(p) === 0x02014b50);
      const flags = u16(p+8), method = u16(p+10), crc = u32(p+16);
      const packed = u32(p+20), size = u32(p+24), n = u16(p+28), attr = u32(p+38), q = u32(p+42);
      // Seekable, single-disk ZIP only. Refuse optional path-altering extra fields,
      // data descriptors, links, devices, sparse/encrypted data and directories.
      requireValid((flags & ~0x800) === 0 && (method === 0 || method === 8) &&
        n > 0 && n <= 360 && p + 46 + n <= end && !u32(p+30) && !u16(p+34) &&
        !(attr & 0x4658) && [0,0x8000].includes((attr >>> 16) & 0xf000) &&
        size > 0 && size <= MAX_FILE && packed > 0 && size <= packed * 200 &&
        (total += size) <= MAX_EXPANDED && q === next && q + 30 <= directory && u32(q) === 0x04034b50);
      const rawName = bytes.subarray(p+46, p+46+n), name = rawName.toString('utf8');
      requireValid(Buffer.from(name,'utf8').equals(rawName) && (flags || /^[\x20-\x7e]+$/.test(name)) &&
        (name === MANIFEST || managedPath(name)) && !folded.has(name.toUpperCase()));
      folded.add(name.toUpperCase());
      const start = q + 30 + n;
      next = start + packed;
      requireValid(next <= directory && !u16(q+28) && u16(q+26) === n &&
        bytes.subarray(q+4,q+28).equals(bytes.subarray(p+6,p+30)) &&
        bytes.subarray(q+30,start).equals(rawName));
      const compressed = bytes.subarray(start,next);
      let data = compressed;
      if (method === 8) {
        const result = inflateRawSync(compressed, {maxOutputLength:size, info:true});
        requireValid(result.engine.bytesWritten === packed);
        data = result.buffer;
      }
      requireValid(data.length === size && crc32(data) === crc);
      files.set(name,data);
      p += 46+n;
    }
    requireValid(next === directory && p === end && files.has(MANIFEST));
    const manifest = parseManagedManifest(files.get(MANIFEST));
    requireValid(files.size === manifest.files.length + 1);
    for (const f of manifest.files) {
      const data = files.get(f.path);
      requireValid(data?.length === f.size && digest(data) === f.sha256);
    }
    checkMembership(manifest, membershipPin(files.get('extension/update/transaction-zip.mjs')));
    verifyRunnerClosure(name => files.get(name));
    return files;
  } catch { invalid(); }
}
