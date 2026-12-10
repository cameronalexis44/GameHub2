import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { PLATFORMS, platformIds } from './platforms.js';
import {
  consumeSteamLinkState,
  consumeRecoveryCodeHash,
  consumeTotpCounter,
  deleteAuthTokens,
  deleteUserAccount,
  clearAuthFailures,
  createSteamLinkState,
  enableTotp,
  findUserByEmail,
  getUserSecurity,
  getSteamAccount,
  getAuthFailureState,
  linkSteamAccount,
  loadUserData,
  recordAuthFailure,
  savePendingTotpSecret,
  saveUserData,
  verifyUserEmail,
  disableTotp,
  unlinkSteamAccount,
} from './services/store.js';
import {
  authFailureKey,
  changeUserPassword,
  clearTwoFactorChallengeCookie,
  clearSessionCookie,
  consumeAuthTokenUser,
  createLoginSession,
  destroyRequestSession,
  findAuthTokenUser,
  getRequestUser,
  issueAuthToken,
  loginAccount,
  registerAccount,
  readTwoFactorChallengeCookie,
  requireAuth,
  setTwoFactorChallengeCookie,
  setSessionCookie,
  verifyUserPassword,
} from './services/auth.js';
import { GAME_TYPES, searchGames, popularGames, gameDetails } from './services/rawg.js';
import { findBestPrice } from './services/prices.js';
import { recommend } from './services/recommend.js';
import { requireEmailConfiguration, sendEmail } from './services/email.js';
import {
  createRecoveryCodes,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpSecret,
  findTotpCounter,
  hashRecoveryCode,
  matchesRecoveryCode,
  totpProvisioningUri,
} from './services/mfa.js';
import { fetchOwnedSteamGames, STEAM_OPENID_ENDPOINT, verifySteamOpenId } from './services/steam.js';
import { httpError, clamp } from './util.js';

const router = Router();
const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);
const AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const ACCOUNT_LOGIN_FAILURE_LIMIT = 5;
const IP_LOGIN_FAILURE_LIMIT = 75;
const STEAM_LINK_STATE_TTL_MS = 10 * 60 * 1000;
const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const TWO_FACTOR_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const EMAIL_VERIFICATION_PURPOSE = 'email_verification';
const PASSWORD_RESET_PURPOSE = 'password_reset';
const TWO_FACTOR_CHALLENGE_PURPOSE = 'two_factor_challenge';
const registrationIpLimiter = rateLimit({
  windowMs: AUTH_FAILURE_WINDOW_MS,
  limit: IP_LOGIN_FAILURE_LIMIT,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many registration attempts from this network. Please wait and try again.' },
});
const catalogLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
});
const emailActionLimiter = rateLimit({
  windowMs: AUTH_FAILURE_WINDOW_MS,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many email requests. Please wait and try again.' },
});
const twoFactorLimiter = rateLimit({
  windowMs: AUTH_FAILURE_WINDOW_MS,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification attempts. Please wait and try again.' },
});

