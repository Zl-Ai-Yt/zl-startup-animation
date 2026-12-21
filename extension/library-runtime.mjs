// One capability-scoped control channel for this animation, never a general app service.
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLibraryStore } from './media-library.mjs';
import { createSceneResourceBridge } from './scene-resource-bridge.mjs';
import { createNativeStream } from './native-stream.mjs';
import { openNativeScene } from './native-wallpaper.mjs';
import { withOpeningScene } from './update/guards.mjs';
import sceneTiming from '../scene-timing.js';
import { appProfile } from './app-profile.mjs';
import { sameToken } from './integrity.mjs';
import { earlySkinSource } from './early-skin.mjs';

// The app's own local-file protocol (ChatGPT: app://fs/@fs/C:/...).
export function nativeMediaURL(path, prefix = appProfile.mediaUrlPrefix) {
  const normalized = resolve(path).replace(/\\/g, '/');
  if (!/^[A-Za-z]:\//.test(normalized)) throw new Error('原生媒体读取仅支持本地 Windows 盘符路径。');
  return (
    prefix +
    normalized
      .split('/')
      .map((part, index) => (index === 0 ? part : encodeURIComponent(part)))
      .join('/')
  );
}

export async function selectionSettings(root, selection, sessionId = '', sceneBridge = null) {
  let images = { ...selection.images };
  if (selection.blank) images = { _libraryBlank: true };
  if (!selection.blank && selection.artworkAsset) {
    images.artworkUrl = nativeMediaURL(selection.artworkAsset.path);
  }
  if (
    selection.media &&
    (selection.media.kind === 'video' || (selection.media.kind === 'image' && selection.media.animated))
  ) {
    images.motionUrl = nativeMediaURL(selection.media.path);
    images.motionKind = selection.media.kind;
  }
  if (selection.scene) {
    images.scene = {
      manifest: selection.scene.manifest,
      properties: selection.scene.properties,
      identity: `scene:${selection.selectionId}:${selection.revision}`,
      assets: selection.scene.assets.map(asset => ({ ...asset, url: nativeMediaURL(asset.path), path: undefined }))
    };
    images._sceneBridge = sceneBridge;
  }
  return {
    version: 1,
    updatedAt: Date.now(),
    images: {
      ...images,
      _libraryManaged: true,
      _libraryRevision: selection.revision ?? 0,
      _librarySelectionId: selection.selectionId ?? null,
      _librarySessionId: sessionId
    }
  };
}

export async function notifyLibraryRuntimes(root) {
  const store = createLibraryStore(root),
    directory = join(root, 'Windows', 'library-runtime');
  await store.safe(directory);
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return { applied: false, count: 0, errors: [] };
    throw error;
  }
  const errors = [];
  let count = 0;
  for (const name of names) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
    const path = join(directory, name);
    await store.safe(path);
    let record;
    try {
      record = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      errors.push('运行会话记录无法读取。');
      continue;
    }
    if (
      record.root !== resolve(root) ||
      record.version !== 1 ||
      !Number.isInteger(record.pid) ||
      !/^[a-f0-9]{64}$/.test(record.token)
    )
      continue;
    let alive = true;
    try {
      process.kill(record.pid, 0);
    } catch (error) {
      alive = error.code === 'EPERM';
    }
    if (!alive) {
      await store.quarantine(path, 'expired-runtime');
      continue;
    }
    try {
      const url = new URL(record.url);
      if (
        url.protocol !== 'http:' ||
        url.hostname !== '127.0.0.1' ||
        url.pathname !== '/switch' ||
        url.username ||
        url.password ||
        url.hash ||
        !url.port
      )
        throw new Error('无效运行会话地址。');
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'X-Animation-Token': record.token },
        redirect: 'error',
        signal: AbortSignal.timeout(35000)
      });
      const result = await response.json();
      if (!response.ok || !result.applied) throw new Error(result.error || '窗口尚未完成切换。');
      count++;
    } catch (error) {
      errors.push(error.message);
    }
  }
  return { applied: count > 0 && errors.length === 0, count, errors };
}

