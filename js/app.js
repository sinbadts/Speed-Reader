// App entry: routing and the library / add / quiz / settings / help screens.
import { db, uid, requestPersistence, sweepImages } from './db.js';
import { cleanText, countWords, splitTitle, tokenize, formatDuration, docKind, withoutFigures } from './text.js';
import { importFromUrl, importEpub, importPdf, stripGutenberg } from './importers.js';
import { renderReader } from './reader.js';
import { drawScans } from './scans.js';
import { renderStats } from './stats.js';
import { buildQuiz } from './quiz.js';
import { MODELS, DEFAULT_MODEL, MAX_WORDS, FORMATS, LEVELS, formatOf, levelOf, blankMatches, modelInfo, chosenModel, questionCount, estimateCost, money, makeQuestions, gradeAnswers, testSetup } from './ai.js';
import { exportBackup, importBackup } from './backup.js';
import { h, toast, modal, deleteDocWithUndo, getSettings, saveSettings, applyTheme, getPaces, READ_FONTS } from './ui.js';
import { SHORTCUT_SCRIPT, oneTapScript, inboxScript } from './shortcut-script.js';
import { catalogInfo, downloadCatalog, searchCatalog, STALE_DAYS } from './catalog.js';
import { inboxConfig, connectInbox, disconnectInbox, collectInbox, searchBooks, downloadBook, shortcutKeyInfo, registerSendKey } from './inbox.js';

export const APP_VERSION = '1.33.0';
const view = document.getElementById('view');
let cleanup = null;

function navigate(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

// Screens are drawn one at a time, so two quick navigations can't both draw into the page.
let routing = Promise.resolve();
function route() {
  routing = routing.then(drawRoute, drawRoute);
  return routing;
}

async function drawRoute() {
  if (location.hash.startsWith('#import=')) { await importFromHash(); return; }
  if (cleanup) { const c = cleanup; cleanup = null; await c(); }
  view.replaceChildren();
  window.scrollTo(0, 0);
  const hash = location.hash || '#/';
  const [path, query] = hash.slice(1).split('?');
  const params = new URLSearchParams(query || '');
  const parts = path.split('/').filter(Boolean);
  document.querySelectorAll('.tabbar a').forEach((a) => a.classList.toggle('active', a.getAttribute('href') === `#/${parts[0] || ''}`));
  try {
    switch (parts[0]) {
      case 'read': cleanup = await renderReader(view, parts[1], 'rsvp', navigate); break;
      case 'guide': cleanup = await renderReader(view, parts[1], 'guide', navigate); break;
      case 'add': await renderAdd(params); break;
      case 'books': await renderBooks(params); break;
      case 'stats': await renderStats(view); break;
      case 'settings': await renderSettings(params); break;
      case 'help': renderHelp(); break;
      case 'quiz': await renderQuiz(parts[1], params); break;
      default: await renderLibrary();
    }
    if (!['read', 'guide', 'quiz'].includes(parts[0])) await addResumeBar();
  } catch (e) {
    console.error(e);
    view.append(h('div', { class: 'page' }, h('p', { class: 'error' }, 'Something went wrong: ' + e.message)));
  }
}

// A "Continue" button above the tab bar, back to whatever was being read most recently.
async function addResumeBar() {
  document.querySelector('.resume-bar')?.remove();
  const docs = await db.listDocs(); // most recently read first
  const d = docs.find((x) => x.lastReadAt && !x.finishedAt);
  if (!d) return;
  const total = d.wordCount || 0;
  const pct = total ? ` · ${Math.round(((d.position || 0) / Math.max(1, total - 1)) * 100)}%` : '';
  const bar = h('a', { class: 'resume-bar', href: `#/${d.lastMode === 'guide' ? 'guide' : 'read'}/${d.id}` },
    h('span', { class: 'resume-play' }, '▶'), h('span', { class: 'resume-text' }, `Continue: ${d.title}`), h('span', { class: 'resume-pct' }, pct.replace(' · ', '')));
  view.append(bar);
}

// ---------- saving new items ----------
async function saveDoc({ title, text, source = '', chapters = null, startAt = 0, meta = null, figures = null, images = null }, { reuseExisting = false } = {}) {
  const clean = cleanText(text);
  const wordCount = countWords(clean);
  if (wordCount < 1) throw new Error('There is no text to save.');
  if (source) {
    const existing = (await db.listDocs()).find((d) => d.source === source);
    if (existing && reuseExisting) return existing.id;
    if (existing) {
      const choice = await modal({
        title: 'Already in your library',
        body: `"${existing.title}" came from the same place. Open that one, or add this as a new copy?`,
        buttons: [{ label: 'Add copy', value: 'add' }, { label: 'Open existing', value: 'open', primary: true }],
      });
      if (choice === 'open') return existing.id;
      if (choice !== 'add') return null;
    }
  }
  const doc = {
    id: uid(), title: (title || 'Untitled').trim().slice(0, 200), source, text: clean, wordCount,
    position: 0, chapters, addedAt: Date.now(), lastReadAt: null, finishedAt: null,
  };
  // EPUB books: start at the first real chapter (front matter stays in Contents).
  if (startAt > 0 && startAt < wordCount) { doc.startAt = startAt; doc.position = startAt; }
  if (meta) doc.meta = meta;
  // Pictures: only those still in the text (the Gutenberg license pages are cut out, for one).
  if (figures && figures.length && images && images.length) {
    const used = new Set();
    for (const m of clean.matchAll(/⟦fig:(\d+)⟧/g)) used.add(Number(m[1]));
    const imgs = new Set([...used].map((k) => figures[k]?.img).filter((x) => x != null));
    if (used.size) {
      doc.figures = figures.map((f, k) => (used.has(k) ? f : null));
      try {
        for (const k of imgs) {
          const im = images[k];
          await db.put('images', { key: `${doc.id}/${k}`, docId: doc.id, type: im.type, w: im.w, h: im.h, data: im.data });
        }
      } catch (e) {
        console.warn('Pictures not saved', e);
        await db.deleteImages(doc.id).catch(() => {});
        toast('The pictures could not be saved (the phone may be short of space). The text is saved.', { ms: 6000 });
      }
    }
  }
  await db.put('docs', doc);
  requestPersistence();
  return doc.id;
}

// Text from the Shortcut looks like: title, URL, blank line, article.
// True when a shared item has no article text, only its link (e.g. the page hadn't finished loading).
function onlyLink(parsed) {
  const body = (parsed.text || '').trim();
  return !body || /^https?:\/\/\S+$/.test(body) || countWords(body) < 15;
}
const ONLY_LINK_MSG = 'Only the link came through, not the article text. Wait until the article has fully loaded in Safari, then share again.';

function parsePasted(raw) {
  const text = raw.replace(/\r\n?/g, '\n').trim();
  const lines = text.split('\n');
  if (lines.length > 2 && /^https?:\/\/\S+$/.test(lines[1].trim()) && lines[0].trim().length <= 200) {
    return { title: lines[0].trim(), source: lines[1].trim(), text: lines.slice(2).join('\n') };
  }
  const { title, body } = splitTitle(text);
  return { title, source: '', text: body };
}

async function pasteFromClipboard() {
  let raw = '';
  try {
    raw = await navigator.clipboard.readText();
  } catch (_) {
    toast('Could not read the clipboard. Long-press in the text box below and choose Paste.', { ms: 6000 });
    navigate('#/add?focus=paste');
    return;
  }
  if (!raw || !raw.trim()) { toast('The clipboard is empty.'); return; }
  const parsed = parsePasted(raw);
  const id = await saveDoc(parsed);
  if (id) navigate(`#/read/${id}`);
}

// ---------- Library ----------
async function renderLibrary() {
  const [docs, settings, lastBackupAt, sessions] = await Promise.all([
    db.listDocs(), getSettings(), db.getKV('lastBackupAt', 0), db.all('sessions'),
  ]);
  const page = h('div', { class: 'page' });
  addPullToCheck(page);
  page.append(h('div', { class: 'title-row' }, h('h1', {}, 'Library'),
    h('a', { href: '#/help', class: 'chip' }, 'Help')));

  // Remind about backups: iPhone can clear website data for apps that are not used for a while.
  const days = lastBackupAt ? Math.floor((Date.now() - lastBackupAt) / 86400000) : null;
  if (docs.length && (days === null || days >= 7) && sessions.length) {
    page.append(h('div', { class: 'banner' },
      h('span', {}, days === null ? 'You have never backed up your library.' : `Last backup was ${days} days ago.`),
      h('button', { class: 'btn small', onclick: async () => { const r = await exportBackup(); if (!r.cancelled) { toast('Backup saved.'); route(); } } }, 'Back up now')));
  }

  page.append(h('div', { class: 'big-actions' },
    h('button', { class: 'btn primary big', onclick: pasteFromClipboard }, '📋 Paste from clipboard'),
    h('a', { class: 'btn big', href: '#/add' }, '＋ Add text, link or file')));

  if (!docs.length) {
    page.append(h('div', { class: 'empty' },
      h('p', {}, 'Nothing here yet.'),
      h('p', { class: 'muted' }, 'Copy an article and tap "Paste from clipboard", or add an EPUB or PDF. '),
      h('button', { class: 'btn', onclick: addSample }, 'Try a short sample')));
  }

  // Books and articles: color stripe + label, and filter buttons.
  let filter = localStorage.getItem('speed-reader-lib-filter') || 'all';
  const counts = { all: docs.length, book: 0, article: 0 };
  for (const d of docs) counts[docKind(d)]++;
  if (docs.length && counts.book && counts.article) {
    const chips = h('div', { class: 'chips lib-filter' });
    for (const [k, label] of [['all', 'All'], ['book', 'Books'], ['article', 'Articles']]) {
      const b = h('button', { class: `chip${k !== 'all' ? ' kind-' + k : ''}${filter === k ? ' on' : ''}` }, `${label} (${counts[k]})`);
      b.addEventListener('click', () => { localStorage.setItem('speed-reader-lib-filter', k); route(); });
      chips.append(b);
    }
    page.append(chips);
  } else filter = 'all';

  const list = h('ul', { class: 'doc-list' });
  for (const d of docs) {
    const kind = docKind(d);
    if (filter !== 'all' && kind !== filter) continue;
    const pct = d.wordCount > 1 ? Math.round((d.position / (d.wordCount - 1)) * 100) : 0;
    const leftMs = ((d.wordCount - d.position) / settings.wpm) * 60000;
    const status = d.finishedAt && pct >= 99 ? 'Finished' : `${pct}% · ${formatDuration(leftMs)} left`;
    const open = () => navigate(`#/${d.lastMode === 'guide' ? 'guide' : 'read'}/${d.id}`);
    const li = h('li', { class: `doc kind-${kind}` },
      h('button', { class: 'doc-main', onclick: open },
        h('div', { class: 'doc-title' }, d.title),
        h('div', { class: 'doc-meta' }, h('span', { class: 'kind-tag' }, kind === 'book' ? 'Book' : 'Article'), ` · ${d.wordCount.toLocaleString()} words · ${status}`),
        h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: pct + '%' } }))),
      h('button', { class: 'doc-more', 'aria-label': 'More options', onclick: () => docMenu(d) }, '⋯'));
    list.append(swipeToDelete(li, d));
  }
  page.append(list);
  view.append(page);
}