function normalizedEmailOrNull(value) {
  const email = String(value || '').trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

async function sendAccountEmail(req, user, purpose) {
  const verification = purpose === EMAIL_VERIFICATION_PURPOSE;
  const tokenPurpose = verification ? EMAIL_VERIFICATION_PURPOSE : PASSWORD_RESET_PURPOSE;
  const tokenTtl = verification ? EMAIL_VERIFICATION_TTL_MS : PASSWORD_RESET_TTL_MS;
  const endpoint = verification ? '/api/auth/verify' : '/api/auth/password-reset';
  await deleteAuthTokens(user.id, tokenPurpose);
  const token = await issueAuthToken(user.id, tokenPurpose, tokenTtl);
  const actionUrl = new URL(endpoint, getApplicationUrl(req));
  actionUrl.searchParams.set('token', token);
  const linkLabel = verification ? 'Verify email address' : 'Reset password';
  await sendEmail({
    to: user.email,
    subject: verification ? 'Verify your Gamehub email' : 'Reset your Gamehub password',
    text: `${linkLabel}: ${actionUrl.toString()}\n\nIf you did not request this, you can ignore this email.`,
    html: `<p><a href="${actionUrl.toString()}">${linkLabel}</a></p><p>If you did not request this, you can ignore this email.</p>`,
  });
}

async function consumeSecondFactor(user, code) {
  if (!user?.totpEnabled || !user.totpSecret) return false;
  const secret = decryptTotpSecret(user.totpSecret);
  const counter = findTotpCounter(secret, code, Date.now(), user.totpLastCounter ?? -1);
  if (counter !== null) return consumeTotpCounter(user.id, counter);
  const remaining = matchesRecoveryCode(code, user.recoveryCodeHashes);
  if (!remaining) return false;
  return consumeRecoveryCodeHash(user.id, hashRecoveryCode(code));
}

async function recommendForUser(data, excludedIds = [], count = 6) {
  if (!data.devices.length) throw httpError(400, 'Add at least one device first.');
  const ratedLibrary = data.library.filter((game) => Number.isFinite(game.rating));
  if (!ratedLibrary.length) throw httpError(400, 'Rate a few games first.');
  const excluded = new Set([
    ...data.library.map((game) => String(game.id)),
    ...data.wishlist.map((game) => String(game.id)),
    ...data.rejected,
    ...excludedIds.map(String),
  ]);
  const ownedTitles = new Set(
    [...data.library, ...data.wishlist].map((game) => normalizeTitle(game.name)).filter(Boolean),
  );
  const candidates = [...new Map(
    (await popularGames(platformIds(data.devices)))
      .filter((game) =>
        !excluded.has(String(game.id)) && !ownedTitles.has(normalizeTitle(game.name)))
      .map((game) => [String(game.id), game]),
  ).values()];
  return recommend(ratedLibrary, candidates, count);
}

function getApplicationUrl(req) {
  let url;
  try {
    if (process.env.APP_URL) url = new URL(process.env.APP_URL);
    else if (process.env.NODE_ENV !== 'production') {
      url = new URL(`${req.protocol}://${req.get('host')}`);
    } else {
      throw new Error('APP_URL is required in production.');
    }
  } catch {
    throw httpError(500, 'Configure APP_URL before enabling email or Steam features.');
  }
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    throw httpError(500, 'APP_URL must use HTTPS in production.');
  }
  return new URL(url.origin);
}

function steamResultUrl(appUrl, result) {
  const url = new URL('/', appUrl);
  url.searchParams.set('steam', result);
  return url.toString();
}

function normalizeTitle(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function retryAfterSeconds(state, limit, now = Date.now()) {
  if (!state || state.attempts < limit) return 0;
  return Math.max(0, Math.ceil((state.windowStartedAt + AUTH_FAILURE_WINDOW_MS - now) / 1000));
}

function sendRateLimit(res, message, retryAfter) {
  if (!retryAfter) return false;
  res.set('Retry-After', String(retryAfter));
  res.status(429).json({ error: message });
  return true;
}

router.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next();
  let requestOrigin;
  try {
    requestOrigin = new URL(origin).origin;
  } catch (err) {
    return res.status(403).json({ error: 'Request origin is not allowed.' });
  }
  if (requestOrigin === `${req.protocol}://${req.get('host')}`) return next();
  res.status(403).json({ error: 'Request origin is not allowed.' });
});

router.get('/auth/me', wrap(async (req, res) => {
  res.json({ user: await getRequestUser(req, res) });
}));

router.post('/auth/register', registrationIpLimiter, wrap(async (req, res) => {
  requireEmailConfiguration();
  getApplicationUrl(req);
  const user = await registerAccount(req.body?.email, req.body?.password);
  await sendAccountEmail(req, user, EMAIL_VERIFICATION_PURPOSE);
  res.status(201).json({
    email: user.email,
    message: 'Check your email for a verification link before signing in.',
  });
}));

