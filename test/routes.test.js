import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import routes from '../src/routes.js';
import { loadUserData } from '../src/services/store.js';

test('private APIs require a session and keep account data separate', async () => {
  const previousFile = process.env.DATA_FILE;
  const previousRawgKey = process.env.RAWG_API_KEY;
  const previousResendKey = process.env.RESEND_API_KEY;
  const previousEmailFrom = process.env.EMAIL_FROM;
  const previousAppUrl = process.env.APP_URL;
  const previousFetch = globalThis.fetch;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gamehub-routes-'));
  process.env.DATA_FILE = path.join(directory, 'db.json');
  process.env.RAWG_API_KEY = '';
  process.env.RESEND_API_KEY = 'test-resend-key';
  process.env.EMAIL_FROM = 'Gamehub <test@example.com>';
  const app = express();
  app.use(express.json());
  app.use('/api', routes);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = `${origin}/api`;
  process.env.APP_URL = origin;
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
  const post = (route, body, cookie) => fetch(base + route, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: base.replace('/api', ''),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  });
  try {
    assert.equal((await fetch(base + '/library')).status, 401);

    const firstRegistration = await post('/auth/register', {
      email: 'first@example.com',
      password: 'a memorable passphrase',
    });
    assert.equal(firstRegistration.status, 201);
    assert.equal((await post('/auth/login', {
      email: 'first@example.com',
      password: 'a memorable passphrase',
    })).status, 403);
    const firstVerificationToken = new URL(outbox[0].text.match(/https?:\/\/\S+/)[0])
      .searchParams.get('token');
    const firstVerification = await fetch(
      `${base}/auth/verify?token=${encodeURIComponent(firstVerificationToken)}`,
      { redirect: 'manual' },
    );
    assert.equal(firstVerification.status, 302);
    const firstLogin = await post('/auth/login', {
      email: 'first@example.com',
      password: 'a memorable passphrase',
    });
    assert.equal(firstLogin.status, 200);
    const firstCookie = firstLogin.headers.get('set-cookie').split(';')[0];
    const firstUser = (await firstLogin.json()).user;
    assert.match(firstLogin.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);

    const savedDevices = await fetch(base + '/devices', { headers: { Cookie: firstCookie } });
    assert.deepEqual(await savedDevices.json(), []);
    const updateDevices = await fetch(base + '/devices', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: base.replace('/api', ''),
        Cookie: firstCookie,
      },
      body: JSON.stringify({ devices: ['pc'] }),
    });
    assert.deepEqual(await updateDevices.json(), ['pc']);
    const searchResponse = await fetch(base + '/games/search?q=zelda', {
      headers: { Cookie: firstCookie },
    });
    assert.equal(searchResponse.status, 500);
    assert.match((await searchResponse.json()).error, /RAWG_API_KEY is not set/);

    const saveResponse = await fetch(base + '/library', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: base.replace('/api', ''),
        Cookie: firstCookie,
      },
      body: JSON.stringify({
        game: { id: 12, name: 'Private Game', genres: ['RPG'] },
        rating: 9,
      }),
    });
    assert.equal(saveResponse.status, 201);

    const wishlistGame = {
      id: 99,
      name: 'Want Game',
      image: 'https://media.rawg.io/want-game.jpg',
      genres: ['RPG'],
    };
    const addWishlist = await post('/wishlist', { game: wishlistGame }, firstCookie);
    assert.equal(addWishlist.status, 201);
    assert.deepEqual(await (await fetch(base + '/wishlist', {
      headers: { Cookie: firstCookie },
    })).json(), [{ ...wishlistGame, id: '99' }]);

    const secondRegistration = await post('/auth/register', {
      email: 'second@example.com',
      password: 'another memorable passphrase',
    });
    assert.equal(secondRegistration.status, 201);
    const secondVerificationToken = new URL(outbox[1].text.match(/https?:\/\/\S+/)[0])
      .searchParams.get('token');
    const secondVerification = await fetch(
      `${base}/auth/verify?token=${encodeURIComponent(secondVerificationToken)}`,
      { redirect: 'manual' },
    );
    assert.equal(secondVerification.status, 302);
    const secondLogin = await post('/auth/login', {
      email: 'second@example.com',
      password: 'another memorable passphrase',
    });
    const secondCookie = secondLogin.headers.get('set-cookie').split(';')[0];
    const secondUser = (await secondLogin.json()).user;
    const secondLibrary = await fetch(base + '/library', {
      headers: { Cookie: secondCookie },
    });
    assert.deepEqual(await secondLibrary.json(), []);
    assert.deepEqual(await (await fetch(base + '/wishlist', {
      headers: { Cookie: secondCookie },
    })).json(), []);

    process.env.RAWG_API_KEY = 'test-key';
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      if (url.hostname !== 'api.rawg.io') return previousFetch(input, options);
      const results = url.searchParams.get('page') === '1' ? [
        { id: 12, name: 'Owned Game', genres: [{ name: 'RPG' }], added: 40, metacritic: 80 },
        { id: 99, name: 'Want Game', genres: [{ name: 'RPG' }], added: 35, metacritic: 80 },
        { id: 101, name: 'Skipped Game', genres: [{ name: 'RPG' }], added: 30, metacritic: 80 },
        { id: 102, name: 'Visible Game', genres: [{ name: 'RPG' }], added: 20, metacritic: 80 },
        { id: 103, name: 'Replacement Game', genres: [{ name: 'RPG' }], added: 10, metacritic: 80 },
      ] : [];
      return new Response(JSON.stringify({ results }), {
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const reject = await post('/recommendations/101/reject', { excludeIds: [101, 102] }, firstCookie);
    assert.equal(reject.status, 200);
    assert.equal((await reject.json()).game.id, 103);
    assert.deepEqual((await loadUserData(firstUser.id)).rejected, ['101']);
    assert.deepEqual((await loadUserData(secondUser.id)).rejected, []);
    const recommendations = await fetch(base + '/recommendations', {
      headers: { Cookie: firstCookie },
    });
    const suggestedGames = (await recommendations.json()).games;
    assert.equal(suggestedGames.some((game) => game.id === 101), false);
    assert.equal(suggestedGames.some((game) => game.id === 12 || game.id === 99), false);

    const clearRejected = await fetch(base + '/recommendations/rejected', {
      method: 'DELETE',
      headers: { Cookie: firstCookie, Origin: base.replace('/api', '') },
    });
    assert.equal(clearRejected.status, 204);
    assert.deepEqual((await loadUserData(firstUser.id)).rejected, []);

    const removeWishlist = await fetch(base + '/wishlist/99', {
      method: 'DELETE',
      headers: { Cookie: firstCookie, Origin: base.replace('/api', '') },
    });
    assert.equal(removeWishlist.status, 204);
    assert.deepEqual(await (await fetch(base + '/wishlist', {
      headers: { Cookie: firstCookie },
    })).json(), []);

    for (let attempt = 0; attempt < 4; attempt++) {
      const failedLogin = await post('/auth/login', {
        email: 'first@example.com',
        password: 'wrong password',
      });
      assert.equal(failedLogin.status, 401);
    }
    const successfulLogin = await post('/auth/login', {
      email: 'first@example.com',
      password: 'a memorable passphrase',
    });
    assert.equal(successfulLogin.status, 200);

    for (let attempt = 0; attempt < 5; attempt++) {
      const failedLogin = await post('/auth/login', {
        email: 'first@example.com',
        password: 'wrong password',
      });
      assert.equal(failedLogin.status, attempt === 4 ? 429 : 401);
    }
    const otherAccountLogin = await post('/auth/login', {
      email: 'second@example.com',
      password: 'another memorable passphrase',
    });
    assert.equal(otherAccountLogin.status, 200);

    for (let attempt = 0; attempt < 65; attempt++) {
      const invalidLogin = await post('/auth/login', { email: 'invalid', password: '' });
      assert.equal(invalidLogin.status, 400);
    }
    const ipLimit = await post('/auth/login', { email: 'invalid', password: '' });
    assert.equal(ipLimit.status, 429);

    await post('/auth/logout', {}, firstCookie);
    const expiredAccess = await fetch(base + '/library', {
      headers: { Cookie: firstCookie },
    });
    assert.equal(expiredAccess.status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previousFile === undefined) delete process.env.DATA_FILE;
    else process.env.DATA_FILE = previousFile;
    if (previousRawgKey === undefined) delete process.env.RAWG_API_KEY;
    else process.env.RAWG_API_KEY = previousRawgKey;
    if (previousResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousResendKey;
    if (previousEmailFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = previousEmailFrom;
    if (previousAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previousAppUrl;
    globalThis.fetch = previousFetch;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
