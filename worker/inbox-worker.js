// Speed Reader inbox — a tiny private mailbox on Cloudflare (free plan).
//
// The Safari Shortcut sends an article here; the Speed Reader app picks it up
// the next time you open it, then deletes it from here.
//
// Setup: paste this whole file into a Cloudflare Worker and bind a KV namespace
// with the variable name INBOX. No passwords or keys live in this file: the app
// creates a secret token, and the first token the app connects with is the only
// one this inbox will accept from then on.
//
// Two keys (version 5 on): the app's own token opens everything. The Shortcut gets a
// second, send-only key that can only drop an article into the inbox. The Shortcut runs
// inside whatever web page you share, so that page could in theory read its key; with
// the send-only key, it can't read your inbox, download books or spend Claude credit.
//
// Endpoints
//   POST   /send  (form: t, d)       what the Shortcut sends; shows a ✓ page
//   GET    /send#t=TOKEN&d=ARTICLE   fallback page for sites that block form posts
//   POST   /api/connect              claim / check the token
//   POST   /api/send-key             set the Shortcut's send-only key (body = key; needs the app token)
//   GET    /api/items                list waiting articles
//   POST   /api/items                add an article (body = text; send-only key)
//   DELETE /api/items/ID             remove an article after the app saved it
//   GET    /api/version              which features this inbox has
//   GET    /books/search?q=&topic=&page=  search Project Gutenberg (via gutendex.com)
//   GET    /books/get/ID[?images=1]  download one Gutenberg book (EPUB, or text); images=1 prefers the illustrated EPUB
//   GET    /books/catalog            the whole Gutenberg catalog (CSV, about 14 MB), for instant search on the phone
//   GET    /scans/search?q=&rows=    search the Internet Archive for page scans (only if the phone can't reach it directly)
//   POST   /ai/messages              Smart questions: passes a request on to Claude (needs the ANTHROPIC_API_KEY secret)
//
// Smart questions (optional): add your Claude API key as a *secret* on this worker
// (Settings → Variables and Secrets → Add → Type: Secret, name ANTHROPIC_API_KEY).
// The key stays here on Cloudflare. It is never in this file, in the app or on GitHub,
// and only a request carrying your phone's private token can use it.
//
// Cost limits on Smart questions (version 5 on):
//   - only the models in AI_MODELS below. To allow another, add a plain variable
//     AI_MODELS on this worker, e.g. "claude-opus-5-5" (comma-separated for several).
//   - at most AI_DAILY_LIMIT requests a day (UTC). One check is 2 requests. To change it,
//     add a plain variable AI_DAILY_LIMIT, e.g. 100.
//   - answers capped at 8,000 tokens, and each request at about 600,000 characters.

const VERSION = 7; // 2 = free-book search and download; 3 = catalog download; 4 = Smart questions; 5 = send-only key + AI limits; 6 = books with pictures; 7 = page-scan search relay
const AI_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5'];
const AI_DAILY_LIMIT = 60;
const AI_MAX_TOKENS = 8000;
const AI_MAX_BODY = 600_000;
const MAX_ITEMS = 30;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // unread articles are dropped after a week

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS },
  });
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bearer(request) {
  const auth = request.headers.get('Authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

async function checkToken(token, env, { allowClaim = false } = {}) {
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(token)) return { ok: false, reason: 'missing or malformed token' };
  const stored = env.INBOX_TOKEN || (await env.INBOX.get('token'));
  if (!stored) {
    if (!allowClaim) return { ok: false, reason: 'inbox not connected yet' };
    await env.INBOX.put('token', token);
    return { ok: true, claimed: true };
  }
  return sameSecret(token, stored) ? { ok: true } : { ok: false, reason: 'wrong token' };
}

// The Shortcut's send-only key. Until the app sets one, the app token is accepted (older setups).
async function checkSendKey(token, env) {
  if (!/^[A-Za-z0-9_-]{24,128}$/.test(token)) return { ok: false, reason: 'missing or malformed token' };
  const sendKey = await env.INBOX.get('sendKey');
  if (sendKey) return sameSecret(token, sendKey) ? { ok: true } : { ok: false, reason: 'wrong token' };
  return checkToken(token, env);
}

function allowedModels(env) {
  const extra = String(env.AI_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean);
  return new Set([...AI_MODELS, ...extra]);
}

function utcDay() { return new Date().toISOString().slice(0, 10); }

async function loadItems(env) {
  const raw = await env.INBOX.get('items');
  let items = [];
  try { items = raw ? JSON.parse(raw) : []; } catch (_) { items = []; }
  const cutoff = Date.now() - MAX_AGE_MS;
  return items.filter((it) => it && it.at > cutoff);
}

async function addItem(env, text) {
  const items = await loadItems(env);
  const item = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), at: Date.now(), text };
  items.push(item);
  await env.INBOX.put('items', JSON.stringify(items.slice(-MAX_ITEMS)));
  return item;
}

