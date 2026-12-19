// Local trust, signature checks and policy decisions only. No URLs, storage or network.
// A stable document has two independent slots. A release key can never grant,
// replace, clear or advance the sequence number of an emergency instruction.
import { constants, createHash, createPublicKey, verify } from 'node:crypto';

const ROLES = ['release', 'emergency'];
const DAY = 24 * 60 * 60 * 1000;
const MAX_PAYLOAD = 4096;
const ASSET = 'ZL-Prelude-Windows.zip';
const CONTEXT = {
  schema: 1,
  product: 'ZL-Prelude-Windows',
  repository: 'Zl-Ai-Yt/zl-startup-animation',
  channel: 'stable',
  platform: 'win32-x64'
};

// Deliberately no remote or settings switch. Enable enforcement only in a
// separately reviewed build with tested Windows native-launch fallback.
const ENFORCE_RESTRICTIONS = false;

function check(condition) {
  if (!condition) throw new Error('Invalid update policy.');
}
function record(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function fields(value, names) {
  check(record(value) && Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k)));
}
function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

// JSON.parse is used for grammar, but silently keeps the last duplicate key.
// Inspect each object independently (including escaped keys) before returning.
// Wire numbers must be canonical safe integers, avoiding lossy coercion of
// release IDs / sequence numbers between JSON runtimes.
export function parseStrictJson(raw, maxBytes = 65536) {
  check(positive(maxBytes) && (typeof raw === 'string' || Buffer.isBuffer(raw)) && raw.length <= maxBytes);
  const text = raw.toString('utf8');
  const bytes = Buffer.from(text, 'utf8');
  check(bytes.length <= maxBytes && (typeof raw === 'string' ? bytes.toString('utf8') === text : bytes.equals(raw)));
  const value = JSON.parse(text);
  const levels = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{' || c === '[') {
      check(levels.length < 32);
      levels.push(c === '{' ? new Set() : null);
    } else if (c === '}' || c === ']') {
      levels.pop();
    } else if (c === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      const token = JSON.parse(text.slice(start, i + 1));
      check(!/[\uD800-\uDFFF]/u.test(token));
      let next = i + 1;
      while (next < text.length && ' \r\n\t'.includes(text[next])) next++;
      if (text[next] === ':') {
        const keys = levels[levels.length - 1];
        check(keys && !keys.has(token) && token !== '__proto__');
        keys.add(token);
      }
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      const start = i;
      while (i + 1 < text.length && /[0-9eE.+-]/.test(text[i + 1])) i++;
      const token = text.slice(start, i + 1);
      check(Number.isSafeInteger(Number(token)) && String(Number(token)) === token);
    }
  }
  return value;
}

export function isVersion(value) {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(value);
}
export function compareVersions(a, b) {
  check(isVersion(a) && isVersion(b));
  const left = a.split('.'), right = b.split('.');
  for (let i = 0; i < 3; i++) {
    const delta = Number(left[i]) - Number(right[i]);
    if (delta) return Math.sign(delta);
  }
  return 0;
}

function millis(value) {
  check(typeof value === 'string' && value.length === 24);
  const ms = Date.parse(value);
  check(positive(ms) && new Date(ms).toISOString() === value);
  return ms;
}

// Strictly closed schemas: no algorithm field, URL, command, path, or script.
// Every security-relevant field, including the role itself, is inside the signature.
export function validatePayload(role, payload) {
  check(ROLES.includes(role) && record(payload) && payload.role === role);
  const common = [...Object.keys(CONTEXT), 'role', 'sequence', 'issuedAt', 'expiresAt', 'action'];
  const release = ['version', 'releaseId', 'assetId', 'bytes', 'sha256', 'summary'];
  const { action, issuedAt, expiresAt } = payload;
  check(Object.entries(CONTEXT).every(([key, value]) => payload[key] === value));
  check(positive(payload.sequence));
  const life = millis(expiresAt) - millis(issuedAt);
  check(life > 0 && life <= (action === 'restrict' ? 3 : 366) * DAY);
  if (role === 'emergency' && action === 'clear') {
    fields(payload, common);
    return payload;
  }
  if (role === 'release') {
    fields(payload, [...common, ...release, 'notice']);
    check(action === 'notice' && ['normal', 'important'].includes(payload.notice));
  } else {
    fields(payload, [...common, ...release, 'scope', 'affectedFrom', 'minSupported']);
    check(action === 'restrict' && ['scene', 'enhancement'].includes(payload.scope));
    check(compareVersions(payload.affectedFrom, payload.minSupported) < 0);
    check(compareVersions(payload.minSupported, payload.version) <= 0);
  }
  check(isVersion(payload.version) && positive(payload.releaseId) && positive(payload.assetId) && positive(payload.bytes));
  check(typeof payload.sha256 === 'string' && /^[0-9a-f]{64}$/.test(payload.sha256));
  const note = payload.summary;
  check(typeof note === 'string' && note.length >= 1 && note.length <= 300 && note.trim() === note);
  check(!/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029\uFEFF<>]/u.test(note));
  return payload;
}

