import { createStartupGate } from './startup-gate.mjs';
import { createClosingGate } from './closing-gate.mjs';
import defaults from '../shared/defaults.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { installRenderer } from './renderer.mjs';
import { createLibraryStore } from './media-library.mjs';
import { selectionSettings } from './library-runtime.mjs';
import mediaPlayback from '../media-playback.js';
import sceneInput from './scene-input.js';
import sceneTiming from '../scene-timing.js';
import nativePlayback from '../native-scene-playback.js';
import { createSceneAssetLoader } from './scene-resource-bridge.mjs';
import { appProfile } from './app-profile.mjs';
import { brandMarkFromHtml } from './startup-curtain.mjs';
import { readPageScript } from './script-parts.mjs';

// 只对开场和轮廓脚本去掉整行注释，保留换行以便定位错误。
// 遇到跨行模板、续行符或块注释时原样发送，以免改写文本内容。
export function openingSource(source) {
  if (/\\[\r\n]|\/\*/.test(source)) return source;
  for (let start = source.indexOf('`'); start !== -1; ) {
    const end = source.indexOf('`', start + 1);
    if (end === -1 || /[\r\n]/.test(source.slice(start + 1, end))) return source;
    start = source.indexOf('`', end + 1);
  }
  return source.replace(/^[ \t]*\/\/[^\r\n]*/gm, '');
}

// 仅预读不依赖用户选择的静态文件。封面、媒体和播放参数始终来自当前选择。
export function readOpening(root) {
  const files = [
    'index.html',
    'style.css',
    'playback-settings.js',
    'contour-geometry.js',
    'animation.js',
    'animation-worker.js'
  ];
  return Promise.all(
    files.map(async name => {
      const text = await readPageScript(root, name);
      return name === 'animation.js' || name === 'contour-geometry.js' ? openingSource(text) : text;
    })
  );
}

export async function buildInjection(root, options = {}) {
  const shared =
    options.sharedSettings === undefined
      ? createLibraryStore(root)
          .prepareSelection({ consume: false, assetReferences: true })
          .then(selection => selectionSettings(root, selection))
      : Promise.resolve(options.sharedSettings);
  const [[html = '', css = '', settings, geometry = '', animation, worker = ''], skin, sharedSettings] =
    await Promise.all([
      options.applyOnly ? [] : (options.opening ?? readOpening(root)),
      readFile(join(root, 'extension/wallpaper.css'), 'utf8'),
      shared
    ]);
  if (!sharedSettings?.images?._libraryManaged)
    throw new Error('启动动画仅接受素材库配置。请通过“修改图片配置.bat”保存设置。');
  // Every scene is drawn by the original engine (the library hands over each selected scene
  // as wallpaper-engine-native-v1); anything else shows its poster.
  const native = sharedSettings.images.scene?.manifest.rendererProfile === defaults.nativeProfile;
  // Page-side code below is serialized with toString(); shared helpers travel as source.
  const timing = `(${sceneTiming.sceneTiming})()`;
  const payload = {
    html: html
      .toString()
      .replace(/<!doctype[^>]*>/gi, '')
      .replace(/<html[^>]*>|<\/html>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<link\b[^>]*>/gi, '')
      .replace(/<meta\b[^>]*http-equiv[^>]*>/gi, '')
      .replace(/src="assets\/[^"]*"/g, 'src=""'),
    css: css.toString(),
    skin: skin.toString(),
    // The line worker and the opening share their contour geometry (contour-geometry.js),
    // sent once in front of each. The directive keeps the whole worker in strict mode.
    workerSource: worker ? `'use strict';\n${geometry}\n${worker}` : '',
    sharedSettings,
    applyOnly: !!options.applyOnly,
    startupSignal: options.startupSignal === true,
    // The launcher's native cover shows the mark until the reveal (shorter beat after it).
    coverMark: options.startupSignal === true && options.coverMark === true,
    assets: {},
    // App-specific page facts the renderer needs (see app-profile.json).
    app: { shellReadySelector: appProfile.page.shellReadySelector, mediaUrlPrefix: appProfile.mediaUrlPrefix },
    // The opening's mark, shown on the startup cover so it never blinks before the intro.
    brandMark: brandMarkFromHtml(html.toString())
  };
  if (options.applyOnly) {
    const { contours, contourWeights, ...images } = sharedSettings.images;
    payload.sharedSettings = { ...sharedSettings, images };
  }
  // Bind animation globals to the temporary iframe so removing it stops its work.
  const mount = options.applyOnly
    ? 'null'
    : `function(window){const document=window.document,location=window.location,performance=window.performance,Image=window.Image,Path2D=window.Path2D,URL=window.URL,module=undefined;const requestAnimationFrame=window.requestAnimationFrame.bind(window),cancelAnimationFrame=window.cancelAnimationFrame.bind(window);\n${settings}\n${geometry}\n${animation}\n}`;
  const scene = native
    ? `{createNativePlayer:${nativePlayback.createNativeScenePlayer},createInput:${sceneInput.createSceneInput},createAssetLoader:${createSceneAssetLoader},timing:${timing}}`
    : '{}';
  // The payload (mostly contour coordinates) is sent as one JSON string: ChatGPT's page
  // parses JSON.parse input about twice as fast as an equivalent object literal.
  return `(${installRenderer.toString()})(JSON.parse(${JSON.stringify(JSON.stringify(payload))}),${mount},${mediaPlayback.createMediaHost.toString()},${scene},${options.applyOnly ? 'null' : createStartupGate.toString()},${options.applyOnly ? 'null' : createClosingGate.toString()})`;
}
