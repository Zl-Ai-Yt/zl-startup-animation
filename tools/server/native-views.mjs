// 预览窗口的帧请求串行处理。更新素材时使在途的选择结果失效。
import { readFile } from 'node:fs/promises';
import { createNativeStream } from '../../extension/native-stream.mjs';
export function createNativeViews({ settingsRoot, library, jsonBody }) {
  const nativeViews = new Map();
  let nativeGeneration = 0;
  async function retireNativeViews() {
    ++nativeGeneration;
    const views = [...nativeViews.values()];
    nativeViews.clear();
    await Promise.allSettled(views.map(view => view.stream.close()));
  }
  async function handle({ request, response, url, reply }) {
    if (url.pathname === '/api/library/native-pointer' && request.method === 'POST') {
      const p = await jsonBody(request, 1024);
      if (!/^[a-f0-9-]{36}$/.test(p.clientId) || !/^[a-f0-9-]{36}$/.test(p.item))
        return reply(400, { error: '原版会话编号无效。' });
      const view = nativeViews.get(p.clientId),
        point = p.pointer;
      if (!view || view.item !== p.item || view.revision !== p.revision)
        return reply(409, { error: '原版会话已失效。' });
      if (
        point &&
        typeof point === 'object' &&
        (point.cancel === true || [point.u, point.v].every(n => Number.isFinite(n) && n >= 0 && n <= 1))
      ) {
        // An acknowledgement can be lost after the click has already reached the engine.
        // The preview retries with the same sequence number in that case.
        if (p.sequence !== undefined) {
          if (!Number.isSafeInteger(p.sequence) || p.sequence <= 0) return reply(400, { error: '指针序号无效。' });
          if (p.sequence <= (view.pointerSequence || 0)) return reply(200, { received: true });
          view.pointerSequence = p.sequence;
        }
        view.touched = Date.now();
        view.stream.pointer({
          u: point.u,
          v: point.v,
          active: point.active === true,
          click: point.click === true,
          ...(point.down === true && !point.click && !point.cancel ? { down: true } : {}),
          cancel: point.cancel === true
        });
      }
      return reply(200, { received: true });
    }
    if (url.pathname === '/api/library/native-frame' && request.method === 'POST') {
      const p = await jsonBody(request, 2048);
      if (!/^[a-f0-9-]{36}$/.test(p.clientId) || !/^[a-f0-9-]{36}$/.test(p.item))
        return reply(400, { error: '原版会话编号无效。' });
      let view = nativeViews.get(p.clientId);
      if (p.stop) {
        if (view) {
          nativeViews.delete(p.clientId);
          await view.stream.close();
        }
        return reply(200, { closed: true });
      }
      if (!view) {
        const generation = nativeGeneration;
        const selected = await library.prepareSelection({ id: p.item, consume: false, assetReferences: true });
        if (generation !== nativeGeneration || !selected.scene?.nativeSource || selected.revision !== p.revision)
          return reply(409, { error: '当前壁纸已经更换。' });
        view = nativeViews.get(p.clientId);
        if (!view && nativeViews.size >= 4) return reply(429, { error: '原版预览窗口数量已达上限。' });
        view ||= {
          item: p.item,
          revision: p.revision,
          touched: Date.now(),
          stream: createNativeStream(settingsRoot, selected)
        };
        nativeViews.set(p.clientId, view);
      }
      if (view.item !== p.item || view.revision !== p.revision) return reply(409, { error: '原版会话已失效。' });
      view.touched = Date.now();
      if (typeof p.enabled === 'boolean') {
        view.stream.cue(p.enabled);
        return reply(200, { received: true });
      }
      if (view.reading) return reply(429, { error: '已有正在读取的画面。' });
      view.reading = true;
      try {
        // Bitmaps are area-averaged to the size the preview shows them at.
        const output =
          Number.isInteger(p.outWidth) && Number.isInteger(p.outHeight) && p.outWidth >= 16 && p.outHeight >= 16
            ? { width: p.outWidth, height: p.outHeight }
            : null;
        const bytes = await view.stream.frame(p.width, p.height, p.bitmap === true, p.pointer, output);
        if (bytes.path) {
          await library.safe(bytes.path);
          const data = await readFile(bytes.path);
          response.writeHead(200, {
            'Content-Type': 'image/bmp',
            'Content-Length': data.length,
            'Cache-Control': 'no-store'
          });
          response.end(data);
          return;
        }
        response.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': bytes.length,
          'Cache-Control': 'no-store'
        });
        response.end(bytes);
        return;
      } finally {
        view.reading = false;
      }
    }
  }
  function expire() {
    for (const [key, view] of nativeViews)
      if (Date.now() - view.touched > 45000) {
        nativeViews.delete(key);
        view.stream.close().catch(() => {});
      }
  }
  return { retireNativeViews, handle, expire };
}
