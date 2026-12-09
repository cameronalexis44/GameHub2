import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';

const file = () => process.env.DATA_FILE || path.join(process.cwd(), 'data', 'db.json');
const AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const emptyData = () => ({
  devices: [],
  library: [],
  wishlist: [],
  rejected: [],
  ignoredSteamApps: [],
});
const emptyStore = () => ({
  users: [],
  sessions: [],
  accounts: {},
  authFailures: {},
  steamAccounts: {},
  steamLinkStates: {},
});

function normalizeUserData(data = {}) {
  return {
    ...emptyData(),
    ...data,
    devices: Array.isArray(data.devices) ? data.devices : [],
    library: Array.isArray(data.library) ? data.library : [],
    wishlist: Array.isArray(data.wishlist) ? data.wishlist : [],
    rejected: Array.isArray(data.rejected) ? data.rejected.map(String) : [],
    ignoredSteamApps: Array.isArray(data.ignoredSteamApps || data.ignored_steam_apps)
      ? (data.ignoredSteamApps || data.ignored_steam_apps).map(String)
      : [],
  };
}

let pool;
let localQueue = Promise.resolve();

function getPool() {
  if (!process.env.DATABASE_URL) return null;
  pool ??= new Pool({ connectionString: process.env.DATABASE_URL });
  return pool;
}

function parseLocalStore(text) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Local data file must contain a JSON object.');
  }
  const legacyData = !parsed.accounts && Array.isArray(parsed.library)
    ? { devices: parsed.devices || [], library: parsed.library }
    : undefined;
  const db = {
    ...emptyStore(),
    ...parsed,
    users: parsed.users || [],
    sessions: parsed.sessions || [],
    accounts: parsed.accounts || {},
    authFailures: parsed.authFailures || {},
    steamAccounts: parsed.steamAccounts || {},
    steamLinkStates: parsed.steamLinkStates || {},
    legacyData: parsed.legacyData || legacyData,
  };
  delete db.devices;
  delete db.library;
  return db;
}

