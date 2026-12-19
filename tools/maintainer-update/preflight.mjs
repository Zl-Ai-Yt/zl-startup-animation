import { verifyRunnerClosure } from '../../extension/update/transaction-zip.mjs';
import { parseStrictJson } from '../../extension/update/policy.mjs';
import { compatibleHost, manualChanges, protectedPaths, trustClassification } from './release-pins.mjs';
class Notice extends Error {}
function check(ok, message) {
  if (!ok) throw new Notice(message);
}
// Internal packaging preflight receives only the bounded captured payload from
// pack.ps1, so on-disk edits cannot desynchronize checks from the resulting ZIP.
async function packPreflight(mode) {
  check(['auto','manual'].includes(mode), '打包模式未知。');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= 4 * 1024 * 1024, '运行包预检材料过大。');
    chunks.push(chunk);
  }
  // Windows PowerShell 5.1 may prefix its UTF-8 pipe with a BOM. Normalize
  // only this local transport; the byte cap and all JSON checks still apply.
  const raw = Buffer.concat(chunks);
  const body = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
  const packet = parseStrictJson(body, 4 * 1024 * 1024);
  check(packet && Object.keys(packet).length < 64, '运行包预检材料不符。');
  const files = new Map();
  for (const [k,v] of Object.entries(packet)) {
    check(/^extension\/update\/[a-z0-9-]+\.(?:mjs|ps1)$/.test(k) ||
      protectedPaths.includes(k) || ['product-version.json','README.md','extension/startup-host.exe'].includes(k),
      '运行包预检路径不符。');
    check(typeof v === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(v), '运行包预检材料未正确编码。');
    const value = Buffer.from(v, 'base64');
    check(value.toString('base64') === v, '运行包预检材料格式不符。');
    files.set(k,value);
  }
  try { verifyRunnerClosure(name => files.get(name)); }
  catch { throw new Notice('脱离原程序的更新助手依赖不完整、声明不一致或语法不受支持，停止打包。'); }
  check(compatibleHost(files.get('extension/startup-host.exe')), '本次 x64 启动器尚未编译，或不含预期更新协议。');
  const meta = parseStrictJson(files.get('product-version.json'),8192);
  const changes = manualChanges(name => files.get(name), meta.version);
  // This migration establishes the v1.1 line. Never offer the migration
  // package to an existing installation as an automatic upgrade.
  const first = meta.version === '1.1.0';
  check(!first || mode === 'manual', 'v1.1.0 仅供手动首装，请使用 -ManualOnly。');
  check(!changes.length || (mode === 'manual' && !first),
    '关键文件与已审核的版本基准不符，请复核：' + changes.join(', '));
  const kind = trustClassification(meta.trust);
  check(kind === 'production', '正式验证公钥不匹配。');
  console.log(first || changes.length ? 'ZL-PACK-MANUAL-ONLY' : 'ZL-PACK-OK');
}
check(process.argv.length === 4 && process.argv[2] === 'pack-preflight', '仅用于本地打包预检。');
await packPreflight(process.argv[3]);
