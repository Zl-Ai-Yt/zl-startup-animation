// Only launch from our own installed copy. The child runs the OLD verified
// updater from a private, same-volume sibling, never code from the network.
import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
  realpathSync, renameSync, rmdirSync, statfsSync, writeFileSync
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluatePolicy, parseStrictJson } from './policy.mjs';
import { repository } from './github.mjs';
import { readState, withLock } from './storage.mjs';
import { isCompatibleUpgrade, verifyDownload, discardDownload, assertDownloadCurrent, assertDownloadAgainst } from './download.mjs';
import {
  MANIFEST, HASH, checkMembership, digest, membershipPin, parseManagedManifest, parseRuntimeZip, verifyRunnerClosure
} from './transaction-zip.mjs';

const moduleFile = fileURLToPath(import.meta.url);
const install = resolve(dirname(moduleFile),'..','..');
const host = 'extension/startup-host.exe';
const versionFile = 'product-version.json';
const pinFile = 'extension/update/transaction-zip.mjs';
export const runnerFiles = Object.freeze(['download.mjs','github.mjs','storage.mjs','policy.mjs',
  'transaction.mjs','transaction-zip.mjs','transaction-helper.mjs','transaction-win.ps1'].map(name => 'extension/update/' + name));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fileId = /^[0-9]{1,20}:[0-9]{1,20}$/;
