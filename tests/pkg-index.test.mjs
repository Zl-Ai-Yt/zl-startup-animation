// Read individual PKG entries and verify that the capture pipe only returns engine frames.
import { test } from 'node:test';
import { testOutput } from './test-output.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pkgFiles } from '../extension/pkg-index.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

// A PKG file: length-prefixed version, entry count, (name, offset, size) entries, data.
function pkg(files, version = 'PKGV0001') {
  const string = s => {
    const b = Buffer.from(s, 'utf8'),
      n = Buffer.alloc(4);
    n.writeUInt32LE(b.length);
    return Buffer.concat([n, b]);
  };
  const parts = [string(version)],
    count = Buffer.alloc(4),
    data = [];
  count.writeUInt32LE(Object.keys(files).length);
  parts.push(count);
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content),
      entry = Buffer.alloc(8);
    entry.writeUInt32LE(offset, 0);
    entry.writeUInt32LE(body.length, 4);
    parts.push(string(name), entry);
    data.push(body);
    offset += body.length;
  }
  const output = testOutput;
  mkdirSync(output, { recursive: true });
  const path = join(mkdtempSync(join(output, 'pkg-index-')), 'scene.pkg');
  writeFileSync(path, Buffer.concat([...parts, ...data]));
  return path;
}

test('single files are read from the package index, names compared without case or slash style', async () => {
  const files = await pkgFiles(
    pkg({ 'scene.json': '{"objects":[]}', 'Scripts\\Main.js': 'export function update(){}' })
  );
  try {
    assert.equal((await files.read('scene.json')).toString(), '{"objects":[]}');
    assert.equal((await files.read('scripts/main.js')).toString(), 'export function update(){}');
    assert.equal(await files.read('missing.json'), null);
    assert.equal(await files.read('scene.json', 4), null, 'an entry over the limit is not read');
  } finally {
    await files.close();
  }
});

test('an index that does not fit the first read is read further; other files are refused', async () => {
  const many = Object.fromEntries(
    Array.from({ length: 30000 }, (_, i) => [`materials/${'x'.repeat(30)}${i}.json`, '1'])
  );
  const files = await pkgFiles(pkg({ ...many, 'scene.json': 'last' }));
  try {
    assert.equal((await files.read('scene.json')).toString(), 'last');
  } finally {
    await files.close();
  }
  await assert.rejects(pkgFiles(pkg({ 'a.json': '{}' }, 'ZIPV0001')), /不是 Wallpaper Engine 的 PKG/);
});

test('capture pipe only reads engine pixels; it rejects unsupported ripple and pointer commands', () => {
  const page = readFileSync(join(root, 'native-scene-playback.js'), 'utf8');
  const session = readFileSync(join(root, 'extension', 'native-wallpaper.mjs'), 'utf8');
  const capture = ['capture.cpp', 'png.h', 'bitmap.h', 'gpu-scale.h', 'frame-signal.h', 'scene-window.h']
    .map(n => readFileSync(join(root, 'extension', 'native-wallpaper', n), 'utf8'))
    .join('\n');
  assert.doesNotMatch(page, /rippleOnly/);
  assert.doesNotMatch(session, /rippleOnly|ripplePacket|cursorRipples|cursor-ripple\.json/);
  assert.match(session, /proc\.stdin\.write\(readCommand\)/);
  assert.match(session, /pointerBridge\.update\(point\)/);
  // capture.exe takes S (output size), F and L (frames) on its pipe; the pointer goes to the
  // engine through `capture.exe --control` instead.
  assert.doesNotMatch(capture, /ripple|command\s*==\s*'[RP]'/);
});

import { inspectNativeFile, inspectNativePackage } from '../extension/native-package.mjs';
import { detectStoredInteractions, detectInteractions } from '../extension/scene-interactions.mjs';
test('导入、内存读取和互动复检对场景入口大小写作相同处理', async () => {
  const scene = JSON.stringify({
    general: {},
    objects: [
      {
        name: 'probe',
        image: 'models/item.json',
        origin: '0 0 0',
        alpha: { value: 1, script: 'export function update(){return input.cursorWorldPosition.x;}' }
      }
    ]
  });
  for (const name of ['scene.json', 'Scene.json', './SCENE.JSON']) {
    const path = pkg({ [name]: scene, 'materials/KeepCase.json': '{}' });
    const info = await inspectNativeFile(path);
    assert.ok(info.files.has('materials/KeepCase.json'));
    const fresh = detectInteractions(info);
    assert.deepEqual(
      fresh.map(x => x.id),
      ['position:0']
    );
    assert.deepEqual(await detectStoredInteractions(path), fresh);
    assert.deepEqual(detectInteractions(inspectNativePackage(readFileSync(path))), fresh);
  }
});

test('索引内命中的清单与跨越首块的资源内容均完整', async () => {
  const bytes = Buffer.alloc(96000, 41);
  const file = await pkgFiles(pkg({ 'scene.json': '{}', 'sample.bin': bytes, tail: 'done' }));
  try {
    assert.equal((await file.read('scene.json')).toString(), '{}');
    assert.deepEqual(await file.read('sample.bin'), bytes);
    assert.equal((await file.read('tail')).toString(), 'done');
  } finally {
    await file.close();
  }
});
