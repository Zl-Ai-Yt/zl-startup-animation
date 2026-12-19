// Only the installer reads desktop resources. Keep the native and web launch paths identical.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { appProfile } from '../extension/app-profile.mjs';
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

const untrusted = '无法确认本机 ChatGPT 图标来源，请重新运行安装.bat。';

// Only the installed app verified by startup-host --check-only may supply a shared icon.
function verifiedIconTarget(root, source, report) {
  const target = report?.target;
  const pkg = appProfile.package;
  if (
    process.platform !== 'win32' || report?.schema !== 1 || report.launcher !== 'native' ||
    report.product !== 'ZL-Prelude-Windows' || report.exitCode !== 0 || report.packageRoot !== resolve(root) ||
    !Number.isFinite(report.targetVerifiedMs) ||
    !(Number.isFinite(report.signatureVerifiedMs) || Number.isFinite(report.signatureCachedMs)) ||
    target?.mode !== 'installed' || typeof target.package !== 'string' || !target.package ||
    typeof target.appId !== 'string' || !target.appId.startsWith(pkg.family + '!') ||
    typeof target.executable !== 'string'
  ) throw Error(untrusted);
  const app = dirname(target.executable);
  if (
    target.executable !== join(app, pkg.executable) || target.nodePath !== join(app, pkg.node) ||
    process.execPath !== target.nodePath || source !== join(app, 'resources', 'icon-chatgpt.ico')
  ) throw Error(untrusted);
  return target;
}

// Node's lstat does not expose every Windows reparse tag. Check each component.
// Match shared sources against the live Store registration as well as the report.
async function checkWindowsIcon(source, target) {
  const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `
$ErrorActionPreference = 'Stop'
for ($path = $env:ZL_ICON_SOURCE; $path; $path = [IO.Path]::GetDirectoryName($path)) {
  if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
}
if (!$env:ZL_ICON_PACKAGE) { 'single'; exit 0 }
$packages = @(Get-AppxPackage -Name OpenAI.Codex | Where-Object {
  $_.PackageFamilyName -ceq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.PackageFullName -ceq $env:ZL_ICON_PACKAGE -and
  $_.SignatureKind -eq 'Store' -and !$_.IsDevelopmentMode -and $_.Status -eq 'Ok'
})
if ($packages.Count -ne 1) { exit 1 }
$pkg = $packages[0]
$apps = @((Get-AppxPackageManifest -Package $pkg).Package.Applications.Application | Where-Object {
  ($pkg.PackageFamilyName + '!' + $_.Id) -ceq $env:ZL_ICON_APPID
})
if ($apps.Count -ne 1) { exit 1 }
$exe = [IO.Path]::GetFullPath([IO.Path]::Combine($pkg.InstallLocation, $apps[0].Executable))
if ($exe -cne $env:ZL_ICON_EXE) { exit 1 }
'registered'
`;
  const { stdout } = await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 30000,
    env: {
      ...process.env,
      PSModulePath: join(dirname(ps), 'Modules'),
      ZL_ICON_SOURCE: source,
      ZL_ICON_PACKAGE: target?.package ?? '',
      ZL_ICON_APPID: target?.appId ?? '',
      ZL_ICON_EXE: target?.executable ?? ''
    }
  }).catch(() => { throw Error(untrusted); });
  if (stdout.trim() !== (target ? 'registered' : 'single')) throw Error(untrusted);
}

async function readSourceIcon(root, resources, report) {
  const source = resolve(resources, 'icon-chatgpt.ico');
  const invalid = '本机 ChatGPT 图标不匹配，请检查桌面版安装或更新动画包。';
  const before = await lstat(source, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') throw Error(invalid);
    throw error;
  });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink < 1n || (await realpath(source)) !== source)
    throw Error(untrusted);
  if (before.size !== BigInt(icon.size)) throw Error(invalid);

  const target = before.nlink > 1n ? verifiedIconTarget(root, source, report) : null;
  if (process.platform === 'win32') await checkWindowsIcon(source, target);

  const sameFile = s => s.isFile() && s.dev === before.dev && s.ino === before.ino &&
    s.nlink === before.nlink && s.size === before.size && s.ctimeNs === before.ctimeNs;
  const file = await open(source, 'r');
  try {
    if (!sameFile(await file.stat({ bigint: true }))) throw Error(untrusted);
    const bytes = await file.readFile();
    if (!matches(bytes, icon)) throw Error(invalid);
    if (!sameFile(await lstat(source, { bigint: true })) || (await realpath(source)) !== source)
      throw Error(untrusted);
    return bytes;
  } finally {
    await file.close();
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

export async function prepareBrand(root, resources, session, report) {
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
    const bytes = await readSourceIcon(root, resources, report);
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
