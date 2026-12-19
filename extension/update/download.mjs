// Explicit user actions only. No automatic download, arbitrary URL, installer,
// untrusted argument as a path, or reliance on a persisted "verified" flag.
import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:https';
import {
  closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readSync,
  realpathSync, rmdirSync, unlinkSync, writeSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { compareVersions, evaluatePolicy, isVersion, parseStrictJson, verifyEnvelope } from './policy.mjs';
import { fetchUpdates, repository } from './github.mjs';
import { readProduct, readState, saveState, withLock } from './storage.mjs';

const MAX_ZIP = 32 * 1024 * 1024;
const MAX_RECEIPT = 16 * 1024;
// Node's Windows stat/stream APIs cannot establish ownership of NTFS named
// streams. Keep disk-written tickets for explicit local cleanup instead.
const retainWindowsStaging = process.platform === 'win32';
const MAX_RETAINED_TICKETS = 8;
const MAX_RETAINED_BYTES = 128 * 1024 * 1024;
const assetKeys = ['version', 'releaseId', 'assetId', 'bytes', 'sha256'];
const hash = value => createHash('sha256').update(value).digest('hex');
const validTicket = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

class DownloadError extends Error {
  constructor(code) {
    super('Update could not be verified or saved.');
    this.code = code;
  }
}
function requireSafe(condition, code = 'UPDATE_INTEGRITY') {
  if (!condition) throw new DownloadError(code);
}
function active(signal) {
  if (signal.aborted) throw new DownloadError(signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'CANCELLED');
}
async function bounded(signal, ms, work) {
  const deadline = AbortSignal.timeout(ms);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    active(combined);
    return await work(combined);
  } catch (error) {
    // Never expose a filesystem path, a signed redirect URL or a remote body.
    active(combined);
    if (error instanceof DownloadError) throw error;
    throw new DownloadError(['ENOSPC', 'EDQUOT'].includes(error?.code) ? error.code : 'UPDATE_STORAGE');
  }
}

export function isCompatibleUpgrade(currentVersion, version) {
  return isVersion(currentVersion) && isVersion(version) && compareVersions(currentVersion, version) < 0;
}

// evaluatePolicy rechecks acceptance time, proof, tag, exact asset identity,
// signature and expiry. Require a live RELEASE even for a mandatory repair:
// an emergency key alone may pause an enhancement but cannot install code.
function authorized(config, state, now, expected) {
  requireSafe(!state.recoveryRequired && !state.clockRecovery &&
    !state.policy?.release?.conflict && !state.policy?.emergency?.conflict, 'UPDATE_CHANGED');
  const options = { trust: config.trust, cache: state.policy, currentVersion: config.version, now };
  const view = evaluatePolicy(options);
  const ordinary = evaluatePolicy({ ...options, cache: { schema: 1, release: state.policy?.release } });
  const emergencyFloor = state.policy?.emergency?.envelope ?? null;
  if (emergencyFloor) {
    const policy = verifyEnvelope('emergency', emergencyFloor, config.trust);
    const applies = policy.action === 'restrict' &&
      Date.parse(policy.issuedAt) <= now && now < Date.parse(policy.expiresAt) &&
      compareVersions(config.version, policy.affectedFrom) >= 0 &&
      compareVersions(config.version, policy.minSupported) < 0;
    // Even a genuine, newer notice cannot replace an unresolved emergency.
    // A protected floor without fresh acceptance or matching signed proof
    // may allow native launch, but never an ordinary automated transfer.
    requireSafe(!applies || view.level === 'mandatory', 'UPDATE_CHANGED');
  }
  requireSafe(['normal', 'important'].includes(ordinary.level) && ordinary.version === view.version &&
    isCompatibleUpgrade(config.version, view.version), 'UPDATE_CHANGED');
  const envelopes = { release: state.policy.release.envelope, emergency: null };
  const payload = verifyEnvelope('release', envelopes.release, config.trust);
  requireSafe(payload.bytes <= MAX_ZIP);
  if (view.level === 'mandatory') {
    requireSafe(view.blocked, 'UPDATE_CHANGED');
    envelopes.emergency = state.policy.emergency.envelope;
    const restriction = verifyEnvelope('emergency', envelopes.emergency, config.trust);
    requireSafe(assetKeys.every(k => payload[k] === restriction[k]), 'UPDATE_CHANGED');
  } else requireSafe(view.level === ordinary.level, 'UPDATE_CHANGED');

  // Bind consent to the exact reconciled signed history, including a
  // nonblocking clear or an expired emergency floor. Losing or changing
  // either role requires fresh consent even if the displayed version is unchanged.
  const id = hash(JSON.stringify(['ZL-Prelude:offer:2', config.version, view.level,
    envelopes.release.payload, envelopes.release.signature,
    emergencyFloor?.payload, emergencyFloor?.signature]));
  if (expected !== undefined) requireSafe(id === expected, 'UPDATE_CHANGED');
  return {
    offer: { id, kind: view.level, scope: view.scope, version: view.version, size: payload.bytes },
    asset: { version: payload.version, sha256: payload.sha256, size: payload.bytes,
      assetId: payload.assetId, releaseId: payload.releaseId },
    envelopes
  };
}

