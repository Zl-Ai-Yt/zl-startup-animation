// Use the same browser decoder, cover generator and contour worker as the settings page.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const scripts = [
  '/shared/defaults.js',
  '/tools/import/frame-decoder.js',
  '/tools/import/poster.js',
  '/image-settings.js'
];
const assets = new Set([
  ...scripts,
  '/tools/contour-worker.js',
  '/tools/import/path-filter.js',
  '/tools/import/vectorize.js'
]);
const { ProgramFiles: program, 'ProgramFiles(x86)': x86 } = process.env;
const browserCode = String.raw`
(async () => {
  const endpoint = location.pathname;
  let result;
  try {
    const response = await fetch(endpoint + '/frame');
    if (!response.ok) throw Error('首帧不可用。');
    const blob = await response.blob();
    const file = new File([blob], 'primary', {type:blob.type});
    result = {prepared: await imageSettings.importImage(file, 'artwork', {includeOriginal:false})};
  } catch (error) { result = {error:error.message}; }
  await fetch(endpoint + '/result', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(result)
  });
})();`;

async function browserPath() {
  for (const [base, app] of [
    [x86, 'Microsoft/Edge/Application/msedge.exe'],
    [program, 'Microsoft/Edge/Application/msedge.exe'],
    [program, 'Google/Chrome/Application/chrome.exe'],
    [x86, 'Google/Chrome/Application/chrome.exe']
  ]) {
    if (!base) continue;
    const path = join(base, app);
    if ((await lstat(path).catch(() => null))?.isFile()) return path;
  }
  throw Error('找不到 Edge 或 Chrome。');
}

export async function prepareArtwork(file, type, session) {
  const browser = await browserPath();
  const profile = join(session, 'edge');
  await mkdir(profile);
  const token = '/' + randomBytes(24).toString('hex');
  let host, child, timer;
  const task = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const send = (code, data = '', mime = 'text/plain') => {
      res.writeHead(code, {
        'Content-Type': mime,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'self'; media-src 'self' blob:; img-src 'self' blob: data:; frame-ancestors 'none'"
      });
      res.end(data);
    };
    try {
      if (!host || req.headers.host !== host) return send(403);
      if (req.method === 'GET') {
        if (req.url === token)
          return send(
            200,
            '<!doctype html><meta charset="utf-8">' +
              [...scripts, token + '/start.js'].map(x => '<script src="' + x + '"></script>').join(''),
            'text/html; charset=utf-8'
          );
        if (req.url === token + '/start.js') return send(200, browserCode, 'text/javascript; charset=utf-8');
        if (assets.has(req.url))
          return send(200, await readFile(join(root, req.url.slice(1))), 'text/javascript; charset=utf-8');
        if (req.url === token + '/frame') {
          const stream = createReadStream(file);
          stream.on('error', error => {
            task.reject(error);
            res.destroy();
          });
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
          stream.pipe(res);
          return;
        }
      }
      if (req.url !== token + '/result' || req.method !== 'POST' || req.headers.origin !== 'http://' + host)
        return send(404);
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 45 * 1024 * 1024) throw Error('封面数据过大。');
        chunks.push(chunk);
      }
      const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      send(200, 'ok');
      if (result.error) task.reject(Error(result.error));
      else task.resolve(result.prepared);
    } catch (error) {
      send(500);
      task.reject(error);
    }
  });
  try {
    await new Promise((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', ok);
    });
    host = '127.0.0.1:' + server.address().port;
    child = spawn(
      browser,
      [
        '--headless=new',
        '--remote-debugging-pipe',
        '--no-first-run',
        '--disable-sync',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-breakpad',
        '--disable-crash-reporter',
        '--user-data-dir=' + profile,
        '--disk-cache-dir=' + join(profile, 'cache'),
        '--crash-dumps-dir=' + join(profile, 'crashes'),
        'http://' + host + token
      ],
      {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          LOCALAPPDATA: session,
          APPDATA: session,
          HOME: session,
          USERPROFILE: session,
          CHROME_LOG_FILE: join(session, 'browser.log')
        }
      }
    );
    child.stdio[3].on('error', () => {});
    child.stdio[4].resume();
    child.once('error', task.reject);
    child.once('exit', () => task.reject(Error('首帧处理程序已退出。')));
    timer = setTimeout(() => task.reject(Error('生成线稿超时。')), 180000);
    return await task.promise;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    if (child?.pid && child.exitCode === null) {
      // Shut down only this temporary headless profile over its private pipe.
      child.stdio[3].end('{"id":1,"method":"Browser.close"}\0');
      const fallback = setTimeout(() => {
        if (child.exitCode === null) child.kill();
      }, 4000);
      fallback.unref();
    }
  }
}
