// Shared API for the installed runtime and the authenticated, same-origin editor.
// status() and readGate() are local only. The renderer never touches the network.
import { compareVersions, evaluatePolicy, isVersion, verifyEnvelope, emergencyObservation } from './policy.mjs';
import { fetchUpdates, repository, usesPolicy } from './github.mjs';
import { readProduct, readState, readStateForCheck, saveState, withLock } from './storage.mjs';

const day = 86400000, interval = day / 4, burst = 10000;
const allowNativeRestrictions = true;

function clockReversed(state, now) {
  return state.clockRecovery === true || !Number.isSafeInteger(now) || now <= 0;
}
function decision(config, state, now) {
  const p = evaluatePolicy({ trust: config.trust, cache: state.policy, now, currentVersion: config.version });
  if (!usesPolicy(config)) {
    const version = state.latest || null;
    const level = version && compareVersions(config.version, version) < 0 ? 'normal' : 'none';
    return { version, level, scope: null, minSupported: null, summary: '', blocked: false };
  }
  if (p.level === 'mandatory') {
    // A failed check must not strand an offline launch behind an older pause.
    // Keep the signed floor intact for replay protection and download checks.
    const confirmed = !state.error && state.checkedAt === state.attemptedAt &&
      state.checkedAt > 0 && now >= state.checkedAt && now - state.checkedAt < interval &&
      Array.isArray(state.confirmed) && state.confirmed.includes('emergency');
    if (!(allowNativeRestrictions && p.blocked && confirmed))
      return { ...p, level: 'important', blocked: false };
  }
  return p;
}

// Do not trust a disk boolean. Never let a missing cache or a bad key block
// restoration or the user's ordinary application.
export function readGate(root, { strictStorage = false } = {}) {
  if (allowNativeRestrictions) {
    // The native verifier must distinguish inaccessible storage from its
    // affirmative conclusion that cached data does not authorize a restriction.
    const strictConfig = strictStorage ? readProduct(root) : null;
    try {
      const config = strictConfig ?? readProduct(root), state = readState(root), now = Date.now();
      if (!clockReversed(state, now)) {
        const view = decision(config, state, now);
        if (view.blocked && view.level === 'mandatory') {
          if (!strictStorage) return { blocked: true, scope: view.scope };
          const observed = emergencyObservation(state.policy, config.trust);
          return { blocked: true, scope: view.scope, identity: observed.identity,
            until: Math.min(observed.expiresAt, state.checkedAt + interval) };
        }
      }
    } catch (error) {
      if (strictStorage && typeof error?.syscall === 'string') throw error;
      // Untrusted, malformed or expired data cannot impose a restriction.
    }
  }
  return { blocked: false, scope: null };
}

function keyFor(view) {
  return [view.version, view.level, view.scope || '-', view.minSupported || '-'].join(':');
}

function snapshot(config, state, now, checking, error = null) {
  const reversed = clockReversed(state, now);
  const view = !reversed && !state.recoveryRequired && config ? decision(config, state, now) :
    { version: null, level: 'none', blocked: false, summary: '', scope: null, minSupported: null };
  return {
    ...view, currentVersion: config?.version || null, build: config?.build || null,
    automatic: state.automatic, checkedAt: state.checkedAt || 0, checking,
    error: error || (reversed ? 'clock' : state.recoveryRequired ? 'policy' : state.error || null),
    recoveryRequired: !!state.recoveryRequired, clockRecovery: !!state.clockRecovery,
    retryAt: (state.retryAt || 0) > now ? state.retryAt : 0,
    skipped: view.level === 'normal' && state.skip === view.version,
    snoozeUntil: view.level !== 'mandatory' && state.later === keyFor(view) && state.snoozeUntil > now
      ? state.snoozeUntil : 0,
    url: view.version ? 'https://github.com/' + repository + '/releases/tag/v' + view.version : null
  };
}

