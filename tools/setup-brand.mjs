// Only the installer reads desktop resources. Keep the native and web launch paths identical.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { brandMarkFromHtml } from '../extension/startup-curtain.mjs';

const mark = { size: 3912, hash: '4dbdbf606b4dfa8ef73a721a5f1f2d4df28750a9ff8274acf35b36cab974c1bb' };
const icon = { size: 107770, hash: '56b60f54c33d204eb6c0bfea1283fc3e82c0d3966d428fe98176a2335d2fe57c' };
const placeholder = '__LOCAL_STARTUP_MARK__';
const matches = (data, expected) =>
  data?.length === expected.size && createHash('sha256').update(data).digest('hex') === expected.hash;

// Only accept the exact SVG path, never scripts or arbitrary markup. The archive may
// change layout across app updates. Retain one candidate's overlap at chunk boundaries.
export async function findPath(chunks, expected = mark) {
  const prefix = Buffer.from('d="M');
  const span = prefix.length - 1 + expected.size + 1;
  let tail = Buffer.alloc(0);
  for await (const chunk of chunks) {
    const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    let start = 0;
    while ((start = data.indexOf(prefix, start)) !== -1 && start + span <= data.length) {
      const end = start + span - 1;
      if (data[end] === 34) {
        const path = data.subarray(end - expected.size, end);
        if (matches(path, expected)) return path.toString('ascii');
      }
      start += prefix.length;
    }
    tail = Buffer.from(data.subarray(1 - span));
  }
  return null;
}

async function fileSize(file) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('请使用独立的本地文件。');
    return stat.size;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readMark(resources) {
  for (const name of ['app.asar', 'webview.asar']) {
    const file = join(resources, name);
    if (!(await fileSize(file))) continue;
    const value = await findPath(createReadStream(file, { highWaterMark: 1024 * 1024 }));
    if (value) return value;
  }
  throw Error('本机 ChatGPT 缺少匹配的启动标志，请检查桌面版安装或更新动画包。');
}

export function renderOpening(template, path) {
  const parts = template.replaceAll('\r\n', '\n').split(placeholder);
  if (parts.length !== 2 || brandMarkFromHtml(template) !== placeholder)
    throw Error('启动页面模板异常，请重新解压完整发布包。');
  return Buffer.from(parts.join(path));
}

export async function prepareBrand(root, resources, session) {
  const assets = join(root, 'assets');
  const ico = join(assets, 'chatgpt.ico');
  const page = join(root, 'index.html');
  const template = await readFile(join(root, 'index.template.html'), 'utf8');
  const pageSize = await fileSize(page);
  const iconSize = await fileSize(ico);
  const conflict = '已有启动文件与发布版不符。请先移走 index.html 和 assets/chatgpt.ico，再重新运行安装.bat。';
  if (pageSize !== null) {
    if (pageSize > Buffer.byteLength(template) + mark.size) throw Error(conflict);
    const data = await readFile(page);
    const path = brandMarkFromHtml(data.toString('utf8'));
    if (!matches(Buffer.from(path), mark) || !data.equals(renderOpening(template, path))) throw Error(conflict);
  }
  if (iconSize !== null && (iconSize !== icon.size || !matches(await readFile(ico), icon))) throw Error(conflict);
  if (pageSize !== null && iconSize !== null) return false;

  const pending = [];
  if (iconSize === null) {
    const source = join(resources, 'icon-chatgpt.ico');
    const bytes = (await fileSize(source)) === icon.size && (await readFile(source));
    if (!matches(bytes, icon)) throw Error('本机 ChatGPT 图标不匹配，请检查桌面版安装或更新动画包。');
    pending.push([join(session, 'brand.ico'), ico, bytes]);
  }
  if (pageSize === null) {
    const html = renderOpening(template, await readMark(resources));
    pending.push([join(session, 'opening.html'), page, html]);
  }

  // Finish both validations before touching either destination. Never overwrite a user's file.
  await mkdir(assets, { recursive: true });
  const installed = [];
  try {
    for (const [temp, dest, bytes] of pending) {
      const file = await open(dest, 'wx');
      installed.push([temp, dest]);
      try {
        await file.writeFile(bytes);
      } finally {
        await file.close();
      }
      if (!(await readFile(dest)).equals(bytes)) throw Error('本机启动文件校验失败。');
    }
  } catch (error) {
    for (const [temp, dest] of installed.reverse()) await rename(dest, temp + '.incomplete');
    throw error;
  }
  return true;
}