function currentAuthorization(root, expected, config = readProduct(root)) {
  const now = Date.now();
  return authorized(config, readState(root, { now, config }), now, expected);
}

export function getDownloadOffer(root) {
  try { return currentAuthorization(root).offer; }
  catch { return null; } // No signed target: keep the manual and ordinary launch paths available.
}

// No ETag shortcut, cached confirmation or unsigned "latest" fallback. The
// state mutex also serializes checks in the host, settings and update helper.
// Persist valid new notices and clears even if they invalidate this consent.
async function refresh(root, id, signal) {
  requireSafe(validDigest(id), 'UPDATE_CHANGED');
  return withLock(root, 'state', signal, async () => {
    const config = readProduct(root), start = Date.now();
    const state = readState(root, { now: start, config });
    const initial = authorized(config, state, start, id);
    requireSafe(!(state.retryAt > start), 'UPDATE_OFFLINE');
    const checkSignal = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
    const result = await fetchUpdates(config, state, {
      now: Date.now, signal: checkSignal, stopOnClear: !!initial.envelopes.emergency, conditional: false
    });
    const end = Date.now();
    requireSafe(end >= start && JSON.stringify(config) === JSON.stringify(readProduct(root)) &&
      JSON.stringify(state) === JSON.stringify(readState(root, { now: start, config })), 'UPDATE_CHANGED');
    const next = { ...state, error: null, retryAt: 0, confirmed: [], ...result, attemptedAt: end };
    if (!next.error || next.confirmed.length) next.checkedAt = end;
    await saveState(root, next, { now: end, config });
    // Independently authenticated state, especially a revocation, survives
    // cancellation or an unrelated lookup's deadline. Never fetch after either.
    try {
      active(checkSignal);
      if (result.error) {
        if (['network', 'rate', 'unavailable'].includes(result.error)) throw new DownloadError('UPDATE_OFFLINE');
        throw new DownloadError('UPDATE_INTEGRITY');
      }
      const selected = currentAuthorization(root, id);
      requireSafe(result.confirmed?.includes('release') &&
        (!selected.envelopes.emergency || result.confirmed.includes('emergency')), 'UPDATE_CHANGED');
      return selected;
    } catch (error) {
      // Tag only an online decision, never a local receipt, disk or process error.
      if (error instanceof DownloadError && error.code !== 'CANCELLED') error.onlineReviewFailed = true;
      throw error;
    }
  });
}