function decode(value, maxBytes) {
  check(typeof value === 'string' && value.length > 0 && value.length <= Math.ceil(maxBytes / 3) * 4);
  const bytes = Buffer.from(value, 'base64');
  check(bytes.length <= maxBytes && bytes.toString('base64') === value);
  return bytes;
}
function pinnedKey(pem) {
  check(typeof pem === 'string' && pem.length <= 1024 && pem.startsWith('-----BEGIN PUBLIC KEY-----'));
  const key = createPublicKey(pem);
  const spec = key.asymmetricKeyDetails;
  check(key.asymmetricKeyType === 'rsa' && [3072, 4096].includes(spec?.modulusLength) && spec.publicExponent === 65537n);
  check(key.export({ type: 'spki', format: 'pem' }).trimEnd() === pem.replace(/\r\n/g, '\n').trimEnd());
  return key;
}

// Check signature on exact raw bytes before parsing the inner JSON. This
// helper also authenticates expired history (replay floor), not freshness.
export function verifyEnvelope(role, envelope, trust) {
  check(ROLES.includes(role) && record(trust) && Object.hasOwn(trust, role));
  fields(envelope, ['payload', 'signature']);
  const key = pinnedKey(trust[role]);
  const other = role === 'release' ? 'emergency' : 'release';
  // Each role requires canonical SPKI PEM. Do not let an unrelated
  // malformed release key prevent a valid emergency-key revocation.
  if (typeof trust[other] === 'string') {
    check(trust[other].replace(/\r\n/g, '\n').trimEnd() !== key.export({ type: 'spki', format: 'pem' }).trimEnd());
  }
  const bytes = decode(envelope.payload, MAX_PAYLOAD);
  const signature = decode(envelope.signature, 512);
  check(signature.length * 8 === key.asymmetricKeyDetails.modulusLength);
  check(verify('sha256', bytes, { key, padding: constants.RSA_PKCS1_PADDING }, signature));
  return validatePayload(role, parseStrictJson(bytes, MAX_PAYLOAD));
}

// Match only metadata returned by the fixed GitHub by-tag endpoint. Never
// carry URLs, bodies or other untrusted GitHub fields into the local cache.
// This is not a verification of the downloaded ZIP (no ZIP is downloaded).
function assetProof(payload, release) {
  if (payload.action === 'clear') return null;
  check(record(release) && release.draft === false && release.prerelease === false);
  check(release.id === payload.releaseId && release.tag_name === 'v' + payload.version);
  check(Array.isArray(release.assets) && release.assets.length <= 1000);
  const matches = release.assets.filter(a => a?.name === ASSET);
  check(matches.length === 1);
  const { id, name, state, size, digest } = matches[0];
  check(id === payload.assetId && state === 'uploaded' && size === payload.bytes && digest === 'sha256:' + payload.sha256);
  return {
    id: release.id, tag_name: release.tag_name, draft: false, prerelease: false,
    assets: [{ id, name, state, size, digest }]
  };
}

function fresh(payload, now) {
  return positive(now) && millis(payload.issuedAt) <= now && now < millis(payload.expiresAt);
}

