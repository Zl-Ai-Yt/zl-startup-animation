// Isolated from settings and the media-library lock. A named pipe is a mutex
// only: it accepts no commands, carries no data and disappears on process exit.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, openSync, readSync, closeSync, fstatSync, fsyncSync, realpathSync } from 'node:fs';
import { open, mkdir, rename, unlink, lstat, rmdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseStrictJson, isVersion, reconcilePolicy, emergencyObservation, cachedDocumentUsable } from './policy.mjs';
import { repository, validETag } from './github.mjs';

export const errorCodes = ['network', 'rate', 'invalid', 'storage', 'unavailable', 'busy', 'clock', 'policy'];
const maxState = 192 * 1024;

const maxReceipt = 32768;
const RATE_MAX = 24 * 60 * 60 * 1000;
const CLOCK_SKEW = 300000;
const readers = new AsyncLocalStorage();
const memorySpent = new Map();

function requireSafe(test) {
  if (!test) throw new Error('Invalid update storage.');
}
function storageError(code) {
  return Object.assign(new Error('Invalid update storage.'), { code });
}

function pathCheck(path, file = true) {
  const parent = dirname(path);
  if (path !== parent) pathCheck(parent, false);
  const st = lstatSync(path, { bigint: true });
  requireSafe(!st.isSymbolicLink() && (file ? st.isFile() && st.nlink === 1n : st.isDirectory()));
  const resolved = realpathSync.native(path);
  requireSafe(process.platform === 'win32' ? path.toLowerCase() === resolved.toLowerCase() : path === resolved);
  return st;
}

function identity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

function rawRead(path, size) {
  const expected = pathCheck(path);
  if (expected.size > BigInt(size)) throw storageError('OVERSIZE_UPDATE_DATA');
  const fd = openSync(path, 'r');
  try {
    const info = fstatSync(fd, { bigint: true });
    requireSafe(info.isFile() && info.nlink === 1n && identity(info, expected));
    const buf = Buffer.alloc(Number(info.size));
    let n = 0;
    while (n < buf.length) {
      const count = readSync(fd, buf, n, buf.length - n, n);
      requireSafe(count > 0);
      n += count;
    }
    requireSafe(identity(info, fstatSync(fd, { bigint: true })) && identity(info, pathCheck(path)));
    return { buf, info };
  } finally {
    closeSync(fd);
  }
}

function document(path, size, validate, recovery) {
  let file;
  try { file = rawRead(path, size); }
  catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing' };
    throw error;
  }
  let strict;
  try {
    strict = parseStrictJson(file.buf, size);
    const data = strict;
    if (data?.schema !== undefined && data.schema !== 1) throw storageError('UNSUPPORTED_UPDATE_DATA');
    return { status: 'valid', ...file, data: validate(data) };
  } catch (error) {
    if (error.code === 'UNSUPPORTED_UPDATE_DATA' || !recovery) throw error;
    // Never replace a file that identifies itself as a different schema,
    // even if it is torn after a recognisable schema field.
    const text = file.buf.toString('utf8');
    let loose;
    try { loose = JSON.parse(text); } catch {}
    if ((loose?.schema != null && loose.schema !== 1) ||
        [...text.matchAll(/"schema"\s*:\s*([^,}\s]+)/g)].some(m => m[1] !== '1'))
      throw storageError('UNSUPPORTED_UPDATE_DATA');
    return { status: 'corrupt', ...file, salvage: strict?.schema === 1 ? strict : null };
  }
}

export function readProduct(root) {
  const v = parseStrictJson(rawRead(join(resolve(root), 'product-version.json'), 16384).buf, 16384);
  requireSafe(v?.product === 'ZL-Prelude-Windows' && v.repository === repository &&
    v.channel === 'stable' && isVersion(v.version) && typeof v.build === 'string' &&
    /^(release|Dev\d{1,9})$/.test(v.build) && v.trust &&
    [v.trust.release, v.trust.emergency].every(key => key === null ||
      (typeof key === 'string' && key.length > 0 && key.length <= 4096)));
  return v;
}

