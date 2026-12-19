// Selection: what the next start shows (fixed or rotation queue), native posters, material
// and asset files for the page, the native window item and scene export.
// Part of the library store: createLibraryStore (media-library.mjs) builds the store from
// these parts in order. The functions are the store's own, moved here unchanged; a part sees
// the earlier parts' names through `store`.
import { requireSceneAccess, sceneRestricted } from '../update/guards.mjs';
import { readFile, open, stat, readdir, copyFile } from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { validateSettings, validateScenePlayback, DEFAULT_SCENE_PLAYBACK } from '../settings-file.mjs';
import { SCENE_PKG_MIME, SCENE_PORTABLE_MIME, writeSceneZip } from '../scene-package.mjs';
import { checkAbort, crc32, decodePng } from '../scene-assets.mjs';
import { isCompatScene, scenePosterAsset, sceneStats } from '../scene-compat-package.mjs';
import { getSceneCover } from '../scene-thumbnail.mjs';
import { hasNativePointerInteractions, nativeInteractionIds } from '../scene-interactions.mjs';
import { inspectNativePackage, nativeManifest, nativeProfile } from '../native-wallpaper.mjs';
import { mergeSceneProperties } from '../scene-properties.mjs';
import { inspectNativeFile } from '../native-package.mjs';
import {
  ID,
  MIME,
  POSTER_EXT,
  fail,
  running,
  checkSizes,
  checkPortablePkg,
  readMaterialInfo,
  lockedWithPackageChecks,
  PendingPackageCheck
} from './common.mjs';

