import { httpError } from '../util.js';

export const STEAM_OPENID_ENDPOINT = 'https://steamcommunity.com/openid/login';
const STEAM_API_ENDPOINT = 'https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/';

export async function verifySteamOpenId(query, expectedReturnTo) {
  const claimedId = query['openid.claimed_id'];
  const nonce = query['openid.response_nonce'];
  const steamIdMatch = /^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/.exec(claimedId || '');
  const nonceTimestamp = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)/.exec(nonce || '');
  const nonceTime = nonceTimestamp ? Date.parse(nonceTimestamp[1]) : NaN;
  const now = Date.now();

  if (
    query['openid.ns'] !== 'http://specs.openid.net/auth/2.0'
    || query['openid.mode'] !== 'id_res'
    || query['openid.op_endpoint'] !== STEAM_OPENID_ENDPOINT
    || query['openid.identity'] !== claimedId
    || query['openid.return_to'] !== expectedReturnTo
    || !steamIdMatch
    || !Number.isFinite(nonceTime)
    || nonceTime > now + 5 * 60 * 1000
    || now - nonceTime > 10 * 60 * 1000
  ) {
    throw httpError(400, 'Steam sign-in could not be verified. Please try linking again.');
  }

  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (!key.startsWith('openid.')) continue;
    if (typeof value !== 'string') {
      throw httpError(400, 'Steam sign-in response is invalid.');
    }
    form.set(key, value);
  }
  form.set('openid.mode', 'check_authentication');

  let response;
  try {
    response = await fetch(STEAM_OPENID_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw httpError(502, 'Could not reach Steam to verify sign-in. Please try again.');
  }
  if (!response.ok) throw httpError(502, 'Steam sign-in verification failed.');
  const body = await response.text();
  if (!/^is_valid:true\s*$/m.test(body)) {
    throw httpError(401, 'Steam sign-in was not valid. Please try linking again.');
  }
  return steamIdMatch[1];
}

export async function fetchOwnedSteamGames(steamId, apiKey) {
  if (!apiKey) throw httpError(503, 'Steam import is not configured on this site.');
  const url = new URL(STEAM_API_ENDPOINT);
  url.searchParams.set('key', apiKey);
  url.searchParams.set('steamid', steamId);
  url.searchParams.set('include_appinfo', 'true');
  url.searchParams.set('include_played_free_games', 'true');

  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(12_000) });
  } catch {
    throw httpError(502, 'Could not reach Steam to import games. Please try again.');
  }
  if (!response.ok) throw httpError(502, `Steam game import failed (${response.status}).`);
  let data;
  try {
    data = await response.json();
  } catch {
    throw httpError(502, 'Steam returned an unreadable library response. Please try again.');
  }
  if (!Array.isArray(data.response?.games)) {
    throw httpError(
      422,
      'Steam did not return this library. Set your Steam game details to Public and try again.',
    );
  }
  return data.response.games;
}
