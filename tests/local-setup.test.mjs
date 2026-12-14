import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, writeFile, readFile, lstat } from 'node:fs/promises';
import { testOutput } from './test-output.mjs';
import { createLibraryStore } from '../extension/media-library.mjs';
import { encodePng } from '../extension/scene-assets.mjs';
import { describePrimary, singleDisplayFile, seedPrimary } from '../tools/setup-local.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
test('public source rules and release list exclude all local files', async () => {
  const ignore = await readFile(join(root, '.gitignore'), 'utf8');
  assert.ok(ignore.includes('/Windows/'));
  const attrs = await readFile(join(root, '.gitattributes'), 'utf8');
  assert.match(attrs, /\*\.exe binary/);
  const pack = await readFile(join(root, 'tools/pack.ps1'), 'utf8');
  const files = pack.split("@'")[1].split("'@")[0].trim().split(/\r?\n/);
  assert.ok(files.includes('安装.bat') && files.includes('tools/setup-local.mjs'));
  for (const file of ['index.template.html', 'tools/setup-brand.mjs']) {
    assert.ok(files.includes(file));
    assert.ok(ignore.includes('!/' + file));
  }
  assert.ok(!files.some(file => /^(?:index\.html$|assets\/)|\.ico$/i.test(file)));
  assert.ok(!/^!\/(?:index\.html|assets\/)/m.test(ignore));
  assert.ok(files.every(p => !/^(?:Windows|tests|待删除|备份|node_modules)\//i.test(p)));
  for (const file of files) assert.ok((await lstat(join(root, file))).isFile());
});

test('packaging scripts stay in the source tree and out of the user release', async () => {
  const text = name => readFile(join(root, name), 'utf8');
  const ignore = (await text('.gitignore')).split(/\r?\n/);
  const files = (await text('tools/pack.ps1')).split("@'")[1].split("'@")[0].trim().split(/\r?\n/);
  for (const file of ['打包新版.bat', 'tools/pack.ps1']) {
    assert.ok(ignore.includes('!/' + file));
    assert.ok((await lstat(join(root, file))).isFile());
    assert.ok(!files.includes(file));
  }
  assert.match(await text('打包新版.bat'), /tools[\\/]pack\.ps1/i);
  for (const doc of ['README.md', 'README.en.md', 'THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.en.md']) {
    assert.doesNotMatch(await text(doc), /打包新版\.bat|tools[\\/]pack\.ps1/i);
  }
});

test('project artwork stays separate from the installed app and generated launch assets', async () => {
  const text = name => readFile(join(root, name), 'utf8');
  const ignore = (await text('.gitignore')).split(/\r?\n/);
  const pack = await text('tools/pack.ps1');
  const list = pack.split("@'")[1].split("'@")[0].trim().split(/\r?\n/);
  const png = 'brand/zl-prelude.png';
  const vector = 'brand/zl-prelude.svg';
  const readme = await text('README.md');
  assert.ok(ignore.includes('!/brand/'));
  for (const name of [png, vector]) assert.ok(ignore.includes('!/' + name));
  assert.deepEqual(
    list.filter(path => path.startsWith('brand/')),
    [png]
  );
  assert.ok(readme.includes('src="' + png + '"'));
  assert.ok(readme.includes('ZL-Prelude-Windows.zip') && pack.includes("'ZL-Prelude-Windows.zip'"));
  assert.ok(readme.includes('Zl-Ai-Yt') && readme.includes('本机调试接口'));
  const image = await readFile(join(root, png));
  assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [512, 512]);
  assert.doesNotMatch(await text(vector), /<script\b|<image\b|href\s*=|data:/i);
  const template = await text('index.template.html');
  assert.doesNotMatch(template, /brand\/zl-prelude/);
  assert.equal(template.split('__LOCAL_STARTUP_MARK__').length, 2);
});

test('the source and release include the complete license texts and accompanying notices', async () => {
  const text = name => readFile(join(root, name), 'utf8');
  const files = (await text('tools/pack.ps1')).split("@'")[1].split("'@")[0].trim().split(/\r?\n/);
  const ignore = (await text('.gitignore')).split(/\r?\n/);
  const notices = await text('THIRD_PARTY_NOTICES.md');
  const readme = await text('README.md');
  const required = [
    'MinGW-w64-runtime.txt',
    'winpthreads.txt',
    'zlib.txt',
    'GCC-Runtime-Exception-3.1.txt',
    'GPL-3.0.txt',
    'LGPL-2.1.txt',
    'Feather.txt'
  ].map(name => 'licenses/' + name);
  assert.ok(ignore.includes('!/licenses/'));
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md', ...required]) {
    assert.equal(files.filter(file => file === name).length, 1, name);
    assert.ok(ignore.includes('!/' + name), name);
    assert.ok((await text(name)).trim(), name);
    const source = required.includes(name) ? notices : readme;
    assert.ok(source.includes('](' + name + ')'), name);
  }
});

