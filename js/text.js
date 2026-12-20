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

// A picture in the text is its own paragraph holding one "word", ⟦fig:3⟧, where 3 is its
// place in doc.figures. Readers show it as a picture; checks and summaries leave it out.
const FIG_RE = /^⟦fig:(\d+)⟧$/;
export const figToken = (n) => `⟦fig:${n}⟧`;
export function figIndex(w) { const m = FIG_RE.exec(w || ''); return m ? Number(m[1]) : -1; }
export const withoutFigures = (ws) => ws.filter((w) => !FIG_RE.test(w));
export const FIG_LABEL = '🖼 Picture';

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
export function delayFactor(group, endsParagraph, opts, avgLen = 4.7) {
  // "Per word": one base unit per word. "By length": each word counts 0.4 + 0.6 × (its letters
  // ÷ the text's average), so a flash of short words is quicker and long words get more time,
  // while the average speed still matches your wpm.
  const byLength = opts.pacing === 'length';
  const letters = (w) => w.replace(/[^\p{L}\p{N}]/gu, '').length;
  let f = byLength ? group.reduce((t, w) => t + 0.4 + 0.6 * Math.min(letters(w), 20) / avgLen, 0) : group.length;
  if (!opts.smartPauses) return f;
  const last = group[group.length - 1];
  for (const w of group) {
    const core = w.replace(/[^\p{L}\p{N}]/gu, '');
    if (!byLength && core.length > 8) f += Math.min(0.6, (core.length - 8) * 0.08); // long words
    if (/\d/.test(w)) f += 0.3; // numbers
  }
  if (/[.!?…]["'’”)\]]*$/.test(last)) f += 1.0; // end of sentence
  else if (/[,;:—–-]["'’”)\]]*$/.test(last)) f += 0.5; // clause break
  if (endsParagraph) f += 1.2; // paragraph break
  return f;
}

// Words that start with a capital for reasons other than being a name.
const NOT_NAMES = new Set(`i i'm i'd i'll i've god lord sir madam mr mrs ms miss dr st mt mme mlle
monday tuesday wednesday thursday friday saturday sunday january february march april may june july august
september october november december english french american british christian ok oh ah yes no tv ii iii iv vi vii viii ix xi xii`.split(/\s+/));

// Common words that often start a sentence, so a capital there says nothing.
const STARTERS = new Set(`the a an and but or so yet for nor if when while after before since as at in on by to of from with
without into onto over under about between through during this that these those there here then now it its he she they we you
his her their our my your what why how where who whom which some many most all any each every no not one two three yes oh
once still also even just only though although because unless until meanwhile however instead later today yesterday tomorrow
perhaps maybe well still last next first new old top other several both few more such much another big small
high low great good best major senior former chief local national global recent early late young top-level more than
like unlike despite against among across along around beyond within toward towards upon according asked said says
whether either neither nor`.split(/\s+/));

// If word i looks like a proper name (capitalized, not starting a sentence, not ALL CAPS, not a
// common capitalized word), returns a lower-case key for it ("Darcy's" → "darcy"); otherwise null.
export function nameKey(words, paraEnd, i) {
  const w = words[i];
  const core = w.replace(/^[^\p{L}]+|[^\p{L}'’-]+$/gu, '').replace(/['’]s$/i, '');
  // Acronyms: "NATO", "A.I.", "U.S." (but not words in an ALL-CAPS heading).
  if (/^(?:\p{Lu}\.?){2,6}$/u.test(core)) {
    const caps = (x) => !!x && /\p{Lu}.*\p{Lu}/u.test(x) && !/\p{Ll}/u.test(x);
    if (caps(words[i - 1]) || caps(words[i + 1])) return null;
    const key = core.toLowerCase();
    return NOT_NAMES.has(key) ? null : key;
  }
  if (core.length < 2 || !/^\p{Lu}/u.test(core) || !/\p{Ll}/u.test(core)) return null;
  if (/^[^\p{L}]*["“‘(]/u.test(w) && i > 0 && /[,:]["'’”]?$/.test(words[i - 1])) return null; // start of a quotation
  const prev = i > 0 ? words[i - 1] : '';
  const abbrev = /^(mr|mrs|ms|dr|st|mt|messrs|col|capt|gen|lt|sgt|rev|prof|sr|jr)\.$/i.test(prev.replace(/^[^\p{L}]+/u, ''));
  if (i === 0 || paraEnd[i - 1] || (!abbrev && /[.!?…:]["'’”)\]]*$/.test(prev)) || /^["“‘(]/.test(w) && /[.!?…]/.test(words[i - 1])) return null;
  const key = core.toLowerCase();
  if (NOT_NAMES.has(key)) return null;
  return key;
}

// The names in a text: words capitalized in mid-sentence that never appear in lower case
// ("Long" in "Mrs. Long" is dropped if the book also says "long"). Returns a Set of keys.
export function findNames(words, paraEnd) {
  const cands = new Set();
  const lower = new Set();
  for (let i = 0; i < words.length; i++) {
    const k = nameKey(words, paraEnd, i);
    if (k) cands.add(k);
    else {
      const core = words[i].replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
      if (/^\p{Ll}/u.test(core)) lower.add(core.toLowerCase());
    }
  }
  for (const k of lower) cands.delete(k);
  // A capitalized word at the start of a sentence, right before a name, is part of that name
  // ("…scenarios. Nick Bostrom, a…") unless it's a common word ("When Darcy…").
  for (let i = 0; i + 1 < words.length; i++) {
    const k = capKey(words[i]);
    if (!k || cands.has(k) || lower.has(k) || STARTERS.has(k) || NOT_NAMES.has(k) || paraEnd[i]) continue;
    if (/[^\p{L}]$/u.test(words[i]) || !/\p{Ll}/u.test(words[i])) continue;
    let n = i + 1;
    while (n + 1 < words.length && n - i < 4 && /^(de|van|von|der|den|da|di|du|del|della|bin|ibn|al|la|le)$/i.test(words[n])) n++;
    const next = capKey(words[n]);
    if (next && cands.has(next)) cands.add(k);
  }
  return cands;
}

// Titles that belong with the name after them ("Mr. Darcy", "Sir William Lucas").
const TITLE = /^(mr|mrs|ms|dr|st|messrs|col|capt|gen|lt|sgt|rev|prof)\.?$|^(miss|sir|lady|lord|madam|madame|mme|mlle|captain|colonel|general|major|doctor|uncle|aunt|cousin|king|queen|prince|princess|count|countess|duke|duchess|father|mother|sister|brother|president|vice|prime|minister|senator|governor|secretary|chancellor|justice|judge|mayor|chairman|chairwoman|ambassador|admiral|pope|saint|emperor|empress|sheikh|representative|rep\.|sen\.|gov\.|pres\.)$/i;
const PARTICLE = /^(of|de|van|von|du|der|den|di|da|le|la|del|della|dei|des|dos|das|do|ter|ten|zu|af|av|bin|ibn|ben|abu|al|el|y)$/i;
// Joined prefixes that start with a small letter: "al-Assad", "d'Artagnan".
const PREFIXED = /^(al|el|ad|as|ash|at|az|bin|ibn|ben|abu|d|l|o)[-'’]\p{Lu}/u;

// How many words, starting at i, make up one person's full name ("Mr. Darcy",
// "Elizabeth Bennet", "Lady Catherine de Bourgh"); 0 if no name starts at i.
// A run stops after a word with punctuation ("Bennet," "Darcy's") or at a paragraph end.
export function nameRunLength(words, paraEnd, names, i) {
  const bare = (w) => w.replace(/^[^\p{L}]+/u, '');
  const isName = (k) => { const key = capKey(words[k]); return !!key && names.has(key); };
  // Part of a proper noun: a known name, or a capitalized word mid-sentence ("New" in "New York",
  // "States" in "United States").
  const stops = (k) => {
    const w = words[k];
    if (paraEnd[k]) return true;
    // "Employees’ Retirement System": a plural possessive inside a name doesn't end it.
    if (/s['’]$/u.test(w) && k + 1 < words.length && /^\p{Lu}/u.test(words[k + 1]) && nameKey(words, paraEnd, k + 1) !== null) return false;
    return /[^\p{L}.]$|['’]s$/iu.test(w) || (/\.$/.test(w) && !TITLE.test(bare(w)));
  };
  const capOK = (k) => isName(k) || nameKey(words, paraEnd, k) !== null || (k > i && PREFIXED.test(bare(words[k])));
  // "von der" in "Ursula von der Leyen": small words between two parts of a name.
  const particlesThenName = (k) => {
    let m = k;
    while (m < words.length && PARTICLE.test(bare(words[m])) && !stops(m)) m++;
    return m > k && m < words.length && capOK(m);
  };
  let j = i, nameWords = 0, titled = false;
  while (j < words.length) {
    const w = bare(words[j]);
    if (capOK(j)) { if (isName(j) || titled) nameWords++; }
    else if (TITLE.test(w) && /^\p{Lu}/u.test(w) && j + 1 < words.length && !stops(j)) { titled = true; /* "Mrs. Long" */ }
    else if (j > i && PARTICLE.test(w) && particlesThenName(j)) { /* de, van, von der… */ }
    else break;
    j++;
    if (stops(j - 1)) break;
  }
  // Drop trailing titles/particles that weren't followed by a name.
  while (j > i && !capOK(j - 1)) j--;
  return nameWords ? j - i : 0;
}

// Small joining words inside a name ("of", "von", "de"): a split never leaves one at the end of a piece.
export function isNameJoiner(w) { return PARTICLE.test(w.replace(/^[^\p{L}]+/u, '')); }

// How many title words ("Prime Minister", "Mr.") open the name that starts at i.
export function leadingTitles(words, i, run) {
  let t = 0;
  while (t < run - 1 && TITLE.test(words[i + t].replace(/^[^\p{L}]+/u, ''))) t++;
  return t;
}

// ----- numbers -----
const MONTH = /^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\.?$/i;
const UNIT = /^(hundred|thousand|million|billion|trillion|percent|per|cent|dollars?|euros?|pounds?|yen|yuan|pesos?|rupees?|cents?|%|km|kg|mph|miles?|feet|ft|meters?|metres?|kilometers?|degrees?|bn|m|k)$/i;

// How many words, starting at i, make up one number with its unit or date:
// "$4.5 billion", "37 percent", "March 12, 2026". 0 if no number starts at i.
export function numberRunLength(words, paraEnd, i) {
  const core = (w) => w.replace(/^[^\p{L}\d]+|[^\p{L}\d%]+$/gu, '');
  const ends = (k) => paraEnd[k] || /[^\p{L}\d%]$/u.test(words[k]);
  let j = i;
  const date = MONTH.test(core(words[i])) && i + 1 < words.length && !ends(i) && /^\d{1,2}(st|nd|rd|th)?$/.test(core(words[i + 1]));
  if (date) j++;
  else if (!/\d/.test(words[i])) return 0;
  j++; // the number itself
  if (date) {
    if (/,$/.test(words[j - 1]) && !paraEnd[j - 1] && j < words.length && /^\d{4}$/.test(core(words[j]))) j++;
  } else {
    while (!ends(j - 1) && j < words.length && UNIT.test(core(words[j]))) j++;
  }
  return j - i;
}

// Total digits in the numbers among these words (0 if none).
export function digitCount(ws) {
  let n = 0;
  for (const w of ws) n += (w.match(/\d/g) || []).length;
  return n;
}

// "1,250,000" → "1.25M", "$3,400,000,000" → "$3.4B", "12,000" → "12K". Only numbers written with
// comma groups, 10,000 or more, and only when nothing is lost (1,253,417 stays as it is).
export function compactNumber(w) {
  const m = /^([^\d]*?)(\d{1,3}(?:,\d{3})+)(?!\.\d)([^\d]*)$/.exec(w);
  if (!m) return w;
  const v = Number(m[2].replace(/,/g, ''));
  if (!(v >= 10000)) return w;
  for (const [unit, sfx] of [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
    if (v < unit) continue;
    if (v % (unit / 100) !== 0) return w; // would need more than 2 decimals
    const x = (v / unit).toFixed(2).replace(/\.?0+$/, '');
    return `${m[1]}${x}${sfx}${m[3]}`;
  }
  return w;
}

// Lower-case key of word w if it is written capitalized ("Darcy's" → "darcy").
export function capKey(w) {
  const core = w.replace(/^[^\p{L}]+|[^\p{L}'’-]+$/gu, '').replace(/['’]s$/i, '');
  return /^\p{Lu}/u.test(core) ? core.toLowerCase() : null;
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
