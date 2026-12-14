// Small shared checks for secrets.
import { timingSafeEqual } from 'node:crypto';

// Compares a presented token with the expected one in constant time.
export function sameToken(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(presented),
    b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
