'use strict';
// Import the shared algorithm so worker and command-line tracing remain identical.
importScripts('import/path-filter.js', 'import/vectorize.js');
self.onmessage = event => {
  try {
    const { pixels, width, height } = event.data;
    const result = self.Vectorize.vectorize(new Uint8ClampedArray(pixels), width, height);
    self.postMessage({ result });
  } catch {
    self.postMessage({ error: '增强线稿生成失败，请重试或换一份素材。' });
  }
};