// The most recently accepted signed envelope in each role is its own
// high-water mark, retained even after expiry and after emergency clear.
// Never trust a separate 'verified' or 'blocked' flag read from disk.
function previous(cache, role, trust) {
  if (cache?.schema !== 1 || !Object.hasOwn(cache, role)) return null;
  const slot = cache[role];
  try {
    const payload = verifyEnvelope(role, slot.envelope, trust);
    const envelope = { ...slot.envelope };
    const conflict = evidence(role, slot.conflict, trust);
    const markers = {
      ...(conflict?.payload.sequence === payload.sequence && conflict.envelope.payload !== envelope.payload
        ? { conflict: conflict.envelope } : {}),
      ...(role === 'emergency' && slot.spent === true ? { spent: true } : {})
    };
    try {
      check(fresh(payload, slot.acceptedAt));
      const proof = assetProof(payload, slot.proof);
      return { payload, slot: { envelope, acceptedAt: slot.acceptedAt, proof, ...markers } };
    } catch {
      // A damaged receipt cannot activate anything. Keep the authenticated
      // replay floor until the same policy is verified again or superseded.
      return { payload, slot: { envelope, acceptedAt: 0, proof: null, ...markers } };
    }
  } catch {
    return null;
  }
}

function inspect(raw, { trust, cache, now = Date.now() }) {
  const doc = inspectDocument(raw);
  const result = { release: null, emergency: null, errors: [] };
  const next = { schema: 1 };
  for (const role of ROLES) {
    const prior = previous(cache, role, trust);
    if (prior) next[role] = prior.slot;
    if (!Object.hasOwn(doc, role)) continue;
    try {
      const payload = verifyEnvelope(role, doc[role], trust);
      if (prior) {
        const old = prior.payload;
        if (payload.sequence === old.sequence && doc[role].payload !== prior.slot.envelope.payload) {
          next[role] = { ...prior.slot, acceptedAt: 0, proof: null, conflict: { ...doc[role] } };
        }
        check(payload.sequence > old.sequence ||
          (payload.sequence === old.sequence && !prior.slot.conflict && !prior.slot.spent &&
           doc[role].payload === prior.slot.envelope.payload));
        // A clock rollback is not grounds for increasing restrictions.
        if (payload.action !== 'clear') check(now >= prior.slot.acceptedAt);
      }
      check(fresh(payload, now));
      result[role] = payload;
    } catch {
      // One bad/missing role must not erase or block the other role.
      result.errors.push(role);
    }
  }
  return { doc, result, next, now };
}

// Step 1: discover only signed, fresh, non-replayed versions to fetch.
export function readPolicy(raw, options = {}) {
  return inspect(raw, options).result;
}

// Step 2: call with the newest cache inside the writer lock. Recheck both
// signatures/sequences in case another process accepted a policy in between.
// Persist the result atomically; a clear never requires a Release to exist.
export function acceptPolicy(raw, { trust, cache, now = Date.now(), releases = {} } = {}) {
  const { doc, result, next } = inspect(raw, { trust, cache, now });
  for (const role of ROLES) {
    const payload = result[role];
    if (!payload) continue;
    try {
      const metadata = payload.action === 'clear' ? null : releases[payload.version];
      const proof = assetProof(payload, metadata);
      if (!next[role]?.acceptedAt || next[role].envelope.payload !== doc[role].payload) {
        next[role] = { envelope: doc[role], acceptedAt: now, proof };
      }
    } catch {
      // This independently valid higher instruction is authenticated history
      // even if its Release is unavailable. It cannot activate a notice or
      // restriction until its own fresh metadata has been checked.
      const prior = previous(next, role, trust);
      if (!prior || payload.sequence > prior.payload.sequence)
        next[role] = { envelope: doc[role], acceptedAt: 0, proof: null };
      result.errors.push(role);
    }
  }
  return { cache: next, errors: result.errors };
}

