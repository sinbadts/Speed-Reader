// Lightweight comprehension check, generated on the phone with no internet or AI service.
// It makes fill-in-the-blank questions from sentences you just read, plus a self-rating.
// This checks recall of details, not deep understanding — treat it as a rough signal.

const STOP = new Set(`a about above after again against all also am an and any are as at be because been before being
below between both but by can could did do does doing down during each even ever every few for from further had has
have having he her here hers herself him himself his how however i if in into is it its itself just like many may me
might more most much must my myself never no nor not now of off on once only or other our ours ourselves out over own
said same she should so some still such than that the their theirs them themselves then there these they this those
through to too under until up upon us very was we were what when where which while who whom why will with would yet
you your yours yourself yourselves one two three first new made make get got say says told around well back`.split(/\s+/));

function core(w) { return w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''); }

function isCandidate(w) {
  const c = core(w);
  if (c.length < 4) return false;
  if (STOP.has(c.toLowerCase())) return false;
  if (/[^\p{L}\p{N}'’-]/u.test(c)) return false;
  return true;
}

function shape(c) {
  if (/^\d/.test(c)) return 'num';
  if (/^\p{Lu}/u.test(c)) return 'cap';
  return 'low';
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// words: the tokens of the passage that was read.
export function buildQuiz(words, count = 4) {
  // Split into sentences.
  const sentences = [];
  let cur = [];
  for (const w of words) {
    cur.push(w);
    if (/[.!?…]["'’”)\]]*$/.test(w)) { sentences.push(cur); cur = []; }
  }
  if (cur.length) sentences.push(cur);

  // Pool of possible wrong answers, grouped by shape.
  const pool = { num: new Set(), cap: new Set(), low: new Set() };
  for (const s of sentences) {
    s.forEach((w, i) => {
      if (!isCandidate(w)) return;
      const c = core(w);
      const sh = shape(c);
      if (sh === 'cap' && i === 0) return; // capital only because it starts a sentence
      pool[sh].add(c);
    });
  }

  const usable = sentences
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.length >= 8 && s.length <= 45);
  if (!usable.length) return [];

  // Spread questions across the passage.
  const picks = [];
  const step = usable.length / Math.min(count * 2, usable.length);
  for (let k = 0; k < usable.length && picks.length < count * 2; k += step) picks.push(usable[Math.floor(k)]);

  const questions = [];
  const usedAnswers = new Set();
  const seen = new Set();
  for (const { s } of picks) {
    if (questions.length >= count) break;
    const key = s.join(' ').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // Prefer names and numbers, then the longest meaningful word.
    const options = s
      .map((w, i) => ({ w, i, c: core(w) }))
      .filter(({ w, i }) => isCandidate(w) && !(i === 0 && shape(core(w)) === 'cap'))
      .filter(({ c }) => !usedAnswers.has(c.toLowerCase()));
    if (!options.length) continue;
    options.sort((a, b) => {
      const pa = shape(a.c) !== 'low' ? 10 : 0;
      const pb = shape(b.c) !== 'low' ? 10 : 0;
      return pb + b.c.length - (pa + a.c.length);
    });
    const target = options[0];
    const sh = shape(target.c);
    const inSentence = new Set(s.map((w) => core(w).toLowerCase()));
    const distractors = shuffle(
      [...pool[sh]].filter((d) => !inSentence.has(d.toLowerCase()) && Math.abs(d.length - target.c.length) <= 4)
    );
    const uniq = [];
    for (const d of distractors) {
      if (!uniq.some((u) => u.toLowerCase() === d.toLowerCase())) uniq.push(d);
      if (uniq.length === 3) break;
    }
    if (uniq.length < 3) continue;
    usedAnswers.add(target.c.toLowerCase());
    const blanked = s.map((w, i) => (i === target.i ? w.replace(target.c, '_____') : w)).join(' ');
    questions.push({ prompt: blanked, answer: target.c, choices: shuffle([target.c, ...uniq]) });
  }
  return questions;
}
