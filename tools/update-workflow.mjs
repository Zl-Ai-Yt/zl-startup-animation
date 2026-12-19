// Session-local transfer state. Disk tickets, file names, URLs, command lines and process
// IDs never cross the editor boundary. A new session never inherits permission to install.
import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { getDownloadOffer, downloadUpdate, discardDownload, downloadStagingStatus, downloadStagingFolder } from '../extension/update/download.mjs';
import { compareVersions, isVersion } from '../extension/update/policy.mjs';
import { checkUpdateLocation } from '../extension/update/transaction.mjs';
import { fail } from './server/errors.mjs';

const failures = new Set([
  'TIMEOUT', 'UPDATE_OFFLINE', 'UPDATE_CHANGED', 'UPDATE_INTEGRITY', 'UPDATE_STORAGE', 'UPDATE_STAGING_RETAINED',
  'TX_BUSY', 'TX_UNSUPPORTED', 'TX_INVALID', 'TX_VERIFY', 'TX_IO', 'TX_RECOVERY', 'TX_LOCATION_UNSAFE', 'TX_LOCATION_CHECK', 'TX_MANUAL'
]);
function safeFailure(error) {
  if (['ENOSPC', 'EDQUOT'].includes(error?.code)) return 'DISK_FULL';
  return failures.has(error?.code) ? error.code : 'UPDATE_UNAVAILABLE';
}

async function launchPlain(root) {
  // Only this installation's ordinary launcher; never a shell command supplied by a page.
  const host = join(root, 'extension', 'startup-host.exe');
  for (const file of [root, join(root, 'extension'), host]) {
    const st = await lstat(file);
    if (st.isSymbolicLink() || (file === host ? !st.isFile() || st.nlink !== 1 : !st.isDirectory()))
      throw new Error('Invalid launcher.');
  }
  await new Promise((resolve, reject) => {
    const proc = spawn(host, ['--plain'], { cwd: root, stdio: 'ignore', shell: false, windowsHide: true });
    proc.once('error', reject);
    proc.once('exit', code => code === 0 ? resolve() : reject(new Error('Launcher failed.')));
  });
}

const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
function validate(body) {
  const action = body?.action;
  if (body && Object.hasOwn(body, 'action')) {
    const count = Object.keys(body).length;
    if (['open', 'plain', 'close', 'staging'].includes(action) && count === 1) return;
    if (Object.hasOwn(body, 'id') && hex(body.id)) {
      if (['download', 'cancel', 'pause', 'resume'].includes(action) && count === 2) return;
      if (action === 'apply' && count === 3 && Object.hasOwn(body, 'confirmed') && body.confirmed === true) return;
    }
  }
  fail('更新操作参数无效。');
}
function changed() {
  fail('更新任务已变化，请重新确认版本和操作。', 409, 'UPDATE_CHANGED');
}