// Swipe a library row right to show Delete (Dan's choice); a long swipe deletes at once.
// Every delete can be undone from the message at the bottom for 10 seconds.
function swipeToDelete(li, d) {
  const W = 88;
  const delBtn = h('button', { class: 'swipe-del', 'aria-label': `Delete ${d.title}` }, 'Delete');
  const wrap = h('li', { class: 'swipe' }, delBtn);
  wrap.append(h('div', { class: 'swipe-front' }, ...li.childNodes));
  wrap.className = `swipe ${li.className}`;
  const front = wrap.querySelector('.swipe-front');
  let x0 = 0, y0 = 0, dx = 0, base = 0, dragging = false, decided = false, open = false;
  const set = (x, anim) => { front.style.transition = anim ? 'transform .2s ease' : 'none'; front.style.transform = x ? `translateX(${x}px)` : ''; };
  const close = () => { open = false; wrap.classList.remove('is-open'); set(0, true); };
  const remove = () => deleteDocWithUndo(d.id, { onDone: route, onUndo: route });
  delBtn.addEventListener('click', remove);
  front.addEventListener('touchstart', (e) => {
    const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; dx = 0; base = open ? W : 0; dragging = false; decided = false;
    for (const o of document.querySelectorAll('.swipe.is-open')) if (o !== wrap) o.dispatchEvent(new Event('swipeclose'));
  }, { passive: true });
  front.addEventListener('touchmove', (e) => {
    const t = e.touches[0]; const mx = t.clientX - x0, my = t.clientY - y0;
    if (!decided) { if (Math.abs(mx) < 8 && Math.abs(my) < 8) return; decided = true; dragging = Math.abs(mx) > Math.abs(my); }
    if (!dragging) return;
    e.preventDefault();
    dx = Math.max(0, base + mx);
    set(dx, false);
  }, { passive: false });
  front.addEventListener('touchend', () => {
    if (!dragging) return;
    if (dx > wrap.clientWidth * 0.6) { set(wrap.clientWidth, true); remove(); }
    else if (dx > W / 2) { open = true; wrap.classList.add('is-open'); set(W, true); }
    else close();
  });
  // A tap on an open row closes it instead of opening the item.
  front.addEventListener('click', (e) => { if (open || dragging) { e.stopPropagation(); e.preventDefault(); if (open) close(); dragging = false; } }, true);
  wrap.addEventListener('swipeclose', close);
  return wrap;
}

// A book: has chapters, came from Gutenberg or an EPUB/PDF file, or is long. Can be overridden.

