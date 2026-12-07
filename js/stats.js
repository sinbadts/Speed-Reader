// Stats screen: totals, streak, reading speed over time, comprehension results.
import { db } from './db.js';
import { h } from './ui.js';
import { formatDuration, escapeHtml } from './text.js';

function dayKey(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function summarize(sessions) {
  const valid = sessions.filter((s) => s.words > 0 && s.activeMs > 1500);
  const totalWords = valid.reduce((n, s) => n + s.words, 0);
  const totalMs = valid.reduce((n, s) => n + s.activeMs, 0);
  const byDay = new Map();
  for (const s of valid) {
    const k = dayKey(s.start);
    const d = byDay.get(k) || { day: k, words: 0, ms: 0 };
    d.words += s.words;
    d.ms += s.activeMs;
    byDay.set(k, d);
  }
  const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  for (const d of days) d.wpm = Math.round(d.words / (d.ms / 60000));
  // Streak: consecutive days up to today (or yesterday).
  let streak = 0;
  const cursor = new Date();
  if (!byDay.has(dayKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  while (byDay.has(dayKey(cursor))) { streak++; cursor.setDate(cursor.getDate() - 1); }
  const today = byDay.get(dayKey(Date.now()));
  return {
    totalWords, totalMs,
    avgWpm: totalMs ? Math.round(totalWords / (totalMs / 60000)) : 0,
    todayWords: today ? today.words : 0,
    streak, days,
  };
}

// Effective rate for each scored check: the reading speed measured over the words the check
// covered, times the share of questions right. Only checks actually taken and scored count.
export function effectiveChecks(quizzes, sessions) {
  const out = [];
  for (const q of quizzes) {
    if (!(q.total > 0) || q.from == null || q.to == null) continue;
    // Only reading done since the previous check of the same item (any kind) counts.
    const prevAt = Math.max(0, ...quizzes.filter((o) => o.docId === q.docId && o.at < q.at).map((o) => o.at));
    let w = 0, ms = 0;
    for (const s of sessions) {
      if (s.docId !== q.docId || s.start > q.at || s.end <= prevAt || !(s.words > 0) || !(s.activeMs > 1500)) continue;
      const a = s.startIndex ?? 0;
      const b = s.endIndex ?? a + s.words;
      const overlap = Math.min(b, q.to) - Math.max(a, q.from);
      if (overlap <= 0) continue;
      const frac = Math.min(1, overlap / Math.max(1, b - a));
      w += s.words * frac;
      ms += s.activeMs * frac;
    }
    let wpm = 0, measured = false;
    if (ms > 5000 && w > 0) { wpm = Math.round(w / (ms / 60000)); measured = true; } else if (q.wpm) wpm = q.wpm;
    if (!wpm) continue;
    const pct = q.score / q.total;
    out.push({ q, wpm, measured, pct, eff: Math.round(wpm * pct), kind: q.mode === 'ai' ? 'Smart' : 'Quick' });
  }
  return out.sort((a, b) => a.q.at - b.q.at);
}

// Single-series line chart of reading speed per day, with tap/hover tooltip.
function speedChart(days, opts = {}) {
  const W = 340, H = 170, PL = 40, PR = 12, PT = 12, PB = 26;
  const data = days.slice(-30);
  const max = Math.max(...data.map((d) => d.wpm)) * 1.1;
  const min = Math.max(0, Math.min(...data.map((d) => d.wpm)) * 0.8);
  const span = Math.max(1, max - min);
  const x = (i) => PL + (data.length === 1 ? (W - PL - PR) / 2 : (i * (W - PL - PR)) / (data.length - 1));
  const y = (v) => PT + (H - PT - PB) * (1 - (v - min) / span);
  const ticks = [min, min + span / 2, max].map((v) => Math.round(v / 10) * 10);
  const fmt = (k) => { const [, m, d] = k.split('-'); return `${Number(m)}/${Number(d)}`; };

  let svg = `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${opts.aria || 'Reading speed per day, words per minute'}">`;
  for (const t of ticks) {
    svg += `<line x1="${PL}" x2="${W - PR}" y1="${y(t)}" y2="${y(t)}" class="grid"/>`;
    svg += `<text x="${PL - 6}" y="${y(t) + 4}" text-anchor="end" class="axis">${t}</text>`;
  }
  svg += `<text x="${x(0)}" y="${H - 6}" text-anchor="start" class="axis">${fmt(data[0].day)}</text>`;
  if (data.length > 1) svg += `<text x="${x(data.length - 1)}" y="${H - 6}" text-anchor="end" class="axis">${fmt(data[data.length - 1].day)}</text>`;
  if (data.length > 1) svg += `<polyline class="line" points="${data.map((d, i) => `${x(i)},${y(d.wpm)}`).join(' ')}"/>`;
  data.forEach((d, i) => {
    svg += `<circle class="dot" cx="${x(i)}" cy="${y(d.wpm)}" r="4"/>`;
    // Larger invisible hit area for fingers.
    svg += `<rect class="hit" data-i="${i}" x="${x(i) - 14}" y="${PT}" width="28" height="${H - PT - PB}" fill="transparent"/>`;
  });
  svg += `<line class="crosshair" x1="0" x2="0" y1="${PT}" y2="${H - PB}" visibility="hidden"/>`;
  svg += '</svg>';

  const tip = h('div', { class: 'tooltip', hidden: true });
  const box = h('div', { class: 'chart-box', html: svg });
  box.append(tip);
  const cross = box.querySelector('.crosshair');
  const showTip = (e) => {
    const r = e.target.closest('.hit');
    if (!r) return;
    const i = Number(r.dataset.i);
    const d = data[i];
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i));
    cross.setAttribute('visibility', 'visible');
    tip.innerHTML = opts.tip ? opts.tip(d, escapeHtml(fmt(d.day))) : `<strong>${escapeHtml(fmt(d.day))}</strong><br>${d.wpm} wpm<br>${d.words.toLocaleString()} words · ${formatDuration(d.ms)}`;
    tip.hidden = false;
    const pct = x(i) / W;
    tip.style.left = `${Math.min(70, Math.max(0, pct * 100 - 15))}%`;
  };
  box.addEventListener('pointerover', showTip);
  box.addEventListener('click', showTip);
  box.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });

  const table = opts.table ? opts.table(data, fmt) : h('table', { class: 'data-table', hidden: true },
    h('thead', {}, h('tr', {}, h('th', {}, 'Day'), h('th', {}, 'WPM'), h('th', {}, 'Words'), h('th', {}, 'Time'))),
    h('tbody', {}, [...data].reverse().map((d) =>
      h('tr', {}, h('td', {}, fmt(d.day)), h('td', {}, d.wpm), h('td', {}, d.words.toLocaleString()), h('td', {}, formatDuration(d.ms))))));
  const toggle = h('button', { class: 'link', onclick: () => { table.hidden = !table.hidden; toggle.textContent = table.hidden ? 'Show as table' : 'Hide table'; } }, 'Show as table');
  return h('div', {}, box, toggle, table);
}

