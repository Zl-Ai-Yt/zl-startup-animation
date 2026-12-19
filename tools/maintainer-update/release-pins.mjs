// Public compatibility anchors for this update family. Change only in a reviewed
// manual migration; do not teach an old installer to accept a new trust root.
import { createHash, createPublicKey } from 'node:crypto';
export const hostMarker = 'ZL-Prelude-UpdatePrompt-v2';
export const approvedTrust = Object.freeze({
  release: 'bbb403f9f876a1e53e4968aec185c7396cbd2341bca1cf7be5db6fc907f69496',
  emergency: '6cc58a5c4dadbbad14b6ad1381527245a38520095208c834eb2778b8cda9c141'
});
// Do not derive these values from the package being checked. A new family
// needs an independently reviewed first installation and its own baseline.
const legacy = Object.freeze({
  'index.template.html': '05f016afc92f9aaa8be74adf6c394d7d4aedaa93e2cd7413f16a3d31b0f4f264',
  'tools/setup-brand.mjs': 'bba86d4041681de505ed07d640dba54192b3a4948ecda40439d06bbc8e0e05ec',
  'extension/app-profile.json': '4715fdc13567c765613773162e35eb89e81988e52d60704e8120e52adfbe3f4b'
});
const installed110 = Object.freeze({
  'index.template.html': '05f016afc92f9aaa8be74adf6c394d7d4aedaa93e2cd7413f16a3d31b0f4f264',
  'tools/setup-brand.mjs': '4bb1fa22ce339b0f205da69d052cb885faf6cc71436d4d9715f6bf69b78f0c7e',
  'extension/app-profile.json': 'd8ae5134dc8276bb1ab1c5c29739144bdb934c1a56dfb3b6d9288de110b828ec'
});
export const protectedPaths = Object.freeze(Object.keys(legacy));
export function protectedHashes(version) {
  if (typeof version === 'string' && /^1\.0\.(?:0|[1-9]\d{0,8})$/.test(version)) return legacy;
  if (typeof version === 'string' && /^1\.1\.(?:0|[1-9]\d{0,8})$/.test(version)) return installed110;
  throw new Error('没有经审核的版本兼容基准。');
}
const digest = b => createHash('sha256').update(b).digest('hex');
export function trustClassification(trust) {
  const actual = Object.entries(approvedTrust).map(([role, pin]) => {
    const key = createPublicKey(trust[role]);
    const pem = key.export({ format: 'pem', type: 'spki' });
    if (pem !== trust[role] || key.asymmetricKeyType !== 'rsa' ||
        key.asymmetricKeyDetails.publicExponent !== 65537n ||
        ![3072, 4096].includes(key.asymmetricKeyDetails.modulusLength)) throw new Error('Invalid trust');
    return [digest(key.export({type:'spki',format:'der'})), pin];
  });
  if (actual.every(([a,b]) => a === b)) return 'production';
  const allowed = Object.values(approvedTrust);
  if (actual.some(([a]) => allowed.includes(a)) || actual[0][0] === actual[1][0])
    throw new Error('Overlapping trust');
  return 'fixture';
}
export function manualChanges(get, version) {
  return Object.entries(protectedHashes(version)).filter(([p, sha]) => {
    const bytes = get(p);
    if (!Buffer.isBuffer(bytes)) throw new Error('Missing profile');
    return digest(bytes) !== sha;
  }).map(([p]) => p);
}
export function compatibleHost(b) {
  if (!Buffer.isBuffer(b) || b.length < 64 || b.readUInt16LE(0) !== 0x5a4d) return false;
  const offset = b.readUInt32LE(60);
  return offset >= 64 && offset + 6 <= b.length && b.readUInt32LE(offset) === 0x4550 &&
    b.readUInt16LE(offset+4) === 0x8664 && b.includes(Buffer.from(hostMarker,'utf16le'));
}