const owned = new Map();
const err = code => Object.assign(new Error(code), { code });
function ensure(test, code = 'TX_INVALID') { if (!test) throw err(code); }
function normalized(error) {
  if (/^TX_(?:BUSY|UNSUPPORTED|INVALID|VERIFY|IO|LOCATION_UNSAFE|LOCATION_CHECK|MANUAL|RECOVERY|UNCERTAIN)$/.test(error?.code)) return error;
  return err(error?.kind === 'busy' || error?.code === 'EEXIST' ? 'TX_BUSY' : 'TX_IO');
}
function windows() {
  ensure(process.platform === 'win32' && process.arch === 'x64' &&
    Number(process.versions.node.split('.')[0]) >= 22, 'TX_UNSUPPORTED');
}
function identity(st) { return String(st.dev) + ':' + String(st.ino); }
function stat(path) {
  try { return lstatSync(path,{bigint:true}); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}
function directory(path) {
  const parent = dirname(path);
  if (parent !== path) directory(parent);
  const item = stat(path);
  ensure(item?.isDirectory() && !item.isSymbolicLink());
  return item;
}
function regular(path) {
  directory(dirname(path));
  const item = stat(path);
  ensure(!item || (item.isFile() && !item.isSymbolicLink() && item.nlink === 1n));
  return item;
}
function read(path, max = 16 * 1024 * 1024) {
  const before = regular(path);
  ensure(before && before.size > 0n && before.size <= BigInt(max));
  const fd = openSync(path, 'r');
  try {
    const data = Buffer.alloc(Number(before.size));
    const same = item => item?.isFile() && item.nlink === 1n && identity(item) === identity(before) &&
      item.size === before.size && item.mtimeNs === before.mtimeNs;
    ensure(same(fstatSync(fd,{bigint:true})));
    for (let n = 0; n < data.length;) {
      const count = readSync(fd,data,n,data.length-n,n);
      ensure(count > 0);
      n += count;
    }
    ensure(same(fstatSync(fd,{bigint:true})) && same(regular(path)));
    return data;
  } finally { closeSync(fd); }
}
function write(path, data) {
  directory(dirname(path));
  const fd = openSync(path,'wx',0o600);
  try {
    writeFileSync(fd,data);
    fsyncSync(fd);
    const info = fstatSync(fd,{bigint:true});
    ensure(info.isFile() && info.nlink === 1n && info.size === BigInt(data.length));
    owned.set(path,{id:identity(info),hash:digest(data)});
  } finally { closeSync(fd); }
  ensure(read(path).equals(data), 'TX_IO');
}
function newDir(path) {
  directory(dirname(path));
  mkdirSync(path,{ mode:0o700 });
  directory(path);
  return path;
}
function location(root) {
  ensure(typeof root === 'string' && /^[A-Za-z]:\\/.test(root) && root === resolve(root) &&
    dirname(root) !== root && !/[\u0000-\u001f:"<>|?*]/.test(root.slice(2)) &&
    !root.slice(3).split('\\').some(s => !s || /[ .]$/.test(s)));
  const current = directory(root);
  ensure(root.toUpperCase().length === root.length && realpathSync.native(root).toUpperCase() === root.toUpperCase());
  const hash = digest(root.toUpperCase());
  const home = join(dirname(root),'.zl-prelude-update-'+hash.slice(0,24));
  const lock = join(home, 'lock');
  return { root, home, lock, rootId:identity(current), fingerprint:digest(hash + ':' + identity(current)) };
}
function sameRoot(ctx) {
  ensure(location(ctx.root).fingerprint === ctx.fingerprint);
  for (const p of [ctx.home,ctx.lock]) ensure(directory(p).dev === directory(ctx.root).dev);
}
function cleanEnv() {
  const env = {};
  for (const [name,value] of Object.entries(process.env)) {
    if (!/^(?:NODE|ELECTRON|DOTNET|COMPLUS|__COMPAT_LAYER|PSMODULEPATH|COR_)/i.test(name)) env[name] = value;
  }
  return env;
}
// PowerShell is the local Windows adapter, never a command interpreter for
// package text. No runas, execution-policy changes, profile or PATH lookup.
function nativeArgs(ctx, mode, fields = {}) {
  windows();
  const sys = process.env.SystemRoot;
  ensure(typeof sys === 'string' && /^[A-Za-z]:\\Windows$/i.test(sys), 'TX_UNSUPPORTED');
  const cwd = join(sys,'System32','WindowsPowerShell','v1.0');
  directory(cwd);
  const exe = join(cwd,'powershell.exe');
  const script = ctx.completed
    ? join(ctx.completed,'runner','extension','update','transaction-win.ps1')
    : join(dirname(moduleFile),'transaction-win.ps1');
  ensure(stat(exe)?.isFile() && regular(script), 'TX_UNSUPPORTED');
  const prior = owned.get(join(ctx.lock,'runner','extension','update','transaction-win.ps1'));
  if (prior && install === join(ctx.lock,'runner')) {
    ensure(identity(regular(script)) === prior.id && digest(read(script)) === prior.hash,'TX_VERIFY');
  }
  const input = Buffer.from(JSON.stringify({
    root:ctx.root, home:ctx.home, rootId:ctx.rootId, worker:process.pid, fingerprint:ctx.fingerprint,
    transaction:ctx.transaction, writer:ctx.writer, ...fields
  })).toString('base64') + '\r\n';
  const args = ['-NoLogo','-NonInteractive','-NoProfile','-STA','-File',script,mode];
  const options = {cwd,windowsHide:true,shell:false,env:{...cleanEnv(),PSModulePath:join(cwd,'Modules')}};
  return {exe,args,options,input};
}
function native(ctx, mode, fields = {}) {
  const {exe,args,options,input} = nativeArgs(ctx,mode,fields);
  const result = spawnSync(exe,args,{
    ...options,input,maxBuffer:131072,encoding:'utf8',
    timeout:mode === 'location' ? 4500 : mode === 'wait' ? 600000 : mode === 'notice' ? 300000 : 60000
  });
  if (result.status === 9) throw err('TX_LOCATION_UNSAFE');
  if (result.status === 10) throw err('TX_LOCATION_CHECK');
  if (result.status === 11) throw err('TX_MANUAL');
  if (result.status === 7) throw err('TX_BUSY');
  if (result.status === 8 || (mode === 'prepare' && result.status !== 0)) throw err('TX_UNSUPPORTED');
  ensure(!result.error && result.status === 0,'TX_IO');
  const output = result.stdout.trim();
  if (mode === 'peek') {
    const writer = output.slice(13);
    ensure(output.startsWith('ZL-TX-WRITER ') && uuid.test(writer),'TX_RECOVERY');
    return writer;
  }
  ensure(output === 'ZL-TX-OK','TX_IO');
}

// Read only. Never reserve, create a workspace or authorize a subsequent mutation.
export function checkUpdateLocation(root) {
  try {
    windows();
    ensure(root === install);
    native(location(root),'location');
  } catch (error) {
    if (['TX_LOCATION_UNSAFE','TX_MANUAL','TX_UNSUPPORTED'].includes(error?.code)) throw error;
    throw err('TX_LOCATION_CHECK');
  }
}

// Native reserve serializes startup with the per-user installer lifecycle
// mutex and publishes the initialized marker before releasing it. A worker
// or recovery then observes the per-project Node mutex -> optional state
// mutex -> short native file lease; native code never takes either Node lock.
function owner(ctx) {
  const actual = read(join(ctx.lock,'owner'),36).toString('ascii');
  ensure(uuid.test(actual),'TX_RECOVERY');
  return actual;
}
function reserve(ctx) {
  ctx.transaction = randomUUID();
  ctx.writer = randomUUID();
  native(ctx,'reserve');
  sameRoot(ctx);
  ensure(owner(ctx) === ctx.transaction && native(ctx,'peek') === ctx.writer,'TX_RECOVERY');
}
function takeover(ctx) {
  ctx.transaction = owner(ctx);
  ctx.writer = native(ctx,'peek');
  const nextWriter = randomUUID();
  native(ctx,'takeover',{nextWriter});
  ctx.writer = nextWriter;
}
function manifestBytes(bytes) {
  const meta = parseManagedManifest(bytes);
  const files = new Map(meta.files.map(f => [f.path, f]));
  const hash = digest(bytes);
  files.set(MANIFEST, {path:MANIFEST, size:bytes.length, sha256:hash});
  return { meta, files, hash };
}
function checkedFile(path, entry) {
  const data = read(path, entry.size);
  ensure(data.length === entry.size && digest(data) === entry.sha256, 'TX_VERIFY');
  return data;
}
function installed(root, expected) {
  const result = manifestBytes(read(join(root,MANIFEST),160*1024));
  if (expected !== undefined) ensure(expected === result.hash, 'TX_VERIFY');
  checkMembership(result.meta);
  for (const f of result.files.values()) checkedFile(join(root,f.path),f);
  return result;
}
function product(bytes, version) {
  const object = parseStrictJson(bytes,16384);
  ensure(object?.product === 'ZL-Prelude-Windows' && object.repository === repository &&
    object.channel === 'stable' && object.version === version && object.build === 'release' &&
    Object.keys(object).length === 6 && object.trust && Object.keys(object.trust).length === 2 &&
    ['release','emergency'].every(role => typeof object.trust[role] === 'string' &&
      object.trust[role].startsWith('-----BEGIN PUBLIC KEY-----')) &&
    object.trust.release !== object.trust.emergency,'TX_VERIFY');
  return object;
}
function compareProducts(oldBytes, newBytes, before, after) {
  const a = product(oldBytes,before.meta.version), b = product(newBytes,after.meta.version);
  ensure(isCompatibleUpgrade(a.version,b.version) && a.trust.release === b.trust.release &&
    a.trust.emergency === b.trust.emergency, 'TX_VERIFY');
  // A new template, target app or branding source requires a new local setup.
  // Never rewrite the generated HTML, icon, user artwork, engine or shortcuts.
  for (const key of ['index.template.html','tools/setup-brand.mjs','extension/app-profile.json']) {
    ensure(before.files.get(key).sha256 === after.files.get(key).sha256, 'TX_UNSUPPORTED');
  }
}
function changes(before, after) {
  const names = new Set([...before.files.keys(),...after.files.keys()]);
  const aliases = new Set();
  const list = [];
  for (const path of names) {
    ensure(!aliases.has(path.toUpperCase()));
    aliases.add(path.toUpperCase());
    const old = before.files.get(path), next = after.files.get(path);
    if (old?.sha256 !== next?.sha256) list.push({ path, old, next });
  }
  // Publish the host and then the version markers last, still under lock.
  const priority = name => name === MANIFEST ? 3 : name === versionFile ? 2 : name === host ? 1 : 0;
  return list.sort((a,b) => priority(a.path)-priority(b.path));
}
function available(ctx, before, after) {
  const volume = statfsSync(ctx.home,{bigint:true});
  let needed = 32 * 1024 * 1024;
  for (const m of [before,after]) for (const f of m.files.values()) needed += (f.size + 8192) * 2;
  ensure(volume.bavail * volume.bsize >= BigInt(needed), 'TX_IO');
}
function onDiskState(root, path) {
  const file = join(root,path);
  const initial = regular(file);
  if (!initial) return null;
  const bytes = read(file);
  const final = regular(file);
  ensure(final && identity(initial) === identity(final) && initial.size === final.size &&
    initial.mtimeNs === final.mtimeNs,'TX_VERIFY');
  return {id:identity(final),hash:digest(bytes)};
}
function onDisk(root, path) { return onDiskState(root,path)?.hash ?? null; }
function matches(root, want, other) {
  for (const f of want.files.values()) checkedFile(join(root,f.path),f);
  for (const path of other.files.keys()) if (!want.files.has(path)) ensure(onDisk(root,path) === null);
}
function preflight(ctx, plan, swapped = false) {
  sameRoot(ctx);
  const paths = plan.map(f => {
    const want = (swapped ? f.next : f.old)?.sha256 ?? null;
    const disk = onDiskState(ctx.root,f.path);
    ensure((disk?.hash ?? null) === want,'TX_VERIFY');
    return {path:f.path,id:disk?.id ?? null,hash:want};
  });
  native(ctx,'preflight',{ paths,restoring:false });
}
function intentPath(ctx,path) { return join(ctx.lock,digest(path)+'.intent'); }
function readIntent(ctx,path,seal,previous,incoming) {
  const bytes = read(intentPath(ctx,path),2048);
  const info = parseStrictJson(bytes,2048);
  ensure(info?.schema === 2 && info.transaction === ctx.transaction && info.path === path &&
    info.plan === seal && uuid.test(info.token) && uuid.test(info.writer) &&
    info.old === previous && info.next === incoming && Object.keys(info).length === 10 &&
    (previous ? fileId.test(info.previous) : info.previous === null) &&
    (incoming ? fileId.test(info.staged) : info.staged === null));
  return {info,hash:digest(bytes)};
}
function verifyIntent(ctx,path,exists,previous,incoming,seal) {
  const spec = readIntent(ctx,path,seal,previous,incoming);
  const info = spec.info;
  if (exists) {
    const item = onDiskState(ctx.root,path);
    ensure(item?.id === info.staged && item.hash === info.next &&
      !regular(join(ctx.lock,info.token+'.new')),'TX_RECOVERY');
  }
  if (previous) {
    const file = join(ctx.lock,info.token+'.undo');
    const item = onDiskState(ctx.lock,info.token+'.undo');
    ensure(item?.id === info.previous && item.hash === info.old,'TX_RECOVERY');
    owned.set(file,item);
  }
  return spec;
}
// Forward move journal is durable BEFORE native code may detach the old
// file. A crash during either rename is recoverable using the original .undo.
// Rollback drives only the same intent, reuses .undo and creates no disk data.
function switchFile(ctx, path, existing, incoming, bytes, seal) {
  sameRoot(ctx);
  const current = onDiskState(ctx.root,path);
  ensure((current?.hash ?? null) === existing,'TX_VERIFY');
  const token = randomUUID();
  let staged = null;
  if (incoming) {
    ensure(digest(bytes) === incoming,'TX_VERIFY');
    const file = join(ctx.lock,token+'.new');
    write(file,bytes);
    staged = identity(regular(file));
  }
  const intent = Buffer.from(JSON.stringify({
    schema:2,transaction:ctx.transaction,writer:ctx.writer,plan:seal,path,token,
    staged,previous:current?.id ?? null,old:existing,next:incoming
  }));
  write(intentPath(ctx,path),intent);
  native(ctx,'change',{path,plan:seal,intent:digest(intent),present:!!existing,restoring:false});
  ensure(onDisk(ctx.root,path) === incoming,'TX_IO');
  verifyIntent(ctx,path,!!incoming,existing,incoming,seal);
}
function rollbackFile(ctx,path,here,old,next,seal) {
  sameRoot(ctx);
  const spec = verifyIntent(ctx,path,here !== null,old,next,seal);
  native(ctx,'change',{path,plan:seal,intent:spec.hash,present:here !== null,restoring:true});
  const restored = onDiskState(ctx.root,path);
  ensure(old ? (restored?.id === spec.info.previous && restored.hash === old) : restored === null,'TX_RECOVERY');
  if (here !== null) {
    const moved = onDiskState(ctx.lock,spec.info.token+'.reverted');
    ensure(moved?.id === spec.info.staged && moved.hash === next,'TX_RECOVERY');
    owned.set(join(ctx.lock,spec.info.token+'.reverted'),moved);
  }
}
function selfTest(ctx,target,seal) {
  const image = onDiskState(ctx.root,host);
  ensure(image?.hash === target.files.get(host).sha256,'TX_VERIFY');
  // The adapter checks again on an open deny-write/delete handle to prevent
  // switching the verified candidate between this check and CreateProcess.
  native(ctx,'selftest',{plan:seal,id:image.id,hash:image.hash,restoring:false});
}
function backup(ctx, before, after, entries) {
  const folder = newDir(join(ctx.lock,'original'));
  for (const f of before.files.values()) {
    write(join(folder,digest(f.path)), checkedFile(join(ctx.root,f.path),f));
  }
  write(join(ctx.lock,'next.json'),entries.get(MANIFEST));
  const journal = Buffer.from(JSON.stringify({
    schema:2, transaction:ctx.transaction, fingerprint:ctx.fingerprint, previous:before.hash, next:after.hash
  }));
  // This durable write-ahead plan covers *all* paths before the first switch.
  // Recovery classifies each file by hash; there is no lost per-file cursor.
  write(join(ctx.lock,'prepared'),journal);
  native(ctx,'seal',{ plan:digest(journal) });
  ensure(read(join(ctx.lock,'journal')).equals(journal), 'TX_IO');
  owned.set(join(ctx.lock,'journal'),{id:identity(regular(join(ctx.lock,'journal'))),hash:digest(journal)});
  return digest(journal);
}
function oldData(ctx,entry) {
  return checkedFile(join(ctx.lock,'original',digest(entry.path)),entry);
}
function recoverPlan(ctx, expected) {
  sameRoot(ctx);
  const journal = join(ctx.lock,'journal'), prepared = join(ctx.lock,'prepared');
  const first = regular(prepared), second = regular(journal);
  const before = manifestBytes(read(join(ctx.lock,'original',digest(MANIFEST)),160*1024));
  if (expected !== undefined) ensure(before.hash === expected,'TX_VERIFY');
  // A crash while the first plan is being written is *before* any switch.
  // Release only if the complete, original installation is still intact.
  if (!second && !readdirSync(ctx.lock).some(n => n.endsWith('.intent') ||
      n === 'committing' || n === 'committed')) {
    installed(ctx.root,before.hash);
    return 'restored';
  }
  const raw = read(first ? prepared : journal,4096);
  if (first && second) {
    // The adapter writes the second durable copy only after flushing the
    // first. Accept an empty/torn prefix, never a conflicting recovery plan.
    const copy = second.size === 0n ? Buffer.alloc(0) : read(journal,4096);
    ensure(raw.subarray(0,copy.length).equals(copy));
  }
  const plan = parseStrictJson(raw,4096);
  ensure(plan?.schema === 2 && plan.transaction === ctx.transaction && plan.fingerprint === ctx.fingerprint &&
    Object.keys(plan).length === 5 && HASH.test(plan.previous) && HASH.test(plan.next));
  const seal = digest(raw);
  const after = manifestBytes(read(join(ctx.lock,'next.json'),160*1024));
  ensure(before.hash === plan.previous && after.hash === plan.next &&
    isCompatibleUpgrade(before.meta.version,after.meta.version));
  checkMembership(before.meta,membershipPin(oldData(ctx,before.files.get(pinFile))));
  // Bind recovery to an executing version of the pinned updater, not just
  // a locally edited manifest. The original isolated copy is always valid.
  const updaterHash = digest(read(join(dirname(moduleFile),'transaction-zip.mjs')));
  ensure(updaterHash === before.files.get(pinFile).sha256 || updaterHash === after.files.get(pinFile).sha256);
  const marker = join(ctx.lock,'committed');
  if (regular(marker)) {
    ensure(read(marker,64).toString() === digest(raw));
    matches(ctx.root,after,before);
    return 'committed';
  }
  const planFiles = changes(before,after).reverse();
  // Never infer that an unknown file or an unexpected hash is ours. An
  // interrupted rollback can be repeated without consuming the backups.
  for (const f of before.files.values()) oldData(ctx,f);
  // A new external lock on the failed file must not prevent restoration of
  // other files. Do not touch foreign content, and retain the lock until the
  // complete original tree can be verified (including any untouched files).
  let blocked = false;
  for (const {path,old,next} of planFiles) {
    try {
      const here = onDisk(ctx.root,path);
      if (here === (old?.sha256 ?? null)) {
        // A path with the original bytes but a different external identity is
        // not our rollback. Its exact .undo stays available for reconciliation.
        if (old && regular(intentPath(ctx,path))) {
          const original = readIntent(ctx,path,seal,old.sha256,next?.sha256 ?? null).info.previous;
          ensure(onDiskState(ctx.root,path)?.id === original,'TX_RECOVERY');
        }
        continue;
      }
      ensure(here === (next?.sha256 ?? null) || (here === null && old));
      rollbackFile(ctx,path,here,old?.sha256 ?? null,next?.sha256 ?? null,seal);
    } catch { blocked = true; }
  }
  ensure(!blocked,'TX_RECOVERY');
  matches(ctx.root,before,after);
  return 'restored';
}
function finish(ctx, result) {
  sameRoot(ctx);
  // A delayed native child may still have been created by a worker that has
  // gone away. Retire its lease under FileShare.None before changing paths.
  // From this point no child using this transaction's former writer can
  // acquire authority, even if another update creates a new lock folder.
  const nextWriter = randomUUID();
  native(ctx,'retire',{nextWriter});
  const archive = 'finished-'+randomUUID();
  const done = join(ctx.home,archive);
  renameSync(ctx.lock,done);
  const completed = install === join(ctx.lock,'runner') ? {...ctx,completed:done} : ctx;
  if (result) {
    try { native(completed,'notice',{result}); } catch { /* No shell fallback. */ }
  }
  const items = [], dirs = new Set();
  for (const [file,{id,hash}] of owned) {
    const rel = relative(ctx.lock,file);
    if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) continue;
    const path = rel.replaceAll('\\','/');
    if (!path || path === 'owner' || path.endsWith('.lease')) continue;
    items.push({path,id,hash});
    for (let d = dirname(join(done,rel)); d !== done; d = dirname(d)) dirs.add(d);
  }
  // ADS and identity at cleanup are checked on the native held handle. JS
  // never deletes files based only on the main stream's digest.
  try { native(completed,'cleanup',{archive,items}); } catch { /* Preserve on ambiguity. */ }
  for (const path of [...dirs].sort((a,b) => b.length-a.length)) {
    try { directory(path); rmdirSync(path); } catch { /* Keep nonempty workspaces. */ }
  }
}
function confirmCopy(ctx,current) {
  const runner = join(ctx.lock,'runner');
  for (const name of runnerFiles) {
    const path = join(runner,name);
    checkedFile(path,current.files.get(name));
    owned.set(path,{id:identity(regular(path)),hash:current.files.get(name).sha256});
  }
}
// Revalidate against the ORIGINAL version and trust throughout the switch.
// Checking readProduct(root) after replacement would see the target version
// and silently suppress a restriction. Keep the writer mutex until commit.
function freezeProof(ctx,request,current,asset) {
  const config = product(checkedFile(join(ctx.root,versionFile),current.files.get(versionFile)),current.meta.version);
  const state = readState(ctx.root);
  const frozen = JSON.stringify(state);
  const started = Date.now();
  const proof = assertDownloadCurrent(ctx.root,request.ticket);
  ensure(['assetId','releaseId','size','version','sha256'].every(key => proof[key] === asset[key]),'TX_VERIFY');
  const options = { currentVersion:config.version, trust:config.trust, cache:state.policy };
  const initial = evaluatePolicy({...options,now:started});
  ensure(['normal','important','mandatory'].includes(initial.level) && initial.version === asset.version,'TX_VERIFY');
  let previous = Date.now();
  return () => {
    ensure(JSON.stringify(readState(ctx.root)) === frozen,'TX_VERIFY');
    const now = Date.now();
    ensure(now >= previous,'TX_VERIFY');
    previous = now;
    const live = evaluatePolicy({...options,now});
    const release = evaluatePolicy({...options,now,cache:{schema:1,release:state.policy?.release}});
    ensure(live.version === asset.version && live.level === initial.level &&
      (live.level !== 'mandatory' || live.blocked) && release.version === asset.version &&
      ['normal','important'].includes(release.level),'TX_VERIFY');
    const bound = assertDownloadAgainst(ctx.root,request.ticket,config);
    ensure(['assetId','releaseId','size','version','sha256'].every(key => bound[key] === asset[key]),'TX_VERIFY');
  };
}
async function transaction(ctx,request) {
  let result = 'failed', onlineReviewFailed = false;
  try {
    native(ctx,'wait',{ waitPids:request.waitPids });
    const current = installed(ctx.root,request.manifestHash);
    confirmCopy(ctx,current);
    const asset = await verifyDownload(ctx.root,request.ticket);
    ensure(asset.bytes.length === asset.size && digest(asset.bytes) === asset.sha256,'TX_VERIFY');
    const entries = parseRuntimeZip(asset.bytes);
    const target = manifestBytes(entries.get(MANIFEST));
    ensure(asset.version === target.meta.version,'TX_VERIFY');
    compareProducts(checkedFile(join(ctx.root,versionFile),current.files.get(versionFile)),
      entries.get(versionFile),current,target);
    const plan = changes(current,target);
    available(ctx,current,target);
    matches(ctx.root,current,target);
    preflight(ctx,plan);
    const seal = backup(ctx,current,target,entries);
    const fresh = await verifyDownload(ctx.root,request.ticket);
    ensure(['assetId','releaseId','size','version','sha256'].every(key => fresh[key] === asset[key]) &&
      fresh.bytes.equals(asset.bytes),'TX_VERIFY');
    preflight(ctx,plan);
    matches(ctx.root,current,target);
    // Lock order: short bootstrap/recovery entry -> worker transaction ->
    // shared state. No live fetch while files are changing.
    await withLock(ctx.root,'state',AbortSignal.timeout(12000),async () => {
      const recheck = freezeProof(ctx,request,current,asset);
      for (const {path,old,next} of plan) {
        recheck();
        switchFile(ctx,path,old?.sha256 ?? null,next?.sha256 ?? null,entries.get(path),seal);
      }
      matches(ctx.root,target,current);
      for (const {path,old,next} of plan) verifyIntent(ctx,path,!!next,old?.sha256 ?? null,next?.sha256 ?? null,seal);
      recheck();
      selfTest(ctx,target,seal);
      preflight(ctx,plan,true);
      matches(ctx.root,target,current);
      for (const {path,old,next} of plan) verifyIntent(ctx,path,!!next,old?.sha256 ?? null,next?.sha256 ?? null,seal);
      const marker = Buffer.from(seal);
      const source = join(ctx.lock,'committing'), destination = join(ctx.lock,'committed');
      write(source,marker);
      ensure(!regular(destination));
      recheck();
      // The fsynced marker becomes visible without a slow shell invocation
      // between the final policy check and the atomic commit point.
      renameSync(source,destination);
      ensure(read(destination,64).equals(marker),'TX_IO');
      owned.set(destination,{id:identity(regular(destination)),hash:digest(marker)});
    });
    result = 'committed';
  } catch (error) {
    onlineReviewFailed = error?.onlineReviewFailed === true;
    try {
      // A timed-out native operation may still exist. Turn over the writer
      // even on in-process rollback before deciding which files need repair.
      takeover(ctx);
      if (regular(join(ctx.lock,'journal')) || regular(join(ctx.lock,'prepared'))) result = recoverPlan(ctx,request.manifestHash);
      else result = 'failed'; // No operation is possible before publication of the plan.
    } catch { result = 'recovery'; }
  }
  if (result !== 'recovery') {
    let retained = false;
    try { retained = await discardDownload(ctx.root,request.ticket) === 'retained'; } catch { /* Stale ticket is not executable. */ }
    const reviewNotice = onlineReviewFailed && retained && (result === 'failed' || result === 'restored');
    try { finish(ctx,reviewNotice ? 'online-review-failed' : result); } catch { result = 'recovery'; }
  }
  if (result === 'recovery') {
    try { native(ctx,'notice',{result}); } catch { /* No shell fallback. */ }
  }
  return result;
}

function validRequest(r) {
  return r?.confirmed === true && typeof r.ticket === 'string' && /^[a-f0-9]{32}$/.test(r.ticket) &&
    Array.isArray(r.waitPids) && r.waitPids.length > 0 && r.waitPids.length <= 32 &&
    r.waitPids.every(p => Number.isSafeInteger(p) && p > 0 && p <= 0xffffffff);
}
function handoff(ctx,request) {
  const helper = join(ctx.lock,'runner','extension','update','transaction-helper.mjs');
  return new Promise((ok,fail) => {
    const child = fork(helper,[],{
      cwd:ctx.home,execPath:process.execPath,execArgv:[],env:cleanEnv(),
      detached:true,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']
    });
    let done = false, dispatched = false;
    const timer = setTimeout(failed,20000);
    function failed() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      fail(err(dispatched ? 'TX_UNCERTAIN' : 'TX_IO'));
    }
    child.once('error',failed);
    child.once('exit',failed);
    child.on('message',message => {
      if (done) return;
      if (message === 'ready' && !dispatched) {
        dispatched = true;
        child.send('go',error => { if (error) failed(); });
        return;
      }
      if (message !== 'accepted' || !dispatched) return failed();
      done = true;
      clearTimeout(timer);
      child.unref();
      if (child.connected) child.disconnect();
      ok(true);
    });
    try {
      write(join(ctx.lock,'worker.json'),Buffer.from(JSON.stringify({
        schema:1,pid:child.pid,transaction:ctx.transaction,started:Date.now()
      })));
    } catch { failed(); return; }
    child.send(request,error => { if (error) failed(); });
  });
}

