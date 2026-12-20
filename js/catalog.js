// Saved copy of the Project Gutenberg catalog, for instant search on the phone.
// Downloaded through the Safari inbox (Gutenberg doesn't allow browser apps to fetch it directly),
// boiled down to English books, and kept in IndexedDB. Gutenberg updates it weekly.
import { db } from './db.js';
import { getSettings } from './ui.js';

const KEY = 'gutenbergCatalog';
export const STALE_DAYS = 30;
let cache = null; // { updatedAt, rows: [[id, title, author, keyText, topicText]] }

// Minimal CSV parser: quoted fields, doubled quotes, newlines inside quotes.
export function parseCsv(text, onRow) {
  let i = 0;
  const n = text.length;
  let row = [];
  let field = '';
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 34 /* " */ && field === '') {
      i++;
      let start = i;
      let buf = '';
      for (;;) {
        const q = text.indexOf('"', i);
        if (q < 0) { buf += text.slice(start); i = n; break; }
        if (text.charCodeAt(q + 1) === 34) { buf += text.slice(start, q + 1); i = q + 2; start = i; continue; }
        buf += text.slice(start, q);
        i = q + 1;
        break;
      }
      field = buf;
      continue;
    }
    if (c === 44 /* , */) { row.push(field); field = ''; i++; continue; }
    if (c === 10 || c === 13) {
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') onRow(row);
      row = [];
      i += c === 13 && text.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    const next = text.slice(i).search(/[,\r\n]/);
    const end = next < 0 ? n : i + next;
    field += text.slice(i, end);
    i = end;
  }
  if (field !== '' || row.length) { row.push(field); onRow(row); }
}

export function fold(s) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

// "Austen, Jane, 1775-1817; Smith, John [Illustrator]" -> "Austen, Jane" (first real author)
function mainAuthor(field) {
  const people = field.split(';').map((p) => p.trim()).filter(Boolean);
  const pick = people.find((p) => !/\[(Illustrator|Translator|Editor|Contributor|Commentator|Annotator|Compiler)/i.test(p)) || people[0] || '';
  return pick.replace(/\[[^\]]*\]/g, '').replace(/,\s*(\d{1,4}\??\s*(BCE?)?\s*-\s*\d{0,4}\??\s*(BCE?)?|-?\d{3,4}\??)\s*$/i, '').replace(/,\s*$/, '').trim();
}

export function buildRows(csvText) {
  const rows = [];
  let header = null;
  let col = {};
  parseCsv(csvText, (r) => {
    if (!header) {
      header = r;
      r.forEach((name, k) => { col[name.trim()] = k; });
      return;
    }
    if (r[col.Type] !== 'Text') return;
    if (!/\ben\b/.test(r[col.Language] || '')) return;
    const id = Number(r[col['Text#']]);
    if (!id) return;
    const title = (r[col.Title] || '').replace(/\s+/g, ' ').trim();
    const author = mainAuthor(r[col.Authors] || '');
    const allAuthors = (r[col.Authors] || '').replace(/\[[^\]]*\]|\d+/g, ' ');
    const topics = `${r[col.Subjects] || ''}; ${r[col.Bookshelves] || ''}`;
    rows.push([id, title, author, fold(`${title} ${allAuthors}`).replace(/[^\p{L}\p{N}]+/gu, ' '), fold(topics)]);
  });
  if (!header || col['Text#'] === undefined || col.Title === undefined) throw new Error('The catalog file looked wrong. Try again later.');
  return rows;
}

export async function catalogInfo() {
  const c = cache || (await db.getKV(KEY, null));
  if (!c) return null;
  cache = c;
  return { updatedAt: c.updatedAt, count: c.rows.length, ageDays: Math.floor((Date.now() - c.updatedAt) / 86400000) };
}

export async function downloadCatalog(onProgress = () => {}) {
  const s = await getSettings();
  if (!s.inboxUrl || !s.inboxConnected) throw new Error('This device isn\'t connected to your Safari inbox, so the catalog can\'t download here. Use the phone that is connected, or set up the inbox in Settings → Safari inbox.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180000);
  try {
    const res = await fetch(`${s.inboxUrl}/books/catalog`, { headers: { Authorization: 'Bearer ' + s.inboxToken }, cache: 'no-store', signal: ctrl.signal });
    if (res.status === 404) {
      const e = new Error('Your inbox is running older code. It usually updates itself within a few minutes; if not, paste the new inbox code into Cloudflare (steps below).');
      e.code = 'OLD_WORKER';
      throw e;
    }
    if (!res.ok) {
      let msg = `error ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch (_) { /* not JSON */ }
      throw new Error(msg);
    }
    // Read in pieces so we can show progress.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      text += decoder.decode(value, { stream: true });
      onProgress(`Downloading… ${(got / 1048576).toFixed(1)} MB`);
    }
    text += decoder.decode();
    onProgress('Preparing…');
    await new Promise((r) => setTimeout(r, 30));
    const rows = buildRows(text);
    if (rows.length < 1000) throw new Error('The catalog came back incomplete. Try again later.');
    const c = { updatedAt: Date.now(), rows };
    await db.setKV(KEY, c);
    cache = c;
    return { count: rows.length };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('The download took more than 3 minutes. Try again on Wi-Fi.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Search the saved catalog. Returns gutendex-shaped results: { id, title, authors: ["Last, First"] }.
export async function searchCatalog(q, { topic = '', page = 1, perPage = 32 } = {}) {
  if (!cache) cache = await db.getKV(KEY, null);
  if (!cache) return null;
  const words = fold(q).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  const t = fold(topic);
  const phrase = words.join(' ');
  const hits = [];
  for (const r of cache.rows) {
    if (t && !r[4].includes(t)) continue;
    const key = ` ${r[3]} `;
    let ok = true;
    for (const w of words) if (!key.includes(` ${w}`)) { ok = false; break; }
    if (!ok) continue;
    const title = fold(r[1]).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    let score = 0;
    if (phrase) {
      if (title === phrase) score += 100;
      else if (title.startsWith(phrase)) score += 60;
      else if (` ${title} `.includes(` ${phrase} `)) score += 40;
      if (words.every((w) => ` ${title}`.includes(` ${w}`))) score += 20;
      if (fold(r[2]).includes(words[words.length - 1])) score += 10;
    }
    score -= Math.min(10, title.length / 20); // shorter titles first among equals
    hits.push([score, r]);
  }
  // Ties: lower Gutenberg numbers first (the long-established classics).
  hits.sort((a, b) => b[0] - a[0] || a[1][0] - b[1][0]);
  const start = (page - 1) * perPage;
  return {
    count: hits.length,
    more: start + perPage < hits.length,
    results: hits.slice(start, start + perPage).map(([, r]) => ({ id: r[0], title: r[1], authors: r[2] ? [r[2]] : [] })),
  };
}

export async function forgetCatalog() {
  cache = null;
  await db.setKV(KEY, null);
}