export function createUpdateWorkflow(root, { nativeOffer, onOpen, canApply } = {}) {
  const plain = hex(nativeOffer);
  // A network replay from a previous window or from before a cancellation
  // must not restart a download, even while the signed offer is unchanged.
  let secret = randomBytes(32);
  const consent = item => createHmac('sha256', secret).update(item.id).digest('hex');
  let opened = !onOpen, closing = false, busy = false, closeRequested = false, current = { phase: 'idle' };
  const receipts = new Map();
  let inspecting, observed = null, observedAt = 0;
  function record(id, outcome, failure) {
    receipts.delete(id);
    receipts.set(id, { id, outcome, ...(failure ? { failure } : {}) });
    if (receipts.size > 32) receipts.delete(receipts.keys().next().value);
  }
  async function transactionState({ fresh = false } = {}) {
    if (inspecting) return inspecting;
    if (!fresh && observed && Date.now() - observedAt < 1000) return observed;
    inspecting = (async () => {
      try {
        const { inspectTransaction } = await import('../extension/update/transaction.mjs');
        const { status } = await inspectTransaction(root);
        return ['idle', 'busy', 'recovery'].includes(status) ? status : 'unknown';
      } catch (error) {
        return error?.code === 'TX_UNSUPPORTED' ? 'unsupported' : 'unknown';
      }
    })();
    try { return observed = await inspecting; }
    finally { observedAt = Date.now(); inspecting = null; }
  }
  function held(state) { return !['idle', 'unsupported'].includes(state); }
  // Bind the view to the same signed version AND scope. A newer cache received
  // between status and a click must not silently change what gets installed.
  function offer(state) {
    try {
      if (!isVersion(state.currentVersion) || !isVersion(state.version) ||
          compareVersions(state.version, state.currentVersion) <= 0) return null;
      const item = getDownloadOffer(root);
      if (item && hex(item.id) && item.version === state.version && item.kind === state.level &&
          ['normal', 'important', 'mandatory'].includes(item.kind) &&
          (item.scope ?? null) === (state.scope ?? null) &&
          (item.kind !== 'mandatory' || (state.blocked && ['scene', 'enhancement'].includes(item.scope))) &&
          Number.isSafeInteger(item.size) && item.size > 0) return item;
    } catch { /* leave the fixed manual download route available */ }
    return null;
  }
  function view(state, transaction = observed ?? 'unknown', attempt) {
    const item = offer(state);
    const { phase, id, received, size, version, failure } = current;
    let locationFailure = null;
    if (item && !held(transaction) && ['idle', 'failed', 'cancelled', 'paused', 'ready'].includes(phase)) {
      try { checkUpdateLocation(root); }
      catch (error) { locationFailure = safeFailure(error); }
    }
    let staging = null;
    if (!held(transaction) && ['idle', 'failed', 'cancelled', 'paused'].includes(phase)) {
      staging = downloadStagingStatus(root, item?.size ?? 0);
    }
    return {
      phase, id, received, size, version, failure, plain, staging, reused: phase === 'ready' && current.reused === true,
      locationFailure, offer: item && !locationFailure ? consent(item) : null, availableBytes: item?.size ?? null,
      stale: !!id && item?.id !== current.offer, transaction,
      receipt: attempt ? receipts.get(attempt) ?? null : null
    };
  }
  function transition(phase) {
    current.phase = phase;
    current.id = randomBytes(32).toString('hex');
  }
  async function discard(transfer) {
    if (transfer.ticket) {
      const ticket = transfer.ticket;
      transfer.ticket = null;
      await discardDownload(root, ticket).catch(() => {});
    }
  }
  function start(item) {
    secret = randomBytes(32);
    const controller = new AbortController();
    const transfer = current = { controller, offer: item.id, version: item.version, received: 0, size: item.size };
    transition('downloading');
    const { signal } = controller;
    transfer.task = (async () => {
      try {
        // Includes explicit download, resume and the signed native startup offer.
        checkUpdateLocation(root);
        const result = await downloadUpdate(root, {
          signal, offer: item.id,
          onProgress({ received, total }) {
            if (!signal.aborted && Number.isSafeInteger(received) && received >= transfer.received &&
                received <= total && total === item.size) transfer.received = received;
          }
        });
        if (typeof result?.ticket !== 'string' || !/^[0-9a-f]{32}$/.test(result.ticket))
          throw { code: 'UPDATE_INTEGRITY' };
        transfer.ticket = result.ticket;
        if (signal.aborted || closing) return await discard(transfer);
        if (result.size !== item.size || result.version !== item.version || getDownloadOffer(root)?.id !== item.id)
          throw { code: 'UPDATE_CHANGED' };
        transfer.reused = result.reused === true;
        transfer.received = item.size;
        // Only a verified ticket produces an install nonce. Download consent
        // does not double as installation consent, even for a mandatory notice.
        transition('ready');
      } catch (error) {
        await discard(transfer);
        if (!signal.aborted && !closing) current = { phase: 'failed', failure: safeFailure(error) };
      }
    })();
  }
  async function stop() {
    const transfer = current;
    transfer.controller?.abort();
    await transfer.task;
    await discard(transfer);
  }
  async function command(body, state, transaction) {
    validate(body);
    transaction ??= await transactionState();
    const { action, id } = body;
    // Close settings gracefully when it is blocking another confirmed update.
    // Never close it in the middle of an in-flight handoff or media save.
    if (action === 'close') {
      if (!busy && !closing && (held(transaction) || locked()) && canApply?.()) closeRequested = true;
      else fail('请先完成并保存素材操作，再关闭窗口。', 409, 'EDITOR_BUSY');
      return;
    }
    // A replay must not replace a previously recorded outcome, especially an ACK.
    if (action === 'apply' && receipts.has(id)) changed();
    if (busy || closing || locked() || (action !== 'open' && !opened)) {
      // A different operation may have invalidated our ready view. Reuse
      // cannot race that operation, and a retained READY ticket gets a new ID
      // on a definitive refusal below.
      if (action === 'apply') {
        if (current.phase === 'ready' && current.id === id) transition('ready');
        record(id, 'refused', 'UPDATE_CHANGED');
      }
      changed();
    }
    if (action === 'apply') record(id, 'pending');
    busy = true;
    try {
      if (action === 'open') {
        if (opened) return;
        // The trusted launcher supplied the exact offer in argv after native Yes.
        // Query parameters, status reads, refreshes and duplicate opens cannot authorize a download.
        await onOpen();
        if (closing) changed();
        opened = true;
        if (plain) {
          const item = offer(state);
          if (held(transaction)) return;
          if (item?.kind === 'mandatory' && item.id === nativeOffer) start(item);
          else current = { phase: 'failed', failure: 'UPDATE_CHANGED' };
        }
        return;
      }
      if (held(transaction)) fail('本机更新状态未释放，请先保存并关闭此窗口。', 409, 'TX_LOCKED');
      if (action === 'staging') {
        if (!['idle', 'failed', 'cancelled', 'paused'].includes(current.phase)) changed();
        try {
          const folder = downloadStagingFolder(root);
          const systemRoot = process.env.SystemRoot;
          if (typeof systemRoot !== 'string' || !/^[A-Za-z]:\\Windows$/i.test(systemRoot))
            throw Error('Invalid Windows root.');
          const explorer = join(systemRoot, 'explorer.exe');
          for (const file of [systemRoot, explorer]) {
            const st = await lstat(file);
            if (st.isSymbolicLink() || (file === explorer ? !st.isFile() : !st.isDirectory()))
              throw Error('Invalid Explorer.');
          }
          await new Promise((resolve, reject) => {
            const child = spawn(explorer, [folder], { cwd:systemRoot, stdio:'ignore', shell:false, windowsHide:false });
            child.once('error', reject);
            child.once('spawn', () => { child.unref(); resolve(); });
          });
        } catch { fail('无法打开暂存文件夹。请按 README 定位，不要清理不认识的文件。', 503, 'UPDATE_STORAGE'); }
        return;
      }
      if (action === 'plain') {
        if (!plain) changed();
        try { await launchPlain(root); }
        catch { fail('无法唤起原版，请从 Windows 开始菜单打开 ChatGPT。', 503, 'PLAIN_FAILED'); }
        return;
      }
      if (action === 'download') {
        const item = offer(state);
        if (!['idle', 'cancelled', 'failed'].includes(current.phase) || !item || consent(item) !== id || state.checking) changed();
        start(item);
        return;
      }
      if (!current.id || id !== current.id) changed();
      if (action === 'cancel' || action === 'pause') {
        if (action === 'pause' ? current.phase !== 'downloading' :
            !['downloading', 'paused', 'ready'].includes(current.phase)) changed();
        await stop();
        if (action === 'pause') transition('paused');
        else current = { phase: 'cancelled' };
        return;
      }
      const item = offer(state);
      if (item?.id !== current.offer || state.checking) changed();
      if (action === 'resume' && current.phase === 'paused') {
        start(item);
        return;
      }
      if (action !== 'apply' || current.phase !== 'ready' || !current.ticket) changed();
      if (!canApply?.()) {
        transition('ready');
        fail('请等素材操作结束后再更新。', 409, 'EDITOR_BUSY');
      }
      // Close the write gate before the first await. The helper revalidates
      // the staged archive and must wait for this process and other owners.
      transition('applying');
      try {
        const { launchTransaction } = await import('../extension/update/transaction.mjs');
        if (closing || offer(state)?.id !== current.offer) throw { code: 'UPDATE_CHANGED' };
        const started = await launchTransaction(root, {
          ticket: current.ticket, confirmed: true, waitPids: [process.pid]
        });
        if (started !== true) throw { code: 'TX_UNCERTAIN' };
        record(id, 'accepted');
        current = { phase: 'handoff', version: item.version };
      } catch (error) {
        if (error?.code === 'TX_UNCERTAIN') {
          // We might already have handed the writer this ticket. Do not
          // discard it or invite another attempt until an operator verifies.
          current = { phase: 'unconfirmed', version: item.version };
          return;
        }
        await discard(current);
        const failure = safeFailure(error);
        record(id, 'refused', failure);
        current = { phase: 'failed', failure };
      }
    } catch (error) {
      if (action === 'apply') {
        if (current.phase === 'ready' && current.id === id) transition('ready');
        record(id, 'refused', error?.code === 'EDITOR_BUSY' ? 'EDITOR_BUSY' :
          error?.code === 'TX_LOCKED' ? 'TX_BUSY' : 'UPDATE_CHANGED');
      }
      throw error;
    } finally {
      busy = false;
    }
  }
  function locked() { return closeRequested || ['applying', 'handoff', 'unconfirmed'].includes(current.phase); }
  async function close() {
    closing = true;
    if (!['applying', 'handoff', 'unconfirmed'].includes(current.phase)) await stop();
  }
  return { command, view, close, locked, held, transactionState,
    shouldClose: () => closeRequested || current.phase === 'handoff' };
}
