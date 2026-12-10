import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { httpError } from '../util.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_PERIOD_SECONDS = 30;

function encryptionKey() {
  const configured = process.env.AUTH_ENCRYPTION_KEY || '';
  if (!/^[\da-f]{64}$/i.test(configured)) {
    throw httpError(503, 'Authenticator setup is not configured on this site.');
  }
  return Buffer.from(configured, 'hex');
}

function encodeBase32(buffer) {
  let bits = 0;
  let value = 0;
  let result = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) result += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return result;
}

function decodeBase32(value) {
  let bits = 0;
  let buffer = 0;
  const bytes = [];
  for (const character of value.toUpperCase().replace(/=+$/, '')) {
    const index = BASE32_ALPHABET.indexOf(character);
    if (index < 0) throw httpError(400, 'Authenticator code is invalid.');
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret() {
  return encodeBase32(randomBytes(20));
}

export function totpProvisioningUri(secret, email) {
  const label = encodeURIComponent(`Gamehub:${email}`);
  const params = new URLSearchParams({
    secret,
    issuer: 'Gamehub',
    algorithm: 'SHA1',
    digits: '6',
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params}`;
}

export function encryptTotpSecret(secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return [
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

export function decryptTotpSecret(value) {
  const [ivText, tagText, encryptedText] = String(value || '').split('.');
  if (!ivText || !tagText || !encryptedText) {
    throw httpError(500, 'Authenticator configuration could not be read.');
  }
  const key = encryptionKey();
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(ivText, 'base64url'),
    );
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(encryptedText, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw httpError(500, 'Authenticator configuration could not be read.');
  }
}

export function findTotpCounter(secret, code, now = Date.now(), afterCounter = -1) {
  if (!/^\d{6}$/.test(String(code || ''))) return null;
  const key = decodeBase32(secret);
  const currentStep = Math.floor(now / 1000 / TOTP_PERIOD_SECONDS);
  const supplied = Buffer.from(String(code));
  for (let offset = -1; offset <= 1; offset++) {
    const step = currentStep + offset;
    if (step <= afterCounter) continue;
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = createHmac('sha1', key).update(counter).digest();
    const index = digest[digest.length - 1] & 0x0f;
    const truncated = digest.readUInt32BE(index) & 0x7fffffff;
    const expected = Buffer.from(String(truncated % 1_000_000).padStart(6, '0'));
    if (timingSafeEqual(supplied, expected)) return step;
  }
  return null;
}

export function verifyTotp(secret, code, now = Date.now()) {
  return findTotpCounter(secret, code, now) !== null;
}

export function createRecoveryCodes(count = 10) {
  const codes = Array.from({ length: count }, () => {
    const value = randomBytes(8).toString('hex').toUpperCase();
    return value.match(/.{4}/g).join('-');
  });
  return {
    codes,
    hashes: codes.map(hashRecoveryCode),
  };
}

function normalizedRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashRecoveryCode(code) {
  return createHash('sha256').update(normalizedRecoveryCode(code)).digest('hex');
}

export function matchesRecoveryCode(code, hashes) {
  const normalized = normalizedRecoveryCode(code);
  if (!/^[A-F0-9]{16}$/.test(normalized)) return null;
  const supplied = Buffer.from(hashRecoveryCode(normalized), 'hex');
  const index = hashes.findIndex((hash) => {
    if (!/^[\da-f]{64}$/i.test(hash)) return false;
    return timingSafeEqual(supplied, Buffer.from(hash, 'hex'));
  });
  return index < 0 ? null : hashes.filter((_, itemIndex) => itemIndex !== index);
}
