// Import: upload, scene records and properties, cover capture, recovering stored scenes, scene
// preparation (with interaction detection) and finishing or discarding an import.
// Part of the library store: createLibraryStore (media-library.mjs) builds the store from
// these parts in order. The functions are the store's own, moved here unchanged; a part sees
// the earlier parts' names through `store`.
import { requireSceneAccess } from '../update/guards.mjs';
import { lstat, readdir, mkdir, readFile, writeFile, rename, open, stat, unlink, rmdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { packageVersion } from '../native-package.mjs';
import { join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { validateSettings } from '../settings-file.mjs';
import {
  SCENE_PKG_MIME,
  SCENE_PORTABLE_MIME,
  isSceneMime,
  readSceneZip,
  normalizePortable,
  validateSceneManifest
} from '../scene-package.mjs';
import { checkAbort, sceneError, decodePng } from '../scene-assets.mjs';
import { isCompatScene, scenePosterAsset, sceneStats } from '../scene-compat-package.mjs';
import { catalogVersion, detectInteractions, summarizeInteractions } from '../scene-interactions.mjs';
import {
  inspectNativePackage,
  inspectNativeFile,
  nativeManifest,
  nativeProfile,
  openNativeScene,
  waitForSceneContent,
  writeNativePackage
} from '../native-wallpaper.mjs';
import {
  sanitizeSceneProperties,
  validateSceneProperties,
  validateSceneValues,
  mergeSceneProperties,
  userPropertyCount
} from '../scene-properties.mjs';
import {
  checkPortablePkg,
  lockedWithPackageChecks,
  PendingPackageCheck,
  renameSettled,
  MAX_MEDIA_BYTES,
  ID,
  MAX_THUMBNAIL_BYTES,
  MIME,
  fail,
  running
} from './common.mjs';

export function createLibraryImport(store) {
  const {
    findProject,
    engineValues,
    root,
    directory,
    manifest,
    activeUploads,
    activeScenePreparations,
    safe,
    ensure,
    readJson,
    quarantine,
    atomic,
    defaults,
    read,
    locked,
    fileIdentity,
    sameIdentity,
    featureStats
  } = store;
  // 每个设置服务单独持有上传。其他活进程的材料和无归属的记录一律保留。
  const uploadOwner = randomUUID(),
    graceMs = 30 * 60 * 1000;
  const activity = new Map();
  // 重复请求返回真实条目；只在当前设置服务保留有限的回执，不增加清单、队列或磁盘记录。
  const receipts = new Map();
  function committedItem(s, id) {
    const target = receipts.get(id);
    return s?.items.find(item => item.id === (target || id));
  }
  // 只记录本服务亲自创建的临时文件。遇到外部增补、锁定或旧进程遗留，一律保留而非递归删除。
  async function rememberTemporary(id, path) {
    const files = activity.get(id)?.files;
    if (!files) return;
    await safe(path);
    files.set(path, (await packageVersion(path)).version);
  }
  async function validateUpload(stage, meta) {
    if (!Number.isSafeInteger(meta.bytes) || meta.bytes <= 0 || !/^[0-9a-f]{64}$/.test(meta.sha256))
      fail('上传记录无效，请重新导入。');
    const own = activity.get(meta.id);
    if (!own?.files) return;
    const source = join(stage, 'original' + MIME.get(meta.mime));
    await safe(source);
    if (
      meta.ownerId !== uploadOwner ||
      meta.ownerPid !== process.pid ||
      meta.sha256 !== own.sha256 ||
      own.files.get(source) !== (await packageVersion(source, meta.bytes)).version
    )
      fail('导入中原件发生变化，请重新上传。', 409, 'MEDIA_CHANGED');
  }
  async function retireDuplicate(stage, meta, item) {
    const files = activity.get(meta.id)?.files;
    try {
      if (files) {
        const directories = new Set([stage]);
        for (const [path, version] of files) {
          await safe(path);
          if ((await packageVersion(path)).version !== version) continue;
          await unlink(path);
          const parent = dirname(path);
          if (parent !== stage) {
            directories.add(join(stage, 'scene'));
            directories.add(parent);
          }
        }
        for (const path of [...directories].sort((a, b) => b.length - a.length)) {
          await safe(path);
          await rmdir(path);
        }
      } else await quarantine(stage, 'duplicate-upload');
    } catch {
      await quarantine(stage, 'duplicate-upload');
    }
    if (receipts.size >= 512) receipts.delete(receipts.keys().next().value);
    receipts.set(meta.id, item.id);
    activity.delete(meta.id);
  }
  // 先按原件类型、长度和摘要缩小范围，绝不按文件名、封面或便携包内层 PKG 匹配。
  // 可能相同的条目在锁外流式复核；重新入锁后读取最新清单并再次核对文件身份。
  function duplicateCheck(signal) {
    const checked = new Map();
    return async (s, stage, meta) => {
      checkAbort(signal);
      const kind = isSceneMime(meta.mime) ? 'scene' : meta.mime.startsWith('video/') ? 'video' : 'image';
      const candidates = s.items.filter(
        item =>
          !item.unavailable &&
          !item.needsRecheck &&
          item.kind === kind &&
          item.mime === meta.mime &&
          (item.bytes === undefined || item.bytes === meta.bytes) &&
          (!item.sha256 || item.sha256 === meta.sha256)
      );
      const current = candidates.findIndex(item => item.id === s.fixedId);
      if (current > 0) candidates.unshift(...candidates.splice(current, 1));
      const key = item =>
        JSON.stringify([meta.sha256, meta.bytes, meta.mime, item.id, item.propertyFile, item.sceneRevision]);
      for (const item of candidates) {
        if (!checked.has(key(item))) {
          throw new PendingPackageCheck(async () => {
            for (const candidate of candidates) {
              const id = key(candidate);
              if (checked.has(id)) {
                if (checked.get(id)) break;
                continue;
              }
              checkAbort(signal);
              const files = new Map();
              // 旧清单可能没有摘要或字节数：用本次原件的实际值核对其磁盘内容，不回写历史记录。
              const expected = { ...candidate, bytes: meta.bytes, sha256: meta.sha256 };
              const valid = await store.verifyFiles(expected, undefined, files, false, { reuse: true, signal })
                .catch(error => {
                  checkAbort(signal);
                  if (error.code === 'UPDATE_REQUIRED') throw error;
                  if (['EACCES', 'EPERM', 'EBUSY', 'EMFILE', 'ENFILE', 'EIO', 'ETIMEDOUT'].includes(error.code))
                    fail('现有素材暂时无法校验，请稍后重试。', 409, 'MEDIA_BUSY');
                  return false;
                });
              checked.set(id, valid ? files : null);
              if (valid) break;
            }
          });
        }
        const files = checked.get(key(item));
        if (!files) continue;
        for (const [file, identity] of files) {
          await safe(file);
          const now = await stat(file).catch(() => null);
          if (!now || !sameIdentity(identity, fileIdentity(now)))
            fail('现有素材在核验中发生变化，请重新导入。', 409, 'MEDIA_CHANGED');
        }
        checkAbort(signal);
        await retireDuplicate(stage, meta, item);
        return item;
      }
      return null;
    };
  }
  async function touchUpload(id) {
    const previous = activity.get(id),
      now = Date.now();
    if (!previous || now - previous.lastActive < 60000) return;
    previous.lastActive = now;
    await locked(async () => {
      if (!activity.has(id)) return;
      const record = join(directory, 'pending', id, 'upload.json');
      const meta = await readJson(record);
      if (meta.id === id && meta.ownerId === uploadOwner && meta.ownerPid === process.pid) {
        await atomic(record, { ...meta, lastActive: now });
        await rememberTemporary(id, record);
      }
    });
  }
  async function sweepPending({ closing = false, inUse = () => false } = {}) {
    const pending = join(directory, 'pending');
    await safe(pending);
    let entries;
    try {
      entries = await readdir(pending, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
    let moved = 0;
    async function eligible(id) {
      if (!ID.test(id) || activeUploads.has(id) || activeScenePreparations.has(id) || inUse(id)) return false;
      const stage = join(pending, id);
      const meta = await readJson(join(stage, 'upload.json')).catch(() => null);
      if (
        !meta ||
        meta.id !== id ||
        !MIME.has(meta.mime) ||
        !ID.test(meta.ownerId) ||
        !Number.isSafeInteger(meta.ownerPid) ||
        meta.ownerPid <= 0 ||
        !Number.isSafeInteger(meta.lastActive) ||
        meta.lastActive <= 0
      )
        return false;
      const own = meta.ownerId === uploadOwner && meta.ownerPid === process.pid;
      if (!own && running(meta.ownerPid)) return false;
      if (!(own && closing) && Date.now() - Math.max(meta.lastActive, activity.get(id)?.lastActive || 0) < graceMs) return false;
      try {
        const lock = join(stage, 'scene-preparation.lock');
        await lstat(lock);
        // 只有准备者和上传者都已退出，才能回收意外中断留下的准备锁。
        if (own || !isSceneMime(meta.mime)) return false;
        const owner = await readJson(join(lock, 'owner.json')).catch(() => null);
        return Number.isSafeInteger(owner?.pid) && owner.pid > 0 && !running(owner.pid);
      } catch (error) {
        return error.code === 'ENOENT';
      }
    }
    for (const entry of entries) {
      const id = entry.name;
      if (!entry.isDirectory() || entry.isSymbolicLink() || !(await eligible(id))) continue;
      await locked(async () => {
        if (
          !(await eligible(id)) ||
          (await read())?.items.some(i => i.id === id) ||
          activeScenePreparations.has(id) ||
          inUse(id)
        )
          return;
        if (await quarantine(join(pending, id), 'unfinished-upload')) moved++;
        activity.delete(id);
      });
    }
    return moved;
  }
  async function upload(request, { name, mime, length, id = randomUUID() } = {}) {
    if (!ID.test(id)) fail('无效上传编号。');
    if (!MIME.has(mime))
      fail(
        '支持图片、MP4 / M4V、WebM、MOV、OGV / Ogg、Wallpaper Engine PKG 和 .zl-prelude-windows-scene 场景包；视频须通过首帧解码校验。',
        415,
        'UNSUPPORTED_MEDIA'
      );
    if (isSceneMime(mime)) requireSceneAccess(root);
    if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) fail('素材大小无效。');
    if (length > MAX_MEDIA_BYTES) fail('单个素材不能超过 1 GB。', 413, 'MEDIA_TOO_LARGE');
    if (activeUploads.has(id)) fail('该素材正在上传，请勿重复提交。', 409, 'UPLOAD_IN_PROGRESS');
    if (activeUploads.size >= 2) fail('正在处理其它素材，请稍后重试。', 429, 'TOO_MANY_UPLOADS');
    let finish;
    const job = {
      request,
      cancelled: false,
      done: new Promise(resolve => {
        finish = resolve;
      })
    };
    activeUploads.set(id, job);
    const stage = join(directory, 'pending', id);
    let created = false,
      handle,
      size = 0;
    const hash = createHash('sha256');
    try {
      if (receipts.has(id) || (await read())?.items.some(item => item.id === id))
        fail('该上传编号已完成导入，请重新选择素材。', 409, 'UPLOAD_EXISTS');
      await ensure(dirname(stage));
      await safe(stage);
      try {
        await mkdir(stage);
        created = true;
      } catch (error) {
        if (error.code === 'EEXIST') fail('上传编号已存在，请重新选择素材。', 409, 'UPLOAD_EXISTS');
        throw error;
      }
      const owner = { ownerId: uploadOwner, ownerPid: process.pid };
      await atomic(join(stage, 'upload.json'), { id, mime, ...owner, lastActive: Date.now(), receiving: true });
      const path = join(stage, 'original' + MIME.get(mime));
      await safe(path);
      handle = await open(path, 'wx');
      for await (const chunk of request) {
        if (job.cancelled) fail('导入已取消。', 409, 'UPLOAD_CANCELLED');
        size += chunk.length;
        if (size > MAX_MEDIA_BYTES) fail('单个素材不能超过 1 GB。', 413, 'MEDIA_TOO_LARGE');
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
      if (job.cancelled || request.aborted) fail('导入已取消。', 409, 'UPLOAD_CANCELLED');
      if (!size) fail('素材文件为空。');
      if (length !== undefined && size !== length) fail('素材未完整传入，请重试。', 400, 'INCOMPLETE_UPLOAD');
      await handle.close();
      handle = null;
      const sha256 = hash.digest('hex');
      await atomic(join(stage, 'upload.json'), {
        id,
        ...owner,
        lastActive: Date.now(),
        name: String(name || '未命名素材').slice(0, 240),
        mime,
        bytes: size,
        sha256,
        createdAt: Date.now()
      });
      if (job.cancelled) fail('导入已取消。', 409, 'UPLOAD_CANCELLED');
      activity.set(id, { lastActive: Date.now(), sha256, files: new Map() });
      await rememberTemporary(id, path);
      await rememberTemporary(id, join(stage, 'upload.json'));
      return { id, bytes: size, ...(isSceneMime(mime) ? { kind: 'scene' } : {}) };
    } catch (error) {
      if (handle) await handle.close();
      if (created) {
        activity.delete(id);
        await quarantine(stage, 'failed-upload');
      }
      throw error;
    } finally {
      activeUploads.delete(id);
      finish();
    }
  }
  async function sceneRecord(base, { verify = false, signal, item, checkManifest } = {}) {
    requireSceneAccess(root);
    const sceneRoot = join(base, 'scene');
    // 属性、清单互不依赖。拿到清单后即可核验原包，无需等待纹理逐项检查完。
    const [value, properties] = await Promise.all([
      readJson(join(sceneRoot, 'manifest.json')).then(validateSceneManifest),
      readProperties(base, item)
    ]);
    const [assets] = await Promise.all([readSceneAssets(sceneRoot, value, verify, signal), checkManifest?.(value)]);
    return { manifest: value, assets, properties: properties?.definitions || null };
  }
  async function readSceneAssets(sceneRoot, value, verify, signal) {
    const assets = [];
    for (const asset of value.assets) {
      checkAbort(signal);
      const path = join(sceneRoot, ...asset.path.split('/'));
      await safe(path);
      const info = await stat(path);
      if (!info.isFile() || info.size !== asset.bytes)
        fail('场景纹理缺失或大小不匹配：' + asset.id, 404, 'SCENE_ASSET_MISSING');
      if (verify) {
        const data = await readFile(path);
        if (createHash('sha256').update(data).digest('hex') !== asset.sha256)
          fail('场景纹理哈希不匹配：' + asset.id, 400, 'SCENE_ASSET_MISSING');
      }
      assets.push({ id: asset.id, path, mime: asset.mime, bytes: asset.bytes });
    }
    return assets;
  }
  // project.json options are stored beside the scene as validated data; a missing or
  // unreadable file only means the scene plays with the values written in scene.json.
  // 已发布的定义只读。一次读取中的定义和覆盖值始终来自同一个清单快照。
  function propertyPath(base, item) {
    const key = item?.propertyFile;
    if (key === undefined) return join(base, 'scene-properties.json');
    if (typeof key !== 'string' || !ID.test(key)) fail('场景选项版本无效。', 500, 'INVALID_MANIFEST');
    return join(base, 'p-' + key + '.json');
  }
  async function readProperties(base, item) {
    try {
      const value = await readJson(propertyPath(base, item)),
        definitions = validateSceneProperties(value?.definitions);
      if (!definitions && item?.propertyFile) fail('场景选项文件损坏。', 500, 'INVALID_SCENE_PROPERTIES');
      return definitions
        ? {
            definitions,
            workshopId:
              typeof value.workshopId === 'string' && /^\d{1,20}$/.test(value.workshopId) ? value.workshopId : null,
            source: value.source === 'workshop' ? 'workshop' : 'project'
          }
        : null;
    } catch (error) {
      if (!item?.propertyFile && (error.code === 'ENOENT' || error instanceof SyntaxError)) return null;
      throw error;
    }
  }
  function propertyRecordFor(project, source) {
    const definitions = sanitizeSceneProperties(project);
    if (!definitions) return null;
    const workshopId =
      project?.workshopid !== undefined && /^\d{1,20}$/.test(String(project.workshopid))
        ? String(project.workshopid)
        : null;
    return { version: 1, source, workshopId, definitions };
  }
  async function writeProperties(base, project, source) {
    const record = propertyRecordFor(project, source);
    if (record) await atomic(propertyPath(base), record);
    return record;
  }
  // Saved beside the prepared scene, so finishing the import gives the item these values.
  async function sceneStartValues(stage, record) {
    if (!record?.workshopId) return {};
    let values = {};
    try {
      values = validateSceneValues(record.definitions, await engineValues(record.workshopId));
    } catch {}
    await atomic(join(stage, 'scene-values.json'), { version: 1, source: 'wallpaper-engine', values });
    return values;
  }
  async function readStartValues(stage, definitions) {
    try {
      const value = await readJson(join(stage, 'scene-values.json'));
      return value?.version === 1 && definitions ? validateSceneValues(definitions, value.values) : {};
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError || error.status === 400) return {};
      throw error;
    }
  }
  async function originalCover(source, sourceHash, info, properties, signal) {
    const { width, height } = info.canvas;
    const scale = Math.min(1, 8192 / Math.max(width, height), Math.sqrt(16777216 / (width * height)));
    const player = await openNativeScene({
      root,
      source,
      sourceHash,
      info,
      properties,
      signal,
      width: Math.max(16, Math.round(width * scale)),
      height: Math.max(16, Math.round(height * scale))
    });
    try {
      // The first frames of a large scene can still be black (see waitForSceneContent).
      await waitForSceneContent(player, { signal });
      return await player.frame();
    } finally {
      await player.close();
    }
  }
  function recoverFiles(normalized) {
    const blocks = new Map(normalized.manifest.assets.map(asset => [asset.id, normalized.blobs.get(asset.path)]));
    const files = new Map();
    for (const resource of normalized.manifest.resourceIndex) {
      if (resource.path.startsWith('engine-assets/')) continue;
      files.set(
        resource.path,
        Buffer.concat(
          resource.segments.map(part => blocks.get(part.assetId).subarray(part.offset, part.offset + part.length))
        )
      );
    }
    return files;
  }
  async function recoverStoredScene(base, original) {
    requireSceneAccess(root);
    const dir = join(base, 'native-cache', 'restored'),
      path = join(dir, 'scene.pkg');
    await safe(path);
    try {
      if ((await stat(path)).isFile()) return path;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const restored = await normalizePortable(await readFile(original));
    const files = recoverFiles(restored);
    const staging = join(base, 'native-cache', 'restore-' + randomUUID());
    await ensure(staging);
    let published = false;
    try {
      await writeNativePackage(join(staging, 'scene.pkg'), files);
      try {
        await rename(staging, dir);
        published = true;
      } catch (error) {
        await stat(path).catch(() => {
          throw error;
        });
      }
      return path;
    } finally {
      if (!published) await quarantine(staging, 'native-scene-restore');
    }
  }
  function checkUploadOwner(meta) {
    if (meta?.ownerId && meta.ownerId !== uploadOwner && running(meta.ownerPid))
      fail('这份素材仍由另一设置窗口导入。', 409, 'UPLOAD_IN_PROGRESS');
  }
  async function prepareScene(
    id,
    { signal, onProgress = () => {}, onInteractions = () => {}, project, allowReuse = false } = {}
  ) {
    if (!ID.test(id)) fail('无效上传编号。');
    requireSceneAccess(root);
    if (activeUploads.has(id)) fail('原素材尚未上传完成。', 409, 'UPLOAD_IN_PROGRESS');
    if (activeScenePreparations.has(id)) fail('该场景正在准备。', 409, 'UPLOAD_IN_PROGRESS');
    const controller = new AbortController();
    let finish,
      ownsLock = false;
    const job = {
      controller,
      done: new Promise(resolve => {
        finish = resolve;
      })
    };
    activeScenePreparations.set(id, job);
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) controller.abort();
    const stage = join(directory, 'pending', id),
      sceneRoot = join(stage, 'scene'),
      preparationLock = join(stage, 'scene-preparation.lock');
    try {
      checkAbort(controller.signal);
      // 与回收共用短锁。只交接上传归属与准备标记，解包和渲染留在锁外。
      const findDuplicate = duplicateCheck(controller.signal);
      const meta = await lockedWithPackageChecks(store, async () => {
        const s = allowReuse ? (await read()) || defaults() : null;
        if (s && receipts.has(id)) {
          const prior = committedItem(s, id);
          if (prior?.kind === 'scene') return { reused: true, item: prior };
        }
        const meta = await readJson(join(stage, 'upload.json'));
        checkUploadOwner(meta);
        if (meta.receiving || meta.id !== id || !isSceneMime(meta.mime)) fail('这不是已上传的场景包。');
        await requirePreparationFinished(stage);
        if (s) {
          await validateUpload(stage, meta);
          const item = await findDuplicate(s, stage, meta);
          if (item) return { reused: true, item };
        }
        checkAbort(controller.signal);
        await safe(preparationLock);
        try {
          await mkdir(preparationLock);
          ownsLock = true;
        } catch (error) {
          if (error.code === 'EEXIST') fail('另一设置窗口正在准备这个场景，请稍后重试。', 409, 'UPLOAD_IN_PROGRESS');
          throw error;
        }
        await writeFile(join(preparationLock, 'owner.json'), JSON.stringify({ pid: process.pid, time: Date.now() }), {
          flag: 'wx'
        });
        if (meta.ownerId !== uploadOwner || meta.ownerPid !== process.pid) {
          Object.assign(meta, { ownerId: uploadOwner, ownerPid: process.pid, lastActive: Date.now() });
          await atomic(join(stage, 'upload.json'), meta);
        }
        activity.set(id, { ...activity.get(id), lastActive: Date.now() });
        return meta;
      });
      if (meta.reused && !ownsLock) {
        // 复用已发布的互动报告，不再启动原版引擎渲染，也不覆盖用户的场景选项。
        let interactionReport;
        try {
          const record = await readJson(join(directory, 'items', meta.item.id, 'scene', 'interactions.json'));
          if (record.version === catalogVersion && record.hash === meta.item.sha256 && Array.isArray(record.entries))
            interactionReport = summarizeInteractions(record.entries);
        } catch {}
        if (interactionReport) onInteractions(interactionReport);
        return { ...meta, interactionReport };
      }
      const path = join(stage, 'original' + MIME.get(meta.mime));
      await safe(path);
      const before = await stat(path),
        digest = createHash('sha256');
      let data;
      if (meta.mime === SCENE_PKG_MIME) {
        for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20, signal: controller.signal }))
          digest.update(chunk);
      } else {
        data = await readFile(path);
        digest.update(data);
      }
      await safe(path);
      const after = await stat(path);
      if (
        !sameIdentity(fileIdentity(before), fileIdentity(after)) ||
        after.size !== meta.bytes ||
        digest.digest('hex') !== meta.sha256
      )
        fail('导入中原包发生变化，请重新上传。', 409, 'SCENE_SOURCE_CHANGED');
      let projectSource = project === undefined ? null : 'project';
      if (project === undefined && meta.mime === SCENE_PKG_MIME) {
        onProgress({ stage: 'project', label: '正在本机创意工坊中查找对应的 project.json' });
        try {
          const found = await findProject({ bytes: meta.bytes, sha256: meta.sha256 }, { signal: controller.signal });
          if (found) {
            project = found.project;
            projectSource = 'workshop';
          }
        } catch {}
        checkAbort(controller.signal);
      }
      let propertyRecord = project === undefined ? null : await writeProperties(stage, project, projectSource);
      // The user's own values for this Workshop wallpaper in Wallpaper Engine (read only, see
      // wallpaperEngineValues). The cover, its line art and later playback start from them,
      // so the scene looks as it does on the user's desktop, not as the author shipped it.
      let startValues = await sceneStartValues(stage, propertyRecord);
      const coverProperties = () =>
        propertyRecord ? mergeSceneProperties(propertyRecord.definitions, startValues) : null;
      const cacheKey = createHash('sha256')
        .update(
          JSON.stringify([
            meta.sha256,
            nativeProfile,
            catalogVersion,
            propertyRecord?.definitions || null,
            ...(Object.keys(startValues).length ? [startValues] : [])
          ])
        )
        .digest('hex');
      let previousCache = false;
      try {
        await safe(sceneRoot);
        await lstat(sceneRoot);
        previousCache = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (previousCache) {
        let record;
        try {
          record = await readJson(join(sceneRoot, 'preparation.json'));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (
          record?.cacheKey === cacheKey &&
          (meta.mime !== SCENE_PORTABLE_MIME || record.nativePkgBytes !== undefined)
        ) {
          const cached = await sceneRecord(stage, { verify: true, signal: controller.signal }),
            main = scenePosterAsset(cached.manifest),
            entries = (await readJson(join(sceneRoot, 'interactions.json'))).entries;
          checkAbort(controller.signal);
          const interactionReport = summarizeInteractions(entries);
          onInteractions(interactionReport);
          return {
            ...cached,
            interactionCount: entries.filter(e => e.available).length,
            interactionReport,
            projectSource: propertyRecord ? projectSource : null,
            propertyCount: userPropertyCount(propertyRecord?.definitions),
            poster: {
              path: cached.assets.find(a => a.id === main.id).path,
              mime: main.mime,
              width: main.width,
              height: main.height,
              bytes: main.bytes
            },
            compatibility: cached.manifest.compatibility
          };
        }
        await quarantine(sceneRoot, 'stale-scene-cache');
      }
      requireSceneAccess(root);
      let normalized, interactions, nativePkgBytes;
      if (meta.mime === SCENE_PKG_MIME) {
        const info = await inspectNativeFile(path, true, controller.signal);
        await safe(path);
        if (!sameIdentity(fileIdentity(before), fileIdentity(await stat(path))))
          fail('导入中原包发生变化，请重新上传。', 409, 'SCENE_SOURCE_CHANGED');
        interactions = detectInteractions(info);
        onInteractions(summarizeInteractions(interactions));
        onProgress({ stage: 'native-cover', label: '正在由 Wallpaper Engine 原版绘制封面' });
        const cover = await originalCover(path, meta.sha256, info, coverProperties(), controller.signal);
        normalized = {
          manifest: nativeManifest(info, meta.sha256, project?.title || meta.name, cover),
          blobs: new Map([['textures/cover.png', cover]])
        };
      } else {
        const portable = await readSceneZip(data, { signal: controller.signal });
        normalized = await normalizePortable(data, { signal: controller.signal, onProgress, files: portable });
        if (!propertyRecord && portable.has('project.json')) {
          const properties = portable.get('project.json');
          if (properties.length > 1024 * 1024) fail('便携场景选项过大。');
          propertyRecord = await writeProperties(stage, JSON.parse(properties.toString('utf8')), 'project');
          projectSource = 'project';
          startValues = await sceneStartValues(stage, propertyRecord);
        }
        if (normalized.manifest.rendererProfile === nativeProfile) {
          // 从已通过摘要和结构校验的原始数据取长度，避免把待提交目录中被截断的文件当作基准。
          nativePkgBytes = normalized.blobs.get('native.pkg').length;
        } else {
          if (!isCompatScene(normalized.manifest))
            fail('此场景包只有转换后的贴图和效果。请导入作者的原始 .pkg 以使用 Wallpaper Engine。');
          const files = recoverFiles(normalized);
          await ensure(sceneRoot);
          await writeNativePackage(join(sceneRoot, 'native.pkg'), files);
          await rememberTemporary(id, join(sceneRoot, 'native.pkg'));
          const pkg = await readFile(join(sceneRoot, 'native.pkg')),
            info = inspectNativePackage(pkg);
          nativePkgBytes = pkg.length;
          const hash = createHash('sha256').update(pkg).digest('hex');
          interactions = detectInteractions(info);
          onInteractions(summarizeInteractions(interactions));
          const cover = await originalCover(
            join(sceneRoot, 'native.pkg'),
            hash,
            info,
            coverProperties(),
            controller.signal
          );
          normalized = {
            manifest: nativeManifest(info, hash, normalized.manifest.source.title, cover),
            blobs: new Map([['textures/cover.png', cover]])
          };
        }
      }
      checkAbort(controller.signal);
      await ensure(join(sceneRoot, 'textures'));
      for (const [name, bytes] of normalized.blobs) {
        checkAbort(controller.signal);
        const assetPath = join(sceneRoot, ...name.split('/'));
        await ensure(dirname(assetPath));
        await safe(assetPath);
        await writeFile(assetPath, bytes, { flag: 'wx' });
        await rememberTemporary(id, assetPath);
      }
      await atomic(join(sceneRoot, 'manifest.json'), normalized.manifest);
      interactions ??= normalized.interactions ?? [];
      const interactionReport = summarizeInteractions(interactions);
      onInteractions(interactionReport);
      await atomic(join(sceneRoot, 'interactions.json'), {
        version: catalogVersion,
        hash: meta.sha256,
        entries: interactions
      });
      await atomic(join(sceneRoot, 'compatibility.json'), normalized.manifest.compatibility);
      await atomic(join(sceneRoot, 'preparation.json'), {
        version: 1,
        cacheKey,
        sourceSha256: meta.sha256,
        nativePkgSha256: nativePkgBytes ? normalized.manifest.source.sha256 : undefined,
        nativePkgBytes
      });
      checkAbort(controller.signal);
      for (const name of ['manifest.json', 'interactions.json', 'compatibility.json', 'preparation.json'])
        await rememberTemporary(id, join(sceneRoot, name));
      if (propertyRecord) await rememberTemporary(id, propertyPath(stage));
      if (propertyRecord?.workshopId) await rememberTemporary(id, join(stage, 'scene-values.json'));
      const result = await sceneRecord(stage, { signal: controller.signal }),
        main = scenePosterAsset(result.manifest);
      onProgress({ stage: 'awaiting-cover', completed: result.assets.length, total: result.assets.length });
      return {
        ...result,
        projectSource: propertyRecord ? projectSource : null,
        interactionCount: interactions.filter(e => e.available).length,
        interactionReport,
        propertyCount: userPropertyCount(propertyRecord?.definitions),
        poster: {
          path: result.assets.find(a => a.id === main.id).path,
          mime: main.mime,
          width: main.width,
          height: main.height,
          bytes: main.bytes
        },
        compatibility: result.manifest.compatibility
      };
    } catch (error) {
      if (ownsLock)
        await quarantine(
          sceneRoot,
          controller.signal.aborted ? 'cancelled-scene-preparation' : 'failed-scene-preparation'
        );
      if (controller.signal.aborted) throw sceneError('IMPORT_CANCELLED', '场景导入已取消。');
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      try {
        if (ownsLock) await quarantine(preparationLock, 'scene-preparation-lock');
      } finally {
        activeScenePreparations.delete(id);
        finish();
      }
    }
  }
  async function getPendingSceneAsset(id, part) {
    if (!ID.test(id)) fail('无效上传编号。');
    if (activeScenePreparations.has(id)) fail('场景仍在准备。', 409, 'UPLOAD_IN_PROGRESS');
    const base = join(directory, 'pending', id),
      meta = await readJson(join(base, 'upload.json'));
    if (!isSceneMime(meta.mime)) fail('这不是已上传的场景包。');
    const result = await sceneRecord(base),
      assetId =
        part === 'poster'
          ? scenePosterAsset(result.manifest).id
          : typeof part === 'string' && part.startsWith('scene:')
            ? part.slice(6)
            : null,
      asset = result.assets.find(a => a.id === assetId);
    if (!asset) fail('场景资源不存在。', 404, 'MEDIA_NOT_FOUND');
    return { ...asset, size: asset.bytes };
  }
  async function requirePreparationFinished(stage) {
    const path = join(stage, 'scene-preparation.lock');
    await safe(path);
    try {
      await lstat(path);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    let owner;
    try {
      owner = await readJson(join(path, 'owner.json'));
    } catch {}
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && !running(owner.pid)) {
      await quarantine(path, 'expired-scene-preparation-lock');
      return;
    }
    fail('场景仍在另一设置窗口准备，请等待完成后重试。', 409, 'UPLOAD_IN_PROGRESS');
  }
  async function finishImport(id, prepared) {
    if (!ID.test(id)) fail('无效上传编号。');
    if (!prepared || typeof prepared !== 'object') fail('素材准备结果无效。');
    const value = validateSettings({
      artwork: prepared.artwork,
      contours: prepared.contours,
      contourWeights: prepared.contourWeights
    });
    const match = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(value.artwork);
    if (!match) fail('首帧无效。');
    const poster = Buffer.from(match[2], 'base64');
    if (!poster.length) fail('首帧图片为空。');
    let thumbnail, thumbnailMime;
    if (prepared.thumbnail !== undefined) {
      const small =
        typeof prepared.thumbnail === 'string' &&
        prepared.thumbnail.length <= Math.ceil(MAX_THUMBNAIL_BYTES / 3) * 4 + 64 &&
        /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(prepared.thumbnail);
      if (!small) fail('缩略图格式无效或体积过大。');
      thumbnail = Buffer.from(small[2], 'base64');
      thumbnailMime = small[1];
      if (!thumbnail.length || thumbnail.length > MAX_THUMBNAIL_BYTES) fail('缩略图体积无效。');
    }
    if (activeUploads.has(id) || activeScenePreparations.has(id))
      fail('原素材尚未准备完成。', 409, 'UPLOAD_IN_PROGRESS');
    const findDuplicate = duplicateCheck();
    return lockedWithPackageChecks(store, async failures => {
      const s = (await read()) || defaults(),
        existing = committedItem(s, id);
      if (existing) return existing;
      const stage = join(directory, 'pending', id),
        meta = await readJson(join(stage, 'upload.json')),
        destination = join(directory, 'items', id);
      if (meta.receiving || meta.id !== id || !MIME.has(meta.mime)) fail('上传记录无效，请重新导入。');
      checkUploadOwner(meta);
      if (isSceneMime(meta.mime)) {
        requireSceneAccess(root);
        await requirePreparationFinished(stage);
      }
      await validateUpload(stage, meta);
      let scene = isSceneMime(meta.mime) ? await sceneRecord(stage, { verify: true }) : null;
      let moved = false,
        committed = false;
      try {
        if (scene && isCompatScene(scene.manifest)) {
          if (prepared.sceneReady !== true || match[1] !== 'image/png')
            fail('兼容场景必须先完成动态渲染并生成完整 PNG 首帧。', 409, 'SCENE_NOT_PREPARED');
          const image = await decodePng(poster),
            canvas = scene.manifest.canvas;
          if (
            image.width < 2 ||
            image.height < 2 ||
            Math.abs(image.width / image.height - canvas.width / canvas.height) > 2 / image.height
          )
            fail('兼容场景首帧尺寸或比例无效，请重新准备。', 400, 'SCENE_INVALID_COVER');
          const previous = scenePosterAsset(scene.manifest),
            cover = {
              ...previous,
              width: image.width,
              height: image.height,
              bytes: poster.length,
              sha256: createHash('sha256').update(poster).digest('hex')
            };
          const updated = validateSceneManifest({
              ...scene.manifest,
              coverPending: false,
              assets: scene.manifest.assets.map(asset => (asset.id === previous.id ? cover : asset))
            }),
            coverPath = join(stage, 'scene', ...cover.path.split('/'));
          await safe(coverPath);
          await quarantine(coverPath, 'replaced-scene-cover');
          await writeFile(coverPath, poster, { flag: 'wx' });
          await atomic(join(stage, 'scene', 'manifest.json'), updated);
          scene = await sceneRecord(stage, { verify: true });
        }
        let nativePkgBytes, nativePkgProof, nativePkgSha256;
        if (meta.mime === SCENE_PORTABLE_MIME && scene.manifest.rendererProfile === nativeProfile) {
          const record = await readJson(join(stage, 'scene', 'preparation.json'));
          if (
            record.sourceSha256 !== meta.sha256 ||
            !Number.isSafeInteger(record.nativePkgBytes) ||
            record.nativePkgBytes <= 0
          )
            fail('便携场景准备记录无效，请重新导入。', 409, 'SCENE_NOT_PREPARED');
          nativePkgBytes = record.nativePkgBytes;
          nativePkgSha256 = scene.manifest.source.sha256;
          if (record.nativePkgSha256 !== undefined && record.nativePkgSha256 !== nativePkgSha256)
            fail('便携场景清单已变化，请重新导入。', 409, 'SCENE_SOURCE_CHANGED');
          try {
            nativePkgProof = (await checkPortablePkg(store, stage, { nativePkgBytes }, nativePkgSha256, failures))
              .proof;
          } catch (error) {
            if (error instanceof PendingPackageCheck) throw error;
            fail('导入中内部 PKG 缺失或内容已变化，请重新导入。', 409, 'SCENE_SOURCE_CHANGED');
          }
        }
        // 完整保留场景提交前的原包与内层 PKG 核验。跨窗口并发时在发布的同一把锁下兜底。
        const duplicate = await findDuplicate(s, stage, meta);
        if (duplicate) return duplicate;
        await safe(join(stage, 'poster'));
        await writeFile(join(stage, 'poster'), poster, { flag: 'wx' });
        if (thumbnail) {
          await safe(join(stage, 'thumbnail'));
          await writeFile(join(stage, 'thumbnail'), thumbnail, { flag: 'wx' });
        }
        await atomic(join(stage, 'prepared.json'), {
          contours: value.contours,
          contourWeights: value.contourWeights,
          posterMime: match[1],
          posterBytes: poster.length,
          nativePkgBytes,
          nativePkgSha256,
          nativePkgProof,
          posterSha256: createHash('sha256').update(poster).digest('hex'),
          ...(thumbnail ? { thumbnailMime } : {}),
          ...(scene ? { sceneVersion: 1, sceneSourceSha256: meta.sha256 } : {}),
          preparedAt: Date.now()
        });
        const startValues = scene?.properties ? await readStartValues(stage, scene.properties) : {};
        await ensure(dirname(destination));
        await safe(destination);
        await renameSettled(stage, destination);
        moved = true;
        if (nativePkgProof) {
          const path = join(destination, 'scene', 'native.pkg');
          try {
            await safe(path);
            const current = await packageVersion(path, nativePkgBytes);
            if (nativePkgProof !== nativePkgSha256 + ':' + current.version) throw new Error('PKG 已变化。');
          } catch {
            fail('提交时内部 PKG 已变化，请重新导入。', 409, 'SCENE_SOURCE_CHANGED');
          }
        }
        const item = {
          ...meta,
          kind: scene ? 'scene' : meta.mime.startsWith('video/') ? 'video' : 'image',
          animated: !!scene || meta.mime === 'image/gif' || prepared.motionKind === 'image',
          enabled: true,
          ...(scene
            ? {
                sceneWidth: scene.manifest.canvas.width,
                sceneHeight: scene.manifest.canvas.height,
                ...featureStats(sceneStats(scene.manifest)),
                compatibility: scene.manifest.compatibility,
                ...(scene.properties ? { propertyCount: userPropertyCount(scene.properties) } : {}),
                ...(Object.keys(startValues).length ? { sceneValues: startValues } : {})
              }
            : {})
        };
        delete item.ownerId;
        delete item.ownerPid;
        delete item.lastActive;
        s.items.push(item);
        s.revision++;
        s.lease = null;
        await atomic(manifest, s);
        committed = true;
        activity.delete(id);
        return item;
      } catch (error) {
        if (error instanceof PendingPackageCheck) throw error;
        activity.delete(id);
        if (!committed) await quarantine(moved ? destination : stage, 'failed-import');
        throw error;
      }
    });
  }
  async function discardUpload(id) {
    if (!ID.test(id)) fail('无效上传编号。');
    const job = activeUploads.get(id);
    if (job) {
      job.cancelled = true;
      job.request.destroy();
      await job.done;
    }
    const preparation = activeScenePreparations.get(id);
    if (preparation) {
      preparation.controller.abort();
      await preparation.done;
    }
    return locked(async () => {
      const s = await read();
      const existing = committedItem(s, id);
      if (existing) return { ok: true, committed: true, ...(existing.id !== id ? { itemId: existing.id } : {}) };
      const stage = join(directory, 'pending', id);
      const meta = await readJson(join(stage, 'upload.json')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      checkUploadOwner(meta);
      await requirePreparationFinished(stage);
      await quarantine(stage, 'unfinished-import');
      activity.delete(id);
      return { ok: true, cancelled: true };
    });
  }
  return {
    upload,
    sweepPending,
    touchUpload,
    sceneRecord,
    readProperties,
    propertyRecordFor,
    propertyPath,
    sceneStartValues,
    readStartValues,
    originalCover,
    recoverFiles,
    recoverStoredScene,
    prepareScene,
    getPendingSceneAsset,
    requirePreparationFinished,
    finishImport,
    discardUpload
  };
}