async function docMenu(d) {
  const choice = await modal({
    title: d.title,
    body: h('p', { class: 'muted small' }, d.source ? `From: ${d.source}` : `Added ${new Date(d.addedAt).toLocaleDateString()}`),
    buttons: [
      { label: 'Read (RSVP)', value: 'read', primary: true },
      { label: 'Guide mode', value: 'guide' },
      { label: 'Comprehension check', value: 'quiz' },
      docKind(d) === 'book' && { label: 'Original pages (scans)', value: 'scans' },
      { label: 'Rename', value: 'rename' },
      { label: docKind(d) === 'book' ? 'Mark as article' : 'Mark as book', value: 'kind' },
      { label: 'Start over', value: 'restart' },
      { label: 'Delete', value: 'delete', danger: true },
      { label: 'Cancel', value: null },
    ].filter(Boolean),
  });
  if (choice === 'read') navigate(`#/read/${d.id}`);
  else if (choice === 'scans') {
    // Same edition list as ☰ → Scans in the reader.
    const full = await db.get('docs', d.id);
    const body = h('div', { class: 'panel-body' });
    const { words } = tokenize(full.text || '');
    drawScans(body, {
      doc: full, words,
      isOpen: () => body.isConnected,
      onSaveViews: async (views) => { full.scanViews = views; const cur = await db.get('docs', d.id); if (cur) { cur.scanViews = views; await db.put('docs', cur); } },
    });
    await modal({ title: `Original pages: ${d.title}`, body, buttons: [{ label: 'Close', value: null }] });
  }
  else if (choice === 'guide') navigate(`#/guide/${d.id}`);
  else if (choice === 'quiz') navigate(`#/quiz/${d.id}`);
  else if (choice === 'kind') {
    const full = await db.get('docs', d.id);
    full.kind = docKind(d) === 'book' ? 'article' : 'book';
    await db.put('docs', full);
    route();
  }
  else if (choice === 'rename') {
    const input = h('input', { type: 'text', value: d.title, class: 'input' });
    const ok = await modal({ title: 'Rename', body: input, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', value: true, primary: true }] });
    if (ok && input.value.trim()) {
      const full = await db.get('docs', d.id);
      full.title = input.value.trim();
      await db.put('docs', full);
      route();
    }
  } else if (choice === 'restart') {
    const full = await db.get('docs', d.id);
    full.position = full.startAt || 0; // books start after the front matter
    full.finishedAt = null;
    await db.put('docs', full);
    route();
  } else if (choice === 'delete') {
    await deleteDocWithUndo(d.id, { onDone: route, onUndo: route });
  }
}

async function addSample() {
  const text = `Speed reading with RSVP

RSVP stands for rapid serial visual presentation. Instead of moving your eyes across a line, the words come to you, one at a time, in the same spot on the screen. The red letter marks the point your eye should rest on.

Most people read between two hundred and three hundred words per minute. Much of that time is spent moving the eyes and jumping back to words already read. When the words come to you, those movements go away.

Start at a speed that feels easy. Raise it a little at a time. If you lose the thread, tap to pause, read the sentence shown under the word, and tap again to carry on.

When you finish an item you can take a short check of what you remember. Your speed and scores are kept on the Stats page, so you can see your progress over the next two weeks.`;
  const parsed = parsePasted(text);
  const id = await saveDoc({ ...parsed, source: 'sample' });
  if (id) navigate(`#/read/${id}`);
}

// ---------- Add ----------
async function renderAdd(params) {
  const page = h('div', { class: 'page' }, h('h1', {}, 'Add'));

  // Paste
  const titleIn = h('input', { type: 'text', class: 'input', placeholder: 'Title (optional)' });
  const textIn = h('textarea', { class: 'input', rows: 8, placeholder: 'Paste or type text here…' });
  page.append(h('section', { class: 'card' },
    h('h2', {}, 'Paste text'),
    h('button', { class: 'btn primary', onclick: pasteFromClipboard }, '📋 Paste from clipboard and start'),
    h('p', { class: 'muted small' }, 'Or paste into the box:'),
    titleIn, textIn,
    h('button', { class: 'btn', onclick: async () => {
      if (!textIn.value.trim()) { toast('The box is empty.'); return; }
      const parsed = titleIn.value.trim() ? { title: titleIn.value.trim(), text: textIn.value, source: '' } : parsePasted(textIn.value);
      const id = await saveDoc(parsed);
      if (id) navigate(`#/read/${id}`);
    } }, 'Save and read')));

  // URL
  const urlIn = h('input', { type: 'url', class: 'input', placeholder: 'https://…', autocapitalize: 'off' });
  const urlBtn = h('button', { class: 'btn' }, 'Load');
  urlBtn.addEventListener('click', async () => {
    const url = urlIn.value.trim();
    if (!/^https?:\/\//.test(url)) { toast('Enter a full web address starting with https://'); return; }
    urlBtn.disabled = true; urlBtn.textContent = 'Loading…';
    try {
      const r = await importFromUrl(url);
      const id = await saveDoc(r);
      if (id) navigate(`#/read/${id}`);
    } catch (e) {
      modal({ title: 'Could not load that page', body: e.message });
    } finally { urlBtn.disabled = false; urlBtn.textContent = 'Load'; }
  });
  page.append(h('section', { class: 'card' },
    h('h2', {}, 'Load a web address'),
    h('p', { class: 'muted small' }, 'Works only for sites that allow it — most news sites do not. For those, use the Safari Shortcut (see Help) or copy and paste.'),
    h('div', { class: 'row' }, urlIn, urlBtn)));

  // Files
  const status = h('p', { class: 'muted small' });
  const fileIn = h('input', { type: 'file', accept: '.epub,.pdf,.txt,application/epub+zip,application/pdf,text/plain', class: 'file-input' });
  fileIn.addEventListener('change', async () => {
    const file = fileIn.files[0];
    if (!file) return;
    status.textContent = `Opening ${file.name}…`;
    try {
      let r;
      if (/\.epub$/i.test(file.name) || file.type === 'application/epub+zip') r = await importEpub(file, { pictures: (await getSettings()).bookPictures !== false });
      else if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
        r = await importPdf(file, (p, n) => { status.textContent = `Reading page ${p} of ${n}…`; });
      } else r = { title: file.name.replace(/\.txt$/i, ''), text: await file.text(), source: file.name };
      const id = await saveDoc(stripGutenberg(r));
      status.textContent = '';
      if (id) navigate(`#/read/${id}`);
    } catch (e) {
      console.error(e);
      status.textContent = '';
      modal({ title: 'Could not open that file', body: e.message });
    }
    fileIn.value = '';
  });
  page.append(h('section', { class: 'card' },
    h('h2', {}, 'Open a book or document'),
    h('p', { class: 'muted small' }, 'EPUB, PDF or plain text from Files, iCloud Drive, or downloads. Copy-protected (DRM) books such as Kindle or Apple Books purchases cannot be opened.'),
    h('label', { class: 'btn' }, 'Choose file…', fileIn),
    status));

  page.append(h('p', { class: 'muted small center' }, h('a', { href: '#/help' }, 'How to send articles from Safari (including NYT and other sites you log in to)')));
  view.append(page);
  if (params.get('focus') === 'paste') textIn.focus();
}

// ---------- Free books ----------
async function addGutenbergBook(book, btn) {
  const source = `gutenberg:${book.id}`;
  const existing = (await db.listDocs()).find((d) => d.source === source);
  if (existing) { navigate(`#/read/${existing.id}`); return; }
  btn.disabled = true; btn.textContent = 'Downloading…';
  try {
    const pictures = (await getSettings()).bookPictures !== false;
    const file = await downloadBook(book.id, book.title, { pictures });
    btn.textContent = 'Opening…';
    let r = file.name.endsWith('.epub') ? await importEpub(file, { pictures }) : { title: book.title, text: await file.text() };
    const author = book.authors && book.authors[0] ? book.authors[0].split(',').reverse().join(' ').trim() : '';
    r = stripGutenberg({ ...r, title: author ? `${book.title} — ${author}` : book.title, source });
    const id = await saveDoc(r);
    if (id) { toast('Added to your library.'); navigate(`#/read/${id}`); }
  } catch (e) {
    console.error(e);
    modal({ title: 'Could not add that book', body: `${e.message}. You can also get it from gutenberg.org in Safari (see the bottom of this page).` });
    btn.disabled = false; btn.textContent = 'Add';
  }
}

async function renderBooks(params) {
  const page = h('div', { class: 'page' }, h('h1', {}, 'Free books'));
  addPullToCheck(page);
  view.append(page);
  const cfg = await inboxConfig();
  const sources = h('section', { class: 'card' }, h('h2', {}, 'Other ways to get free books'),
    h('ul', { class: 'small steps' },
      h('li', {}, h('a', { href: 'https://standardebooks.org/ebooks', target: '_blank', rel: 'noopener' }, 'Standard Ebooks'),
        ': carefully edited, nicely formatted classics. Open a book, tap Download → "Compatible epub", then in Speed Reader tap Add → Choose file.'),
      h('li', {}, h('a', { href: 'https://www.gutenberg.org', target: '_blank', rel: 'noopener' }, 'Project Gutenberg website'),
        ': if the search here fails, find the book there, tap "EPUB3" (or "EPUB (no images)"), then Add → Choose file.')),
    h('p', { class: 'muted small' }, 'Books you buy from Kindle or Apple Books are copy-protected and can\'t be opened.'));

  if (!cfg.connected) {
    page.append(h('section', { class: 'card' },
      h('p', {}, 'Searching Project Gutenberg from here uses your Safari inbox, because Gutenberg doesn\'t let apps download books directly.'),
      h('a', { class: 'btn primary', href: '#/settings' }, 'Set up the Safari inbox')), sources);
    return;
  }

  const q = h('input', { type: 'search', class: 'input', placeholder: 'Title or author, e.g. Austen', value: params.get('q') || '', enterkeyhint: 'search' });
  const go = h('button', { class: 'btn primary' }, 'Search');
  const list = h('ul', { class: 'doc-list' });
  const note = h('p', { class: 'muted small' });
  const more = h('button', { class: 'btn', hidden: true }, 'More results');
  let current = 1;
  let topic = params.get('topic') || '';
  const TOPICS = [['', 'Popular'], ['fiction', 'Fiction'], ['mystery', 'Mystery'], ['adventure', 'Adventure'], ['science fiction', 'Sci-fi'], ['romance', 'Romance'], ['history', 'History'], ['biography', 'Biography'], ['philosophy', 'Philosophy'], ['poetry', 'Poetry'], ['children', 'Children'], ['humor', 'Humor']];
  const chips = h('div', { class: 'chips' });
  const paint = () => chips.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.t === topic));
  for (const [t, label] of TOPICS) {
    const b = h('button', { class: 'chip', 'data-t': t }, label);
    b.addEventListener('click', () => { topic = t; paint(); setHash(); load(true); });
    chips.append(b);
  }
  paint();
  const setHash = () => { const p = new URLSearchParams(); if (q.value.trim()) p.set('q', q.value.trim()); if (topic) p.set('topic', topic); history.replaceState(null, '', '#/books' + (p.toString() ? '?' + p : '')); };
  const owned = new Map((await db.listDocs()).filter((d) => /^gutenberg:/.test(d.source || '')).map((d) => [d.source, d.id]));

  // Saved catalog: instant title/author search on the phone.
  const catStatus = h('span', { class: 'small muted' });
  const catBtn = h('button', { class: 'btn small' });
  const catCard = h('div', { class: 'catalog-bar' }, catStatus, catBtn);
  let info = await catalogInfo();
  function paintCatalog() {
    if (!info) {
      catStatus.textContent = 'Search is slow because it asks Gutenberg each time. Save the catalog (about 14 MB, once) for instant search.';
      catBtn.textContent = 'Save catalog';
      catBtn.classList.add('primary');
    } else {
      const when = new Date(info.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      catStatus.textContent = info.ageDays >= STALE_DAYS
        ? `Saved catalog is ${info.ageDays} days old, so newer books are missing. ${info.count.toLocaleString()} books.`
        : `Instant search: ${info.count.toLocaleString()} books saved ${when}.`;
      catBtn.textContent = 'Update';
      catBtn.classList.toggle('primary', info.ageDays >= STALE_DAYS);
    }
  }
  paintCatalog();
  catBtn.addEventListener('click', async () => {
    catBtn.disabled = true;
    try {
      const r = await downloadCatalog((msg) => { catStatus.textContent = msg; });
      info = await catalogInfo();
      toast(`Catalog saved: ${r.count.toLocaleString()} books.`);
    } catch (e) {
      console.error(e);
      modal({ title: 'Could not save the catalog', body: e.code === 'OLD_WORKER' ? h('div', {}, h('p', {}, e.message), updateInboxSteps()) : e.message });
    }
    catBtn.disabled = false;
    paintCatalog();
  });

  async function load(reset) {
    if (reset) { current = 1; list.replaceChildren(); }
    const local = !!(info && q.value.trim());
    note.textContent = q.value.trim() && !local ? 'Searching… this can take up to 30 seconds. Save the catalog above for instant search.' : 'Loading…';
    more.hidden = true;
    try {
      const r = local ? await searchCatalog(q.value.trim(), { topic, page: current }) : await searchBooks(q.value.trim(), current, topic);
      const label = (TOPICS.find(([t]) => t === topic) || [])[1];
      const nBooks = `${r.count.toLocaleString()} book${r.count === 1 ? '' : 's'}`;
      note.textContent = local
        ? `${nBooks}${topic ? ` in ${label}` : ''}, best title matches first`
        : q.value.trim() || topic ? `${nBooks}${topic ? ` in ${label}` : ''}, most popular first` : 'Most popular on Project Gutenberg';
      for (const b of r.results) {
        const have = owned.get(`gutenberg:${b.id}`);
        const btn = h('button', { class: have ? 'btn small' : 'btn small primary' }, have ? 'Open' : 'Add');
        btn.addEventListener('click', () => (have ? navigate(`#/read/${have}`) : addGutenbergBook(b, btn)));
        list.append(h('li', { class: 'doc book' },
          h('div', { class: 'doc-main' },
            h('div', { class: 'doc-title' }, b.title),
            h('div', { class: 'doc-meta' }, (b.authors || []).map((a) => a.split(',').reverse().join(' ').trim()).join(', ') || 'Unknown author')),
          h('div', { class: 'book-action' }, btn)));
      }
      if (!r.results.length) note.textContent = 'No books found. Try fewer words, or just the author\'s last name.';
      more.hidden = !r.more;
    } catch (e) {
      note.textContent = '';
      list.append(h('li', { class: 'card error small' }, e.message, e.code === 'OLD_WORKER' ? updateInboxSteps() : ''));
    }
  }
  go.addEventListener('click', () => { setHash(); load(true); });
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
  more.addEventListener('click', () => { current++; load(false); });

  page.append(h('div', { class: 'row' }, q, go), catCard, chips, note, list, more, sources);
  load(true);
}

// ---------- Quiz ----------
async function renderQuiz(docId, params) {
  const doc = await db.get('docs', docId);
  const page = h('div', { class: 'page' });
  view.append(page);
  if (!doc) { page.append(h('p', {}, 'That item is no longer in your library.')); return; }
  const { words } = tokenize(doc.text);
  const to = Math.min(words.length - 1, params.has('to') ? Number(params.get('to')) : (doc.position > 50 ? doc.position : words.length - 1));
  const from = Math.max(0, params.has('from') ? Number(params.get('from')) : to - 1500);
  const label = params.get('label') || '';
  const back = params.get('back'); // 'read' or 'guide' when opened from the reader
  const span = to - from + 1;
  const settings = await getSettings();
  if (back) page.append(h('a', { class: 'back-link', href: `#/${back}/${docId}` }, '‹ Back to reading'));
  page.append(h('h1', {}, 'Comprehension check'),
    h('p', { class: 'muted small' }, doc.title, h('br'), `${label ? label + ' · ' : ''}${span.toLocaleString()} words`));

  // What gets saved: filled in by whichever kind of check is showing.
  const result = { mode: 'local', score: 0, total: 0, extra: {} };
  const body = h('div');
  const aiReady = !!settings.inboxConnected;
  let mode = aiReady && settings.aiQuiz && navigator.onLine !== false ? 'ai' : 'local';
  const modeBtns = {
    local: h('button', { class: 'btn choice' }, 'Quick (on phone)'),
    ai: h('button', { class: 'btn choice' }, 'Smart (Claude)'),
  };
  const showMode = (m) => {
    mode = m;
    Object.entries(modeBtns).forEach(([k, b]) => b.classList.toggle('selected', k === m));
    body.replaceChildren();
    if (m === 'ai') smart(); else quick();
  };
  modeBtns.local.addEventListener('click', () => showMode('local'));
  modeBtns.ai.addEventListener('click', () => showMode('ai'));
  if (aiReady) page.append(h('div', { class: 'row mode-switch' }, modeBtns.local, modeBtns.ai));
  else page.append(h('p', { class: 'muted small' }, 'Want deeper questions written and graded by Claude? See ', h('a', { href: '#/settings' }, 'Settings → Smart questions'), '.'));
  page.append(body);

  // ----- Quick check: fill-in-the-blank, made on the phone.
  let quickQs = null;
  function quick() {
    // More questions for longer stretches: 4 up to 1,500 words, 6 up to 5,000, then 8.
    const count = span > 5000 ? 8 : span > 1500 ? 6 : 4;
    if (!quickQs) quickQs = span >= 60 ? buildQuiz(withoutFigures(words.slice(from, to + 1)), count) : [];
    const questions = quickQs;
    Object.assign(result, { mode: 'local', score: 0, total: questions.length, extra: {} });
    if (!questions.length) {
      body.append(h('p', {}, 'There is not enough text read yet to make questions. You can still rate how well you understood it.'));
    } else {
      body.append(h('p', { class: 'muted small' }, 'Pick the missing word. Questions come from the part you just read.'));
    }
    questions.forEach((q, n) => {
      const box = h('div', { class: 'card quiz-q' }, h('p', {}, `${n + 1}. ${q.prompt}`));
      const btns = q.choices.map((c) => h('button', { class: 'btn choice' }, c));
      btns.forEach((b) => b.addEventListener('click', () => {
        if (box.dataset.done) return;
        box.dataset.done = '1';
        const right = b.textContent === q.answer;
        if (right) result.score++;
        btns.forEach((x) => {
          x.disabled = true;
          if (x.textContent === q.answer) { x.classList.add('correct'); x.textContent = '✓ ' + x.textContent; }
        });
        if (!right) { b.classList.add('wrong'); b.textContent = '✗ ' + b.textContent; }
      }));
      box.append(h('div', { class: 'choices' }, btns));
      body.append(box);
    });
  }

  // ----- Smart questions: written by Claude through the inbox. Multiple choice and fill in
  // the blank are scored here on the phone; written answers are graded by Claude.
  const smartCache = {}; // by format and level, so switching back and forth doesn't ask Claude again
  let smartRun = 0;
  let optsOpen = false; // keep Question options open after a change
  let started = false; // past the summary (stays so after changing the format)
  const opts = { aiFormat: formatOf(settings), aiLevel: levelOf(settings), aiSummaryFirst: settings.aiSummaryFirst !== false };
  const summaryOf = () => `${FORMATS.find((f) => f.id === opts.aiFormat).name.replace(/ \(.*\)$/, '')} · ${LEVELS.find((l) => l.id === opts.aiLevel).name}${opts.aiSummaryFirst ? ' · summary first' : ''}`;

  function smartOptions() {
    const fmt = h('select', { class: 'input' }, FORMATS.map((f) => h('option', { value: f.id }, f.name)));
    fmt.value = opts.aiFormat;
    const lvl = h('select', { class: 'input' }, LEVELS.map((l) => h('option', { value: l.id }, l.name)));
    lvl.value = opts.aiLevel;
    const sum = h('input', { type: 'checkbox' });
    sum.checked = opts.aiSummaryFirst;
    const change = async (patch) => { Object.assign(opts, patch); optsOpen = true; await saveSettings(patch); smart(); };
    fmt.addEventListener('change', () => change({ aiFormat: fmt.value }));
    lvl.addEventListener('change', () => change({ aiLevel: lvl.value }));
    sum.addEventListener('change', () => change({ aiSummaryFirst: sum.checked }));
    const el = h('details', { class: 'card small smart-opts', open: optsOpen || undefined }, h('summary', {}, `Question options: ${summaryOf()}`),
      h('label', { class: 'setting stack' }, h('span', {}, 'Format'), fmt),
      h('label', { class: 'setting stack' }, h('span', {}, 'Level'), lvl),
      h('label', { class: 'setting check' }, sum, h('span', {}, 'Show a summary before the questions')),
      h('p', { class: 'muted' }, 'A new format or level asks Claude for new questions. The summary comes with the questions, so it costs nothing extra.'));
    el.addEventListener('toggle', () => { optsOpen = el.open; });
    return el;
  }

  async function smart() {
    const run = ++smartRun;
    body.replaceChildren();
    Object.assign(result, { mode: 'ai', score: 0, total: 0, extra: {} });
    const model = chosenModel(settings);
    const info = modelInfo(model);
    const { aiFormat: format, aiLevel: level } = opts;
    const usedFrom = Math.max(from, to - MAX_WORDS + 1);
    const passage = withoutFigures(words.slice(usedFrom, to + 1)).join(' ');
    const area = h('div');
    body.append(smartOptions(), area);
    const fallback = (e) => {
      const box = h('div', { class: 'card error small' }, h('p', {}, e.message));
      if (e.code === 'OLD_WORKER') box.append(updateInboxSteps());
      if (['NO_KEY', 'BAD_KEY', 'NO_CREDIT', 'BAD_MODEL'].includes(e.code)) box.append(h('p', {}, h('a', { href: '#/settings?focus=ai' }, 'Open Settings → Smart questions')));
      box.append(h('button', { class: 'btn', onclick: () => showMode('local') }, 'Use the quick check instead'));
      area.replaceChildren(box);
    };
    if (span < 150) { area.append(h('p', {}, 'Smart questions need at least 150 words of reading. Use the quick check for now, or read on.')); return; }
    const key = `${format}/${level}`;
    if (!smartCache[key]) {
      const est = estimateCost(span, model, format);
      area.append(h('p', { class: 'muted' }, `Claude is writing questions… (${info.name}${est != null ? `, about ${money(est)} for this check` : ''})`));
      try {
        const count = questionCount(Math.min(span, MAX_WORDS));
        const made = await makeQuestions({ passage, title: doc.title, label, count, model, format, level });
        smartCache[key] = { ...made, answers: [], picks: [], graded: null };
      } catch (e) {
        if (mode === 'ai' && run === smartRun) fallback(e);
        return;
      }
      if (mode !== 'ai' || run !== smartRun) return; // switched away while waiting
      area.replaceChildren();
    }
    const st = smartCache[key];
    if (usedFrom > from) area.append(h('p', { class: 'muted small' }, `This stretch is long, so the questions cover the last ${MAX_WORDS.toLocaleString()} words.`));

    const summaryCard = (open) => h('details', { class: 'card summary', open: open || undefined },
      h('summary', {}, 'Summary of this passage'),
      h('p', {}, st.summary),
      st.points.length ? h('ul', {}, st.points.map((p) => h('li', {}, p))) : '');
    const questionsArea = h('div');
    const showQuestions = () => (st.format === 'written' ? writtenQuestions(st, questionsArea) : tapQuestions(st, questionsArea));
    if (opts.aiSummaryFirst && st.summary) {
      if (!started) {
        const startBtn = h('button', { class: 'btn primary' }, 'Start the questions');
        const card = summaryCard(true);
        area.append(card, startBtn, questionsArea);
        startBtn.addEventListener('click', () => { started = true; card.open = false; startBtn.remove(); showQuestions(); });
        return;
      }
      area.append(summaryCard(false));
    }
    area.append(questionsArea);
    showQuestions();
  }

  const baseExtra = (st) => ({ model: st.model, format: st.format, level: st.level, summaryFirst: !!(opts.aiSummaryFirst && st.summary) });

  // Multiple choice and fill in the blank: scored on the phone as you answer.
  function tapQuestions(st, el) {
    const update = () => {
      const right = st.picks.filter((p) => p && p.right).length;
      Object.assign(result, { mode: 'ai', score: right, total: st.questions.length });
      result.extra = {
        ...baseExtra(st), cost: st.cost || 0,
        items: st.questions.map((q, n) => ({ q: q.question, a: st.picks[n]?.chosen || '', score: st.picks[n]?.right ? 2 : 0, feedback: q.explanation })),
      };
      const done = st.picks.filter(Boolean).length;
      status.replaceChildren(done === st.questions.length
        ? h('span', {}, h('strong', {}, `Score: ${right} of ${st.questions.length}. `), st.cost ? h('span', { class: 'muted' }, `This check cost about ${money(st.cost)}.`) : '')
        : `${done} of ${st.questions.length} answered.`);
    };
    const status = h('p', { class: 'small' });
    const kinds = new Set(st.questions.map((q) => q.kind));
    el.append(h('p', { class: 'muted small' }, kinds.has('blank')
      ? 'Tap an answer, or type the missing word or phrase. Spelling doesn\'t have to be perfect.'
      : 'Tap the best answer.'));
    st.questions.forEach((q, n) => {
      const box = h('div', { class: 'card quiz-q' }, h('p', {}, h('strong', {}, `${n + 1}. `), q.question));
      const answerArea = h('div');
      box.append(answerArea);
      el.append(box);
      const finish = (chosen, right) => {
        st.picks[n] = { chosen, right };
        showChoices(true);
        update();
      };
      const reveal = () => {
        const p = st.picks[n];
        if (!p) return;
        box.append(
          h('p', { class: `grade grade-${p.right ? 2 : 0}` }, h('strong', {}, p.right ? '✓ Right' : `✗ The answer is “${q.answer}”`), q.choices.includes(p.chosen) ? '' : ` (you typed “${p.chosen}”)`, q.explanation ? ` · ${q.explanation}` : ''),
          q.evidence ? h('p', { class: 'muted small' }, `From the text: “${q.evidence}”`) : '');
      };
      // Answer buttons; after answering they show which was right.
      function showChoices(answered) {
        const btns = q.choices.map((c) => h('button', { class: 'btn choice' }, c));
        btns.forEach((b, i) => {
          const c = q.choices[i];
          if (answered) {
            b.disabled = true;
            if (c === q.answer) { b.classList.add('correct'); b.textContent = '✓ ' + c; } else if (c === st.picks[n].chosen) { b.classList.add('wrong'); b.textContent = '✗ ' + c; }
          } else b.addEventListener('click', () => finish(c, c === q.answer));
        });
        answerArea.replaceChildren(h('div', { class: 'choices stack' }, btns));
        if (answered) reveal();
      }
      if (st.picks[n]) { showChoices(true); return; }
      if (q.kind === 'mc') { showChoices(false); return; }
      // Fill in the blank: type it, or show the choices.
      const input = h('input', { class: 'input', placeholder: 'Missing word or phrase', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'done' });
      const check = h('button', { class: 'btn' }, 'Check');
      const typed = () => {
        if (!input.value.trim()) { toast('Type your answer first, or tap Show choices.'); return; }
        finish(input.value.trim(), blankMatches(input.value, q.answer, q.accept));
      };
      check.addEventListener('click', typed);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); typed(); } });
      const choicesLink = h('button', { class: 'link small' }, 'Show choices');
      choicesLink.addEventListener('click', () => showChoices(false));
      answerArea.append(h('div', { class: 'row blank-row' }, input, check), q.choices.length >= 3 ? choicesLink : '');
    });
    el.append(status);
    update();
  }

  // Written answers, graded by Claude (a second request).
  function writtenQuestions(st, el) {
    result.extra = baseExtra(st);
    el.append(h('p', { class: 'muted small' }, 'Answer in your own words. A sentence or two is plenty, and spelling doesn\'t count.'));
    const boxes = st.questions.map((q, n) => {
      const ta = h('textarea', { class: 'input', rows: 3, placeholder: 'Your answer' });
      ta.value = st.answers[n] || '';
      ta.addEventListener('input', () => { st.answers[n] = ta.value; });
      const box = h('div', { class: 'card quiz-q' }, h('p', {}, h('strong', {}, `${n + 1}. `), q.question), ta);
      el.append(box);
      return { box, ta };
    });
    const gradeBtn = h('button', { class: 'btn primary' }, 'Grade my answers');
    const status = h('p', { class: 'muted small' });
    el.append(gradeBtn, status);

    const showGrades = () => {
      const g = st.graded;
      gradeBtn.remove();
      let points = 0;
      st.questions.forEach((q, n) => {
        const r = g.results[n];
        points += r.score;
        boxes[n].ta.disabled = true;
        const mark = r.score === 2 ? '✓ Right' : r.score === 1 ? '½ Partly right' : '✗ Missed';
        boxes[n].box.append(
          h('p', { class: `grade grade-${r.score}` }, h('strong', {}, mark), r.feedback ? ` · ${r.feedback}` : ''),
          h('details', { class: 'small' }, h('summary', {}, 'Model answer'),
            h('p', {}, q.answer), q.evidence ? h('p', { class: 'muted' }, `From the text: “${q.evidence}”`) : ''));
      });
      result.score = points / 2;
      result.total = st.questions.length;
      result.extra = {
        ...baseExtra(st), cost: (st.cost || 0) + (g.cost || 0),
        items: st.questions.map((q, n) => ({ q: q.question, a: st.answers[n] || '', score: g.results[n].score, feedback: g.results[n].feedback })),
      };
      const costLine = result.extra.cost ? ` This check cost about ${money(result.extra.cost)}.` : '';
      status.replaceChildren(h('strong', {}, `Score: ${result.score} of ${result.total}. `), g.overall || '', h('span', { class: 'muted' }, costLine));
      status.className = 'small';
    };
    if (st.graded) { showGrades(); return; }
    gradeBtn.addEventListener('click', async () => {
      if (!st.answers.some((a) => (a || '').trim())) { toast('Type at least one answer first.'); return; }
      gradeBtn.disabled = true; gradeBtn.textContent = 'Claude is grading…';
      try {
        st.graded = await gradeAnswers({ passage: withoutFigures(words.slice(Math.max(from, to - MAX_WORDS + 1), to + 1)).join(' '), title: doc.title, label, questions: st.questions, answers: st.answers, model: st.model });
        if (mode === 'ai' && gradeBtn.isConnected) showGrades(); // else it shows next time
      } catch (e) {
        gradeBtn.disabled = false; gradeBtn.textContent = 'Grade my answers';
        status.replaceChildren(e.message, e.code === 'OLD_WORKER' ? updateInboxSteps() : '');
      }
    });
  }

  showMode(mode);

  let selfRating = 0;
  const ratingRow = h('div', { class: 'rating' }, [1, 2, 3, 4, 5].map((n) => {
    const b = h('button', { class: 'btn choice' }, String(n));
    b.addEventListener('click', () => {
      selfRating = n;
      ratingRow.querySelectorAll('button').forEach((x) => x.classList.toggle('selected', x === b));
    });
    return b;
  }));
  const recall = h('textarea', { class: 'input', rows: 3, placeholder: 'Optional: the main point in a sentence or two' });
  page.append(h('div', { class: 'card' },
    h('h2', {}, 'How well did you understand it?'),
    h('p', { class: 'muted small' }, '1 = lost me, 5 = got all of it'),
    ratingRow, recall,
    h('button', { class: 'btn primary', onclick: async () => {
      // Smart questions that were never graded count as a self-rating only.
      const graded = result.mode === 'local' || result.extra.items;
      const total = graded ? result.total : 0;
      const score = graded ? result.score : 0;
      await db.put('quizzes', {
        id: uid(), docId, at: Date.now(), score, total,
        questions: total, selfRating, recall: recall.value.trim(), wpm: settings.wpm,
        from, to, words: span, label, mode: result.mode, ...result.extra,
      });
      const fresh = await db.get('docs', docId);
      if (fresh) { fresh.lastCheckIndex = Math.max(fresh.lastCheckIndex ?? -1, to); await db.put('docs', fresh); }
      toast(total ? `Saved: ${score} of ${total} right.` : 'Saved.');
      navigate(back ? `#/${back}/${docId}` : '#/stats');
    } }, 'Save result')));
}

