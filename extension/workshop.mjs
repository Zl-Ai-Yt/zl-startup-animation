// The Wallpaper Engine workshop items that are on this computer (the folder Steam downloads
// subscriptions to): what each one is and where its files are. Read-only; nothing here is
// evaluated, and every path handed out stays inside the item's own folder.
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

const ID = /^\d{1,20}$/;
const VIDEO = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.ogg']);
const PREVIEW = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
};
const fileSize = async path => {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : -1;
  } catch {
    return -1;
  }
};
// A file name taken from project.json, reduced to a plain name inside the item folder.
const plain = value =>
  typeof value === 'string' && value && basename(value) === value.replace(/\\/g, '/').split('/').pop()
    ? basename(value)
    : null;
async function describe(folder, id) {
  const base = join(folder, id);
  let project;
  try {
    const bytes = await readFile(join(base, 'project.json'));
    if (bytes.length > 1024 * 1024) return null;
    project = JSON.parse(bytes.toString('utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
  if (!project || typeof project !== 'object' || Array.isArray(project)) return null;
  const type = String(project.type || '').toLowerCase(),
    title = String(project.title || id).slice(0, 240),
    previewName = plain(project.preview),
    preview =
      previewName && PREVIEW[extname(previewName).toLowerCase()] && (await fileSize(join(base, previewName))) > 0
        ? previewName
        : null;
  let file = null,
    bytes = -1,
    kind = 'unsupported',
    reason = '';
  if (type === 'scene') {
    // The editor packs a scene as scene.pkg (gifscene.pkg for an imported GIF).
    for (const name of ['scene.pkg', 'gifscene.pkg']) {
      bytes = await fileSize(join(base, name));
      if (bytes > 0) {
        file = name;
        break;
      }
    }
    if (file) kind = 'scene';
    else reason = '这个场景没有打包成 .pkg（未打包的工程文件夹），请在 Wallpaper Engine 编辑器里重新发布或导出。';
  } else if (type === 'video') {
    const name = plain(project.file);
    if (name && VIDEO.has(extname(name).toLowerCase())) {
      bytes = await fileSize(join(base, name));
      if (bytes > 0) {
        file = name;
        kind = 'video';
      }
    }
    if (!file) reason = '找不到这个视频壁纸的视频文件，或格式不在支持范围内。';
  } else if (type === 'web') reason = '网页壁纸不是场景包，暂不支持。';
  else if (type === 'application') reason = '程序壁纸无法在这里播放。';
  else if (project.preset && project.dependency) reason = '这是另一个壁纸的预设（只含选项），请导入它所依赖的原壁纸。';
  else reason = '未知的壁纸类型：' + (type || '未注明');
  return {
    id,
    title,
    type: type || 'unknown',
    kind,
    file,
    bytes: Math.max(0, bytes),
    preview,
    ...(reason ? { reason } : {})
  };
}
// Every item of the folder, newest download first.
export async function listWorkshop(folder) {
  let names;
  try {
    names = await readdir(folder);
  } catch {
    return [];
  }
  const items = [];
  for (const id of names.filter(name => ID.test(name)).slice(0, 5000)) {
    const item = await describe(folder, id);
    if (!item) continue;
    try {
      item.modified = Math.round((await stat(join(folder, id))).mtimeMs);
    } catch {
      item.modified = 0;
    }
    items.push(item);
  }
  return items.sort((a, b) => b.modified - a.modified);
}
// One file of an item: part is 'file' (the package or video), 'preview' or 'project'.
// Returns { path, size, mime, name } or null.
export async function workshopFile(folder, id, part) {
  if (!ID.test(String(id))) return null;
  const item = await describe(folder, id);
  if (!item) return null;
  const name =
    part === 'file' ? item.file : part === 'preview' ? item.preview : part === 'project' ? 'project.json' : null;
  if (!name) return null;
  const path = join(folder, id, name),
    size = await fileSize(path);
  if (size <= 0) return null;
  const extension = extname(name).toLowerCase();
  const mime =
    part === 'project'
      ? 'application/json'
      : part === 'preview'
        ? PREVIEW[extension]
        : item.kind === 'scene'
          ? 'application/x-wallpaper-engine-pkg'
          : {
              '.mp4': 'video/mp4',
              '.m4v': 'video/mp4',
              '.webm': 'video/webm',
              '.mov': 'video/quicktime',
              '.ogv': 'video/ogg',
              '.ogg': 'video/ogg'
            }[extension];
  return { path, size, mime, name };
}