const cachePath = root => join(resolve(root), 'Windows', 'updates', 'status.json');
const historyPath = root => join(dirname(cachePath(root)), 'safety.json');
const roles = ['release', 'emergency'];
function timestamp(v) { return Number.isSafeInteger(v) && v >= 0 && v < 8640000000000000; }
function bool(v) { return v === undefined || typeof v === 'boolean'; }

function validate(s) {
  requireSafe(s?.schema === 1 && typeof s.automatic === 'boolean');
  for (const key of ['checkedAt', 'attemptedAt', 'retryAt', 'snoozeUntil', 'notifiedAt']) {
    requireSafe(s[key] === undefined || timestamp(s[key]));
  }
  requireSafe(s.error == null || errorCodes.includes(s.error));
  requireSafe([s.latest, s.skip].every(v => v == null || isVersion(v)));
  requireSafe([s.releaseETag, s.policyETag].every(v => v == null || validETag(v)));
  requireSafe(s.document == null || (typeof s.document === 'string' && s.document.length <= 21848));
  requireSafe(s.policy == null || (s.policy.schema === 1 && !Array.isArray(s.policy)));
  requireSafe(bool(s.recoveryRequired) && bool(s.clockRecovery));
  return s;
}
function validateHistory(s) {
  requireSafe(s?.schema === 1 && typeof s.automatic === 'boolean' && s.floor?.schema === 1 &&
    Object.keys(s.floor).every(k => k === 'schema' || roles.includes(k)) &&
    timestamp(s.observedAt) && bool(s.recoveryRequired) && bool(s.clockRecovery) &&
    Array.isArray(s.seen) && s.seen.length <= roles.length && s.seen.every(role => roles.includes(role)));
  return s;
}

function signed(config) {
  return roles.some(role => config.trust[role] !== null);
}
function safeAt(value, now) {
  return timestamp(value) && value > now && value <= now + RATE_MAX ? value : 0;
}

function latch(root, policy, trust, now) {
  const current = emergencyObservation(policy, trust);
  if (!current) return;
  const dir = dirname(cachePath(root));
  // One narrowly named, empty, exclusive receipt. It can only REMOVE a
  // restriction. Keeping it outside the writer's replaceable state allows
  // readGate() to remember observed expiry synchronously, including offline.
  const path = join(dir, 'expired-' + current.identity);
  let expired = current.spent || now >= current.expiresAt || memorySpent.get(dir) === current.identity;
  let marker;
  try {
    const stat = pathCheck(path);
    requireSafe(stat.size === 0n);
    expired = true;
    marker = { path, stat };
  } catch (error) {
    if (error.code !== 'ENOENT') expired = true; // unsafe local marker can never authorize
  }
  if (!expired) return;
  policy.emergency.spent = true;
  policy.emergency.acceptedAt = 0;
  policy.emergency.proof = null;
  if (!marker && !current.spent) {
    try {
      memorySpent.delete(dir);
      memorySpent.set(dir, current.identity);
      if (memorySpent.size > 64) memorySpent.delete(memorySpent.keys().next().value);
      pathCheck(dir, false);
      const fd = openSync(path, 'wx', 0o600);
      try { fsyncSync(fd); } finally { closeSync(fd); }
      marker = { path, stat: pathCheck(path) };
    } catch { /* If persistence is unavailable, this process still fails open. */ }
  }
  return marker;
}

function clearAccepted(slot) {
  if (!slot) return;
  slot.acceptedAt = 0;
  slot.proof = null;
}

