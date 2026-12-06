// Text helpers: cleanup, tokenizing, ORP, timing.

// Normalize text into paragraphs separated by a blank line.
export function cleanText(raw) {
  if (!raw) return '';
  let t = String(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .replace(/[​‌‍﻿]/g, '')
    .replace(/[ \t\f\v]+/g, ' ');
  // Join words hyphenated across a line break: "exam-\nple" -> "example"
  t = t.replace(/([a-z])-\n([a-z])/g, '$1$2');
  const paras = t
    .split(/\n\s*\n+/)
    .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean);
  return paras.join('\n\n');
}

// Split clean text into word tokens.
// Returns { words: string[], paraEnd: Uint8Array (1 if the word ends a paragraph), paraStart: number[] }
export function tokenize(text) {
  const words = [];
  const paraEndList = [];
  const paraStart = [];
  for (const para of text.split(/\n\n+/)) {
    const ws = para.split(/\s+/).filter(Boolean);
    if (!ws.length) continue;
    paraStart.push(words.length);
    for (let i = 0; i < ws.length; i++) {
      words.push(ws[i]);
      paraEndList.push(i === ws.length - 1 ? 1 : 0);
    }
  }
  return { words, paraEnd: Uint8Array.from(paraEndList), paraStart };
}

export function countWords(text) {
  const m = text.match(/\S+/g);
  return m ? m.length : 0;
}

// Optimal Recognition Point: index of the letter the eye should fixate on.
export function orpIndex(word) {
  // Ignore leading punctuation like quotes or brackets when finding the letter.
  const lead = word.match(/^[^\p{L}\p{N}]*/u)[0].length;
  const core = word.slice(lead).replace(/[^\p{L}\p{N}]+$/u, '');
  const n = core.length;
  let i;
  if (n <= 1) i = 0;
  else if (n <= 5) i = 1;
  else if (n <= 9) i = 2;
  else if (n <= 13) i = 3;
  else i = 4;
  return Math.min(lead + i, Math.max(0, word.length - 1));
}

// How long to show a group of words, as a multiple of one base word-time.
// opts: { smartPauses: bool }
export function delayFactor(group, endsParagraph, opts) {
  let f = group.length; // one base unit per word
  if (!opts.smartPauses) return f;
  const last = group[group.length - 1];
  for (const w of group) {
    const core = w.replace(/[^\p{L}\p{N}]/gu, '');
    if (core.length > 8) f += Math.min(0.6, (core.length - 8) * 0.08); // long words
    if (/\d/.test(w)) f += 0.3; // numbers
  }
  if (/[.!?…]["'’”)\]]*$/.test(last)) f += 1.0; // end of sentence
  else if (/[,;:—–-]["'’”)\]]*$/.test(last)) f += 0.5; // clause break
  if (endsParagraph) f += 1.2; // paragraph break
  return f;
}

// Index of the start of the sentence containing word i (for "back to sentence").
export function sentenceStart(words, i) {
  let j = Math.max(0, i - 1);
  while (j > 0 && !/[.!?…]["'’”)\]]*$/.test(words[j - 1])) j--;
  return j;
}

export function formatDuration(ms) {
  const totalMin = Math.round(ms / 60000);
  if (totalMin < 1) return '<1 min';
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Guess a title from pasted text: a short first line becomes the title.
export function splitTitle(text) {
  const firstBreak = text.indexOf('\n');
  const first = (firstBreak === -1 ? text : text.slice(0, firstBreak)).trim();
  if (firstBreak !== -1 && first.length > 0 && first.length <= 140 && !/[.,;:]$/.test(first)) {
    return { title: first, body: text.slice(firstBreak + 1).trim() };
  }
  const words = text.trim().split(/\s+/).slice(0, 8).join(' ');
  return { title: words.length > 60 ? words.slice(0, 60) + '…' : words + '…', body: text };
}

// Book or article: chapters, a Gutenberg/EPUB/PDF source or more than 15,000 words means book.
export function docKind(d) {
  if (d.kind) return d.kind;
  if ((d.chapters && d.chapters.length > 1) || /^gutenberg:|\.(epub|pdf)$/i.test(d.source || '') || d.wordCount > 15000) return 'book';
  return 'article';
}
