const $ = (id) => document.getElementById(id);

// Tiny safe DOM builder: text is always set via textContent (API data is untrusted).
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid);
  return el;
}

async function api(path, options = {}) {
  const res = await fetch('/api' + path, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json();
  if (res.status === 401 && !path.startsWith('/auth/')) showSignIn();
  if (!res.ok) {
    const error = new Error(data.error || 'Request failed');
    error.status = res.status;
    error.code = data.code;
    throw error;
  }
  return data;
}

const state = {
  devices: [],
  library: [],
  wishlist: [],
  steamAccount: null,
  passwordResetToken: null,
  gameType: 'all',
  user: null,
};
const safeUrl = (u) => (/^https?:\/\//i.test(u) ? u : '#');
const thumb = (g, cls) => h('img', { src: g.image ? safeUrl(g.image) : '', alt: '', loading: 'lazy', class: cls });
const formatPlaytime = (minutes) => {
  const total = Math.max(0, Math.floor(Number(minutes) || 0));
  if (total < 60) return `${total} min on Steam`;
  const hours = total / 60;
  return `${hours < 10 ? hours.toFixed(1) : Math.round(hours)} hr on Steam`;
};

let authMode = 'login';
function setAuthMode(mode) {
  hideAuthPanels();
  $('auth-form').hidden = false;
  $('auth-tabs').hidden = false;
  $('auth-help-actions').hidden = false;
  authMode = mode;
  const registering = mode === 'register';
  $('auth-title').textContent = registering ? 'Create your account' : 'Sign in';
  $('auth-description').textContent = registering
    ? 'Create a private shelf for your games and ratings.'
    : 'Sign in to pick up where you left off.';
  $('auth-submit').textContent = registering ? 'Create account' : 'Sign in';
  $('auth-password').autocomplete = registering ? 'new-password' : 'current-password';
  $('auth-password').minLength = registering ? 12 : 1;
  $('auth-password-hint').hidden = !registering;
  $('auth-status').textContent = '';
  $('auth-login').setAttribute('aria-pressed', String(!registering));
  $('auth-register').setAttribute('aria-pressed', String(registering));
}

function hideAuthPanels() {
  document.querySelectorAll('.auth-panel').forEach((panel) => { panel.hidden = true; });
}

function showAuthPanel(id) {
  $('auth-form').hidden = true;
  $('auth-tabs').hidden = true;
  $('auth-help-actions').hidden = true;
  hideAuthPanels();
  $(id).hidden = false;
}

function showSignIn() {
  state.user = null;
  $('app-shell').hidden = true;
  $('account-actions').hidden = true;
  $('auth-shell').hidden = false;
  $('recovery-codes-panel').hidden = true;
  $('recovery-codes').textContent = '';
  $('two-factor-setup-panel').hidden = true;
  $('two-factor-secret').textContent = '';
  $('two-factor-uri').textContent = '';
  $('two-factor-enable-code').value = '';
  $('two-factor-disable-password').value = '';
  $('two-factor-disable-code').value = '';
  $('delete-account-password').value = '';
  $('delete-account-code').value = '';
  setAuthMode('login');
  $('auth-email').focus();
}

function showVerification(email, description = 'Check your inbox for a verification link.') {
  showAuthPanel('verification-panel');
  $('verification-email').value = email || $('auth-email').value;
  $('verification-description').textContent = description;
  $('verification-status').textContent = '';
}

async function enterApp(user) {
  state.user = user;
  $('auth-shell').hidden = true;
  $('app-shell').hidden = false;
  $('account-actions').hidden = false;
  $('account-email').textContent = user.email;
  $('account-status').textContent = '';
  $('app-status').textContent = '';
  try {
    await Promise.all([
      renderDevices(),
      renderGameTypes(),
      loadLibrary(),
      loadWishlist(),
      loadSteamAccount(),
      loadSecurityStatus(),
    ]);
  } catch (err) {
    $('app-status').textContent = err.message;
  }
}

$('auth-login').addEventListener('click', () => setAuthMode('login'));
$('auth-register').addEventListener('click', () => setAuthMode('register'));
$('auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('auth-submit');
  submit.disabled = true;
  $('auth-status').textContent = authMode === 'register' ? 'Creating account…' : 'Signing in…';
  try {
    const endpoint = authMode === 'register' ? '/auth/register' : '/auth/login';
    const result = await api(endpoint, {
      method: 'POST',
      body: { email: $('auth-email').value, password: $('auth-password').value },
    });
    if (authMode === 'register') {
      showVerification(result.email, result.message);
    } else if (result.requiresTwoFactor) {
      showAuthPanel('two-factor-login-panel');
      $('two-factor-login-code').focus();
    } else {
      await enterApp(result.user);
    }
  } catch (err) {
    if (authMode === 'login' && err.status === 403) {
      showVerification($('auth-email').value, err.message);
    } else {
      $('auth-status').textContent = err.message;
    }
  } finally {
    submit.disabled = false;
  }
});

$('forgot-password-btn').addEventListener('click', () => {
  $('reset-request-email').value = $('auth-email').value;
  $('password-reset-request-status').textContent = '';
  showAuthPanel('password-reset-request-panel');
});
$('resend-verification-btn').addEventListener('click', () => {
  showVerification($('auth-email').value);
});
$('verification-back-btn').addEventListener('click', () => showSignIn());
$('reset-request-back-btn').addEventListener('click', () => showSignIn());
$('reset-password-back-btn').addEventListener('click', () => {
  state.passwordResetToken = null;
  showSignIn();
});

$('resend-verification-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('verification-status').textContent = 'Sending…';
  try {
    const result = await api('/auth/verification/resend', {
      method: 'POST',
      body: { email: $('verification-email').value },
    });
    $('verification-status').textContent = result.message;
  } catch (err) {
    $('verification-status').textContent = err.message;
  }
});

