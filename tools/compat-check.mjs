// ChatGPT compatibility self-check. Run it after a ChatGPT update to see whether the
// animation's assumptions about the app (extension/app-profile.json) still hold:
// package and signature, main page address, the page swap, the shell selector, the
// elements the skin styles and the local media protocol. It starts the installed app
// on a private loopback debugging port WITHOUT the animation (the native launcher does
// that and verifies the port), and this script reads the page. The one exception is the
// skin check (tools/skin-coverage.mjs): it puts the skin on and takes it off again within
// one page task, so the page never shows it. It refuses to run while the app is open, so
// the instance closed at the end is always its own.
// The report goes to Windows/compat-report.json.
import { request as httpRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { appProfile } from '../extension/app-profile.mjs';
import { connect, localSocket, pageTarget } from '../extension/cdp.mjs';
import { nativeMediaURL } from '../extension/library-runtime.mjs';
import { skinCoverage } from './skin-coverage.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const name = appProfile.displayName;
const checks = [];
function record(id, ok, detail, { required = true } = {}) {
  checks.push({ id, ok, required, detail });
  console.log(`${ok ? '✔' : required ? '✖' : '!'} ${detail}`);
  return ok;
}

async function until(deadlineMs, probe, interval = 150) {
  const deadline = Date.now() + deadlineMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(interval);
  }
  if (last) throw last;
  return null;
}

// Raw HTTP request to the debugging server with chosen headers. Resolves with the status
// code, 101 for an accepted WebSocket upgrade, or null when the server did not answer.
function probeDebugServer(port, path, headers) {
  return new Promise(resolve => {
    // A fresh connection per probe: a refused upgrade must not leave a pooled socket behind.
    const request = httpRequest({ host: '127.0.0.1', port, path, headers, timeout: 3000, agent: false });
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(101);
    });
    request.on('response', response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('timeout', () => {
      request.destroy();
      resolve(null);
    });
    request.on('error', () => resolve(null));
    request.end();
  });
}

// The debugging port has no authentication. Chromium refuses DevTools WebSockets from web
// pages (unless started with --remote-allow-origins) and HTTP requests whose Host is a
// domain name (DNS rebinding). Both must hold, or a web page could drive ChatGPT.
async function checkDebugExposure(port, socketUrl) {
  const path = new URL(socketUrl).pathname;
  const upgrade = await probeDebugServer(port, path, {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
    Origin: 'https://example.com'
  });
  record(
    'web-origin',
    upgrade !== null && upgrade !== 101,
    upgrade === 101
      ? '网页可以连接调试端口（应用允许外部来源），网页有可能操作 ChatGPT'
      : upgrade === null
        ? '无法确认调试端口是否拒绝网页来源'
        : '调试端口拒绝来自网页的连接'
  );
  const rebinding = await probeDebugServer(port, '/json/version', { Host: 'attacker.example' });
  record(
    'host-header',
    rebinding !== null && rebinding >= 400,
    rebinding !== null && rebinding >= 400
      ? `调试端口拒绝伪造的主机名（防 DNS 重绑定，HTTP ${rebinding}）`
      : rebinding === null
        ? '无法确认调试端口是否拒绝伪造的主机名'
        : `调试端口接受了伪造的主机名（HTTP ${rebinding}），网页有可能通过 DNS 重绑定读取它`
  );
}

async function targets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
  return response.ok ? response.json() : [];
}

async function evaluate(client, expression, timeout = 5000) {
  const reply = await client.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeout);
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || 'page script failed');
  return reply.result?.value;
}

async function closeApp(port) {
  try {
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const url = new URL(version.webSocketDebuggerUrl);
    if (url.hostname !== '127.0.0.1' || Number(url.port) !== port || !url.pathname.startsWith('/devtools/browser/'))
      throw new Error('unexpected browser socket');
    const browser = await connect(url.href);
    await browser.call('Browser.close', {}, 3000).catch(() => {});
    browser.close();
    record('closed', true, `已关闭自检启动的 ${name} 窗口（托盘进程会在关闭此窗口后由启动器结束）`, {
      required: false
    });
  } catch {
    record('closed', false, `没能关闭自检启动的 ${name} 窗口；关闭此窗口后启动器会结束它`, { required: false });
  }
}