export function createUpdateService(root, { now = Date.now } = {}) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let running = null;
  function current(checking = false, error = null) {
    let config;
    try {
      config = readProduct(root);
      const at = now();
      return snapshot(config, readState(root, { config, now: at }), at, checking, error);
    } catch {
      return snapshot(config, { automatic: false }, now(), false, 'storage');
    }
  }
  const locked = (task, repair = false) => withLock(root, 'state', signal, () => {
    const config = readProduct(root), at = now();
    const state = (repair ? readStateForCheck : readState)(root, { config, now: at });
    return task(config, state, at);
  });
  const failed = error => current(false, error.kind === 'busy' ? 'busy' : 'storage');

  function check({ manual = false } = {}) {
    if (signal.aborted) return Promise.resolve(current(false, 'unavailable'));
    if (running) return running;
    running = locked(async (config, state, start) => {
      const old = snapshot(config, state, start, false);
      const age = start - (state.attemptedAt || 0);
      if (!Number.isSafeInteger(start) || start <= 0 || old.retryAt ||
          (manual !== true && (!state.automatic || state.recoveryRequired)) ||
          (state.attemptedAt && age >= 0 && age < (manual === true ? burst : interval))) return old;

      // One writer for the whole bounded check. Never shares media/launch locks.
      const deadline = AbortSignal.timeout(5000);
      const combined = AbortSignal.any([deadline, signal]);
      const result = await fetchUpdates(config, state, { now, signal: combined });
      const end = now();
      if (signal.aborted) return old;
      if (!Number.isSafeInteger(end) || end <= 0) return { ...old, error: 'clock' };
      if (end < start) {
        // A moving wall clock cannot create new authority. An independently
        // signed, accepted emergency clear may still remove an old one.
        const next = { ...state, policy: { ...state.policy },
          clockRecovery: true, attemptedAt: 0, checkedAt: 0, retryAt: 0 };
        try {
          const entry = result.policy?.emergency;
          if (result.confirmed?.includes('emergency') &&
              verifyEnvelope('emergency', entry?.envelope, config.trust).action === 'clear')
            next.policy.emergency = entry;
        } catch {}
        await saveState(root, next, { config, now: end });
        return current(false, 'clock');
      }
      const next = { ...state, error: null, retryAt: 0, confirmed: [], ...result, attemptedAt: end };
      if (!next.error || next.confirmed.length) next.checkedAt = end;
      if (state.clockRecovery && (usesPolicy(config) ? next.confirmed.length > 0 : !next.error))
        next.clockRecovery = false;
      if (state.recoveryRequired && manual === true &&
          ['release', 'emergency'].every(role => !config.trust[role] || next.confirmed.includes(role)))
        next.recoveryRequired = false;
      await saveState(root, next, { config, now: end });
      // Read the committed, reconciled decision, not the parser's candidate.
      return current(false);
    }, manual === true).catch(failed).finally(() => { running = null; });
    return running;
  }

  async function action(input) {
    return locked(async (config, state, at) => {
      const view = snapshot(config, state, at, false);
      if (input?.action === 'auto' && typeof input.enabled === 'boolean') {
        state.automatic = input.enabled;
      } else {
        if (!isVersion(input?.version) || input.version !== view.version ||
            !['normal', 'important'].includes(view.level)) return { ...view, error: 'invalid' };
        if (input.action === 'skip' && view.level === 'normal') {
          state.skip = view.version;
          delete state.later;
          delete state.snoozeUntil;
        } else if (input.action === 'later') {
          state.later = keyFor(view);
          state.snoozeUntil = at + day;
          delete state.skip;
          delete state.notified;
          delete state.notifiedAt;
        } else return { ...view, error: 'invalid' };
      }
      await saveState(root, state, { config, now: at });
      return current(!!running);
    }, input?.action === 'auto').catch(failed);
  }

  // Claim before posting, so launches in different windows cannot both remind.
  async function takeNotice({ mandatoryOnly = false, presented = null } = {}) {
    return locked(async (config, state, at) => {
      const view = snapshot(config, state, at, false);
      if (mandatoryOnly && !view.blocked) return null;
      if (presented && view.blocked && emergencyObservation(state.policy, config.trust)?.identity === presented)
        return null;
      const confirmed = state.checkedAt === state.attemptedAt &&
        Array.isArray(state.confirmed) && state.confirmed.includes(view.scope ? 'emergency' : 'release');
      if (!view.automatic || (usesPolicy(config) ? !confirmed : !!view.error) || view.level === 'none' ||
          view.skipped || view.snoozeUntil ||
          !view.checkedAt || at - view.checkedAt >= interval) return null;
      const key = keyFor(view);
      if (state.notified === key && (view.level === 'normal' || at - state.notifiedAt < day)) return null;
      state.notified = key;
      state.notifiedAt = at;
      await saveState(root, state, { config, now: at });
      return { version: view.version, level: view.level, scope: view.scope, blocked: view.blocked };
    }).catch(() => null);
  }

  return {
    status: async () => current(!!running), check, action, takeNotice,
    close: () => lifetime.abort()
  };
}