router.post('/auth/verification/resend', emailActionLimiter, wrap(async (req, res) => {
  requireEmailConfiguration();
  getApplicationUrl(req);
  const email = normalizedEmailOrNull(req.body?.email);
  if (email) {
    const user = await findUserByEmail(email);
    if (user && !user.emailVerified) {
      await sendAccountEmail(req, user, EMAIL_VERIFICATION_PURPOSE);
    }
  }
  res.status(202).json({
    message: 'If that account needs verification, a link will be sent to its email address.',
  });
}));

router.get('/auth/verify', wrap(async (req, res) => {
  const appUrl = getApplicationUrl(req);
  const userId = await consumeAuthTokenUser(req.query.token, EMAIL_VERIFICATION_PURPOSE);
  const destination = new URL('/', appUrl);
  destination.searchParams.set('emailVerified', userId ? '1' : 'expired');
  if (userId) {
    await verifyUserEmail(userId);
    clearSessionCookie(res);
  }
  res.redirect(destination.toString());
}));

router.post('/auth/login', wrap(async (req, res) => {
  const ipKey = authFailureKey('ip', req.ip || req.socket.remoteAddress);
  const ipState = await getAuthFailureState(ipKey);
  if (sendRateLimit(
    res,
    'Too many failed sign-in attempts from this network. Please wait and try again.',
    retryAfterSeconds(ipState, IP_LOGIN_FAILURE_LIMIT),
  )) return;

  let accountKey;
  try {
    accountKey = authFailureKey('account', req.body?.email);
  } catch (err) {
    if (err.status === 400) {
      const state = await recordAuthFailure(ipKey, Date.now(), AUTH_FAILURE_WINDOW_MS);
      if (sendRateLimit(
        res,
        'Too many failed sign-in attempts from this network. Please wait and try again.',
        retryAfterSeconds(state, IP_LOGIN_FAILURE_LIMIT),
      )) return;
    }
    throw err;
  }

  const accountState = await getAuthFailureState(accountKey);
  if (sendRateLimit(
    res,
    'Too many failed sign-in attempts for this email. Please wait and try again.',
    retryAfterSeconds(accountState, ACCOUNT_LOGIN_FAILURE_LIMIT),
  )) return;

  try {
    const user = await loginAccount(req.body?.email, req.body?.password);
    await clearAuthFailures(accountKey);
    if (user.totpEnabled) {
      const challenge = await issueAuthToken(
        user.id,
        TWO_FACTOR_CHALLENGE_PURPOSE,
        TWO_FACTOR_CHALLENGE_TTL_MS,
      );
      setTwoFactorChallengeCookie(res, challenge);
      res.json({ requiresTwoFactor: true });
      return;
    }
    const token = await createLoginSession(user.id);
    setSessionCookie(res, token);
    clearTwoFactorChallengeCookie(res);
    res.json({ user: { id: user.id, email: user.email, emailVerified: true } });
  } catch (err) {
    if (err.status === 400 || err.status === 401) {
      const now = Date.now();
      const [accountFailures, ipFailures] = await Promise.all([
        recordAuthFailure(accountKey, now, AUTH_FAILURE_WINDOW_MS),
        recordAuthFailure(ipKey, now, AUTH_FAILURE_WINDOW_MS),
      ]);
      if (sendRateLimit(
        res,
        'Too many failed sign-in attempts for this email. Please wait and try again.',
        retryAfterSeconds(accountFailures, ACCOUNT_LOGIN_FAILURE_LIMIT, now),
      )) return;
      if (sendRateLimit(
        res,
        'Too many failed sign-in attempts from this network. Please wait and try again.',
        retryAfterSeconds(ipFailures, IP_LOGIN_FAILURE_LIMIT, now),
      )) return;
    }
    throw err;
  }
}));

