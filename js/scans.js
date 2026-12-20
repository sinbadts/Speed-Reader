// "Original pages": find scans of a book's printed pages on the Internet Archive
// (archive.org) and open one to browse. Online only; nothing is downloaded or stored
// except which editions you've opened (kept on the book, so backups carry it).
import { h, toast, getSettings } from './ui.js';

const IA = 'https://archive.org';
const FIELDS = ['identifier', 'title', 'creator', 'date', 'year', 'publisher', 'downloads', 'avg_rating', 'num_reviews', 'imagecount', 'language', 'volume'];

// Words that don't help tell titles apart.
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'or', 'by', 'with', 'for', 'at', 'from', 'its', 'his', 'her', 'their', 'being', 'or,']);
const tokens = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w));
const first = (v) => (Array.isArray(v) ? v[0] : v) || '';
const joinAll = (v) => (Array.isArray(v) ? v.join('; ') : v || '');

// Title and author for the search, from the book's details or its Library title ("Title — Author").
export function bookIdentity(doc) {
  const m = doc.meta || {};
  const [libTitle, libAuthor] = String(doc.title || '').split(' — ');
  let title = (m.titles && m.titles[0]) || libTitle || '';
  // Drop a subtitle: "Walden; or, Life in the Woods" → "Walden".
  const shortTitle = title.split(/\s*[:;]\s*|,\s+or,?\s+/i)[0].trim() || title;
  const author = (m.people || []).find((p) => /author|creator/i.test(p.role || ''))?.name || (m.people || [])[0]?.name || libAuthor || '';
  // Last name: "Austen, Jane" → Austen; "Jane Austen" → Austen. Dates like "1775-1817" dropped.
  const clean = author.replace(/\(?\d{3,4}\s*-\s*\d{0,4}\)?/g, '').trim().replace(/[,\s]+$/, '');
  const last = clean.includes(',') ? clean.split(',')[0].trim() : clean.split(/\s+/).filter((w) => !/^(jr|sr|ii|iii)\.?$/i.test(w)).pop() || '';
  return { title, shortTitle, author: clean, lastName: last };
}

// What the app can tell about the edition you're reading: years and publisher words
// from the book's details and its title page (the front matter before the first chapter).
export function editionHints(doc, words) {
  const m = doc.meta || {};
  const isGutenberg = (s) => /gutenberg/i.test(s || '');
  const years = new Map(); // year → where it came from
  for (const d of m.dates || []) {
    const y = parseInt(String(d.date).slice(0, 4), 10);
    // Gutenberg's own dates are when the e-book came out, not the printed edition.
    if (y && y < 1990 && !isGutenberg(m.publisher)) years.set(y, 'book details');
  }
  const front = (words || []).slice(0, Math.min(doc.startAt || 0, 4000)).join(' ');
  const frontTop = (words || []).slice(0, 1500).join(' ');
  const frontText = (front || frontTop).replace(/[^\w\s.,'-]/g, ' ');
  for (const mt of frontText.matchAll(/\b(1[5-9]\d\d)\b/g)) {
    const y = +mt[1];
    if (y <= 1990 && !years.has(y)) years.set(y, 'title page');
  }
  const publisher = isGutenberg(m.publisher) ? '' : (m.publisher || '');
  return { years, publisher, frontText: frontText.toLowerCase() };
}

function buildQuery({ shortTitle, lastName }, strict) {
  const t = tokens(shortTitle).slice(0, 8).join(' ');
  const parts = [`title:(${t || shortTitle.replace(/[()":]/g, ' ')})`, 'mediatype:texts', '-collection:gutenberg', '-access-restricted-item:true'];
  if (lastName && strict) parts.splice(1, 0, `creator:(${lastName.replace(/[()":]/g, ' ')})`);
  return parts.join(' AND ').replace(/AND -/g, 'AND NOT ').replace(/NOT -/g, 'NOT ');
}

async function fetchJson(url, opts = {}, ms = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) { const e = new Error(`error ${res.status}`); e.status = res.status; throw e; }
    return await res.json();
  } finally { clearTimeout(timer); }
}

// Asks archive.org directly; if the phone can't reach it that way, goes through your
// Safari inbox (version 7 on), which passes the search to archive.org only.
async function iaSearch(q, rows = 40) {
  const params = new URLSearchParams({ q, rows: String(rows), page: '1', output: 'json' });
  FIELDS.forEach((f) => params.append('fl[]', f));
  params.append('sort[]', 'downloads desc');
  try {
    const data = await fetchJson(`${IA}/advancedsearch.php?${params}`);
    return data.response?.docs || [];
  } catch (direct) {
    const s = getSettings();
    if (!s.inboxUrl || !s.inboxConnected) throw new Error('Could not reach the Internet Archive. Check your connection and try again.');
    try {
      const data = await fetchJson(`${s.inboxUrl}/scans/search?q=${encodeURIComponent(q)}&rows=${rows}`, { headers: { Authorization: 'Bearer ' + s.inboxToken } });
      return data.response?.docs || [];
    } catch (e) {
      if (e.status === 404) throw new Error('Could not reach the Internet Archive directly, and your Safari inbox is an older version. Update the inbox worker (Settings → Safari inbox) or try again later.');
      throw new Error('Could not reach the Internet Archive. Check your connection and try again.');
    }
  }
}