test('both languages and the first release identity ship in the user ZIP', async () => {
  const text = name => readFile(join(root, name), 'utf8');
  const list = (await text('tools/pack.ps1')).split("@'")[1].split("'@")[0].trim().split(/\r?\n/);
  const ignore = (await text('.gitignore')).split(/\r?\n/);
  for (const [suffix, other] of [['', '.en'], ['.en', '']]) {
    const manual = 'README' + suffix + '.md';
    const notices = 'THIRD_PARTY_NOTICES' + suffix + '.md';
    for (const file of [manual, notices]) {
      assert.ok(list.includes(file) && ignore.includes('!/' + file), file);
      const doc = await text(file);
      for (const [, link] of doc.matchAll(/\]\(([^)#]+)\)/g)) {
        assert.ok(link.startsWith('https://') || list.includes(link), link);
      }
    }
    const doc = await text(manual);
    assert.ok(doc.includes('ZL-Prelude-Windows') && doc.includes('v1.0.0'));
    assert.ok(doc.includes('](README' + other + '.md)') && doc.includes('](' + notices + ')'));
    for (const file of list.filter(name => name.endsWith('.bat'))) assert.ok(doc.includes(file), file);
    const notice = await text(notices);
    for (const file of list.filter(name => name.startsWith('licenses/'))) assert.ok(notice.includes('](' + file + ')'));
  }
});

test('only a single, unambiguous Monitor0 selection for the current user can substitute for a missing reply', () => {
  const selections = { Monitor0: { file: 'primary.pkg' } };
  const config = { me: { general: { wallpaperconfig: { selectedwallpapers: selections } } } };
  assert.equal(singleDisplayFile(config, 'me', true), 'primary.pkg');
  assert.equal(singleDisplayFile(config, 'someone else', true), null);
  assert.equal(singleDisplayFile(config, 'me', false), null);
  selections.Monitor0.playlist = 'recent';
  assert.equal(singleDisplayFile(config, 'me', true), null);
  selections.Monitor1 = { file: 'second.pkg' };
  delete selections.Monitor0.playlist;
  assert.equal(singleDisplayFile(config, 'me', true), null);
  delete selections.Monitor0;
  assert.equal(singleDisplayFile(config, 'me', true), null);
});

test('web or application wallpaper, missing paths, directory traversal and ambiguous scenes leave selection empty', async () => {
  const dir = await mkdtemp(join(testOutput, 'current-'));
  assert.equal(await describePrimary(''), null);
  assert.equal(await describePrimary(join(dir, 'missing.pkg')), null);
  for (const type of ['web', 'application', 'video', 'scene']) {
    const folder = join(dir, type);
    await mkdir(folder);
    const file = join(folder, 'project.json');
    await writeFile(file, JSON.stringify({ type, file: '../outside.mp4' }), { flag: 'wx' });
    await writeFile(join(folder, 'scene.pkg'), 'A', { flag: 'wx' });
    await writeFile(join(folder, 'gifscene.pkg'), 'B', { flag: 'wx' });
    assert.equal(await describePrimary(file), null);
  }
  const workshop = join(dir, 'workshop', 'content', '431960', '12345');
  await mkdir(workshop, { recursive: true });
  const project = join(workshop, 'project.json');
  await writeFile(project, JSON.stringify({ type: 'scene', file: 'scene.json', title: 'Demo' }), { flag: 'wx' });
  await writeFile(join(workshop, 'scene.pkg'), 'A', { flag: 'wx' });
  const selected = await describePrimary(project);
  assert.equal(selected.project.workshopid, '12345');
  assert.equal(selected.path, join(workshop, 'scene.pkg'));
});

test('only a successfully prepared and verified selection is published, and reinstall preserves the existing choice', async () => {
  const dir = await mkdtemp(join(testOutput, 'seed-'));
  const root = join(dir, 'app');
  await mkdir(join(root, 'Windows'), { recursive: true });
  const scratch = async () => mkdtemp(join(dir, 'staging-'));
  const lib = createLibraryStore(root);
  const path = join(dir, 'sample.png');
  const png = await encodePng(32, 18, Buffer.alloc(32 * 18 * 4, 255));
  await writeFile(path, png, { flag: 'wx' });
  const image = await describePrimary(path);
  assert.equal(await seedPrimary(root, null, await scratch()), 'empty');
  await assert.rejects(
    seedPrimary(root, image, await scratch(), async () => {
      throw Error('bad frame');
    }),
    /bad frame/
  );
  assert.equal((await lib.getState()).itemCount, 0);
  const render = async () => ({
    artwork: 'data:image/png;base64,' + png.toString('base64'),
    contours: [
      [
        [0, 0],
        [1, 1]
      ]
    ]
  });
  assert.equal(await seedPrimary(root, image, await scratch(), render), 'imported');
  const state = await lib.getState();
  assert.equal(state.itemCount, 1);
  assert.equal(state.mode, 'fixed');
  assert.ok(state.fixedId);
  assert.equal((await lib.prepareSelection()).selectionId, state.fixedId);
  await lib.updateState({ fixedId: null, artworkSubtitle: 'stay' });
  const before = await readFile(join(lib.directory, 'library.json'));
  assert.equal(await seedPrimary(root, image, await scratch(), render), 'preserved');
  assert.deepEqual(await readFile(join(lib.directory, 'library.json')), before);
});