function readRawState(root, { now, config, repair }) {
  requireSafe(timestamp(now));
  const primary = document(cachePath(root), maxState, validate, repair);
  // Even strict readers can ignore a bounded damaged secondary receipt
  // to retain intact primary signatures, without repairing anything.
  const secondary = document(historyPath(root), maxReceipt, validateHistory, true);
  const safety = secondary.data;
  const original = primary.data;
  const automatic = secondary.status === 'corrupt' ? false :
    safety?.automatic ?? original?.automatic ?? (primary.status === 'missing' && secondary.status === 'missing');
  const state = original ? { ...original, automatic } : { schema: 1, automatic };
  // If the outer primary shape is malformed but strict JSON was readable,
  // salvage independently verified history only, never a proof or preference.
  const salvage = reconcilePolicy({
    trust: config.trust, cache: primary.salvage?.policy, document: primary.salvage?.document
  });
  const merged = reconcilePolicy({
    trust: config.trust, cache: original?.policy, document: original?.document, history: [safety?.floor, salvage.floor]
  });
  state.policy = merged.cache;
  if (state.policyETag && !cachedDocumentUsable(state, config.trust)) {
    state.policyETag = null;
    state.document = null;
  }
  if (!isVersion(state.latest)) state.releaseETag = null;
  const had = role => Object.hasOwn((original || primary.salvage)?.policy ?? {}, role) || safety?.seen.includes(role);
  const floorLost = roles.some(role => config.trust[role] && had(role) && !Object.hasOwn(merged.floor, role));
  const corruptFloor = primary.status !== 'valid' && secondary.status !== 'valid' &&
    (primary.status === 'corrupt' || secondary.status === 'corrupt');
  if (signed(config) && (floorLost || corruptFloor || original?.recoveryRequired || safety?.recoveryRequired))
    state.recoveryRequired = true;
  // A future timestamp is not a lasting cooldown. Suppress old authorisations
  // until verified again, but let the corrected clock run the next manual check.
  const future = Math.max(state.checkedAt || 0, state.attemptedAt || 0, safety?.observedAt || 0) > now + CLOCK_SKEW ||
    roles.some(role => merged.cache[role]?.acceptedAt > now);
  if (future || state.clockRecovery || safety?.clockRecovery) {
    state.clockRecovery = true;
    state.policyETag = null;
    state.releaseETag = null;
    for (const role of roles) clearAccepted(state.policy[role]);
  }
  for (const key of ['checkedAt', 'attemptedAt', 'notifiedAt']) {
    if (state[key] > now) state[key] = 0;
  }
  state.retryAt = future ? 0 : safeAt(state.retryAt, now);
  if (state.snoozeUntil > now + RATE_MAX) state.snoozeUntil = 0;
  if (state.recoveryRequired) {
    // A manual full online resync is required before making any new offer.
    state.policyETag = null;
    state.releaseETag = null;
    for (const role of roles) clearAccepted(state.policy[role]);
  }
  const marker = latch(root, state.policy, config.trust, now);
  return { primary, secondary, state, marker };
}

export function readState(root, { now = Date.now(), config = readProduct(root) } = {}) {
  return readRawState(root, { now, config, repair: false }).state;
}
export function readStateForCheck(root, { now = Date.now(), config = readProduct(root) } = {}) {
  requireSafe(readers.getStore() === resolve(root));
  return readRawState(root, { now, config, repair: true }).state;
}

