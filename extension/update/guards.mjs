// The service verifies the signed emergency slot locally; a network failure,
// a cached Boolean or a mere release notice cannot pause an operation.
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { readGate } from './service.mjs';

export function sceneRestricted(root) {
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
// scope or decision comes from the command line. Both production switches
// remain off until native Windows launch and recovery have passed testing.
const entry = fileURLToPath(import.meta.url);
if (process.argv.length === 3 && process.argv[2] === '--startup-gate' && resolve(process.argv[1]) === entry) {
  const gate = readGate(resolve(dirname(entry), '..', '..'));
  process.stdout.write(gate.blocked === true && gate.scope === 'enhancement' ? 'ZL3:plain' : 'ZL3:normal');
}

// The signed, offline gate is authoritative; no URL, user input or cached
// Boolean crosses this private pipe. Keep the v3 preflight above for old hosts.
if (process.argv.length === 3 && process.argv[2] === '--startup-offer' && resolve(process.argv[1]) === entry) {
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
  if (gate) process.stdout.write(reply);
}