router.post('/auth/2fa/verify', twoFactorLimiter, wrap(async (req, res) => {
  const challenge = readTwoFactorChallengeCookie(req);
  const userId = await findAuthTokenUser(challenge, TWO_FACTOR_CHALLENGE_PURPOSE);
  const user = userId ? await getUserSecurity(userId) : null;
  if (!user || !(await consumeSecondFactor(user, req.body?.code))) {
    throw httpError(401, 'Authenticator code is invalid or expired.');
  }
  const consumedUserId = await consumeAuthTokenUser(challenge, TWO_FACTOR_CHALLENGE_PURPOSE);
  if (!consumedUserId) throw httpError(401, 'Authenticator code is invalid or expired.');
  const token = await createLoginSession(user.id);
  clearTwoFactorChallengeCookie(res);
  setSessionCookie(res, token);
  res.json({ user: { id: user.id, email: user.email, emailVerified: true } });
}));

router.post('/auth/2fa/cancel', wrap(async (req, res) => {
  const challenge = readTwoFactorChallengeCookie(req);
  if (challenge) await consumeAuthTokenUser(challenge, TWO_FACTOR_CHALLENGE_PURPOSE);
  clearTwoFactorChallengeCookie(res);
  res.status(204).end();
}));

router.post('/auth/logout', wrap(async (req, res) => {
  await destroyRequestSession(req, res);
  res.status(204).end();
}));

router.post('/auth/password-reset/request', emailActionLimiter, wrap(async (req, res) => {
  requireEmailConfiguration();
  getApplicationUrl(req);
  const email = normalizedEmailOrNull(req.body?.email);
  if (email) {
    const user = await findUserByEmail(email);
    if (user) await sendAccountEmail(req, user, PASSWORD_RESET_PURPOSE);
  }
  res.status(202).json({
    message: 'If an account exists for that email, a password reset link will be sent.',
  });
}));

router.get('/auth/password-reset', wrap(async (req, res) => {
  const appUrl = getApplicationUrl(req);
  const userId = await findAuthTokenUser(req.query.token, PASSWORD_RESET_PURPOSE);
  const destination = new URL('/', appUrl);
  destination.searchParams.set('reset', userId ? String(req.query.token || '') : 'invalid');
  res.redirect(destination.toString());
}));

router.post('/auth/password-reset/complete', wrap(async (req, res) => {
  const token = req.body?.token;
  const password = req.body?.password;
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw httpError(400, 'Password must be between 12 and 128 characters.');
  }
  const userId = await findAuthTokenUser(token, PASSWORD_RESET_PURPOSE);
  if (!userId) throw httpError(400, 'Password reset link is invalid or expired.');
  const consumedUserId = await consumeAuthTokenUser(token, PASSWORD_RESET_PURPOSE);
  if (!consumedUserId) throw httpError(400, 'Password reset link is invalid or expired.');
  await changeUserPassword(userId, password);
  clearSessionCookie(res);
  clearTwoFactorChallengeCookie(res);
  res.json({ message: 'Password updated. Sign in with your new password.' });
}));

router.get('/auth/security', requireAuth, wrap(async (req, res) => {
  res.json({
    emailVerified: Boolean(req.user.emailVerified),
    twoFactorEnabled: Boolean(req.user.totpEnabled),
  });
}));

router.post('/auth/2fa/setup', requireAuth, wrap(async (req, res) => {
  const user = await getUserSecurity(req.user.id);
  if (user.totpEnabled) throw httpError(409, 'Authenticator two-factor is already enabled.');
  const secret = generateTotpSecret();
  await savePendingTotpSecret(req.user.id, encryptTotpSecret(secret));
  res.json({
    secret,
    provisioningUri: totpProvisioningUri(secret, req.user.email),
  });
}));

router.post('/auth/2fa/enable', requireAuth, wrap(async (req, res) => {
  const user = await getUserSecurity(req.user.id);
  if (user.totpEnabled) throw httpError(409, 'Authenticator two-factor is already enabled.');
  if (!user.pendingTotpSecret) throw httpError(409, 'Start authenticator setup first.');
  const secret = decryptTotpSecret(user.pendingTotpSecret);
  const counter = findTotpCounter(secret, req.body?.code);
  if (counter === null) {
    throw httpError(400, 'That authenticator code is not valid. Try again.');
  }
  const recovery = createRecoveryCodes();
  await enableTotp(req.user.id, user.pendingTotpSecret, recovery.hashes, counter);
  res.json({ recoveryCodes: recovery.codes });
}));

