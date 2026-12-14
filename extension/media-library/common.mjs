import defaults from '../../shared/defaults.js';
// Helpers and limits shared by the parts of the library store (media-library.mjs).
import { mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { packageVersion, verifyPackage } from '../native-package.mjs';
import { SCENE_PKG_MIME, SCENE_PORTABLE_MIME } from '../scene-package.mjs';

// Moving a folder fails on Windows while any file in it is open, and a file can stay open a
// moment after its reader is done (a preview's last read, a virus scanner looking at a
// large file that was just written). Retry briefly to let those handles close
// before reporting an import failure.
export async function renameSettled(from, to, attempts = 12) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= attempts) throw error;
      await new Promise(done => setTimeout(done, Math.min(1000, 100 * attempt)));
    }
  }
}

export const MAX_MEDIA_BYTES = defaults.mediaBytes;
export const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const MAX_THUMBNAIL_BYTES = 512 * 1024;
export const MIME = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['video/ogg', '.ogv'],
  ['video/quicktime', '.mov'],
  [SCENE_PKG_MIME, '.pkg'],
  [SCENE_PORTABLE_MIME, '.zl-prelude-windows-scene']
]);
export const POSTER_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
export function checkSizes(item, original, data, poster) {
  if (!original.isFile() || !original.size || (item.bytes !== undefined && original.size !== item.bytes))
    throw new Error('素材原件为空或大小不匹配。');
  if (
    !poster.isFile() ||
    !poster.size ||
    poster.size > defaults.artworkBytes ||
    !POSTER_EXT[data.posterMime] ||
    (data.posterBytes !== undefined && poster.size !== data.posterBytes)
  )
    throw new Error('封面格式或大小不匹配。');
}
// 只缓存已核验的文件身份和摘要。文件本身、贴图和场景数据都不驻留。
const verifiedPackages = new WeakMap();
export class PendingPackageCheck extends Error {
  constructor(check) {
    super('需要在素材库写锁外校验内部 PKG。');
    this.check = check;
  }
}

// 未命中时退出未写盘的事务。校验完重新读取最新清单，版本和文件身份仍须匹配。
export async function lockedWithPackageChecks(store, transaction) {
  const failures = new Map();
  for (let attempt = 0; attempt <= 10; attempt++) {
    try {
      return await store.locked(() => transaction(failures));
    } catch (error) {
      if (!(error instanceof PendingPackageCheck)) throw error;
      await error.check();
    }
  }
  fail('素材在校验期间反复变化，请稍后重试。', 409, 'MEDIA_CHANGED');
}

// 首次实际播放时可补记缺失的验证结果。缓存缺失或不可写不影响播放，
// 不修改原有 prepared.json，也不为已被移走的素材重建目录。
async function savePackageProof(store, file, proof) {
  const folder = dirname(file);
  await store.safe(folder);
  try {
    await mkdir(folder);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await store.atomic(file, { proof });
}

export async function checkPortablePkg(store, base, data, sourceHash, failures, remember = false) {
  const path = join(base, 'scene', 'native.pkg');
  const cached = verifiedPackages.get(store)?.get(path);
  const published = dirname(base) === join(store.directory, 'items');
  const file = join(base, 'native-cache', 'verified-v1.json');
  const readProof = () => store.readJson(file).catch(() => null);
  const previous = !cached && !data.nativePkgProof && published ? readProof() : null;
  await store.safe(path);
  const info = await packageVersion(path, data.nativePkgBytes);
  const proof = sourceHash + ':' + info.version;
  const result = { path, ...info, proof };
  if (data.nativePkgProof === proof) return result;
  let cache = verifiedPackages.get(store);
  if (!cache) {
    cache = new Map();
    verifiedPackages.set(store, cache);
  }
  const known = cached?.proof === proof;
  const persist = remember && !cached?.attempted;
  if (known && !persist) return result;
  const key = path + '|' + proof;
  if (failures?.has(key)) throw failures.get(key);
  function record(attempted) {
    if (cache.size >= 128 && !cache.has(path)) cache.delete(cache.keys().next().value);
    cache.set(path, { proof, attempted });
  }
  if (!known && published && (await (previous ?? readProof()))?.proof === proof) {
    record(true);
    return result;
  }
  const verify = async () => {
    if (!known) {
      await store.safe(path);
      await verifyPackage(path, sourceHash, info.size, info.version);
    }
    if (published && remember) await savePackageProof(store, file, proof).catch(() => {});
    record(remember);
  };
  if (failures)
    throw new PendingPackageCheck(async () => {
      try {
        await verify();
      } catch (error) {
        failures.set(key, error);
      }
    });
  await verify();
  return result;
}

// 固定背景保存和预览只读，只有实际选材可补记素材的验证结果。
export async function readMaterialInfo(store, item, failures, remember = false) {
  const { directory, safe, readJson, sceneRecord } = store;
  const base = join(directory, 'items', item.id),
    path = join(base, 'original' + MIME.get(item.mime)),
    posterPath = join(base, 'poster');
  const checkedStat = async file => {
    await safe(file);
    return stat(file);
  };
  const prepared = readJson(join(base, 'prepared.json'));
  async function checkManifest(manifest) {
    if (item.mime !== SCENE_PORTABLE_MIME) return;
    const data = await prepared;
    if (data.nativePkgSha256 !== undefined && data.nativePkgSha256 !== manifest.source?.sha256)
      throw new Error('内部 PKG 摘要和场景清单不匹配。');
    if (manifest.rendererProfile === defaults.nativeProfile)
      await checkPortablePkg(store, base, data, manifest.source.sha256, failures, remember);
    else if (data.nativePkgBytes !== undefined || data.nativePkgSha256 !== undefined)
      throw new Error('场景清单与已登记的内部 PKG 不匹配。');
  }
  const [data, original, posterInfo, record] = await Promise.all([
    prepared,
    checkedStat(path),
    checkedStat(posterPath),
    item.kind === 'scene' ? sceneRecord(base, { item, checkManifest }) : null
  ]);
  checkSizes(item, original, data, posterInfo);
  return { base, path, posterPath, data, posterInfo, record };
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const processQueues = new Map();
export function fail(message, status = 400, code = 'INVALID_LIBRARY_REQUEST') {
  throw Object.assign(new Error(message), { status, code, expose: true });
}
export function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // 只有进程确实不存在才允许接管它的资源。
    return error.code !== 'ESRCH';
  }
}