// ---------- Settings ----------
async function renderSettings(params = new URLSearchParams()) {
  const s = await getSettings();
  const page = h('div', { class: 'page' });
  const backTo = params.get('back');
  if (backTo && /^(read|guide)\/[\w-]+$/.test(backTo)) page.append(h('a', { class: 'back-link', href: `#/${backTo}` }, '‹ Back to reading'));
  page.append(h('h1', {}, 'Settings'));

  const num = (label, key, min, max, step, suffix = '') => {
    const out = h('span', { class: 'value' }, `${s[key]}${suffix}`);
    const input = h('input', { type: 'range', min, max, step, value: s[key] });
    input.addEventListener('input', () => { out.textContent = `${input.value}${suffix}`; });
    input.addEventListener('change', () => saveSettings({ [key]: Number(input.value) }));
    return h('label', { class: 'setting' }, h('span', {}, label), out, input);
  };
  const paceSlider = (label, key) => {
    const out = h('span', { class: 'value' }, `${getPaces(s)[key]} wpm`);
    const input = h('input', { type: 'range', min: 100, max: 1500, step: 25, value: getPaces(s)[key] });
    input.addEventListener('input', () => { out.textContent = `${input.value} wpm`; });
    input.addEventListener('change', () => saveSettings({ paces: { ...getPaces(s), [key]: Number(input.value) } }));
    return h('label', { class: 'setting' }, h('span', {}, label), out, input);
  };
  const check = (label, key) => {
    const input = h('input', { type: 'checkbox' });
    input.checked = !!s[key];
    input.addEventListener('change', () => saveSettings({ [key]: input.checked }));
    return h('label', { class: 'setting check' }, input, h('span', {}, label));
  };
  const theme = h('select', { class: 'input' }, ['dark', 'light', 'sepia'].map((t) => h('option', { value: t }, t[0].toUpperCase() + t.slice(1))));
  theme.value = s.theme;
  theme.addEventListener('change', () => saveSettings({ theme: theme.value }));

  // Settings are grouped into sections that open and close (remembered on this phone).
  // Stored setting names are unchanged.
  const openGroups = new Set(JSON.parse(localStorage.getItem('speed-reader-open-groups') || '["speed"]'));
  const group = (id, title, ...children) => {
    const d = h('details', { class: 'set-group', id: `g-${id}` }, h('summary', {}, h('h2', {}, title)), ...children);
    d.open = openGroups.has(id);
    d.addEventListener('toggle', () => {
      if (d.open) openGroups.add(id); else openGroups.delete(id);
      localStorage.setItem('speed-reader-open-groups', JSON.stringify([...openGroups]));
    });
    return d;
  };
  const card = (...children) => h('section', { class: 'card' }, ...children);

  page.append(group('speed', 'Speed and pauses', card(
    paceSlider('Easy speed (articles)', 'easy'),
    paceSlider('Book speed', 'book'),
    paceSlider('Dense speed', 'dense'),
    (() => {
      const sel = h('select', { class: 'input' }, h('option', { value: 0 }, 'Auto (steady width)'),
        [1, 2, 3, 4, 5].map((n) => h('option', { value: n }, `${n} word${n > 1 ? 's' : ''}`)));
      sel.value = String(s.chunk);
      sel.addEventListener('change', () => saveSettings({ chunk: Number(sel.value) }));
      return h('label', { class: 'setting' }, h('span', {}, 'Words at a time (RSVP)'), sel);
    })(),
    num('Flash width for Auto (share of the screen)', 'autoWidth', 30, 100, 5, '%'),
    h('p', { class: 'muted small' }, 'Auto fills each flash with as many words as fit this width at your text size, so short words like "a" and "to" ride along instead of flashing alone. Names and numbers still stay whole.'),
    num('Words highlighted (Guide)', 'guideChunk', 1, 8, 1),
    num('Keyboard arrow keys jump by', 'skipWords', 5, 50, 5, ' words'),
    check('RSVP tap zones while playing: upper left goes back about 5 seconds, upper right ahead about 5 (quick taps add up: 3 taps ≈ 15 seconds), anywhere else pauses', 'tapZones'),
    (() => {
      const sel = h('select', { class: 'input' }, h('option', { value: 'length' }, 'By length'), h('option', { value: 'word' }, 'Per word'));
      sel.value = s.pacing || 'length';
      sel.addEventListener('change', () => saveSettings({ pacing: sel.value }));
      return h('label', { class: 'setting' }, h('span', {}, 'Flash timing'), sel);
    })(),
    h('p', { class: 'muted small' }, 'By length: each flash stays up in proportion to its letters, so "in the" is quick and "extraordinary circumstances" gets more time. Per word: every word gets the same time. Your average speed is the same either way.'),
    check('Smart pauses (longer on punctuation, long words, new paragraphs)', 'smartPauses'),
    check('Eye breaks: pause every so often to rest your eyes (the 20-20-20 rule)', 'eyeRest'),
    num('Eye break every', 'eyeRestMin', 10, 30, 5, ' min'),
    h('p', { class: 'muted small' }, 'Counts only time the reader is playing, across items. A pause of 3 minutes or more starts the count over. The break asks you to look about 20 feet away for 20 seconds, blink slowly and roll your eyes gently.'))));

  page.append(group('names', 'Names and numbers', card(
    check('Keep each full name together in one group ("Mr. Darcy", "Elizabeth Bennet")', 'nameGroups'),
    check('Linger on names the first time they appear (again after a day away from the book)', 'nameLinger'),
    num('How much longer a new name stays up', 'nameLingerPct', 25, 200, 25, '%'),
    check('Linger on numbers (longer for longer numbers) and keep each with its unit ("$4.5 billion", "March 12, 2026")', 'numberLinger'),
    num('How much longer a number stays up', 'numberLingerPct', 25, 200, 25, '%'),
    check('RSVP: shorten big round numbers (1,250,000 → 1.25M; 1,253,417 stays as written)', 'compactNumbers'))));

  page.append(group('rsvp', 'RSVP look', card(
    num('RSVP word size', 'fontSize', 24, 96, 2, ' px'),
    check('Red focus letter', 'rsvpRed'),
    check('Guide marks above and below the red letter', 'rsvpTicks'),
    check('With Auto or 2+ words: center each whole flash (stops the jumping; the red letter still marks the focus)', 'chunkCenter'),
    check('1 word (or the option above off): center the words (the red letter stays in one spot, placed so a typical flash for your words-at-a-time setting sits in the middle)', 'rsvpCenter'),
    check('When paused, show the whole page with your place highlighted (tap a word to move there; play returns to RSVP)', 'pausePage'),
    num('Paused page text size', 'pageFontSize', 12, 32, 1, ' px'))));

  page.append(group('guide', 'Guide look', card(
    num('Guide text size', 'guideFontSize', 14, 48, 1, ' px'),
    (() => {
      const sel = h('select', { class: 'input' }, h('option', { value: 'page' }, 'Page by page'), h('option', { value: 'center' }, 'Keep line centered'));
      sel.value = s.guideScroll || 'page';
      sel.addEventListener('change', () => saveSettings({ guideScroll: sel.value }));
      return h('label', { class: 'setting' }, h('span', {}, 'Text movement while reading'), sel);
    })(),
    num('Page turn at (page by page)', 'guidePageAt', 60, 95, 5, '%'),
    h('p', { class: 'muted small' }, 'Page by page: the text stays still and the highlight moves down; when it reaches the page-turn height (80% = four fifths of the way down) the page turns, keeping the last two lines for your place. Keep line centered: the text scrolls so the highlight stays a third of the way down.'),
    (() => {
      const sel = h('select', { class: 'input' }, h('option', { value: 'box' }, 'Box behind the words'), h('option', { value: 'bright' }, 'Bright words, dimmed page'));
      sel.value = s.guideHighlight || 'box';
      sel.addEventListener('change', () => saveSettings({ guideHighlight: sel.value }));
      return h('label', { class: 'setting' }, h('span', {}, 'Guide highlight'), sel);
    })(),
    num('Brightness of the rest of the page (bright highlight)', 'guideDim', 15, 80, 5, '%'))));

  page.append(group('look', 'Font and theme', card(
    (() => {
      const sel = h('select', { class: 'input' }, READ_FONTS.map(([k, label]) => h('option', { value: k }, label)));
      sel.value = s.readFont || 'georgia';
      sel.addEventListener('change', () => saveSettings({ readFont: sel.value }));
      return h('label', { class: 'setting' }, h('span', {}, 'Reading font'), sel);
    })(),
    check('Bold reading text (RSVP and Guide)', 'boldText'),
    h('label', { class: 'setting' }, h('span', {}, 'Theme'), theme),
    h('p', { class: 'muted small' }, 'You can also change text size while reading: tap Aa at the top of the reading screen.'))));

  page.append(group('pictures', 'Pictures in books', card(
    check('Keep the pictures when adding an EPUB book (illustrations, maps, plates; tiny ornaments are left out)', 'bookPictures'),
    check('RSVP: stop at each picture and show it full screen (tap to go on). Off: a short 🖼 marker and reading goes on', 'figurePause'),
    h('p', { class: 'muted small' }, 'Guide mode and the paused page show pictures in place. An illustrated book can take 5–50 MB instead of about 1 MB. Pictures aren\'t included in backups; open the EPUB again to get them back. Free books from the Books tab come with pictures once the inbox code is updated (Settings → Safari inbox → Update the inbox code).'))));

  // Backup
  const last = await db.getKV('lastBackupAt', 0);
  const fileIn = h('input', { type: 'file', accept: '.json,application/json', class: 'file-input' });
  fileIn.addEventListener('change', async () => {
    const f = fileIn.files[0];
    if (!f) return;
    try {
      const r = await importBackup(f);
      modal({ title: 'Backup restored', body: `Added ${r.added} item(s), updated ${r.updated}, kept ${r.kept} newer item(s) already here. Added ${r.sessions} reading session(s) and ${r.quizzes} check result(s). Nothing was deleted.` });
    } catch (e) {
      modal({ title: 'Could not restore', body: e.message });
    }
    fileIn.value = '';
  });
  page.append(group('backup', 'Backup', h('section', { class: 'card' },
    h('p', { class: 'small' }, 'iPhone can clear a web app\'s saved data if it is not used for a while. Save a backup to Files or iCloud Drive now and then. Backups hold the text, your places and stats, but not pictures from books.'),
    h('p', { class: 'muted small' }, last ? `Last backup: ${new Date(last).toLocaleString()}` : 'No backup yet.'),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', onclick: async () => {
        try {
          const r = await exportBackup();
          if (!r.cancelled) { toast(`Backup saved (${r.docs} items).`); route(); }
        } catch (e) { modal({ title: 'Backup failed', body: e.message }); }
      } }, 'Save backup…'),
      h('label', { class: 'btn' }, 'Restore from backup…', fileIn)),
    h('p', { class: 'muted small' }, 'Restoring adds what is missing and never deletes anything.'))));

  page.append(group('checks', 'Comprehension checks', card(
    check('Offer a comprehension check when I finish', 'quizAfterFinish'),
    check('In books, pause at the end of each chapter and offer a check', 'chapterCheck')),
    await aiCard()));
  page.append(group('inbox', 'Safari inbox', await inboxCard()));
  if (params.get('focus') === 'ai') {
    const g = page.querySelector('#g-checks'); if (g) g.open = true;
    requestAnimationFrame(() => document.getElementById('ai')?.scrollIntoView());
  }

  let persisted = false;
  try { persisted = navigator.storage && (await navigator.storage.persisted()); } catch (_) { /* ignore */ }
  page.append(h('p', { class: 'muted small center' },
    `Version ${APP_VERSION} · storage ${persisted ? 'protected' : 'not protected (keep backups)'} · `,
    h('a', { href: '#/help' }, 'Help')));
  const upd = h('button', { class: 'btn small' }, 'Check for updates');
  upd.addEventListener('click', async () => {
    upd.disabled = true; upd.textContent = 'Checking…';
    let r = 'offline';
    try { r = await checkForUpdate(); } catch (_) { /* shown as offline */ }
    upd.textContent = updateMessage(r);
    setTimeout(() => { upd.disabled = false; upd.textContent = 'Check for updates'; }, 3000);
  });
  page.append(h('p', { class: 'center' }, upd),
    h('p', { class: 'muted small center' }, 'After a change on GitHub, the new version takes about a minute to appear. You can also pull down on the Library to check.'));
  view.append(page);
}