$('password-reset-request-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('password-reset-request-status').textContent = 'Sending…';
  try {
    const result = await api('/auth/password-reset/request', {
      method: 'POST',
      body: { email: $('reset-request-email').value },
    });
    $('password-reset-request-status').textContent = result.message;
  } catch (err) {
    $('password-reset-request-status').textContent = err.message;
  }
});

$('password-reset-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('password-reset-status').textContent = 'Updating password…';
  try {
    const result = await api('/auth/password-reset/complete', {
      method: 'POST',
      body: {
        token: state.passwordResetToken,
        password: $('reset-password').value,
      },
    });
    state.passwordResetToken = null;
    $('reset-password').value = '';
    showSignIn();
    $('auth-status').textContent = result.message;
  } catch (err) {
    $('password-reset-status').textContent = err.message;
  }
});

$('two-factor-login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('two-factor-login-status').textContent = 'Verifying…';
  try {
    const result = await api('/auth/2fa/verify', {
      method: 'POST',
      body: { code: $('two-factor-login-code').value },
    });
    await enterApp(result.user);
  } catch (err) {
    $('two-factor-login-status').textContent = err.message;
  }
});
$('two-factor-cancel-btn').addEventListener('click', async () => {
  try {
    await api('/auth/2fa/cancel', { method: 'POST' });
  } catch (err) {
    showSignIn();
    $('auth-status').textContent = err.message;
    return;
  } finally {
    $('two-factor-login-code').value = '';
  }
  showSignIn();
});