export function createLibrarySelection(store) {
  const {
    directory,
    manifest,
    safe,
    readJson,
    quarantine,
    atomic,
    read,
    locked,
    fileIdentity,
    sameIdentity,
    matchesRotation,
    sceneRecord,
    readProperties,
    originalCover,
    recoverStoredScene
  } = store;
  // 只记住上次命中的文件名，每次仍重新核对封面、副本和源文件的身份。
  let lastSidecar;
  async function nativePoster(base, source, mime, sourceInfo) {
    const identity = fileIdentity(sourceInfo),
      extension = POSTER_EXT[mime];
    // The app protocol rejects extensionless files. Keep the authoritative
    // poster intact and publish a byte-for-byte copy with its MIME extension.
    // Per-copy sidecars avoid nested state locks and concurrent overwrites.
    const candidates = await readdir(base);
    const preferred = lastSidecar ? candidates.indexOf(lastSidecar) : -1;
    if (preferred > 0) [candidates[0], candidates[preferred]] = [candidates[preferred], candidates[0]];
    for (const name of candidates) {
      if (!/^poster-native-[a-f0-9-]{36}\.json$/.test(name)) continue;
      try {
        const record = await readJson(join(base, name));
        if (record.version !== 1 || record.mime !== mime || !sameIdentity(record.source, identity)) continue;
        const path = join(base, name.slice(0, -5) + extension);
        await Promise.all([safe(path), safe(source)]);
        const [info, current] = await Promise.all([stat(path), stat(source)]);
        if (info.isFile() && info.size === sourceInfo.size && sameIdentity(record.copy, fileIdentity(info))) {
          if (!sameIdentity(identity, fileIdentity(current))) throw new Error('Poster changed during preparation');
          lastSidecar = name;
          return { path, mime };
        }
      } catch {}
    }
    const stem = 'poster-native-' + randomUUID(),
      path = join(base, stem + extension),
      sidecar = join(base, stem + '.json');
    let copied = false,
      recorded = false;
    try {
      await safe(path);
      await safe(sidecar);
      await copyFile(source, path, constants.COPYFILE_EXCL);
      copied = true;
      await safe(source);
      await safe(path);
      const after = await stat(source),
        copy = await stat(path);
      if (!sameIdentity(identity, fileIdentity(after)) || !copy.isFile() || copy.size !== sourceInfo.size)
        throw new Error('Poster changed during preparation');
      const handle = await open(sidecar, 'wx');
      recorded = true;
      try {
        await handle.writeFile(JSON.stringify({ version: 1, mime, source: identity, copy: fileIdentity(copy) }));
      } finally {
        await handle.close();
      }
      lastSidecar = stem + '.json';
      return { path, mime };
    } catch (error) {
      // Only this call's unpublished files can be retired here. Published old
      // copies may still be decoded by an open window and remain with the item.
      if (recorded) await quarantine(sidecar, 'failed-poster-reference');
      if (copied) await quarantine(path, 'failed-poster-copy');
      throw error;
    }
  }
  // The opening's line geometry needs only the poster dimensions. Read and check
  // the PNG IHDR, not the full artwork, before the renderer even exists. Do not
  // guess the size from the scene: a user may have selected a different poster.
  async function posterDimensions(path, identity) {
    if (identity.size < 45) return null;
    const handle = await open(path, 'r');
    try {
      const header = Buffer.alloc(33);
      if (
        !sameIdentity(fileIdentity(identity), fileIdentity(await handle.stat())) ||
        (await handle.read(header, 0, header.length, 0)).bytesRead !== header.length ||
        header.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
        crc32(header.subarray(12, 29)) !== header.readUInt32BE(29)
      )
        return null;
      const width = header.readUInt32BE(16),
        height = header.readUInt32BE(20);
      return width && height && width <= 16384 && height <= 16384 && width * height <= 67108864
        ? { width, height }
        : null;
    } finally {
      await handle.close();
    }
  }
  // A paused scene is not a broken item. No original, package manifest,
  // native cache or engine is touched, even if the old scene has vanished.
  async function pausedScene(s, item) {
    const base = join(directory, 'items', item.id);
    const fallback = { restricted: true, media: null, error: '互动场景已暂停，请打开更新中心。' };
    try {
      const metadata = join(base, 'prepared.json'), poster = join(base, 'poster');
      await safe(metadata);
      if ((await stat(metadata)).size > 8 * 1024 * 1024) throw new Error();
      const data = await readJson(metadata);
      if (!Object.hasOwn(POSTER_EXT, data.posterMime) || !Number.isSafeInteger(data.posterBytes) ||
          data.posterBytes < 1 || data.posterBytes > 32 * 1024 * 1024 || !data.posterSha256) throw new Error();
      await safe(poster);
      const info = await stat(poster);
      if (!info.isFile() || info.size !== data.posterBytes) throw new Error();
      const bytes = await readFile(poster);
      if (bytes.length !== info.size || createHash('sha256').update(bytes).digest('hex') !== data.posterSha256)
        throw new Error();
      const images = validateSettings({
        artwork: `data:${data.posterMime};base64,${bytes.toString('base64')}`,
        contours: data.contours, contourWeights: data.contourWeights, backgroundFit: s.backgroundFit,
        wallpaperStrength: s.wallpaperStrength, artworkSubtitle: s.artworkSubtitle, introSpeed: s.introSpeed ?? 1
      });
      return { ...fallback, images };
    } catch {
      return { ...fallback, blank: true, images: {} };
    }
  }
  const transientCodes = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'EIO', 'ETIMEDOUT']);
  async function material(s, id, assetReferences, failures, remember) {
    const item = s?.items.find(i => i.id === id);
    if (!item) return { blank: true, images: {}, media: null };
    if (item.kind === 'scene' && sceneRestricted(store.root)) return pausedScene(s, item);
    try {
      if (item.needsRecheck) throw new Error('请先重新检查素材。');
      const { base, path, posterPath, data, posterInfo, record } = await readMaterialInfo(
        store,
        item,
        failures,
        remember
      );
      const dimensions =
        assetReferences && data.posterMime === 'image/png'
          ? posterDimensions(posterPath, posterInfo).catch(() => null)
          : null;
      // The installed renderer reads the same original poster bytes directly.
      // Editor/preview callers keep the established data-URL response by default.
      let artworkAsset = null;
      if (assetReferences) {
        try {
          artworkAsset = await nativePoster(base, posterPath, data.posterMime, posterInfo);
        } catch (error) {
          // A cache is optional. Low disk space or a read-only item directory
          // must not disable an otherwise valid image in the rotation queue.
          if (!['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'EDQUOT', 'EMFILE', 'ENFILE', 'EBUSY'].includes(error.code))
            throw error;
          await safe(posterPath);
          if (!sameIdentity(fileIdentity(posterInfo), fileIdentity(await stat(posterPath)))) throw error;
        }
      }
      const artwork = artworkAsset
        ? null
        : `data:${data.posterMime};base64,${(await readFile(posterPath)).toString('base64')}`;
      const artworkSize = artworkAsset && (await dimensions);
      let scene = record;
      if (scene) {
        scene.properties = mergeSceneProperties(scene.properties, item.sceneValues || {});
        if (Array.isArray(item.interactions)) scene.interactions = nativeInteractionIds(item.interactions);
      }
      let warning;
      if (scene && (item.mime === SCENE_PKG_MIME || scene.manifest.rendererProfile === nativeProfile)) {
        scene.nativeSource = item.mime === SCENE_PKG_MIME ? path : join(base, 'scene', 'native.pkg');
        if (item.mime === SCENE_PKG_MIME) await safe(scene.nativeSource);
        scene.manifest = { ...scene.manifest, rendererProfile: nativeProfile, stats: sceneStats(scene.manifest) };
      } else if (scene && item.mime === SCENE_PORTABLE_MIME) {
        if (isCompatScene(scene.manifest)) {
          scene.nativeSource = await recoverStoredScene(base, path);
          scene.manifest = { ...scene.manifest, rendererProfile: nativeProfile, stats: sceneStats(scene.manifest) };
        } else {
          warning = '此场景包只有贴图，缺少原始 PKG。已显示原封面，导入作者的原始 PKG 可恢复动态播放。';
          scene = null;
        }
      }
      if (scene?.nativeSource) {
        scene.manifest.pointerInteractions = hasNativePointerInteractions(
          scene.interactions,
          s.scenePlayback?.sceneScripts
        );
        scene.manifest.pointerPress = !!scene.interactions?.some(id => /^(events|button):/.test(id));
      }
      return {
        images: {
          ...(artwork ? { artwork } : {}),
          ...(artworkSize ? { artworkSize } : {}),
          contours: data.contours,
          contourWeights: data.contourWeights,
          backgroundFit: s.backgroundFit,
          wallpaperStrength: s.wallpaperStrength,
          artworkSubtitle: s.artworkSubtitle,
          introSpeed: s.introSpeed ?? 1,
          scenePlayback: {
            ...validateScenePlayback(s.scenePlayback ?? DEFAULT_SCENE_PLAYBACK),
            ...(scene?.interactions?.length ? { pointerMove: true } : {}),
            ...(scene?.manifest.pointerPress ? { pointerClick: true } : {})
          }
        },
        ...(artworkAsset ? { artworkAsset } : {}),
        ...(scene ? { scene } : {}),
        ...(warning ? { error: warning } : {}),
        media: { path, mime: item.mime, kind: item.kind, animated: item.animated, bytes: item.bytes },
        item
      };
    } catch (error) {
      if (error.code === 'UPDATE_REQUIRED') return pausedScene(s, item);
      if (error instanceof PendingPackageCheck) throw error;
      const temporary = transientCodes.has(error.code);
      return {
        blank: true,
        unavailable: true,
        temporary,
        images: {},
        media: null,
        error: temporary ? '素材暂时无法读取，将自动重试。' : '素材缺失或损坏，请在设置中重新检查。'
      };
    }
  }
  function nextQueue(s, attempted = new Set()) {
    const now = Date.now();
    const enabled = s.items
        .filter(
          i =>
            i.enabled &&
            !i.needsRecheck &&
            !attempted.has(i.id) &&
            (!i.unavailable || !(i.retryAfter > now)) &&
            matchesRotation(i, s.rotationType ?? 'mixed')
        )
        .map(i => i.id),
      set = new Set(enabled);
    let queue = [...new Set(s.remaining.filter(id => set.has(id)))];
    if (!queue.length) {
      queue = [...enabled];
      if (s.order === 'random') {
        const scores = new Map(
          queue.map(id => [
            id,
            createHash('sha256')
              .update(`${s.shuffleSeed || 'library'}:${s.cycle || 0}:${id}`)
              .digest('hex')
          ])
        );
        queue.sort((a, b) => scores.get(a).localeCompare(scores.get(b)));
      }
      if (queue.length > 1 && queue[0] === s.lastId) [queue[0], queue[1]] = [queue[1], queue[0]];
    }
    return queue;
  }
  async function prepareSelection({ consume = false, id, assetReferences = false } = {}) {
    const snapshot = await read();
    if (id !== undefined && !ID.test(id)) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
    if (!snapshot) {
      if (id !== undefined) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
      return {
        blank: true,
        images: {},
        media: null,
        selectionId: null,
        mode: 'fixed',
        revision: 0,
        commit: async () => false,
        rollback: async () => false
      };
    }
    const select = async (s, write, failures) => {
      if (id !== undefined && s.mode === 'fixed' && id !== s.fixedId)
        fail('固定模式仅允许查看已选定的素材。', 403, 'FIXED_MEDIA_PRIVATE');
      if (id !== undefined && !s.items.some(i => i.id === id)) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
      if (write && s.lease && s.lease.expires > Date.now() && running(s.lease.pid))
        return { blank: true, busy: true, images: {}, media: null, revision: s.revision, selectionId: null };
      const rotating = s.mode === 'rotation' && id === undefined;
      const attempted = new Set();
      let queue = rotating ? nextQueue(s, attempted) : [];
      let chosen = rotating ? queue[0] : (id ?? s.fixedId);
      const pick = idToRead => material(s, idToRead, assetReferences, failures, consume && id === undefined);
      let selected = await pick(chosen),
        changed = false;
      if (rotating) {
        // 队尾失败时可以开启下一轮，单次启动至多尝试八个不同素材，预览不改清单。
        while (selected.unavailable && chosen) {
          attempted.add(chosen);
          if (write) {
            const item = s.items.find(i => i.id === chosen);
            const failures = Math.min(6, (item.readFailures || 0) + 1);
            item.unavailable = true;
            item.readFailures = failures;
            // 第一次临时读失败在下一轮重试。反复失败或损坏的文件分级退避。
            const delay =
              selected.temporary && failures === 1
                ? 0
                : Math.min(1800000, (selected.temporary ? 5000 : 60000) * 2 ** (failures - 1));
            item.retryAfter = Date.now() + delay;
            changed = true;
          }
          queue.shift();
          if (!queue.length) {
            // 预览和启动使用同一轮的随机种子。read() 返回独立快照，仅正式启动写回。
            s.cycle = (s.cycle || 0) + 1;
            queue = nextQueue({ ...s, remaining: [] }, attempted);
          }
          if (!queue.length || attempted.size >= 8) {
            chosen = null;
            selected = { blank: true, images: {}, media: null, error: selected.error };
            break;
          }
          chosen = queue[0];
          selected = await pick(chosen);
        }
        if (write && selected.item?.unavailable) {
          delete selected.item.unavailable;
          delete selected.item.readFailures;
          delete selected.item.retryAfter;
          changed = true;
        }
        if (changed) s.revision++;
      }
      const base = { ...selected, selectionId: chosen ?? null, revision: s.revision, mode: s.mode };
      if (selected.restricted) return base; // Keep the original queue and take no lease.
      if (!write || s.mode === 'fixed' || id !== undefined || selected.blank) {
        if (write && changed) {
          s.remaining = queue;
          await atomic(manifest, s);
        }
        return base;
      }
      const lease = {
        token: randomUUID(),
        id: chosen,
        revision: s.revision,
        pid: process.pid,
        expires: Date.now() + 120000
      };
      s.remaining = queue;
      s.lease = lease;
      await atomic(manifest, s);
      return { ...base, lease: lease.token };
    };
    const selection =
      consume && snapshot.mode === 'rotation' && id === undefined
        ? await lockedWithPackageChecks(store, async failures => select(await read(), true, failures))
        : await select(snapshot, false);
    async function finish(commit) {
      if (!selection.lease) return false;
      return locked(async () => {
        const s = await read();
        if (!s || s.revision !== selection.revision || s.lease?.token !== selection.lease) return false;
        // An emergency can arrive between preparation and the first frame.
        // Release only our lease, without consuming the newly restricted scene.
        if (commit && selection.item?.kind === 'scene' && sceneRestricted(store.root)) commit = false;
        if (commit) {
          s.remaining = s.remaining.filter(id => id !== selection.selectionId);
          s.lastId = selection.selectionId;
          if (!s.remaining.length) s.cycle = (s.cycle || 0) + 1;
        }
        s.lease = null;
        await atomic(manifest, s);
        return true;
      });
    }
    return { ...selection, commit: () => finish(true), rollback: () => finish(false) };
  }
  async function nativeWindowItem(id, { allowBrowse = false } = {}) {
    if (typeof id !== 'string' || !ID.test(id)) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
    const s = await read(),
      item = s?.items.find(entry => entry.id === id);
    if (!item) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
    if (s.mode === 'fixed' && id !== s.fixedId && !allowBrowse)
      fail('固定模式已阻止其它素材。', 403, 'FIXED_MEDIA_PRIVATE');
    if (!['scene', 'video'].includes(item.kind)) fail('普通图片没有可启动的原版场景。', 400, 'NATIVE_WINDOW_KIND');
    const base = join(directory, 'items', id);
    let path = join(base, 'original' + MIME.get(item.mime));
    let properties;
    if (item.kind === 'scene') {
      requireSceneAccess(store.root);
      if (s.scenePlayback?.sceneScripts === false)
        fail('原版窗口会运行作者脚本。请先在播放设置中允许场景脚本并保存。', 403, 'NATIVE_WINDOW_SCRIPTS_DISABLED');
      if (item.mime !== SCENE_PKG_MIME) {
        const { manifest, properties: definitions } = await sceneRecord(base, { item });
        if (manifest.rendererProfile === nativeProfile) {
          if (item.needsRecheck) fail('这份场景尚未通过校验，请先重新检查。', 409, 'MEDIA_RECHECK_REQUIRED');
          let pkg;
          try {
            const data = await readJson(join(base, 'prepared.json'));
            if (data.nativePkgSha256 !== undefined && data.nativePkgSha256 !== manifest.source.sha256)
              throw new Error('场景清单已变化。');
            pkg = await checkPortablePkg(store, base, data, manifest.source.sha256);
          } catch {
            fail('无法读取便携场景的内部 PKG，请修复后重新检查。', 409, 'MEDIA_RECHECK_REQUIRED');
          }
          return {
            path: pkg.path,
            nativePkgBytes: pkg.size,
            nativePkgSha256: manifest.source.sha256,
            kind: item.kind,
            properties: mergeSceneProperties(definitions, item.sceneValues)
          };
        }
        if (isCompatScene(manifest)) path = await recoverStoredScene(base, path);
        else fail('这个便携包没有可恢复的原版场景，请导入作者的原始 PKG。', 400, 'NATIVE_WINDOW_NO_SOURCE');
      }
      const record = await readProperties(base, item);
      properties = mergeSceneProperties(record?.definitions, item.sceneValues);
    }
    await safe(path);
    const original = await stat(path);
    if (!original.isFile() || !original.size || (item.mime === SCENE_PKG_MIME && original.size !== item.bytes))
      fail('原版素材无效，请重新导入。', 404, 'INVALID_MEDIA');
    return { path, kind: item.kind, properties };
  }
  async function getAsset(id, part, { allowBrowse = false } = {}) {
    if (
      !ID.test(id) ||
      typeof part !== 'string' ||
      (!['poster', 'original', 'thumbnail', 'scene-cover'].includes(part) && !/^scene:[a-z][a-z0-9-]{0,63}$/.test(part))
    )
      fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
    const s = await read(),
      item = s?.items.find(i => i.id === id);
    if (!item) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
    if (s.mode === 'fixed' && id !== s.fixedId && !allowBrowse)
      fail('固定模式已阻止其它素材。', 403, 'FIXED_MEDIA_PRIVATE');
    const base = join(directory, 'items', id);
    if (item.kind === 'scene' && !['poster', 'thumbnail'].includes(part)) requireSceneAccess(store.root);
    let name = 'original' + MIME.get(item.mime),
      mime = item.mime;
    if (part === 'scene-cover') {
      if (item.kind !== 'scene') fail('场景资源不存在。', 404, 'MEDIA_NOT_FOUND');
      const result = await sceneRecord(base, { item }),
        asset = scenePosterAsset(result.manifest),
        source = result.assets.find(a => a.id === asset?.id);
      if (!asset || !source) fail('场景主图不存在。', 404, 'MEDIA_NOT_FOUND');
      return getSceneCover({ base, asset, sourcePath: source.path, safe, quarantine });
    }
    if (part.startsWith('scene:')) {
      if (item.kind !== 'scene') fail('场景资源不存在。', 404, 'MEDIA_NOT_FOUND');
      const result = await sceneRecord(base, { item }),
        asset = result.assets.find(a => a.id === part.slice(6));
      if (!asset) fail('场景资源不存在。', 404, 'MEDIA_NOT_FOUND');
      return { ...asset, size: asset.bytes };
    }
    if (part !== 'original') {
      const prepared = await readJson(join(base, 'prepared.json'));
      name = 'poster';
      mime = prepared.posterMime;
      if (part === 'thumbnail' && POSTER_EXT[prepared.thumbnailMime]) {
        await safe(join(base, 'thumbnail'));
        try {
          if ((await stat(join(base, 'thumbnail'))).isFile()) {
            name = 'thumbnail';
            mime = prepared.thumbnailMime;
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      if (!POSTER_EXT[mime]) fail('图片首帧无法读取，请重新导入。', 404, 'INVALID_MEDIA');
    }
    const path = join(base, name);
    await safe(path);
    const info = await stat(path);
    if (!info.isFile() || !info.size) fail('素材无效。', 404, 'INVALID_MEDIA');
    return { path, mime, size: info.size };
  }
  async function exportScene(id, { allowBrowse = false, signal } = {}) {
    if (!ID.test(id)) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
    const state = await read(),
      item = state?.items.find(i => i.id === id);
    if (!item || item.kind !== 'scene') fail('请选择互动场景。', 404, 'MEDIA_NOT_FOUND');
    if (state.mode === 'fixed' && id !== state.fixedId && !allowBrowse)
      fail('固定模式已阻止其它素材。', 403, 'FIXED_MEDIA_PRIVATE');
    requireSceneAccess(store.root);
    const base = join(directory, 'items', id),
      result = await sceneRecord(base, { verify: true, signal, item }),
      entries = new Map();
    const raw = item.mime === SCENE_PKG_MIME,
      native = result.manifest.rendererProfile === nativeProfile;
    if (raw || native || isCompatScene(result.manifest)) {
      const pkgPath = raw
        ? join(base, 'original.pkg')
        : native
          ? join(base, 'scene', 'native.pkg')
          : await recoverStoredScene(base, join(base, 'original.zl-prelude-windows-scene'));
      await safe(pkgPath);
      const pkg = await readFile(pkgPath),
        hash = createHash('sha256').update(pkg).digest('hex');
      if ((raw && hash !== item.sha256) || (native && hash !== result.manifest.source.sha256))
        fail('原场景文件校验失败。');
      let manifest = result.manifest,
        cover;
      if (native) {
        cover = await readFile(result.assets.find(a => a.id === 'cover').path);
      } else {
        const info = inspectNativePackage(pkg);
        cover = await originalCover(pkgPath, hash, info, result.properties, signal);
        manifest = nativeManifest(info, hash, result.manifest.source?.title || item.name, cover);
      }
      entries.set('original.pkg', pkg);
      entries.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
      entries.set('textures/cover.png', cover);
      if (result.properties)
        entries.set(
          'project.json',
          Buffer.from(
            JSON.stringify({
              type: 'scene',
              file: 'scene.json',
              title: manifest.source.title,
              general: { properties: mergeSceneProperties(result.properties, item.sceneValues || {}) }
            })
          )
        );
      return writeSceneZip(entries, { signal });
    }
    if (isCompatScene(result.manifest) && result.manifest.coverPending)
      fail('兼容场景尚未完成动态首帧，不能导出。', 409, 'SCENE_NOT_PREPARED');
    entries.set('manifest.json', Buffer.from(JSON.stringify(result.manifest)));
    entries.set('source-info.json', Buffer.from(JSON.stringify(result.manifest.source)));
    for (const asset of result.manifest.assets) {
      checkAbort(signal);
      const record = result.assets.find(a => a.id === asset.id);
      await safe(record.path);
      const bytes = await readFile(record.path);
      if (bytes.length !== asset.bytes || createHash('sha256').update(bytes).digest('hex') !== asset.sha256)
        fail('导出中场景纹理发生变化。', 409, 'SCENE_SOURCE_CHANGED');
      entries.set(asset.path, bytes);
    }
    // The portable cover is only a browsing preview. Full-resolution original
    // pixels remain in the hashed texture set; avoid duplicating the 4K PNG.
    const cover = await getAsset(id, 'thumbnail', { allowBrowse });
    await safe(cover.path);
    entries.set('poster' + POSTER_EXT[cover.mime], await readFile(cover.path));
    return writeSceneZip(entries, { signal });
  }
  // 手动复检同时核对原件、封面和相关资源。大文件分块读取，不占用素材库写锁。
  async function digest(path, signal) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024, signal })) hash.update(chunk);
    return hash.digest('hex');
  }
  async function verifyFiles(item, posterDigest, files, restoring = false, { reuse = false, signal } = {}) {
    if (item.kind === 'scene') requireSceneAccess(store.root);
    const base = join(directory, 'items', item.id),
      source = join(base, 'original' + MIME.get(item.mime)),
      poster = join(base, 'poster'),
      prepared = join(base, 'prepared.json');
    const track = async path => {
      await safe(path);
      const info = await stat(path);
      if (!info.isFile() || !info.size) throw new Error('素材文件缺失或为空。');
      files.set(path, fileIdentity(info));
      return info;
    };
    await track(prepared);
    const data = await readJson(prepared);
    checkSizes(item, await track(source), data, await track(poster));
    // 重复导入仅核验已发布的快照，不覆盖用户调整过的选项或触发手动复检的回退逻辑。
    if (reuse) {
      // 复用设置页相同的线稿校验；封面另行逐块核对摘要，不在内存展开大图的 base64。
      validateSettings({
        artwork: 'data:image/png;base64,AA==',
        contours: data.contours,
        contourWeights: data.contourWeights
      });
      if (data.sceneSourceSha256 !== undefined && data.sceneSourceSha256 !== item.sha256) return false;
      posterDigest = data.posterSha256;
    }
    if (posterDigest === null) return false;
    // 设置页用浏览器实际解码，服务端分块核对同一封面。无页面时可直接校验常规 PNG。
    if (posterDigest === undefined && data.posterMime !== 'image/png' && !(restoring && data.posterSha256))
      fail('请在设置页重新检查封面。', 409, 'POSTER_DECODE_REQUIRED');
    const hash = await digest(poster, signal);
    if (data.posterSha256 !== undefined && data.posterSha256 !== hash) return false;
    if (posterDigest !== undefined) {
      if (hash !== posterDigest) return false;
    } else if (data.posterMime === 'image/png') await decodePng(await readFile(poster));
    if (!item.sha256 || (await digest(source, signal)) !== item.sha256) return false;
    if (item.kind !== 'scene') return true;
    await track(join(base, 'scene', 'manifest.json'));
    if (reuse && item.propertyFile) await track(store.propertyPath(base, item));
    const { manifest: scene, assets } = await sceneRecord(base, { item, signal });
    for (const [index, asset] of assets.entries()) {
      await track(asset.path);
      if ((await digest(asset.path, signal)) !== scene.assets[index].sha256) return false;
    }
    if (item.mime === SCENE_PKG_MIME) {
      if (scene.rendererProfile === nativeProfile && scene.source.sha256 !== item.sha256) return false;
      await inspectNativeFile(source, false, signal);
    } else if (scene.rendererProfile === nativeProfile) {
      const native = join(base, 'scene', 'native.pkg');
      const info = await track(native);
      if (data.nativePkgBytes !== undefined && info.size !== data.nativePkgBytes) return false;
      if (data.nativePkgSha256 !== undefined && data.nativePkgSha256 !== scene.source.sha256) return false;
      if ((await digest(native, signal)) !== scene.source.sha256) return false;
      await inspectNativeFile(native, false, signal);
    } else if (isCompatScene(scene)) {
      // 导入查重是只读检查。旧包没有还原缓存时交由正常播放按需重建。
      const native = reuse ? join(base, 'native-cache', 'restored', 'scene.pkg') : await recoverStoredScene(base, source);
      try {
        await track(native);
      } catch (error) {
        if (reuse && error.code === 'ENOENT') return true;
        throw error;
      }
      await inspectNativeFile(native, false, signal);
    }
    return true;
  }
  async function recheckItem(id, posterDigest) {
    const before = await read(),
      snapshot = before?.items.find(i => i.id === id);
    if (!snapshot) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
    const files = new Map();
    let valid = false,
      temporary = false;
    try {
      valid = await verifyFiles(snapshot, posterDigest, files);
    } catch (error) {
      if (error.code === 'POSTER_DECODE_REQUIRED' || error.code === 'UPDATE_REQUIRED') throw error;
      temporary = transientCodes.has(error.code);
    }

    // 只有当前固定背景确认损坏时，才检查上次固定选择。读取故障和轮换不触发切换。
    const previous =
      !valid && !temporary && before.mode === 'fixed' && before.fixedId === id
        ? before.items.find(i => i.id === before.previousFixedId && i.id !== id && !i.unavailable && !i.needsRecheck)
        : null;
    const previousFiles = new Map();
    const canRestore = previous && (await verifyFiles(previous, undefined, previousFiles, true).catch(() => false));
    async function unchanged(entries) {
      for (const [file, identity] of entries) {
        await safe(file);
        const current = await stat(file).catch(() => null);
        if (!current || !sameIdentity(identity, fileIdentity(current))) return false;
      }
      return true;
    }
    return locked(async () => {
      const s = await read(),
        item = s?.items.find(i => i.id === id);
      if (!item) fail('素材不存在。', 404, 'MEDIA_NOT_FOUND');
      if (
        item.sha256 !== snapshot.sha256 ||
        item.bytes !== snapshot.bytes ||
        item.mime !== snapshot.mime ||
        item.sceneRevision !== snapshot.sceneRevision ||
        item.needsRecheck !== snapshot.needsRecheck
      )
        fail('素材已变化，请重新检查。', 409, 'MEDIA_CHANGED');
      if ((valid || !temporary) && !(await unchanged(files))) fail('素材已变化，请重新检查。', 409, 'MEDIA_CHANGED');
      let restored = false;
      if (canRestore && s.mode === 'fixed' && s.fixedId === id && s.previousFixedId === previous.id) {
        const candidate = s.items.find(i => i.id === previous.id);
        if (
          candidate &&
          !candidate.unavailable &&
          !candidate.needsRecheck &&
          candidate.sha256 === previous.sha256 &&
          candidate.sceneRevision === previous.sceneRevision &&
          candidate.mime === previous.mime &&
          candidate.bytes === previous.bytes &&
          (await unchanged(previousFiles).catch(() => false))
        ) {
          s.fixedId = candidate.id;
          delete s.previousFixedId;
          restored = true;
        }
      }
      if (item.kind === 'scene') requireSceneAccess(store.root);
      if (valid) {
        if (!item.unavailable && !item.needsRecheck) return { available: true };
        delete item.unavailable;
        delete item.needsRecheck;
        delete item.readFailures;
        delete item.retryAfter;
      } else {
        if (!restored && item.unavailable && (temporary || item.needsRecheck)) return { available: false };
        item.unavailable = true;
        if (!temporary) item.needsRecheck = true;
      }
      s.revision++;
      s.lease = null;
      await atomic(manifest, s);
      if (restored) return { available: false, restoredFixedId: s.fixedId, revision: s.revision };
      return { available: valid };
    });
  }
  return {
    verifyFiles,
    recheckItem,
    nativePoster,
    material,
    nextQueue,
    prepareSelection,
    nativeWindowItem,
    getAsset,
    exportScene
  };
}
