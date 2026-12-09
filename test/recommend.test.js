import test from 'node:test';
import assert from 'node:assert/strict';
import { heuristicRank, recommend } from '../src/services/recommend.js';
import { trimToSentence } from '../src/util.js';

test('heuristicRank favors genres the player rated highly', () => {
  const library = [
    { name: 'A', genres: ['RPG'], rating: 10 },
    { name: 'B', genres: ['Sports'], rating: 2 },
  ];
  const candidates = [
    { id: 1, name: 'Sports Game', genres: ['Sports'], popularity: 5000, metacritic: 90 },
    { id: 2, name: 'RPG Game', genres: ['RPG'], popularity: 500, metacritic: 80 },
  ];
  const [top] = heuristicRank(library, candidates, 1);
  assert.equal(top.id, 2);
});

test('recommend uses configured Ollama model and only returns known candidates', async () => {
  const oldModel = process.env.OLLAMA_MODEL;
  const oldApiKey = process.env.ANTHROPIC_API_KEY;
  const oldFetch = globalThis.fetch;
  process.env.OLLAMA_MODEL = 'llama3.2';
  delete process.env.ANTHROPIC_API_KEY;
  globalThis.fetch = async (url, options) => {
    assert.equal(url.href, 'http://localhost:11434/api/chat');
    assert.equal(JSON.parse(options.body).model, 'llama3.2');
    return {
      ok: true,
      json: async () => ({
        message: { content: '{"id":1,"reason":"Matches your RPG favorites."}' },
      }),
    };
  };
  try {
    const result = await recommend(
      [{ name: 'RPG', genres: ['RPG'], rating: 9 }],
      [
        { id: 1, name: 'AI Candidate', genres: ['RPG'], popularity: 30 },
        { id: 2, name: 'Fallback Candidate', genres: ['RPG'], popularity: 20 },
        { id: 3, name: 'Another Candidate', genres: ['RPG'], popularity: 10 },
      ],
    );
    assert.equal(result.source, 'mixed');
    assert.equal(result.games.length, 3);
    assert.equal(result.games[0].id, 1);
    assert.equal(new Set(result.games.map((game) => game.id)).size, 3);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldModel === undefined) delete process.env.OLLAMA_MODEL;
    else process.env.OLLAMA_MODEL = oldModel;
    if (oldApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = oldApiKey;
  }
});

test('trimToSentence shortens long text', () => {
  const long = 'Sentence one. '.repeat(100);
  assert.ok(trimToSentence(long, 300).length <= 301);
});