function resultPage(ok, detail) {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Send to Speed Reader</title>
<style>body{font:19px/1.45 -apple-system,system-ui,sans-serif;background:#111;color:#f2f2f2;display:flex;min-height:90vh;align-items:center;justify-content:center;text-align:center;padding:24px}.big{font-size:64px}.muted{color:#a0a0a6;font-size:16px}</style>
</head><body><div><div class="big">${ok ? '✓' : '⚠️'}</div><h1 style="font-size:24px">${ok ? 'Sent to Speed Reader' : 'Not sent'}</h1>
<p class="muted">${detail}</p></div>
${ok ? '<script>setTimeout(function(){history.back()},2500)</script>' : ''}</body></html>`;
  return new Response(html, { status: ok ? 200 : 400, headers: { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

const SEND_PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Send to Speed Reader</title>
<style>
  body { font: 19px/1.45 -apple-system, system-ui, sans-serif; background: #111; color: #f2f2f2;
         display: flex; min-height: 90vh; align-items: center; justify-content: center; text-align: center; padding: 24px; }
  .big { font-size: 64px; margin-bottom: 8px; }
  .muted { color: #a0a0a6; font-size: 16px; }
</style></head>
<body><div>
  <div class="big" id="icon">…</div>
  <h1 id="msg" style="font-size:24px">Sending…</h1>
  <p class="muted" id="sub"></p>
</div>
<script>
(async function () {
  var icon = document.getElementById('icon'), msg = document.getElementById('msg'), sub = document.getElementById('sub');
  function show(i, m, s) { icon.textContent = i; msg.textContent = m; sub.textContent = s || ''; }
  var params = new URLSearchParams(location.hash.slice(1));
  var token = params.get('t'), data = params.get('d');
  history.replaceState(null, '', location.pathname); // keep the article out of history
  if (!token || !data) { show('⚠️', 'Nothing to send', 'Run the shortcut from an article in Safari.'); return; }
  try {
    var res = await fetch('/api/items', { method: 'POST', headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'text/plain;charset=utf-8' }, body: data });
    if (res.ok) {
      show('✓', 'Sent to Speed Reader', 'Open Speed Reader from your home screen. The article opens by itself. You can close this tab.');
      setTimeout(function () { history.back(); }, 2500);
    } else {
      var j = {}; try { j = await res.json(); } catch (e) {}
      show('⚠️', 'Not sent', (j.error || ('Error ' + res.status)) + '. In Speed Reader, open Settings → Safari inbox and copy the script again.');
    }
  } catch (e) {
    show('⚠️', 'Not sent', 'No internet connection? Try again.');
  }
})();
</script></body></html>`;

export default {
  async fetch(request, env) {
    if (!env.INBOX) return json({ error: 'KV namespace not bound: add a KV binding named INBOX' }, 500);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (request.method === 'GET' && (path === '/send' || path === '/')) {
      return new Response(SEND_PAGE, {
        headers: { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
      });
    }

    // The Shortcut's form post (preferred: no length limit, nothing in the address).
    if (request.method === 'POST' && path === '/send') {
      let form;
      try { form = await request.formData(); } catch (_) { return resultPage(false, 'The article did not come through. Try again.'); }
      const auth = await checkSendKey(String(form.get('t') || ''), env);
      if (!auth.ok) return resultPage(false, 'This shortcut has an old key. In Speed Reader, open Settings → Safari inbox and copy the Shortcut script again.');
      const text = String(form.get('d') || '');
      if (!text.trim()) return resultPage(false, 'No article text was found on that page.');
      if (text.length > 5_000_000) return resultPage(false, 'That article is too large.');
      await addItem(env, text);
      return resultPage(true, 'Open Speed Reader from your home screen and the article opens by itself. You can close this tab.');
    }

    if (path === '/api/version' && request.method === 'GET') {
      return json({ version: VERSION, ai: !!env.ANTHROPIC_API_KEY, aiModels: [...allowedModels(env)], aiDailyLimit: Number(env.AI_DAILY_LIMIT) || AI_DAILY_LIMIT });
    }

    // ----- Smart questions: a narrow relay to the Claude API, for this phone only.
    if (path === '/ai/messages' && request.method === 'POST') {
      const auth = await checkToken(bearer(request), env);
      if (!auth.ok) return json({ error: auth.reason }, 401);
      if (!env.ANTHROPIC_API_KEY) return json({ error: 'No Claude API key on the inbox yet', code: 'NO_KEY' }, 503);
      const raw = await request.text();
      if (raw.length > AI_MAX_BODY) return json({ error: 'That passage is too long for Smart questions. Choose a shorter stretch.', code: 'TOO_LONG' }, 413);
      let body;
      try { body = JSON.parse(raw); } catch (_) { return json({ error: 'bad request' }, 400); }
      if (!body || typeof body.model !== 'string' || !/^[a-z0-9][a-z0-9.\-]{2,79}$/i.test(body.model)) return json({ error: 'bad model name' }, 400);
      if (!allowedModels(env).has(body.model)) {
        return json({ error: `The inbox only allows these models: ${[...allowedModels(env)].join(', ')}`, code: 'MODEL_NOT_ALLOWED' }, 403);
      }
      // A daily cap, so a leaked token can't run up a large bill. (Counts are approximate:
      // Cloudflare's storage can lag a little between places, which is fine for a cap.)
      const limit = Number(env.AI_DAILY_LIMIT) || AI_DAILY_LIMIT;
      const countKey = 'ai-count:' + utcDay();
      const used = parseInt((await env.INBOX.get(countKey)) || '0', 10) || 0;
      if (used >= limit) return json({ error: `Daily limit reached (${limit} requests). It resets at midnight UTC.`, code: 'DAILY_LIMIT' }, 429);
      await env.INBOX.put(countKey, String(used + 1), { expirationTtl: 3 * 24 * 60 * 60 });
      // Only the fields the app uses are passed on, and answers are capped in length.
      const out = { model: body.model, max_tokens: Math.max(16, Math.min(Number(body.max_tokens) || 4000, AI_MAX_TOKENS)) };
      for (const k of ['system', 'messages', 'output_config', 'fallbacks']) if (body[k] !== undefined) out[k] = body[k];
      const headers = {
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2026-10-21',
        'content-type': 'application/json',
      };
      const betas = Array.isArray(body.betas) ? body.betas.filter((b) => typeof b === 'string' && /^[a-z0-9-]{3,60}$/.test(b)) : [];
      if (betas.length) headers['anthropic-beta'] = betas.join(',');
      const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(out) });
      return new Response(await res.text(), {
        status: res.status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS },
      });
    }

    // ----- Page scans (Internet Archive search). Needs the private key, and only ever
    // asks archive.org's search with fixed fields, so it can't be used to fetch anything else.
    if (path === '/scans/search' && request.method === 'GET') {
      const auth = await checkToken(bearer(request), env);
      if (!auth.ok) return json({ error: auth.reason }, 401);
      const q = (url.searchParams.get('q') || '').slice(0, 400);
      if (!q) return json({ error: 'missing q' }, 400);
      const rows = Math.max(1, Math.min(60, parseInt(url.searchParams.get('rows') || '40', 10) || 40));
      const api = new URL('https://archive.org/advancedsearch.php');
      api.searchParams.set('q', q);
      for (const f of ['identifier', 'title', 'creator', 'date', 'year', 'publisher', 'downloads', 'avg_rating', 'num_reviews', 'imagecount', 'language', 'volume']) api.searchParams.append('fl[]', f);
      api.searchParams.append('sort[]', 'downloads desc');
      api.searchParams.set('rows', String(rows));
      api.searchParams.set('page', '1');
      api.searchParams.set('output', 'json');
      const res = await fetch(api, { headers: { 'User-Agent': 'SpeedReaderPersonal/1.0 (one person reading on their phone)' }, cf: { cacheTtl: 3600, cacheEverything: true } });
      if (!res.ok) return json({ error: `The Internet Archive answered with error ${res.status}` }, 502);
      const data = await res.json();
      return json({ response: { numFound: data.response?.numFound || 0, docs: data.response?.docs || [] } });
    }

    // ----- Free books (Project Gutenberg). Requires the same private key, so this
    // never becomes an open download relay for strangers.
    if (path.startsWith('/books/') && request.method === 'GET') {
      const auth = await checkToken(bearer(request), env);
      if (!auth.ok) return json({ error: auth.reason }, 401);
      const UA = { 'User-Agent': 'SpeedReaderPersonal/1.0 (one person reading on their phone)' };

      if (path === '/books/catalog') {
        // Passed straight through (no parsing here, so it stays within the free plan's CPU limit).
        // Gutenberg updates this file weekly and asks that tools use it instead of crawling the site.
        const res = await fetch('https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv', {
          headers: UA, cf: { cacheTtl: 86400, cacheEverything: true },
        });
        if (!res.ok) return json({ error: `Project Gutenberg answered with error ${res.status}` }, 502);
        return new Response(res.body, {
          headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
        });
      }

      if (path === '/books/search') {
        const q = (url.searchParams.get('q') || '').slice(0, 200);
        const page = Math.max(1, Math.min(50, parseInt(url.searchParams.get('page') || '1', 10) || 1));
        const api = new URL('https://gutendex.com/books/');
        const topic = (url.searchParams.get('topic') || '').slice(0, 60);
        if (q) api.searchParams.set('search', q);
        if (topic) api.searchParams.set('topic', topic);
        api.searchParams.set('languages', 'en');
        api.searchParams.set('mime_type', 'application/epub');
        if (page > 1) api.searchParams.set('page', String(page));
        const res = await fetch(api, { headers: UA, cf: { cacheTtl: 86400, cacheEverything: true } });
        if (!res.ok) return json({ error: `The book catalog answered with error ${res.status}` }, 502);
        const data = await res.json();
        return json({
          count: data.count || 0,
          more: !!data.next,
          results: (data.results || []).map((b) => ({
            id: b.id,
            title: b.title,
            authors: (b.authors || []).map((a) => a.name),
            downloads: b.download_count || 0,
          })),
        });
      }

      const m = path.match(/^\/books\/get\/(\d{1,7})$/);
      if (m) {
        const id = m[1];
        const noImages = [`https://www.gutenberg.org/ebooks/${id}.epub.noimages`, 'application/epub+zip'];
        const withImages = [`https://www.gutenberg.org/ebooks/${id}.epub3.images`, 'application/epub+zip'];
        // ?images=1 (app 1.30 on): the illustrated EPUB first.
        const tries = [
          ...(url.searchParams.get('images') === '1' ? [withImages, noImages] : [noImages, withImages]),
          [`https://www.gutenberg.org/cache/epub/${id}/pg${id}.txt`, 'text/plain;charset=utf-8'],
        ];
        let last = 0;
        for (const [src, type] of tries) {
          const res = await fetch(src, { headers: UA, redirect: 'follow', cf: { cacheTtl: 604800, cacheEverything: true } });
          last = res.status;
          if (res.ok) {
            return new Response(res.body, {
              headers: { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Book-Format': type.startsWith('text') ? 'txt' : 'epub', ...CORS, 'Access-Control-Expose-Headers': 'X-Book-Format' },
            });
          }
        }
        return json({ error: `Project Gutenberg did not send the book (error ${last})` }, 502);
      }
      return json({ error: 'not found' }, 404);
    }

    if (path === '/api/connect' && request.method === 'POST') {
      const auth = await checkToken(bearer(request), env, { allowClaim: true });
      return auth.ok ? json({ ok: true, claimed: !!auth.claimed }) : json({ error: auth.reason }, 401);
    }

    // The app sets (or replaces) the Shortcut's send-only key. From then on the app's own
    // token no longer works for sending, so an old Shortcut has to be updated.
    if (path === '/api/send-key' && request.method === 'POST') {
      const auth = await checkToken(bearer(request), env);
      if (!auth.ok) return json({ error: auth.reason }, 401);
      const key = (await request.text()).trim();
      if (!/^[A-Za-z0-9_-]{24,128}$/.test(key)) return json({ error: 'malformed key' }, 400);
      if (sameSecret(key, env.INBOX_TOKEN || (await env.INBOX.get('token')) || '')) return json({ error: 'the send key must differ from the app token' }, 400);
      await env.INBOX.put('sendKey', key);
      return json({ ok: true });
    }

    // The Shortcut's fallback page adds an article with the send-only key.
    if (path === '/api/items' && request.method === 'POST') {
      const auth = await checkSendKey(bearer(request), env);
      if (!auth.ok) return json({ error: auth.reason }, 401);
      const text = await request.text();
      if (!text.trim()) return json({ error: 'empty article' }, 400);
      if (text.length > 5_000_000) return json({ error: 'article too large' }, 413);
      const item = await addItem(env, text);
      return json({ ok: true, id: item.id });
    }

    if (path === '/api/items' || path.startsWith('/api/items/')) {
      const auth = await checkToken(bearer(request), env);
      if (!auth.ok) return json({ error: auth.reason }, 401);

      if (request.method === 'GET' && path === '/api/items') {
        return json({ items: await loadItems(env) });
      }
      if (request.method === 'DELETE' && path.startsWith('/api/items/')) {
        const id = decodeURIComponent(path.slice('/api/items/'.length));
        const items = await loadItems(env);
        const left = items.filter((it) => it.id !== id);
        if (left.length !== items.length) await env.INBOX.put('items', JSON.stringify(left));
        return json({ ok: true });
      }
    }
    return json({ error: 'not found' }, 404);
  },
};
