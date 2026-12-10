import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRecoveryCodes,
  decryptTotpSecret,
  encryptTotpSecret,
  matchesRecoveryCode,
  verifyTotp,
} from '../src/services/mfa.js';

test('TOTP follows RFC 6238 and encrypted secrets require the configured key', () => {
  const previousKey = process.env.AUTH_ENCRYPTION_KEY;
  process.env.AUTH_ENCRYPTION_KEY = 'ab'.repeat(32);
  try {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    assert.equal(verifyTotp(secret, '287082', 59_000), true);
    assert.equal(verifyTotp(secret, '287083', 59_000), false);

    const encrypted = encryptTotpSecret(secret);
    assert.notEqual(encrypted, secret);
    assert.equal(decryptTotpSecret(encrypted), secret);
  } finally {
    if (previousKey === undefined) delete process.env.AUTH_ENCRYPTION_KEY;
    else process.env.AUTH_ENCRYPTION_KEY = previousKey;
  }
});

test('recovery codes are one-time hashed values', () => {
  const { codes, hashes } = createRecoveryCodes();
  assert.equal(codes.length, 10);
  assert.equal(matchesRecoveryCode(codes[0], hashes).length, 9);
  assert.equal(matchesRecoveryCode(codes[0], matchesRecoveryCode(codes[0], hashes)), null);
});