// ---------- Help ----------
function renderHelp() {
  const page = h('div', { class: 'page help' }, h('h1', {}, 'Help'));
  page.append(h('section', { class: 'card' }, h('h2', {}, 'Put it on your home screen'),
    h('ol', {},
      h('li', {}, 'Open this page in Safari.'),
      h('li', {}, 'Tap the Share button (square with an arrow).'),
      h('li', {}, 'Scroll down and tap "Add to Home Screen", then "Add".'),
      h('li', {}, 'Open Speed Reader from the new icon. It now works offline, even in airplane mode.')),
    h('p', { class: 'muted small' }, 'Note: the home-screen app keeps its own library, separate from this app opened in Safari. Use the home-screen icon for reading.')));

  const appUrl = location.origin + location.pathname;
  const oneTap = oneTapScript(appUrl);
  const copyOneTap = h('button', { class: 'btn primary', onclick: async () => {
    try { await navigator.clipboard.writeText(oneTap); toast('One-tap script copied.'); }
    catch (_) { toast('Could not copy. Select the script text below and copy it.'); }
  } }, 'Copy the one-tap script');
  page.append(h('section', { class: 'card' }, h('h2', {}, 'Alternative: read shared articles in a Safari tab'),
    h('p', { class: 'small' }, h('strong', {}, 'Recommended instead: '), 'set up the Safari inbox in ', h('a', { href: '#/settings' }, 'Settings'), ' so shared articles open in this home-screen app with your settings. Use the steps below only if you prefer reading in Safari.'),
    h('p', { class: 'small' }, 'Share an article from Safari and Speed Reader opens in a Safari tab with the article loaded and ready to read. Works for sites you are logged in to, like the NYT.'),
    h('p', { class: 'small' }, h('strong', {}, 'If you already made the "Send to Speed Reader" shortcut, change it like this:')),
    h('ol', {},
      h('li', {}, 'Tap "Copy the one-tap script" below, then open the Shortcuts app.'),
      h('li', {}, 'Touch and hold "Send to Speed Reader" and tap Edit.'),
      h('li', {}, 'Tap inside the JavaScript box, select all the old script, and paste.'),
      h('li', {}, 'Remove every action below the JavaScript box ("Open", "Copy to Clipboard", "Show Notification"): tap the ⓧ on each one.'),
      h('li', {}, 'Tap Done. The shortcut is now just one action: "Run JavaScript on Shortcut Input".')),
    h('p', { class: 'small' }, h('strong', {}, 'Making it from scratch? '), 'Follow the steps in the next box, but paste the one-tap script and skip "Copy to Clipboard". The JavaScript action is the only action.'),
    h('p', { class: 'small' }, h('strong', {}, 'Good to know: '), 'Safari keeps its own Speed Reader library, separate from the home-screen icon. Read your shared articles in Safari. Safari can clear a website\'s saved data if you don\'t open it for about a week, so use Settings → Save backup now and then.'),
    copyOneTap,
    h('pre', { class: 'script' }, oneTap)));

  const copyBtn = h('button', { class: 'btn primary', onclick: async () => {
    try { await navigator.clipboard.writeText(SHORTCUT_SCRIPT); toast('Script copied.'); }
    catch (_) { toast('Could not copy. Select the script text below and copy it.'); }
  } }, 'Copy the script');
  page.append(h('section', { class: 'card' }, h('h2', {}, 'Copy-and-paste version (for the home-screen app)'),
    h('p', { class: 'small' }, 'This works for sites you are logged in to, like the New York Times, because it reads the page you already have open.'),
    h('p', { class: 'small' }, h('strong', {}, 'A. Allow scripts (once)')),
    h('ol', {},
      h('li', {}, 'Open the Settings app. Pull down on the main screen to show the search box.'),
      h('li', {}, 'Search for "Allow Running Scripts", tap it, and turn it on (it is under Shortcuts → Advanced).')),
    h('p', { class: 'small' }, h('strong', {}, 'B. Build the shortcut')),
    h('ol', {},
      h('li', {}, 'Tap "Copy the script" below, then open the Shortcuts app.'),
      h('li', {}, 'Tap + (top right) to start a new shortcut.'),
      h('li', {}, 'Tap the search box at the bottom (Search Actions), type "javascript", and tap "Run JavaScript on Webpage".'),
      h('li', {}, 'Tap inside the gray code box, select all the sample code, delete it, and paste.'),
      h('li', {}, 'Search again for "Copy to Clipboard" and tap it so it goes below the JavaScript action.'),
      h('li', {}, 'Tap the ⓘ / Details button (at the bottom, or in the menu under the shortcut name at the top). Turn on "Show in Share Sheet" and tap Done.'),
      h('li', {}, 'A new box appears at the top: "Receive … input from Share Sheet". Tap the blue words after "Receive", untick everything except "Safari web pages", and tap Done.'),
      h('li', {}, 'Check that the JavaScript action says "Run JavaScript on Shortcut Input". If not, tap that word and choose "Shortcut Input".'),
      h('li', {}, 'Tap the name at the top, rename it "Send to Speed Reader", and tap Done.')),
    h('p', { class: 'muted small' }, 'Apple sometimes moves these buttons between iOS versions. These steps were checked against Apple\'s iOS 26 guide.'),
    h('p', { class: 'small' }, h('strong', {}, 'To use it: '), 'on an article in Safari, tap Share → Send to Speed Reader (allow it the first time). Then open Speed Reader and tap "Paste from clipboard", then tap Paste.'),
    copyBtn,
    h('pre', { class: 'script' }, SHORTCUT_SCRIPT),
    h('p', { class: 'muted small' }, 'Apple News: open the story, tap Share → Copy (or select the text and copy), then Paste in Speed Reader. Some Apple News stories only open in the News app and cannot be copied.')));

  page.append(h('section', { class: 'card' }, h('h2', {}, 'Reading tips'),
    h('ul', {},
      h('li', {}, 'Tap the word to pause. While paused you see the whole sentence; tap any word in it to jump there.'),
      h('li', {}, '« and » turn back or ahead one page. In a book, ⏮ goes to the start of the chapter (tap again for the one before) and ⏭ goes to the next chapter.'),
      h('li', {}, 'Guide mode shows the full text with a moving highlight. It is easier for dense material.'),
      h('li', {}, 'A plan (my suggestion, not research-based): start where reading feels easy, then raise the speed by 25 wpm when your check scores stay at 3 out of 4 or better.'))));
  view.append(page);
}