// Scores each edition against the book you're reading; the best one is "Recommended".
function scoreEditions(list, ident, hints) {
  const want = new Set(tokens(ident.shortTitle));
  const last = ident.lastName.toLowerCase();
  for (const e of list) {
    const why = [];
    let s = 0;
    const got = tokens(first(e.title));
    const hit = got.filter((w) => want.has(w)).length;
    const titleScore = want.size ? hit / want.size - Math.max(0, got.length - hit - 3) * 0.08 : 0;
    s += 40 * Math.max(0, titleScore);
    const creators = joinAll(e.creator).toLowerCase();
    e.authorMatch = !!last && creators.includes(last);
    if (e.authorMatch) s += 20;
    const y = parseInt(e.year || String(first(e.date)).slice(0, 4), 10) || null;
    e.y = y;
    if (y && hints.years.size) {
      let best = Infinity, src = '', by = 0;
      for (const [hy, from] of hints.years) if (Math.abs(hy - y) < best) { best = Math.abs(hy - y); src = from; by = hy; }
      if (best === 0) { s += 25; why.push(`same year (${y}) as your copy's ${src}`); }
      else if (best <= 2) { s += 14; why.push(`printed ${y}, close to your copy's ${by}`); }
      else if (best <= 10) s += 5;
    }
    const pub = joinAll(e.publisher);
    if (pub) {
      const pubWords = tokens(pub).filter((w) => w.length > 3 && !/^(press|company|publishers?|sons|brothers|london|york|boston|limited|printed|books?)$/.test(w));
      const inMeta = hints.publisher && pubWords.some((w) => hints.publisher.toLowerCase().includes(w));
      const inFront = pubWords.some((w) => new RegExp(`\\b${w}\\b`).test(hints.frontText));
      if (inMeta || inFront) { s += 20; why.push(`same publisher (${pub.split(/[;,]/)[0].trim()})`); }
    }
    const dl = e.downloads || 0;
    s += Math.min(15, Math.log10(dl + 1) * 3);
    if (e.num_reviews > 0 && e.avg_rating >= 4) s += 3;
    if (e.imagecount) s += 2;
    e.score = s;
    e.why = why;
  }
  list.sort((a, b) => b.score - a.score);
  const top = list[0];
  if (top) {
    top.recommended = true;
    top.reason = top.why.length ? `Best match: ${top.why.join(' and ')}.`
      : hints.years.size ? 'Closest title and author match; no edition matched your copy\'s year or publisher.'
        : 'Closest title and author match, and widely viewed. Your copy doesn\'t say which printed edition it came from.';
  }
  return list;
}

const resultCache = new Map(); // docId → editions, for this visit

export async function findEditions(doc, words, { refresh = false } = {}) {
  if (!refresh && resultCache.has(doc.id)) return resultCache.get(doc.id);
  const ident = bookIdentity(doc);
  if (!ident.shortTitle) throw new Error('This item has no title to search for.');
  let list = await iaSearch(buildQuery(ident, true));
  if (!list.length && ident.lastName) list = await iaSearch(buildQuery(ident, false));
  // Keep editions whose title shares at least half the words of this one.
  const want = new Set(tokens(ident.shortTitle));
  list = list.filter((e) => {
    const got = tokens(first(e.title));
    return !want.size || got.filter((w) => want.has(w)).length >= Math.ceil(want.size / 2);
  });
  const out = { ident, editions: scoreEditions(list, ident, editionHints(doc, words)) };
  resultCache.set(doc.id, out);
  return out;
}

const fmtDate = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const stars = (r) => '★★★★★'.slice(0, Math.round(r)) + '☆☆☆☆☆'.slice(0, 5 - Math.round(r));

