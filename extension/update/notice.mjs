// A short-lived, optional notification for existing launchers. This code is
// invoked only after the owner session has completed its opening. Settings
// always remains the source of truth (even when Windows silences the balloon).
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isVersion } from './policy.mjs';

const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
function regular(path) {
  const s = lstatSync(path);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) return false;
  for (let dir = dirname(path);; dir = dirname(dir)) {
    const d = lstatSync(dir);
    if (!d.isDirectory() || d.isSymbolicLink()) return false;
    if (dirname(dir) === dir) return true;
  }
}

function paths(root) {
  if (process.platform !== 'win32' || typeof root !== 'string' ||
      resolve(root).toLowerCase() !== moduleRoot.toLowerCase() ||
      !/^[a-z]:\\/i.test(moduleRoot)) return null;
  const system = process.env.SystemRoot;
  if (!system || !/^[a-z]:\\[^:"<>|?*\r\n]+$/i.test(system) || resolve(system) !== system) return null;
  const dir = join(system, 'System32', 'WindowsPowerShell', 'v1.0');
  const exe = join(dir, 'powershell.exe');
  // Windows can hard-link OS files to its component store. Allow that for
  // the system executable only; never follow junctions or linked scripts.
  let cursor = exe;
  while (true) {
    const info = lstatSync(cursor);
    if (info.isSymbolicLink() || !(cursor === exe ? info.isFile() : info.isDirectory())) return null;
    if (cursor === dirname(cursor)) break;
    cursor = dirname(cursor);
  }
  const file = join(moduleRoot, 'extension', 'update', 'notice.ps1');
  if (!regular(file) || !regular(join(moduleRoot, 'extension', 'startup-host.exe'))) return null;
  return { dir, exe, file };
}

export function supportsLocalNotice(root) {
  try { return !!paths(root); } catch { return false; }
}

export async function showLocalNotice(root, notice, signal) {
  try {
    if (signal?.aborted || !isVersion(notice?.version) ||
        !['normal', 'important', 'mandatory'].includes(notice.level)) return false;
    const local = paths(root);
    if (!local) return false;
    const { dir, exe, file } = local;
    // Only the fixed script, numeric version and a local enum are arguments.
    // Never run a shell command, change execution policy or pass release text.
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-File',
      file, '-ReleaseVersion', notice.version, '-Level', notice.level];
    const env = { ...process.env, PSModulePath: join(dir, 'Modules') };
    const child = spawn(exe, args, {
      cwd: dir, shell: false, windowsHide: true, stdio: 'ignore', env, signal, timeout: 18000
    });
    return await new Promise(resolveResult => {
      child.once('error', () => resolveResult(false));
      child.once('close', code => resolveResult(code === 0));
    });
  } catch {
    // Disabled scripts, session close or a failed balloon never block startup.
    return false;
  }
}