export async function createLibraryRuntime({ root, buildInjection, store = createLibraryStore(root), updates = null }) {
  const id = randomUUID(),
    token = randomBytes(32).toString('hex'),
    directory = join(root, 'Windows', 'library-runtime');
  const admitted = work => withOpeningScene(root, updates?.startupScene, work);
  let selection = await admitted(() => store.prepareSelection({ consume: true, assetReferences: true }));
  const firstSelection = new WeakSet([selection]);
  if (selection.busy) return { busy: true, close: async () => {} };
  // Where the launcher last saw the ChatGPT window (physical pixels and DPI), as CSS size.
  async function lastWindowView() {
    try {
      const bounds = JSON.parse(await readFile(join(root, 'Windows', 'runtime-temp', 'window-bounds.json'), 'utf8'));
      const dpr = Number.isFinite(bounds.dpi) && bounds.dpi >= 72 && bounds.dpi <= 960 ? bounds.dpi / 96 : 1,
        width = bounds.right - bounds.left,
        height = bounds.bottom - bounds.top;
      if (!(width >= 320 && height >= 240 && width <= 16384 && height <= 16384)) return null;
      return { viewWidth: width / dpr, viewHeight: height / dpr, dpr };
    } catch {
      return null;
    }
  }
  const sceneResources = createSceneResourceBridge({
    nativeURL: nativeMediaURL,
    nativeStream: selected => {
      const stream = createNativeStream(root, selected, firstSelection.has(selected)
        ? params => admitted(() => openNativeScene(params)) : openNativeScene),
        options = selected.images.scenePlayback || {};
      if (options.mode !== 'poster' && options.quality !== 'auto' && (selected.images.wallpaperStrength ?? 42) > 0) {
        const { width, height } = selected.scene.manifest.canvas;
        const timing = sceneTiming.sceneTiming();
        const size = timing.sceneOutputSize({ quality: options.quality, ratio: width / height });
        const render = { width: Math.max(16, size.width), height: Math.max(16, size.height) };
        // The first frame is prepared before the page exists, at the size the page will
        // show it in the window the launcher last recorded (see sceneTransferSize). A 4K
        // first frame took about half a second to decode while ChatGPT was starting.
        const output = lastWindowView().then(view => {
          if (!view) return null;
          const fit = selected.images.backgroundFit === 'contain' ? 'contain' : 'cover';
          const full = timing.sceneTransferSize({ render, fit, ...view });
          return fit === 'cover' ? timing.visibleTransfer(full, view.viewWidth, view.viewHeight) : full;
        });
        stream.preload(render.width, render.height, true, output);
      }
      return stream;
    },
    sessionId: id
  });
  let client = null,
    closed = false,
    ownsLayer = false,
    tail = Promise.resolve(),
    generation = 0,
    heartbeat,
    missedHeartbeats = 0;
  let sourceRevision, sourceApplyOnly, source, descriptor;
  prepareSource(false);
  // Newer ChatGPT desktop builds replace the main window's page target shortly
  // after launch ("Refreshing session…"). A retained layer whose page closes waits
  // this long for the launcher to follow the window onto its replacement page.
  const lostGraceMs = 30000,
    lostWaiters = [];
  let lostTimer = null;
  function retain(current) {
    current.onClose?.(() => {
      if (closed || client !== current) return;
      clearTimeout(lostTimer);
      lostTimer = setTimeout(() => {
        if (client === current) close().catch(() => {});
      }, lostGraceMs);
      // The original engine's scene stays up briefly for a replacement page (signing
      // out reloads the page). If none comes back (ChatGPT was closed), it is released
      // a few seconds later instead of after the 30 s grace of the whole session.
      sceneResources.pageLost();
      for (const resolveLost of lostWaiters.splice(0)) resolveLost(true);
    });
  }
  // See early-skin.mjs: the next document of the retained page starts with the selected
  // poster as its wallpaper. One registration per page connection, renewed on a switch.
  let earlySkin = null,
    skinCss = null;
  const placeholders = new Map();
  // A small copy of the selected picture, inlined, shown blurred until the full poster
  // is decoded in the new document (early-skin.mjs). Read through the library's own
  // asset checks; anything unexpected simply means no placeholder.
  function placeholderFor(current) {
    const key = `${current.selectionId}:${current.revision}`;
    if (!placeholders.has(key))
      placeholders.set(
        key,
        (async () => {
          if (!current.selectionId) return null;
          // Only the small blurred placeholder for a future document needs this.
          // Prefer the existing import thumbnail over decoding a 4K PNG and
          // generating a new settings-page preview on the startup thread.
          for (const part of current.scene ? ['thumbnail', 'scene-cover'] : ['thumbnail']) {
            try {
              const asset = await store.getAsset(current.selectionId, part, { allowBrowse: true });
              if (!asset?.path || !/^image\/(?:png|jpeg|webp)$/.test(asset.mime) || !(asset.size <= 640 * 1024))
                continue;
              return `data:${asset.mime};base64,${(await readFile(asset.path)).toString('base64')}`;
            } catch {}
          }
          return null;
        })()
      );
    return placeholders.get(key);
  }
  async function earlySkinFor(current) {
    const images = current.images || {};
    const strength = Number.isFinite(images.wallpaperStrength)
      ? Math.max(0, Math.min(75, images.wallpaperStrength))
      : 42;
    if (current.blank || !current.artworkAsset?.path || strength === 0) return null;
    skinCss ??= readFile(join(root, 'extension', 'wallpaper.css'), 'utf8');
    return earlySkinSource({
      image: nativeMediaURL(current.artworkAsset.path),
      wash: 1 - strength / 100,
      fit: images.backgroundFit === 'contain' ? 'contain' : 'cover',
      placeholder: await placeholderFor(current),
      css: await skinCss,
      protocol: appProfile.page.protocol,
      host: appProfile.page.host,
      path: appProfile.page.path
    });
  }
  async function refreshEarlySkin(target) {
    if (!target || target.closed || closed) return;
    const skin = await earlySkinFor(selection);
    if (target !== client || target.closed) return;
    if (earlySkin?.client === target) {
      if (earlySkin.source === skin) return;
      const old = earlySkin;
      earlySkin = null;
      await target
        .call('Page.removeScriptToEvaluateOnNewDocument', { identifier: old.identifier }, 1500)
        .catch(() => {});
    }
    if (!skin || target !== client || target.closed) return;
    const { identifier } = await target.call('Page.addScriptToEvaluateOnNewDocument', { source: skin }, 1500);
    earlySkin = { client: target, identifier, source: skin };
  }
  // Resolves true when the retained page has closed (follow it), false once the session ends.
  function whenLost() {
    if (closed) return Promise.resolve(false);
    if (client?.closed) return Promise.resolve(true);
    return new Promise(resolveLost => lostWaiters.push(resolveLost));
  }
  function prepareSource(applyOnly) {
    sourceRevision = selection.revision;
    sourceApplyOnly = applyOnly;
    source = buildSource(applyOnly);
    source.catch(() => {});
  }
  async function buildSource(applyOnly) {
    const sharedSettings = await selectionSettings(root, selection, id, sceneResources.select(selection));
    return buildInjection(root, { sharedSettings, applyOnly });
  }
  async function refresh(applyOnly) {
    const ticket = generation;
    const state = await store.getState();
    if (closed) throw new Error('动画会话已结束。');
    if ((state.revision ?? 0) === selection.revision) return true;
    await selection.rollback();
    const next = await store.prepareSelection({ consume: !applyOnly, assetReferences: true });
    if (closed || ticket !== generation) {
      await next.rollback?.();
      if (closed) throw new Error('动画会话已结束。');
      return false;
    }
    if (next.busy) throw new Error('另一次启动正在使用素材队列。');
    selection = next;
    prepareSource(applyOnly);
    return true;
  }
  function serial(fn) {
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  }
  async function clearLayer() {
    dropEntry();
    if (!client || closed) return;
    await client.call('Runtime.evaluate', {
      expression: `(()=>{const e=globalThis.__zlPreludeWindowsExtension;if(e?.status().librarySessionId===${JSON.stringify(id)})e.dispose();})()`,
      returnByValue: true
    });
    ownsLayer = false;
  }
  async function install(currentClient, { applyOnly = false } = {}) {
    return serial(async () => {
      if (closed) throw new Error('动画会话已结束。');
      const renewScene = !!selection.scene && client && client !== currentClient;
      if (client !== currentClient) {
        if (client && !client.closed) throw new Error('重连只能在原窗口连接关闭后进行。');
        dropEntry();
        clearTimeout(lostTimer);
        lostTimer = null;
        if (renewScene) await sceneResources.detach();
        client = currentClient;
        missedHeartbeats = 0;
        // A full navigation can replace the document without replacing its socket.
        // Let attachAnimation reselect the verified app page in either case.
        await currentClient.call('Page.enable');
        const unwatch = currentClient.on('Page.frameNavigated', ({ frame }) => {
          if (frame && !frame.parentId) currentClient.close();
        });
        currentClient.onClose(unwatch);
        if (renewScene) await clearLayer();
      }
      if (renewScene || applyOnly !== sourceApplyOnly) prepareSource(applyOnly);
      for (let attempt = 0; attempt < 8; attempt++) {
        const ticket = generation;
        if (!(await refresh(applyOnly))) continue;
        const expression = await source;
        const state = await store.getState();
        if (closed) throw new Error('动画会话已结束。');
        if ((state.revision ?? 0) !== sourceRevision || ticket !== generation) continue;
        await sceneResources.attach(client);
        if (closed) throw new Error('动画会话已结束。');
        const result = await client.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (result.exceptionDetails || result.result?.value?.installed !== true) {
          await clearLayer();
          throw new Error('动画画面无法创建。');
        }
        ownsLayer = !result.result.value.alreadyActive;
        const latest = await store.getState();
        if (ticket !== generation || (latest.revision ?? 0) !== selection.revision) {
          await clearLayer();
          continue;
        }
        refreshEarlySkin(client).catch(() => {});
        // Use the native notice channel even if this opening never completes.
        if (!applyOnly) void pollUpdates(currentClient, null, ticket).catch(() => {});
        return result;
      }
      throw new Error('素材设置连续变化，请保存完成后再启动。');
    });
  }
  async function switchNow() {
    const ticket = ++generation;
    // Erase the old visual before decoding the replacement. A failure stays blank.
    await clearLayer();
    return serial(async () => {
      if (closed) throw new Error('动画会话已结束。');
      if (ticket !== generation) return { applied: false, error: '设置又有更新，正在使用最新选择。' };
      await selection.rollback();
      const next = await store.prepareSelection({ consume: false, assetReferences: true });
      if (closed || ticket !== generation) {
        await next.rollback?.();
        return { applied: false, error: closed ? '动画会话已结束。' : '设置又有更新，正在使用最新选择。' };
      }
      selection = next;
      prepareSource(!!client);
      if (!client) return { applied: true, pending: true };
      const expression = await source;
      if (ticket !== generation) return { applied: false, error: '设置又有更新，正在使用最新选择。' };
      const state = await store.getState();
      if ((state.revision ?? 0) !== selection.revision) return { applied: false, error: '设置已更新，请重试。' };
      await clearLayer();
      await sceneResources.attach(client);
      if (closed || ticket !== generation) return { applied: false };
      const result = await client.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails || result.result?.value?.installed !== true) {
        await clearLayer();
        throw new Error('新固定素材无法显示，旧背景已清空。');
      }
      ownsLayer = !result.result.value.alreadyActive;
      const latest = await store.getState();
      if (ticket !== generation || (latest.revision ?? 0) !== selection.revision) {
        await clearLayer();
        return { applied: false, error: '设置又有更新，旧画面已清空。' };
      }
      for (let n = 0; n < (selection.scene ? 400 : 80); n++) {
        if (closed) return { applied: false };
        if (ticket !== generation) {
          await clearLayer();
          return { applied: false };
        }
        const r = await client.call('Runtime.evaluate', {
          expression: 'globalThis.__zlPreludeWindowsExtension?.status()',
          returnByValue: true
        });
        const status = r.result?.value;
        if (
          status?.librarySessionId === id &&
          status.ready &&
          status.libraryRevision === selection.revision &&
          status.librarySelectionId === (selection.selectionId ?? null)
        ) {
          const confirmed = await store.getState();
          if ((confirmed.revision ?? 0) !== selection.revision) {
            await clearLayer();
            return { applied: false, error: '设置已变化，旧画面已清空。' };
          }
          queueEntry();
          // The next document should start with the newly selected poster.
          refreshEarlySkin(client).catch(() => {});
          if (status.scene?.error)
            return {
              applied: false,
              error: status.scene.error.message || '互动场景不可用，已保留封面。',
              poster: true
            };
          return { applied: true };
        }
        if (['failed', 'timeout'].includes(status?.phase)) {
          await clearLayer();
          throw new Error('新素材显示失败，已保持空白。');
        }
        await delay(75);
      }
      await clearLayer();
      throw new Error('新素材准备超时，旧背景已清空。');
    });
  }
  async function ready(state, checked = client) {
    const ownerGeneration = generation;
    if (closed) return { retained: false };
    if (!state?.ready) throw new Error('素材尚未就绪，轮换队列保持原样。');
    if (state.librarySessionId !== id) {
      await selection.rollback();
      return { retained: false };
    }
    const current = await store.getState();
    // Record the verified original opening before a simultaneous settings save
    // can switch this layer. This only grants the next scheduled heartbeat;
    // ready() never initiates update I/O, nor does an applyOnly layer grant it.
    observeOpening(checked, state, ownerGeneration);
    if ((current.revision ?? 0) !== selection.revision) {
      await switchNow();
      retain(client);
      return { retained: true };
    }
    if (state.libraryRevision !== selection.revision || state.librarySelectionId !== (selection.selectionId ?? null))
      throw new Error('动画确认对应的素材版本已变化。');
    // The selected art can still be used when only native motion fails. A visible
    // poster must not leave this scene at the head on every subsequent launch.
    const hasPoster = state.wallpaper === true && state.imageBytes > 0;
    if (state.scene?.error && !hasPoster) await selection.rollback();
    else await selection.commit();
    retain(client);
    if (updates && !sourceApplyOnly) void pollUpdates(checked, state, ownerGeneration).catch(() => {});
    queueEntry();
    return { retained: true };
  }
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    if (
      request.method !== 'POST' ||
      request.url !== '/switch' ||
      request.headers.host !== `127.0.0.1:${server.address()?.port}` ||
      !sameToken(request.headers['x-animation-token'], token) ||
      request.headers.origin
    ) {
      response.writeHead(403);
      response.end('{"error":"Unauthorized"}');
      return;
    }
    request.resume();
    try {
      const result = await switchNow();
      response.end(JSON.stringify(result));
    } catch (error) {
      response.statusCode = 409;
      response.end(JSON.stringify({ applied: false, error: error.message }));
    }
  });
  // Only a verified installed session opts in. Neither a preview, a switched
  // background nor a reconnect alone can start a check. Keep all update I/O
  // outside the connection watchdog and off the startup/animation critical path.
  const life = new AbortController();
  let updater, pollPending = false, completedOpening = false, nextPoll = 0;
  let refreshPending = !!updates?.startupRefresh, startupRead = false, noticeProbe, probeUntil = 0;
  // Completion only schedules a local status read. If the worker failed to
  // start, the existing service rechecks eligibility under its state lock.
  if (refreshPending) updates.startupRefresh.then(ok => {
    if (closed) return;
    refreshPending = false;
    startupRead = ok;
    if (ownsLayer && client && !client.closed) probeNotice();
  }).catch(() => { refreshPending = false; });

  function probeNotice() {
    if (closed || !ownsLayer || !client || client.closed || noticeProbe) return;
    const checked = client, ticket = generation;
    noticeProbe = setTimeout(async () => {
      noticeProbe = null;
      if (!currentOwner(checked, ticket)) return;
      try {
        const r = await checked.call('Runtime.evaluate', {
          expression: 'globalThis.__zlPreludeWindowsExtension?.status()', returnByValue: true
        }, 2500);
        if (!r.exceptionDetails) await pollUpdates(checked, r.result?.value, ticket);
      } catch { /* The regular heartbeat remains the fallback. */ }
    }, 400);
    noticeProbe.unref?.();
  }
  // The optional extra entry is separate from notification/auto-check policy.
  // A restored background has no new reveal signal; it can inherit eligibility
  // only from this same owner's previously completed, revealed opening.
  let entry = null, entryTimer, entryId, refreshingEntry = false, revealedOpening = false;
  // A socket may return to our already-installed renderer. Only the entry
  // can resume, after entryReady verifies this session again; never grant
  // scene ownership or permission to poll from a replacement connection.
  const ownsEntry = () => ownsLayer || (sourceApplyOnly && revealedOpening);
  function dropEntry() {
    clearTimeout(entryTimer);
    entry?.dispose();
    entry = null;
  }
  async function refreshEntry(checked, state) {
    if (typeof updates?.openCenter !== 'function' || refreshingEntry) return;
    const ticket = generation;
    const active = () => !closed && checked === client && !checked?.closed && ownsEntry() && generation === ticket;
    if (!checked || !active()) return;
    refreshingEntry = true;
    try {
      const { entryReady, entryOffer, attachUpdateEntry } = await import('./update-entry-runtime.mjs');
      const restored = sourceApplyOnly && revealedOpening;
      if (!active()) return;
      if (!entryReady(state, id, restored)) { dropEntry(); return; }
      if (!sourceApplyOnly) revealedOpening = true;
      if (!updater) {
        const { createUpdateService } = await import('./update/service.mjs');
        if (!active()) return;
        updater ??= createUpdateService(root);
      }
      const item = await entryOffer(updater);
      if (!active()) return;
      if (!item) { dropEntry(); return; }
      const level = item.kind;
      if (entry && !entry.closed && entry.client === checked && entryId === item.id) await entry.refresh(level);
      else {
        dropEntry();
        const mounted = await attachUpdateEntry({ client: checked, active, id, restored, level,
          open: async () => {
            if (!active() || (await entryOffer(updater))?.id !== item.id || !active()) {
              mounted?.dispose();
              return null;
            }
            return updates.openCenter();
          } });
        if (active()) { entry = mounted; entryId = item.id; }
        else mounted?.dispose();
      }
    } catch { if (active()) dropEntry(); }
    finally { refreshingEntry = false; }
  }
  function queueEntry() {
    if (typeof updates?.openCenter !== 'function' || closed || !client || !ownsEntry()) return;
    clearTimeout(entryTimer);
    const checked = client;
    entryTimer = setTimeout(async () => {
      if (closed || client !== checked || checked.closed || !ownsEntry()) return;
      try {
        const reply = await checked.call('Runtime.evaluate', {
          expression: 'globalThis.__zlPreludeWindowsExtension?.status()', returnByValue: true
        }, 2500);
        if (!reply.exceptionDetails) await refreshEntry(checked, reply.result?.value);
      } catch { /* next heartbeat can retry; never disrupt playback */ }
    }, sourceApplyOnly ? 500 : 7000);
    entryTimer.unref?.();
  }
  function currentOwner(checked, ticket) {
    return !!checked && !closed && checked === client && !checked.closed && ownsLayer && generation === ticket;
  }
  function completeLayer(status) {
    return status?.librarySessionId === id && status.ready === true && status.completed === true &&
      status.phase === 'complete' && status.overlay === false &&
      status.libraryRevision === selection.revision && status.librarySelectionId === (selection.selectionId ?? null);
  }
  function observeOpening(checked, status, ticket) {
    if (updates && !sourceApplyOnly && currentOwner(checked, ticket) && completeLayer(status) && status.windowRevealed === true)
      completedOpening = true;
  }
  async function pollUpdates(checked, status, ticket) {
    const active = () => currentOwner(checked, ticket);
    if (!updates || !active()) return;
    observeOpening(checked, status, ticket);
    // applyOnly has no reveal signal. Inherit qualification only from a real,
    // completed opening of this same runtime; don't reset its poll schedule.
    const mandatoryOnly = !completeLayer(status) || !completedOpening ||
      (!sourceApplyOnly && status.windowRevealed !== true);
    if (mandatoryOnly && sourceApplyOnly) return;
    if (refreshPending || pollPending || Date.now() < nextPoll) return;
    pollPending = true;
    // Keep the first completed heartbeat available for ordinary reminders.
    const useCommitted = startupRead;
    try {
      if (!updater) {
        const { createUpdateService } = await import('./update/service.mjs');
        if (!active()) return;
        updater ??= createUpdateService(root);
      }
      const view = useCommitted ? await updater.status() : await updater.check();
      if (!active()) return;
      if (!mandatoryOnly) {
        startupRead = false;
        nextPoll = Date.now() + 5 * 60000;
      }
      if (mandatoryOnly && !view.blocked) {
        if (view.automatic && ['normal', 'important'].includes(view.level) && !view.skipped && !view.snoozeUntil) {
          if (!probeUntil) probeUntil = Date.now() + 30000;
          if (Date.now() < probeUntil) probeNotice();
        }
        return;
      }
      if (!active() || !view.automatic || view.level === 'none' || view.skipped || view.snoozeUntil) return;
      let notify = updates.notify;
      if (!notify && process.platform === 'win32') {
        const { supportsLocalNotice, showLocalNotice } = await import('./update/notice.mjs');
        if (supportsLocalNotice(root)) notify = notice => showLocalNotice(root, notice, life.signal);
      }
      if (notify && active()) {
        const notice = await updater.takeNotice({ mandatoryOnly, presented: updates.presented });
        if (notice && active()) await notify(notice);
      }
    } finally {
      pollPending = false;
    }
  }
  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(noticeProbe);
    life.abort();
    dropEntry();
    updater?.close();
    ++generation;
    clearInterval(heartbeat);
    clearTimeout(lostTimer);
    for (const resolveLost of lostWaiters.splice(0)) resolveLost(false);
    await selection.rollback().catch(() => {});
    server.close();
    server.closeAllConnections?.();
    await sceneResources.close();
    client?.close();
    client = null;
    if (descriptor) await store.quarantine(descriptor, 'runtime-session').catch(() => {});
  }
  try {
    await store.safe(directory);
    await mkdir(directory, { recursive: true });
    await store.safe(directory);
    await new Promise((res, rej) => {
      server.once('error', rej);
      server.listen(0, '127.0.0.1', res);
    });
    descriptor = join(directory, `${id}.json`);
    await store.safe(descriptor);
    await writeFile(
      descriptor,
      JSON.stringify({
        version: 1,
        root: resolve(root),
        pid: process.pid,
        url: `http://127.0.0.1:${server.address().port}/switch`,
        token
      }),
      { flag: 'wx' }
    );
    heartbeat = setInterval(async () => {
      // A closed page connection is handled by attachAnimation's retry or the lost-page grace period.
      if (!client || closed || client.closed) return;
      const checked = client, ticket = generation;
      try {
        const r = await checked.call(
          'Runtime.evaluate',
          { expression: 'globalThis.__zlPreludeWindowsExtension?.status()', returnByValue: true },
          5000
        );
        if (closed || client !== checked || checked.closed || ticket !== generation) return;
        const owner = r.result?.value?.librarySessionId;
        if (owner === id || !ownsLayer) {
          missedHeartbeats = 0;
          if (updates && owner === id) {
            void refreshEntry(checked, r.result.value).catch(() => {});
            void pollUpdates(checked, r.result.value, ticket).catch(() => {});
          } else dropEntry();
          return;
        }
        dropEntry();
        if (typeof owner === 'string' && owner) {
          await close();
          return;
        }
      } catch {
        if (closed || client !== checked || checked.closed || ticket !== generation) return;
      }
      // A throttled page can miss a probe while the window is covered. Revalidate
      // through the normal page-replacement path after repeated misses.
      if (++missedHeartbeats >= 3) checked.close();
    }, 15000);
    heartbeat.unref?.();
  } catch (error) {
    await close();
    throw error;
  }
  return {
    id,
    install,
    ready,
    close,
    switchNow,
    whenLost,
    get closed() {
      return closed;
    },
    get client() {
      return client;
    },
    get selection() {
      return selection;
    }
  };
}