// IPC-only detached child. No CLI operation to accept arbitrary URLs, files,
// executable paths or commands.
export async function runHelper(request) {
  windows();
  ensure(process.connected && validRequest(request) && HASH.test(request.manifestHash) &&
    uuid.test(request.transaction) && uuid.test(request.writer));
  const ctx = location(request.root);
  ensure(install === join(ctx.lock,'runner') && ctx.fingerprint === request.fingerprint);
  sameRoot(ctx);
  ctx.transaction = owner(ctx);
  ctx.writer = request.writer;
  ensure(ctx.transaction === request.transaction,'TX_BUSY');
  return withLock(ctx.root,'transaction',AbortSignal.timeout(15000),async () => {
    confirmCopy(ctx,installed(ctx.root,request.manifestHash));
    ensure(native(ctx,'peek') === ctx.writer,'TX_BUSY');
    await new Promise((ok,fail) => {
      const timer = setTimeout(() => fail(err('TX_BUSY')),15000);
      process.once('message',m => { clearTimeout(timer); if (m === 'go') ok(); else fail(err('TX_INVALID')); });
      process.send('ready');
    });
    await new Promise((ok,fail) => process.send('accepted',error => error ? fail(error) : ok()));
    return transaction(ctx,request);
  });
}

export async function launchTransaction(root, request) {
  try {
    windows();
    ensure(validRequest(request) && request.waitPids.includes(process.pid));
    const ctx = location(root);
    ensure(ctx.root === install);
    return await withLock(root,'transaction-entry',AbortSignal.timeout(30000),async () => {
      const current = installed(root);
      verifyRunnerClosure(name => checkedFile(join(root,name),current.files.get(name)), runnerFiles);
      product(checkedFile(join(root,versionFile),current.files.get(versionFile)),current.meta.version);
      if (stat(ctx.lock)) throw err(inspectTransaction(root).status === 'busy' ? 'TX_BUSY' : 'TX_RECOVERY');
      reserve(ctx);
      try {
        // The pre-reservation read was non-mutating; revalidate after the
        // native interlock publishes the marker before copying any code.
        installed(root,current.hash);
        const runner = newDir(join(ctx.lock,'runner'));
        newDir(join(runner,'extension'));
        newDir(join(runner,'extension','update'));
        for (const name of runnerFiles) {
          write(join(runner,name),checkedFile(join(root,name),current.files.get(name)));
        }
        confirmCopy(ctx,current);
        return await handoff(ctx,{
          root,ticket:request.ticket,confirmed:true,waitPids:[...request.waitPids],
          fingerprint:ctx.fingerprint,manifestHash:current.hash,
          transaction:ctx.transaction,writer:ctx.writer
        });
      } catch (failure) {
        // After dispatch there is no proof the helper did not receive 'go'.
        if (failure.code === 'TX_UNCERTAIN') throw failure;
        try { finish(ctx); } catch { throw err('TX_RECOVERY'); }
        throw failure;
      }
    });
  } catch (error) { throw normalized(error); }
}

