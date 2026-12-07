// Small UI helpers: element builder, toast, modal dialogs, settings.
import { db } from './db.js';

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

let toastTimer;
export function toast(msg, { action, onAction, ms = 3500 } = {}) {
  const el = document.getElementById('toast');
  el.innerHTML = '';
  el.append(h('span', {}, msg));
  if (action) el.append(h('button', { class: 'link', onclick: () => { el.hidden = true; onAction(); } }, action));
  el.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// Modal with buttons. Resolves to the value of the button pressed (or null if dismissed).
export function modal({ title, body, buttons = [{ label: 'OK', value: true, primary: true }] }) {
  return new Promise((resolve) => {
    const backdrop = h('div', { class: 'modal-backdrop' });
    const close = (v) => { backdrop.remove(); resolve(v); };
    const box = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
      title ? h('h2', {}, title) : null,
      typeof body === 'string' ? h('p', {}, body) : body,
      h('div', { class: 'modal-buttons' },
        buttons.map((b) => h('button', {
          class: b.primary ? 'btn primary' : b.danger ? 'btn danger' : 'btn',
          onclick: () => close(typeof b.value === 'function' ? b.value() : b.value),
        }, b.label))));
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(null); });
    backdrop.append(box);
    document.body.append(backdrop);
    box.querySelector('button.primary, button')?.focus();
  });
}

export const DEFAULT_SETTINGS = {
  wpm: 300,
  chunk: 1, // 0 = Auto width
  autoWidth: 60, // Auto width: % of the screen each flash fills
  smartPauses: true,
  nameGroups: true, // RSVP: show a full name ("Mr. Darcy") as its own group
  nameLingerPct: 75, // extra time for a new name, % (75 = 1.75x)
  nameLinger: true,
  numberLinger: true, // pause on every number (longer for longer numbers); keep it with its unit
  numberLingerPct: 50,
  compactNumbers: true, // RSVP: 1,250,000 → 1.25M // RSVP: show a name longer the first time it appears in a book
  fontSize: 44, // RSVP word size in px
  guideFontSize: 20,
  pageFontSize: 16, // RSVP paused-page text size
  guideChunk: 3,
  guideHighlight: 'box', // Guide: 'box' behind the words, or 'bright' words on a dimmed page
  guideDim: 35, // 'bright': brightness of the rest of the page, %
  guideWidth: 100, // guide-mode column width, % of screen
  theme: 'dark',
  skipWords: 10,
  quizAfterFinish: true,
  chapterCheck: false, // books: pause at each chapter end and offer a check
  pausePage: false, // RSVP: show the page around your place while paused
  chunkCenter: true, // RSVP with Auto or 2+ words: center each whole flash on screen
  rsvpCenter: false, // RSVP: fixed red letter placed so a typical flash is centered (else 35%)
  readFont: 'georgia', // reading font (see READ_FONTS)
  boldText: false, // bold reading text in RSVP and Guide
  rsvpRed: true, // RSVP: color the focus letter
  rsvpTicks: true, // RSVP: small guide marks above and below it
  aiQuiz: false, // Smart questions (Claude) by default
  aiModel: 'claude-haiku-5-5', // or 'claude-sonnet-5-5', or 'custom' (aiModelCustom)
  aiModelCustom: '',
  aiSpent: 0, // estimated dollars spent on Smart questions, this phone
};

// Settings are saved twice: in localStorage (instant, survives the app being closed
// right after a change) and in the database (included in backups).
const LS_KEY = 'speed-reader-settings';
function readLocal() {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; } catch (_) { return {}; }
}
let settingsPromise = null;
export function getSettings() {
  if (!settingsPromise) {
    settingsPromise = (async () => {
      let stored = {};
      try { stored = (await db.getKV('settings', {})) || {}; } catch (e) { console.warn('Settings read failed', e); }
      const local = readLocal();
      // Whichever copy was saved last wins.
      const newest = (local.savedAt || 0) >= (stored.savedAt || 0) ? { ...stored, ...local } : { ...local, ...stored };
      return { ...DEFAULT_SETTINGS, ...newest };
    })();
  }
  return settingsPromise;
}
// Easy / Book / Dense speeds. Before they existed there was one speed, so start from it.
export function getPaces(s) {
  return s.paces || { easy: s.wpm + 50, book: s.wpm, dense: Math.max(100, s.wpm - 75) };
}

export async function saveSettings(patch) {
  const s = await getSettings();
  Object.assign(s, patch, { savedAt: Date.now() });
  try { localStorage.setItem(LS_KEY, JSON.stringify(s)); } catch (_) { /* storage full or blocked */ }
  applyTheme(s);
  try {
    await db.setKV('settings', { ...s });
  } catch (e) {
    console.warn('Settings save failed', e);
    toast('Could not save that setting. Close and reopen the app, then try again.');
  }
  return s;
}
export function applyTheme(s) {
  document.documentElement.dataset.theme = s.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = { dark: '#111111', light: '#ffffff', sepia: '#f4ecd8' }[s.theme] || '#111111';
}

// Reading fonts: all built into iPhone, iPad and Mac, so nothing is downloaded.
export const READ_FONTS = [
  ['georgia', 'Georgia', 'Georgia, "Iowan Old Style", "Times New Roman", serif'],
  ['iowan', 'Iowan (book)', '"Iowan Old Style", Palatino, Georgia, serif'],
  ['newyork', 'New York', 'ui-serif, "New York", Georgia, serif'],
  ['sf', 'San Francisco (plain)', '-apple-system, system-ui, "Segoe UI", Roboto, sans-serif'],
  ['rounded', 'Rounded', 'ui-rounded, "SF Pro Rounded", system-ui, sans-serif'],
  ['avenir', 'Avenir', '"Avenir Next", Avenir, "Segoe UI", sans-serif'],
  ['verdana', 'Verdana (wide)', 'Verdana, Tahoma, sans-serif'],
];
export function readFontStack(key) { return (READ_FONTS.find(([k]) => k === key) || READ_FONTS[0])[2]; }

// Delete a library item, with an Undo button for 10 seconds. Undo puts back the whole saved
// item: place, bookmarks, names seen. Reading stats are never deleted.
export async function deleteDocWithUndo(id, { onDone, onUndo } = {}) {
  const full = await db.get('docs', id);
  if (!full) return;
  await db.del('docs', id);
  if (onDone) onDone();
  toast(`Deleted "${full.title.length > 40 ? full.title.slice(0, 38) + '…' : full.title}".`, {
    action: 'Undo', ms: 10000,
    onAction: async () => { await db.put('docs', full); toast('Restored.', { ms: 1500 }); if (onUndo) onUndo(); },
  });
}
