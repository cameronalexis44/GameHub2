import test from 'node:test';
import assert from 'node:assert/strict';
import { searchGames } from '../src/services/rawg.js';

test('searchGames ranks exact, illustrated matches and caches repeated searches', async () => {
  const oldApiKey = process.env.RAWG_API_KEY;
  const oldFetch = globalThis.fetch;
  let requests = 0;
  process.env.RAWG_API_KEY = 'test-key';
  globalThis.fetch = async (url) => {
    requests++;
    assert.equal(url.searchParams.get('ordering'), '-added');
    return {
      ok: true,
      json: async () => ({
        results: [
          { id: 1, name: 'Halo Infinite', added: 5000, background_image: 'https://example.test/infinite.jpg' },
          { id: 2, name: 'Halo', added: 50, background_image: null },
          { id: 3, name: 'Halo', added: 100, background_image: 'https://example.test/halo.jpg' },
          { id: 4, name: 'Minecraft', added: 9000, background_image: 'https://example.test/minecraft.jpg' },
        ],
      }),
    };
  };
  try {
    const first = await searchGames('Halo', [4]);
    const second = await searchGames('halo', [4]);
    assert.equal(requests, 1);
    assert.deepEqual(first.map((game) => game.id), [3, 2, 1, 4]);
    assert.deepEqual(second, first);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldApiKey === undefined) delete process.env.RAWG_API_KEY;
    else process.env.RAWG_API_KEY = oldApiKey;
  }
});

test('searchGames filters genre-and-tag browse requests for FPS', async () => {
  const oldApiKey = process.env.RAWG_API_KEY;
  const oldFetch = globalThis.fetch;
  process.env.RAWG_API_KEY = 'test-key';
  globalThis.fetch = async (url) => {
    assert.equal(url.searchParams.get('genres'), '2');
    assert.equal(url.searchParams.get('tags'), '8');
    assert.equal(url.searchParams.has('search'), false);
    return { ok: true, json: async () => ({ results: [] }) };
  };
  try {
    assert.deepEqual(await searchGames('', [], 'fps'), []);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldApiKey === undefined) delete process.env.RAWG_API_KEY;
    else process.env.RAWG_API_KEY = oldApiKey;
  }
});