export function inspectTransaction(root) {
  windows();
  ensure(root === install);
  const ctx = location(root);
  if (!stat(ctx.lock)) return {pending:false,status:'idle'};
  try {
    ctx.transaction = owner(ctx);
    const w = parseStrictJson(read(join(ctx.lock,'worker.json'),1024),1024);
    if (w?.schema === 1 && w.transaction === ctx.transaction && Number.isSafeInteger(w.pid) && w.pid > 0 &&
      Number.isSafeInteger(w.started) && Date.now()-w.started >= 0 && Date.now()-w.started < 15*60000) {
      process.kill(w.pid,0); // query only, signal 0 never terminates a process
      return {pending:true,status:'busy'};
    }
  } catch { /* A dead/replaced worker record does not remove a lock. */ }
  return {pending:true,status:'recovery'};
}

// Explicit offline recovery. Never run a replacement dependency from the
// private workspace. For a mixed/incomplete project the user runs this file
// from an independently verified, freshly unpacked ORIGINAL release, with
// their shell in the interrupted project. No command accepts a target path.
export async function recoverTransaction(root) {
  windows();
  const ctx = location(root);
  const clean = location(install).root.toUpperCase();
  ensure(!clean.startsWith(ctx.home.toUpperCase() + '\\') &&
    !clean.startsWith(ctx.root.toUpperCase() + '\\') && !ctx.root.toUpperCase().startsWith(clean + '\\'));
  const trusted = installed(install);
  product(checkedFile(join(install,versionFile),trusted.files.get(versionFile)),trusted.meta.version);
  return withLock(root,'transaction-entry',AbortSignal.timeout(15000),() =>
    withLock(root,'transaction',AbortSignal.timeout(15000),async () => {
      if (!stat(ctx.lock)) return 'none';
      sameRoot(ctx);
      native(ctx,'prepare');
      // Rotation is required even if files currently match: an orphan may
      // still be blocked inside PS before its first filesystem mutation.
      takeover(ctx);
      native(ctx,'wait',{waitPids:[]});
      let result = 'unchanged';
      if (regular(join(ctx.lock,'journal')) || regular(join(ctx.lock,'prepared'))) {
        result = recoverPlan(ctx,trusted.hash);
      } else {
        ensure(!readdirSync(ctx.lock).some(n => n.endsWith('.intent') ||
          n === 'committing' || n === 'committed'),'TX_RECOVERY');
        installed(root,trusted.hash);
      }
      finish(ctx);
      return result;
    }));
}
if (process.argv.length === 3 && resolve(process.argv[1]) === moduleFile &&
    ['--recover','--recover-from-clean'].includes(process.argv[2])) {
  try {
    const clean = process.argv[2] === '--recover-from-clean';
    const root = clean ? process.cwd() : install;
    if (clean) ensure(root.toUpperCase() !== install.toUpperCase());
    console.log(await recoverTransaction(root));
  }
  catch { console.error('Recovery incomplete. Keep all backups. Use a verified clean original release.'); process.exitCode = 1; }
}