router.post('/auth/2fa/disable', requireAuth, wrap(async (req, res) => {
  if (!(await verifyUserPassword(req.user.id, req.body?.password))) {
    throw httpError(401, 'Password or authenticator code is incorrect.');
  }
  const user = await getUserSecurity(req.user.id);
  if (!(await consumeSecondFactor(user, req.body?.code))) {
    throw httpError(401, 'Password or authenticator code is incorrect.');
  }
  await disableTotp(req.user.id);
  res.status(204).end();
}));

router.delete('/auth/account', requireAuth, wrap(async (req, res) => {
  if (!(await verifyUserPassword(req.user.id, req.body?.password))) {
    throw httpError(401, 'Password or authenticator code is incorrect.');
  }
  if (req.user.totpEnabled) {
    const user = await getUserSecurity(req.user.id);
    if (!(await consumeSecondFactor(user, req.body?.code))) {
      throw httpError(401, 'Password or authenticator code is incorrect.');
    }
  }
  await deleteUserAccount(req.user.id);
  await clearAuthFailures(authFailureKey('account', req.user.email));
  clearSessionCookie(res);
  clearTwoFactorChallengeCookie(res);
  res.status(204).end();
}));

router.get('/steam/account', requireAuth, wrap(async (req, res) => {
  const steamId = await getSteamAccount(req.user.id);
  res.json({
    configured: Boolean(process.env.STEAM_API_KEY),
    linked: Boolean(steamId),
    steamId,
  });
}));

router.get('/steam/link', requireAuth, wrap(async (req, res) => {
  if (!process.env.STEAM_API_KEY) {
    throw httpError(503, 'Steam import is not configured on this site.');
  }
  const appUrl = getApplicationUrl(req);
  const state = randomBytes(32).toString('base64url');
  const stateHash = createHash('sha256').update(state).digest('hex');
  await createSteamLinkState(
    stateHash,
    req.user.id,
    Date.now() + STEAM_LINK_STATE_TTL_MS,
  );
  const callbackUrl = new URL('/api/steam/callback', appUrl);
  callbackUrl.searchParams.set('state', state);
  const params = new URLSearchParams({
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.mode': 'checkid_setup',
    'openid.return_to': callbackUrl.toString(),
    'openid.realm': `${appUrl.origin}/`,
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
  });
  res.redirect(`${STEAM_OPENID_ENDPOINT}?${params}`);
}));

router.get('/steam/callback', wrap(async (req, res) => {
  const appUrl = getApplicationUrl(req);
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) {
    throw httpError(400, 'Steam link state is invalid or expired.');
  }
  const stateHash = createHash('sha256').update(state).digest('hex');
  if (req.query['openid.mode'] === 'cancel') {
    const userId = await consumeSteamLinkState(stateHash, Date.now());
    res.redirect(steamResultUrl(appUrl, userId ? 'cancelled' : 'expired'));
    return;
  }

  const callbackUrl = new URL('/api/steam/callback', appUrl);
  callbackUrl.searchParams.set('state', state);
  const steamId = await verifySteamOpenId(req.query, callbackUrl.toString());
  const userId = await consumeSteamLinkState(stateHash, Date.now());
  if (!userId) {
    res.redirect(steamResultUrl(appUrl, 'expired'));
    return;
  }
  try {
    await linkSteamAccount(userId, steamId);
  } catch (err) {
    if (err.code === '23505') {
      res.redirect(steamResultUrl(appUrl, 'already-linked'));
      return;
    }
    throw err;
  }
  res.redirect(steamResultUrl(appUrl, 'linked'));
}));

