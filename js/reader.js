// Reading screen: RSVP mode and Guide mode share one engine (Pacer).
import { db, uid } from './db.js';
import { tokenize, sentenceStart, formatDuration, docKind, findNames, capKey, nameRunLength, leadingTitles, isNameJoiner, numberRunLength, digitCount, compactNumber, figIndex, withoutFigures, FIG_LABEL } from './text.js';
import { chosenModel, modelInfo, estimateSummaryCost, summarize, money } from './ai.js';
import { Pacer, splitForDisplay } from './rsvp.js';
import { drawScans } from './scans.js';
import { h, modal, toast, deleteDocWithUndo, applyTheme, getSettings, saveSettings, getPaces, READ_FONTS, readFontStack } from './ui.js';

export async function renderReader(root, docId, mode, navigate) {
  const doc = await db.get('docs', docId);
  if (!doc) {
    root.append(h('div', { class: 'page' }, h('p', {}, 'That item is no longer in your library.'),
      h('a', { href: '#/', class: 'btn' }, 'Back to library')));
    return () => {};
  }
  const settings = await getSettings();
  const { words, paraEnd, paraStart } = tokenize(doc.text);
  if (!words.length) {
    root.append(h('div', { class: 'page' }, h('p', {}, 'This item has no text.')));
    return () => {};
  }

  // ----- pictures (EPUB books): ⟦fig:N⟧ in the text, image bytes in the 'images' store -----
  const figs = doc.figures || [];
  const figUrls = new Map(); // stored image number → object URL (null: not on this phone)
  async function figureUrl(n) {
    const f = figs[n];
    if (!f) return null;
    if (figUrls.has(f.img)) return figUrls.get(f.img);
    let url = null;
    try {
      const row = await db.get('images', `${docId}/${f.img}`);
      if (row && row.data) url = URL.createObjectURL(new Blob([row.data], { type: row.type || 'image/jpeg' }));
    } catch (e) { console.warn('Picture not loaded', e); }
    figUrls.set(f.img, url);
    return url;
  }
  const MISSING_PICTURE = 'This picture isn\'t on this phone (backups leave pictures out). Open the EPUB again to get the pictures.';
  // A picture with its caption, for the Guide page, the paused page and the full-screen view.
  function figureEl(n, cls = 'fig') {
    const f = figs[n] || {};
    // The size is known before the picture loads, so pages are laid out right the first time.
    const img = h('img', { alt: '', width: f.w || null, height: f.h || null, draggable: 'false',
      style: f.w && f.h ? { aspectRatio: `${f.w} / ${f.h}`, width: `min(100%, ${f.w}px)` } : null });
    if (f.alt || f.caption) img.setAttribute('aria-label', f.alt || f.caption);
    const el = h('span', { class: cls, 'data-fig': n }, img,
      f.caption ? h('span', { class: 'fig-cap' }, f.caption) : (f.alt ? h('span', { class: 'fig-cap alt' }, f.alt) : ''));
    figureUrl(n).then((url) => {
      if (url) img.src = url;
      else img.replaceWith(h('span', { class: 'fig-missing' }, `🖼 ${MISSING_PICTURE}`));
    });
    return el;
  }
  const shownWord = (w) => (figIndex(w) >= 0 ? FIG_LABEL : w);
  // Where each picture sits: [word index, figure number].
  const figPlaces = [];
  if (figs.length) for (let k = 0; k < words.length; k++) { const n = figIndex(words[k]); if (n >= 0 && figs[n]) figPlaces.push([k, n]); }
  // Full screen: the picture and its caption. Tap to close (with Zoom on, use Continue).
  let viewerOpen = false;
  // onGo: from the Pictures list, a "Go to this spot" button that moves your place there.
  function openFigure(n, { onGo } = {}) {
    if (viewerOpen) return Promise.resolve();
    viewerOpen = true;
    return new Promise((resolve) => {
      const fig = figureEl(n, 'fig-full');
      const zoomBtn = h('button', { class: 'chip' }, 'Zoom');
      const goBtn = h('button', { class: onGo ? 'btn' : 'btn primary' }, onGo ? 'Close' : 'Continue');
      const spotBtn = onGo ? h('button', { class: 'btn primary' }, 'Go to this spot') : null;
      const box = h('div', { class: 'fig-viewer', role: 'dialog', 'aria-label': 'Picture' },
        h('div', { class: 'fig-scroll' }, fig),
        h('div', { class: 'fig-bar' }, zoomBtn, onGo ? '' : h('span', { class: 'muted small' }, 'Tap to continue'), h('span', { class: 'fig-bar-end' }, goBtn, spotBtn)));
      if (spotBtn) spotBtn.addEventListener('click', (e) => { e.stopPropagation(); close(); onGo(); });
      const close = () => { box.remove(); document.removeEventListener('keydown', key, true); viewerOpen = false; resolve(); };
      const key = (e) => { if ([' ', 'Enter', 'Escape'].includes(e.key)) { e.preventDefault(); e.stopPropagation(); close(); } };
      zoomBtn.addEventListener('click', (e) => { e.stopPropagation(); box.classList.toggle('zoomed'); zoomBtn.textContent = box.classList.contains('zoomed') ? 'Fit' : 'Zoom'; });
      goBtn.addEventListener('click', (e) => { e.stopPropagation(); close(); });
      box.addEventListener('click', () => { if (!box.classList.contains('zoomed')) close(); });
      document.addEventListener('keydown', key, true);
      document.body.append(box);
    });
  }
  // How long a picture stays up when reading doesn't stop for it: about 1.5 seconds.
  function figureHold() {
    const base = 60000 / Math.max(50, settings.wpm);
    return Math.max(1, 1500 / (base * (settings.smartPauses ? 2.2 : 1)));
  }

  // ----- names: linger a little the first time a name appears in this book -----
  // doc.namesSeen lists names already shown. After more than a day away from the book,
  // the list starts over so names get the pause again.
  const DAY = 24 * 60 * 60 * 1000;
  if (!doc.namesSeen || !doc.lastReadAt || Date.now() - doc.lastReadAt > DAY) doc.namesSeen = [];
  const namesSeen = new Set(doc.namesSeen);
  let names = null; // found on first use (or shortly after opening)
  setTimeout(() => { if (!names && (settings.nameLinger !== false || settings.nameGroups !== false)) names = findNames(words, paraEnd); }, 800);
  // RSVP and Guide: a person's full name ("Mr. Darcy") is shown as its own group.
  const runCache = new Map();
  // Pieces of a long name split to fit the flash (start → { len, end }), for this text size and width.
  const pieces = new Map();
  const pieceKey = () => `${rsvpSize}|${settings.chunk}|${settings.autoWidth}|${wordBox.clientWidth}`;
  const freshRunEnds = new Set();
  function nameRun(i) {
    if (settings.nameGroups === false) return 0;
    if (mode === 'rsvp') { const pc = pieces.get(i); if (pc && pc.key === pieceKey()) return pc.len; }
    if (!names) names = findNames(words, paraEnd);
    let r = runCache.get(i);
    if (r === undefined) { r = nameRunLength(words, paraEnd, names, i); runCache.set(i, r); }
    // RSVP: a name wider than the flash is split into pieces that fit, at natural breaks:
    // the title first ("Prime Minister | Lawrence Wong"), and never ending a piece on
    // "of", "von", "de"… ("California Public | Employees’ Retirement System").
    if (r > 1 && mode === 'rsvp' && wordBox.clientWidth > 0) {
      const avail = wordBox.clientWidth - 8;
      const limit = avail; // a name may use the whole line, even with a narrower Auto width
      measureCtx.font = fontAt(rsvpSize);
      const wd = (a, b) => measureCtx.measureText(words.slice(a, b).join(' ')).width;
      if (wd(i, i + r) > limit) {
        const end = i + r;
        const t = leadingTitles(words, i, r);
        let a = i;
        while (a < end) {
          let k = 1;
          if (a === i && t && wd(i, i + t) <= limit) k = t;
          else for (let m = 1; a + m <= end; m++) {
            if (m > 1 && wd(a, a + m) > limit) break;
            if (a + m === end || !isNameJoiner(words[a + m - 1])) k = m;
          }
          pieces.set(a, { len: k, end, key: pieceKey() });
          a += k;
        }
        return pieces.get(i).len;
      }
    }
    return r;
  }
  // Numbers: a number stays with its unit or date ("$4.5 billion", "March 12, 2026"), and every
  // number gets a pause that grows with its length.
  function numberRun(i) {
    if (settings.numberLinger === false) return 0;
    return numberRunLength(words, paraEnd, i);
  }
  const groupRun = (i) => nameRun(i) || numberRun(i);
  function numberLinger(g) {
    if (settings.numberLinger === false) return 1;
    const d = digitCount(words.slice(g.start, g.next));
    if (!d) return 1;
    // 1–2 digits get about half the extra time; 8 or more digits get twice the extra time.
    return 1 + ((settings.numberLingerPct ?? 50) / 100) * Math.min(2, 0.4 + d / 5);
  }
  // RSVP: a word joined by hyphens or dashes that is wider than the line ("well-to-do-looking",
  // "said—and then") is shown in pieces split after a dash, like a long name, instead of
  // shrinking. It gets the same extra time as a new name (Dan's idea).
  const dashCache = new Map();
  function dashPieces(i) {
    if (mode !== 'rsvp' || wordBox.clientWidth <= 0) return null;
    const w = words[i];
    if (!/[^-–—\/][-–—\/]+[^-–—\/]/.test(w)) return null;
    const key = `${i}|${pieceKey()}`;
    if (dashCache.has(key)) return dashCache.get(key);
    const limit = wordBox.clientWidth - 8;
    measureCtx.font = fontAt(rsvpSize);
    const wd = (t) => measureCtx.measureText(t).width;
    let out = null;
    if (wd(w) > limit) {
      const parts = w.match(/[^-–—\/]+[-–—\/]*|[-–—\/]+/g) || [w];
      const ps = [];
      for (const p of parts) {
        if (ps.length && wd(ps[ps.length - 1] + p) <= limit) ps[ps.length - 1] += p;
        else ps.push(p);
      }
      if (ps.length > 1) out = ps;
    }
    dashCache.set(key, out);
    return out;
  }
  const dashLinger = (g) => (g.next - g.start === 1 && dashPieces(g.start) ? 1 + (settings.nameLingerPct ?? 75) / 100 : 1);
  const lingerFor = (g) => (figIndex(words[g.start]) >= 0 ? figureHold() : Math.max(nameLinger(g), numberLinger(g), dashLinger(g)));
  function nameLinger(g) {
    if (settings.nameLinger === false) return 1;
    if (!names) names = findNames(words, paraEnd);
    let fresh = false;
    for (let k = g.start; k < g.next; k++) {
      const key = capKey(words[k]);
      if (key && names.has(key) && !namesSeen.has(key)) { namesSeen.add(key); fresh = true; }
    }
    // Every piece of a split name gets the pause when the name is new.
    const pc = pieces.get(g.start);
    if (fresh && pc) freshRunEnds.add(pc.end);
    if (!fresh && !(pc && freshRunEnds.has(pc.end))) return 1;
    doc.namesSeen = [...namesSeen];
    return 1 + (settings.nameLingerPct ?? 75) / 100;
  }

  // ----- session tracking -----
  const session = {
    id: uid(), docId, start: Date.now(), end: Date.now(), words: 0, activeMs: 0,
    wpmSetting: settings.wpm, mode, startIndex: doc.position || 0,
  };
  let carriedWords = 0;
  let carriedMs = 0;
  let pacer = null;

  let deleted = false;
  async function persist() {
    if (!pacer || deleted) return;
    doc.position = pacer.index;
    doc.lastReadAt = Date.now();
    await db.put('docs', doc);
    session.words = carriedWords + pacer.wordsAdvanced;
    session.activeMs = carriedMs + pacer.totalActiveMs();
    session.end = Date.now();
    session.wpmSetting = settings.wpm;
    session.mode = mode;
    session.endIndex = pacer.index;
    if (session.words > 0 && session.activeMs > 1500) await db.put('sessions', session);
  }

  // ----- layout -----
  // Control icons drawn in the app (not emoji), so every button has the same look on iPhone.
  const ICONS = {
    chapBack: '<path d="M5 5v14" stroke-width="2.6" stroke-linecap="round"/><path d="M20 6.5v11l-6.5-5.5zM13 6.5v11L6.5 12z" stroke-width="2" stroke-linejoin="round"/>',
    chapFwd: '<path d="M19 5v14" stroke-width="2.6" stroke-linecap="round"/><path d="M4 6.5v11l6.5-5.5zM11 6.5v11l6.5-5.5z" stroke-width="2" stroke-linejoin="round"/>',
    pageBack: '<path d="M22 6v12l-8-6zM13 6v12L5 12z" stroke-width="2" stroke-linejoin="round"/>',
    pageFwd: '<path d="M2 6v12l8-6zM11 6v12l8-6z" stroke-width="2" stroke-linejoin="round"/>',
    play: '<path d="M7 4.5v15l12.5-7.5z" fill="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    pause: '<rect x="6" y="4.5" width="4" height="15" rx="1.2" fill="currentColor" stroke="none"/><rect x="14" y="4.5" width="4" height="15" rx="1.2" fill="currentColor" stroke="none"/>',
  };
  const iconSvg = (k, size = 26) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor">${ICONS[k]}</svg>`;
  const icon = (k, size) => h('span', { class: 'ctl-icon', 'aria-hidden': 'true', html: iconSvg(k, size) });
  const playBtn = h('button', { class: 'ctl play', 'aria-label': 'Play' }, icon('play', 30));
  const progress = h('input', { type: 'range', min: 0, max: words.length - 1, value: doc.position || 0, class: 'progress', 'aria-label': 'Position' });
  const progressLabel = h('div', { class: 'progress-label' });
  const wpmLabel = h('span', { class: 'wpm-value' });
  const chunkSel = h('select', { 'aria-label': 'Words at a time' },
    h('option', { value: 0, class: 'auto-opt' }, 'Auto'),
    [1, 2, 3, 4, 5].map((n) => h('option', { value: n }, `${n} word${n > 1 ? 's' : ''}`)));
  // With Auto, a small width stepper sits right next to the words menu.
  const quickWidthVal = h('span', { class: 'qw-val' });
  const quickWidth = h('div', { class: 'quick-width', hidden: true },
    h('button', { class: 'qw-btn', 'aria-label': 'Narrower flashes', onclick: () => stepWidth(-5) }, '−'),
    quickWidthVal,
    h('button', { class: 'qw-btn', 'aria-label': 'Wider flashes', onclick: () => stepWidth(5) }, '+'));
  const modeBtn = h('button', { class: 'chip' });
  const hasChapters = !!(doc.chapters && doc.chapters.length > 1);
  const topChapters = hasChapters ? doc.chapters.filter((c) => !c.depth) : [];
  let lastShown = doc.position || 0; // for spotting the end of a chapter during reading
  const GUIDE_WIDTHS = [100, 85, 70, 55];
  // Three remembered speeds. Each item keeps its own choice; books start on "Book", articles on "Easy".
  const PACES = [['easy', 'Easy'], ['book', 'Book'], ['dense', 'Dense']];
  const paces = { ...getPaces(settings) };
  let pace = doc.pace || (hasChapters || words.length > 15000 ? 'book' : 'easy');
  settings.wpm = paces[pace];
  const paceSel = h('select', { 'aria-label': 'Speed preset' }, PACES.map(([v, l]) => h('option', { value: v }, l)));
  paceSel.value = pace;
  const widthBtn = h('button', { class: 'chip', 'aria-label': 'Column width', onclick: () => cycleWidth() }, '↔');
  const stage = h('div', { class: 'stage' });
  const checkBtn = h('button', { class: 'btn small check-btn', 'aria-label': 'Comprehension check', onclick: () => openCheck() }, '✓', h('span', { class: 'check-word' }, ' Check'));
  // Text size, adjustable while reading.
  const sizeBtn = h('button', { class: 'chip', 'aria-label': 'Text size', onclick: () => { sizePanel.hidden = !sizePanel.hidden; if (!sizePanel.hidden) syncSize(); } }, 'Aa');
  const sizeRange = h('input', { type: 'range', class: 'size-range', 'aria-label': 'Text size' });
  const sizeValue = h('span', { class: 'size-value' });
  const sizeNote = h('div', { class: 'muted small size-note' });
  const widthRange = h('input', { type: 'range', class: 'size-range', min: 30, max: 100, step: 5, 'aria-label': 'Flash width' });
  const widthValue = h('span', { class: 'size-value' });
  const widthRow = h('div', { class: 'size-row width-row' },
    h('span', { class: 'width-label small' }, 'Flash width'), widthRange, widthValue);
  // Text size of the page shown while RSVP is paused (settings.pausePage), separate from the word size.
  const pageRange = h('input', { type: 'range', class: 'size-range', min: 12, max: 32, step: 1, 'aria-label': 'Paused page text size' });
  const pageValue = h('span', { class: 'size-value' });
  const pageRow = h('div', { class: 'size-row width-row' },
    h('span', { class: 'width-label small' }, 'Paused page'), pageRange, pageValue);
  // RSVP look: the red letter and the small guide marks above and below it can be turned off.
  const markToggle = (label, key) => {
    const input = h('input', { type: 'checkbox' });
    input.checked = settings[key] !== false;
    input.addEventListener('change', () => { settings[key] = input.checked; applyMarks(); saveSettings({ [key]: input.checked }); });
    return h('label', { class: 'mark-toggle small' }, input, h('span', {}, label));
  };
  const centerToggle = (() => {
    const input = h('input', { type: 'checkbox' });
    input.checked = !!settings.rsvpCenter;
    input.addEventListener('change', () => { settings.rsvpCenter = input.checked; saveSettings({ rsvpCenter: input.checked }); pacer.show(); });
    return h('label', { class: 'mark-toggle small' }, input, h('span', {}, 'Center words'));
  })();
  const chunkCenterToggle = (() => {
    const input = h('input', { type: 'checkbox' });
    input.checked = settings.chunkCenter !== false;
    input.addEventListener('change', () => { settings.chunkCenter = input.checked; saveSettings({ chunkCenter: input.checked }); centerToggle.hidden = input.checked; pacer.show(); });
    return h('label', { class: 'mark-toggle small' }, input, h('span', {}, 'Center each flash'));
  })();
  const boldToggle = (() => {
    const input = h('input', { type: 'checkbox' });
    input.checked = !!settings.boldText;
    input.addEventListener('change', () => {
      settings.boldText = input.checked; applyMarks(); saveSettings({ boldText: input.checked });
      anchorCache = { key: '', x: 0 }; // bold words are wider
      if (mode === 'rsvp') fitRsvpSize();
      pacer.show();
    });
    return h('label', { class: 'mark-toggle small' }, input, h('span', {}, 'Bold'));
  })();
  const fontSel = h('select', { class: 'input font-select', 'aria-label': 'Font' }, READ_FONTS.map(([k, label]) => h('option', { value: k }, label)));
  fontSel.value = settings.readFont || 'georgia';
  fontSel.addEventListener('change', () => {
    settings.readFont = fontSel.value; applyMarks(); saveSettings({ readFont: fontSel.value });
    anchorCache = { key: '', x: 0 };
    if (mode === 'rsvp') fitRsvpSize(); else recenterGuide();
    pacer.show();
  });
  const boldRow = h('div', { class: 'size-row marks-row' }, fontSel, boldToggle);
  const marksRow = h('div', { class: 'size-row marks-row' }, markToggle('Red letter', 'rsvpRed'), markToggle('Guide marks', 'rsvpTicks'), chunkCenterToggle, centerToggle);
  // Guide highlight: a box behind the words, or the words bright on a dimmed page.
  const hlSel = h('select', { class: 'input font-select', 'aria-label': 'Guide highlight' },
    h('option', { value: 'box' }, 'Highlight: box'), h('option', { value: 'bright' }, 'Highlight: bright'));
  hlSel.value = settings.guideHighlight || 'box';
  const dimRange = h('input', { type: 'range', class: 'size-range', min: 15, max: 80, step: 5, 'aria-label': 'Dim the rest of the page' });
  dimRange.value = settings.guideDim || 35;
  const dimValue = h('span', { class: 'size-value' });
  const dimRow = h('div', { class: 'size-row width-row' }, h('span', { class: 'width-label small' }, 'Rest of page'), dimRange, dimValue);
  hlSel.addEventListener('change', () => { settings.guideHighlight = hlSel.value; applyMarks(); syncHl(); saveSettings({ guideHighlight: hlSel.value }); });
  let dimSaveTimer;
  dimRange.addEventListener('input', () => {
    settings.guideDim = Number(dimRange.value); applyMarks(); syncHl();
    clearTimeout(dimSaveTimer);
    dimSaveTimer = setTimeout(() => saveSettings({ guideDim: settings.guideDim }), 400);
  });
  const hlRow = h('div', { class: 'size-row marks-row' }, hlSel);
  function syncHl() {
    const guide = mode === 'guide';
    hlRow.hidden = !guide;
    dimRow.hidden = !guide || settings.guideHighlight !== 'bright';
    dimValue.textContent = `${settings.guideDim || 35}%`;
  }
  function applyMarks() {
    stage.classList.toggle('hl-bright', settings.guideHighlight === 'bright');
    stage.style.setProperty('--guide-dim', String((settings.guideDim || 35) / 100));
    stage.classList.toggle('no-red', settings.rsvpRed === false);
    stage.classList.toggle('no-ticks', settings.rsvpTicks === false);
    stage.classList.toggle('bold', !!settings.boldText);
    stage.style.setProperty('--read-font', readFontStack(settings.readFont));
  }
  applyMarks();
  // Theme (dark / light / sepia) right from the Aa panel.
  const themeRow = h('div', { class: 'size-row theme-row' }, h('span', { class: 'width-label small' }, 'Theme'),
    ...['dark', 'light', 'sepia'].map((t) => {
      const b = h('button', { class: `chip theme-chip${(settings.theme || 'dark') === t ? ' on' : ''}`, 'data-t': t }, t[0].toUpperCase() + t.slice(1));
      b.addEventListener('click', async () => {
        settings.theme = t;
        await saveSettings({ theme: t });
        applyTheme({ theme: t });
        themeRow.querySelectorAll('.theme-chip').forEach((x) => x.classList.toggle('on', x.dataset.t === t));
      });
      return b;
    }));
  const sizePanel = h('div', { class: 'size-panel', hidden: true },
    h('div', { class: 'size-row' },
      h('span', { class: 'size-a small-a', 'aria-hidden': 'true' }, 'A'), sizeRange, h('span', { class: 'size-a big-a', 'aria-hidden': 'true' }, 'A'),
      sizeValue,
      h('button', { class: 'btn small', onclick: () => { sizePanel.hidden = true; } }, 'Done')),
    widthRow,
    pageRow,
    marksRow,
    hlRow,
    dimRow,
    boldRow,
    themeRow,
    sizeNote);

  const top = h('header', { class: 'reader-top' },
    h('a', { href: '#/', class: 'back', 'aria-label': 'Back to library' }, '‹'),
    h('div', { class: 'reader-title' }, doc.title),
    sizeBtn,
    widthBtn,
    modeBtn,
    h('button', { class: 'chip', onclick: () => quickBookmark(), 'aria-label': 'Bookmark this spot' }, '🔖'),
    h('button', { class: 'chip', onclick: () => showPanel(), 'aria-label': hasChapters ? 'Contents, bookmarks and search' : 'Bookmarks and search' }, '☰'));

  // Near the end, a Delete button appears above the controls (Undo for 10 seconds after).
  const endDelete = h('button', { class: 'chip end-delete', hidden: true }, '🗑 Done? Delete from Library');
  endDelete.addEventListener('click', () => deleteHere());
  // After a jump (Contents, Search, a bookmark, a picture, the chapter buttons or the slider),
  // a button goes back to where you were. Tapping it again returns, so you can flip between the two.
  const jumpBack = h('button', { class: 'chip jump-back', hidden: true });
  jumpBack.addEventListener('click', () => {
    if (backTo == null) return;
    const here = pacer.index;
    const to = backTo;
    pacer.seek(to);
    updateContext();
    backTo = here;
    landing = to;
    showJumpBack();
  });
  const controls = h('footer', { class: 'reader-bottom' },
    jumpBack,
    endDelete,
    progress,
    progressLabel,
    // Chapters on the outside, pages next to play (Dan's choice, 2026-12-20).
    h('div', { class: `row controls${hasChapters ? ' with-chapters' : ''}` },
      hasChapters ? h('button', { class: 'ctl', onclick: () => chapterStep(-1), 'aria-label': 'Start of chapter, then previous chapter' }, icon('chapBack', 28)) : '',
      h('div', { class: 'transport' },
        h('button', { class: 'ctl flat', onclick: () => pageJump(-1), 'aria-label': 'Back one page' }, icon('pageBack', 30)),
        playBtn,
        h('button', { class: 'ctl flat', onclick: () => pageJump(1), 'aria-label': 'Forward one page' }, icon('pageFwd', 30))),
      hasChapters ? h('button', { class: 'ctl', onclick: () => chapterStep(1), 'aria-label': 'Next chapter' }, icon('chapFwd', 28)) : ''),
    h('div', { class: 'row speed' },
      h('div', { class: 'speed-group' },
        h('button', { class: 'ctl small', onclick: () => changeWpm(-25), 'aria-label': 'Slower' }, '−'),
        wpmLabel,
        h('button', { class: 'ctl small', onclick: () => changeWpm(25), 'aria-label': 'Faster' }, '+')),
      h('div', { class: 'speed-group' }, paceSel, chunkSel, quickWidth, checkBtn)));

  const wrap = h('div', { class: `reader mode-${mode}` }, top, sizePanel, stage, controls);
  // While playing, the header and controls are hidden; a tap anywhere (not just on the text)
  // pauses and brings them back.
  wrap.addEventListener('pointerup', (e) => {
    if (pacer && pacer.playing && !stage.contains(e.target)) { e.preventDefault(); if (!tapZoneJump(e)) userToggle(); }
  });
  // RSVP tap zones while playing: the screen is an invisible 3×3 grid. Left column, top two
  // rows: back about 5 seconds of reading. Right column, top two rows: ahead about 5 seconds.
  // Taps add up: three quick taps go about 15 seconds (Dan's idea). Anywhere else pauses.
  // Jumps keep playing and snap to a sentence start when one is close.
  const tapFlash = h('div', { class: 'tap-flash', 'aria-hidden': 'true' });
  wrap.append(tapFlash);
  let flashTimer = 0;
  let tapStreak = { dir: 0, n: 0, at: 0 };
  function tapZoneJump(e) {
    if (mode !== 'rsvp' || !settings.tapZones || !pacer || !pacer.playing) return false;
    const W = window.innerWidth, H = window.innerHeight;
    if (e.clientY >= (H * 2) / 3) return false;
    const col = e.clientX < W / 3 ? -1 : e.clientX > (W * 2) / 3 ? 1 : 0;
    if (!col) return false;
    const perSec = Math.max(50, settings.wpm) / 60;
    const n = Math.max(3, Math.round(perSec * 5));
    const now = performance.now();
    tapStreak = tapStreak.dir === col && now - tapStreak.at < 1500 ? { dir: col, n: tapStreak.n + 1, at: now } : { dir: col, n: 1, at: now };
    const at = pacer.index;
    let to = at + col * n;
    if (col < 0) {
      to = Math.max(0, to);
      const s0 = sentenceStart(words, to + 1); // start of the sentence holding `to`
      if (at - s0 <= n * 1.5) to = s0;
    } else {
      to = Math.min(words.length - 1, to);
      for (let k = to; k < Math.min(words.length - 1, to + Math.round(n / 2)); k++) {
        if (/[.!?…]["'’”)\]]*$/.test(words[k]) || paraEnd[k]) { to = k + 1; break; }
      }
    }
    pacer.jumpTo(to);
    tapFlash.textContent = `${col < 0 ? '−' : '+'}${tapStreak.n * 5}s`;
    tapFlash.className = `tap-flash show ${col < 0 ? 'left' : 'right'}`;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { tapFlash.className = 'tap-flash'; }, 900);
    return true;
  }
  root.append(wrap);
  document.body.classList.add('reading');

  // ----- RSVP stage -----
  const left = h('span', { class: 'w-left' });
  const focal = h('span', { class: 'w-focal' });
  const right = h('span', { class: 'w-right' });
  const wordBox = h('div', { class: 'word' }, left, focal, right);
  const figMark = h('div', { class: 'fig-mark', hidden: true }, FIG_LABEL);
  const context = h('div', { class: 'context' });
  const hint = h('div', { class: 'hint' }, 'Tap to start · tap again to pause');

  // ----- Guide stage -----
  const guideBox = h('div', { class: 'guide-text' });
  let guideRange = [0, -1];
  let highlighted = [];

  function renderGuideWindow(i) {
    // Render whole paragraphs around word i (about 1500 words).
    let p = paraStart.length - 1;
    while (p > 0 && paraStart[p] > i) p--;
    let from = Math.max(0, p - 2);
    let to = p;
    let count = 0;
    while (to < paraStart.length && count < 1500) {
      const end = to + 1 < paraStart.length ? paraStart[to + 1] : words.length;
      count += end - paraStart[to];
      to++;
    }
    const startWord = paraStart[from];
    const endWord = to < paraStart.length ? paraStart[to] : words.length;
    const frag = document.createDocumentFragment();
    for (let q = from; q < to; q++) {
      const a = paraStart[q];
      const b = q + 1 < paraStart.length ? paraStart[q + 1] : words.length;
      const para = document.createElement('p');
      const fig = b - a === 1 ? figIndex(words[a]) : -1;
      if (fig >= 0) {
        const s = figureEl(fig, 'fig');
        s.dataset.i = a;
        para.className = 'fig-para';
        para.append(s);
        frag.append(para);
        continue;
      }
      for (let k = a; k < b; k++) {
        const s = document.createElement('span');
        s.textContent = words[k];
        s.dataset.i = k;
        para.append(s, ' ');
      }
      frag.append(para);
    }
    if (endWord < words.length) frag.append(h('p', { class: 'muted center' }, '…'));
    guideBox.replaceChildren(frag);
    guideRange = [startWord, endWord - 1];
    highlighted = [];
  }

  // In guide mode a highlight never wraps onto the next line.
  function sameLineCount(i, n) {
    const first = guideBox.querySelector(`span[data-i="${i}"]`);
    if (!first) return n;
    const top = first.offsetTop;
    let c = 1;
    for (let k = i + 1; k < i + n; k++) {
      const s = guideBox.querySelector(`span[data-i="${k}"]`);
      if (!s || Math.abs(s.offsetTop - top) > 2) break;
      c++;
    }
    return c;
  }

  function showGuide(g) {
    const fresh = g.start < guideRange[0] || g.next - 1 > guideRange[1];
    if (fresh) renderGuideWindow(g.start);
    for (const s of highlighted) s.classList.remove('hl');
    highlighted = [];
    for (let k = g.start; k < g.next; k++) {
      const s = guideBox.querySelector(`span[data-i="${k}"]`);
      if (s) { s.classList.add('hl'); highlighted.push(s); }
    }
    recenterGuide(!fresh && pacer?.playing);
  }

  // Keep the highlighted line at one fixed height (a third of the way down); the text scrolls under it.
  let lastLineTop = null;
  function recenterGuide(smooth = false, at = 0.33) {
    const first = highlighted[0];
    if (!first) return;
    const box = guideBox.getBoundingClientRect();
    const rel = first.getBoundingClientRect().top - box.top;
    const lineTop = guideBox.scrollTop + rel;
    // A picture: bring the whole picture into view, its top near the top of the screen.
    if (first.classList.contains('fig')) {
      const fh = first.getBoundingClientRect().height;
      if (rel >= 0 && rel + fh <= box.height) return;
      lastLineTop = lineTop;
      guideBox.scrollTo({ top: Math.max(0, lineTop - 16), behavior: 'auto' });
      return;
    }
    // "Page" (default): while playing, the text stays still and the highlight moves down the
    // lines. Only when it nears the bottom does the text jump once, like turning a page,
    // keeping the last two lines at the top so your eyes find their place.
    if (smooth && settings.guideScroll !== 'center') {
      const lh = first.getBoundingClientRect().height || 24;
      // Turn when the highlight moves onto a line whose bottom is past the chosen height
      // (guidePageAt, default 80%) or off-screen; never later than the last full line.
      const limit = Math.min(box.height * (settings.guidePageAt || 80) / 100, box.height - lh * 0.5);
      if (rel >= 0 && rel + lh <= limit) return;
      lastLineTop = lineTop;
      guideBox.scrollTo({ top: Math.max(0, lineTop - lh * 2.2), behavior: 'auto' });
      return;
    }
    const target = box.height * at;
    if (Math.abs(rel - target) < 2 || (smooth && lineTop === lastLineTop)) return;
    lastLineTop = lineTop;
    guideBox.scrollTo({ top: lineTop - target, behavior: smooth ? 'smooth' : 'auto' });
    if (!smooth && !pacer?.playing) resyncScroller();
  }
  // iPhone: after the app scrolls the page itself, Safari's press-and-hold can use the old
  // scroll position and select a word lines away from your finger (Look Up then fails).
  // Briefly turning scrolling off and on makes Safari re-read the position.
  function resyncScroller() {
    requestAnimationFrame(() => {
      if (!guideBox.isConnected) return;
      const t = guideBox.scrollTop;
      guideBox.style.overflowY = 'hidden';
      void guideBox.offsetHeight;
      guideBox.style.overflowY = '';
      guideBox.scrollTop = t;
    });
  }

  // ----- RSVP text size -----
  // Use the chosen size. A word group that would spill off one side is slid sideways
  // (the red letter moves off center for that group); only a group wider than the
  // whole screen is shrunk.
  const measureCtx = document.createElement('canvas').getContext('2d');
  const ANCHOR = 0.35;
  const ticks = [h('div', { class: 'tick top' }), h('div', { class: 'tick bottom' })];
  let rsvpSize = settings.fontSize;
  function fontAt(px) { return `${settings.boldText ? 'bold ' : ''}${px}px ${getComputedStyle(wordBox).fontFamily}`; }
  function fitRsvpSize() {
    rsvpSize = settings.fontSize;
    wordBox.style.fontSize = rsvpSize + 'px';
  }

  // "Auto width": add words while the group stays within a steady width
  // (settings.autoWidth % of the screen, default 60), so each flash is about the same size.
  function widthCount(i, n) {
    const target = (wordBox.clientWidth - 8) * (settings.autoWidth || 60) / 100;
    if (target <= 0) return 1;
    measureCtx.font = fontAt(rsvpSize);
    let text = words[i];
    let c = 1;
    for (let k = i + 1; k < i + n && k < words.length; k++) {
      if (paraEnd[k - 1] || /[.!?…]["'’”)\]]*$/.test(words[k - 1])) break;
      const next = `${text} ${words[k]}`;
      if (measureCtx.measureText(next).width > target) break;
      text = next;
      c++;
    }
    return c;
  }

  // Where the red letter goes so that an average flash at this chunk size, text size and
  // width looks centered. Measured from up to 150 flashes spread through the text, then
  // kept fixed (recomputed only when one of those settings or the screen width changes).
  let anchorCache = { key: '', x: 0 };
  function centeredAnchor(W) {
    const key = `${W}|${rsvpSize}|${settings.chunk}|${settings.autoWidth}`;
    if (anchorCache.key === key) return anchorCache.x;
    measureCtx.font = fontAt(rsvpSize);
    let L = 0, R = 0, n = 0;
    const step = Math.max(1, Math.floor(words.length / 150));
    for (let i = 0; i < words.length && n < 150; i += step) {
      const parts = splitForDisplay(pacer.groupAt(i).words);
      const fw = measureCtx.measureText(parts.focal).width;
      const lw = measureCtx.measureText(parts.left).width + fw / 2;
      const rw = measureCtx.measureText(parts.right).width + fw / 2;
      if (lw + rw > W - 8) continue; // flashes too wide for the screen don't count
      L += lw; R += rw; n++;
    }
    const x = n ? W / 2 - (R / n - L / n) / 2 : W * ANCHOR;
    anchorCache = { key, x: Math.max(W * 0.2, Math.min(W * 0.6, x)) };
    return anchorCache.x;
  }

  let pieceTimer = 0;
  function showRsvp(g, shown) {
    // A picture: a 🖼 marker in place of the words (the picture itself opens full screen).
    const isFig = figIndex(g.words[0]) >= 0;
    figMark.hidden = !isFig;
    wordBox.style.visibility = isFig ? 'hidden' : '';
    wordBox.parentElement?.classList.toggle('is-fig', isFig);
    if (isFig) return;
    const ws = shown || g.words;
    const parts = splitForDisplay(settings.compactNumbers === false ? ws : ws.map(compactNumber));
    left.textContent = parts.left;
    focal.textContent = parts.focal;
    right.textContent = parts.right;
    let size = rsvpSize;
    const avail = wordBox.clientWidth - 8;
    let shift = 0;
    if (avail > 0) {
      measureCtx.font = fontAt(size);
      let lw = measureCtx.measureText(parts.left).width;
      let fw = measureCtx.measureText(parts.focal).width;
      let rw = measureCtx.measureText(parts.right).width;
      const total = lw + fw + rw;
      if (total > avail) {
        const k = avail / total;
        size = Math.max(14, Math.floor(size * k));
        lw *= k; fw *= k; rw *= k;
      }
      // The red letter sits ANCHOR of the way across (left of center: most of a word
      // comes after its red letter, so this leaves more room on the right).
      // With "Center words", the red letter still stays put, but at a spot chosen so a
      // typical flash for this chunk size sits in the middle of the screen.
      const W = wordBox.clientWidth;
      const gridX0 = (W - fw) * ANCHOR + fw / 2;
      // "Center each flash" (multi-word settings): the whole flash sits in the middle, so a
      // short flash and a long one don't jump left and right; the red letter just marks the spot.
      const chunkCenter = settings.chunkCenter !== false && (settings.chunk | 0) !== 1;
      const x0 = chunkCenter ? (W - (lw + fw + rw)) / 2 + lw + fw / 2
        : settings.rsvpCenter && pacer ? centeredAnchor(W) : gridX0;
      shift = x0 - gridX0;
      const leftSpace = x0 - 4;
      const rightSpace = W - x0 - 4;
      const leftNeed = lw + fw / 2;
      const rightNeed = rw + fw / 2;
      // Only a flash that would spill off the screen is slid sideways.
      if (rightNeed > rightSpace) shift -= rightNeed - rightSpace;
      else if (leftNeed > leftSpace) shift += leftNeed - leftSpace;
      // Keep the little guide marks over the red letter.
      const tickX = wordBox.offsetLeft + (chunkCenter ? W / 2 : gridX0 + shift);
      for (const t of ticks) t.style.left = `${tickX}px`;
    }
    wordBox.style.fontSize = size + 'px';
    const t = shift ? `translateX(${Math.round(shift)}px)` : '';
    left.style.transform = t; focal.style.transform = t; right.style.transform = t;
  }

  // Optional: when RSVP pauses, show the page with the current word highlighted
  // (settings.pausePage). Tap a word to move there; play goes back to RSVP.
  let peeking = false;
  // The paused page is a fixed page (no scrolling), like an e-reader: Safari's press-and-hold
  // (Look Up) is unreliable inside a box the app scrolls. ▲ ▼ turn pages.
  let pageStart = null;
  let pageEnd = -1;
  let lastPageWords = 0; // words on the last full paused page, for « » when it's off
  const pageNav = h('div', { class: 'page-nav' },
    h('button', { class: 'chip', 'aria-label': 'Previous page', onclick: (e) => { e.stopPropagation(); turnPage(-1); } }, '▲'),
    h('button', { class: 'chip', 'aria-label': 'Next page', onclick: (e) => { e.stopPropagation(); turnPage(1); } }, '▼'));
  // The page is plain text, one text node per paragraph (no span per word), so iOS selects
  // words the way it does on any web page. Word positions are worked out from the text.
  function renderPage(start) {
    start = Math.max(0, Math.min(start, words.length - 1));
    let p = paraStart.length - 1;
    while (p > 0 && paraStart[p] > start) p--;
    const frag = document.createDocumentFragment();
    let k = start;
    let count = 0;
    while (k < words.length && count < 700) {
      const end = Math.min(p + 1 < paraStart.length ? paraStart[p + 1] : words.length, k + (700 - count));
      const para = document.createElement('p');
      para.dataset.start = k;
      para.dataset.end = end;
      const fig = end - k === 1 && paraEnd[k] ? figIndex(words[k]) : -1;
      if (fig >= 0) { para.className = 'fig-para'; para.append(figureEl(fig, 'fig')); }
      else para.textContent = words.slice(k, end).join(' ');
      frag.append(para);
      count += end - k;
      k = end;
      p++;
    }
    guideBox.replaceChildren(frag);
    guideBox.scrollTop = 0;
    // Keep only the words that fit on the screen.
    const limit = guideBox.getBoundingClientRect().top + guideBox.clientHeight - 52; // room for ▲ ▼
    let last = start;
    for (const para of [...guideBox.children]) {
      const ps = Number(para.dataset.start);
      const pe = Number(para.dataset.end);
      if (para.getBoundingClientRect().bottom <= limit) { last = pe - 1; continue; }
      // A picture that doesn't fit goes to the next page (unless it is the first thing on this one).
      if (para.classList.contains('fig-para')) {
        let next = para.nextSibling;
        while (next) { const n = next.nextSibling; next.remove(); next = n; }
        if (para !== guideBox.firstChild) para.remove();
        else last = pe - 1;
        break;
      }
      // Find the first word in this paragraph that goes past the bottom.
      const node = para.firstChild;
      const offs = wordOffsets(ps, pe);
      let lo = 0;
      let hi = pe - ps;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const r = document.createRange();
        r.setStart(node, offs[mid]);
        r.setEnd(node, offs[mid] + words[ps + mid].length);
        if (r.getBoundingClientRect().bottom > limit) hi = mid; else lo = mid + 1;
      }
      let next = para.nextSibling;
      while (next) { const n = next.nextSibling; next.remove(); next = n; }
      if (lo === 0 && para !== guideBox.firstChild) { para.remove(); break; }
      const keep = Math.max(lo, 1);
      para.dataset.end = ps + keep;
      para.textContent = words.slice(ps, ps + keep).join(' ');
      last = ps + keep - 1;
      break;
    }
    pageStart = start;
    pageEnd = last;
    if (pageEnd - start > 20) lastPageWords = pageEnd - start + 1;
    guideRange = [pageStart, pageEnd];
    highlighted = [];
  }
  // Character offset of each word inside its paragraph's text.
  function wordOffsets(ps, pe) {
    const offs = [];
    let c = 0;
    for (let j = ps; j < pe; j++) { offs.push(c); c += words[j].length + 1; }
    return offs;
  }
  // Which word is at a screen point on the paused page (for tap to move).
  function wordAtPoint(x, y) {
    let node;
    let offset;
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (!r) return null;
      node = r.startContainer; offset = r.startOffset;
    } else if (document.caretPositionFromPoint) {
      const c = document.caretPositionFromPoint(x, y);
      if (!c) return null;
      node = c.offsetNode; offset = c.offset;
    } else return null;
    const para = (node.nodeType === 3 ? node.parentElement : node)?.closest('p[data-start]');
    if (!para || !guideBox.contains(para)) return null;
    // Character position within the whole paragraph (the highlight splits it into pieces).
    let pos = 0;
    const walker = document.createTreeWalker(para, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (t === node) { pos += offset; break; }
      pos += t.textContent.length;
    }
    const ps = Number(para.dataset.start);
    const pe = Number(para.dataset.end);
    const offs = wordOffsets(ps, pe);
    let j = 0;
    while (j + 1 < offs.length && offs[j + 1] <= pos) j++;
    return ps + j;
  }
  function pageStartFor(i) {
    let p = paraStart.length - 1;
    while (p > 0 && paraStart[p] > i) p--;
    renderPage(paraStart[p] || 0);
    if (i <= pageEnd) return;
    renderPage(sentenceStart(words, i));
    if (i <= pageEnd) return;
    renderPage(i);
  }
  function turnPage(dir) {
    if (pageStart === null) return;
    const n = pageEnd - pageStart + 1;
    if (dir > 0 && pageEnd < words.length - 1) renderPage(pageEnd + 1);
    else if (dir < 0 && pageStart > 0) renderPage(Math.max(0, pageStart - n));
    markPeek();
  }
  function markPeek() {
    // Undo the old highlight: put the paragraph back to plain text.
    for (const para of guideBox.querySelectorAll('p.has-hl')) {
      para.classList.remove('has-hl');
      if (!para.classList.contains('fig-para')) para.textContent = words.slice(Number(para.dataset.start), Number(para.dataset.end)).join(' ');
    }
    highlighted = [];
    const g = pacer.groupAt(pacer.index);
    const para = [...guideBox.querySelectorAll('p[data-start]')].find((x) => g.start >= Number(x.dataset.start) && g.start < Number(x.dataset.end));
    if (!para) return;
    if (para.classList.contains('fig-para')) { para.classList.add('has-hl'); return; }
    const ps = Number(para.dataset.start);
    const pe = Number(para.dataset.end);
    const ge = Math.min(g.next, pe);
    const before = words.slice(ps, g.start).join(' ');
    const after = words.slice(ge, pe).join(' ');
    const hl = h('span', { class: 'hl' }, words.slice(g.start, ge).join(' '));
    para.replaceChildren(before ? before + ' ' : '', hl, after ? ' ' + after : '');
    para.classList.add('has-hl');
    highlighted = [hl];
  }
  // Re-fit the page when its box changes size (Aa panel opens or closes, rotation).
  let lastPageH = 0;
  const pageResize = new ResizeObserver(() => {
    if (!peeking || pageStart === null) return;
    const hgt = guideBox.clientHeight;
    if (Math.abs(hgt - lastPageH) < 2) return;
    lastPageH = hgt;
    const at = pacer.groupAt(pacer.index).start;
    renderPage(pageStart);
    if (at >= pageStart && at > pageEnd) pageStartFor(at);
    markPeek();
  });
  pageResize.observe(guideBox);
  function showPeek() {
    const g = pacer.groupAt(pacer.index);
    if (!peeking) {
      guideBox.style.fontSize = (mode === 'guide' ? settings.guideFontSize : (settings.pageFontSize || 16)) + 'px';
      guideBox.style.setProperty('--gw', (settings.guideWidth || 100) + '%');
      guideBox.classList.add('peek');
      stage.append(guideBox, pageNav);
      pageStart = null;
      peeking = true;
    }
    if (pageStart === null || g.start < pageStart || g.start > pageEnd) pageStartFor(g.start);
    markPeek();
  }
  function hidePeek() {
    if (!peeking) return;
    peeking = false;
    pageStart = null;
    guideRange = [0, -1]; // Guide mode draws its own word-by-word page
    guideBox.classList.remove('peek');
    pageNav.remove();
    if (mode === 'guide') { if (pacer && !pacer.destroyed) showGuide(pacer.groupAt(pacer.index)); return; }
    guideBox.remove();
  }

  function updateContext() {
    // Guide mode, paused: the same fixed plain-text page (so Look Up works), at the Guide text size.
    if (mode !== 'rsvp') { if (pacer.playing) hidePeek(); else showPeek(); return; }
    if (pacer.playing) { context.hidden = true; hidePeek(); return; }
    if (settings.pausePage) { context.hidden = true; showPeek(); return; }
    hidePeek();
    const i = pacer.index;
    const a = sentenceStart(words, i);
    let b = i;
    while (b < words.length - 1 && !/[.!?…]["'’”)\]]*$/.test(words[b]) && b - a < 60) b++;
    context.replaceChildren(...words.slice(a, b + 1).flatMap((w, k) => {
      const s = h('span', { class: a + k === i ? 'cur' : '' }, shownWord(w));
      return [s, ' '];
    }));
    context.hidden = false;
  }

  function updateProgress() {
    const i = pacer.index;
    endDelete.hidden = words.length - 1 - i > 40 || i < words.length / 2;
    progress.value = i;
    const pct = Math.round((i / Math.max(1, words.length - 1)) * 100);
    const mins = (n) => formatDuration((n / settings.wpm) * 60000);
    if (hasChapters) {
      // "Chapter" here means a top-level entry; sub-sections (I, II, III…) don't reset the count.
      const k = topChapters.findLastIndex((ch) => ch.wordIndex <= i);
      const c = topChapters[k];
      const end = k >= 0 && k + 1 < topChapters.length ? topChapters[k + 1].wordIndex : words.length;
      const line1 = c ? `${mins(end - i)} left in chapter · ${mins(words.length - i)} in book` : `${mins(words.length - i)} left in book`;
      progressLabel.replaceChildren(h('div', {}, line1), h('div', { class: 'chapter-name' }, `${pct}%${c ? ` · ${c.title}` : ''}`));
    } else {
      progressLabel.textContent = `${pct}% · ${mins(words.length - i)} left`;
    }
  }

  function buildStage() {
    stage.replaceChildren();
    if (mode === 'rsvp') {
      stage.append(h('div', { class: 'rsvp' }, ticks[0], wordBox, figMark, ticks[1]), context, hint);
    } else {
      guideBox.style.fontSize = settings.guideFontSize + 'px';
      guideBox.style.setProperty('--gw', (settings.guideWidth || 100) + '%');
      stage.append(guideBox);
      guideRange = [0, -1];
    }
    modeBtn.textContent = mode === 'rsvp' ? 'Guide' : 'RSVP';
    modeBtn.setAttribute('aria-label', mode === 'rsvp' ? 'Switch to guide mode' : 'Switch to RSVP mode');
    wrap.className = `reader mode-${mode}`;
    widthBtn.hidden = mode !== 'guide';
    if (!sizePanel.hidden) syncSize();
    chunkSel.querySelector('.auto-opt').hidden = mode !== 'rsvp';
    chunkSel.querySelector('.auto-opt').disabled = mode !== 'rsvp';
    chunkSel.value = String(mode === 'rsvp' ? settings.chunk : settings.guideChunk);
    syncQuickWidth();
    wpmLabel.textContent = `${settings.wpm} wpm`;
  }

  function makePacer(index) {
    const modeSettings = {
      get wpm() { return settings.wpm; },
      get chunk() { return mode === 'rsvp' ? settings.chunk : settings.guideChunk; },
      get smartPauses() { return settings.smartPauses; },
      get pacing() { return settings.pacing; },
    };
    pacer = new Pacer({
      words, paraEnd, index, settings: modeSettings,
      onShow: (g) => {
        clearTimeout(pieceTimer);
        // While playing, a too-wide dashed word starts with its first piece (paused: the whole word).
        const ps = mode === 'rsvp' && pacer && pacer.playing && g.next - g.start === 1 ? dashPieces(g.start) : null;
        if (mode === 'rsvp') showRsvp(g, ps ? [ps[0]] : null); else if (!peeking) showGuide(g);
        if (mode === 'rsvp' && pacer && pacer.playing && settings.figurePause !== false && figIndex(g.words[0]) >= 0) stopAtFigure(g);
        if (pacer) updateProgress();
        if (pacer && pacer.playing) watchChapterEnd(g.start);
        if (pacer && pacer.playing) watchEyes();
        lastShown = g.start;
        if (pacer && pacer.playing) forgetJumpBack(g.start);
      },
      onStateChange: (playing) => {
        playBtn.replaceChildren(icon(playing ? 'pause' : 'play', 30));
        playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
        wrap.classList.toggle('playing', playing);
        if (!playing) setTimeout(resyncScroller, 400);
        hint.hidden = true;
        updateContext();
        if (!playing) persist();
        eyeState(playing);
      },
      onEnd: finished,
    });
    // The rest of a dashed word's pieces share the word's time.
    pacer.onTiming = (g, ms) => {
      if (mode !== 'rsvp' || g.next - g.start !== 1) return;
      const ps = dashPieces(g.start);
      if (!ps) return;
      let k = 1;
      const next = () => {
        if (!pacer.playing || pacer.index !== g.start || k >= ps.length) return;
        showRsvp(g, [ps[k++]]);
        pieceTimer = setTimeout(next, ms / ps.length);
      };
      clearTimeout(pieceTimer);
      pieceTimer = setTimeout(next, ms / ps.length);
    };
    pacer.extraDelay = lingerFor;
    pacer.nameRun = groupRun;
    pacer.limitGroup = (i, n, auto) => {
      if (mode === 'guide') return sameLineCount(i, n);
      // A dashed word too wide for the line gets a flash to itself.
      for (let k = i; k < i + n && k < words.length; k++) if (dashPieces(k)) { n = k === i ? 1 : k - i; break; }
      return auto ? widthCount(i, n) : n;
    };
    if (mode === 'rsvp') fitRsvpSize();
    pacer.show();
    updateProgress();
    updateContext();
  }

  // RSVP reached a picture: pause, show it full screen, and go on after it when it's closed.
  function stopAtFigure(g) {
    setTimeout(async () => {
      if (!pacer.playing || pacer.index !== g.start) return;
      pacer.pause();
      await openFigure(figIndex(g.words[0]));
      if (pacer.destroyed || !wrap.isConnected) return;
      if (pacer.index === g.start) { pacer.seek(Math.min(g.next, words.length - 1)); pacer.play(); }
    }, 0);
  }

  buildStage();
  makePacer(doc.position || 0);
  if ((doc.position || 0) > 0) hint.textContent = 'Tap to continue where you left off';

  // ----- actions -----
  function jump(n) { pacer.seek(pacer.index + n); updateContext(); }
  // « » turn one page (Dan, 2026-12-20). Paused, the page on screen turns and reading moves to
  // its first word. With the paused page off (RSVP), it jumps about a page's worth of words,
  // to a sentence start.
  function pageJump(dir) {
    if (peeking && pageStart !== null) {
      const before = pageStart;
      turnPage(dir);
      if (pageStart === before) { toast(dir > 0 ? 'This is the last page.' : 'This is the first page.', { ms: 1200 }); return; }
      pacer.seek(pageStart);
      updateContext();
      return;
    }
    const n = lastPageWords || 150;
    const target = Math.max(0, Math.min(words.length - 1, pacer.index + dir * n));
    pacer.seek(dir > 0 ? Math.max(pacer.index + 1, sentenceStart(words, target)) : sentenceStart(words, target));
    updateContext();
  }
  async function changeWpm(d) {
    const wpm = Math.max(100, Math.min(1500, settings.wpm + d));
    paces[pace] = wpm;
    await saveSettings({ wpm, paces: { ...paces } });
    wpmLabel.textContent = `${wpm} wpm`;
    updateProgress();
  }
  paceSel.addEventListener('change', async () => {
    pace = paceSel.value;
    doc.pace = pace;
    await saveSettings({ wpm: paces[pace], paces: { ...paces } });
    wpmLabel.textContent = `${settings.wpm} wpm`;
    updateProgress();
    persist();
    toast(`${PACES.find(([v]) => v === pace)[1]} speed: ${settings.wpm} wpm. Use − and + to change it.`, { ms: 2000 });
  });
  chunkSel.addEventListener('change', async () => {
    const n = Number(chunkSel.value);
    await saveSettings(mode === 'rsvp' ? { chunk: n } : { guideChunk: n });
    syncQuickWidth();
    if (!sizePanel.hidden) syncSize();
    if (mode === 'rsvp') fitRsvpSize();
    pacer.seek(pacer.index);
  });
  let dragFrom = null;
  progress.addEventListener('pointerdown', () => { dragFrom = pacer.index; });
  progress.addEventListener('touchstart', () => { if (dragFrom == null) dragFrom = pacer.index; }, { passive: true });
  progress.addEventListener('input', () => { if (dragFrom == null) dragFrom = pacer.index; pacer.seek(Number(progress.value)); updateContext(); });
  progress.addEventListener('change', () => { if (dragFrom != null) leap(pacer.index, dragFrom); dragFrom = null; });
  // Play/pause started by the reader (button, tap, space). Starting play closes the Aa panel.
  function userToggle() {
    pacer.toggle();
    if (pacer.playing) sizePanel.hidden = true;
  }
  playBtn.addEventListener('click', userToggle);
  modeBtn.addEventListener('click', async () => {
    const i = pacer.index;
    const was = pacer.playing;
    pacer.destroy();
    carriedWords += pacer.wordsAdvanced;
    carriedMs += pacer.totalActiveMs();
    hidePeek();
    mode = mode === 'rsvp' ? 'guide' : 'rsvp';
    doc.lastMode = mode;
    history.replaceState(null, '', `#/${mode === 'rsvp' ? 'read' : 'guide'}/${docId}`);
    buildStage();
    makePacer(i);
    if (!sizePanel.hidden) syncSize();
    if (was) pacer.play(); else updateContext();
  });

  // A word selected for Look Up: the next tap only clears the selection (the tap itself
  // clears it before 'click' fires, so remember it at pointerdown).
  let hadSelection = false;
  stage.addEventListener('pointerdown', () => {
    const sel = window.getSelection && window.getSelection();
    hadSelection = !!(sel && !sel.isCollapsed && String(sel).trim());
  }, true);
  stage.addEventListener('click', (e) => {
    if (hadSelection) { hadSelection = false; window.getSelection().removeAllRanges(); return; }
    const figTap = e.target.closest && e.target.closest('.guide-text [data-fig]');
    if (figTap && !pacer.playing) { openFigure(Number(figTap.dataset.fig)); return; }
    const span = e.target.closest && e.target.closest('.guide-text span[data-i]');
    if (mode === 'guide' && span && !pacer.playing) { pacer.seek(Number(span.dataset.i)); return; }
    if (peeking && !pacer.playing && e.target.closest && e.target.closest('.guide-text.peek')) {
      const i = wordAtPoint(e.clientX, e.clientY);
      if (i !== null) { pacer.seek(i); updateContext(); }
      return;
    }
    if (mode === 'rsvp' && e.target.closest('.context span') && !pacer.playing) {
      const spans = [...context.querySelectorAll('span')];
      const k = spans.indexOf(e.target.closest('span'));
      const a = sentenceStart(words, pacer.index);
      if (k >= 0) { pacer.seek(a + k); updateContext(); }
      return;
    }
    if (tapZoneJump(e)) return;
    userToggle();
  });

  function onKey(e) {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.key === ' ') { e.preventDefault(); userToggle(); }
    else if (e.key === 'ArrowLeft') jump(-settings.skipWords);
    else if (e.key === 'ArrowRight') jump(settings.skipWords);
    else if (e.key === 'ArrowUp') { e.preventDefault(); changeWpm(25); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); changeWpm(-25); }
  }
  document.addEventListener('keydown', onKey);

  const onResize = () => { if (mode === 'rsvp') { fitRsvpSize(); pacer.show(); } };
  window.addEventListener('resize', onResize);

  function onHidden() { if (document.hidden) { pacer.pause(); persist(); } }
  document.addEventListener('visibilitychange', onHidden);
  const autosave = setInterval(() => { if (pacer.playing) persist(); }, 15000);

  function syncSize() {
    const rsvp = mode === 'rsvp';
    sizeRange.min = rsvp ? 24 : 14;
    sizeRange.max = rsvp ? 96 : 48;
    sizeRange.step = rsvp ? 2 : 1;
    sizeRange.value = rsvp ? settings.fontSize : settings.guideFontSize;
    showSizeValue();
  }
  function showSizeValue() {
    sizeValue.textContent = `${mode === 'rsvp' ? settings.fontSize : settings.guideFontSize}`;
    const auto = mode === 'rsvp' && (settings.chunk | 0) === 0;
    widthRow.hidden = !auto;
    const multi = (settings.chunk | 0) !== 1;
    chunkCenterToggle.hidden = !multi;
    centerToggle.hidden = multi && settings.chunkCenter !== false;
    marksRow.hidden = mode !== 'rsvp';
    syncHl();
    widthRange.value = settings.autoWidth || 60;
    widthValue.textContent = `${settings.autoWidth || 60}%`;
    pageRow.hidden = mode !== 'rsvp' || !settings.pausePage;
    pageRange.value = settings.pageFontSize || 16;
    pageValue.textContent = `${settings.pageFontSize || 16}`;
    sizeNote.textContent = mode !== 'rsvp' ? ''
      : auto ? 'Flash width is the share of the screen each flash fills. Bigger text means fewer words per flash.'
        : 'Very long words shrink to fit the screen. Choose "Auto" in the words menu to keep every flash about the same width.';
  }
  function syncQuickWidth() {
    quickWidth.hidden = !(mode === 'rsvp' && (settings.chunk | 0) === 0);
    quickWidth.parentElement?.classList.toggle('has-qw', !quickWidth.hidden);
    quickWidthVal.textContent = `${settings.autoWidth || 60}%`;
  }
  function stepWidth(d) {
    settings.autoWidth = Math.max(30, Math.min(100, (settings.autoWidth || 60) + d));
    syncQuickWidth();
    widthRange.value = settings.autoWidth; widthValue.textContent = `${settings.autoWidth}%`;
    clearTimeout(widthSaveTimer);
    widthSaveTimer = setTimeout(() => saveSettings({ autoWidth: settings.autoWidth }), 400);
    pacer.seek(pacer.index);
  }
  let widthSaveTimer;
  widthRange.addEventListener('input', () => {
    settings.autoWidth = Number(widthRange.value);
    widthValue.textContent = `${settings.autoWidth}%`;
    syncQuickWidth();
    pacer.seek(pacer.index);
    clearTimeout(widthSaveTimer);
    widthSaveTimer = setTimeout(() => saveSettings({ autoWidth: settings.autoWidth }), 400);
  });
  let pageSaveTimer;
  pageRange.addEventListener('input', () => {
    settings.pageFontSize = Number(pageRange.value);
    pageValue.textContent = `${settings.pageFontSize}`;
    if (peeking) { guideBox.style.fontSize = settings.pageFontSize + 'px'; const at = pacer.groupAt(pacer.index).start; renderPage(pageStart); if (at >= pageStart && at > pageEnd) pageStartFor(at); markPeek(); }
    clearTimeout(pageSaveTimer);
    pageSaveTimer = setTimeout(() => saveSettings({ pageFontSize: settings.pageFontSize }), 400);
  });
  let sizeSaveTimer;
  sizeRange.addEventListener('input', () => {
    const v = Number(sizeRange.value);
    if (mode === 'rsvp') {
      settings.fontSize = v;
      fitRsvpSize();
      pacer.show();
    } else {
      settings.guideFontSize = v;
      guideBox.style.fontSize = v + 'px';
      if (peeking) { const at = pacer.groupAt(pacer.index).start; renderPage(pageStart); if (at >= pageStart && at > pageEnd) pageStartFor(at); markPeek(); } else recenterGuide();
    }
    showSizeValue();
    clearTimeout(sizeSaveTimer);
    sizeSaveTimer = setTimeout(() => saveSettings(mode === 'rsvp' ? { fontSize: v } : { guideFontSize: v }), 400);
  });

  async function cycleWidth() {
    const cur = GUIDE_WIDTHS.indexOf(settings.guideWidth || 100);
    const next = GUIDE_WIDTHS[(cur + 1) % GUIDE_WIDTHS.length];
    settings.guideWidth = next;
    guideBox.style.setProperty('--gw', next + '%');
    recenterGuide();
    toast(next === 100 ? 'Column: full width' : `Column: ${next}% of the screen`, { ms: 1200 });
    await saveSettings({ guideWidth: next });
  }

  let backTo = null; // where you were before the last jump
  let landing = null; // where that jump took you
  function showJumpBack() {
    jumpBack.hidden = backTo == null;
    if (backTo != null) jumpBack.textContent = `↩ Back to where you were (${pctOf(backTo)})`;
  }
  // Move your place a long way, remembering where you were.
  function leap(i, from = pacer.index) {
    pacer.seek(i);
    updateContext();
    if (Math.abs(pacer.index - from) > 30) { backTo = from; landing = pacer.index; showJumpBack(); }
  }
  // Reading on well past the spot you jumped to: the way back is forgotten.
  function forgetJumpBack(i) {
    if (backTo != null && landing != null && Math.abs(i - landing) > 400) { backTo = null; landing = null; showJumpBack(); }
  }
  // 🔖 in the top bar: bookmark this spot in one tap (Undo in the message).
  async function quickBookmark() {
    const i = pacer.playing ? pacer.groupAt(pacer.index).start : pacer.index;
    if ((doc.bookmarks || []).some((m) => Math.abs(m.i - i) <= 3)) { toast('This spot is already bookmarked. See ☰ → Bookmarks.', { ms: 2500 }); return; }
    const mark = { i, at: Date.now() };
    doc.bookmarks = [...(doc.bookmarks || []), mark];
    await persist();
    toast(`Bookmarked (${pctOf(i)}). ☰ → Bookmarks lists them.`, {
      action: 'Undo', ms: 4000,
      onAction: async () => { doc.bookmarks = (doc.bookmarks || []).filter((m) => m !== mark); await persist(); },
    });
  }

  function chapterStep(dir) {
    const i = pacer.index;
    const chs = doc.chapters;
    let cur = 0;
    for (let k = 0; k < chs.length; k++) if (chs[k].wordIndex <= i) cur = k;
    // "Previous" goes to the start of this chapter first if we're more than a few words in.
    let target = dir > 0 ? cur + 1 : (i - chs[cur].wordIndex > 20 ? cur : cur - 1);
    if (target < 0) target = 0;
    if (target >= chs.length) { toast('This is the last chapter.', { ms: 1500 }); return; }
    leap(chs[target].wordIndex);
    toast(chs[target].title, { ms: 1200 });
  }

  // ----- Contents / Bookmarks / Search / Summary panel -----
  const pctOf = (i) => `${Math.round((i / Math.max(1, words.length - 1)) * 100)}%`;
  const chapterTitleAt = (i) => (hasChapters ? topChapters.findLast((c) => c.wordIndex <= i)?.title || '' : '');
  const snippet = (i, before = 0, n = 12) => words.slice(Math.max(0, i - before), i + n).map(shownWord).join(' ');
  let lastPanelTab = null;
  let lastSearch = '';
  async function showPanel(tab) {
    const was = pacer.playing;
    pacer.pause();
    const isArticle = docKind({ ...doc, wordCount: words.length }) === 'article';
    const tabs = [
      hasChapters && ['contents', 'Contents'],
      ['bookmarks', 'Bookmarks'],
      ['search', 'Search'],
      isArticle && ['summary', 'Summary'],
      figPlaces.length && ['pictures', 'Pictures'],
      ['about', 'About'],
      !isArticle && ['scans', 'Scans'],
    ].filter(Boolean);
    let current = tab || (tabs.some(([k]) => k === lastPanelTab) ? lastPanelTab : tabs[0][0]);
    const body = h('div', { class: 'panel-body' });
    const tabBtns = tabs.map(([k, label]) => {
      const b = h('button', { class: 'seg' }, label);
      b.addEventListener('click', () => { current = k; draw(); });
      b.dataset.k = k;
      return b;
    });
    const go = (i) => { leap(i); document.querySelector('.modal-backdrop')?.click(); };
    function draw() {
      lastPanelTab = current;
      tabBtns.forEach((b) => b.classList.toggle('selected', b.dataset.k === current));
      body.replaceChildren();
      if (current === 'contents') drawContents();
      else if (current === 'bookmarks') drawBookmarks();
      else if (current === 'search') drawSearch();
      else if (current === 'about') drawAbout();
      else if (current === 'pictures') drawPictures();
      else if (current === 'scans') drawScans(body, {
        doc, words,
        isOpen: () => current === 'scans' && body.isConnected,
        onSaveViews: (views) => { doc.scanViews = views; persist(); },
      });
      else drawSummary();
    }

    function drawContents() {
      const list = h('div', { class: 'chapter-list' });
      const here = pacer.index;
      let curTop = -1, curAny = -1;
      doc.chapters.forEach((c, k) => { if (c.wordIndex <= here) { curAny = k; if (!c.depth) curTop = k; } });
      // Group sub-sections under their chapter; the current chapter starts open.
      const groups = [];
      doc.chapters.forEach((c, k) => {
        if (!c.depth || !groups.length) groups.push({ k, c, subs: [] });
        else groups[groups.length - 1].subs.push({ k, c });
      });
      for (const g of groups) {
        const open = g.k === curTop || g.subs.some((x) => x.k === curAny);
        const row = h('div', { class: `chapter-row${g.k === curTop || g.k === curAny ? ' current' : ''}` },
          h('button', { class: 'chapter', onclick: () => go(g.c.wordIndex) },
            h('span', { class: 'ch-title' }, g.c.title), h('span', { class: 'ch-pct' }, pctOf(g.c.wordIndex))));
        const subBox = h('div', { class: 'chapter-subs', hidden: !open },
          g.subs.map((x) => h('button', { class: `chapter sub${x.k === curAny ? ' current' : ''}`, style: `margin-left:${(x.c.depth || 1) * 14}px`, onclick: () => go(x.c.wordIndex) },
            h('span', { class: 'ch-title' }, x.c.title), h('span', { class: 'ch-pct' }, pctOf(x.c.wordIndex)))));
        if (g.subs.length) {
          const tog = h('button', { class: 'ch-toggle', 'aria-label': 'Show sections' }, open ? '⌄' : '›');
          tog.addEventListener('click', () => { subBox.hidden = !subBox.hidden; tog.textContent = subBox.hidden ? '›' : '⌄'; });
          row.append(tog);
        }
        list.append(row, subBox);
      }
      body.append(list);
      requestAnimationFrame(() => list.querySelector('.chapter.sub.current, .chapter-row.current')?.scrollIntoView({ block: 'center' }));
    }

    function drawBookmarks() {
      const marks = (doc.bookmarks || []).slice().sort((a, b) => a.i - b.i);
      const addBtn = h('button', { class: 'btn primary' }, '＋ Bookmark this spot');
      addBtn.addEventListener('click', async () => {
        const i = pacer.index;
        doc.bookmarks = (doc.bookmarks || []).filter((m) => Math.abs(m.i - i) > 3);
        doc.bookmarks.push({ i, at: Date.now() });
        await persist();
        toast('Bookmarked.');
        draw();
      });
      body.append(addBtn);
      if (!marks.length) { body.append(h('p', { class: 'muted small' }, 'No bookmarks yet. Pause where you want one and tap the button above.')); return; }
      body.append(h('div', { class: 'chapter-list' }, marks.map((m) => {
        const del = h('button', { class: 'ch-toggle', 'aria-label': 'Delete bookmark' }, '✕');
        del.addEventListener('click', async () => { doc.bookmarks = doc.bookmarks.filter((x) => x !== m && !(x.i === m.i && x.at === m.at)); await persist(); draw(); });
        return h('div', { class: 'chapter-row' },
          h('button', { class: 'chapter', onclick: () => go(m.i) },
            h('span', { class: 'ch-title' }, h('span', { class: 'small muted' }, `${pctOf(m.i)}${chapterTitleAt(m.i) ? ` · ${chapterTitleAt(m.i)}` : ''}`), h('br'), `“${snippet(m.i)}…”`)),
          del);
      })));
    }

    function drawSearch() {
      const input = h('input', { class: 'input', type: 'search', placeholder: 'Find words in this text', value: lastSearch, autocapitalize: 'off' });
      const out = h('div', { class: 'chapter-list' });
      const note = h('p', { class: 'muted small' });
      const run = () => {
        const q = input.value.trim().toLowerCase();
        lastSearch = input.value;
        out.replaceChildren(); note.textContent = '';
        if (q.length < 2) return;
        const qWords = q.split(/\s+/);
        const clean = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}'’-]+/gu, '');
        const hits = [];
        for (let i = 0; i < words.length && hits.length < 200; i++) {
          if (!clean(words[i]).includes(clean(qWords[0]))) continue;
          let ok = true;
          for (let k = 1; k < qWords.length && ok; k++) ok = clean(words[i + k] || '').includes(clean(qWords[k]));
          if (ok) hits.push(i);
        }
        note.textContent = hits.length ? `${hits.length >= 200 ? '200+' : hits.length} found` : 'Not found.';
        out.append(...hits.map((i) => h('button', { class: 'chapter', onclick: () => go(i) },
          h('span', { class: 'ch-title' }, h('span', { class: 'small muted' }, `${pctOf(i)}${chapterTitleAt(i) ? ` · ${chapterTitleAt(i)}` : ''}`), h('br'),
            `…${snippet(i, 5, 0)} `, h('mark', {}, words.slice(i, i + qWords.length).join(' ')), ` ${snippet(i + qWords.length, 0, 6)}…`))));
      };
      let t;
      input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(run, 250); });
      body.append(input, note, out);
      run();
      setTimeout(() => input.focus(), 50);
    }

    // Every picture in the book: tap one to see it full screen, then "Go to this spot".
    function drawPictures() {
      const here = pacer.index;
      const grid = h('div', { class: 'pic-grid' });
      let cur = null;
      for (const [i, n] of figPlaces) {
        const f = figs[n] || {};
        const img = h('img', { alt: '', loading: 'lazy' });
        figureUrl(n).then((url) => { if (url) img.src = url; else img.replaceWith(h('span', { class: 'pic-missing' }, '🖼')); });
        const label = f.caption || f.alt || chapterTitleAt(i) || 'Picture';
        const tile = h('button', { class: `pic-tile${i <= here ? ' read' : ''}` }, img,
          h('span', { class: 'pic-cap' }, label),
          h('span', { class: 'pic-where muted' }, pctOf(i)));
        tile.addEventListener('click', () => openFigure(n, { onGo: () => go(i) }));
        if (i <= here) cur = tile;
        grid.append(tile);
      }
      body.append(h('p', { class: 'muted small' }, `${figPlaces.length} picture${figPlaces.length > 1 ? 's' : ''}. Tap one to see it, then "Go to this spot" to read from there.`), grid);
      // Scroll only the grid (not the whole panel) to the last picture you passed.
      requestAnimationFrame(() => { if (cur) grid.scrollTop = Math.max(0, cur.offsetTop - grid.offsetTop - grid.clientHeight / 3); });
    }

    // "About this book": the details the publisher put in the EPUB, plus what the app knows.
    function drawAbout() {
      const m = doc.meta || {};
      const rows = [];
      const row = (label, value) => { if (value) rows.push(h('div', { class: 'about-row' }, h('span', { class: 'about-k' }, label), h('span', { class: 'about-v' }, value))); };
      const langName = (code) => {
        try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch (_) { return code; }
      };
      const niceDate = (d) => {
        if (/^\d{4}-\d{2}-\d{2}/.test(d)) { const t = new Date(d.slice(0, 10) + 'T12:00:00'); if (!isNaN(t)) return t.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }); }
        return d;
      };
      if (m.titles && m.titles.length) row(m.titles.length > 1 ? 'Titles' : 'Title', m.titles.join(' · '));
      // People grouped by role: Author, Translator, Editor, Illustrator…
      const byRole = new Map();
      for (const p of m.people || []) { if (!byRole.has(p.role)) byRole.set(p.role, []); byRole.get(p.role).push(p.name); }
      for (const [role, names] of byRole) row(names.length > 1 && !/,/.test(role) ? `${role}s` : role, names.join('; '));
      row('Edition', m.edition);
      row('Series', m.series);
      row('Publisher', m.publisher);
      const dateLabel = (ev) => (!ev || /^(publication|issued|published)$/i.test(ev) ? 'Published'
        : /original/i.test(ev) ? 'First published' : /modif|revis/i.test(ev) ? 'Revised' : /creat/i.test(ev) ? 'Created' : `Date (${ev})`);
      for (const d of m.dates || []) row(dateLabel(d.event), niceDate(d.date));
      if (m.modified) row('Last revised', niceDate(m.modified));
      if (m.language && m.language.length) row('Language', m.language.map(langName).join(', '));
      row('Identifier', (m.identifiers || []).join('\n'));
      row('Source', m.source);
      row('Subjects', (m.subjects || []).join('; '));
      row('Rights', m.rights);
      const pics = figs.filter(Boolean).length;
      const appRows = [];
      const appRow = (label, value) => appRows.push(h('div', { class: 'about-row' }, h('span', { class: 'about-k' }, label), h('span', { class: 'about-v' }, value)));
      if (doc.source) appRow('From', doc.source);
      appRow('Added', new Date(doc.addedAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }));
      appRow('Length', `${withoutFigures(words).length.toLocaleString()} words`);
      if (doc.startAt) appRow('Starts at', `${chapterTitleAt(doc.startAt) || pctOf(doc.startAt)} (front matter skipped; it's in Contents)`);
      const picRow = pics ? h('span', { class: 'about-v' }, `${pics}`) : null;
      if (pics) appRows.push(h('div', { class: 'about-row' }, h('span', { class: 'about-k' }, 'Pictures'), picRow));
      body.append(
        rows.length ? h('div', { class: 'about' }, rows) : h('p', { class: 'muted small' }, doc.meta ? 'This book carries no publisher details.' : 'No publisher details for this item. Books opened from an EPUB file (version 1.30 on) show them here.'),
        m.description ? h('p', { class: 'small about-desc' }, m.description) : '',
        h('h3', { class: 'about-h' }, 'In this app'),
        h('div', { class: 'about' }, appRows));
      // Picture storage, worked out from the saved images.
      if (pics) {
        (async () => {
          try {
            const keys = await db.imageKeys(docId);
            let bytes = 0;
            for (const k of keys) { const r = await db.get('images', k); bytes += r?.data?.byteLength || 0; }
            picRow.textContent = keys.length ? `${pics} (${(bytes / 1048576).toFixed(1)} MB on this phone)` : `${pics} (not on this phone; open the EPUB again to get them)`;
          } catch (_) { /* leave the count */ }
        })();
      }
    }

    function drawSummary() {
      const box = h('div', { class: 'summary' });
      const model = chosenModel(settings);
      const show = (s) => {
        box.replaceChildren(h('p', {}, s.summary),
          s.points.length ? h('ul', { class: 'small steps' }, s.points.map((pt) => h('li', {}, pt))) : '',
          h('p', { class: 'muted small' }, `By ${modelInfo(s.model).name}${s.cost ? `, cost about ${money(s.cost)}` : ''}. `,
            h('a', { href: '#', onclick: (e) => { e.preventDefault(); ask(); } }, 'Redo')));
      };
      const ask = async () => {
        box.replaceChildren(h('p', { class: 'muted' }, `Claude is reading the article… (${modelInfo(model).name})`));
        try {
          const passage = withoutFigures(words).slice(-40000).join(' ');
          doc.summary = await summarize({ passage, title: doc.title, model });
          await persist();
          if (current === 'summary') show(doc.summary);
        } catch (e) {
          box.replaceChildren(h('p', {}, e.message), h('p', { class: 'small' }, h('a', { href: '#/settings?focus=ai' }, 'Settings → Smart questions')));
        }
      };
      if (doc.summary) show(doc.summary);
      else {
        const est = estimateSummaryCost(words.length, model);
        box.append(h('p', { class: 'small' }, 'Claude reads the whole article and gives you a short summary and the key points. Handy before reading, to know what to look for, or after, to check what you took in.'),
          h('button', { class: 'btn primary', onclick: ask }, `Summarize with Claude${est != null ? ` (about ${money(est)})` : ''}`),
          settings.inboxConnected ? '' : h('p', { class: 'muted small' }, 'Needs the Safari inbox and a Claude key. See Settings → Smart questions.'));
      }
      body.append(box);
    }

    draw();
    const settingsLink = h('a', { class: 'btn panel-settings', href: `#/settings?back=${mode === 'guide' ? 'guide' : 'read'}/${docId}` }, '⚙ Settings');
    settingsLink.addEventListener('click', () => document.querySelector('.modal-backdrop')?.remove());
    const delLink = h('button', { class: 'btn panel-delete' }, '🗑 Delete');
    delLink.addEventListener('click', async () => {
      document.querySelector('.modal-backdrop')?.remove();
      const ok = await modal({
        title: 'Delete this item?',
        body: `"${doc.title}" will be removed from the Library. You can undo for 10 seconds. Reading stats are kept.`,
        buttons: [{ label: 'Keep it', value: false, primary: true }, { label: 'Delete', value: true, danger: true }],
      });
      if (ok) await deleteHere();
    });
    const shown = modal({ title: doc.title, body: h('div', { class: 'panel' }, h('div', { class: 'panel-top' }, settingsLink, delLink), tabs.length > 1 ? h('div', { class: 'segs' }, tabBtns) : '', body), buttons: [{ label: 'Close', value: null }] });
    await shown;
    if (was) pacer.play();
  }

  // ----- comprehension checks while reading -----
  function chapterIndexAt(i) {
    let c = 0;
    doc.chapters.forEach((ch, k) => { if (ch.wordIndex <= i) c = k; });
    return c;
  }
  // ----- eye breaks (20-20-20) -----
  // Playing time is counted across items in localStorage; a pause of 3+ minutes starts over.
  const EYE_KEY = 'speed-reader-eye';
  let eyeCarry = 0, eyeMark = 0, eyeOpen = false;
  function eyeLoad() { try { return JSON.parse(localStorage.getItem(EYE_KEY)) || { ms: 0, at: 0 }; } catch { return { ms: 0, at: 0 }; } }
  function eyeSave(ms) { try { localStorage.setItem(EYE_KEY, JSON.stringify({ ms, at: Date.now() })); } catch { /* private mode */ } }
  function eyeState(playing) {
    if (!pacer) return;
    if (playing) {
      const saved = eyeLoad();
      eyeCarry = Date.now() - saved.at < 3 * 60000 ? saved.ms : 0;
      eyeMark = pacer.totalActiveMs();
    } else {
      eyeCarry += pacer.totalActiveMs() - eyeMark; // fold in the run that just ended
      eyeMark = pacer.totalActiveMs();
      eyeSave(eyeCarry);
    }
  }
  function watchEyes() {
    if (!settings.eyeRest || eyeOpen) return;
    const ms = eyeCarry + pacer.totalActiveMs() - eyeMark;
    if (ms < (settings.eyeRestMin || 20) * 60000) return;
    setTimeout(eyeBreak, 0);
  }
  function eyeBreak() {
    if (eyeOpen) return;
    eyeOpen = true;
    pacer.pause();
    eyeCarry = 0; eyeMark = pacer.totalActiveMs(); eyeSave(0);
    let left = 20;
    const count = h('div', { class: 'eye-count' }, String(left));
    const btn = h('button', { class: 'btn' }, 'Skip');
    const box = h('div', { class: 'eye-rest', role: 'dialog', 'aria-label': 'Eye break' },
      h('div', { class: 'eye-title' }, 'Rest your eyes'),
      h('ol', { class: 'eye-steps' },
        h('li', {}, 'Look at something about 20 feet away.'),
        h('li', {}, 'Blink slowly a few times.'),
        h('li', {}, 'Roll your eyes gently, one way, then the other.')),
      count, btn);
    const tick = setInterval(() => {
      left--;
      count.textContent = left > 0 ? String(left) : 'Done';
      if (left <= 0) { clearInterval(tick); btn.textContent = 'Resume reading'; btn.classList.add('primary'); }
    }, 1000);
    const close = () => { clearInterval(tick); box.remove(); eyeOpen = false; pacer.play(); };
    btn.addEventListener('click', (e) => { e.stopPropagation(); close(); });
    box.addEventListener('pointerup', (e) => e.stopPropagation());
    box.addEventListener('click', (e) => e.stopPropagation());
    document.body.append(box);
  }

  // Books: when reading runs into a new chapter, pause and offer a check on the one just finished.
  function watchChapterEnd(start) {
    if (!settings.chapterCheck || !hasChapters) return;
    if (start <= lastShown || start - lastShown > 12) return; // only normal reading, not jumps
    const k = doc.chapters.findIndex((ch) => ch.wordIndex > lastShown && ch.wordIndex <= start);
    if (k <= 0) return;
    const prev = doc.chapters[k - 1];
    if (doc.chapters[k].wordIndex - prev.wordIndex < 150) return; // skip tiny sections
    setTimeout(async () => {
      pacer.pause();
      pacer.seek(doc.chapters[k].wordIndex);
      updateContext();
      const choice = await modal({
        title: `End of ${prev.title}`,
        body: 'Check how much you took in before going on?',
        buttons: [
          { label: 'Check this chapter', value: 'chapter', primary: true },
          { label: 'Choose another range…', value: 'other' },
          { label: 'Keep reading', value: 'go' },
        ],
      });
      if (choice === 'chapter') goCheck(prev.wordIndex, doc.chapters[k].wordIndex - 1, prev.title);
      else if (choice === 'other') openCheck();
      else if (choice === 'go') pacer.play();
    }, 0);
  }

  function goCheck(from, to, label) {
    persist();
    const q = new URLSearchParams({ from: String(from), to: String(to), label, back: mode === 'rsvp' ? 'read' : 'guide' });
    navigate(`#/quiz/${docId}?${q}`);
  }

  async function openCheck() {
    pacer.pause();
    const pos = pacer.index;
    const opts = [];
    const fmt = (n) => `${n.toLocaleString()} words`;
    const last = doc.lastCheckIndex;
    if (last != null && last >= 0 && pos - last > 60) opts.push({ label: `Since your last check (${fmt(pos - last)})`, from: last + 1, to: pos, tag: 'Since last check' });
    if (hasChapters) {
      const c = chapterIndexAt(pos);
      const ch = doc.chapters[c];
      if (c > 0 && pos - ch.wordIndex < 150) {
        const prev = doc.chapters[c - 1];
        opts.push({ label: `${prev.title}, just finished (${fmt(ch.wordIndex - prev.wordIndex)})`, from: prev.wordIndex, to: ch.wordIndex - 1, tag: prev.title });
      }
      if (pos - ch.wordIndex > 60) opts.push({ label: `This chapter so far (${fmt(pos - ch.wordIndex)})`, from: ch.wordIndex, to: pos, tag: `${ch.title} (so far)` });
    }
    for (const n of [500, 1000, 2000, 5000, 10000]) {
      if (pos >= n) opts.push({ label: `Last ${fmt(n)}`, from: pos - n + 1, to: pos, tag: `Last ${fmt(n)}` });
    }
    if (pos > 60 && pos < 10000) opts.push({ label: `Everything so far (${fmt(pos + 1)})`, from: 0, to: pos, tag: 'From the start' });
    if (!opts.length) { toast('Read a little more first: a check needs at least a few sentences.', { ms: 2500 }); return; }
    const choice = await modal({
      title: 'Check your understanding',
      body: h('p', { class: 'muted small' }, 'How far back should the questions go?'),
      buttons: [...opts.map((o, k) => ({ label: o.label, value: k, primary: k === 0 })), { label: 'Cancel', value: null }],
    });
    if (choice === null || choice === undefined) return;
    const o = opts[choice];
    goCheck(o.from, o.to, o.tag);
  }

  // Delete this item and go to the Library; the message there offers Undo for 10 seconds.
  async function deleteHere() {
    await persist(); // save your place so Undo brings it back
    deleted = true;
    pacer.pause();
    await deleteDocWithUndo(docId, { onDone: () => navigate('#/'), onUndo: () => navigate('#/') });
  }

  async function finished() {
    doc.finishedAt = Date.now();
    doc.position = words.length - 1;
    await persist();
    const s = await getSettings();
    if (!s.quizAfterFinish) { toast('Finished!'); return; }
    const answer = await modal({
      title: 'Finished!',
      body: 'Want a quick comprehension check? It takes about a minute.',
      buttons: [{ label: 'Not now', value: false }, { label: 'Check me', value: true, primary: true }],
    });
    if (answer) navigate(`#/quiz/${docId}?from=${session.startIndex}&to=${words.length - 1}&label=${encodeURIComponent('Finished')}`);
  }

  // Cleanup when leaving the screen.
  return async () => {
    clearInterval(autosave);
    document.querySelectorAll('.eye-rest').forEach((x) => x.remove());
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onHidden);
    window.removeEventListener('resize', onResize);
    pageResize.disconnect();
    document.body.classList.remove('reading');
    pacer.destroy();
    document.querySelectorAll('.fig-viewer').forEach((x) => x.remove());
    for (const url of figUrls.values()) if (url) URL.revokeObjectURL(url);
    await persist();
  };
}
