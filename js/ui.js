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
  chunk: 1,
  smartPauses: true,
  fontSize: 44, // RSVP word size in px
  guideFontSize: 20,
  guideChunk: 3,
  theme: 'dark',
  skipWords: 10,
  quizAfterFinish: true,
};

let settingsCache = null;
export async function getSettings() {
  if (!settingsCache) settingsCache = { ...DEFAULT_SETTINGS, ...(await db.getKV('settings', {})) };
  return settingsCache;
}
export async function saveSettings(patch) {
  const s = await getSettings();
  Object.assign(s, patch);
  await db.setKV('settings', { ...s });
  applyTheme(s);
  return s;
}
export function applyTheme(s) {
  document.documentElement.dataset.theme = s.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = { dark: '#111111', light: '#ffffff', sepia: '#f4ecd8' }[s.theme] || '#111111';
}
