// Reading screen: RSVP mode and Guide mode share one engine (Pacer).
import { db, uid } from './db.js';
import { tokenize, sentenceStart, formatDuration } from './text.js';
import { Pacer, splitForDisplay } from './rsvp.js';
import { h, modal, toast, getSettings, saveSettings } from './ui.js';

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

  // ----- session tracking -----
  const session = {
    id: uid(), docId, start: Date.now(), end: Date.now(), words: 0, activeMs: 0,
    wpmSetting: settings.wpm, mode, startIndex: doc.position || 0,
  };
  let carriedWords = 0;
  let carriedMs = 0;
  let pacer = null;

  async function persist() {
    if (!pacer) return;
    doc.position = pacer.index;
    doc.lastReadAt = Date.now();
    await db.put('docs', doc);
    session.words = carriedWords + pacer.wordsAdvanced;
    session.activeMs = carriedMs + pacer.totalActiveMs();
    session.end = Date.now();
    session.wpmSetting = settings.wpm;
    session.mode = mode;
    if (session.words > 0 && session.activeMs > 1500) await db.put('sessions', session);
  }

  // ----- layout -----
  const playBtn = h('button', { class: 'ctl play', 'aria-label': 'Play' }, '▶');
  const progress = h('input', { type: 'range', min: 0, max: words.length - 1, value: doc.position || 0, class: 'progress', 'aria-label': 'Position' });
  const progressLabel = h('div', { class: 'progress-label' });
  const wpmLabel = h('span', { class: 'wpm-value' });
  const chunkSel = h('select', { 'aria-label': 'Words at a time' },
    [1, 2, 3, 4, 5].map((n) => h('option', { value: n }, `${n} word${n > 1 ? 's' : ''}`)));
  const modeBtn = h('button', { class: 'chip' });
  const hasChapters = !!(doc.chapters && doc.chapters.length > 1);
  const GUIDE_WIDTHS = [100, 85, 70, 55];
  // Three remembered speeds. Each item keeps its own choice; books start on "Book", articles on "Easy".
  const PACES = [['easy', 'Easy'], ['book', 'Book'], ['dense', 'Dense']];
  const paces = settings.paces || { easy: settings.wpm + 50, book: settings.wpm, dense: Math.max(100, settings.wpm - 75) };
  let pace = doc.pace || (hasChapters || words.length > 15000 ? 'book' : 'easy');
  settings.wpm = paces[pace];
  const paceSel = h('select', { 'aria-label': 'Speed preset' }, PACES.map(([v, l]) => h('option', { value: v }, l)));
  paceSel.value = pace;
  const widthBtn = h('button', { class: 'chip', 'aria-label': 'Column width', onclick: () => cycleWidth() }, '↔');
  const stage = h('div', { class: 'stage' });

  const top = h('header', { class: 'reader-top' },
    h('a', { href: '#/', class: 'back', 'aria-label': 'Back to library' }, '‹'),
    h('div', { class: 'reader-title' }, doc.title),
    widthBtn,
    modeBtn,
    hasChapters ? h('button', { class: 'chip', onclick: showChapters, 'aria-label': 'Chapters' }, '☰') : null);

  const controls = h('footer', { class: 'reader-bottom' },
    progress,
    hasChapters
      ? h('div', { class: 'chapter-nav' },
        h('button', { class: 'ctl tiny', onclick: () => chapterStep(-1), 'aria-label': 'Previous chapter' }, '⏮'),
        progressLabel,
        h('button', { class: 'ctl tiny', onclick: () => chapterStep(1), 'aria-label': 'Next chapter' }, '⏭'))
      : progressLabel,
    h('div', { class: 'row controls' },
      h('button', { class: 'ctl', onclick: () => backSentence(), 'aria-label': 'Back to start of sentence' }, '⟲'),
      h('button', { class: 'ctl', onclick: () => jump(-settings.skipWords), 'aria-label': 'Back' }, '«'),
      playBtn,
      h('button', { class: 'ctl', onclick: () => jump(settings.skipWords), 'aria-label': 'Forward' }, '»')),
    h('div', { class: 'row speed' },
      h('div', { class: 'speed-group' },
        h('button', { class: 'ctl small', onclick: () => changeWpm(-25), 'aria-label': 'Slower' }, '−'),
        wpmLabel,
        h('button', { class: 'ctl small', onclick: () => changeWpm(25), 'aria-label': 'Faster' }, '+')),
      h('div', { class: 'speed-group' }, paceSel, chunkSel)));

  const wrap = h('div', { class: `reader mode-${mode}` }, top, stage, controls);
  root.append(wrap);
  document.body.classList.add('reading');

  // ----- RSVP stage -----
  const left = h('span', { class: 'w-left' });
  const focal = h('span', { class: 'w-focal' });
  const right = h('span', { class: 'w-right' });
  const wordBox = h('div', { class: 'word' }, left, focal, right);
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

  function showGuide(g) {
    if (g.start < guideRange[0] || g.next - 1 > guideRange[1]) renderGuideWindow(g.start);
    for (const s of highlighted) s.classList.remove('hl');
    highlighted = [];
    for (let k = g.start; k < g.next; k++) {
      const s = guideBox.querySelector(`span[data-i="${k}"]`);
      if (s) { s.classList.add('hl'); highlighted.push(s); }
    }
    const first = highlighted[0];
    if (first) {
      const box = guideBox.getBoundingClientRect();
      const r = first.getBoundingClientRect();
      const rel = r.top - box.top;
      if (rel < box.height * 0.15 || rel > box.height * 0.55) {
        guideBox.scrollTo({ top: guideBox.scrollTop + rel - box.height * 0.3, behavior: pacer?.playing ? 'smooth' : 'auto' });
      }
    }
  }

  // ----- stable RSVP text size -----
  // Pick one size per reading session that fits nearly every word group, so the text
  // doesn't change size from word to word. Only a rare extra-long group is shrunk.
  const measureCtx = document.createElement('canvas').getContext('2d');
  let rsvpSize = settings.fontSize;
  function fontAt(px) { return `${px}px ${getComputedStyle(wordBox).fontFamily}`; }
  function halfWidthNeeded(parts) {
    const f = measureCtx.measureText(parts.focal).width / 2;
    return Math.max(measureCtx.measureText(parts.left).width, measureCtx.measureText(parts.right).width) + f;
  }
  function fitRsvpSize() {
    const half = wordBox.clientWidth / 2 - 4;
    rsvpSize = settings.fontSize;
    if (half <= 0) return;
    measureCtx.font = fontAt(settings.fontSize);
    const need = [];
    const step = Math.max(1, Math.floor(words.length / 3000));
    for (let i = 0; i < words.length; i += step) {
      const g = pacer ? pacer.groupAt(i) : { words: [words[i]] };
      need.push(halfWidthNeeded(splitForDisplay(g.words)));
    }
    need.sort((a, b) => a - b);
    const p98 = need[Math.floor(need.length * 0.98)] || 0;
    if (p98 > half) rsvpSize = Math.max(18, Math.floor(settings.fontSize * (half / p98)));
    wordBox.style.fontSize = rsvpSize + 'px';
  }

  function showRsvp(g) {
    const parts = splitForDisplay(g.words);
    left.textContent = parts.left;
    focal.textContent = parts.focal;
    right.textContent = parts.right;
    let size = rsvpSize;
    const half = wordBox.clientWidth / 2 - 4;
    measureCtx.font = fontAt(size);
    const need = halfWidthNeeded(parts);
    if (half > 0 && need > half) size = Math.max(14, Math.floor(size * (half / need)));
    wordBox.style.fontSize = size + 'px';
  }

  function updateContext() {
    if (mode !== 'rsvp') return;
    if (pacer.playing) { context.hidden = true; return; }
    const i = pacer.index;
    const a = sentenceStart(words, i);
    let b = i;
    while (b < words.length - 1 && !/[.!?…]["'’”)\]]*$/.test(words[b]) && b - a < 60) b++;
    context.replaceChildren(...words.slice(a, b + 1).flatMap((w, k) => {
      const s = h('span', { class: a + k === i ? 'cur' : '' }, w);
      return [s, ' '];
    }));
    context.hidden = false;
  }

  function updateProgress() {
    const i = pacer.index;
    progress.value = i;
    const pct = Math.round((i / Math.max(1, words.length - 1)) * 100);
    const left = ((words.length - i) / settings.wpm) * 60000;
    let chapter = '';
    if (doc.chapters && doc.chapters.length > 1) {
      const c = [...doc.chapters].reverse().find((ch) => ch.wordIndex <= i);
      if (c) chapter = ` · ${c.title}`;
    }
    progressLabel.textContent = `${pct}% · ${formatDuration(left)} left${chapter}`;
  }

  function buildStage() {
    stage.replaceChildren();
    if (mode === 'rsvp') {
      stage.append(h('div', { class: 'rsvp' }, h('div', { class: 'tick top' }), wordBox, h('div', { class: 'tick bottom' })), context, hint);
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
    chunkSel.value = String(mode === 'rsvp' ? settings.chunk : settings.guideChunk);
    wpmLabel.textContent = `${settings.wpm} wpm`;
  }

  function makePacer(index) {
    const modeSettings = {
      get wpm() { return settings.wpm; },
      get chunk() { return mode === 'rsvp' ? settings.chunk : settings.guideChunk; },
      get smartPauses() { return settings.smartPauses; },
    };
    pacer = new Pacer({
      words, paraEnd, index, settings: modeSettings,
      onShow: (g) => {
        if (mode === 'rsvp') showRsvp(g); else showGuide(g);
        if (pacer) updateProgress();
      },
      onStateChange: (playing) => {
        playBtn.textContent = playing ? '❚❚' : '▶';
        playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
        wrap.classList.toggle('playing', playing);
        hint.hidden = true;
        updateContext();
        if (!playing) persist();
      },
      onEnd: finished,
    });
    if (mode === 'rsvp') fitRsvpSize();
    pacer.show();
    updateProgress();
    updateContext();
  }

  buildStage();
  makePacer(doc.position || 0);
  if ((doc.position || 0) > 0) hint.textContent = 'Tap to continue where you left off';

  // ----- actions -----
  function jump(n) { pacer.seek(pacer.index + n); updateContext(); }
  function backSentence() {
    const s = sentenceStart(words, pacer.index);
    pacer.seek(s === pacer.index ? sentenceStart(words, Math.max(0, s - 1)) : s);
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
    if (mode === 'rsvp') fitRsvpSize();
    pacer.seek(pacer.index);
  });
  progress.addEventListener('input', () => { pacer.seek(Number(progress.value)); updateContext(); });
  playBtn.addEventListener('click', () => pacer.toggle());
  modeBtn.addEventListener('click', async () => {
    const i = pacer.index;
    const was = pacer.playing;
    pacer.destroy();
    carriedWords += pacer.wordsAdvanced;
    carriedMs += pacer.totalActiveMs();
    mode = mode === 'rsvp' ? 'guide' : 'rsvp';
    doc.lastMode = mode;
    history.replaceState(null, '', `#/${mode === 'rsvp' ? 'read' : 'guide'}/${docId}`);
    buildStage();
    makePacer(i);
    if (was) pacer.play();
  });

  stage.addEventListener('click', (e) => {
    const span = e.target.closest && e.target.closest('.guide-text span[data-i]');
    if (mode === 'guide' && span && !pacer.playing) { pacer.seek(Number(span.dataset.i)); return; }
    if (mode === 'rsvp' && e.target.closest('.context span') && !pacer.playing) {
      const spans = [...context.querySelectorAll('span')];
      const k = spans.indexOf(e.target.closest('span'));
      const a = sentenceStart(words, pacer.index);
      if (k >= 0) { pacer.seek(a + k); updateContext(); }
      return;
    }
    pacer.toggle();
  });

  function onKey(e) {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.key === ' ') { e.preventDefault(); pacer.toggle(); }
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

  async function cycleWidth() {
    const cur = GUIDE_WIDTHS.indexOf(settings.guideWidth || 100);
    const next = GUIDE_WIDTHS[(cur + 1) % GUIDE_WIDTHS.length];
    settings.guideWidth = next;
    guideBox.style.setProperty('--gw', next + '%');
    const first = highlighted[0];
    if (first) first.scrollIntoView({ block: 'center' });
    toast(next === 100 ? 'Column: full width' : `Column: ${next}% of the screen`, { ms: 1200 });
    await saveSettings({ guideWidth: next });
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
    pacer.seek(chs[target].wordIndex);
    updateContext();
    toast(chs[target].title, { ms: 1200 });
  }

  async function showChapters() {
    const was = pacer.playing;
    pacer.pause();
    let cur = 0;
    doc.chapters.forEach((c, k) => { if (c.wordIndex <= pacer.index) cur = k; });
    const list = h('div', { class: 'chapter-list' }, doc.chapters.map((c, k) =>
      h('button', { class: k === cur ? 'chapter current' : 'chapter', onclick: () => { pacer.seek(c.wordIndex); updateContext(); document.querySelector('.modal-backdrop')?.click(); } },
        c.title)));
    const shown = modal({ title: 'Jump to chapter', body: list, buttons: [{ label: 'Cancel', value: null }] });
    list.children[cur]?.scrollIntoView({ block: 'center' });
    await shown;
    if (was) pacer.play();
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
    if (answer) navigate(`#/quiz/${docId}?from=${session.startIndex}&to=${words.length - 1}`);
  }

  // Cleanup when leaving the screen.
  return async () => {
    clearInterval(autosave);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onHidden);
    window.removeEventListener('resize', onResize);
    document.body.classList.remove('reading');
    pacer.destroy();
    await persist();
  };
}