async function atomic(path, body, expected) {
  if (expected.buf?.equals(body)) return;
  const dir = dirname(path);
  pathCheck(dir, false);
  const temp = join(dir, randomUUID() + '.pending');
  const fd = await open(temp, 'wx', 0o600);
  let own;
  try {
    try {
      own = await fd.stat({ bigint: true });
      await fd.writeFile(body);
      await fd.sync();
    } finally { await fd.close(); }
    const pending = pathCheck(temp);
    requireSafe(own.dev === pending.dev && own.ino === pending.ino);
    for (let n = 0;; n++) {
      try {
        try {
          const info = pathCheck(path);
          requireSafe(expected.info && identity(info, expected.info));
        } catch (error) {
          if (error.code !== 'ENOENT' || expected.info) throw error;
        }
        await rename(temp, path);
        break;
      } catch (error) {
        if (n >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await delay(30);
      }
    }
  } catch (error) {
    try {
      const found = pathCheck(temp);
      if (own && own.dev === found.dev && own.ino === found.ino) await unlink(temp);
    } catch { /* Leave unidentified files alone. */ }
    throw error;
  }
}

export async function saveState(root, value, { now = Date.now(), config = readProduct(root) } = {}) {
  root = resolve(root);
  requireSafe(readers.getStore() === root);
  const path = cachePath(root), dir = dirname(path), receipt = historyPath(root);
  pathCheck(root, false);
  for (const part of [dirname(dir), dir]) {
    try { await mkdir(part, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    pathCheck(part, false);
  }
  const old = readRawState(root, { now, config, repair: true });
  const last = reconcilePolicy({ trust: config.trust, cache: old.state.policy });
  const merged = reconcilePolicy({
    trust: config.trust, cache: value.policy, document: value.document, history: last.floor
  });
  const persisted = { ...value, schema: 1, retryAt: safeAt(value.retryAt, now), policy: merged.cache };
  const safety = {
    schema: 1, automatic: persisted.automatic, observedAt: now, floor: merged.floor,
    seen: roles.filter(role => Object.hasOwn(merged.floor, role) || old.secondary.data?.seen.includes(role)),
    recoveryRequired: !!persisted.recoveryRequired, clockRecovery: !!persisted.clockRecovery
  };
  const body = Buffer.from(JSON.stringify(validate(persisted)));
  const safetyBody = Buffer.from(JSON.stringify(validateHistory(safety)));
  requireSafe(body.length <= maxState && safetyBody.length <= maxReceipt);
  // Fail-stop: no newly accepted authority is written to primary without a
  // durable anti-replay check/opt-out. A crash after safety still blocks stale.
  await atomic(receipt, safetyBody, old.secondary);
  await atomic(path, body, old.primary);
  // Once the spent marker is represented in the safety floor (or superseded
  // by it) remove exactly the same empty file, not an unrelated new path.
  if (old.marker) {
    try {
      if (identity(pathCheck(old.marker.path), old.marker.stat)) await unlink(old.marker.path);
    } catch { /* A retained fail-safe marker is harmless. */ }
  }
}

export async function withLock(root, role, signal, work) {
  const st = await lstat(resolve(root), { bigint: true });
  requireSafe(st.isDirectory() && !st.isSymbolicLink());
  const hash = createHash('sha256').update([st.dev, st.ino, role].join(':')).digest('hex').slice(0, 32);
  const path = '\\\\.\\pipe\\zl-prelude-updates-' + hash;
  const start = performance.now();
  for (;;) {
    signal.throwIfAborted();
    // The Windows runtime uses a process-owned named pipe. Offline test
    // environments may forbid abstract sockets; use an exclusive directory
    // there, and never remove a lock that this process didn't acquire.
    const lock = process.platform === 'win32' ? createServer(socket => socket.destroy()) : null;
    const testPath = join(resolve(root), '.updates-' + hash + '.lock');
    try {
      if (lock) {
        await new Promise((resolveLock, reject) => {
          lock.once('error', reject);
          lock.listen({ path, exclusive: true }, resolveLock);
        });
      } else await mkdir(testPath, {mode: 0o700});
    } catch (error) {
      if (error.code !== (lock ? 'EADDRINUSE' : 'EEXIST')) throw error;
      if (performance.now() - start > 6500) throw Object.assign(new Error('Update lock busy.'), { kind: 'busy' });
      await delay(60, undefined, { signal });
      continue;
    }
    try {
      signal.throwIfAborted();
      return role === 'state' ? await readers.run(resolve(root), work) : await work();
    }
    finally {
      if (lock) lock.close();
      else await rmdir(testPath);
    }
  }
}
