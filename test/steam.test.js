import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import routes from '../src/routes.js';

test('Steam linking imports, rates, removes, and keeps removed games excluded on sync', async () => {
  const previousFile = process.env.DATA_FILE;
  const previousSteamKey = process.env.STEAM_API_KEY;
  const previousAppUrl = process.env.APP_URL;
  const previousResendKey = process.env.RESEND_API_KEY;
  const previousEmailFrom = process.env.EMAIL_FROM;
  const previousFetch = globalThis.fetch;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gamehub-steam-'));
  process.env.DATA_FILE = path.join(directory, 'db.json');
  process.env.STEAM_API_KEY = 'test-steam-key';
  process.env.APP_URL = 'https://gamehub.example';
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
  const outbox = [];
  let syncCount = 0;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'api.resend.com') {
      outbox.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ id: `email-${outbox.length}` }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.hostname === 'steamcommunity.com') {
      return new Response('is_valid:true\n');
    }
    if (url.hostname === 'api.steampowered.com') {
      syncCount++;
      const games = syncCount === 1
        ? [
          { appid: 440, name: 'Team Fortress 2', playtime_forever: 0 },
          { appid: 730, name: 'Counter-Strike 2', playtime_forever: 120 },
        ]
        : [
          { appid: 440, name: 'Team Fortress 2', playtime_forever: 15 },
          { appid: 730, name: 'Counter-Strike 2', playtime_forever: 240 },
        ];
      return new Response(JSON.stringify({ response: { games } }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return previousFetch(input, options);
  };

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
      body: { email: 'steam-test@example.com', password: 'a memorable passphrase' },
    });
    assert.equal(registration.status, 201);
    const verificationToken = new URL(outbox[0].text.match(/https?:\/\/\S+/)[0])
      .searchParams.get('token');
    const verification = await request(
      `/auth/verify?token=${encodeURIComponent(verificationToken)}`,
      { redirect: 'manual' },
    );
    assert.equal(verification.status, 302);
    const login = await request('/auth/login', {
      method: 'POST',
      body: { email: 'steam-test@example.com', password: 'a memorable passphrase' },
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const link = await request('/steam/link', { headers: { Cookie: cookie }, redirect: 'manual' });
    assert.equal(link.status, 302);
    const openIdUrl = new URL(link.headers.get('location'));
    const callbackUrl = new URL(openIdUrl.searchParams.get('openid.return_to'));
    const callbackParams = new URLSearchParams({
      state: callbackUrl.searchParams.get('state'),
      'openid.ns': 'http://specs.openid.net/auth/2.0',
      'openid.mode': 'id_res',
      'openid.op_endpoint': 'https://steamcommunity.com/openid/login',
      'openid.claimed_id': 'https://steamcommunity.com/openid/id/76561198000000000',
      'openid.identity': 'https://steamcommunity.com/openid/id/76561198000000000',
      'openid.return_to': callbackUrl.toString(),
      'openid.response_nonce': `${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}test-nonce`,
      'openid.signed': 'op_endpoint,claimed_id,identity,return_to,response_nonce',
      'openid.sig': 'test-signature',
    });
    const callback = await request(`/steam/callback?${callbackParams}`, { redirect: 'manual' });
    assert.equal(callback.status, 302);
    assert.equal(new URL(callback.headers.get('location')).searchParams.get('steam'), 'linked');

    const status = await request('/steam/account', { headers: { Cookie: cookie } });
    assert.deepEqual(await status.json(), {
      configured: true,
      linked: true,
      steamId: '76561198000000000',
    });

    const firstSync = await request('/steam/sync', { method: 'POST', cookie });
    assert.equal(firstSync.status, 200);
    assert.deepEqual(await firstSync.json(), { added: 2, updated: 0, skipped: 0 });
    let library = await (await request('/library', { headers: { Cookie: cookie } })).json();
    assert.equal(library.find((game) => game.steamAppId === '440').playtimeMinutes, 0);
    assert.equal(library.find((game) => game.steamAppId === '440').rating, null);
    assert.equal(
      library.find((game) => game.steamAppId === '440').image,
      'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/440/header.jpg',
    );

    const rate = await request('/library', {
      method: 'POST',
      cookie,
      body: { game: { id: 'steam-440', name: 'Team Fortress 2' }, rating: 8 },
    });
    assert.equal(rate.status, 201);
    assert.equal((await rate.json()).playtimeMinutes, 0);

    const rateRemaining = await request('/library', {
      method: 'POST',
      cookie,
      body: { game: { id: 'steam-730', name: 'Counter-Strike 2' }, rating: 9 },
    });
    assert.equal(rateRemaining.status, 201);

    const remove = await request('/library/steam-440', { method: 'DELETE', cookie });
    assert.equal(remove.status, 204);
    const secondSync = await request('/steam/sync', { method: 'POST', cookie });
    assert.equal(secondSync.status, 200);
    assert.deepEqual(await secondSync.json(), { added: 0, updated: 1, skipped: 1 });
    library = await (await request('/library', { headers: { Cookie: cookie } })).json();
    assert.deepEqual(library.map((game) => game.steamAppId), ['730']);
    assert.equal(library[0].playtimeMinutes, 240);
    assert.equal(library[0].rating, 9);

    const unlink = await request('/steam/link', { method: 'DELETE', cookie });
    assert.equal(unlink.status, 204);
    assert.deepEqual(await (await request('/steam/account', {
      headers: { Cookie: cookie },
    })).json(), { configured: true, linked: false, steamId: null });
    assert.equal((await (await request('/library', {
      headers: { Cookie: cookie },
    })).json()).length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previousFile === undefined) delete process.env.DATA_FILE;
    else process.env.DATA_FILE = previousFile;
    if (previousSteamKey === undefined) delete process.env.STEAM_API_KEY;
    else process.env.STEAM_API_KEY = previousSteamKey;
    if (previousAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previousAppUrl;
    if (previousResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousResendKey;
    if (previousEmailFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = previousEmailFrom;
    globalThis.fetch = previousFetch;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