// ---------- One-tap Shortcut entry: #import=<title \n url \n\n text> ----------
// The article travels after the # so it never leaves the phone (browsers don't send
// that part of a web address to the server).
async function importFromHash() {
  let raw = '';
  try { raw = decodeURIComponent(location.hash.slice('#import='.length)); } catch (_) { raw = ''; }
  history.replaceState(null, '', location.pathname + '#/');
  if (!raw.trim()) { toast('Nothing came through from Safari. Try sharing again.'); route(); return; }
  try {
    const parsed = parsePasted(raw);
    if (onlyLink(parsed)) throw new Error(ONLY_LINK_MSG);
    const id = await saveDoc(parsed, { reuseExisting: true });
    if (id) history.replaceState(null, '', `${location.pathname}#/read/${id}`);
  } catch (e) {
    toast('Could not open that article: ' + e.message, { ms: 6000 });
  }
  route();
}

// ---------- Link entry: ?text=...&title=...&url=... ----------
async function handleIncoming() {
  const q = new URLSearchParams(location.search);
  if (!q.has('text') && !q.has('paste')) return false;
  const text = q.get('text');
  history.replaceState(null, '', location.pathname + '#/');
  if (text) {
    const id = await saveDoc({ title: q.get('title') || splitTitle(text).title, text, source: q.get('url') || '' });
    if (id) history.replaceState(null, '', `${location.pathname}#/read/${id}`);
  } else {
    history.replaceState(null, '', `${location.pathname}#/add?focus=paste`);
  }
  return true;
}

