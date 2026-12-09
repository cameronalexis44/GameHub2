import { httpError, trimToSentence } from '../util.js';

const BASE = 'https://api.rawg.io/api';
const SEARCH_CACHE_TTL_MS = 60_000;
const SEARCH_CACHE_LIMIT = 100;
const searchCache = new Map();
const pendingSearches = new Map();

// RAWG genre and tag IDs; tags cover game traits that aren't genres.
export const GAME_TYPES = [
  { key: 'all', label: 'All types' },
  { key: 'fps', label: 'FPS', genres: [2], tags: [8] },
  { key: 'story-rich', label: 'Story-rich', tags: [118] },
  { key: 'choices-matter', label: 'Choices matter', tags: [145] },
  { key: 'horror', label: 'Horror', tags: [16] },
  { key: 'co-op', label: 'Co-op', tags: [18] },
  { key: 'action', label: 'Action', genres: [4] },
  { key: 'adventure', label: 'Adventure', genres: [3] },
  { key: 'rpg', label: 'RPG', genres: [5] },
  { key: 'strategy', label: 'Strategy', genres: [10] },
  { key: 'shooter', label: 'Shooter', genres: [2] },
  { key: 'casual', label: 'Casual', genres: [40] },
  { key: 'simulation', label: 'Simulation', genres: [14] },
  { key: 'puzzle', label: 'Puzzle', genres: [7] },
  { key: 'arcade', label: 'Arcade', genres: [11] },
  { key: 'platformer', label: 'Platformer', genres: [83] },
  { key: 'racing', label: 'Racing', genres: [1] },
  { key: 'sports', label: 'Sports', genres: [15] },
  { key: 'fighting', label: 'Fighting', genres: [6] },
  { key: 'indie', label: 'Indie', genres: [51] },
  { key: 'family', label: 'Family', genres: [19] },
  { key: 'mmo', label: 'Massively multiplayer', genres: [59] },
  { key: 'board-games', label: 'Board games', genres: [28] },
  { key: 'card', label: 'Card games', genres: [17] },
  { key: 'educational', label: 'Educational', genres: [34] },
];

async function get(pathname, params = {}) {
  if (!process.env.RAWG_API_KEY) throw httpError(500, 'RAWG_API_KEY is not set. See .env.example.');
  const url = new URL(BASE + pathname);
  url.searchParams.set('key', process.env.RAWG_API_KEY);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }
  const res = await fetch(url);
  if (!res.ok) throw httpError(502, `RAWG request failed (${res.status})`);
  return res.json();
}

export const slim = (g) => ({
  id: g.id,
  name: g.name,
  image: g.background_image || null,
  released: g.released || null,
  metacritic: g.metacritic ?? null,
  popularity: g.added || 0,
  genres: (g.genres || []).map((x) => x.name),
  platforms: (g.platforms || []).map((p) => p.platform.name),
});

function normalizeTitle(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function rankSearchResults(query, games) {
  const search = normalizeTitle(query);
  return games
    .map((game) => {
      const title = normalizeTitle(game.name);
      const match = !search ? 0
        : title === search ? 3
          : title.startsWith(search) ? 2
            : title.includes(search) ? 1
              : 0;
      return { game, match };
    })
    .sort((a, b) =>
      b.match - a.match
      || Number(Boolean(b.game.image)) - Number(Boolean(a.game.image))
      || (b.game.popularity || 0) - (a.game.popularity || 0)
      || (b.game.metacritic || 0) - (a.game.metacritic || 0)
      || a.game.name.localeCompare(b.game.name),
    )
    .map(({ game }) => game);
}

export async function searchGames(query, platformIds = [], type = 'all') {
  const gameType = GAME_TYPES.find((item) => item.key === type);
  if (!gameType) throw httpError(400, 'Unknown game type.');
  const platforms = [...platformIds].sort((a, b) => String(a).localeCompare(String(b)));
  const search = query.trim();
  const key = JSON.stringify([search.toLowerCase(), platforms, type]);
  const cached = searchCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.results;
  if (cached) searchCache.delete(key);
  if (pendingSearches.has(key)) return pendingSearches.get(key);

  const request = (async () => {
    const data = await get('/games', {
      search,
      platforms: platforms.join(','),
      search_precise: search ? true : undefined,
      ordering: '-added',
      page_size: 20,
      genres: gameType.genres?.join(','),
      tags: gameType.tags?.join(','),
    });
    const results = rankSearchResults(search, (data.results || []).map(slim)).slice(0, 12);
    searchCache.set(key, { results, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS });
    if (searchCache.size > SEARCH_CACHE_LIMIT) {
      searchCache.delete(searchCache.keys().next().value);
    }
    return results;
  })();
  pendingSearches.set(key, request);
  try {
    return await request;
  } finally {
    pendingSearches.delete(key);
  }
}

// Popular, well-reviewed games on the user's platforms.
export async function popularGames(platformIds = [], pages = 2) {
  const out = [];
  for (let page = 1; page <= pages; page++) {
    const data = await get('/games', {
      platforms: platformIds.join(','),
      ordering: '-added',
      metacritic: '70,100',
      page_size: 40,
      page,
    });
    out.push(...(data.results || []).map(slim));
  }
  return out;
}

export async function gameDetails(id) {
  const [d, s] = await Promise.all([get(`/games/${id}`), get(`/games/${id}/stores`)]);
  const storeNames = new Map((d.stores || []).map((x) => [x.store.id, x.store.name]));
  return {
    ...slim(d),
    description: trimToSentence(d.description_raw || 'No description available.'),
    website: d.website || null,
    buyLinks: (s.results || [])
      .filter((x) => x.url)
      .map((x) => ({ store: storeNames.get(x.store_id) || 'Store', url: x.url })),
  };
}
