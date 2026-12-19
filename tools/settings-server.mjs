import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLibraryStore, MAX_MEDIA_BYTES } from '../extension/media-library.mjs';
import { requireSceneAccess } from '../extension/update/guards.mjs';
import { parseStrictJson, isVersion } from '../extension/update/policy.mjs';
import { sameToken } from '../extension/integrity.mjs';
import { locateWallpaperEngine, wallpaperEngineFrameCap } from '../extension/wallpaper-engine.mjs';
import { createNativeWindowPreview } from '../extension/native-window-preview.mjs';
import { nativeSceneIssue } from '../extension/native-wallpaper.mjs';
import { listWorkshop, workshopFile } from '../extension/workshop.mjs';
import { MAX_PREPARED_REQUEST } from '../extension/settings-file.mjs';
import { readPageScript, scriptParts } from '../extension/script-parts.mjs';

// Reserve room for the extension even when a browser caps a download by UTF-8 bytes.
function sceneDownloadName(value) {
  const extension = '.zl-prelude-windows-scene';
  const stem = String(value || '')
    .replace(/\.(?:pkg|zl-prelude-windows-scene)$/i, '')
    .replace(/[\\/:*?"<>|\x00-\x1f\ud800-\udfff]/gu, '_')
    .trim();
  let name = '';
  for (const char of stem) {
    if (name.length + char.length + extension.length > 120 || Buffer.byteLength(name + char + extension) > 240) break;
    name += char;
  }
  name = name.replace(/[. ]+$/, '');
  if (!name || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = 'scene';
  return name + extension;
}

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8'
};
const files = new Set([
  'index.html',
  'style.css',
  'animation.js',
  'animation-worker.js',
  'contour-geometry.js',
  'playback-settings.js',
  'image-settings.js',
  'shared/defaults.js',
  'tools/import/frame-decoder.js',
  'tools/import/path-filter.js',
  'tools/import/vectorize.js',
  'tools/import/poster.js',
  'media-playback.js',
  'scene-timing.js',
  'native-scene-playback.js',
  'extension/scene-input.js',
  'tools/library-settings.html',
  'tools/library-settings.css',
  'tools/library-settings.js',
  'tools/scene-preview.html',
  'tools/scene-preview.js',
  'tools/scene-compat-loader.js',
  'tools/contour-worker.js'
]);
const apiPaths = new Set([
  '/api/ping',
  '/api/updates/status',
  '/api/updates/check',
  '/api/updates/command',
  '/api/updates/preferences',
  '/api/library',
  '/api/library/upload',
  '/api/library/sync',
  '/api/library/prepare',
  '/api/library/discard',
  '/api/library/remove',
  '/api/library/enabled',
  '/api/library/recheck',
  '/api/library/selection',
  '/api/library/scene/access',
  '/api/library/scene/start',
  '/api/library/native-frame',
  '/api/library/native-pointer',
  '/api/library/native-window',
  '/api/library/scene/status',
  '/api/library/scene/cancel',
  '/api/library/scene/commit',
  '/api/library/scene/export',
  '/api/library/scene/properties',
  '/api/workshop',
  '/api/engine'
]);
import { createNativeViews } from './server/native-views.mjs';
import { createSceneJobs } from './server/scene-jobs.mjs';
import { fail, publicError } from './server/errors.mjs';
import { previewClient } from './server/preview-client.mjs';

// When a handoff holds the update lock, reloading is still a supported
// way to observe it. This tiny shell has no editor, media, download,
// installer, external link, or write action, even if JavaScript fails.
const pendingView = '/tools/update-pending.js';
const settingsCss = '/tools/library-settings.css';
const settingsPage = path => ['/', '/library', '/tools/library-settings.html'].includes(path);

function pendingHtml(token) {
  const query = '?token=' + encodeURIComponent(token);
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>ZL-Prelude · 更新状态</title><link rel="stylesheet" href="' + settingsCss + query + '">' +
    '<script src="' + pendingView + query + '" defer></script></head>' +
    '<body><main><section class="card" aria-labelledby="pending-title">' +
    '<p class="eyebrow">ZL-PRELUDE</p><h1 id="pending-title">更新状态待确认</h1>' +
    '<p id="pending-status" role="status" aria-live="polite">如果已保存工作，请关闭此设置窗口和预览，并留意系统提示。不要重复安装或手动覆盖。</p>' +
    '<div class="actions"><button id="pending-close" class="small accent" type="button" hidden>关闭此窗口</button>' +
    '<button id="pending-back" class="small ghost" type="button" hidden>返回设置</button></div>' +
    '</section></main></body></html>';
}

function showPendingUpdate() {
  const key = 'zl-prelude-apply-receipt', token = new URLSearchParams(location.search).get('token');
  const status = document.getElementById('pending-status'), close = document.getElementById('pending-close');
  const back = document.getElementById('pending-back');
  let id;
  try {
    const stored = sessionStorage.getItem(key);
    if (typeof stored === 'string' && /^[a-f0-9]{64}$/.test(stored)) id = stored;
  } catch {}
  let accepted = false;
  close.hidden = false;
  close.addEventListener('click', event => {
    if (!event.isTrusted) return;
    status.textContent = '若窗口没有关闭，请点右上角 ×，并等待系统提示。不要重复安装或手动覆盖。';
    window.close();
  });
  async function poll() {
    try {
      const result = await fetch('/api/updates/status' + (id ? '?apply=' + id : ''), {
        headers: { 'X-Settings-Token': token },
        signal: AbortSignal.timeout(5000), redirect: 'error'
      });
      if (result.ok) {
        const transfer = (await result.json())?.transfer;
        const receipt = transfer?.receipt;
        const exact = id && receipt?.id === id;
        if (transfer?.phase === 'handoff' || (exact && receipt.outcome === 'accepted')) accepted = true;
        if (accepted) {
          status.textContent = '已交给更新程序。请保存工作，退出 ChatGPT（包括托盘），关闭设置和预览窗口，等待系统提示。';
          return;
        }
        if (exact && receipt.outcome === 'refused' && ['idle', 'unsupported'].includes(transfer.transaction) &&
            !['applying', 'handoff', 'unconfirmed'].includes(transfer.phase)) {
          status.textContent = '已确认本次没有启动安装。可以返回设置。';
          back.hidden = false;
          back.addEventListener('click', event => {
            if (!event.isTrusted) return;
            try { sessionStorage.removeItem(key); } catch {}
            // Stay in the same authenticated local editor. If it is locked
            // again, the server will serve this safe observer rather than settings.
            location.replace('/library?token=' + encodeURIComponent(token));
          }, { once: true });
          return;
        }
      }
    } catch { /* A disconnected/closed editor is not evidence of a refused install. */ }
    setTimeout(poll, 2000);
  }
  if (/^[a-f0-9]{48}$/.test(token || '')) void poll();
}

export async function createSettingsServer({
  root,
  settingsRoot = root,
  onLibraryChange,
  updateSession,
  idleMs = 300000,
  makeNativeWindow = createNativeWindowPreview
}) {
  const token = randomBytes(24).toString('hex'),
    library = createLibraryStore(settingsRoot),
    nativeWindow = makeNativeWindow({ library });
  let browseGrant = null,
    origin,
    host,
    lastActivity = Date.now(),
    activeRequests = 0,
    heavyRequests = 0;
  const mediaStreams = new Set(),
    staticCache = new Map();
  const jobs = createSceneJobs({ library, token, getOrigin: () => origin, browseToken });
  const { sceneJob, jobState, startJob, cancelJob, commitJob, stopJobs } = jobs;
  const views = createNativeViews({ library, settingsRoot, jsonBody });
  const { retireNativeViews } = views;
  function browseToken(revision) {
    if (!browseGrant || browseGrant.revision !== revision)
      browseGrant = { token: randomBytes(24).toString('hex'), revision };
    return browseGrant.token;
  }
  async function jsonBody(request, limit = 45 * 1024 * 1024, strict = false) {
    if (Number(request.headers['content-length']) > limit) fail('请求内容过大。', 413, 'REQUEST_TOO_LARGE');
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit) fail('请求内容过大。', 413, 'REQUEST_TOO_LARGE');
      chunks.push(chunk);
    }
    let value;
    try {
      const raw = Buffer.concat(chunks, size);
      value = strict ? parseStrictJson(raw, limit) : JSON.parse(raw.toString('utf8'));
    } catch {
      fail('请求格式无效，请刷新页面后重试。', 400, 'INVALID_JSON');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('请求内容格式无效。', 400, 'INVALID_JSON');
    return value;
  }
  // 更新接口复用已有本机令牌、同源和 Host 检查。只接受枚举操作，不接收 URL、路径或启动命令。
  let updates, workflow, updatesClosed = false, writers = 0;
  const canApply = () => !jobs.busy && !jobs.closing && !heavyRequests && !writers &&
    !syncResults.get(latestSync)?.livePending && !updatesClosed;
  async function updateRequest(request, url, reply) {
    if (updatesClosed) fail('设置程序正在关闭。', 503, 'SERVER_CLOSING');
    const readOnly = url.pathname === '/api/updates/status';
    if (request.method !== (readOnly ? 'GET' : 'POST')) fail('请求方式不受支持。', 405, 'METHOD_NOT_ALLOWED');
    const attempt = readOnly && /^\?apply=[a-f0-9]{64}$/.test(url.search) ? url.search.slice(7) : undefined;
    if ((url.search && !attempt) || url.hash) fail('更新请求参数无效。');
    let action, command;
    if (!readOnly) {
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] || ''))
        fail('更新请求格式无效。', 415, 'INVALID_JSON');
      const body = await jsonBody(request, 512, true);
      if (url.pathname === '/api/updates/command') {
        if (request.headers.origin !== origin ||
            (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin'))
          fail('仅支持在本机更新中心执行此操作。', 403, 'UNAUTHORIZED_REQUEST');
        // Handing off the verified helper may include Windows filesystem preflight.
        if (body.action === 'apply') request.setTimeout(180000);
        command = body;
      } else if (url.pathname === '/api/updates/check') {
        if (Object.keys(body).length) fail('检查更新不接受其他参数。');
      } else {
        if (Object.keys(body).length !== 2) fail('更新操作参数无效。');
        if (body.action === 'auto' && typeof body.enabled === 'boolean')
          action = { action: 'auto', enabled: body.enabled };
        else if (['skip', 'later'].includes(body.action) && isVersion(body.version))
          action = { action: body.action, version: body.version };
        else fail('更新操作无效。');
      }
    }
    try {
      // 素材库和恢复说明不依赖更新模块可用。status 只读本机缓存。
      const { createUpdateService } = await import('../extension/update/service.mjs');
      if (updatesClosed) throw new Error('closed');
      updates ??= createUpdateService(root);
      if (!workflow) {
        // A signed-notice check and manual recovery must remain usable even when
        // a download component is missing. Never import the installer on GET.
        const api = await import('./update-workflow.mjs').catch(() => null);
        if (updatesClosed) throw new Error('closed');
        if (api) workflow ??= api.createUpdateWorkflow(root, { ...updateSession, canApply });
      }
      if (command && !workflow) throw new Error('unavailable');
      const transaction = workflow ? await workflow.transactionState({ fresh: !readOnly }) : 'unknown';
      if (!readOnly && !command && (workflow?.locked() || (workflow && workflow.held(transaction))))
        fail('本机更新尚未结束，不能重复操作。', 409, 'TX_LOCKED');
      const state = readOnly || command
        ? await updates.status()
        : action ? await updates.action(action) : await updates.check({ manual: true });
      // 没有原始响应、第三方链接、认证令牌或磁盘路径。
      const view = {};
      for (const key of [
        'currentVersion', 'build', 'level', 'version', 'scope', 'minSupported', 'summary', 'blocked',
        'checkedAt', 'error', 'automatic', 'skipped', 'snoozeUntil', 'checking', 'retryAt'
      ]) {
        const value = state[key];
        if (value === null || ['boolean', 'number', 'string'].includes(typeof value)) view[key] = value;
      }
      for (const key of ['recoveryRequired', 'clockRecovery'])
        if (typeof state[key] === 'boolean') view[key] = state[key];
      if (command) await workflow.command(command, state, transaction);
      const latest = command?.action === 'apply' ? await workflow.transactionState({ fresh: true }) : transaction;
      view.transfer = workflow?.view(state, latest, command?.action === 'apply' ? command.id : attempt) ??
        { phase: 'unavailable' };
      if (workflow?.shouldClose()) {
        // Let this final response flush. No further media writes are accepted.
        setImmediate(() => close().catch(() => {}));
      }
      return reply(200, view);
    } catch (error) {
      if (error?.expose) throw error;
      return reply(503, { error: '无法完成更新操作，请重试。', code: 'UPDATE_UNAVAILABLE' });
    }
  }
  async function closeUpdates() {
    if (updatesClosed) return;
    updatesClosed = true;
    try {
      await Promise.allSettled([updates?.close(), workflow?.close()]);
    } catch {}
  }
  async function heavy(fn) {
    if (heavyRequests >= 2) fail('正在处理其它素材，请稍后重试。', 429, 'SERVER_BUSY');
    heavyRequests++;
    try {
      return await fn();
    } finally {
      heavyRequests--;
    }
  }
  // 写盘完成就回应。窗口同步串行执行，积压时只应用最新状态。
  const syncResults = new Map();
  let syncTail = Promise.resolve(),
    latestSync;
  function notify(state) {
    const retired = retireNativeViews().then(
      () => true,
      () => false
    );
    const syncId = randomBytes(16).toString('hex');
    latestSync = syncId;
    const job = { syncId, livePending: true };
    syncResults.set(syncId, job);
    if (syncResults.size > 64) syncResults.delete(syncResults.keys().next().value);
    browseGrant = null;
    for (const entry of mediaStreams) {
      entry.stream.destroy();
      entry.response.destroy();
    }
    mediaStreams.clear();
    syncTail = syncTail.then(async () => {
      try {
        if (!(await retired)) throw new Error('窗口预览关闭失败。');
        if (latestSync !== syncId) {
          job.superseded = true;
          return;
        }
        const result = onLibraryChange
          ? await onLibraryChange(state)
          : await (await import('../extension/library-runtime.mjs')).notifyLibraryRuntimes(settingsRoot);
        Object.assign(job, {
          liveApplied: result === true || !!result?.applied,
          liveCount: result?.count || 0,
          ...(result?.errors?.length ? { liveError: '设置已保存。部分窗口未能同步，下次启动会使用新设置。' } : {})
        });
      } catch {
        job.liveApplied = false;
        job.liveError = '已保存。已打开的窗口未能同步，下次启动会使用新设置。';
      } finally {
        job.livePending = false;
      }
    });
    return { state, syncId, livePending: true };
  }
  async function selectionResponse(item) {
    // Previews never reserve or consume a rotation slot.
    const selected = await library.prepareSelection({ id: item || undefined, consume: false });
    let images = { ...selected.images, _libraryManaged: true };
    if (selected.blank) images = { _libraryManaged: true, _libraryBlank: true };
    if (
      selected.media &&
      (selected.media.kind === 'video' || (selected.media.kind === 'image' && selected.media.animated))
    )
      images = {
        ...images,
        motionUrl: `${origin}/library-media/${selected.selectionId}/original?token=${token}`,
        motionKind: selected.media.kind === 'video' ? 'video' : 'image'
      };
    if (selected.scene)
      images = {
        ...images,
        scene: {
          ...(selected.scene.nativeSource
            ? { nativeEndpoint: { item: selected.selectionId, revision: selected.revision } }
            : {}),
          identity: `scene:${selected.selectionId}:${selected.revision}`,
          manifest: selected.scene.manifest,
          assets: selected.scene.assets.map(asset => ({
            id: asset.id,
            mime: asset.mime,
            bytes: asset.bytes,
            url: `${origin}/library-media/${selected.selectionId}/scene:${encodeURIComponent(asset.id)}?token=${token}`
          })),
          properties: selected.scene.properties || null
        }
      };
    return {
      images,
      selectionId: selected.selectionId,
      blank: !!selected.blank,
      revision: selected.revision,
      updatedAt: selected.revision,
      ...(selected.media
        ? { media: { name: selected.item?.name, kind: selected.media.kind, bytes: selected.media.bytes } }
        : {}),
      ...(selected.error ? { error: selected.error } : {})
    };
  }
  async function staticFile(name) {
    // A page script kept as several pieces (extension/script-parts.mjs) is served joined,
    // at its public URL; it is read again when any of its pieces changes.
    const parts = scriptParts[name] || [name];
    const identity = (await Promise.all(parts.map(part => stat(join(root, part), { bigint: true }))))
      .map(info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':'))
      .join('|');
    let entry = staticCache.get(name);
    if (!entry || entry.identity !== identity) {
      entry = {
        identity,
        body: scriptParts[name]
          ? Buffer.from(await readPageScript(root, name), 'utf8')
          : await readFile(join(root, name))
      };
      staticCache.set(name, entry);
    }
    return entry.body;
  }
  const server = createServer(async (request, response) => {
    activeRequests++;
    let writing = false;
    lastActivity = Date.now();
    request.setTimeout(30000, () => request.destroy());
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const reply = (code, value) => {
      if (response.destroyed || response.writableEnded) return;
      response.statusCode = code;
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (code >= 400 && !request.complete) response.setHeader('Connection', 'close');
      response.end(JSON.stringify(value));
    };
    try {
      if (request.headers.host !== host)
        return reply(403, { error: '设置页地址无效，请重新打开。', code: 'INVALID_HOST' });
      const url = new URL(request.url, origin);
      if (url.origin !== origin || url.username || url.password)
        return reply(403, { error: '设置页地址无效。', code: 'INVALID_HOST' });
      // Do not let a page reload fall through to a JSON error or briefly
      // expose any settings controls while an install may own the directory.
      // The shell and BOTH passive assets require the same local session.
      const pendingShell = workflow?.locked() && settingsPage(url.pathname);
      const pendingAsset = url.pathname === pendingView ||
        (url.pathname === settingsCss && url.searchParams.has('token'));
      if (request.method === 'GET' && (pendingShell || pendingAsset)) {
        const keys = [...url.searchParams.keys()];
        if (url.hash || !sameToken(url.searchParams.get('token'), token) ||
            !(keys.length === 1 || (pendingShell && keys.length === 2 && url.searchParams.get('updates') === '1')) ||
            keys.filter(key => key === 'token').length !== 1 ||
            (request.headers.origin && request.headers.origin !== origin) ||
            (request.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(request.headers['sec-fetch-site'])))
          return reply(403, { error: '设置页会话无效，请重新打开。', code: 'UNAUTHORIZED_SESSION' });
        if (pendingShell) {
          response.setHeader('X-DNS-Prefetch-Control', 'off');
          response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
          response.setHeader('Content-Type', types['.html']);
          response.end(pendingHtml(token));
        } else if (url.pathname === pendingView) {
          response.setHeader('Content-Type', types['.js']);
          response.end('(' + showPendingUpdate.toString() + ')();');
        } else {
          const css = await staticFile('tools/library-settings.css');
          response.setHeader('Content-Type', types['.css']);
          response.end(css);
        }
        return;
      }
      const updateReadback = url.pathname === '/api/updates/status' && request.method === 'GET';
      const updateCommand = url.pathname === '/api/updates/command' && request.method === 'POST';
      if (updatesClosed || (workflow?.locked() && !updateReadback && !updateCommand))
        return reply(409, { error: '更新程序已启动，设置已锁定。', code: 'UPDATE_LOCKED' });
      if (url.pathname.startsWith('/scene-import/')) {
        if (
          request.method !== 'GET' ||
          !sameToken(url.searchParams.get('token'), token) ||
          (request.headers.origin && request.headers.origin !== origin)
        )
          return reply(403, { error: '导入资源请求未获授权。', code: 'UNAUTHORIZED_MEDIA' });
        const parts = url.pathname.split('/');
        if (parts.length !== 4) return reply(404, { error: '导入资源不存在。', code: 'MEDIA_NOT_FOUND' });
        const job = sceneJob(parts[2]);
        if (job.status !== 'awaiting-cover') fail('导入资源已结束，请重新导入。', 409, 'IMPORT_NOT_READY');
        let part;
        try {
          part = decodeURIComponent(parts[3]);
        } catch {
          fail('场景资源编号无效。');
        }
        requireSceneAccess(settingsRoot);
        const asset = await library.getPendingSceneAsset(job.uploadId, part);
        response.setHeader('Content-Type', asset.mime);
        response.setHeader('Content-Length', asset.size);
        await new Promise((done, reject) => {
          const stream = createReadStream(asset.path),
            entry = { stream, response };
          mediaStreams.add(entry);
          const finish = error => {
            mediaStreams.delete(entry);
            stream.destroy();
            error ? reject(error) : done();
          };
          stream.once('error', finish);
          response.once('close', () => finish());
          response.once('finish', () => finish());
          stream.pipe(response);
        });
        return;
      }
      // Files of the local Wallpaper Engine workshop folder, for the import picker: the
      // preview picture, project.json, and the package or video itself.
      if (url.pathname.startsWith('/workshop-media/')) {
        if (
          request.method !== 'GET' ||
          !sameToken(url.searchParams.get('token'), token) ||
          (request.headers.origin && request.headers.origin !== origin)
        )
          return reply(403, { error: '创意工坊资源请求未获授权。', code: 'UNAUTHORIZED_MEDIA' });
        const parts = url.pathname.split('/'),
          engine = await locateWallpaperEngine(),
          file =
            parts.length === 4 && engine?.workshop ? await workshopFile(engine.workshop, parts[2], parts[3]) : null;
        if (!file) return reply(404, { error: '创意工坊里没有这个文件。', code: 'MEDIA_NOT_FOUND' });
        response.setHeader('Content-Type', file.mime || 'application/octet-stream');
        response.setHeader('Content-Length', file.size);
        response.setHeader('Cache-Control', 'no-store');
        await new Promise((done, reject) => {
          const stream = createReadStream(file.path),
            entry = { stream, response };
          mediaStreams.add(entry);
          let settled = false;
          const finish = error => {
            if (settled) return;
            settled = true;
            mediaStreams.delete(entry);
            stream.destroy();
            error ? reject(error) : done();
          };
          stream.once('error', finish);
          response.once('close', () => finish());
          response.once('finish', () => finish());
          stream.pipe(response);
        });
        return;
      }
      if (url.pathname.startsWith('/library-media/')) {
        if (
          request.method !== 'GET' ||
          !sameToken(url.searchParams.get('token'), token) ||
          (request.headers.origin && request.headers.origin !== origin)
        )
          return reply(403, { error: '素材请求未获授权。', code: 'UNAUTHORIZED_MEDIA' });
        const parts = url.pathname.split('/');
        if (parts.length !== 4) return reply(404, { error: '素材不存在。', code: 'MEDIA_NOT_FOUND' });
        const state = await library.getState(),
          allowBrowse = !!(
            browseGrant &&
            browseGrant.revision === state.revision &&
            sameToken(url.searchParams.get('browse'), browseGrant.token)
          );
        let part;
        try {
          part = decodeURIComponent(parts[3]);
        } catch {
          fail('场景资源编号无效。');
        }
        if (part.startsWith('scene:')) requireSceneAccess(settingsRoot);
        const asset = await library.getAsset(parts[2], part, { allowBrowse });
        let start = 0,
          end = asset.size - 1;
        const range = request.headers.range;
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range),
            invalid = () => {
              response.setHeader('Content-Range', `bytes */${asset.size}`);
              return reply(416, { error: '素材读取范围无效。', code: 'INVALID_RANGE' });
            };
          if (!match || (!match[1] && !match[2])) return invalid();
          if (!match[1]) {
            const suffix = Number(match[2]);
            if (!Number.isSafeInteger(suffix) || suffix <= 0) return invalid();
            start = Math.max(0, asset.size - suffix);
          } else {
            start = Number(match[1]);
            end = match[2] ? Math.min(Number(match[2]), end) : end;
          }
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= asset.size)
            return invalid();
          response.statusCode = 206;
          response.setHeader('Content-Range', `bytes ${start}-${end}/${asset.size}`);
        }
        response.setHeader('Content-Type', asset.mime);
        response.setHeader('Accept-Ranges', 'bytes');
        response.setHeader('Content-Length', end - start + 1);
        await new Promise((done, reject) => {
          const stream = createReadStream(asset.path, { start, end }),
            entry = { stream, response };
          mediaStreams.add(entry);
          let settled = false;
          const finish = error => {
            if (settled) return;
            settled = true;
            mediaStreams.delete(entry);
            response.off('close', closed);
            response.off('finish', completed);
            response.off('error', failed);
            stream.destroy();
            error ? reject(error) : done();
          };
          const closed = () => finish(),
            completed = () => finish(),
            failed = error => finish(error);
          stream.once('error', failed);
          response.once('close', closed);
          response.once('finish', completed);
          response.once('error', failed);
          stream.pipe(response);
        });
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        if (
          !sameToken(request.headers['x-settings-token'], token) ||
          (request.headers.origin && request.headers.origin !== origin)
        )
          return reply(403, { error: '请求未获本机设置页授权，请重新打开。', code: 'UNAUTHORIZED_REQUEST' });
        if (request.method === 'POST' && url.pathname !== '/api/updates/command') {
          writers++;
          writing = true;
        }
        if (url.pathname.startsWith('/api/updates/') && apiPaths.has(url.pathname))
          return await updateRequest(request, url, reply);
        if (url.pathname === '/api/ping' && request.method === 'GET') {
          await library.touchUpload(url.searchParams.get('upload')).catch(() => {});
          return reply(200, { ok: true });
        }
        if (url.pathname === '/api/library' && request.method === 'GET') {
          const includeItems = url.searchParams.get('items') === '1',
            state = await library.getState({ includeItems });
          return reply(200, {
            ...state,
            ...(includeItems ? { browseToken: browseToken(state.revision) } : {}),
            maxMediaBytes: MAX_MEDIA_BYTES
          });
        }
        if (url.pathname === '/api/library/sync' && request.method === 'GET') {
          const job = syncResults.get(url.searchParams.get('id'));
          if (!job) fail('该同步记录已过期。', 404, 'SYNC_EXPIRED');
          return reply(200, job);
        }
        if (url.pathname === '/api/library' && request.method === 'POST')
          return reply(200, notify(await library.updateState(await jsonBody(request, 8192))));
        if (url.pathname === '/api/library/upload' && request.method === 'POST')
          return reply(
            200,
            await heavy(async () => {
              let name;
              try {
                name = decodeURIComponent(request.headers['x-media-name'] || '');
              } catch {
                fail('素材文件名无效。');
              }
              const uploaded = await library.upload(request, {
                name,
                mime: request.headers['content-type'],
                length:
                  request.headers['content-length'] === undefined
                    ? undefined
                    : Number(request.headers['content-length']),
                ...(request.headers['x-upload-id'] ? { id: request.headers['x-upload-id'] } : {})
              });
              // The body may arrive completely just before the tab disconnects. In
              // that case there is no client left to receive or discard its id.
              if (response.destroyed || request.aborted) await library.discardUpload(uploaded.id);
              else
                response.once('close', () => {
                  if (!response.writableFinished) library.discardUpload(uploaded.id).catch(() => {});
                });
              return uploaded;
            })
          );
        // 大文件的重复校验可能需要再次流式读取原件。取消时也需等实际提交结果。
        if (
          request.method === 'POST' &&
          ['/api/library/prepare', '/api/library/scene/commit', '/api/library/scene/cancel'].includes(url.pathname)
        )
          request.setTimeout(180000);
        if (url.pathname === '/api/library/prepare' && request.method === 'POST')
          return reply(
            200,
            await heavy(async () => {
              // Large enough for every first frame the page may prepare (settings-file.mjs).
              const input = await jsonBody(request, MAX_PREPARED_REQUEST),
                item = await library.finishImport(input.id, input.prepared),
                state = await library.getState();
              return { item, reused: item.id !== input.id, state, browseToken: browseToken(state.revision) };
            })
          );
        // The interactions' pointer for a running preview, on its own (see native-scene-playback.js).

        if (
          request.method === 'POST' &&
          (url.pathname === '/api/library/native-pointer' || url.pathname === '/api/library/native-frame')
        )
          return await views.handle({ request, response, url, reply });
        if (url.pathname === '/api/library/scene/access' && request.method === 'GET') {
          if (url.search) fail('互动场景状态请求无效。');
          // The guard verifies the actual local policy without a network check.
          requireSceneAccess(settingsRoot);
          return reply(200, { allowed: true });
        }
        if (url.pathname === '/api/library/scene/start' && request.method === 'POST') {
          const input = await jsonBody(request, 1024 * 1024);
          requireSceneAccess(settingsRoot);
          return reply(202, startJob(input));
        }
        if (url.pathname === '/api/library/scene/status' && request.method === 'GET')
          return reply(200, jobState(sceneJob(url.searchParams.get('jobId'))));
        if (url.pathname === '/api/library/scene/cancel' && request.method === 'POST')
          return reply(200, await cancelJob(sceneJob((await jsonBody(request, 8192)).jobId)));
        if (url.pathname === '/api/library/scene/commit' && request.method === 'POST')
          return reply(200, await commitJob(await jsonBody(request, MAX_PREPARED_REQUEST)));
        if (url.pathname === '/api/library/native-window' && request.method === 'POST') {
          const input = await jsonBody(request, 4096);
          if (
            !input ||
            typeof input !== 'object' ||
            Array.isArray(input) ||
            Object.keys(input).some(key => !['action', 'id', 'revision', 'browseToken'].includes(key))
          )
            fail('原版窗口请求无效。');
          if (input.action === 'close') {
            await heavy(() => nativeWindow.close());
            return reply(200, { closed: true });
          }
          if (input.action !== 'open' || typeof input.id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.id))
            fail('原版预览素材编号无效。');
          const state = await library.getState();
          if (input.revision !== state.revision)
            fail('素材库已变化，请刷新后再打开原版预览。', 409, 'REVISION_CONFLICT');
          const allowBrowse = !!(
            browseGrant &&
            browseGrant.revision === state.revision &&
            sameToken(input.browseToken, browseGrant.token)
          );
          return reply(200, await heavy(() => nativeWindow.open(input.id, { allowBrowse })));
        }
        if (url.pathname === '/api/library/scene/export' && request.method === 'POST') {
          const input = await jsonBody(request, 8192),
            state = await library.getState({ includeItems: true });
          if (input.revision !== state.revision)
            fail('素材库已变化，请刷新后重新导出；未保存设置仍会保留。', 409, 'REVISION_CONFLICT');
          requireSceneAccess(settingsRoot);
          const allowBrowse = !!(
              browseGrant &&
              browseGrant.revision === state.revision &&
              sameToken(input.browseToken, browseGrant.token)
            ),
            body = await heavy(() => library.exportScene(input.id, { allowBrowse }));
          const name = sceneDownloadName(state.items.find(item => item.id === input.id)?.name);
          response.setHeader('Content-Type', 'application/x-zl-prelude-windows-scene');
          response.setHeader(
            'Content-Disposition',
            `attachment; filename="scene.zl-prelude-windows-scene"; filename*=UTF-8''${encodeURIComponent(name)}`
          );
          response.setHeader('Content-Length', body.length);
          response.end(body);
          return;
        }
        if (url.pathname === '/api/library/discard' && request.method === 'POST') {
          const input = await jsonBody(request, 8192);
          return reply(200, await library.discardUpload(input.id));
        }
        if (url.pathname === '/api/library/remove' && request.method === 'POST') {
          const input = await jsonBody(request, 8192);
          return reply(200, notify(await library.removeItem(input.id)));
        }
        if (url.pathname === '/api/library/scene/properties' && request.method === 'GET') {
          requireSceneAccess(settingsRoot);
          return reply(200, await library.getSceneProperties(url.searchParams.get('id')));
        }
        if (url.pathname === '/api/library/scene/properties' && request.method === 'POST') {
          const input = await jsonBody(request, 2 * 1024 * 1024);
          requireSceneAccess(settingsRoot);
          if (!Number.isSafeInteger(input.sceneRevision) || input.sceneRevision < 0)
            fail('请重新打开场景选项后再保存。', 409, 'SCENE_REVISION_CONFLICT');
          const update = () =>
            library.updateSceneProperties(input.id, {
              includeProperties: true,
              sceneRevision: input.sceneRevision,
              ...(input.lookup === true
                ? { lookup: true }
                : {
                    values: input.values,
                    project: input.project,
                    interactions: input.interactions,
                    interactionToggle: input.interactionToggle
                  })
            });
          const { state, properties } = await (input.lookup === true ? heavy(update) : update());
          return reply(200, { ...notify(state), properties });
        }
        if (url.pathname === '/api/library/recheck' && request.method === 'POST') {
          const { id, posterDigest } = await jsonBody(request, 8192);
          if (
            posterDigest !== undefined &&
            posterDigest !== null &&
            (typeof posterDigest !== 'string' || !/^[a-f0-9]{64}$/.test(posterDigest))
          )
            fail('封面校验信息无效，请重新检查。');
          request.setTimeout(180000);
          const result = await heavy(() => library.recheckItem(id, posterDigest));
          if (result.restoredFixedId) {
            const state = await library.getState();
            if (state.revision === result.revision && state.fixedId === result.restoredFixedId)
              return reply(200, { ...result, ...notify(state) });
          }
          return reply(200, result);
        }
        if (url.pathname === '/api/library/enabled' && request.method === 'POST') {
          const input = await jsonBody(request, 128 * 1024);
          return reply(
            200,
            notify(await library.setEnabled(Array.isArray(input.ids) ? input.ids : input.id, input.enabled))
          );
        }
        // What the running Wallpaper Engine allows: its frame-rate cap limits how often scenes and
        // their mouse interactions update (read only; the page explains it next to the toggles).
        if (url.pathname === '/api/engine' && request.method === 'GET') {
          const engine = await locateWallpaperEngine();
          return reply(200, { engine: !!engine, frameCap: engine ? await wallpaperEngineFrameCap() : null });
        }
        if (url.pathname === '/api/workshop' && request.method === 'GET') {
          const engine = await locateWallpaperEngine({ refresh: url.searchParams.get('refresh') === '1' });
          // Keep videos available even when this copy cannot render a scene.
          const items = engine?.workshop ? await listWorkshop(engine.workshop) : [];
          const issue = items.some(item => item.kind === 'scene')
            ? await nativeSceneIssue().catch(() => ({ message: '无法读取场景组件，请检查安装目录的访问权限。' }))
            : null;
          return reply(200, {
            engine: !!engine,
            available: !!engine?.workshop,
            sceneIssue: issue?.message || '',
            items
          });
        }
        if (url.pathname === '/api/library/selection' && request.method === 'GET')
          return reply(200, await selectionResponse(url.searchParams.get('item')));
        return reply(apiPaths.has(url.pathname) ? 405 : 404, {
          error: apiPaths.has(url.pathname) ? '请求方式不受支持。' : '接口不存在，请刷新设置页。',
          code: apiPaths.has(url.pathname) ? 'METHOD_NOT_ALLOWED' : 'NOT_FOUND'
        });
      }
      if (request.method !== 'GET') return reply(405, { error: '请求方式不受支持。', code: 'METHOD_NOT_ALLOWED' });
      if (url.pathname === '/settings-client.js') {
        if (!sameToken(url.searchParams.get('token'), token))
          return reply(403, { error: '预览会话无效，请重新打开。', code: 'UNAUTHORIZED_SESSION' });
        response.setHeader('Content-Type', types['.js']);
        response.end(previewClient(token));
        return;
      }
      const name =
        url.pathname === '/' || url.pathname === '/library' ? 'tools/library-settings.html' : url.pathname.slice(1);
      if (!files.has(name)) return reply(404, { error: '页面不存在。', code: 'NOT_FOUND' });
      if (
        (name === 'tools/library-settings.html' || name === 'tools/scene-preview.html' || name === 'index.html') &&
        !sameToken(url.searchParams.get('token'), token)
      )
        return reply(403, { error: '设置页会话无效，请重新打开。', code: 'UNAUTHORIZED_SESSION' });
      let body = await staticFile(name);
      if (name === 'tools/library-settings.html') response.setHeader('X-DNS-Prefetch-Control', 'off');
      if (name === 'tools/library-settings.html' || name === 'tools/scene-preview.html')
        response.setHeader(
          'Content-Security-Policy',
          "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: data:; script-src 'self'; worker-src 'self'; frame-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
        );
      if (name === 'index.html') {
        // Old prepared opening files keep their original bytes. Present the
        // actual product version only in the local preview response.
        let previewVersion = '版本未确认';
        try {
          const { readProduct } = await import('../extension/update/storage.mjs');
          const { version } = readProduct(root);
          if (isVersion(version)) previewVersion = 'v' + version;
        } catch { /* The preview remains usable if the version is unknown. */ }
        body = Buffer.from(
          body
            .toString('utf8')
            .replace('<title>启动动画预览 · ZL-Prelude-Windows v1.0.0</title>',
              '<title>启动动画预览 · ZL-Prelude-Windows ' + previewVersion + '</title>')
            .replace('<span class="version">v1.0.0</span>', '<span class="version">' + previewVersion + '</span>')
            .replaceAll('src="assets/artwork.jpg"', '')
            .replace('<script src="assets/contours.js" defer></script>', '')
            .replace("connect-src 'none'", "connect-src 'self'; worker-src 'self'; frame-src 'self'")
            .replace(
              '<script src="playback-settings.js" defer>',
              `<script src="tools/scene-compat-loader.js" defer></script><script src="settings-client.js?token=${token}" defer></script><script src="playback-settings.js" defer>`
            )
        );
        if (!body.toString('utf8').includes('src="native-scene-playback.js"'))
          body = Buffer.from(
            body
              .toString('utf8')
              .replace(
                '<script src="media-playback.js" defer>',
                '<script src="native-scene-playback.js" defer></script><script src="scene-timing.js" defer></script><script src="extension/scene-input.js" defer></script><script src="media-playback.js" defer>'
              )
          );
        response.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
      }
      response.setHeader('Content-Type', types[name.slice(name.lastIndexOf('.'))] || 'application/octet-stream');
      response.end(body);
    } catch (error) {
      if (!response.headersSent) {
        const value = publicError(error);
        reply(value.status, { error: value.error, code: value.code });
      } else response.destroy();
    } finally {
      if (writing) writers--;
      activeRequests--;
      lastActivity = Date.now();
    }
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 15000;
  let sweeping = null,
    lastSweep = 0;
  function sweep() {
    if (sweeping) return sweeping;
    lastSweep = Date.now();
    sweeping = library
      .sweepPending({ inUse: jobs.ownsUpload })
      .catch(() => {})
      .finally(() => {
        sweeping = null;
      });
    return sweeping;
  }
  await sweep();
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  host = new URL(origin).host;
  let closing;
  function close() {
    return closing ??= finishClose();
  }
  async function finishClose() {
    await closeUpdates();
    for (const { stream, response } of mediaStreams) {
      stream.destroy();
      response.destroy();
    }
    await retireNativeViews();
    await stopJobs();
    await nativeWindow.dispose().catch(() => {});
    await new Promise((resolveClose, reject) => server.close(error => (error ? reject(error) : resolveClose())));
    await sweeping;
    await library.sweepPending({ closing: true, inUse: jobs.ownsUpload });
  }
  const watchdog = setInterval(
    () => {
      if (!jobs.closing && Date.now() - lastSweep > 60000) void sweep();
      views.expire();
      jobs.expire();
      if (!jobs.closing && activeRequests === 0 && Date.now() - lastActivity > idleMs) close().catch(() => {});
    },
    Math.min(10000, idleMs)
  );
  server.once('close', () => {
    void closeUpdates();
    clearInterval(watchdog);
    retireNativeViews().catch(() => {});
    stopJobs().catch(() => {});
    nativeWindow.dispose().catch(() => {});
  });
  return { server, origin, token, url: `${origin}/library?token=${token}`, library, close };
}

