// 页面只传送一次脚本。每个功能模块有自己的作用域和显式接口，
// 延迟回调通过同一页面的实例查找服务，窗口销毁后各实例一起释放。
import defaults from '../shared/defaults.js';
import { promisify } from 'node:util';
import { readFile as read, readFileSync } from 'node:fs';
import { join } from 'node:path';

const readFile = promisify(read);
export const scriptParts = Object.freeze({
  'animation.js': Object.freeze(
    [
      '01-setup.js',
      '02-motion.js',
      '03-layout.js',
      '04-contours.js',
      '05-closing.js',
      '06-hud.js',
      '07-render.js',
      '08-transport.js',
      '09-startup.js'
    ].map(name => 'animation/' + name)
  ),
  'tools/library-settings.js': Object.freeze(
    [
      '01-state.js',
      '02-library-view.js',
      '03-import.js',
      '04-controls.js',
      '05-workshop.js',
      '06-sync.js',
      '07-scene-options.js',
      '08-interactions.js',
      '09-options-window.js',
      '10-page.js',
      '11-updates.js'
    ].map(name => 'tools/library-settings/' + name)
  )
});

const opening = ['setup', 'motion', 'layout', 'contours', 'closing', 'hud', 'drawing', 'transport', 'startup'];

const settings = [
  'model',
  'library',
  'imports',
  'controls',
  'workshop',
  'sync',
  'properties',
  'effects',
  'dialog',
  'page',
  'updates'
];

const services = Object.freeze({ 'animation.js': opening, 'tools/library-settings.js': settings });

// 单次注入，实例按页面隔离。计划只负责装配，不拼接函数体。
export function joinScript(texts, name) {
  const plan = services[name];
  if (!plan || texts.length !== plan.length) throw Error('页面模块不完整。');
  const config = name === 'tools/library-settings.js' ? JSON.stringify(defaults) : 'null';
  const calls = plan.map(key => 'modules.' + key + ' = create' + key[0].toUpperCase() + key.slice(1) + '(modules);');
  return [
    '(() => {',
    "'use strict';",
    ...texts,
    'const modules={defaults:' + config + '};',
    ...calls,
    '})();',
    ''
  ].join('\n');
}

export async function readPageScript(root, name) {
  const parts = scriptParts[name];
  if (!parts) return readFile(join(root, name), 'utf8');
  return joinScript(await Promise.all(parts.map(part => readFile(join(root, part), 'utf8'))), name);
}
export function readPageScriptSync(root, name) {
  const parts = scriptParts[name];
  if (!parts) return readFileSync(join(root, name), 'utf8');
  return joinScript(
    parts.map(part => readFileSync(join(root, part), 'utf8')),
    name
  );
}
