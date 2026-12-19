// No caller-provided URLs. Never send cookies, a local token, a path or device identifiers.
import { request } from 'node:https';
import { isVersion, parseStrictJson, readPolicy, acceptPolicy, verifyEnvelope, cachedDocumentUsable } from './policy.mjs';

export const repository = 'Zl-Ai-Yt/zl-startup-animation';
const api = '/repos/' + repository;
const releaseName = 'ZL-Prelude-Windows.zip';
const maxResponse = 512 * 1024;
const maxPolicy = 16 * 1024;
const maxBackoff = 6 * 60 * 60 * 1000;

function failure(kind, retryAt = 0) {
  return Object.assign(new Error('Update check unavailable.'), { kind, retryAt });
}

export function validETag(value) {
  return typeof value === 'string' && /^(?:W\/)?"[!#-~]{1,150}"$/.test(value);
}

function backoff(headers, now) {
  const value = headers['retry-after'];
  const retry = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  const reset = Number(headers['x-ratelimit-reset']) * 1000;
  const wait = Math.max(60000, ...[retry, reset].filter(Number.isFinite).map(at => at - now));
  return now + Math.trunc(Math.min(maxBackoff, wait));
}

function get(path, { now, signal, etag }) {
  const policy = path === '/contents/stable.json?ref=updates';
  const headers = {
    'User-Agent': 'ZL-Prelude-Windows',
    Accept: policy ? 'application/vnd.github.raw+json' : 'application/vnd.github+json'
  };
  if (validETag(etag)) headers['If-None-Match'] = etag;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: 'api.github.com', protocol: 'https:', port: 443, path: api + path,
      headers, signal, rejectUnauthorized: true, agent: false, maxHeaderSize: 16384
    }, response => {
      const status = response.statusCode, h = response.headers;
      const cap = policy ? maxPolicy : maxResponse;
      response.on('error', () => reject(failure('network')));
      if (status === 304 && headers['If-None-Match']) {
        resolve({ unchanged: true, etag: h.etag });
        response.destroy();
        return;
      }
      if (status !== 200 || Number(h['content-length']) > cap) {
        if (status === 429 || status === 403 || h['retry-after'])
          reject(failure('rate', backoff(h, now())));
        else reject(failure(status === 404 ? 'unavailable' : status >= 500 ? 'network' : 'invalid'));
        response.destroy();
        return;
      }
      let size = 0;
      const chunks = [];
      response.on('data', chunk => {
        if ((size += chunk.length) > cap) {
          reject(failure('invalid'));
          response.destroy();
        } else chunks.push(chunk);
      });
      response.once('end', () => {
        if (!response.complete || !size) return reject(failure('invalid'));
        resolve({ raw: Buffer.concat(chunks), etag: validETag(h.etag) ? h.etag : null });
      });
    });
    req.once('error', () => reject(failure('network')));
    req.end();
  });
}

function release(raw, expected) {
  const data = parseStrictJson(raw, maxResponse);
  const version = data?.tag_name?.slice(1);
  if (!isVersion(version) || data.tag_name !== 'v' + version || (expected && version !== expected) ||
      data.draft !== false || data.prerelease !== false || !Array.isArray(data.assets))
    throw failure('invalid');
  const matches = data.assets.filter(a => a?.name === releaseName);
  if (matches.length !== 1 || matches[0].state !== 'uploaded' ||
      !Number.isSafeInteger(matches[0].size) || matches[0].size <= 0) throw failure('unavailable');
  return { version, data };
}

export function usesPolicy(config) {
  return config.trust.release !== null || config.trust.emergency !== null;
}

