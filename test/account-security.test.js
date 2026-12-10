import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import routes from '../src/routes.js';
import { loadUserData, saveUserData } from '../src/services/store.js';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function currentTotp(secret, now = Date.now()) {
  let bits = 0;
  let value = 0;
  const key = [];
  for (const character of secret) {
    value = (value << 5) | BASE32.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      key.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const digest = createHmac('sha1', Buffer.from(key)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

function tokenFromEmail(email) {
  const url = email.text.match(/https?:\/\/\S+/)?.[0];
  assert.ok(url, 'email body contains an action link');
  return new URL(url).searchParams.get('token');
}

function cookieFrom(response, name) {
  const cookie = (response.headers.get('set-cookie') || '')
    .match(new RegExp(`${name}=[^;,]*`))?.[0];
  assert.ok(cookie, `${name} cookie is present`);
  return cookie;
}

test('verification, password reset, TOTP, recovery, and account deletion work end to end', async () => {
  const env = {
    DATA_FILE: process.env.DATA_FILE,
    APP_URL: process.env.APP_URL,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    AUTH_ENCRYPTION_KEY: process.env.AUTH_ENCRYPTION_KEY,
  };
  const previousFetch = globalThis.fetch;
  const previousDateNow = Date.now;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gamehub-security-'));
  process.env.DATA_FILE = path.join(directory, 'db.json');
  process.env.APP_URL = 'https://gamehub.example';
  process.env.RESEND_API_KEY = 'test-resend-key';
  process.env.EMAIL_FROM = 'Gamehub <test@example.com>';
  process.env.AUTH_ENCRYPTION_KEY = 'cd'.repeat(32);

  const outbox = [];
  globalThis.fetch = async (input, options) => {
    if (new URL(input).hostname === 'api.resend.com') {
      outbox.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ id: `email-${outbox.length}` }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return previousFetch(input, options);
  };

  const app = express();
  app.use(express.json());
  app.use('/api', routes);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = `${origin}/api`;
  const request = (route, options = {}) => fetch(base + route, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.method && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(options.method)
        ? { Origin: origin }
        : {}),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...options.headers,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  try {
    const registration = await request('/auth/register', {
      method: 'POST',
      body: { email: 'security@example.com', password: 'a memorable passphrase' },
    });
    assert.equal(registration.status, 201);
    assert.equal((await request('/auth/login', {
      method: 'POST',
      body: { email: 'security@example.com', password: 'a memorable passphrase' },
    })).status, 403);

    const verification = await request(
      `/auth/verify?token=${encodeURIComponent(tokenFromEmail(outbox[0]))}`,
      { redirect: 'manual' },
    );
    assert.equal(verification.status, 302);
    const login = await request('/auth/login', {
      method: 'POST',
      body: { email: 'security@example.com', password: 'a memorable passphrase' },
    });
    assert.equal(login.status, 200);
    const loginData = await login.json();
    const userId = loginData.user.id;
    let sessionCookie = cookieFrom(login, 'gamehub_session');
    await saveUserData(userId, {
      devices: ['pc'],
      library: [{ id: 'secret-game', name: 'Private Game' }],
    });

    const resetRequest = await request('/auth/password-reset/request', {
      method: 'POST',
      body: { email: 'security@example.com' },
    });
    assert.equal(resetRequest.status, 202);
    const resetToken = tokenFromEmail(outbox[1]);
    const resetRedirect = await request(
      `/auth/password-reset?token=${encodeURIComponent(resetToken)}`,
      { redirect: 'manual' },
    );
    assert.equal(new URL(resetRedirect.headers.get('location')).searchParams.get('reset'), resetToken);
    assert.equal((await request('/auth/password-reset/complete', {
      method: 'POST',
      body: { token: resetToken, password: 'short' },
    })).status, 400);
    const resetComplete = await request('/auth/password-reset/complete', {
      method: 'POST',
      body: { token: resetToken, password: 'a different secure passphrase' },
    });
    assert.equal(resetComplete.status, 200);
    assert.equal((await request('/auth/password-reset/complete', {
      method: 'POST',
      body: { token: resetToken, password: 'a third secure passphrase' },
    })).status, 400);
    assert.equal((await request('/library', { headers: { Cookie: sessionCookie } })).status, 401);

    const newLogin = await request('/auth/login', {
      method: 'POST',
      body: { email: 'security@example.com', password: 'a different secure passphrase' },
    });
    assert.equal(newLogin.status, 200);
    sessionCookie = cookieFrom(newLogin, 'gamehub_session');
    const setup = await request('/auth/2fa/setup', { method: 'POST', cookie: sessionCookie });
    assert.equal(setup.status, 200);
    const { secret } = await setup.json();
    const enable = await request('/auth/2fa/enable', {
      method: 'POST',
      cookie: sessionCookie,
      body: { code: currentTotp(secret) },
    });
    assert.equal(enable.status, 200);
    const { recoveryCodes } = await enable.json();
    assert.equal(recoveryCodes.length, 10);
    const fixtureNow = (Math.floor(previousDateNow() / 30_000) + 1) * 30_000 + 100;
    Date.now = () => fixtureNow;

    await request('/auth/logout', { method: 'POST', cookie: sessionCookie });
    const challengeLogin = await request('/auth/login', {
      method: 'POST',
      body: { email: 'security@example.com', password: 'a different secure passphrase' },
    });
    assert.deepEqual(await challengeLogin.json(), { requiresTwoFactor: true });
    const challengeCookie = cookieFrom(challengeLogin, 'gamehub_2fa');
    const secondFactorLogin = await request('/auth/2fa/verify', {
      method: 'POST',
      cookie: challengeCookie,
      body: { code: recoveryCodes[0] },
    });
    assert.equal(secondFactorLogin.status, 200);
    sessionCookie = cookieFrom(secondFactorLogin, 'gamehub_session');

    await request('/auth/logout', { method: 'POST', cookie: sessionCookie });
    const nextChallenge = await request('/auth/login', {
      method: 'POST',
      body: { email: 'security@example.com', password: 'a different secure passphrase' },
    });
    const nextChallengeCookie = cookieFrom(nextChallenge, 'gamehub_2fa');
    const rejectedRecovery = await request('/auth/2fa/verify', {
      method: 'POST',
      cookie: nextChallengeCookie,
      body: { code: recoveryCodes[0] },
    });
    assert.equal(rejectedRecovery.status, 401);
    const totpLogin = await request('/auth/2fa/verify', {
      method: 'POST',
      cookie: nextChallengeCookie,
      body: { code: currentTotp(secret) },
    });
    assert.equal(totpLogin.status, 200);
    sessionCookie = cookieFrom(totpLogin, 'gamehub_session');

    await request('/auth/logout', { method: 'POST', cookie: sessionCookie });
    const replayChallenge = await request('/auth/login', {
      method: 'POST',
      body: { email: 'security@example.com', password: 'a different secure passphrase' },
    });
    const replayChallengeCookie = cookieFrom(replayChallenge, 'gamehub_2fa');
    const replayedTotp = await request('/auth/2fa/verify', {
      method: 'POST',
      cookie: replayChallengeCookie,
      body: { code: currentTotp(secret) },
    });
    assert.equal(replayedTotp.status, 401);
    const recoveryLogin = await request('/auth/2fa/verify', {
      method: 'POST',
      cookie: replayChallengeCookie,
      body: { code: recoveryCodes[1] },
    });
    assert.equal(recoveryLogin.status, 200);
    sessionCookie = cookieFrom(recoveryLogin, 'gamehub_session');

    const deletionWithoutFactor = await request('/auth/account', {
      method: 'DELETE',
      cookie: sessionCookie,
      body: { password: 'a different secure passphrase' },
    });
    assert.equal(deletionWithoutFactor.status, 401);

    const disable = await request('/auth/2fa/disable', {
      method: 'POST',
      cookie: sessionCookie,
      body: {
        password: 'a different secure passphrase',
        code: recoveryCodes[2],
      },
    });
    assert.equal(disable.status, 204);
    assert.deepEqual(await (await request('/auth/security', {
      headers: { Cookie: sessionCookie },
    })).json(), { emailVerified: true, twoFactorEnabled: false });

    const deletion = await request('/auth/account', {
      method: 'DELETE',
      cookie: sessionCookie,
      body: { password: 'a different secure passphrase' },
    });
    assert.equal(deletion.status, 204);
    assert.equal((await request('/auth/login', {
      method: 'POST',
      body: { email: 'security@example.com', password: 'a different secure passphrase' },
    })).status, 401);
    assert.deepEqual(await loadUserData(userId), {
      devices: [],
      library: [],
      wishlist: [],
      rejected: [],
      ignoredSteamApps: [],
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = previousFetch;
    Date.now = previousDateNow;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
