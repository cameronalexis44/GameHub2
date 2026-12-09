import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import routes from '../src/routes.js';

test('private APIs require a session and keep account data separate', async () => {
  const previousFile = process.env.DATA_FILE;
  const previousRawgKey = process.env.RAWG_API_KEY;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gamehub-routes-'));
  process.env.DATA_FILE = path.join(directory, 'db.json');
  process.env.RAWG_API_KEY = '';
  const app = express();
  app.use(express.json());
  app.use('/api', routes);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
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
    const firstCookie = firstRegistration.headers.get('set-cookie').split(';')[0];
    assert.match(firstRegistration.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);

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

    const secondRegistration = await post('/auth/register', {
      email: 'second@example.com',
      password: 'another memorable passphrase',
    });
    const secondCookie = secondRegistration.headers.get('set-cookie').split(';')[0];
    const secondLibrary = await fetch(base + '/library', {
      headers: { Cookie: secondCookie },
    });
    assert.deepEqual(await secondLibrary.json(), []);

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
    await fs.rm(directory, { recursive: true, force: true });
  }
});
