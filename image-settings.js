/* Library media import and one-time contour tracing. */
(function (scope) {
  'use strict';
  // Longest side of the temporary tracing copy. The saved wallpaper keeps its resolution.
  const TRACE_LIMIT = 2560;
  const FILE_LIMIT = 256 * 1024 * 1024;
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime', 'video/ogg'];
  function mediaType(file) {
    const extension = String(file.name || '')
      .match(/\.(png|apng|jpg|jpeg|webp|gif|mp4|m4v|webm|mov|ogv|ogg)$/i)?.[1]
      .toLowerCase();
    // OS associations may report M4V as video/x-m4v or Ogg as audio/ogg.
    // Keep import decoding and original-file upload on the same canonical MIME;
    // successful native frame decoding, not the suffix, decides compatibility.
    return (
      {
        png: 'image/png',
        apng: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        gif: 'image/gif',
        mp4: 'video/mp4',
        m4v: 'video/mp4',
        webm: 'video/webm',
        mov: 'video/quicktime',
        ogv: 'video/ogg',
        ogg: 'video/ogg'
      }[extension] ||
      { 'image/apng': 'image/png', 'video/x-m4v': 'video/mp4', 'application/ogg': 'video/ogg' }[file.type] ||
      file.type ||
      ''
    );
  }
  function isAnimatedImage(data, type) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const fourCC = offset => String.fromCharCode(...bytes.subarray(offset, offset + 4));
    if (type === 'image/gif') return true;
    if (type === 'image/png') {
      if (
        bytes.length < 8 ||
        bytes[0] !== 137 ||
        fourCC(1) !== 'PNG\r' ||
        bytes[5] !== 10 ||
        bytes[6] !== 26 ||
        bytes[7] !== 10
      )
        return false;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let offset = 8; offset + 12 <= bytes.length; ) {
        const length = view.getUint32(offset),
          end = offset + 12 + length;
        if (end > bytes.length) return false;
        const chunk = fourCC(offset + 4);
        if (chunk === 'acTL') return length === 8 && view.getUint32(offset + 8) > 0;
        if (chunk === 'IEND') break;
        offset = end;
      }
    }
    if (type === 'image/webp') {
      if (bytes.length < 12 || fourCC(0) !== 'RIFF' || fourCC(8) !== 'WEBP') return false;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let offset = 12; offset + 8 <= bytes.length; ) {
        const length = view.getUint32(offset + 4, true),
          end = offset + 8 + length;
        if (end > bytes.length) return false;
        if (fourCC(offset) === 'VP8X') return length >= 10 && !!(bytes[offset + 8] & 2);
        offset = end + (length & 1);
      }
    }
    return false;
  }
  if (typeof module !== 'undefined') {
    module.exports = { ...require('./tools/import/vectorize.js'), mediaType, isAnimatedImage };
    return;
  }
  const DATA_LIMIT = scope.ZLPreludeWindowsDefaults.artworkBytes;
  const { firstImageFrame, firstVideoFrame } = scope.FrameDecoder.createDecoder({ aborted, checkAbort, withTimeout });
  const { readBlob, posterData, thumbnailData } = scope.Poster.createPoster({
    aborted,
    checkAbort,
    withTimeout,
    progress,
    yieldTask,
    DATA_LIMIT
  });
  function aborted() {
    return new DOMException('已取消素材导入。', 'AbortError');
  }
  function checkAbort(signal) {
    if (signal?.aborted) throw aborted();
  }
  function progress(options, phase, label, loaded, total) {
    checkAbort(options.signal);
    if (typeof options.onProgress === 'function')
      options.onProgress({
        phase,
        label,
        ...(Number.isFinite(loaded) && Number.isFinite(total) ? { loaded, total } : {})
      });
    checkAbort(options.signal);
  }
  // A timer also works while the settings window is hidden; animation frames do not.
  function yieldTask(signal) {
    return new Promise((resolve, reject) =>
      setTimeout(() => {
        try {
          checkAbort(signal);
          resolve();
        } catch (error) {
          reject(error);
        }
      }, 0)
    );
  }
  function tracePixels(pixels, width, height, options) {
    checkAbort(options.signal);
    return new Promise((resolve, reject) => {
      let worker,
        settled = false;
      const timer = setTimeout(() => finish(new Error('生成线稿超时，原设置未改变。请重试或换一份素材。')), 120000);
      const cancel = () => finish(aborted());
      options.signal?.addEventListener('abort', cancel, { once: true });
      function finish(error, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', cancel);
        worker?.terminate();
        error ? reject(error) : resolve(value);
      }
      try {
        // Transfer the exact canvas pixels. Only the computation moves off the UI thread.
        worker = new Worker('/tools/contour-worker.js');
        worker.onmessage = event =>
          event.data.error ? finish(new Error(event.data.error)) : finish(null, event.data.result);
        worker.onerror = event => {
          event.preventDefault();
          finish(new Error('线稿处理程序未能启动，请关闭设置页并重新运行“修改图片配置.bat”。'));
        };
        worker.onmessageerror = () => finish(new Error('线稿处理结果无法读取，请重试。'));
        worker.postMessage({ pixels: pixels.buffer, width, height }, [pixels.buffer]);
      } catch (error) {
        finish(new Error('当前页面无法启动线稿处理程序，请使用“修改图片配置.bat”打开设置。'));
      }
    });
  }
  function withTimeout(promise, message, { signal, timeout = 20000 } = {}) {
    checkAbort(signal);
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        const error = new Error(message);
        error.name = 'TimeoutError';
        finish(error);
      }, timeout);
      const cancel = () => finish(aborted());
      signal?.addEventListener('abort', cancel, { once: true });
      function finish(error, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        error ? reject(error) : resolve(value);
      }
      Promise.resolve(promise).then(
        value => finish(null, value),
        error => finish(error)
      );
    });
  }
  async function importImage(file, kind = 'artwork', options = {}) {
    if (kind && typeof kind === 'object') {
      options = kind;
      kind = 'artwork';
    }
    progress(options, 'check', '正在检查素材…');
    if (!file || !file.size) throw new Error('请选择一份完整的图片或视频。');
    if (file.size > FILE_LIMIT) throw new Error('请选择不超过 256 MiB 的图片或视频。');
    const type = mediaType(file),
      video = VIDEO_TYPES.includes(type);
    if (!IMAGE_TYPES.includes(type) && !video)
      throw new Error('请选择 PNG、JPEG、WebP、GIF、MP4、M4V、WebM、MOV、OGV 或 Ogg 素材。');
    await yieldTask(options.signal);
    // Videos remain file-backed Blob URLs: decoding a poster never reads or
    // base64-encodes the full movie. The library uploads original bytes separately.
    const bytes = video ? null : await readBlob(file, 'bytes', options, 'read', '正在读取图片…');
    const animated = video || isAnimatedImage(bytes, type);
    const originalBlob = file.type === type ? file : file.slice(0, file.size, type),
      url = URL.createObjectURL(originalBlob);
    let frame, small;
    try {
      progress(options, 'decode', '正在读取素材首帧…');
      await yieldTask(options.signal);
      frame = video
        ? await firstVideoFrame(url, options)
        : await firstImageFrame(originalBlob, type, url, bytes, animated, options);
      const frameWidth = frame.naturalWidth || frame.width,
        frameHeight = frame.naturalHeight || frame.height;
      if (kind === 'avatar') {
        const avatar = document.createElement('canvas');
        avatar.width = avatar.height = 512;
        const ctx = avatar.getContext('2d');
        ctx.fillStyle = '#08060d';
        ctx.fillRect(0, 0, 512, 512);
        const scale = Math.max(512 / frameWidth, 512 / frameHeight),
          w = frameWidth * scale,
          h = frameHeight * scale;
        ctx.drawImage(frame, (512 - w) / 2, (512 - h) / 2, w, h);
        return { avatar: avatar.toDataURL('image/png') };
      }
      progress(options, 'trace', '正在生成增强线稿…');
      await yieldTask(options.signal);
      small = document.createElement('canvas');
      const traceScale = Math.min(1, TRACE_LIMIT / frameWidth, TRACE_LIMIT / frameHeight);
      small.width = Math.max(1, Math.round(frameWidth * traceScale));
      small.height = Math.max(1, Math.round(frameHeight * traceScale));
      const smallCtx = small.getContext('2d', { willReadFrequently: true });
      if (!smallCtx) throw new Error('无法生成线稿，请重试。');
      smallCtx.fillStyle = '#08060d';
      smallCtx.fillRect(0, 0, small.width, small.height);
      smallCtx.imageSmoothingEnabled = true;
      smallCtx.imageSmoothingQuality = 'high';
      smallCtx.drawImage(frame, 0, 0, small.width, small.height);
      const { contours, weights: contourWeights } = await tracePixels(
        smallCtx.getImageData(0, 0, small.width, small.height).data,
        small.width,
        small.height,
        options
      );
      checkAbort(options.signal);
      if (!contours.length) throw new Error('首帧轮廓太少，请选择边缘更清晰的素材。');
      await yieldTask(options.signal);
      const artwork = animated
        ? await posterData(frame, options)
        : await readBlob(originalBlob, 'data', options, 'read', '正在保留原图…');
      if (!/^data:image\//.test(artwork) || artwork.length > DATA_LIMIT)
        throw new Error('首帧图片过大，无法保存；请换一份素材。');
      const result = {
        artwork,
        contours,
        contourWeights,
        thumbnail: await thumbnailData(frame, frameWidth, frameHeight, options)
      };
      if (animated) {
        result.motionKind = video ? 'video' : 'image';
        if (options.includeOriginal !== false)
          result.motion = await readBlob(originalBlob, 'data', options, 'read', '正在保留动态原素材…');
      }
      progress(options, 'done', '素材准备完成。');
      return result;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new Error(error.message || '素材无法读取，请换一份图片或视频。');
    } finally {
      URL.revokeObjectURL(url);
      if (frame) {
        frame.removeAttribute('src');
        frame.width = 0;
        frame.height = 0;
      }
      if (small) {
        small.width = 0;
        small.height = 0;
      }
    }
  }
  async function loadSettings() {
    if (scope.ZL_PRELUDE_WINDOWS_SETTINGS?.images?._libraryManaged)
      return { ...scope.ZL_PRELUDE_WINDOWS_SETTINGS.images };
    if (scope.ZL_PRELUDE_WINDOWS_SETTINGS_STORE) {
      const images = await scope.ZL_PRELUDE_WINDOWS_SETTINGS_STORE.load();
      if (images?._libraryManaged) return images;
    }
    // A standalone HTML file has no library authority. Old browser-local images
    // must never silently reappear after the library has been cleared or moved.
    return { _libraryManaged: true, _libraryBlank: true };
  }
  async function saveSettings() {
    throw new Error('请使用“修改图片配置.bat”管理固定素材和轮换模式。');
  }
  scope.imageSettings = { load: loadSettings, save: saveSettings, importImage, importMedia: importImage };
})(typeof window === 'undefined' ? globalThis : window);