// Facts the native launcher verified before starting this check (see RunCompatCheck in
// extension/host/HostContext.Launch.cs). This script only reads the page.
function launcherFacts(args = process.argv.slice(2)) {
  const facts = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--running') facts.running = true;
    else if (
      ['--version', '--package', '--executable', '--port', '--launch-error'].includes(key) &&
      i + 1 < args.length
    )
      facts[key.slice(2)] = args[++i];
    else throw new Error(`未知参数：${key}`);
  }
  if (facts.port !== undefined) {
    facts.port = Number(facts.port);
    if (!Number.isInteger(facts.port) || facts.port < 1024 || facts.port > 65535) throw new Error('调试端口参数无效。');
  }
  return facts;
}

// Whether the wallpaper still shows through once the skin is on (see tools/skin-coverage.mjs).
async function checkSkinCoverage(client) {
  // The main panel fills in after the shell marker; give it a moment.
  await until(10000, () => evaluate(client, `!!document.querySelector('[data-app-shell-main-surface]')`), 250).catch(
    () => false
  );
  const css = await readFile(join(root, 'extension', 'wallpaper.css'), 'utf8');
  const result = await evaluate(client, `(${skinCoverage})(${JSON.stringify(css)})`);
  const where = result.regions.join('和') || '（没有找到主区域和侧栏）';
  const shown = result.blockers
    .slice(0, 3)
    .map(item => `${item.region} ${item.element}（${item.color}，盖住 ${item.cover}%）`)
    .join('；');
  record(
    'skin-coverage',
    result.regions.length > 0 && result.blockers.length === 0,
    result.regions.length === 0
      ? '找不到主区域和侧栏，无法检查背景能否透出'
      : result.blockers.length === 0
        ? `套上皮肤后，${where}没有不透明的大块背景（壁纸能透出来）`
        : `套上皮肤后仍有不透明背景挡住壁纸：${shown}${result.blockers.length > 3 ? ` 等 ${result.blockers.length} 处` : ''}（需要更新 extension/wallpaper.css）`
  );
  if (result.unusedTokens.length)
    record(
      'skin-tokens',
      false,
      `皮肤覆盖的 ${result.tokens} 个颜色变量里，有 ${result.unusedTokens.length} 个 ${name} 已不再使用：${result.unusedTokens.join('、')}（这些覆盖已不起作用；如果背景透出正常，可以不管）`,
      { required: false }
    );
}

