import { spawn } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';

async function inspectPath(path, { directory = false, required = false } = {}) {
  const absolute = resolve(path);
  let cursor = absolute,
    first = true;
  while (true) {
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink() || (!info.isDirectory() && info.nlink !== 1))
        throw new Error(`设置窗口路径包含链接，已停止操作：${cursor}`);
      if (((first && directory) || !first) && !info.isDirectory()) throw new Error(`设置窗口目录被文件占用：${cursor}`);
      if (first && !directory && !info.isFile()) throw new Error(`浏览器路径不是可执行文件：${cursor}`);
    } catch (error) {
      if (error.code !== 'ENOENT' || (required && first)) throw error;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
    first = false;
  }
  return absolute;
}

function editorUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('设置窗口地址无效，请重新运行“修改图片配置.bat”。');
  }
  const port = Number(url.port);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    url.username ||
    url.password ||
    url.hash ||
    !['/library', '/index.html'].includes(url.pathname)
  )
    throw new Error('设置窗口只能打开本机动画配置服务。');
  return url.href;
}

function defaultCandidates(env) {
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  return [
    join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe')
  ];
}

// The editor is an explicitly requested interactive window. Its browser data
// stays in this package, without a second PowerShell process or the user's profile.
export async function openSettingsBrowser({
  root,
  url,
  env = process.env,
  spawnProcess = spawn,
  browserCandidates
} = {}) {
  if (typeof root !== 'string' || !root.trim()) throw new Error('缺少动画文件夹路径。');
  const target = editorUrl(url),
    project = await inspectPath(root, { directory: true, required: true });
  let executable;
  for (const candidate of browserCandidates || defaultCandidates(env)) {
    try {
      executable = await inspectPath(candidate, { required: true });
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (!executable) throw new Error('未找到 Microsoft Edge 或 Google Chrome，请安装其中一个浏览器后重试。');
  const profile = join(project, 'Windows', 'settings-browser-profile');
  const directories = [
    profile,
    join(profile, 'local-appdata'),
    join(profile, 'roaming-appdata'),
    join(profile, 'temp'),
    join(profile, 'crashes')
  ];
  // Inspect every destination before any creation; an unsafe existing child
  // must not cause partial preparation in the other profile directories.
  for (const directory of directories) {
    const fromRoot = relative(project, directory);
    if (
      !fromRoot ||
      fromRoot === '..' ||
      fromRoot.startsWith('..\\') ||
      fromRoot.startsWith('../') ||
      isAbsolute(fromRoot)
    )
      throw new Error('设置窗口目录超出动画文件夹。');
    await inspectPath(directory, { directory: true });
  }
  for (const directory of directories) {
    await mkdir(directory, { recursive: true });
    await inspectPath(directory, { directory: true, required: true });
  }
  const childEnv = {
    ...env,
    LOCALAPPDATA: directories[1],
    APPDATA: directories[2],
    TEMP: directories[3],
    TMP: directories[3]
  };
  // The settings window is a local tool page: no sign-in, sync or extensions. Without
  // these, Edge signs this private profile into the Windows account and syncs the
  // user's extensions into it (the profile grew to about 590 MB).
  const args = [
    `--app=${target}`,
    `--user-data-dir=${profile}`,
    `--crash-dumps-dir=${directories[4]}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-component-extensions-with-background-pages',
    '--disable-background-networking',
    '--disable-features=msImplicitSignin'
  ];
  let child;
  try {
    child = spawnProcess(executable, args, { env: childEnv, stdio: 'ignore', detached: true, windowsHide: false });
    await new Promise((resolveSpawn, reject) => {
      const failed = error => {
        child.removeListener('spawn', started);
        reject(error);
      };
      const started = () => {
        child.removeListener('error', failed);
        resolveSpawn();
      };
      child.once('error', failed);
      child.once('spawn', started);
    });
    child.unref();
    return child;
  } catch (error) {
    throw new Error(`无法打开设置窗口：${error.message}`, { cause: error });
  }
}
