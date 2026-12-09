// PC price comparison via CheapShark (free, no key): https://apidocs.cheapshark.com
// It aggregates Steam, GOG, Humble, Fanatical, GreenManGaming and other
// authorized stores, so results come from an allow-listed set of trusted sellers.
const API = 'https://www.cheapshark.com/api/1.0';

let storeCache = null;
async function stores() {
  if (storeCache) return storeCache;
  const res = await fetch(`${API}/stores`);
  if (!res.ok) return new Map();
  storeCache = new Map((await res.json()).map((s) => [s.storeID, s.storeName]));
  return storeCache;
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export async function findBestPrice(title) {
  const res = await fetch(`${API}/games?title=${encodeURIComponent(title)}&limit=10`);
  if (!res.ok) throw new Error(`CheapShark request failed (${res.status})`);
  const matches = await res.json();
  if (!matches.length) return null;

  const match = matches.find((m) => norm(m.external) === norm(title)) || matches[0];
  const detail = await (await fetch(`${API}/games?id=${match.gameID}`)).json();
  const names = await stores();

  const deals = (detail.deals || [])
    .map((d) => ({
      store: names.get(d.storeID) || 'Store',
      price: Number(d.price),
      retailPrice: Number(d.retailPrice),
      savings: Math.round(Number(d.savings)),
      url: `https://www.cheapshark.com/redirect?dealID=${d.dealID}`,
    }))
    .sort((a, b) => a.price - b.price);

  if (!deals.length) return null;
  return {
    title: match.external,
    cheapestEver: Number(detail.cheapestPriceEver?.price) || null,
    best: deals[0],
    deals: deals.slice(0, 6),
  };
}