async function inspect(port) {
  const first = await until(30000, async () => (await targets(port)).find(pageTarget));
  if (!record('page', !!first, first ? `找到主窗口页面 ${first.url}` : '30 秒内没有出现主窗口页面')) {
    const pages = (await targets(port).catch(() => [])).filter(t => t.type === 'page').map(t => t.url);
    record('page-list', false, `现有页面：${pages.join('，') || '无'}（如地址变了，请更新 app-profile.json 的 page）`, {
      required: false
    });
    return;
  }
  // Newer builds replace the provisional first page about two seconds after launch.
  const swapped = await until(8000, async () => {
    const main = (await targets(port)).find(pageTarget);
    return main && main.id !== first.id ? main : null;
  }).catch(() => null);
  record('swap', true, swapped ? '启动后主页面会被替换一次（启动器会隐藏这次替换）' : '启动后主页面没有被替换', {
    required: false
  });
  const main = swapped || first;
  await checkDebugExposure(port, localSocket(main.webSocketDebuggerUrl, port));
  const client = await connect(localSocket(main.webSocketDebuggerUrl, port));
  try {
    await client.call('Runtime.enable').catch(() => {});
    const selector = JSON.stringify(appProfile.page.shellReadySelector);
    const shell = await until(20000, () => evaluate(client, `!!document.querySelector(${selector})`), 250).catch(
      () => false
    );
    record(
      'shell',
      shell,
      shell
        ? `界面就绪标记 ${appProfile.page.shellReadySelector} 存在`
        : `20 秒内没有找到界面就绪标记 ${appProfile.page.shellReadySelector}（动画会等到超时才开始）`
    );
    const hooks = await evaluate(
      client,
      `(${JSON.stringify(appProfile.page.skinHooks)}).map(s => [s, document.querySelectorAll(s).length])`
    );
    for (const [hook, count] of hooks)
      record(
        `hook:${hook}`,
        count > 0,
        count > 0 ? `皮肤挂钩 ${hook} 命中 ${count} 个元素` : `皮肤挂钩 ${hook} 没有命中（背景透出和侧栏样式会失效）`
      );
    await checkSkinCoverage(client);
    const media = nativeMediaURL(join(root, 'assets', 'chatgpt.ico'));
    const loaded = await evaluate(
      client,
      `new Promise(done => { const image = new Image(); image.onload = () => done(image.naturalWidth > 0); image.onerror = () => done(false); image.src = ${JSON.stringify(media)}; setTimeout(() => done(false), 5000); })`,
      8000
    );
    record(
      'media',
      loaded,
      loaded
        ? `本地媒体协议 ${appProfile.mediaUrlPrefix} 可用`
        : `本地媒体协议 ${appProfile.mediaUrlPrefix} 无法读取本机文件（背景图片和视频会无法显示）`
    );
  } finally {
    client.close();
  }
}

async function main() {
  console.log(`ZL-Prelude-Windows v1.0.0 · ${name} 兼容性自检\n`);
  const started = Date.now();
  let info = null,
    port = 0;
  try {
    const facts = launcherFacts();
    if (!facts.executable) {
      record('app', false, '请双击“兼容性自检.bat”运行自检（由启动器验证并启动应用）。');
      return;
    }
    info = facts;
    record('app', true, `找到 ${name} ${info.version}（签名已验证）`);
    if (facts.running) {
      record('idle', false, `${name} 正在运行。请先完全退出（包括托盘图标），再运行自检。`);
      return;
    }
    if (
      !record(
        'listener',
        !!facts.port,
        facts.port ? '调试端口只属于这次启动的应用' : `调试端口检查失败：${facts['launch-error'] || '启动失败'}`
      )
    )
      return;
    port = facts.port;
    await inspect(port);
  } catch (error) {
    record('error', false, `自检中断：${error.message}`);
  } finally {
    if (port) await closeApp(port);
    const failed = checks.filter(check => check.required && !check.ok);
    const report = {
      schema: 1,
      product: 'ZL-Prelude-Windows',
      productVersion: '1.0.0',
      app: info && { version: info.version, executable: info.executable, package: info.package },
      profile: { page: appProfile.page, mediaUrlPrefix: appProfile.mediaUrlPrefix },
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      ok: failed.length === 0,
      checks
    };
    const path = join(root, 'Windows', 'compat-report.json');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(report, null, 2));
    console.log(
      `\n${failed.length ? `有 ${failed.length} 项不兼容` : '全部兼容'}，报告：${path}` +
        (failed.length ? '\n不兼容的项通常需要更新 extension/app-profile.json 或 extension/wallpaper.css。' : '')
    );
    process.exitCode = failed.length ? 1 : 0;
  }
}

await main();
// Started from 兼容性自检.bat the check has its own console window: keep it open.
if (process.env.ANIMATION_PAUSE_AT_EXIT === '1' && process.stdin.isTTY) {
  console.log('\n按回车键关闭此窗口。');
  await new Promise(resolve => process.stdin.once('data', resolve));
  process.stdin.destroy();
}