// ---------- Safari inbox ----------
async function checkInbox() {
  const ids = await collectInbox(async (text) => {
    const parsed = parsePasted(text);
    if (onlyLink(parsed)) { toast(ONLY_LINK_MSG, { ms: 8000 }); return null; }
    try { return await saveDoc(parsed, { reuseExisting: true }); }
    catch (e) { console.warn('Skipped an empty article', e); return null; }
  });
  if (!ids.length) return 0;
  toast(ids.length === 1 ? 'Article from Safari is ready.' : `${ids.length} articles from Safari are ready.`);
  navigate(`#/read/${ids[ids.length - 1]}`);
  return ids.length;
}

async function copyText(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg); return true; }
  catch (_) { toast('Could not copy automatically. Select the text and copy it.'); return false; }
}

async function inboxCard() {
  const cfg = await inboxConfig();
  const card = h('section', { class: 'card', id: 'inbox' }, h('h2', {}, 'Safari inbox'));
  const status = h('p', { class: 'small' });
  const setStatus = (ok, text) => { status.replaceChildren(h('strong', {}, ok ? '✓ ' : ''), text); };
  if (cfg.connected) setStatus(true, `Connected to ${cfg.url.replace(/^https:\/\//, '')}`);
  else setStatus(false, 'Not set up yet. Sharing from Safari then lands right here in the home-screen app, using your settings.');
  card.append(status);

  const urlIn = h('input', { type: 'url', class: 'input', placeholder: 'https://speed-reader-inbox.yourname.workers.dev', autocapitalize: 'off', value: cfg.url });
  const connectBtn = h('button', { class: 'btn primary' }, cfg.connected ? 'Reconnect' : 'Connect');
  connectBtn.addEventListener('click', async () => {
    connectBtn.disabled = true; connectBtn.textContent = 'Connecting…';
    try {
      const url = await connectInbox(urlIn.value);
      toast('Inbox connected.');
      route();
      return url;
    } catch (e) {
      modal({ title: 'Could not connect', body: e.message });
    } finally { connectBtn.disabled = false; connectBtn.textContent = 'Connect'; }
  });

  const copyCode = h('button', { class: 'btn', onclick: async () => {
    try {
      const code = await (await fetch('./worker/inbox-worker.js', { cache: 'no-store' })).text();
      copyText(code, 'Inbox code copied. Paste it in Cloudflare.');
    } catch (_) { toast('Could not load the code. Are you online?'); }
  } }, 'Copy inbox code');

  if (!cfg.connected) {
    card.append(
      h('p', { class: 'small' }, h('strong', {}, 'One-time setup, about 15 minutes. '), 'You can do it all on this iPhone in Safari. A computer is easier for step 5.'),
      h('ol', { class: 'small steps' },
        h('li', {}, 'In Safari, go to dash.cloudflare.com and sign up (free, email and password). Confirm the email they send you.'),
        h('li', {}, 'In the ☰ menu open Build → Compute → Workers (older screens call it Workers & Pages) → Create → Start with Hello World → Get started. Name it speed-reader-inbox and tap Deploy. If it asks you to pick a workers.dev subdomain first, any name is fine.'),
        h('li', {}, 'In the ☰ menu, open Storage & Databases → Workers KV → Create. Name it speed-reader-inbox and tap Create.'),
        h('li', {}, 'Go back to Compute → Workers → speed-reader-inbox → Bindings → Add binding → KV namespace. Type INBOX as the Variable name, choose speed-reader-inbox, and tap Add binding. If the namespace list is empty, refresh the page and try again.'),
        h('li', {}, 'Come back to this screen and tap "Copy inbox code" below. In Cloudflare, open speed-reader-inbox → Edit code (the </> icon, top right; try Safari\'s aA → Request Desktop Website if hidden). Tap at the end of the code and hold ⌫ until it is empty. Paste with a three-finger pinch-out or the keyboard\'s clipboard button (Cloudflare\'s own Paste menu doesn\'t work in Safari), then tap Deploy.'),
        h('li', {}, 'Copy the worker\'s short address, https://speed-reader-inbox.<your-name>.workers.dev (not the longer preview links), paste it in the box below, and tap Connect.')),
      copyCode, urlIn, connectBtn);
  } else {
    // The script is prepared ahead of time, so the Copy tap copies right away (iOS only
    // allows copying during the tap itself).
    let script = null, info = null;
    const keyNote = h('p', { class: 'muted small' }, 'Checking the inbox…');
    const copyBtn = h('button', { class: 'btn primary', disabled: true }, 'Copy Shortcut script');
    shortcutKeyInfo().then((i) => {
      info = i;
      script = inboxScript(cfg.url, i.key);
      copyBtn.disabled = false;
      keyNote.textContent = i.sendOnly
        ? 'The Shortcut carries a send-only key: it can drop articles into your inbox and nothing else, so a web page you share can\'t use it to read your inbox or spend Claude credit.'
        : (i.offline
          ? 'Offline: the script below uses the older all-purpose key. Copy it again when you are online to get the safer send-only key.'
          : 'Your inbox is running older code, so the Shortcut still carries the all-purpose key. Update the inbox code (below), then copy the Shortcut script again to switch it to a safer send-only key.');
    });
    copyBtn.addEventListener('click', async () => {
      if (!script) return;
      if (!(await copyText(script, 'Shortcut script copied.'))) return;
      if (!info.sendOnly) return;
      try {
        await registerSendKey();
        toast('Shortcut script copied. Paste it into the Shortcut now: the old one stops working.', { ms: 6000 });
      } catch (e) {
        modal({ title: 'Not finished', body: 'The script was copied, but the inbox could not be told about its new key (' + e.message + '). Check your connection and tap Copy Shortcut script again before you use the Shortcut.' });
      }
    });
    card.append(keyNote);
    card.append(
      h('p', { class: 'small' }, h('strong', {}, 'Last step: update the Shortcut.')),
      h('ol', { class: 'small steps' },
        h('li', {}, 'Tap "Copy Shortcut script" below.'),
        h('li', {}, 'In Shortcuts, touch and hold "Send to Speed Reader" → Edit. Tap in the JavaScript box, select all, and paste. Remove any other actions below it.'),
        h('li', {}, 'To use it: in Safari, Share → Send to Speed Reader. A ✓ page appears for a moment. Then open Speed Reader from the home screen and the article opens by itself.')),
      h('div', { class: 'row wrap' },
        copyBtn,
        h('button', { class: 'btn', onclick: async () => { toast('Checking…'); if (!(await checkInbox())) toast('The inbox is empty.'); } }, 'Check inbox now')),
      h('details', { class: 'small' }, h('summary', {}, 'Update the inbox code'), updateInboxSteps()),
      h('details', { class: 'small' }, h('summary', {}, 'Change or disconnect'),
        h('p', { class: 'muted' }, 'The script contains a key to your inbox, so don\'t share it. Articles wait in the inbox for up to a week, and the app deletes each one from the inbox as soon as it saves it.'),
        urlIn, connectBtn, copyCode,
        h('button', { class: 'btn danger', onclick: async () => { await disconnectInbox(); toast('Inbox disconnected.'); route(); } }, 'Disconnect')));
  }
  return card;
}