// Step 3: pure local decision. Recheck at use time, including on HTTP 304.
// No implicit fallback from an invalid/expired restriction to a new block.
export function evaluatePolicy({ trust, cache, now = Date.now(), currentVersion } = {}) {
  const none = { level: 'none', version: null, scope: null, minSupported: null, summary: '', blocked: false };
  if (!isVersion(currentVersion) || !positive(now)) return none;
  for (const role of ['emergency', 'release']) {
    const entry = previous(cache, role, trust);
    if (!entry?.slot.acceptedAt || entry.slot.conflict || entry.slot.spent || now < entry.slot.acceptedAt || !fresh(entry.payload, now)) continue;
    const p = entry.payload;
    if (p.action === 'restrict' && compareVersions(currentVersion, p.affectedFrom) >= 0 &&
        compareVersions(currentVersion, p.minSupported) < 0) {
      return {
        level: 'mandatory', version: p.version, scope: p.scope, minSupported: p.minSupported,
        summary: p.summary, blocked: ENFORCE_RESTRICTIONS
      };
    }
    if (p.action === 'notice') {
      if (compareVersions(currentVersion, p.version) >= 0) return { ...none, version: p.version };
      return { ...none, level: p.notice, version: p.version, summary: p.summary };
    }
  }
  return none;
}

// Independently authenticated history. Stored proofs/displays may be lost,
// but one intact signature is enough to retain a replay floor, never enough
// to create a recommendation without acceptance evidence.
function evidence(role, envelope, trust) {
  try {
    const payload = verifyEnvelope(role, envelope, trust);
    return { payload, envelope: { ...envelope } };
  } catch { return null; }
}

function compareEvidence(role, candidates, trust) {
  let selected = null, conflict = null;
  for (const e of candidates) {
    const item = evidence(role, e, trust);
    if (!item) continue;
    if (!selected || item.payload.sequence > selected.payload.sequence) {
      selected = item;
      conflict = null;
    } else if (item.payload.sequence === selected.payload.sequence && item.envelope.payload !== selected.envelope.payload) {
      conflict = item.envelope;
    }
  }
  return { selected, conflict };
}

function readDocument(encoded) {
  try {
    return inspectDocument(decode(encoded, 16384));
  } catch { return null; }
}

function inspectDocument(raw) {
  const doc = parseStrictJson(raw, 16384);
  check(record(doc) && doc.schema === 1 && ROLES.some(r => Object.hasOwn(doc, r)));
  check(Object.keys(doc).every(k => k === 'schema' || ROLES.includes(k)));
  return doc;
}

export function cachedDocumentUsable(state, trust) {
  const doc = readDocument(state?.document);
  return !!doc && ROLES.every(role =>
    !Object.hasOwn(doc, role) || !!evidence(role, doc[role], trust));
}

export function reconcilePolicy({ trust, cache, document, history } = {}) {
  const histories = Array.isArray(history) ? history : [history];
  const data = typeof document === 'string' ? readDocument(document) : null;
  const next = { schema: 1 };
  const floor = { schema: 1 };
  for (const role of ROLES) {
    const primary = previous(cache, role, trust);
    const sources = [
      primary?.slot.envelope, primary?.slot.conflict, data?.[role],
      ...histories.flatMap(item => [item?.[role]?.envelope, item?.[role]?.conflict])
    ];
    const { selected, conflict } = compareEvidence(role, sources, trust);
    if (!selected) continue;
    const { envelope } = selected;
    const same = primary?.slot.envelope.payload === envelope.payload;
    const spent = role === 'emergency' && (
      (same && primary?.slot.spent === true) ||
      histories.some(item => item?.[role]?.envelope?.payload === envelope.payload &&
       item[role].envelope.signature === envelope.signature && item[role].spent === true)
    );
    const validPrimary = same && !conflict && !spent;
    next[role] = {
      envelope, acceptedAt: validPrimary ? primary.slot.acceptedAt : 0,
      proof: validPrimary ? primary.slot.proof : null,
      ...(conflict ? { conflict } : {}), ...(spent ? { spent: true } : {})
    };
    floor[role] = {
      envelope, ...(conflict ? { conflict } : {}), ...(spent ? { spent: true } : {})
    };
  }
  return { cache: next, floor };
}

// A consumed expiration belongs to the exact signed restriction payload.
// Use only authenticated data as the input to this defensive tombstone.
export function emergencyObservation(cache, trust) {
  const emergency = previous(cache, 'emergency', trust);
  if (emergency?.payload.action !== 'restrict' || emergency.slot.conflict) return null;
  return {
    identity: createHash('sha256').update(emergency.slot.envelope.payload, 'ascii').digest('hex'),
    expiresAt: millis(emergency.payload.expiresAt), spent: emergency.slot.spent === true
  };
}
