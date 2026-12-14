(() => {
  'use strict';
  const query = new URLSearchParams(location.search),
    headers = { 'X-Settings-Token': query.get('token') },
    $ = id => document.getElementById(id),
    stage = $('scene-stage');
  let player,
    controller,
    generation = 0,
    paused = false,
    timer,
    revision,
    polling = false,
    poster;
  function message(text, error = false) {
    $('scene-message').textContent = text;
    $('scene-message').classList.toggle('error', error);
  }
  async function request(path, signal) {
    const response = await fetch(path, { headers, signal });
    const value = await response.json();
    if (!response.ok || value.error) throw new Error(value.error || '素材读取失败。');
    return value;
  }
  function resize() {
    player?.resize({
      cssWidth: stage.clientWidth,
      cssHeight: stage.clientHeight,
      dpr: devicePixelRatio || 1,
      fit: stage.dataset.fit || 'cover'
    });
  }
  function dispose() {
    controller?.abort();
    controller = null;
    player?.dispose();
    player = null;
    clearInterval(timer);
    stage.replaceChildren();
    poster = null;
  }
  function diagnostics() {
    if (!player) return;
    const value = player.getStatus();
    $('scene-diagnostics').textContent = JSON.stringify(value, null, 2);
    $('scene-summary').textContent =
      (value.backend === 'wallpaper-engine-native'
        ? 'Wallpaper Engine 原版'
        : value.ready
          ? '场景正在运行'
          : '正在准备') +
      (value.width && value.height ? ' · ' + value.width + ' × ' + value.height : '') +
      ' · 目标 ' +
      (value.options?.fps === 0 ? '跟随屏幕' : (value.options?.fps || 30) + ' fps') +
      (value.frameIntervalsMs?.median
        ? ' · 帧间隔中位数 ' +
          value.frameIntervalsMs.median.toFixed(1) +
          ' ms' +
          (value.frameIntervalsMs.p95 ? ' · P95 ' + value.frameIntervalsMs.p95.toFixed(1) + ' ms' : '')
        : '') +
      (value.paused?.length ? ' · 已暂停' : '');
    if (value.error) message('互动播放已回退或暂停：' + (value.error.message || value.error.code || value.error), true);
  }
  async function load() {
    dispose();
    const ticket = ++generation;
    controller = new AbortController();
    const signal = controller.signal;
    paused = false;
    $('scene-pause').disabled = true;
    $('scene-pause').textContent = '暂停';
    $('scene-diagnostics').textContent = '';
    message('正在读取授权场景资源…');
    try {
      const value = await request(
        '/api/library/selection' + (query.get('item') ? '?item=' + encodeURIComponent(query.get('item')) : ''),
        signal
      );
      if (ticket !== generation) return;
      revision = value.revision;
      const images = value.images,
        scene = images.scene;
      if (!scene) throw new Error(value.error || '当前素材不是互动场景，请返回素材库选择。');
      const manifest = scene.manifest;
      stage.dataset.fit = images.backgroundFit || 'cover';
      $('scene-title').textContent = value.media?.name || manifest.source?.title || '互动场景';
      $('scene-compatibility').textContent =
        manifest.compatibility?.status === 'supported'
          ? '受支持的互动场景'
          : manifest.compatibility?.status === 'partial'
            ? '部分兼容 · 动态场景'
            : '兼容性：' + (manifest.compatibility?.status || '未知');
      const effectCount =
          manifest.stats?.effectCount ??
          (manifest.layers || []).reduce((sum, layer) => sum + (layer.effects?.length || 0), 0),
        options = images.scenePlayback || {},
        notes = window.ZLPreludeWindowsCompatLoader.summary(manifest.compatibility);
      $('scene-description').textContent =
        manifest.canvas.width +
        ' × ' +
        manifest.canvas.height +
        ' · ' +
        (manifest.stats?.layerCount ?? 0) +
        ' 个图层 · ' +
        effectCount +
        ' 组效果 · ' +
        (manifest.stats?.particleCount ?? 0) +
        ' 个粒子系统';
      $('scene-compatibility-note').textContent = notes;
      $('scene-compatibility-note').hidden = !notes;
      poster = document.createElement('img');
      poster.alt = '场景封面';
      poster.src =
        images.artwork ||
        '/library-media/' +
          encodeURIComponent(value.selectionId) +
          '/poster?token=' +
          encodeURIComponent(query.get('token'));
      stage.append(poster);
      if (options.mode === 'poster') {
        message('已选择静态封面模式。请在素材库设置中切换为互动场景。');
        return;
      }
      const dependencies = await window.ZLPreludeWindowsCompatLoader.ensure(manifest, { signal });
      if (ticket !== generation || signal.aborted) return;
      if (!dependencies.createPlayer) throw new Error('此素材无法使用 Wallpaper Engine 原版预览。');
      let liveCanvas,
        shown = false;
      player = dependencies.createPlayer({
        ...dependencies,
        nativeEndpoint: scene.nativeEndpoint,
        ownerDocument: document,
        manifest,
        properties: scene.properties || null,
        generation: ticket,
        options,
        onCanvas: canvas => {
          if (ticket !== generation) {
            canvas.remove();
            return;
          }
          liveCanvas = canvas;
          stage.append(canvas);
          canvas.hidden = false;
          canvas.style.visibility = shown ? 'visible' : 'hidden';
        },
        onError: error => {
          if (ticket === generation) {
            message('互动播放不可用，保留封面：' + (error.message || error.code || error), true);
            if (poster) poster.hidden = false;
            if (liveCanvas) liveCanvas.style.visibility = 'hidden';
          }
        }
      });
      resize();
      await player.prepare({ signal });
      if (ticket !== generation || signal.aborted) return;
      if (!liveCanvas) {
        liveCanvas = player.canvas;
        if (liveCanvas) stage.append(liveCanvas);
      }
      shown = true;
      if (liveCanvas) {
        liveCanvas.hidden = false;
        liveCanvas.style.visibility = 'visible';
      }
      resize();
      player.handoff(stage);
      player.start();
      if (document.hidden) player.pause('hidden');
      poster.hidden = true;
      $('scene-pause').disabled = false;
      message('Wallpaper Engine 正在绘制此场景。');
      diagnostics();
      timer = setInterval(diagnostics, 1000);
    } catch (error) {
      if (signal.aborted || ticket !== generation) return;
      player?.dispose();
      player = null;
      message('无法播放互动场景' + (poster ? '，保留封面' : '') + '：' + error.message, true);
      if (poster) {
        stage.replaceChildren(poster);
        poster.hidden = false;
      }
    }
  }
  $('scene-pause').addEventListener('click', () => {
    if (!player) return;
    paused = !paused;
    paused ? player.pause('user') : player.resume('user');
    $('scene-pause').textContent = paused ? '继续' : '暂停';
    diagnostics();
  });
  $('scene-retry').addEventListener('click', () => load());
  const observer = new ResizeObserver(resize);
  observer.observe(stage);
  document.addEventListener('visibilitychange', () => {
    if (!player) return;
    document.hidden ? player.pause('hidden') : player.resume('hidden');
    diagnostics();
  });
  const poll = setInterval(async () => {
    if (polling || document.hidden || revision === undefined) return;
    polling = true;
    try {
      const state = await request('/api/library', AbortSignal.timeout(15000));
      if (state.revision !== revision) {
        dispose();
        message('素材或设置已改变，先前的场景已释放。点击“重新加载”查看当前选择。');
        $('scene-pause').disabled = true;
        revision = undefined;
      }
    } catch (error) {
      dispose();
      message('设置服务已断开，场景预览已释放：' + error.message, true);
    } finally {
      polling = false;
    }
  }, 2500);
  window.addEventListener(
    'pagehide',
    () => {
      generation++;
      dispose();
      observer.disconnect();
      clearInterval(poll);
    },
    { once: true }
  );
  load();
})();