// ---------- Smart questions (Claude) ----------
async function aiCard() {
  const s = await getSettings();
  const card = h('section', { class: 'card', id: 'ai' }, h('h2', {}, 'Smart questions (Claude)'),
    h('p', { class: 'small' }, 'Claude writes 3 to 5 questions about the ideas in what you just read, plus a short summary. Choose multiple choice, fill in the blank, both, or written answers that Claude grades and comments on. Needs the internet and the Safari inbox. When you are offline, the quick check is used.'));

  const check = h('input', { type: 'checkbox' });
  check.checked = !!s.aiQuiz;
  check.addEventListener('change', () => saveSettings({ aiQuiz: check.checked }));

  const sel = h('select', { class: 'input' },
    MODELS.map((m) => h('option', { value: m.id }, `${m.name} (${m.note})`)),
    h('option', { value: 'custom' }, 'Other model (type its ID)'));
  sel.value = s.aiModel || DEFAULT_MODEL;
  const fmt = h('select', { class: 'input' }, FORMATS.map((f) => h('option', { value: f.id }, f.name)));
  fmt.value = formatOf(s);
  const lvl = h('select', { class: 'input' }, LEVELS.map((l) => h('option', { value: l.id }, l.name)));
  lvl.value = levelOf(s);
  const sumFirst = h('input', { type: 'checkbox' });
  sumFirst.checked = s.aiSummaryFirst !== false;
  lvl.addEventListener('change', () => saveSettings({ aiLevel: lvl.value }));
  sumFirst.addEventListener('change', () => saveSettings({ aiSummaryFirst: sumFirst.checked }));
  const custom = h('input', { class: 'input', placeholder: 'Model ID, e.g. claude-haiku-5-5', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', value: s.aiModelCustom || '' });
  const customRow = h('div', { class: 'small' }, custom,
    h('p', { class: 'muted' }, 'For a newer model, copy its exact ID from Anthropic\'s models page (platform.claude.com/docs → Models overview). The cost estimate only knows the two models above. Your inbox also has to allow it: in Cloudflare, add a plain variable AI_MODELS on the worker with the model ID.'));
  const costNote = h('p', { class: 'muted small' });
  const refresh = () => {
    customRow.hidden = sel.value !== 'custom';
    const m = sel.value === 'custom' ? (custom.value.trim() || '') : sel.value;
    const parts = [1500, 5000, 40000].map((w) => `${w.toLocaleString()} words ≈ ${money(estimateCost(w, m, fmt.value))}`);
    costNote.textContent = m && modelInfo(m).inPrice != null
      ? `Approximate cost per check: ${parts.join(' · ')}.`
      : 'Cost per check: unknown for this model. Your Claude Console shows actual usage.';
  };
  sel.addEventListener('change', () => { saveSettings({ aiModel: sel.value }); refresh(); });
  fmt.addEventListener('change', () => { saveSettings({ aiFormat: fmt.value }); refresh(); });
  custom.addEventListener('change', () => { saveSettings({ aiModelCustom: custom.value.trim() }); refresh(); });
  refresh();

  const spent = h('p', { class: 'muted small' }, `Spent on this phone so far: about ${money(s.aiSpent || 0)}. `,
    h('a', { href: '#/settings?focus=ai', onclick: async (e) => { e.preventDefault(); await saveSettings({ aiSpent: 0 }); spent.textContent = 'Spent on this phone so far: about 0¢.'; } }, 'Reset'));

  const testBtn = h('button', { class: 'btn' }, 'Test the setup');
  const testOut = h('p', { class: 'small' });
  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true; testOut.textContent = 'Asking Claude…';
    try {
      const fresh = await getSettings();
      await testSetup(chosenModel(fresh));
      testOut.replaceChildren(h('strong', {}, '✓ Working. '), `${modelInfo(chosenModel(fresh)).name} answered.`);
    } catch (e) {
      testOut.replaceChildren(e.message, e.code === 'OLD_WORKER' ? updateInboxSteps() : '');
    } finally { testBtn.disabled = false; }
  });

  card.append(
    h('label', { class: 'setting check' }, check, h('span', {}, 'Use Smart questions by default (you can switch on the check screen)')),
    h('label', { class: 'setting stack' }, h('span', {}, 'Question format'), fmt),
    h('label', { class: 'setting stack' }, h('span', {}, 'Level'), lvl),
    h('label', { class: 'setting check' }, sumFirst, h('span', {}, 'Show a summary of the passage before the questions')),
    h('p', { class: 'muted small' }, 'You can also change these on the check screen, under Question options. Multiple choice and fill in the blank are scored on the phone, so a check is one request to Claude; written answers take two.'),
    h('label', { class: 'setting stack' }, h('span', {}, 'Model'), sel), customRow, costNote,
    h('p', { class: 'muted small' }, 'Prices (Anthropic, December 2026), per million tokens in / out: Haiku 5.5 $0.10 / $0.50 · Sonnet 5.5 $2 / $10. A million tokens is roughly 600,000 words.'),
    spent, testBtn, testOut,
    h('details', { class: 'small' }, h('summary', {}, 'Set up (once, on a computer, about 10 minutes)'),
      h('ol', { class: 'small steps' },
        h('li', {}, 'Go to platform.claude.com (the Claude Console) and sign in or sign up. API use is billed separately from a Claude chat subscription.'),
        h('li', {}, 'Open Billing and buy $5 of credit, the minimum. Leave auto-reload off. Then $5 is the most you can ever be charged, and with Haiku that is over a thousand checks.'),
        h('li', {}, 'Optional: if the Console offers a monthly spend limit (Settings → Limits), set one too.'),
        h('li', {}, 'Open API keys → Create key. Name it speed-reader and copy the key. It is shown only once. Don\'t paste it anywhere except the next step.'),
        h('li', {}, 'At dash.cloudflare.com open Workers → speed-reader-inbox → Settings → Variables and Secrets → Add. Choose Type: Secret, Variable name ANTHROPIC_API_KEY, paste the key as the Value, and tap Deploy.'),
        h('li', {}, 'Update the inbox code (below) so it has the Smart questions route.'),
        h('li', {}, 'Come back here and tap "Test the setup".')),
      updateInboxSteps(),
      h('p', { class: 'muted' }, 'The key lives only in Cloudflare as a hidden secret: not in this app, not on GitHub, and not in the Shortcut. Only requests carrying this phone\'s private inbox token can use it, at most 60 a day (a check is 1, or 2 with written answers), with only the models above. If you ever worry about it, delete the key in the Claude Console; nothing else is affected.')));
  return card;
}

function updateInboxSteps() {
  return h('div', { class: 'small' },
    h('p', {}, 'The inbox now updates itself: a minute or two after a new version is merged on GitHub, GitHub sends the new inbox code to Cloudflare. Use these steps only if the app still says your inbox is running older code after that.'),
    h('ol', { class: 'small steps' },
      h('li', {}, 'Tap "Copy inbox code" below. A computer is easiest: open this app\'s address there, go to Settings, and copy from there.'),
      h('li', {}, 'At dash.cloudflare.com open Build → Compute → Workers → speed-reader-inbox → Edit code (the </> icon).'),
      h('li', {}, 'Select all of the old code, delete it, paste the new code, and tap Deploy. Your phone stays connected.'),
      h('li', {}, 'If Settings → Safari inbox then says the Shortcut still carries the all-purpose key, tap Copy Shortcut script there and paste it into the Shortcut once more.')),
    h('button', { class: 'btn', onclick: async () => {
      try { copyText(await (await fetch('./worker/inbox-worker.js', { cache: 'no-store' })).text(), 'Inbox code copied. Paste it in Cloudflare.'); }
      catch (_) { toast('Could not load the code. Are you online?'); }
    } }, 'Copy inbox code'));
}

// ---------- Offline support and updates ----------
let swReg = null;
function offerUpdate(sw) {
  toast('A new version is ready.', { action: 'Update', onAction: () => sw.postMessage('skipWaiting'), ms: 0 });
}
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    swReg = reg;
    if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const sw = reg.installing;
      sw?.addEventListener('statechange', () => {
        if (sw.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(sw);
      });
    });
  }).catch((e) => console.warn('Service worker failed', e));
  let reloaded = false;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded || !hadController) return; // first install: nothing to reload
    reloaded = true;
    location.reload();
  });
}

// Ask GitHub Pages whether a new version exists. Returns 'ready', 'current' or 'offline'.
let lastCheck = 0;
async function checkForUpdate() {
  lastCheck = Date.now();
  if (!swReg) return 'current';
  if (swReg.waiting) { offerUpdate(swReg.waiting); return 'ready'; }
  // Never wait more than 20 seconds: on a slow connection the download keeps going in the
  // background, and the Update button appears by itself when it's done.
  const timeout = (ms) => new Promise((res) => setTimeout(() => res('timeout'), ms));
  let r;
  try { r = await Promise.race([swReg.update().then(() => 'done'), timeout(20000)]); } catch (_) { return 'offline'; }
  if (r === 'timeout') return swReg.waiting ? 'ready' : 'downloading';
  const sw = swReg.installing || swReg.waiting;
  if (!sw) return 'current';
  if (sw.state !== 'installed') {
    await Promise.race([new Promise((res) => {
      sw.addEventListener('statechange', () => { if (['installed', 'redundant', 'activated'].includes(sw.state)) res(); });
    }), timeout(15000)]);
  }
  if (sw.state === 'redundant' && !swReg.waiting) return 'failed';
  return swReg.waiting ? 'ready' : swReg.installing ? 'downloading' : 'current';
}
function updateMessage(r) {
  if (r === 'failed') return 'The update did not download. Pull again to retry';
  return r === 'ready' ? 'Update ready: tap Update below'
    : r === 'downloading' ? 'Downloading the update… Update will appear when it is done'
      : r === 'offline' ? 'Offline: could not check'
        : `Up to date (version ${APP_VERSION})`;
}

// Pull down at the top of the library or Books to check for a new version.
function addPullToCheck(page) {
  const bar = h('div', { class: 'pull-bar' });
  page.prepend(bar);
  let startY = null, pulled = 0, busy = false;
  const set = (txt, px) => { bar.textContent = txt; bar.style.height = `${px}px`; };
  page.addEventListener('touchstart', (e) => {
    if (busy || window.scrollY > 0 || e.touches.length !== 1) { startY = null; return; }
    startY = e.touches[0].clientY; pulled = 0;
  }, { passive: true });
  page.addEventListener('touchmove', (e) => {
    if (startY == null) return;
    pulled = Math.max(0, e.touches[0].clientY - startY);
    if (pulled < 10) return;
    set(pulled > 70 ? 'Release to check for updates' : 'Pull to check for updates', Math.min(48, pulled / 2));
  }, { passive: true });
  page.addEventListener('touchend', async () => {
    if (startY == null) return;
    startY = null;
    if (pulled <= 70) { set('', 0); return; }
    busy = true;
    set('Checking for updates…', 36);
    let r = 'offline';
    try { r = await checkForUpdate(); } catch (_) { /* shown as offline */ }
    set(updateMessage(r), 36);
    setTimeout(() => { set('', 0); busy = false; }, 3000);
  });
}

(async function start() {
  applyTheme(await getSettings());
  window.addEventListener('hashchange', route);
  registerServiceWorker();
  await handleIncoming();
  route();
  // Clear pictures left from books deleted while the app was closing.
  setTimeout(sweepImages, 15000);
  // Pick up articles shared from Safari, now and whenever the app comes back to the front.
  checkInbox();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    checkInbox();
    // Coming back to the app: look for a new version, at most every 10 minutes.
    if (Date.now() - lastCheck > 10 * 60 * 1000) checkForUpdate();
  });
  window.addEventListener('online', checkInbox);
})();