function redirect(location) {
  // Only GitHub's public release-asset CDN, never arbitrary GitHub domains,
  // protocol-relative URLs, encoded authorities, userinfo, ports or fragments.
  requireSafe(typeof location === 'string' && location.length <= 8192 &&
    /^https:\/\/release-assets\.githubusercontent\.com\/github-production-release-asset(?:-[a-f0-9]{6})?\/[1-9]\d{0,18}\/[a-zA-Z0-9_-]{1,160}(?:\?[!-~]+)?$/.test(location) &&
    !/[#\\]/.test(location));
  const url = new URL(location);
  requireSafe(url.origin === 'https://release-assets.githubusercontent.com' && !url.username && !url.password);
  return { hostname: url.hostname, path: url.pathname + url.search };
}

function getBinary({ hostname, path }, signal) {
  return new Promise((resolveResponse, reject) => {
    const req = request({
      protocol: 'https:', hostname, port: 443, path, method: 'GET', agent: false, signal,
      maxHeaderSize: 16384, rejectUnauthorized: true,
      headers: { 'User-Agent': 'ZL-Prelude-Windows', Accept: 'application/octet-stream', 'Accept-Encoding': 'identity' }
    }, response => {
      response.on('error', () => {}); // The consumer also checks the async iterator and response.complete.
      resolveResponse(response);
    });
    req.once('error', () => reject(new DownloadError('UPDATE_OFFLINE')));
    req.end();
  });
}

async function receive(asset, signal, onProgress) {
  let destination = { hostname: 'api.github.com', path: '/repos/' + repository + '/releases/assets/' + asset.assetId };
  for (let hop = 0; hop < 2; hop++) {
    active(signal);
    const response = await getBinary(destination, signal);
    try {
      const status = response.statusCode, headers = response.headers;
      if (status === 302 && !hop) {
        requireSafe((response.headersDistinct?.location?.length ?? 1) === 1);
        destination = redirect(headers.location);
        continue;
      }
      if ([403, 404, 429].includes(status) || status >= 500) throw new DownloadError('UPDATE_OFFLINE');
      requireSafe(status === 200 && headers['content-length'] === String(asset.size) &&
        headers['transfer-encoding'] === undefined && headers['content-range'] === undefined &&
        [undefined, 'identity'].includes(headers['content-encoding']) &&
        /^(application\/(?:octet-stream|zip|x-zip-compressed))(?:\s*;|$)/i.test(headers['content-type'] || ''));
      const bytes = Buffer.alloc(asset.size);
      let received = 0, reported = 0;
      for await (const chunk of response) {
        active(signal);
        requireSafe(Buffer.isBuffer(chunk) && received + chunk.length <= bytes.length);
        chunk.copy(bytes, received);
        received += chunk.length;
        if (onProgress && (received === bytes.length || received - reported >= 65536)) {
          reported = received;
          onProgress({ received, total: bytes.length });
        }
      }
      active(signal);
      requireSafe(response.complete && received === asset.size && hash(bytes) === asset.sha256);
      return bytes;
    } catch (error) {
      active(signal);
      throw error instanceof DownloadError ? error : new DownloadError('UPDATE_OFFLINE');
    } finally {
      response.destroy();
    }
  }
  throw new DownloadError('UPDATE_INTEGRITY');
}

// The staging tree is private data under the existing installation. No file
// is created until the complete bounded buffer has passed the signed hash.
// On Windows, nothing in the staging tree is automatically unlinked.
function directory(path, device) {
  const parent = dirname(path);
  if (path !== parent) directory(parent);
  const info = lstatSync(path, { bigint: true });
  requireSafe(info.isDirectory() && !info.isSymbolicLink() && (device === undefined || info.dev === device),
    'UPDATE_STORAGE');
  return info;
}
function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}
function unchanged(a, b) {
  return same(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function regular(info) {
  requireSafe(info.isFile() && info.nlink === 1n && !info.isSymbolicLink(), 'UPDATE_STORAGE');
  return info;
}
function stagingParent(root, create = false) {
  const base = resolve(root);
  const real = realpathSync.native(base);
  requireSafe(process.platform === 'win32' ? /^[A-Za-z]:\\/.test(base) &&
    base.toLowerCase() === real.toLowerCase() : base === real, 'UPDATE_STORAGE');
  const device = directory(base).dev;
  const windows = join(base, 'Windows'), parent = join(windows, 'update-download');
  for (const path of [windows, parent]) {
    if (create) {
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    directory(path, device);
  }
  return { parent, device };
}
function tree(root, ticket, create = false) {
  requireSafe(validTicket(ticket));
  const { parent, device } = stagingParent(root, create);
  const path = join(parent, ticket);
  if (create) mkdirSync(path, { mode: 0o700 }); // EEXIST is always fatal.
  return { path, info: directory(path, device) };
}

// Limit enumeration and count the bytes the tool could have written. Node
// cannot inspect unknown NTFS streams, and this is never a deletion check.
export function downloadStagingStatus(root, incoming = 0) {
  return inspectStaging(root, incoming);
}
function inspectStaging(root, incoming, candidates) {
  let count = 0, total = 0, base;
  if (!retainWindowsStaging) return { count, blocked: false, unknown: false };
  requireSafe(Number.isSafeInteger(incoming) && incoming >= 0 && incoming <= MAX_ZIP);
  try { base = stagingParent(root); }
  catch (error) {
    return error.code === 'ENOENT' ? { count, blocked: false, unknown: false } : { count, blocked: true, unknown: true };
  }
  try {
    const outer = opendirSync(base.parent);
    try {
      for (let entry; (entry = outer.readSync()) !== null;) {
        if (++count > MAX_RETAINED_TICKETS) return { count, blocked: true, unknown: false };
        requireSafe(validTicket(entry.name));
        const path = join(base.parent, entry.name);
        const folder = { path, info: directory(path, base.device) };
        const inner = opendirSync(path);
        try {
          let files = 0;
          for (let item; (item = inner.readSync()) !== null;) {
            requireSafe(++files <= 2 && ['receipt.json', 'package.zip'].includes(item.name));
            const stat = regular(lstatSync(child(folder, item.name), { bigint: true }));
            requireSafe(stat.dev === base.device &&
              stat.size <= BigInt(item.name === 'package.zip' ? MAX_ZIP : MAX_RECEIPT));
            total += Number(stat.size);
          }
          if (files === 2) candidates?.push(entry.name);
        } finally { inner.closeSync(); }
      }
    } finally { outer.closeSync(); }
    return { count, blocked: count >= MAX_RETAINED_TICKETS || total + incoming + MAX_RECEIPT > MAX_RETAINED_BYTES,
      unknown: false, canRecheck: count > 0 && count <= MAX_RETAINED_TICKETS && total <= MAX_RETAINED_BYTES };
  } catch { return { count, blocked: true, unknown: true }; }
}

function requireStagingSpace(root, incoming) {
  requireSafe(!downloadStagingStatus(root, incoming).blocked, 'UPDATE_STAGING_RETAINED');
}

// For the local, user-clicked Explorer action only. Never sent to the UI
// or taken from the network. Refuse unknown redirection via reparses.
export function downloadStagingFolder(root) {
  requireSafe(retainWindowsStaging, 'UPDATE_STORAGE');
  const { parent } = stagingParent(root);
  requireSafe(realpathSync.native(parent).toLowerCase() === parent.toLowerCase(), 'UPDATE_STORAGE');
  return parent;
}
function child(folder, name) {
  requireSafe(same(folder.info, directory(folder.path, folder.info.dev)), 'UPDATE_STORAGE');
  return join(folder.path, name);
}
function readFile(folder, name, limit) {
  const path = child(folder, name);
  const before = regular(lstatSync(path, { bigint: true }));
  requireSafe(before.dev === folder.info.dev && before.size > 0n && before.size <= BigInt(limit));
  const fd = openSync(path, 'r');
  try {
    const stable = stat => unchanged(regular(stat), before);
    requireSafe(stable(fstatSync(fd, { bigint: true })));
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      requireSafe(count > 0);
      offset += count;
    }
    requireSafe(stable(fstatSync(fd, { bigint: true })) &&
      stable(lstatSync(child(folder, name), { bigint: true })));
    return { bytes, info: before };
  } finally { closeSync(fd); }
}
function writeFile(folder, name, bytes, created) {
  const fd = openSync(child(folder, name), 'wx', 0o600);
  try {
    const info = regular(fstatSync(fd, { bigint: true }));
    created.push({ name, info });
    requireSafe(info.dev === folder.info.dev && same(info, regular(lstatSync(child(folder, name), { bigint: true }))),
      'UPDATE_STORAGE');
    let offset = 0;
    while (offset < bytes.length) {
      const count = writeSync(fd, bytes, offset, bytes.length - offset, offset);
      requireSafe(count > 0, 'UPDATE_STORAGE');
      offset += count;
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
  requireSafe(readFile(folder, name, bytes.length).bytes.equals(bytes));
}

function removeOwned(folder, files, checkContents = false) {
  function checked({ name, info }) {
    const path = child(folder, name);
    const found = regular(lstatSync(path, { bigint: true }));
    requireSafe(found.dev === folder.info.dev &&
      (checkContents ? unchanged(found, info) : same(found, info)), 'UPDATE_STORAGE');
    return path;
  }
  // Check both paths before deleting either one, then recheck the specific
  // file at deletion. Pre-receipt staging failures still use the exclusively
  // opened identities, since those files may have been only partly written.
  for (const file of files) checked(file);
  for (const file of files) unlinkSync(checked(file));
  if (same(folder.info, directory(folder.path, folder.info.dev))) rmdirSync(folder.path);
}

// The digest binds a local staging reference to this installation. It is
// not a credential. Both signature verification and new consent are required.
function installationBinding(root, config) {
  const base = resolve(root), { parent, device } = stagingParent(base);
  const paths = [base, join(base, 'Windows'), parent];
  const ids = paths.map(path => {
    const info = directory(path, device);
    const canonical = realpathSync.native(path);
    requireSafe((retainWindowsStaging ? canonical.toUpperCase() === path.toUpperCase() : canonical === path) &&
      info.ino !== 0n, 'UPDATE_STORAGE');
    return [retainWindowsStaging ? canonical.toUpperCase() : canonical, String(info.dev), String(info.ino)];
  });
  return hash(JSON.stringify(['ZL-Prelude:staging:2', config.product, config.repository,
    config.channel, config.version, ids]));
}

function checkedPackage(root, folder, ticket, expected) {
  const { receipt } = readReceipt(folder, ticket);
  if (expected) requireSafe(receipt.offer === expected.offer.id);
  const asset = verifyReceipt(root, receipt);
  if (expected) requireSafe(['version','releaseId','assetId','size','sha256'].every(
    key => asset[key] === expected.asset[key]));
  const { bytes } = readFile(folder, 'package.zip', asset.size);
  requireSafe(bytes.length === asset.size && hash(bytes) === asset.sha256);
  requireSafe(same(folder.info, tree(root, ticket).info));
  readReceipt(folder, ticket); // The ticket commits to the entire original receipt.
  return { bytes, ...asset };
}

// Called only after unconditional online refresh, under the staging mutex.
// No UI nonce, transaction identity or confirmation is stored on disk.
function findVerifiedPackage(root, selected, signal) {
  const candidates = [];
  const status = inspectStaging(root, selected.asset.size, candidates);
  if (!status.canRecheck) return null;
  for (const ticket of candidates) {
    active(signal);
    try {
      const folder = tree(root, ticket);
      checkedPackage(root, folder, ticket, selected);
    } catch {
      // Invalid or unrelated entries are never modified. The normal download
      // path still enforces the original path checks and capacity limits.
      continue;
    }
    active(signal);
    currentAuthorization(root, selected.offer.id);
    return { ticket, ...selected.asset, reused: true };
  }
  return null;
}

function stage(root, selection, bytes, signal) {
  stagingParent(root, true);
  const binding = installationBinding(root, readProduct(root));
  const receipt = Buffer.from(JSON.stringify({
    schema: 2, binding, nonce: randomBytes(16).toString('hex'), offer: selection.offer.id, ...selection.envelopes
  }));
  requireSafe(receipt.length <= MAX_RECEIPT);
  // Pass this short commitment, not a user-supplied path, to the helper.
  const ticket = hash(receipt).slice(0, 32);
  const folder = tree(root, ticket, true);
  const created = [];
  try {
    writeFile(folder, 'receipt.json', receipt, created);
    writeFile(folder, 'package.zip', bytes, created);
    active(signal);
    currentAuthorization(root, selection.offer.id);
    requireSafe(installationBinding(root, readProduct(root)) === binding, 'UPDATE_STORAGE');
    return { ticket, ...selection.asset, reused: false };
  } catch (error) {
    if (!retainWindowsStaging) {
      try { removeOwned(folder, created.reverse()); } catch { /* Leave unknown or replaced files alone. */ }
    }
    throw error;
  }
}
function readReceipt(folder, ticket) {
  const { bytes, info } = readFile(folder, 'receipt.json', MAX_RECEIPT);
  requireSafe(hash(bytes).slice(0, 32) === ticket);
  const receipt = parseStrictJson(bytes, MAX_RECEIPT);
  requireSafe(receipt?.schema === 2 && validDigest(receipt.binding) &&
    validTicket(receipt.nonce) && validDigest(receipt.offer) &&
    Object.keys(receipt).length === 6 && Object.hasOwn(receipt, 'release') && Object.hasOwn(receipt, 'emergency'));
  return { receipt, info };
}
function verifyReceipt(root, receipt, config = readProduct(root)) {
  requireSafe(receipt.binding === installationBinding(root, config));
  const selected = currentAuthorization(root, receipt.offer, config);
  for (const role of ['release', 'emergency']) {
    const signed = selected.envelopes[role];
    if (!signed) requireSafe(receipt[role] === null);
    else {
      verifyEnvelope(role, receipt[role], config.trust);
      requireSafe(receipt[role].payload === signed.payload && receipt[role].signature === signed.signature);
    }
  }
  return selected.asset;
}

export async function downloadUpdate(root, { offer, signal, onProgress } = {}) {
  return bounded(signal, 120000, async deadline => {
    requireSafe(validDigest(offer), 'UPDATE_CHANGED');
    const transfer = async () => {
      const selected = await refresh(root, offer, deadline);
      active(deadline);
      if (retainWindowsStaging) {
        const retained = findVerifiedPackage(root, selected, deadline);
        if (retained) return retained;
        active(deadline);
        currentAuthorization(root, offer);
        requireStagingSpace(root, selected.asset.size);
      }
      const bytes = await receive(selected.asset, deadline, onProgress);
      active(deadline);
      currentAuthorization(root, offer);
      if (retainWindowsStaging) requireStagingSpace(root, selected.asset.size);
      return stage(root, selected, bytes, deadline);
    };
    if (!retainWindowsStaging) return transfer();
    // One active receive/reservation per installation, independent of the
    // short-lived policy state mutex. Never sweep an existing directory.
    try { return await withLock(root, 'download-stage', deadline, transfer); }
    catch (error) {
      if (error?.kind === 'busy') throw new DownloadError('TX_BUSY');
      throw error;
    }
  });
}

// One last synchronous expiry/identity check after any slow preflight. This
// complements, but cannot replace, the helper's fresh network verification.
export function assertDownloadCurrent(root, ticket) {
  return assertDownloadAgainst(root, ticket);
}

// The transaction helper may pass its previously verified old product
// configuration while holding the state lock after swapping version files.
// No disk-derived target config, network request or recursive mutex here.
export function assertDownloadAgainst(root, ticket, oldProduct) {
  try {
    if (oldProduct !== undefined) requireSafe(oldProduct?.product === 'ZL-Prelude-Windows' &&
      oldProduct.repository === repository && oldProduct.channel === 'stable' &&
      isVersion(oldProduct.version), 'UPDATE_CHANGED');
    return verifyReceipt(root, readReceipt(tree(root, ticket), ticket).receipt, oldProduct);
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    throw new DownloadError('UPDATE_INTEGRITY');
  }
}

// Always revalidate online in the helper before extracting AND before commit.
// Consume this returned Buffer directly: never reopen an unsigned path.
export async function verifyDownload(root, ticket, { signal } = {}) {
  return bounded(signal, 16000, async deadline => {
    const folder = tree(root, ticket);
    const { receipt } = readReceipt(folder, ticket);
    verifyReceipt(root, receipt);
    await refresh(root, receipt.offer, deadline);
    active(deadline);
    const verified = checkedPackage(root, folder, ticket);
    currentAuthorization(root, receipt.offer);
    active(deadline);
    return verified;
  });
}

export async function discardDownload(root, ticket) {
  try {
    const folder = tree(root, ticket);
    if (retainWindowsStaging) return 'retained'; // No deletion of uncertain ownership.
    const { receipt, info } = readReceipt(folder, ticket);
    const { trust } = readProduct(root);
    // A retained archive need not still be an install candidate to be
    // discarded. Authenticate ownership evidence, not freshness.
    const release = verifyEnvelope('release', receipt.release, trust);
    requireSafe(release.bytes <= MAX_ZIP);
    if (receipt.emergency !== null) {
      const restriction = verifyEnvelope('emergency', receipt.emergency, trust);
      requireSafe(restriction.action === 'restrict' && assetKeys.every(k => restriction[k] === release[k]));
    }
    const zip = readFile(folder, 'package.zip', release.bytes);
    requireSafe(zip.bytes.length === release.bytes && hash(zip.bytes) === release.sha256);
    removeOwned(folder, [
      { name: 'package.zip', info: zip.info }, { name: 'receipt.json', info }
    ], true);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new DownloadError('UPDATE_STORAGE');
  }
}