// Draws the edition list into `body`. onSaveViews(views) stores which ones were opened.
export function drawScans(body, { doc, words, onSaveViews, isOpen }) {
  const box = h('div', { class: 'scans' });
  body.append(h('p', { class: 'muted small' }, 'Scans of printed editions of this book on the Internet Archive. Pick one to browse its pages. Needs internet.'), box);
  const load = async (refresh) => {
    box.replaceChildren(h('p', { class: 'muted' }, 'Searching the Internet Archive…'));
    let res;
    try { res = await findEditions(doc, words, { refresh }); } catch (e) {
      if (!isOpen()) return;
      box.replaceChildren(h('p', {}, e.message), h('button', { class: 'btn', onclick: () => load(true) }, 'Try again'));
      return;
    }
    if (!isOpen()) return;
    const views = doc.scanViews || {};
    const searchLink = `${IA}/search?query=${encodeURIComponent(`${res.ident.shortTitle} ${res.ident.lastName}`.trim())}&and[]=mediatype%3A%22texts%22`;
    if (!res.editions.length) {
      box.replaceChildren(h('p', {}, `No page scans found for “${res.ident.shortTitle}”${res.ident.lastName ? ` by ${res.ident.lastName}` : ''}.`),
        h('p', { class: 'small' }, h('a', { href: searchLink, target: '_blank', rel: 'noopener' }, 'Search archive.org in Safari')));
      return;
    }
    const rows = res.editions.map((e) => {
      const seen = views[e.identifier];
      const facts = [e.y, first(e.publisher), e.imagecount ? `${e.imagecount} pages` : '', `${(e.downloads || 0).toLocaleString()} views`].filter(Boolean).join(' · ');
      const vol = e.volume ? ` (vol. ${first(e.volume)})` : '';
      return h('button', { class: `chapter edition${e.recommended ? ' recommended' : ''}${seen ? ' seen' : ''}`, onclick: () => openScan(e, doc, onSaveViews, () => { if (isOpen()) load(false); }) },
        h('span', { class: 'ch-title' },
          e.recommended ? h('span', { class: 'ed-badge' }, '★ Recommended') : '',
          seen ? h('span', { class: 'ed-seen' }, `✓ Viewed ${fmtDate(seen.at)}${seen.n > 1 ? ` (${seen.n} times)` : ''}`) : '',
          h('span', { class: 'ed-title' }, `${first(e.title)}${vol}`),
          h('span', { class: 'small muted ed-facts' }, facts),
          e.creator ? h('span', { class: 'small muted ed-facts' }, joinAll(e.creator)) : '',
          e.num_reviews > 0 && e.avg_rating ? h('span', { class: 'small ed-rating', 'aria-label': `Rated ${e.avg_rating} of 5` }, `${stars(e.avg_rating)} ${(+e.avg_rating).toFixed(1)} (${e.num_reviews} review${e.num_reviews === 1 ? '' : 's'})`) : '',
          e.recommended && e.reason ? h('span', { class: 'small ed-reason' }, e.reason) : ''));
    });
    const nSeen = res.editions.filter((e) => views[e.identifier]).length;
    box.replaceChildren(
      h('p', { class: 'small muted' }, `${res.editions.length} edition${res.editions.length === 1 ? '' : 's'} found${nSeen ? `, ${nSeen} viewed before` : ''}. `,
        h('a', { href: '#', onclick: (ev) => { ev.preventDefault(); load(true); } }, 'Search again')),
      h('div', { class: 'chapter-list' }, rows),
      h('p', { class: 'small' }, h('a', { href: searchLink, target: '_blank', rel: 'noopener' }, 'Not here? Search archive.org in Safari')));
  };
  load(false);
}

// Full-screen page viewer: archive.org's own book reader, on its own (not synced to your place).
export function openScan(e, doc, onSaveViews, onClose) {
  const id = e.identifier;
  const views = { ...(doc.scanViews || {}) };
  views[id] = { at: Date.now(), n: (views[id]?.n || 0) + 1, title: first(e.title), year: e.y || null };
  onSaveViews(views);
  const page = `${IA}/details/${encodeURIComponent(id)}`;
  const frame = h('iframe', { class: 'scan-frame', src: `${IA}/embed/${encodeURIComponent(id)}`, title: `Pages of ${first(e.title)}`, allow: 'fullscreen', referrerpolicy: 'no-referrer' });
  const loading = h('p', { class: 'scan-loading' }, 'Loading pages from the Internet Archive…');
  frame.addEventListener('load', () => loading.remove());
  const viewer = h('div', { class: 'scan-viewer', role: 'dialog', 'aria-modal': 'true' },
    h('div', { class: 'scan-top' },
      h('button', { class: 'btn', onclick: () => close() }, '✕ Close'),
      h('span', { class: 'scan-title' }, `${first(e.title)}${e.y ? ` (${e.y})` : ''}`),
      h('a', { class: 'btn', href: page, target: '_blank', rel: 'noopener' }, 'Safari')),
    h('div', { class: 'scan-body' }, loading, frame));
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  function close() { viewer.remove(); document.removeEventListener('keydown', onKey); if (onClose) onClose(); }
  document.addEventListener('keydown', onKey);
  document.body.append(viewer);
  if (!navigator.onLine) toast('You seem to be offline. The pages need internet.');
}
