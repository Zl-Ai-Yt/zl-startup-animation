// 冻结首张完整图片或视频帧。
(function (scope) {
  'use strict';
  function createDecoder({ aborted, checkAbort, withTimeout }) {
    function frozenCanvas(source, width, height) {
      if (!width || !height) throw new Error('素材没有可读取的画面。');
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法创建首帧画面，请换一份素材。');
      context.drawImage(source, 0, 0, width, height);
      return canvas;
    }
    function nativeImageFrame(url, options, deadline, sourceOnly = false) {
      checkAbort(options.signal);
      return new Promise((resolve, reject) => {
        const img = new Image();
        let settled = false;
        const timer = setTimeout(
          () => finish(new Error('图片读取超时，请换一份素材。')),
          Math.max(1, deadline - Date.now())
        );
        const cancel = () => finish(aborted());
        options.signal?.addEventListener('abort', cancel, { once: true });
        function finish(error, frame) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', cancel);
          img.onload = img.onerror = null;
          if (error || !sourceOnly) img.removeAttribute('src');
          error ? reject(error) : resolve(frame);
        }
        img.onload = () => {
          try {
            if (!img.naturalWidth || !img.naturalHeight) throw new Error('素材没有可读取的画面。');
            finish(null, sourceOnly ? img : frozenCanvas(img, img.naturalWidth, img.naturalHeight));
          } catch (error) {
            finish(error);
          }
        };
        img.onerror = () => finish(new Error('图片无法解码，请检查素材是否完整。'));
        img.src = url;
      });
    }
    async function firstImageFrame(file, type, url, bytes, animated, options) {
      const timeoutMessage = '首帧解码超时，请换一份素材。';
      const deadline = Date.now() + 20000;
      // Draw static images directly into the tracing canvas so the line result
      // uses the same source sampling as the preview and the sharing package.
      if (!animated) return nativeImageFrame(url, options, deadline, true);
      const limits = () => ({ signal: options.signal, timeout: Math.max(1, deadline - Date.now()) });
      const mustStop = error => error?.name === 'AbortError' || error?.name === 'TimeoutError';
      // Decode a complete frame explicitly; drawing the resulting VideoFrame does not animate.
      if (scope.ImageDecoder?.isTypeSupported) {
        let decoder,
          frame,
          expired = false;
        try {
          if (await withTimeout(scope.ImageDecoder.isTypeSupported(type), timeoutMessage, limits())) {
            decoder = new scope.ImageDecoder({ data: bytes, type, preferAnimation: true });
            const decoding = decoder.decode({ frameIndex: 0, completeFramesOnly: true }).then(result => {
              if (expired) {
                result.image.close();
                throw new Error(timeoutMessage);
              }
              return result;
            });
            const result = await withTimeout(decoding, timeoutMessage, limits());
            frame = result.image;
            return frozenCanvas(frame, frame.displayWidth, frame.displayHeight);
          }
        } catch (error) {
          if (mustStop(error)) throw error;
        } finally {
          expired = true;
          frame?.close();
          decoder?.close();
        }
      }
      // ImageBitmap and native canvas drawing use a single default/first image frame.
      if (scope.createImageBitmap) {
        let bitmap,
          expired = false;
        try {
          const decoding = scope.createImageBitmap(file).then(value => {
            if (expired) {
              value.close();
              throw new Error('首帧解码超时。');
            }
            return value;
          });
          bitmap = await withTimeout(decoding, timeoutMessage, limits());
          return frozenCanvas(bitmap, bitmap.width, bitmap.height);
        } catch (error) {
          if (mustStop(error)) throw error;
        } finally {
          expired = true;
          bitmap?.close();
        }
      }
      return nativeImageFrame(url, options, deadline);
    }
    function firstVideoFrame(url, options) {
      checkAbort(options.signal);
      return new Promise((resolve, reject) => {
        const video = document.createElement('video');
        let settled = false;
        video.preload = 'auto';
        video.muted = true;
        video.playsInline = true;
        const timer = setTimeout(
          () =>
            finish(
              new Error(
                '视频首帧读取超时；请确认文件完整，或使用 H.264 的 MP4 / M4V / MOV、VP8 / VP9 的 WebM。原设置未改变。'
              )
            ),
          20000
        );
        const cancel = () => finish(aborted());
        options.signal?.addEventListener('abort', cancel, { once: true });
        function finish(error, canvas) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', cancel);
          for (const event of ['loadeddata', 'canplay', 'seeked']) video.removeEventListener(event, capture);
          video.removeEventListener('loadedmetadata', metadata);
          video.removeEventListener('error', failed);
          video.pause();
          video.removeAttribute('src');
          video.load();
          error ? reject(error) : resolve(canvas);
        }
        function capture() {
          if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
          try {
            finish(null, frozenCanvas(video, video.videoWidth, video.videoHeight));
          } catch (error) {
            finish(error);
          }
        }
        function metadata() {
          if (!video.videoWidth || !video.videoHeight)
            finish(
              new Error('此文件没有可解码的视频画面；纯音频和当前播放器不支持的编码不能作为视频素材。原设置未改变。')
            );
        }
        function failed() {
          finish(
            new Error(
              '此视频容器或编码无法由当前播放器解码。请使用 H.264 的 MP4 / M4V / MOV 或 VP8 / VP9 的 WebM；OGV / Ogg 的 Theora 编码在新版 Edge / Chromium 中不支持。原设置未改变。'
            )
          );
        }
        for (const event of ['loadeddata', 'canplay', 'seeked']) video.addEventListener(event, capture);
        video.addEventListener('loadedmetadata', metadata, { once: true });
        video.addEventListener('error', failed, { once: true });
        video.src = url;
        video.load();
      });
    }
    return { firstImageFrame, firstVideoFrame };
  }
  const api = { createDecoder };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else scope.FrameDecoder = api;
})(globalThis);