router.post('/steam/sync', catalogLimiter, requireAuth, wrap(async (req, res) => {
  const steamId = await getSteamAccount(req.user.id);
  if (!steamId) throw httpError(409, 'Link a Steam account before importing games.');
  const games = await fetchOwnedSteamGames(steamId, process.env.STEAM_API_KEY);
  const data = await loadUserData(req.user.id);
  const ignored = new Set(data.ignoredSteamApps);
  const processed = new Set();
  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const game of games) {
    const appId = String(game.appid || '');
    const name = typeof game.name === 'string' ? game.name.trim() : '';
    if (!/^\d{1,12}$/.test(appId) || !name || processed.has(appId)) continue;
    processed.add(appId);
    if (ignored.has(appId)) {
      skipped++;
      continue;
    }

    const existingIndex = data.library.findIndex(
      (item) => String(item.steamAppId || '') === appId,
    );
    const matchedIndex = existingIndex >= 0
      ? existingIndex
      : data.library.findIndex((item) =>
        item.source !== 'steam'
        && !item.steamAppId
        && normalizeTitle(item.name) === normalizeTitle(name));
    const existing = matchedIndex >= 0 ? data.library[matchedIndex] : null;
    const iconHash = String(game.img_icon_url || '');
    const image = /^[a-f\d]{1,128}$/i.test(iconHash)
      ? `https://media.steampowered.com/steamcommunity/public/images/apps/${appId}/${iconHash}.jpg`
      : null;
    const entry = {
      ...(existing || {}),
      id: existing?.id || `steam-${appId}`,
      name: existing?.source === 'steam' ? name : (existing?.name || name),
      image: image || existing?.image || null,
      genres: Array.isArray(existing?.genres) ? existing.genres : [],
      rating: existing ? existing.rating : null,
      liked: existing?.liked || '',
      hated: existing?.hated || '',
      source: 'steam',
      steamAppId: appId,
      playtimeMinutes: Math.max(0, Math.floor(Number(game.playtime_forever) || 0)),
    };
    if (matchedIndex >= 0) {
      data.library[matchedIndex] = entry;
      updated++;
    } else {
      data.library.push(entry);
      added++;
    }
  }

  await saveUserData(req.user.id, data);
  res.json({ added, updated, skipped });
}));

router.delete('/steam/link', requireAuth, wrap(async (req, res) => {
  await unlinkSteamAccount(req.user.id);
  res.status(204).end();
}));

router.get('/health', (_req, res) => res.json({ status: 'ok' }));

router.get('/platforms', (_req, res) =>
  res.json(Object.entries(PLATFORMS).map(([key, p]) => ({ key, label: p.label }))),
);

router.get('/game-types', (_req, res) =>
  res.json(GAME_TYPES.map(({ key, label }) => ({ key, label }))),
);

// Devices ---------------------------------------------------------------
router.get('/devices', requireAuth, wrap(async (req, res) =>
  res.json((await loadUserData(req.user.id)).devices),
));

router.put('/devices', requireAuth, wrap(async (req, res) => {
  const devices = (Array.isArray(req.body?.devices) ? req.body.devices : []).filter((k) => PLATFORMS[k]);
  const db = await loadUserData(req.user.id);
  db.devices = [...new Set(devices)];
  await saveUserData(req.user.id, db);
  res.json(db.devices);
}));

// Catalog search & game page -------------------------------------------
router.get('/games/search', catalogLimiter, requireAuth, wrap(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const type = String(req.query.type || 'all');
  if (!q && type === 'all') throw httpError(400, 'Enter a title or choose a game type.');
  const { devices } = await loadUserData(req.user.id);
  res.json(await searchGames(q, platformIds(devices), type));
}));

router.get('/games/:id', requireAuth, wrap(async (req, res) => {
  const game = await gameDetails(req.params.id);
  const { devices } = await loadUserData(req.user.id);
  let pcPrice = null;
  if (devices.includes('pc') && game.platforms.includes('PC')) {
    try { pcPrice = await findBestPrice(game.name); } catch (e) { console.warn(e.message); }
  }
  res.json({ ...game, pcPrice });
}));

// Library ---------------------------------------------------------------
router.get('/library', requireAuth, wrap(async (req, res) =>
  res.json((await loadUserData(req.user.id)).library),
));

