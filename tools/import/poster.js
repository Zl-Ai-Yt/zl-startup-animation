// 保留原图并生成临时预览图。
(function (scope) {
  'use strict';
  function createPoster({ aborted, checkAbort, withTimeout, progress, yieldTask, DATA_LIMIT }) {
    function readBlob(blob, format, options, phase, label) {
      checkAbort(options.signal);
      return new Promise((resolve, reject) => {
        const reader = new scope.FileReader();
        let settled = false;
        const timer = setTimeout(() => finish(new Error('素材读取超时，请确认文件可访问后重试。')), 60000);
        const cancel = () => finish(aborted());
        options.signal?.addEventListener('abort', cancel, { once: true });
        function finish(error, value) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', cancel);
          reader.onload = reader.onerror = reader.onabort = reader.onprogress = null;
          if (error && reader.readyState === 1) reader.abort();
          error ? reject(error) : resolve(value);
        }
        reader.onload = () => {
          try {
            progress(options, phase, label, blob.size, blob.size);
            finish(null, reader.result);
          } catch (error) {
            finish(error);
          }
        };
        reader.onprogress = event => {
          try {
            progress(options, phase, label, event.loaded, event.lengthComputable ? event.total : blob.size);
          } catch (error) {
            finish(error);
          }
        };
        reader.onerror = () => finish(reader.error || new Error('原素材无法读取。'));
        reader.onabort = () => finish(aborted());
        try {
          progress(options, phase, label, 0, blob.size);
          format === 'bytes' ? reader.readAsArrayBuffer(blob) : reader.readAsDataURL(blob);
        } catch (error) {
          finish(error);
        }
      });
    }
    async function posterData(frame, options) {
      progress(options, 'poster', '正在生成全分辨率首帧…');
      await yieldTask(options.signal);
      const blob = await withTimeout(
        new Promise((resolve, reject) =>
          frame.toBlob(value => (value ? resolve(value) : reject(new Error('首帧画面无法保存。'))), 'image/png')
        ),
        '生成首帧超时，请换一份素材。',
        { signal: options.signal, timeout: 30000 }
      );
      if (blob.size > (DATA_LIMIT * 3) / 4) throw new Error('首帧图片过大，无法保存；请换一份素材。');
      return readBlob(blob, 'data', options, 'poster', '正在保存全分辨率首帧…');
    }
    async function thumbnailData(frame, width, height, options) {
      const canvas = document.createElement('canvas'),
        scale = Math.min(1, 320 / width, 320 / height);
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      try {
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
        const blob = await withTimeout(
          new Promise((resolve, reject) =>
            canvas.toBlob(value => (value ? resolve(value) : reject(new Error('缩略图生成失败。'))), 'image/jpeg', 0.82)
          ),
          '缩略图生成超时。',
          { signal: options.signal, timeout: 15000 }
        );
        return await readBlob(blob, 'data', options, 'thumbnail', '正在准备列表缩略图…');
      } finally {
        canvas.width = canvas.height = 0;
      }
    }
    return { readBlob, posterData, thumbnailData };
  }
  const api = { createPoster };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else scope.Poster = api;
})(globalThis);