// Launched directly by the native update entry, never via a web-supplied argument.
// Output is a fixed handshake only: no URL, token, path or error details.
async function openUpdateEditor(args) {
  if (process.platform !== 'win32' || args[0] !== '--updates' ||
      !(args.length === 1 || (args.length === 3 && args[1] === '--mandatory-download' &&
          /^[0-9a-f]{64}$/.test(args[2])))) throw new Error('Invalid update entry.');
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const deadline = setTimeout(() => process.exit(1), 13000);
  process.stdout.on('error', () => process.exit(1));
  const onOpen = async () => {
    clearTimeout(deadline);
    const timeout = setTimeout(() => process.exit(1), 3000);
    try {
      await new Promise((resolveWrite, reject) =>
        process.stdout.write('ZL4:opened\n', error => error ? reject(error) : resolveWrite()));
      if (args.length === 3) {
        // Native Yes also needs a live parent's exact acknowledgement + EOF.
        // An absent parent, extra bytes, timeout, or a stale offer never starts I/O.
        const expected = Buffer.from('ZL4:confirm\n');
        let index = 0;
        for await (const chunk of process.stdin) {
          if (chunk.length > expected.length - index || !expected.subarray(index, index + chunk.length).equals(chunk))
            process.exit(1);
          index += chunk.length;
        }
        if (index !== expected.length) process.exit(1);
      }
      clearTimeout(timeout);
    } catch { process.exit(1); }
  };
  const { openSettingsBrowser } = await import('./editor-launch.mjs');
  const editor = await createSettingsServer({ root, updateSession: { nativeOffer: args[2], onOpen } });
  try {
    await openSettingsBrowser({ root, url: editor.url + '&updates=1' });
  } catch (error) {
    clearTimeout(deadline);
    await editor.close();
    throw error;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  openUpdateEditor(process.argv.slice(2)).catch(() => { process.exitCode = 1; });