async function readLocalStore() {
  try {
    return parseLocalStore(await fs.readFile(file(), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return emptyStore();
    throw err;
  }
}

async function writeLocalStore(db) {
  const filename = file();
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(db, null, 2), { mode: 0o600 });
  await fs.rename(temporary, filename);
}

function localMutation(operation) {
  const result = localQueue.then(async () => {
    const db = await readLocalStore();
    const value = await operation(db);
    await writeLocalStore(db);
    return value;
  });
  localQueue = result.catch(() => {});
  return result;
}

async function localRead(operation) {
  await localQueue;
  return operation(await readLocalStore());
}

export async function initializeStore() {
  if (process.env.NODE_ENV === 'production' && !process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL must be configured in production.');
  }
  const db = getPool();
  if (!db) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS gamehub_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS gamehub_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES gamehub_users(id) ON DELETE CASCADE,
      expires_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gamehub_sessions_expiry_idx ON gamehub_sessions (expires_at);
    CREATE TABLE IF NOT EXISTS gamehub_auth_failures (
      key_hash TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL CHECK (attempts > 0),
      window_started_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gamehub_auth_failures_window_idx
      ON gamehub_auth_failures (window_started_at);
    CREATE TABLE IF NOT EXISTS gamehub_steam_accounts (
      user_id TEXT PRIMARY KEY REFERENCES gamehub_users(id) ON DELETE CASCADE,
      steam_id TEXT NOT NULL UNIQUE,
      linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS gamehub_steam_link_states (
      state_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES gamehub_users(id) ON DELETE CASCADE,
      expires_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gamehub_steam_link_states_expiry_idx
      ON gamehub_steam_link_states (expires_at);
    CREATE TABLE IF NOT EXISTS gamehub_user_data (
      user_id TEXT PRIMARY KEY REFERENCES gamehub_users(id) ON DELETE CASCADE,
      devices JSONB NOT NULL DEFAULT '[]'::jsonb,
      library JSONB NOT NULL DEFAULT '[]'::jsonb,
      wishlist JSONB NOT NULL DEFAULT '[]'::jsonb,
      rejected JSONB NOT NULL DEFAULT '[]'::jsonb,
      ignored_steam_apps JSONB NOT NULL DEFAULT '[]'::jsonb
    );
  `);
  await db.query(`
    ALTER TABLE gamehub_user_data
      ADD COLUMN IF NOT EXISTS wishlist JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS rejected JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS ignored_steam_apps JSONB NOT NULL DEFAULT '[]'::jsonb
  `);
  await db.query('DELETE FROM gamehub_sessions WHERE expires_at <= $1', [Date.now()]);
  await db.query('DELETE FROM gamehub_auth_failures WHERE window_started_at <= $1', [
    Date.now() - AUTH_FAILURE_WINDOW_MS,
  ]);
  await db.query('DELETE FROM gamehub_steam_link_states WHERE expires_at <= $1', [Date.now()]);
}

export async function findUserByEmail(email) {
  const db = getPool();
  if (db) {
    const result = await db.query(
      'SELECT id, email, password_hash FROM gamehub_users WHERE email = $1',
      [email],
    );
    return result.rows[0] || null;
  }
  return localRead((store) => store.users.find((user) => user.email === email) || null);
}

export async function createUser(user) {
  const db = getPool();
  if (db) {
    await db.query(
      'INSERT INTO gamehub_users (id, email, password_hash) VALUES ($1, $2, $3)',
      [user.id, user.email, user.passwordHash],
    );
    return { id: user.id, email: user.email };
  }
  return localMutation((store) => {
    if (store.users.some((existing) => existing.email === user.email)) {
      const error = new Error('Account already exists.');
      error.code = '23505';
      throw error;
    }
    store.users.push({
      id: user.id,
      email: user.email,
      passwordHash: user.passwordHash,
    });
    if (store.users.length === 1 && store.legacyData) {
      store.accounts[user.id] = store.legacyData;
      delete store.legacyData;
    }
    return { id: user.id, email: user.email };
  });
}

export async function createSession(tokenHash, userId, expiresAt) {
  const db = getPool();
  if (db) {
    await db.query(
      'INSERT INTO gamehub_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [tokenHash, userId, expiresAt],
    );
    return;
  }
  await localMutation((store) => {
    store.sessions = store.sessions.filter((session) => session.tokenHash !== tokenHash);
    store.sessions.push({ tokenHash, userId, expiresAt });
  });
}

export async function findSessionUser(tokenHash) {
  const db = getPool();
  if (db) {
    const result = await db.query(`
      SELECT users.id, users.email
      FROM gamehub_sessions AS sessions
      JOIN gamehub_users AS users ON users.id = sessions.user_id
      WHERE sessions.token_hash = $1 AND sessions.expires_at > $2
    `, [tokenHash, Date.now()]);
    return result.rows[0] || null;
  }
  return localRead((store) => {
    const session = store.sessions.find(
      (item) => item.tokenHash === tokenHash && item.expiresAt > Date.now(),
    );
    if (!session) return null;
    const user = store.users.find((item) => item.id === session.userId);
    return user ? { id: user.id, email: user.email } : null;
  });
}

export async function deleteSession(tokenHash) {
  const db = getPool();
  if (db) {
    await db.query('DELETE FROM gamehub_sessions WHERE token_hash = $1', [tokenHash]);
    return;
  }
  await localMutation((store) => {
    store.sessions = store.sessions.filter((session) => session.tokenHash !== tokenHash);
  });
}

export async function getAuthFailureState(keyHash) {
  const db = getPool();
  if (db) {
    const result = await db.query(
      'SELECT attempts, window_started_at FROM gamehub_auth_failures WHERE key_hash = $1',
      [keyHash],
    );
    const row = result.rows[0];
    return row
      ? { attempts: Number(row.attempts), windowStartedAt: Number(row.window_started_at) }
      : null;
  }
  return localRead((store) => store.authFailures[keyHash] || null);
}

export async function recordAuthFailure(keyHash, now, windowMs) {
  const db = getPool();
  if (db) {
    const result = await db.query(`
      INSERT INTO gamehub_auth_failures (key_hash, attempts, window_started_at)
      VALUES ($1, 1, $2)
      ON CONFLICT (key_hash) DO UPDATE SET
        attempts = CASE
          WHEN gamehub_auth_failures.window_started_at <= EXCLUDED.window_started_at - $3::bigint
            THEN 1
          ELSE gamehub_auth_failures.attempts + 1
        END,
        window_started_at = CASE
          WHEN gamehub_auth_failures.window_started_at <= EXCLUDED.window_started_at - $3::bigint
            THEN EXCLUDED.window_started_at
          ELSE gamehub_auth_failures.window_started_at
        END
      RETURNING attempts, window_started_at
    `, [keyHash, now, windowMs]);
    return {
      attempts: Number(result.rows[0].attempts),
      windowStartedAt: Number(result.rows[0].window_started_at),
    };
  }
  return localMutation((store) => {
    for (const [key, state] of Object.entries(store.authFailures)) {
      if (state.windowStartedAt <= now - windowMs) delete store.authFailures[key];
    }
    const previous = store.authFailures[keyHash];
    const expired = !previous || previous.windowStartedAt <= now - windowMs;
    const state = {
      attempts: expired ? 1 : previous.attempts + 1,
      windowStartedAt: expired ? now : previous.windowStartedAt,
    };
    store.authFailures[keyHash] = state;
    return state;
  });
}

export async function clearAuthFailures(keyHash) {
  const db = getPool();
  if (db) {
    await db.query('DELETE FROM gamehub_auth_failures WHERE key_hash = $1', [keyHash]);
    return;
  }
  await localMutation((store) => {
    delete store.authFailures[keyHash];
  });
}

export async function createSteamLinkState(stateHash, userId, expiresAt) {
  const db = getPool();
  if (db) {
    await db.query(
      'INSERT INTO gamehub_steam_link_states (state_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [stateHash, userId, expiresAt],
    );
    return;
  }
  await localMutation((store) => {
    store.steamLinkStates[stateHash] = { userId, expiresAt };
  });
}

export async function consumeSteamLinkState(stateHash, now) {
  const db = getPool();
  if (db) {
    const result = await db.query(
      'DELETE FROM gamehub_steam_link_states WHERE state_hash = $1 AND expires_at > $2 RETURNING user_id',
      [stateHash, now],
    );
    return result.rows[0]?.user_id || null;
  }
  return localMutation((store) => {
    const state = store.steamLinkStates[stateHash];
    delete store.steamLinkStates[stateHash];
    return state && state.expiresAt > now ? state.userId : null;
  });
}

export async function getSteamAccount(userId) {
  const db = getPool();
  if (db) {
    const result = await db.query(
      'SELECT steam_id FROM gamehub_steam_accounts WHERE user_id = $1',
      [userId],
    );
    return result.rows[0]?.steam_id || null;
  }
  return localRead((store) => store.steamAccounts[userId] || null);
}

export async function linkSteamAccount(userId, steamId) {
  const db = getPool();
  if (db) {
    await db.query(`
      INSERT INTO gamehub_steam_accounts (user_id, steam_id)
      VALUES ($1, $2)
      ON CONFLICT (user_id) DO UPDATE SET
        steam_id = EXCLUDED.steam_id,
        linked_at = NOW()
    `, [userId, steamId]);
    return;
  }
  await localMutation((store) => {
    const linkedUser = Object.entries(store.steamAccounts)
      .find(([id, linkedSteamId]) => id !== userId && linkedSteamId === steamId);
    if (linkedUser) {
      const error = new Error('Steam account is already linked.');
      error.code = '23505';
      throw error;
    }
    store.steamAccounts[userId] = steamId;
  });
}

export async function unlinkSteamAccount(userId) {
  const db = getPool();
  if (db) {
    await db.query('DELETE FROM gamehub_steam_accounts WHERE user_id = $1', [userId]);
    return;
  }
  await localMutation((store) => {
    delete store.steamAccounts[userId];
  });
}

export async function loadUserData(userId) {
  const db = getPool();
  if (db) {
    const result = await db.query(
      `SELECT devices, library, wishlist, rejected, ignored_steam_apps
       FROM gamehub_user_data WHERE user_id = $1`,
      [userId],
    );
    return normalizeUserData(result.rows[0]);
  }
  return localRead((store) => normalizeUserData(store.accounts[userId]));
}

export async function saveUserData(userId, data) {
  const normalized = normalizeUserData(data);
  const db = getPool();
  if (db) {
    await db.query(`
      INSERT INTO gamehub_user_data (
        user_id, devices, library, wishlist, rejected, ignored_steam_apps
      )
      VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb)
      ON CONFLICT (user_id)
      DO UPDATE SET
        devices = EXCLUDED.devices,
        library = EXCLUDED.library,
        wishlist = EXCLUDED.wishlist,
        rejected = EXCLUDED.rejected,
        ignored_steam_apps = EXCLUDED.ignored_steam_apps
    `, [
      userId,
      JSON.stringify(normalized.devices),
      JSON.stringify(normalized.library),
      JSON.stringify(normalized.wishlist),
      JSON.stringify(normalized.rejected),
      JSON.stringify(normalized.ignoredSteamApps),
    ]);
    return;
  }
  await localMutation((store) => {
    store.accounts[userId] = normalized;
  });
}
