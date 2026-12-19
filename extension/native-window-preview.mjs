import { requireSceneAccess } from './update/guards.mjs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, open, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { locateWallpaperEngine } from './wallpaper-engine.mjs';
import { verifyPackage } from './native-package.mjs';

const PREVIEW_SIZE = ['-width', '960', '-height', '540'];
function previewError(message, code, status = 400) {
  return Object.assign(new Error(message), { expose: true, code, status });
}
const send = (exe, args) =>
  new Promise((resolve, reject) =>
    execFile(exe, args, { windowsHide: true, timeout: 8000 }, error => (error ? reject(error) : resolve()))
  );

// An independent, visible Wallpaper Engine window, not a capture source.
// All paths come from the already-scoped library, never from the request body.
export function createNativeWindowPreview({
  library,
  lookup = locateWallpaperEngine,
  run = send,
  platform = process.platform
}) {
  let active = null,
    tail = Promise.resolve(),
    disposed = false;
  function serial(fn) {
    const done = tail.then(fn);
    tail = done.catch(() => {});
    return done;
  }
  async function removeStage(stage) {
    // Only our two generated paths, never the library original or anything a
    // caller might have added. Quarantine on a transient Windows lock.
    try {
      await library.safe(stage);
      for (const name of ['project.json', 'scene.pkg']) {
        const path = join(stage, name);
        await library.safe(path);
        await unlink(path).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
      await rmdir(stage);
    } catch {
      await library.quarantine(stage, 'native-window-preview-cleanup').catch(() => {});
    }
  }
  async function retire() {
    if (!active) return;
    const { exe, title, stage } = active;
    // Scope the close command to the independent window. A failed close retains
    // its cache and identity for retry; don't delete bytes a window may still need.
    await run(exe, ['-control', 'closeWallpaper', '-location', title]).catch(() => {
      throw previewError(
        '未能关闭上一个原版预览，请先在 Wallpaper Engine 中关闭它，再试一次。',
        'NATIVE_WINDOW_CLOSE_FAILED',
        503
      );
    });
    active = null;
    if (stage) await removeStage(stage);
  }
  return {
    open(id, { allowBrowse = false } = {}) {
      return serial(async () => {
        if (disposed) throw previewError('设置窗口正在关闭。', 'NATIVE_WINDOW_CLOSED', 503);
        if (platform !== 'win32')
          throw previewError('原版窗口预览需要 Windows 上运行的 Wallpaper Engine。', 'NATIVE_WINDOW_PLATFORM', 503);
        const item = await library.nativeWindowItem(id, { allowBrowse });
        const engine = await lookup();
        const exe = engine?.root && join(engine.root, 'wallpaper64.exe');
        if (!exe || !(await stat(exe).catch(() => null))?.isFile())
          throw previewError(
            '请先在 Windows 上安装并打开 Wallpaper Engine，再试原版窗口预览。',
            'NATIVE_WINDOW_ENGINE_REQUIRED',
            503
          );
        await retire();
        let stage,
          file = item.path,
          launchAttempted = false;
        const title = 'ZL-Prelude-Windows-Preview-' + randomUUID().replaceAll('-', '');
        try {
          if (item.kind === 'scene') {
            requireSceneAccess(library.root);
            const base = join(library.directory, 'native-window-preview');
            await library.safe(base);
            await mkdir(base, { recursive: true });
            await library.safe(base);
            stage = await mkdtemp(join(base, 'view-'));
            await library.safe(stage);
            const copy = join(stage, 'scene.pkg');
            if (item.nativePkgSha256) {
              try {
                await library.safe(item.path);
                await copyFile(item.path, copy);
              } catch {
                throw previewError('无法复制便携场景的原包，请重新检查。', 'MEDIA_RECHECK_REQUIRED', 409);
              }
            } else {
              const handle = await open(item.path, 'r');
              try {
                const head = Buffer.alloc(12);
                if (
                  (await handle.read(head, 0, head.length, 0)).bytesRead !== 12 ||
                  head.readUInt32LE() !== 8 ||
                  !/^PKGV\d{4}$/.test(head.toString('ascii', 4))
                )
                  throw previewError('原版场景包无效，请重新导入原始 PKG。', 'NATIVE_WINDOW_PACKAGE');
              } finally {
                await handle.close();
              }
              await copyFile(item.path, copy);
            }
            file = join(stage, 'project.json');
            await writeFile(
              file,
              JSON.stringify({
                type: 'scene',
                file: 'scene.json',
                title: 'Wallpaper Engine Preview',
                general: { properties: item.properties || {} }
              }),
              { flag: 'wx' }
            );
            // 核对最终交给引擎的独立副本，不能只相信复制前的原件或副本长度。
            if (item.nativePkgSha256) {
              try {
                await library.safe(copy);
                await verifyPackage(copy, item.nativePkgSha256, item.nativePkgBytes);
              } catch {
                throw previewError('便携场景的内部 PKG 已变化，请重新检查。', 'MEDIA_RECHECK_REQUIRED', 409);
              }
            }
          }
          if (disposed) throw previewError('设置窗口正在关闭。', 'NATIVE_WINDOW_CLOSED', 503);
          // Even a timed-out CLI may have dispatched. Retain this title and staging
          // until it can be addressed by the matching close command.
          if (item.kind === 'scene') requireSceneAccess(library.root);
          launchAttempted = true;
          active = { title, exe, stage };
          await run(exe, [
            '-control',
            'openWallpaper',
            '-file',
            file,
            '-playInWindow',
            title,
            ...PREVIEW_SIZE,
            '-activate'
          ]).catch(() => {
            throw previewError(
              '无法确认原版窗口已打开。请确认 Wallpaper Engine 正在运行，再试一次。',
              'NATIVE_WINDOW_NOT_CONFIRMED',
              503
            );
          });
          return { requested: true };
        } finally {
          if (stage && !launchAttempted) await removeStage(stage);
        }
      });
    },
    close() {
      return serial(retire);
    },
    dispose() {
      disposed = true;
      return serial(retire);
    }
  };
}