router.post('/library', requireAuth, wrap(async (req, res) => {
  const { game, rating, liked = '', hated = '' } = req.body || {};
  if (!game?.id || !game?.name) throw httpError(400, 'Missing game');
  const db = await loadUserData(req.user.id);
  const existing = db.library.find((entry) => String(entry.id) === String(game.id));
  const entry = {
    id: game.id,
    name: game.name,
    image: game.image || null,
    genres: Array.isArray(game.genres) ? game.genres : [],
    rating: clamp(Number(rating) || 5, 1, 10),
    liked: String(liked).slice(0, 500),
    hated: String(hated).slice(0, 500),
    ...(existing?.source === 'steam' ? {
      source: 'steam',
      steamAppId: existing.steamAppId,
      playtimeMinutes: existing.playtimeMinutes,
    } : {}),
  };
  db.library = [...db.library.filter((g) => String(g.id) !== String(entry.id)), entry];
  await saveUserData(req.user.id, db);
  res.status(201).json(entry);
}));

router.delete('/library/:id', requireAuth, wrap(async (req, res) => {
  const db = await loadUserData(req.user.id);
  const removed = db.library.find((game) => String(game.id) === req.params.id);
  if (removed?.source === 'steam' && removed.steamAppId) {
    db.ignoredSteamApps = [...new Set([...db.ignoredSteamApps, String(removed.steamAppId)])];
  }
  db.library = db.library.filter((g) => String(g.id) !== req.params.id);
  await saveUserData(req.user.id, db);
  res.status(204).end();
}));

// Want to play ----------------------------------------------------------
router.get('/wishlist', requireAuth, wrap(async (req, res) =>
  res.json((await loadUserData(req.user.id)).wishlist),
));

router.post('/wishlist', requireAuth, wrap(async (req, res) => {
  const { game } = req.body || {};
  const id = String(game?.id || '');
  const name = typeof game?.name === 'string' ? game.name.trim() : '';
  if (!/^\d{1,12}$/.test(id) || !name || name.length > 200) {
    throw httpError(400, 'A valid game is required.');
  }
  const db = await loadUserData(req.user.id);
  const entry = {
    id,
    name,
    image: typeof game.image === 'string' && game.image.startsWith('https://')
      ? game.image
      : null,
    genres: Array.isArray(game.genres)
      ? game.genres.filter((genre) => typeof genre === 'string').slice(0, 20)
      : [],
  };
  db.wishlist = [...db.wishlist.filter((item) => String(item.id) !== id), entry];
  await saveUserData(req.user.id, db);
  res.status(201).json(entry);
}));

router.delete('/wishlist/:id', requireAuth, wrap(async (req, res) => {
  const db = await loadUserData(req.user.id);
  db.wishlist = db.wishlist.filter((item) => String(item.id) !== req.params.id);
  await saveUserData(req.user.id, db);
  res.status(204).end();
}));

// Recommendations -------------------------------------------------------
router.post('/recommendations/:id/reject', catalogLimiter, requireAuth, wrap(async (req, res) => {
  const id = req.params.id;
  if (!/^\d{1,12}$/.test(id)) throw httpError(400, 'Invalid game id.');
  const db = await loadUserData(req.user.id);
  const visibleIds = Array.isArray(req.body?.excludeIds)
    ? req.body.excludeIds
      .filter((value) => /^\d{1,12}$/.test(String(value)))
      .slice(0, 20)
      .map(String)
    : [];
  const result = await recommendForUser(db, [...visibleIds, id], 1);
  db.rejected = [...new Set([...db.rejected, id])].slice(-500);
  await saveUserData(req.user.id, db);
  res.json({ source: result.source, game: result.games[0] || null });
}));

router.delete('/recommendations/rejected', requireAuth, wrap(async (req, res) => {
  const db = await loadUserData(req.user.id);
  db.rejected = [];
  await saveUserData(req.user.id, db);
  res.status(204).end();
}));

router.get('/recommendations', catalogLimiter, requireAuth, wrap(async (req, res) => {
  res.json(await recommendForUser(await loadUserData(req.user.id)));
}));

export default router;
