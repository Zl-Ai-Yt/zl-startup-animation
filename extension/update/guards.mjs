// The service verifies the signed emergency slot locally; a network failure,
// a cached Boolean or a mere release notice cannot pause an operation.
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { createUpdateService, readGate } from './service.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';

// Bound only by the verified installed-session owner. The initial selection
// and that exact stream's open/reopen calls are one admitted operation.
// No flag is accepted from the page, a URL, the saved library or the CLI.
const opening = new AsyncLocalStorage();
export function withOpeningScene(root, mode, work) {
  if (mode !== 'admitted' && mode !== 'paused') return work();
  return opening.run({ root: resolve(root), paused: mode === 'paused' }, work);
}

export function sceneRestricted(root) {
  const current = opening.getStore();
  if (current && current.root === resolve(root)) return current.paused;
  const gate = readGate(root);
  return gate.blocked === true && (gate.scope === 'scene' || gate.scope === 'enhancement');
}

export function requireSceneAccess(root) {
  if (!sceneRestricted(root)) return;
  throw Object.assign(new Error('互动场景已暂停，请在更新中心查看修复版本。图片和视频仍可选择。'), {
    code: 'UPDATE_REQUIRED', status: 409, expose: true
  });
}

// A private, offline preflight for the *rebuilt* host only. No path, URL,
// scope or decision comes from the command line.
const entry = fileURLToPath(import.meta.url);
// A separate one-shot process. No endpoint, key, path or policy can be
// supplied by its caller. Exiting is a wakeup, never authority to block.
if (process.argv.length === 3 && process.argv[2] === '--startup-refresh' && resolve(process.argv[1]) === entry) {
  const service = createUpdateService(resolve(dirname(entry), '..', '..'));
  try {
    const view = await service.check();
    if (['busy', 'storage', 'unavailable'].includes(view.error)) process.exitCode = 1;
  } finally { service.close(); }
}

if (process.argv.length === 3 && process.argv[2] === '--startup-gate' && resolve(process.argv[1]) === entry) {
  const gate = readGate(resolve(dirname(entry), '..', '..'));
  process.stdout.write(gate.blocked === true && gate.scope === 'enhancement' ? 'ZL3:plain' : 'ZL3:normal');
}

// The signed, offline gate is authoritative; no URL, user input or cached
// Boolean crosses this private pipe. Keep the v3 preflight above for old hosts.
if (process.argv.length === 3 && ['--startup-offer', '--startup-decision'].includes(process.argv[2]) && resolve(process.argv[1]) === entry) {
  const root = resolve(dirname(entry), '..', '..');
  let gate;
  try { gate = readGate(root, { strictStorage: true }); }
  catch { process.exitCode = 1; }
  let reply = 'ZL4:normal';
  if (gate?.blocked === true && (gate.scope === 'enhancement' || gate.scope === 'scene')) {
    reply = 'ZL4:' + gate.scope;
    try {
      const { getDownloadOffer } = await import('./download.mjs');
      const offer = getDownloadOffer(root);
      if (offer?.kind === 'mandatory' && offer.scope === gate.scope &&
          typeof offer.id === 'string' && /^[0-9a-f]{64}$/.test(offer.id) &&
          typeof offer.version === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(offer.version))
      {
        const { checkUpdateLocation } = await import('./transaction.mjs');
        checkUpdateLocation(root);
        reply += ':' + offer.version + ':' + offer.id;
      }
    } catch { /* Keep the signed pause; offer only the fixed manual download page. */ }
  }
  if (gate?.blocked && process.argv[2] === '--startup-decision')
    reply += '|' + gate.identity + '|' + gate.until;
  if (gate) process.stdout.write(reply);
}
