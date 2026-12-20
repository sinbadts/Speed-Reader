// Safari inbox: the Shortcut drops articles into a small private Cloudflare Worker,
// and the home-screen app collects them whenever it opens.
import { getSettings, saveSettings } from './ui.js';

export function newToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function normalizeUrl(u) {
  let s = (u || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    const url = new URL(s);
    return url.origin; // the inbox lives at the root of its address
  } catch (_) {
    return '';
  }
}

export async function inboxConfig() {
  const s = await getSettings();
  if (!s.inboxToken) await saveSettings({ inboxToken: newToken() });
  return { url: s.inboxUrl || '', token: s.inboxToken, connected: !!s.inboxConnected };
}

async function call(url, token, path, opts = {}) {
  const { timeout = 12000, ...rest } = opts;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url + path, {
      ...rest,
      cache: 'no-store',
      signal: ctrl.signal,
      headers: { Authorization: 'Bearer ' + token, ...(rest.headers || {}) },
    });
    let body = {};
    try { body = await res.json(); } catch (_) { /* not JSON */ }
    if (!res.ok) throw new Error(body.error || `The inbox answered with error ${res.status}`);
    return body;
  } finally {
    clearTimeout(timer);
  }
}

// Check the address and claim the inbox with this phone's token.
export async function connectInbox(rawUrl) {
  const url = normalizeUrl(rawUrl);
  if (!url) throw new Error('That does not look like a web address.');
  const { token } = await inboxConfig();
  try {
    await call(url, token, '/api/connect', { method: 'POST' });
  } catch (e) {
    if (e.name === 'AbortError' || e instanceof TypeError) {
      throw new Error('Could not reach that address. Check it, and check that you tapped Deploy in Cloudflare.');
    }
    if (/wrong token/.test(e.message)) {
      throw new Error('This inbox is already connected to a different token (for example from an earlier setup). In Cloudflare, open Workers KV → your inbox → delete the entry named "token", then connect again.');
    }
    if (/KV namespace/.test(e.message)) {
      throw new Error('The inbox is running but storage is not attached yet: add the KV binding named INBOX (step 4).');
    }
    throw e;
  }
  await saveSettings({ inboxUrl: url, inboxConnected: true, inboxSendKeyFor: '' });
  return url;
}

// ---------- The Shortcut's send-only key (inbox code version 5 and later) ----------
// The Shortcut runs inside the web page you share, so it carries a second key that can
// only drop articles into the inbox. The app's own token (inbox, books, Smart questions)
// never leaves the app.

// Which key the Shortcut should carry. With older inbox code (or offline) it falls back
// to the app token, as before. Does not change anything on the inbox.
export async function shortcutKeyInfo() {
  const s = await getSettings();
  let sendKey = s.inboxSendKey;
  if (!sendKey) { sendKey = newToken(); await saveSettings({ inboxSendKey: sendKey }); }
  let version = 0;
  try {
    version = (await call(s.inboxUrl, s.inboxToken, '/api/version', { timeout: 8000 })).version || 0;
  } catch (_) {
    // Offline: use what worked last time.
    if (s.inboxSendKeyFor === s.inboxUrl) return { key: sendKey, sendOnly: true, version: 5, offline: true };
    return { key: s.inboxToken, sendOnly: false, version: 0, offline: true };
  }
  return version >= 5 ? { key: sendKey, sendOnly: true, version } : { key: s.inboxToken, sendOnly: false, version };
}

// Tell the inbox to accept the send-only key (and stop accepting the app token from
// Shortcuts). Call it right after the new script has been copied.
export async function registerSendKey() {
  const s = await getSettings();
  await call(s.inboxUrl, s.inboxToken, '/api/send-key', { method: 'POST', body: s.inboxSendKey, headers: { 'Content-Type': 'text/plain' } });
  await saveSettings({ inboxSendKeyFor: s.inboxUrl });
}

export async function disconnectInbox() {
  await saveSettings({ inboxUrl: '', inboxConnected: false });
}

// Fetch waiting articles, save each with saveFn(text) -> docId, then remove it from the inbox.
// Returns the ids of the saved docs, oldest first. Quietly does nothing when offline.
let busy = null;
export function collectInbox(saveFn) {
  if (busy) return busy;
  busy = (async () => {
    const s = await getSettings();
    if (!s.inboxUrl || !s.inboxConnected || !s.inboxToken || !navigator.onLine) return [];
    let items = [];
    try {
      items = (await call(s.inboxUrl, s.inboxToken, '/api/items')).items || [];
    } catch (e) {
      console.warn('Inbox check failed', e);
      return [];
    }
    const saved = [];
    for (const it of items.sort((a, b) => a.at - b.at)) {
      try {
        const id = await saveFn(it.text);
        if (id) saved.push(id);
        await call(s.inboxUrl, s.inboxToken, '/api/items/' + encodeURIComponent(it.id), { method: 'DELETE' });
      } catch (e) {
        console.warn('Could not take article from inbox', e);
      }
    }
    return saved;
  })().finally(() => { busy = null; });
  return busy;
}

// ---------- Free books through the inbox ----------
async function inboxOrThrow() {
  const s = await getSettings();
  if (!s.inboxUrl || !s.inboxConnected) {
    const e = new Error('This device isn\'t connected to your Safari inbox, so free-book search can\'t run here. Use the phone that is connected, or set up the inbox in Settings → Safari inbox.');
    e.code = 'NO_INBOX';
    throw e;
  }
  return s;
}

export async function searchBooks(q, page = 1, topic = '') {
  const s = await inboxOrThrow();
  const qs = new URLSearchParams({ q, page: String(page) });
  if (topic) qs.set('topic', topic);
  try {
    return await call(s.inboxUrl, s.inboxToken, '/books/search?' + qs, { timeout: 60000 });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('The book catalog took more than a minute to answer. It is sometimes slow; try again, or use fewer words (an author\'s last name works best)');
    if (/not found/.test(e.message)) {
      const err = new Error('Your inbox is running the older code. Paste the new inbox code into Cloudflare once (steps below).');
      err.code = 'OLD_WORKER';
      throw err;
    }
    throw e;
  }
}

// Returns a File (EPUB or plain text) for a Project Gutenberg book id.
// pictures: ask for the illustrated EPUB (inbox code version 6; older versions ignore it and
// send the one without pictures).
export async function downloadBook(id, title, { pictures = false } = {}) {
  const s = await inboxOrThrow();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(`${s.inboxUrl}/books/get/${encodeURIComponent(id)}${pictures ? '?images=1' : ''}`, {
      headers: { Authorization: 'Bearer ' + s.inboxToken }, cache: 'no-store', signal: ctrl.signal,
    });
    if (!res.ok) {
      let msg = `error ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch (_) { /* not JSON */ }
      throw new Error(msg);
    }
    const kind = res.headers.get('X-Book-Format') || (/(epub|zip)/.test(res.headers.get('Content-Type') || '') ? 'epub' : 'txt');
    const blob = await res.blob();
    const safe = String(title || `gutenberg-${id}`).replace(/[^\w\- ]+/g, '').slice(0, 60) || `gutenberg-${id}`;
    return new File([blob], `${safe}.${kind}`, { type: kind === 'epub' ? 'application/epub+zip' : 'text/plain' });
  } finally {
    clearTimeout(timer);
  }
}