$('logout-btn').addEventListener('click', async () => {
  const button = $('logout-btn');
  button.disabled = true;
  $('account-status').textContent = '';
  try {
    await api('/auth/logout', { method: 'POST' });
    showSignIn();
  } catch (err) {
    $('account-status').textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

async function loadSecurityStatus() {
  const security = await api('/auth/security');
  $('security-status').textContent = security.twoFactorEnabled
    ? 'Email verified · authenticator two-factor is enabled.'
    : 'Email verified · authenticator two-factor is not enabled.';
  $('two-factor-setup-btn').hidden = security.twoFactorEnabled;
  $('two-factor-disable-form').hidden = !security.twoFactorEnabled;
}

$('two-factor-setup-btn').addEventListener('click', async () => {
  const button = $('two-factor-setup-btn');
  button.disabled = true;
  $('security-status').textContent = 'Preparing authenticator setup…';
  try {
    const setup = await api('/auth/2fa/setup', { method: 'POST' });
    $('two-factor-secret').textContent = setup.secret;
    $('two-factor-uri').textContent = setup.provisioningUri;
    $('two-factor-setup-panel').hidden = false;
    $('two-factor-enable-code').focus();
    $('security-status').textContent = 'Enter this key in your authenticator app to continue.';
  } catch (err) {
    $('security-status').textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

$('two-factor-enable-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('two-factor-enable-status').textContent = 'Verifying…';
  try {
    const result = await api('/auth/2fa/enable', {
      method: 'POST',
      body: { code: $('two-factor-enable-code').value },
    });
    $('recovery-codes').textContent = result.recoveryCodes.join('\n');
    $('recovery-codes-panel').hidden = false;
    $('two-factor-setup-panel').hidden = true;
    $('two-factor-secret').textContent = '';
    $('two-factor-uri').textContent = '';
    $('two-factor-enable-code').value = '';
    $('two-factor-enable-status').textContent = '';
    await loadSecurityStatus();
  } catch (err) {
    $('two-factor-enable-status').textContent = err.message;
  }
});
$('recovery-codes-done-btn').addEventListener('click', () => {
  $('recovery-codes-panel').hidden = true;
  $('recovery-codes').textContent = '';
});

$('two-factor-disable-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('two-factor-disable-status').textContent = 'Disabling…';
  try {
    await api('/auth/2fa/disable', {
      method: 'POST',
      body: {
        password: $('two-factor-disable-password').value,
        code: $('two-factor-disable-code').value,
      },
    });
    $('two-factor-disable-password').value = '';
    $('two-factor-disable-code').value = '';
    $('two-factor-disable-status').textContent = '';
    await loadSecurityStatus();
  } catch (err) {
    $('two-factor-disable-status').textContent = err.message;
  }
});

$('delete-account-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!window.confirm('Permanently delete your account and all associated data? This cannot be undone.')) return;
  $('delete-account-status').textContent = 'Deleting account…';
  try {
    await api('/auth/account', {
      method: 'DELETE',
      body: {
        password: $('delete-account-password').value,
        code: $('delete-account-code').value,
      },
    });
    $('delete-account-password').value = '';
    $('delete-account-code').value = '';
    showSignIn();
    $('auth-status').textContent = 'Your account and associated data have been deleted.';
  } catch (err) {
    $('delete-account-status').textContent = err.message;
  }
});

async function loadSteamAccount() {
  const account = await api('/steam/account');
  state.steamAccount = account;
  const linkButton = $('steam-link-btn');
  const syncButton = $('steam-sync-btn');
  const unlinkButton = $('steam-unlink-btn');

  if (account.linked) {
    $('steam-status').textContent = account.configured
      ? `Steam linked · ${account.steamId}`
      : 'Steam linked, but imports are not configured by the site owner.';
    linkButton.hidden = true;
    syncButton.hidden = !account.configured;
    unlinkButton.hidden = false;
  } else {
    $('steam-status').textContent = account.configured
      ? 'Steam game details must be Public to import your library.'
      : 'Steam linking is not configured by the site owner yet.';
    linkButton.hidden = !account.configured;
    syncButton.hidden = true;
    unlinkButton.hidden = true;
  }
}

async function syncSteamLibrary() {
  const button = $('steam-sync-btn');
  button.disabled = true;
  $('steam-status').textContent = 'Importing your Steam library…';
  try {
    const result = await api('/steam/sync', { method: 'POST' });
    await loadLibrary();
    $('steam-status').textContent =
      `Steam sync complete: ${result.added} added, ${result.updated} updated, ${result.skipped} removed games skipped.`;
  } catch (err) {
    $('steam-status').textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

$('steam-link-btn').addEventListener('click', () => {
  window.location.assign('/api/steam/link');
});
$('steam-sync-btn').addEventListener('click', syncSteamLibrary);
$('steam-unlink-btn').addEventListener('click', async () => {
  const button = $('steam-unlink-btn');
  button.disabled = true;
  try {
    await api('/steam/link', { method: 'DELETE' });
    await loadSteamAccount();
    $('steam-status').textContent = 'Steam unlinked. Imported games remain in your library.';
  } catch (err) {
    $('steam-status').textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

// Devices ---------------------------------------------------------------
async function renderDevices() {
  const [platforms, devices] = await Promise.all([api('/platforms'), api('/devices')]);
  state.devices = devices;
  const box = $('devices');
  box.replaceChildren(...platforms.map((p) => {
    const btn = h('button', {
      class: 'chip', type: 'button',
      'aria-pressed': String(state.devices.includes(p.key)),
      onclick: async () => {
        try {
          const next = state.devices.includes(p.key)
            ? state.devices.filter((d) => d !== p.key)
            : [...state.devices, p.key];
          state.devices = await api('/devices', { method: 'PUT', body: { devices: next } });
          await renderDevices();
        } catch (err) {
          $('app-status').textContent = err.message;
        }
      },
    }, p.label);
    return btn;
  }));
}

async function renderGameTypes() {
  const types = await api('/game-types');
  const box = $('game-types');
  box.replaceChildren(...types.map((type) => h('button', {
    class: 'type-tab',
    type: 'button',
    'aria-pressed': String(type.key === state.gameType),
    onclick: () => {
      state.gameType = type.key;
      for (const tab of box.children) {
        tab.setAttribute('aria-pressed', String(tab.dataset.type === state.gameType));
      }
      searchCatalog();
    },
    'data-type': type.key,
  }, type.label)));
}

// Search & rate ---------------------------------------------------------
let searchRequest = 0;
async function searchCatalog() {
  const requestId = ++searchRequest;
  const query = $('q').value.trim();
  const list = $('results');
  const status = $('search-status');
  if (!query && state.gameType === 'all') {
    status.textContent = 'Search for a title or choose a game type to browse.';
    list.replaceChildren();
    return;
  }
  status.textContent = 'Searching…';
  list.replaceChildren(h('li', {}, 'Searching…'));
  try {
    const params = new URLSearchParams({ type: state.gameType });
    if (query) params.set('q', query);
    const games = await api('/games/search?' + params);
    if (requestId !== searchRequest) return;
    status.textContent = `${games.length} ${games.length === 1 ? 'game' : 'games'} found.`;
    list.replaceChildren(...(games.length ? games.map((g) => h('li', {},
      thumb(g), h('span', { class: 'name' }, g.name),
      h('button', { 'aria-label': `Add ${g.name} to your library`, onclick: () => openRate(g) }, 'Add'),
    )) : [h('li', {}, 'No games found.')]));
  } catch (err) {
    if (requestId !== searchRequest) return;
    status.textContent = err.message;
    list.replaceChildren();
  }
}

$('search-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  searchCatalog();
});

let rating = null;
function openRate(game, existing = {}) {
  rating = game;
  $('rate-title').textContent = game.name;
  $('rate-range').value = existing.rating ?? 7;
  $('rate-out').textContent = $('rate-range').value;
  $('rate-liked').value = existing.liked ?? '';
  $('rate-hated').value = existing.hated ?? '';
  $('rate-dialog').showModal();
}
$('rate-range').addEventListener('input', (e) => ($('rate-out').textContent = e.target.value));
$('rate-cancel').addEventListener('click', () => $('rate-dialog').close());
$('rate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/library', { method: 'POST', body: {
      game: rating, rating: $('rate-range').value, liked: $('rate-liked').value, hated: $('rate-hated').value,
    } });
    $('rate-dialog').close();
    await loadLibrary();
  } catch (err) {
    $('app-status').textContent = err.message;
  }
});

// Library ---------------------------------------------------------------
async function loadLibrary() {
  state.library = await api('/library');
  const box = $('library');
  if (!state.library.length) {
    box.replaceChildren(h('p', { class: 'muted' }, 'Nothing here yet. Search for a game you own and rate it.'));
    return;
  }
  box.replaceChildren(...state.library.map((g) => h('article', { class: 'card' },
    thumb(g), 
    h('div', { class: 'body' },
      h('h3', {}, g.name),
      h('span', { class: 'score' }, Number.isFinite(g.rating) ? `${g.rating}/10` : 'Not rated'),
      g.source === 'steam'
        ? h('span', { class: 'tag' }, formatPlaytime(g.playtimeMinutes))
        : null,
      g.liked && h('p', { class: 'liked' }, '+ ' + g.liked),
      g.hated && h('p', { class: 'hated' }, '− ' + g.hated)),
    h('div', { class: 'actions' },
      h('button', { class: 'ghost', 'aria-label': `Edit ${g.name}`, onclick: () => openRate(g, g) }, 'Edit'),
      h('button', {
        class: 'ghost',
        'aria-label': `Remove ${g.name}`,
        onclick: async () => {
          try {
            await api('/library/' + encodeURIComponent(String(g.id)), { method: 'DELETE' });
            await loadLibrary();
          } catch (err) {
            $('app-status').textContent = err.message;
          }
        },
      }, 'Remove')),
  )));
}

async function loadWishlist() {
  state.wishlist = await api('/wishlist');
  const box = $('wishlist');
  if (!state.wishlist.length) {
    box.replaceChildren(h('p', { class: 'muted' }, 'Save recommendations here to keep track of games you want to play.'));
    return;
  }
  box.replaceChildren(...state.wishlist.map((g) => h('article', { class: 'card' },
    h('img', { src: g.image ? safeUrl(g.image) : '', alt: '', loading: 'lazy' }),
    h('div', { class: 'body' },
      h('h3', {}, g.name),
      h('span', { class: 'tag' }, (g.genres || []).join(', '))),
    h('div', { class: 'actions' },
      h('button', {
        class: 'ghost',
        'aria-label': `Remove ${g.name} from Want to Play`,
        onclick: async () => {
          try {
            await api('/wishlist/' + encodeURIComponent(String(g.id)), { method: 'DELETE' });
            await loadWishlist();
          } catch (err) {
            $('app-status').textContent = err.message;
          }
        },
      }, 'Remove')),
  )));
}

// Recommendations -------------------------------------------------------
let shownRecommendations = [];
let recommendationBusy = false;

function renderRecommendations() {
  $('recommend-btn').disabled = recommendationBusy;
  const box = $('recs');
  if (!shownRecommendations.length) {
    box.replaceChildren();
    return;
  }
  box.replaceChildren(...shownRecommendations.map((g) => {
    const saved = state.wishlist.some((item) => String(item.id) === String(g.id));
    return h('article', { class: 'card' },
      h('img', { src: g.image ? safeUrl(g.image) : '', alt: '', loading: 'lazy' }),
      h('div', { class: 'body' }, h('h3', {}, g.name), h('p', { class: 'reason' }, g.reason),
        h('span', { class: 'tag' }, (g.genres || []).join(', '))),
      h('div', { class: 'actions recommendation-card-actions' },
        h('button', {
          class: 'ghost',
          'aria-label': `View ${g.name}`,
          onclick: () => openGame(g.id),
        }, 'View game'),
        h('button', {
          disabled: saved || recommendationBusy ? 'disabled' : null,
          'aria-label': `Save ${g.name} to Want to Play`,
          onclick: () => saveRecommendation(g),
        }, saved ? 'Saved' : 'Yes, save'),
        h('button', {
          class: 'ghost',
          disabled: recommendationBusy ? 'disabled' : null,
          'aria-label': `Skip ${g.name} and suggest another`,
          onclick: () => skipRecommendation(g),
        }, 'No, next')),
    );
  }));
}

async function saveRecommendation(game) {
  recommendationBusy = true;
  renderRecommendations();
  try {
    await api('/wishlist', { method: 'POST', body: { game } });
    await loadWishlist();
    $('rec-status').textContent = `Saved ${game.name} to Want to Play.`;
  } catch (err) {
    $('rec-status').textContent = err.message;
  } finally {
    recommendationBusy = false;
    renderRecommendations();
  }
}

async function skipRecommendation(game) {
  const index = shownRecommendations.findIndex((item) => String(item.id) === String(game.id));
  if (index < 0) return;
  recommendationBusy = true;
  renderRecommendations();
  $('rec-status').textContent = 'Finding another game based on your ratings…';
  try {
    const excludeIds = shownRecommendations.map((item) => String(item.id));
    const { game: replacement } = await api(
      '/recommendations/' + encodeURIComponent(String(game.id)) + '/reject',
      { method: 'POST', body: { excludeIds } },
    );
    if (replacement) shownRecommendations.splice(index, 1, replacement);
    else shownRecommendations.splice(index, 1);
    $('rec-status').textContent = replacement
      ? 'Skipped. Here’s another suggestion based on your library.'
      : 'Skipped. No more new suggestions were found for your platforms.';
  } catch (err) {
    $('rec-status').textContent = err.message;
  } finally {
    recommendationBusy = false;
    renderRecommendations();
  }
}

$('recommend-btn').addEventListener('click', async () => {
  const status = $('rec-status');
  if (recommendationBusy) return;
  recommendationBusy = true;
  status.textContent = 'Finding games you might like…';
  shownRecommendations = [];
  renderRecommendations();
  try {
    const { source, games } = await api('/recommendations');
    shownRecommendations = games;
    status.textContent = !games.length
      ? 'No new suggestions were found. Reset skipped games to include them again.'
      : source === 'ai'
        ? 'Picked by AI from your ratings and notes.'
        : source === 'mixed'
          ? 'AI pick plus more games ranked by genre and popularity.'
          : 'Ranked by genre and popularity. Configure Anthropic or Ollama for AI picks based on your notes.';
  } catch (err) {
    status.textContent = err.message;
  } finally {
    recommendationBusy = false;
    renderRecommendations();
  }
});

$('reset-rejected-btn').addEventListener('click', async () => {
  const button = $('reset-rejected-btn');
  button.disabled = true;
  try {
    await api('/recommendations/rejected', { method: 'DELETE' });
    $('rec-status').textContent = 'Skipped games cleared. Get suggestions to include them again.';
  } catch (err) {
    $('rec-status').textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

// Game page ---------------------------------------------------------------
async function openGame(id) {
  const body = $('game-body');
  body.replaceChildren(h('p', {}, 'Loading…'));
  $('game-dialog').showModal();
  try {
    const g = await api('/games/' + id);
    const money = (n) => '$' + n.toFixed(2);
    body.replaceChildren(
      g.image && h('img', { class: 'hero', src: safeUrl(g.image), alt: '' }),
      h('h2', { id: 'game-title' }, g.name),
      h('p', { class: 'tag' }, [g.released, (g.genres || []).join(', ')].filter(Boolean).join(' · ')),
      h('p', {}, g.description),
      g.pcPrice && h('div', {},
        h('h3', {}, 'Cheapest on PC'),
        ...g.pcPrice.deals.map((d, i) => h('div', { class: 'deal' + (i === 0 ? ' best' : '') },
          h('span', {}, `${d.store}${d.savings ? ` (${d.savings}% off)` : ''}`),
          h('a', { href: safeUrl(d.url), target: '_blank', rel: 'noopener noreferrer' }, money(d.price)))),
        g.pcPrice.cheapestEver && h('p', { class: 'tag' }, `Lowest price ever recorded: ${money(g.pcPrice.cheapestEver)}`)),
      g.buyLinks.length > 0 && h('div', {}, h('h3', {}, 'Buy it'),
        h('div', { class: 'links' }, g.buyLinks.map((l) =>
          h('a', { href: safeUrl(l.url), target: '_blank', rel: 'noopener noreferrer' }, l.store)))),
    );
  } catch (err) { body.replaceChildren(h('p', {}, err.message)); }
}
$('close-dialog').addEventListener('click', () => $('game-dialog').close());

// Boot --------------------------------------------------------------------
const startupParams = new URLSearchParams(location.search);
const steamResult = startupParams.get('steam');
const passwordResetToken = startupParams.get('reset');
const emailVerified = startupParams.get('emailVerified');
if (steamResult || passwordResetToken || emailVerified) {
  history.replaceState(null, '', location.pathname + location.hash);
}

try {
  if (passwordResetToken) {
    showAuthPanel('password-reset-panel');
    if (passwordResetToken === 'invalid') {
      $('password-reset-status').textContent = 'This reset link is invalid or expired. Request a new one.';
    } else {
      state.passwordResetToken = passwordResetToken;
      $('reset-password').focus();
    }
  } else {
    const { user } = await api('/auth/me');
    if (user && !user.emailVerified) {
      showVerification(user.email, 'Verify your email address to continue using Gamehub.');
    } else if (user) {
      await enterApp(user);
      if (emailVerified === '1') $('account-status').textContent = 'Email verified.';
      if (steamResult === 'linked') await syncSteamLibrary();
      else if (steamResult === 'cancelled') $('steam-status').textContent = 'Steam linking was cancelled.';
      else if (steamResult === 'expired') $('steam-status').textContent = 'Steam link expired. Please try again.';
      else if (steamResult === 'already-linked') {
        $('steam-status').textContent = 'That Steam account is already linked to another Gamehub account.';
      }
    } else {
      showSignIn();
      if (steamResult) $('auth-status').textContent = 'Steam linking finished, but your Gamehub session expired. Sign in and link again.';
      else if (emailVerified === '1') $('auth-status').textContent = 'Email verified. You can now sign in.';
      else if (emailVerified === 'expired') {
        showVerification('', 'That verification link is invalid or expired. Request a new one.');
      }
    }
  }
} catch (err) {
  showSignIn();
  $('auth-status').textContent = err.message;
}
