import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { PLATFORMS, platformIds } from './platforms.js';
import {
  clearAuthFailures,
  getAuthFailureState,
  loadUserData,
  recordAuthFailure,
  saveUserData,
} from './services/store.js';
import {
  authFailureKey,
  clearSessionCookie,
  createLoginSession,
  destroyRequestSession,
  getRequestUser,
  loginAccount,
  registerAccount,
  requireAuth,
  setSessionCookie,
} from './services/auth.js';
import { GAME_TYPES, searchGames, popularGames, gameDetails } from './services/rawg.js';
import { findBestPrice } from './services/prices.js';
import { recommend } from './services/recommend.js';
import { httpError, clamp } from './util.js';

const router = Router();
const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);
const AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const ACCOUNT_LOGIN_FAILURE_LIMIT = 5;
const IP_LOGIN_FAILURE_LIMIT = 75;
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

async function recommendForUser(data, excludedIds = [], count = 6) {
  if (!data.devices.length) throw httpError(400, 'Add at least one device first.');
  if (!data.library.length) throw httpError(400, 'Rate a few games first.');
  const excluded = new Set([
    ...data.library.map((game) => String(game.id)),
    ...data.wishlist.map((game) => String(game.id)),
    ...data.rejected,
    ...excludedIds.map(String),
  ]);
  const candidates = [...new Map(
    (await popularGames(platformIds(data.devices)))
      .filter((game) => !excluded.has(String(game.id)))
      .map((game) => [String(game.id), game]),
  ).values()];
  return recommend(data.library, candidates, count);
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
  const user = await registerAccount(req.body?.email, req.body?.password);
  const token = await createLoginSession(user.id);
  setSessionCookie(res, token);
  res.status(201).json({ user });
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
    const token = await createLoginSession(user.id);
    setSessionCookie(res, token);
    res.json({ user });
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

router.post('/auth/logout', wrap(async (req, res) => {
  await destroyRequestSession(req, res);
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
  const entry = {
    id: game.id,
    name: game.name,
    image: game.image || null,
    genres: Array.isArray(game.genres) ? game.genres : [],
    rating: clamp(Number(rating) || 5, 1, 10),
    liked: String(liked).slice(0, 500),
    hated: String(hated).slice(0, 500),
  };
  db.library = [...db.library.filter((g) => g.id !== entry.id), entry];
  await saveUserData(req.user.id, db);
  res.status(201).json(entry);
}));

router.delete('/library/:id', requireAuth, wrap(async (req, res) => {
  const db = await loadUserData(req.user.id);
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
