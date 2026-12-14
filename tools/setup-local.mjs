// Assemble a private runtime from this computer only. Never fetch or publish these files.
import { execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { locateWallpaperEngine } from '../extension/wallpaper-engine.mjs';
import { createLibraryStore } from '../extension/media-library.mjs';
import { MIME } from '../extension/media-library/common.mjs';
import { prepareArtwork } from './setup-artwork.mjs';
import { prepareBrand } from './setup-brand.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const win = join(root, 'Windows');
const runtime = join(win, 'wallpaper-engine');
const marker = join(win, 'first-wallpaper.json');
const run = promisify(execFile);
const binaries = [
  'assimp-vc143-mt64.dll',
  'd3dcompiler_47.dll',
  'dxcompiler.dll',
  'dxil.dll',
  'FreeImage64.dll',
  'mediaextensions64.dll',
  'resourcecompiler64.exe',
  'resourceutil64.dll',
  'scenescript64.dll',
  'steam_api64.dll'
];
const allowedAssets = new Set([
  'effects',
  'fonts',
  'materials',
  'models',
  'particles',
  'presets',
  'scenes',
  'scripts',
  'shaders',
  'zcompat'
]);
const allowedExtensions = new Set([
  '.json',
  '.tex',
  '.tex-json',
  '.frag',
  '.vert',
  '.gif',
  '.tga',
  '.png',
  '.h',
  '.ttf',
  '.txt',
  '.otf',
  '.js',
  '.geom',
  '.mdl',
  '.jpg',
  '.jpeg',
  '.webp',
  '.dds',
  '.woff',
  '.woff2'
]);

async function info(path) {
  try {
    const s = await lstat(path);
    if (s.isSymbolicLink() || (!s.isDirectory() && (!s.isFile() || s.nlink !== 1)))
      throw Error('请移除链接或选择原始本地文件夹。');
    return s;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
async function checkPath(path) {
  const target = resolve(path);
  if (!/^[a-z]:\\/i.test(target) || target.slice(2).includes(':')) throw Error('请选择本地磁盘上的目录。');
  for (let part = target; ; part = dirname(part)) {
    await info(part);
    if (part === dirname(part)) break;
  }
}
async function json(path, max = 1024 * 1024) {
  await checkPath(path);
  const s = await info(path);
  if (!s?.isFile() || s.size > max) throw Error('配置缺失或过大。');
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}
async function hash(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}
function sameLocation(a, b) {
  return resolve(a).toLowerCase() === resolve(b).toLowerCase();
}
function inside(dir, path) {
  const rel = relative(dir, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}
async function verifyEngine(source) {
  await checkPath(source);
  await checkPath(join(source, 'bin'));
  for (const file of ['wallpaper64.exe', ...binaries.map(b => 'bin/' + b)]) {
    if (!(await info(join(source, file)))?.size) throw Error('缺少文件 ' + file + '，请在 Steam 中验证文件。');
  }
  await checkPath(join(source, 'bin', 'steam_appid.txt'));
  if ((await readFile(join(source, 'bin', 'steam_appid.txt'), 'utf8')).trim() !== '431960')
    throw Error('所选目录不是 Wallpaper Engine。');
  const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(
    ps,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'tools', 'setup-verify.ps1')],
    {
      env: { ...process.env, ZL_PRELUDE_WINDOWS_SOURCE_DIR: source, ZL_PRELUDE_WINDOWS_CHECK_BIN: binaries.join(';') },
      windowsHide: true,
      timeout: 90000
    }
  );
  return JSON.parse(stdout.replace(/^\uFEFF/, ''));
}

async function engineList(source) {
  const files = [
    'wallpaper64.exe',
    'version.json',
    ...binaries.map(name => 'bin/' + name),
    'bin/steam_appid.txt',
    'bin/freeimage-license.txt',
    'bin/licenses/licenses_main.html',
    'bin/licenses/licenses_editor_extensions.html'
  ];
  async function walk(folder) {
    const base = join(source, folder);
    if (!(await info(base))?.isDirectory()) throw Error('缺少引擎资源目录 ' + folder);
    for (const entry of await readdir(base, { withFileTypes: true })) {
      const name = folder + '/' + entry.name;
      if (folder === 'assets' && !allowedAssets.has(entry.name)) continue;
      if (
        /^assets\/(?:effects\/[^/]+\/preview|scenes\/particleelementpreviews|presets\/[^/]+\/preview[^/]*)$/i.test(name)
      )
        continue;
      if (entry.isSymbolicLink()) throw Error('引擎资源中存在链接，已停止复制。');
      if (entry.isDirectory()) {
        if (folder !== 'locale') await walk(name);
      } else if (
        entry.isFile() &&
        (folder === 'locale'
          ? /^(?:core|ui|var)_[\w-]+\.json$/i.test(entry.name)
          : allowedExtensions.has(extname(entry.name).toLowerCase()))
      )
        files.push(name);
    }
  }
  await checkPath(join(source, 'bin', 'licenses'));
  await walk('assets');
  await walk('locale');
  for (const dir of ['locale/', 'assets/shaders/', 'assets/materials/', 'assets/effects/'])
    if (!files.some(x => x.startsWith(dir))) throw Error('缺少必要的引擎资源 ' + dir);
  return files.sort();
}
async function batch(items, fn) {
  let index = 0;
  const jobs = Array.from({ length: 6 }, async () => {
    while (index < items.length) await fn(items[index++]);
  });
  const result = await Promise.allSettled(jobs);
  const failure = result.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
}

export async function installEngine(source, destination, temp) {
  if (inside(source, destination) || inside(destination, source)) throw Error('请选择独立的 Steam 引擎目录。');
  await checkPath(destination);
  const files = await engineList(source);
  const existing = await info(destination);
  const tempName = () => join(temp, 'we-' + randomUUID().slice(0, 8));
  const stage = tempName();
  if (existing && !existing.isDirectory()) throw Error('目标路径已被文件占用。');
  if (existing) {
    let identical = true;
    await batch(files, async name => {
      const src = join(source, name),
        dst = join(destination, name);
      if (!identical) return;
      await checkPath(dst);
      const s = await info(src),
        t = await info(dst);
      if (!t?.isFile() || !s?.isFile() || s.size !== t.size || (await hash(src)) !== (await hash(dst)))
        identical = false;
    });
    if (identical) return { files: files.length, reused: true };
    if ((await readdir(destination)).length && !(await info(join(destination, 'wallpaper64.exe')))?.isFile())
      throw Error('目标目录包含未知文件。请使用新的空目录解压。');
  }
  await mkdir(stage);
  await batch(files, async name => {
    const src = join(source, name),
      dst = join(stage, name);
    const before = await info(src);
    if (!before?.isFile()) throw Error('原版引擎文件不完整 ' + name);
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(src, dst, constants.COPYFILE_EXCL);
    if ((await hash(src)) !== (await hash(dst))) throw Error('复制校验失败 ' + name);
    const after = await info(src);
    if (!after || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs)
      throw Error('Steam 正在更新，请稍后重试。');
  });
  // No merge into a live installation. Keep the previous local runtime to recover on failure.
  const retired = tempName();
  if (existing) await rename(destination, retired);
  try {
    await rename(stage, destination);
  } catch (e) {
    if (existing && !(await info(destination))) await rename(retired, destination);
    throw e;
  }
  return { files: files.length, reused: false };
}

const mime = new Map([
  ['.pkg', 'application/x-wallpaper-engine-pkg'],
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
  ['.ogv', 'video/ogg'],
  ['.ogg', 'video/ogg'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif']
]);

// getWallpaper without -monitor asks for the primary display. Never guess a monitor
// from an array index on multi-monitor systems or consult another Windows account.
export function singleDisplayFile(config, user, single) {
  if (!single || !user || !Object.hasOwn(config, user)) return null;
  const selection = config[user]?.general?.wallpaperconfig?.selectedwallpapers;
  if (!selection || Object.keys(selection).length !== 1) return null;
  const current = selection.Monitor0;
  if (!current || current.playlist || typeof current.file !== 'string') return null;
  return current.file;
}
async function primaryPath(source, status) {
  if (!status.running) return null;
  let value;
  try {
    const result = await run(join(source, 'wallpaper64.exe'), ['-control', 'getWallpaper'], {
      cwd: source,
      windowsHide: true,
      timeout: 7000,
      encoding: 'buffer',
      maxBuffer: 64 * 1024
    });
    const raw = result.stdout;
    value = raw
      .toString(raw[1] === 0 || raw[0] === 255 ? 'utf16le' : 'utf8')
      .replace(/^\uFEFF/, '')
      .replace(/\0+$/, '')
      .trim()
      .replace(/^"(.*)"$/, '$1');
    if (value) return value;
  } catch {
    return null;
  }
  if (!status.single) return null;
  const config = await json(join(source, 'config.json'), 16 * 1024 * 1024);
  return singleDisplayFile(config, process.env.USERNAME, status.single);
}
export async function describePrimary(file) {
  if (typeof file !== 'string' || !isAbsolute(file) || /[\u0000-\u001f]/.test(file)) return null;
  let path = resolve(file);
  await checkPath(path);
  const folder = dirname(path);
  const meta = join(folder, 'project.json');
  const fromProject = sameLocation(path, meta);
  let project;
  if (fromProject || extname(path).toLowerCase() === '.pkg') {
    if ((await info(meta))?.isFile()) project = await json(meta);
    const type = String(project?.type || '').toLowerCase();
    if (type && !['scene', 'video', 'image'].includes(type)) return null;
    if (fromProject) {
      if (type === 'scene') {
        const candidates = ['scene.pkg', 'gifscene.pkg'];
        const found = [];
        for (const name of candidates) if ((await info(join(folder, name)))?.isFile()) found.push(name);
        if (found.length !== 1) return null;
        path = join(folder, found[0]);
      } else if (type === 'video' || type === 'image') {
        const name = project.file;
        if (typeof name !== 'string' || name !== basename(name) || name.includes(':')) return null;
        path = join(folder, name);
      } else return null;
    }
    if (project && /[\\/]workshop[\\/]content[\\/]431960[\\/]\d{1,20}$/i.test(folder))
      project = { ...project, workshopid: basename(folder) };
  }
  await checkPath(path);
  const ext = extname(path).toLowerCase(),
    type = mime.get(ext);
  if (!type || !(await info(path))?.isFile()) return null;
  const bytes = (await info(path)).size;
  if (!bytes || bytes > (ext === '.pkg' ? 1024 : 256) * 1024 * 1024) return null;
  const name =
    String(project?.title || basename(path, extname(path)))
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .trim()
      .slice(0, 120) + ext;
  return { path, mime: type, bytes, name, project };
}

export async function seedPrimary(rootDir, item, session, render = prepareArtwork) {
  // Build entirely off to the side. Only publish a library with a verified fixed selection.
  const live = join(rootDir, 'Windows', 'media-library');
  await checkPath(live);
  if (await info(live)) return 'preserved';
  if (!item) return 'empty';
  const scratch = join(session, 's');
  await mkdir(scratch);
  const db = createLibraryStore(scratch);
  const { id, kind } = await db.upload(createReadStream(item.path), {
    name: item.name,
    mime: item.mime,
    length: item.bytes
  });
  let path = join(db.directory, 'pending', id, 'original' + MIME.get(item.mime));
  let type = item.mime;
  if (kind === 'scene') {
    console.log('正在用原引擎绘制封面并检查互动效果…');
    await db.prepareScene(id, { project: item.project, signal: AbortSignal.timeout(180000) });
    const poster = await db.getPendingSceneAsset(id, 'poster');
    path = poster.path;
    type = poster.mime;
  }
  console.log('正在生成首帧、缩略图和线稿…');
  const prepared = await render(path, type, session);
  await db.finishImport(id, prepared);
  const state = await db.getState();
  await db.updateState({ mode: 'fixed', fixedId: id, revision: state.revision });
  const pick = await db.prepareSelection();
  if (pick.blank || pick.unavailable || pick.selectionId !== id) throw Error('首张壁纸校验失败。');
  if (await info(live)) return 'preserved';
  await rename(db.directory, live);
  return 'imported';
}

async function main() {
  const session = resolve(process.argv[2] || '');
  if (!sameLocation(dirname(session), join(win, 'runtime-temp')) || !/^i-[a-f0-9]{10}$/.test(basename(session)))
    throw Error('请从安装.bat 启动。');
  await checkPath(session);
  const { target } = await json(join(session, 'check.json'));
  if (!target?.executable || !isAbsolute(target.executable) || !sameLocation(process.execPath, target.nodePath))
    throw Error('未能确认本机 ChatGPT 安装位置。请重新运行安装.bat。');
  const resources = join(dirname(target.executable), 'resources');
  await checkPath(resources);
  await checkPath(join(root, 'assets'));
  await checkPath(join(root, 'index.template.html'));
  const created = await prepareBrand(root, resources, session);
  console.log(created ? '已从本机 ChatGPT 准备并校验图标与启动标志。' : '已校验并复用本机图标与启动标志。');
  const manual = process.env.WALLPAPER_ENGINE_DIR;
  const source = manual ? resolve(manual) : (await locateWallpaperEngine({ refresh: true }))?.root;
  if (!source || !(await info(join(source, 'wallpaper64.exe')))?.isFile()) {
    console.log('没有找到本机 Wallpaper Engine。请先通过 Steam 安装。');
    process.exitCode = 12;
    return;
  }
  console.log('正在核验原引擎程序和组件签名…');
  const status = await verifyEngine(source);
  console.log('正在核对播放资源，首次安装需要复制文件…');
  const result = await installEngine(source, runtime, session);
  console.log(result.reused ? '已复用校验一致的本机引擎。' : '引擎已就绪，已校验 ' + result.files + ' 个文件。');
  if ((await info(marker)) || (await info(join(win, 'media-library')))) {
    console.log('已完成首次设置或已存在素材库，保留你的设置。');
    return;
  }
  let outcome = 'empty';
  try {
    const path = await primaryPath(source, status);
    const selected = await describePrimary(path);
    if (selected) {
      console.log('已识别主屏壁纸，正在导入。');
      outcome = await seedPrimary(root, selected, session);
    }
  } catch (e) {
    console.warn('未导入主屏壁纸。' + e.message);
  }
  await writeFile(marker, JSON.stringify({ version: 1, result: outcome }), { flag: 'wx' });
  if (outcome === 'imported') console.log('已将当前主屏壁纸保存为「固定单个素材」。');
  else if (outcome === 'preserved') console.log('检测到素材库变化，保留你的选择。');
  else console.log('未能确认或导入当前主屏壁纸，固定素材留空。请运行「修改图片配置.bat」自行设置。');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => {
    console.error('安装未完成。' + (error.stderr?.trim() || error.message));
    process.exitCode = 1;
  });
