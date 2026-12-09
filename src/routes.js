import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { PLATFORMS, platformIds } from './platforms.js';
import { loadUserData, saveUserData } from './services/store.js';
import {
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
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many account attempts. Please wait a while and try again.' },
});
const catalogLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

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

router.post('/auth/register', authLimiter, wrap(async (req, res) => {
  const user = await registerAccount(req.body?.email, req.body?.password);
  const token = await createLoginSession(user.id);
  setSessionCookie(res, token);
  res.status(201).json({ user });
}));

router.post('/auth/login', authLimiter, wrap(async (req, res) => {
  const user = await loginAccount(req.body?.email, req.body?.password);
  const token = await createLoginSession(user.id);
  setSessionCookie(res, token);
  res.json({ user });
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

// Recommendations -------------------------------------------------------
router.get('/recommendations', requireAuth, wrap(async (req, res) => {
  const db = await loadUserData(req.user.id);
  if (!db.devices.length) throw httpError(400, 'Add at least one device first.');
  if (!db.library.length) throw httpError(400, 'Rate a few games first.');
  const owned = new Set(db.library.map((g) => g.id));
  const candidates = (await popularGames(platformIds(db.devices))).filter((g) => !owned.has(g.id));
  res.json(await recommend(db.library, candidates));
}));

export default router;