function sameETag(sent, received) {
  // An absent response ETag does not replace the validated request/cache pair.
  // Contradictory or malformed 304 metadata must be retried without a validator.
  return received === undefined || (validETag(received) &&
    sent.replace(/^W\//, '') === received.replace(/^W\//, ''));
}

function cachedPolicyBody(config, state) {
  if (state.recoveryRequired || state.clockRecovery || !validETag(state.policyETag) ||
      !cachedDocumentUsable(state, config.trust)) return null;
  const raw = Buffer.from(state.document, 'base64');
  const doc = parseStrictJson(raw, maxPolicy);
  // A valid signature alone cannot make an old cached body current. The
  // document must still agree with the newest reconciled evidence for each
  // role it contains. Omitted roles retain their floors in the policy cache.
  return ['release', 'emergency'].every(role => {
    if (!Object.hasOwn(doc, role)) return true;
    const current = state.policy?.[role];
    return !current?.conflict && current?.envelope?.payload === doc[role].payload &&
      current.envelope.signature === doc[role].signature;
  }) ? raw : null;
}

async function getCurrent(path, { now, signal, etag }) {
  const result = await get(path, { now, signal, etag });
  if (!result.unchanged || sameETag(etag, result.etag)) return result;
  return get(path, { now, signal }); // At most one unconditional retry.
}

// One bounded round, including at most two exact tag lookups. No redirect following.
// A 304 is *not* a signature renewal. Re-evaluate the cache on every status read.
export async function fetchUpdates(config, state, { signal, now, stopOnClear = false, conditional = true }) {
  const signed = usesPolicy(config);
  try {
    if (!signed) {
      const etag = conditional && !state.recoveryRequired && !state.clockRecovery && isVersion(state.latest)
        ? state.releaseETag : null;
      const result = await getCurrent('/releases/latest', { signal, now, etag });
      if (result.unchanged) return {};
      return { latest: release(result.raw).version, releaseETag: result.etag };
    }
    const cached = conditional ? cachedPolicyBody(config, state) : null;
    const result = await getCurrent('/contents/stable.json?ref=updates', {
      signal, now, etag: cached ? state.policyETag : null
    });
    const raw = result.unchanged ? cached : result.raw;
    const context = { trust: config.trust, cache: state.policy, now: now() };
    const verified = readPolicy(raw, context);
    // A clear needs no asset metadata. If the caller holds the old mandatory
    // offer, revoke it now rather than wait on an unrelated tag request.
    if (stopOnClear && verified.emergency?.action === 'clear') {
      const accepted = acceptPolicy(raw, { ...context, now: now() });
      if (!accepted.errors.includes('emergency')) return {
        confirmed: ['emergency'], policy: accepted.cache, policyETag: null,
        document: null, error: null, retryAt: 0
      };
    }
    const releases = Object.create(null);
    let problem = null;
    // Resolve emergencies first. A valid clear needs no attachment at all, even
    // if fetching an unrelated ordinary announcement times out or is rate-limited.
    for (const entry of [verified.emergency, verified.release]) {
      if (!entry || entry.action === 'clear' || releases[entry.version]) continue;
      if (!isVersion(entry.version)) throw failure('policy');
      try {
        const data = await get('/releases/tags/v' + entry.version, { signal, now });
        releases[entry.version] = release(data.raw, entry.version).data;
      } catch (error) {
        problem = error;
        if (signal.aborted || error.kind === 'rate') break;
      }
    }
    const accepted = acceptPolicy(raw, { ...context, now: now(), releases });
    // Independent trust slots: an expired (but legitimately signed) slot
    // retained for replay protection is not an error for a fresh other role.
    // Keep malformed/mismatched roles visible without silencing good notices.
    const confirmed = ['emergency', 'release'].filter(role => verified[role] && !accepted.errors.includes(role));
    const damaged = accepted.errors.some(role => {
      if (!confirmed.length) return true;
      try {
        const slot = parseStrictJson(raw, maxPolicy)[role];
        return Date.parse(verifyEnvelope(role, slot, config.trust).expiresAt) > now();
      } catch { return true; }
    });
    const error = problem ? problem.kind || 'invalid' : damaged ? 'policy' : null;
    return {
      confirmed, policy: accepted.cache, policyETag: error ? null : result.unchanged ? state.policyETag : result.etag,
      document: error ? null : raw.toString('base64'), error, retryAt: problem?.retryAt || 0
    };
  } catch (error) {
    return { error: error.kind || (signed ? 'policy' : 'invalid'), retryAt: error.retryAt || 0 };
  }
}
