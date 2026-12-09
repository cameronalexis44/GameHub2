# Gamehub

Tell Gamehub which devices you play on, add the games you own, rate them, and write a line about what you liked and hated. An AI reads your notes and suggests games you'll probably enjoy, weighted by popularity. Open any game for a short description and where to buy it. On PC, Gamehub also finds the cheapest price across trusted stores.

## Features

- **Devices:** pick the platforms you play on (PC, PS5, Xbox, Switch, mobile, and more). Search and suggestions are limited to those platforms.
- **Browse by type:** browse or filter searches by genres and game traits, including FPS, story-rich, choices matter, horror, and co-op.
- **Personal accounts:** create an account to keep your devices and library private to you.
- **Library:** add owned games, rate 1-10, and note what you liked and hated. Link Steam to import games and playtime, including games with zero recorded playtime.
- **AI suggestions:** Claude or a local Ollama model reads your ratings and notes and picks from a pool of popular, well-reviewed games on your platforms. Without either AI provider, a genre and popularity ranking is used instead.
- **Want to play:** save recommendations to a personal list. Skip a suggestion to get a replacement; skipped games stay excluded until you reset them.
- **Game page:** short description plus store links for every platform.
- **PC price finder:** lists the cheapest current deals from authorized stores (Steam, GOG, Humble, Fanatical, and others) with direct links.

## Quick start

Requires Node.js 18.18 or newer.

```bash
git clone https://github.com/<you>/gamehub.git
cd gamehub
npm install
cp .env.example .env     # then add your API key or configure Ollama
npm start
```

Open http://localhost:3000 and create an account. Local development stores accounts and libraries in `data/db.json`.

For free, local AI recommendations, install [Ollama](https://ollama.com/), download a model with `ollama pull llama3.2`, and set `OLLAMA_MODEL=llama3.2` in `.env`. Keep Ollama running while using Gamehub. A local Ollama setup does not need an API key. If both providers are configured, Gamehub uses Anthropic.

| Variable | Required | Purpose |
| --- | --- | --- |
| `RAWG_API_KEY` | yes | Game catalog, descriptions, popularity, store links. Free at https://rawg.io/apidocs |
| `STEAM_API_KEY` | no | Enables Steam account linking and library imports. Create a key at https://steamcommunity.com/dev/apikey |
| `APP_URL` | no | Canonical app URL used for Steam OpenID callbacks, e.g. `https://your-app.vercel.app` |
| `ANTHROPIC_API_KEY` | no | Enables AI recommendations; takes priority over Ollama |
| `ANTHROPIC_MODEL` | no | Defaults to `claude-sonnet-5-5` |
| `OLLAMA_MODEL` | no | Local model name, e.g. `llama3.2`; enables Ollama when no Anthropic key is set |
| `OLLAMA_BASE_URL` | no | Ollama server URL; defaults to `http://localhost:11434` |
| `PORT` | no | Defaults to 3000 |

## Public deployment

Deploy this as a Node.js web service with a managed PostgreSQL database; static-only hosting is not sufficient. Configure the host to run `npm ci` and `npm start`, then set `NODE_ENV=production`, `DATABASE_URL`, and `RAWG_API_KEY` in its secret environment settings. The app creates its tables on startup. Use HTTPS so secure session cookies work. Never commit `.env` or database credentials.

To enable Steam imports, also set `STEAM_API_KEY` and `APP_URL` in the hosting provider's secret environment settings. `APP_URL` must be the canonical HTTPS deployment origin (without a path). Users link through Steam OpenID; Gamehub never asks for their Steam password. Steam's **Game details** privacy setting must be Public. Gamehub imports the library and playtime on linking, and users can sync again later. Imported games start unrated, can be rated or removed, and removed Steam games stay excluded from future syncs. Unlinking Steam does not delete already imported games. Steam's API may omit unplayed free-to-play games.

When `DATABASE_URL` is set, each account's devices and library are stored separately in PostgreSQL. Without it, local development uses the single-instance JSON file. A production deployment must use PostgreSQL; the server will refuse to start in production without `DATABASE_URL`.

Login failures are throttled per email and per source IP. A successful login clears that email's failure count; a separate, higher IP cap still applies across a shared network.

Ollama running in a developer's Codespace is not available to a deployed service. For hosted AI recommendations, configure an Anthropic API key or connect `OLLAMA_BASE_URL` to a separately hosted Ollama service. Without either provider, recommendations use the built-in ranking.

Accounts currently do not have email verification or password recovery. Add an email delivery provider and recovery flow before relying on accounts for valuable data.

## How it works

```
public/            Vanilla JS frontend (no build step)
src/server.js      Express app
src/routes.js      REST API
src/services/
  rawg.js          Catalog, details, store links (RAWG)
  prices.js        PC price comparison (CheapShark)
  recommend.js     AI ranking + offline fallback
  store.js         PostgreSQL persistence, local JSON fallback
  auth.js          Password hashing and account sessions
```

### API

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/auth/register` | Create an account and sign in |
| POST | `/api/auth/login` | Sign in |
| POST | `/api/auth/logout` | Sign out |
| GET | `/api/auth/me` | Get the current account |
| GET / PUT | `/api/devices` | Read or set your platforms |
| GET | `/api/games/search?q=&type=` | Search or browse by game type |
| GET | `/api/games/:id` | Details, buy links, PC price comparison |
| GET / POST | `/api/library` | List or add/update a rated game |
| DELETE | `/api/library/:id` | Remove a game |
| GET | `/api/steam/account` | Get Steam link status |
| GET | `/api/steam/link` | Start Steam OpenID linking |
| GET | `/api/steam/callback` | Complete Steam linking |
| POST | `/api/steam/sync` | Import or refresh Steam library and playtime |
| DELETE | `/api/steam/link` | Unlink Steam without deleting imported games |
| GET / POST | `/api/wishlist` | List or save a game to Want to Play |
| DELETE | `/api/wishlist/:id` | Remove a game from Want to Play |
| GET | `/api/recommendations` | Suggestions based on your library |
| POST | `/api/recommendations/:id/reject` | Skip a suggestion and get a replacement |
| DELETE | `/api/recommendations/rejected` | Allow previously skipped games to be suggested again |

Library, Want to Play, device, search, game details, and recommendation routes require a signed-in account.

## Notes and limits

- **Price source:** deals.gg doesn't offer a public API that I'm aware of, so prices come from CheapShark, which aggregates the same kind of authorized stores. To add another source, return the same shape from `findBestPrice` in `src/services/prices.js`.
- **Console prices:** only PC has price comparison; other platforms show store links from RAWG.
- Store links and prices change often. Always confirm at checkout.

## Tests

```bash
npm test
```

## Possible future features

Wishlists with price alerts and a "play next" queue.

## License

MIT
