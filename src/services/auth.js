import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';
import {
  createSession,
  createUser,
  deleteSession,
  findSessionUser,
  findUserByEmail,
} from './store.js';
import { httpError } from '../util.js';

const scrypt = promisify(scryptCallback);
const COOKIE_NAME = 'gamehub_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

async function passwordHash(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64);
  return `${salt.toString('base64url')}.${derived.toString('base64url')}`;
}

async function passwordMatches(password, storedHash) {
  const [saltText, hashText] = String(storedHash || '').split('.');
  if (!saltText || !hashText) return false;
  const salt = Buffer.from(saltText, 'base64url');
  const expected = Buffer.from(hashText, 'base64url');
  if (expected.length !== 64 || salt.length !== 16) return false;
  const actual = await scrypt(password, salt, expected.length);
  return timingSafeEqual(expected, actual);
}

function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw httpError(400, 'Enter a valid email address.');
  }
  return email;
}

export function authFailureKey(scope, identifier) {
  const value = scope === 'account' ? normalizeEmail(identifier) : String(identifier || 'unknown');
  const secret = process.env.DATABASE_URL || 'gamehub-local-auth-failure-key';
  return createHmac('sha256', secret).update(`${scope}:${value}`).digest('hex');
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw httpError(400, 'Password must be between 12 and 128 characters.');
  }
}

function readToken(req) {
  for (const item of (req.get('cookie') || '').split(';')) {
    const separator = item.indexOf('=');
    if (separator < 0 || item.slice(0, separator).trim() !== COOKIE_NAME) continue;
    const token = item.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  }
  return null;
}

export function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.append(
    'Set-Cookie',
    `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
  );
}

export function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.append(
    'Set-Cookie',
    `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
  );
}

export async function registerAccount(emailValue, password) {
  const email = normalizeEmail(emailValue);
  validatePassword(password);
  const user = {
    id: randomUUID(),
    email,
    passwordHash: await passwordHash(password),
  };
  try {
    return await createUser(user);
  } catch (err) {
    if (err.code === '23505') throw httpError(409, 'An account with that email already exists.');
    throw err;
  }
}

export async function loginAccount(emailValue, password) {
  const email = normalizeEmail(emailValue);
  if (typeof password !== 'string' || !password || password.length > 128) {
    throw httpError(400, 'Enter a password of no more than 128 characters.');
  }
  const user = await findUserByEmail(email);
  const valid = user
    ? await passwordMatches(password, user.passwordHash)
    : await passwordMatches(password, await passwordHash('invalid-account-password'));
  if (!user || !valid) throw httpError(401, 'Email or password is incorrect.');
  return { id: user.id, email: user.email };
}

export async function createLoginSession(userId) {
  const token = randomBytes(32).toString('base64url');
  await createSession(hashToken(token), userId, Date.now() + SESSION_TTL_MS);
  return token;
}

export async function getRequestUser(req, res) {
  const token = readToken(req);
  if (!token) return null;
  const user = await findSessionUser(hashToken(token));
  if (!user) clearSessionCookie(res);
  return user;
}

export async function destroyRequestSession(req, res) {
  const token = readToken(req);
  if (token) await deleteSession(hashToken(token));
  clearSessionCookie(res);
}

export function requireAuth(req, res, next) {
  const token = readToken(req);
  if (!token) return res.status(401).json({ error: 'Please sign in to continue.' });
  findSessionUser(hashToken(token)).then((user) => {
    if (!user) {
      clearSessionCookie(res);
      res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
      return;
    }
    req.user = user;
    next();
  }).catch(next);
}
