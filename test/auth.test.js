import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createLoginSession,
  getRequestUser,
  loginAccount,
  registerAccount,
} from '../src/services/auth.js';
import { loadUserData, saveUserData, setEmailVerified } from '../src/services/store.js';

test('accounts have isolated libraries and can resume a secure session', async () => {
  const previousFile = process.env.DATA_FILE;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gamehub-auth-'));
  process.env.DATA_FILE = path.join(directory, 'db.json');
  try {
    const first = await registerAccount('Player@example.com', 'correct horse battery');
    const second = await registerAccount('another@example.com', 'another secure password');
    await setEmailVerified(first.id);
    await setEmailVerified(second.id);
    await saveUserData(first.id, { devices: ['pc'], library: [{ id: 1, name: 'Game' }] });

    assert.deepEqual(await loadUserData(first.id), {
      devices: ['pc'],
      library: [{ id: 1, name: 'Game' }],
      wishlist: [],
      rejected: [],
      ignoredSteamApps: [],
    });
    assert.deepEqual(await loadUserData(second.id), {
      devices: [],
      library: [],
      wishlist: [],
      rejected: [],
      ignoredSteamApps: [],
    });
    assert.deepEqual(await loginAccount('PLAYER@example.com', 'correct horse battery'), {
      id: first.id,
      email: 'player@example.com',
      emailVerified: true,
      totpEnabled: false,
    });

    const token = await createLoginSession(first.id);
    const clearedCookies = [];
    const user = await getRequestUser(
      { get: () => `gamehub_session=${token}` },
      { append: (_name, value) => clearedCookies.push(value) },
    );
    assert.deepEqual(user, {
      id: first.id,
      email: 'player@example.com',
      emailVerified: true,
      totpEnabled: false,
    });
    assert.deepEqual(clearedCookies, []);
  } finally {
    if (previousFile === undefined) delete process.env.DATA_FILE;
    else process.env.DATA_FILE = previousFile;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