export async function renderStats(root) {
  const [sessions, quizzes, docs] = await Promise.all([db.all('sessions'), db.all('quizzes'), db.listDocs()]);
  const s = summarize(sessions);
  const titles = new Map(docs.map((d) => [d.id, d.title]));

  const tile = (label, value) => h('div', { class: 'tile' }, h('div', { class: 'tile-value' }, value), h('div', { class: 'tile-label' }, label));
  const page = h('div', { class: 'page' },
    h('h1', {}, 'Stats'),
    h('div', { class: 'tiles' },
      tile('Average speed (wpm)', s.avgWpm || '—'),
      tile('Words today', s.todayWords.toLocaleString()),
      tile('Total words', s.totalWords.toLocaleString()),
      tile('Time reading', formatDuration(s.totalMs)),
      tile('Day streak', s.streak),
      tile('Items finished', docs.filter((d) => d.finishedAt).length)));

  page.append(h('h2', {}, 'Reading speed by day'));
  if (s.days.length) {
    page.append(h('p', { class: 'muted small' }, 'Actual words per minute while the reader was running (pauses excluded). Last 30 days with reading.'));
    page.append(speedChart(s.days));
  } else {
    page.append(h('p', { class: 'muted' }, 'Read something and your speed will show up here.'));
  }

  page.append(h('h2', {}, 'Effective rate'));
  const eff = effectiveChecks(quizzes, sessions);
  if (!eff.length) {
    page.append(h('p', { class: 'muted' }, 'No check data yet. Effective rate needs at least one scored comprehension check. Pause while reading and tap ✓ Check.'));
  } else {
    const recent = eff.slice(-10);
    const avg = (k) => Math.round(recent.reduce((n, e) => n + e[k], 0) / recent.length);
    page.append(h('div', { class: 'tiles' },
      tile('Effective rate (wpm)', avg('eff')),
      tile('Speed during those checks', avg('wpm')),
      tile('Average score', `${Math.round(recent.reduce((n, e) => n + e.pct, 0) / recent.length * 100)}%`)));
    page.append(h('p', { class: 'muted small' }, `Effective rate = your reading speed over the words a check covered × the share you got right (300 wpm at 80% = 240). From your last ${recent.length} scored check${recent.length > 1 ? 's' : ''}. The checks are still rough (Quick is fill-in-the-blank, Smart is AI-written), so read this as a trend, not a precise measure.`));
    const byDay = new Map();
    for (const e of eff) {
      const k = dayKey(e.q.at);
      const d = byDay.get(k) || { day: k, list: [] };
      d.list.push(e);
      byDay.set(k, d);
    }
    const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
    for (const d of days) {
      const n = d.list.length;
      d.wpm = Math.round(d.list.reduce((t, e) => t + e.eff, 0) / n);
      d.speed = Math.round(d.list.reduce((t, e) => t + e.wpm, 0) / n);
      d.score = Math.round(d.list.reduce((t, e) => t + e.pct, 0) / n * 100);
      d.kinds = [...new Set(d.list.map((e) => e.kind))].join(' + ');
    }
    if (days.length > 1) {
      page.append(speedChart(days, {
        aria: 'Effective rate per day, words per minute times check score',
        tip: (d, day) => `<strong>${day}</strong><br>${d.wpm} effective wpm<br>${d.speed} wpm × ${d.score}%<br>${d.list.length} check${d.list.length > 1 ? 's' : ''} · ${d.kinds}`,
        table: (data, fmt) => h('table', { class: 'data-table', hidden: true },
          h('thead', {}, h('tr', {}, h('th', {}, 'Day'), h('th', {}, 'Effective'), h('th', {}, 'WPM'), h('th', {}, 'Score'), h('th', {}, 'Checks'))),
          h('tbody', {}, [...data].reverse().map((d) =>
            h('tr', {}, h('td', {}, fmt(d.day)), h('td', {}, d.wpm), h('td', {}, d.speed), h('td', {}, `${d.score}%`), h('td', {}, `${d.list.length} ${d.kinds}`))))),
      }));
    } else {
      page.append(h('p', { class: 'muted small' }, 'A trend line appears once you have scored checks on two different days.'));
    }
  }

  page.append(h('h2', {}, 'Comprehension checks'));
  const qs = quizzes.sort((a, b) => b.at - a.at).slice(0, 15);
  const effOf = new Map(eff.map((e) => [e.q.id, e]));
  if (!qs.length) {
    page.append(h('p', { class: 'muted' }, 'None yet. Pause while reading and tap ✓ Check, finish an item, or use the ⋯ menu in the library.'));
  } else {
    const scored = qs.filter((q) => q.total > 0);
    if (scored.length) {
      const avg = Math.round((scored.reduce((n, q) => n + q.score / q.total, 0) / scored.length) * 100);
      page.append(h('p', {}, `Average score of recent checks: ${avg}%`));
    }
    page.append(h('ul', { class: 'plain-list' }, qs.map((q) =>
      h('li', {}, h('strong', {}, q.total ? `${q.score}/${q.total}` : 'Self-rating'),
        q.selfRating ? ` · felt ${q.selfRating}/5` : '',
        effOf.get(q.id) ? ` · ${effOf.get(q.id).wpm} wpm${effOf.get(q.id).measured ? '' : ' (set speed)'} → ${effOf.get(q.id).eff} effective` : q.wpm ? ` · at ${q.wpm} wpm` : '',
        q.total ? ` · ${q.mode === 'ai' ? 'Smart' : 'Quick'}` : '',
        h('div', { class: 'muted small' }, `${titles.get(q.docId) || 'Deleted item'}${q.label ? ` · ${q.label}` : ''}${q.words ? ` · ${q.words.toLocaleString()} words` : ''} · ${new Date(q.at).toLocaleDateString()}`)))));
  }
  root.append(page);
}
