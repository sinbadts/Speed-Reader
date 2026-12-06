// Lightweight comprehension check, generated on the phone with no internet or AI service.
// It makes fill-in-the-blank questions from sentences you just read, plus a self-rating.
// This checks recall of details, not deep understanding — treat it as a rough signal.
//
// Wrong choices are chosen to fit the blank: a rough part-of-speech guess (from word endings
// and the words around it) makes them the same kind of word in the same form, e.g. a past-tense
// verb for a past-tense verb, a plural noun for a plural noun. Among those, words that matter in
// the passage (used more than once) and words from nearby sentences are preferred, so each
// choice is something the text was actually about.

const STOP = new Set(`a about above after again against all also am an and any are as at be because been before being
below between both but by can could did do does doing down during each even ever every few for from further had has
have having he her here hers herself him himself his how however i if in into is it its itself just like many may me
might more most much must my myself never no nor not now of off on once only or other our ours ourselves out over own
said same she should so some still such than that the their theirs them themselves then there these they this those
through to too under until up upon us very was we were what when where which while who whom why will with would yet
you your yours yourself yourselves one two three first new made make get got say says told around well back
nothing something anything everything someone anyone everyone nobody earlier later together already almost always often perhaps instead indeed`.split(/\s+/));

// Context words used by the part-of-speech guess.
const DET = new Set('a an the this that these those his her their my your our its some every each no any many several few another such whose either neither'.split(' '));
const PREP = new Set('of in on at with from for by into onto upon about above below between under over through across along against among around behind beside beyond during inside near toward towards within without like'.split(' '));
const SUBJ = new Set('i you he she we they it who which that'.split(' '));
const MODAL = new Set('will would can could shall should may might must to did does do didn\'t don\'t doesn\'t won\'t can\'t couldn\'t wouldn\'t'.split(' '));
const BE = new Set('am is are was were be been being has have had having get got'.split(' '));
const DEGREE = new Set('very too so more most less least quite rather really extremely'.split(' '));

// Common words whose ending would fool the suffix rules.
const NOT_ING = new Set('thing things nothing something anything everything king kings ring rings spring springs string strings wing wings morning mornings evening evenings ceiling ceilings building buildings feeling feelings meaning meanings during sibling siblings darling pudding wedding weddings clothing'.split(' '));
const NOT_ED = new Set('hundred hundreds bed beds red sled shed need needs speed seed seeds sacred naked wicked kindred creed greed weed deed deeds breed steed shred bred fled bled fed led sped wed'.split(' '));
const ADJ_LY = new Set('friendly lovely lonely ugly silly likely early elderly costly deadly lively curly holy jolly lowly kindly orderly cowardly worldly chilly hilly smelly oily woolly stately ghastly ghostly'.split(' '));
const NOUN_LY = new Set('family families supply reply ally belly jelly rally bully lily fly assembly anomaly monopoly melancholy butterfly'.split(' '));
const NOT_PLURAL = new Set('this thus his its yes always perhaps news series species means glass class grass bus plus less unless gas basis crisis thesis analysis'.split(' '));

function core(w) { return w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''); }

function isCandidate(w) {
  const c = core(w);
  if (c.length < 4) return false;
  if (STOP.has(c.toLowerCase()) || PREP.has(c.toLowerCase())) return false;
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

const looksPlural = (lw) => /[^su]s$/.test(lw) && !/(ous|ss|is|us)$/.test(lw) && !NOT_PLURAL.has(lw);

// Rough part-of-speech guess for one word, from its ending and its neighbors.
// Returns one of: name, num, ing, ed, adv, adj, noun, nouns (plural), verb, verbs (he walks).
// prev/next are the neighboring raw tokens ('' at a sentence edge).
export function wordClass(word, prev, next, sentenceStart) {
  const c = core(word);
  const sh = shape(c);
  if (sh === 'num') return 'num';
  const lw = c.toLowerCase();
  if (sh === 'cap' && !sentenceStart) return 'name';
  const p = core(prev || '').toLowerCase();
  const n = core(next || '').toLowerCase();
  const prevEndsClause = /[,;:.!?]["'’”)]*$/.test(prev || '');
  const endsClause = /[,;:.!?]["'’”)]*$/.test(word);

  if (lw.endsWith('ing') && !NOT_ING.has(lw)) return 'ing';
  if (lw.endsWith('ed') && lw.length > 4 && !NOT_ED.has(lw)) {
    // "the frozen", "a tired man": still an -ed form; keep it with the -ed group.
    return 'ed';
  }
  if (lw.endsWith('ly') && !ADJ_LY.has(lw) && !NOUN_LY.has(lw)) return 'adv';
  if (ADJ_LY.has(lw)) return 'adj';

  // Context first: it beats suffixes for words like "watch", "storm", "light".
  if (!prevEndsClause) {
    if (MODAL.has(p)) return 'verb';
    if (SUBJ.has(p) && p !== 'that' && p !== 'which') return looksPlural(lw) ? 'verbs' : 'verb';
    if (DEGREE.has(p)) return /ly$/.test(lw) ? 'adv' : 'adj';
    if (DET.has(p) || PREP.has(p)) {
      // "the old captain": a content word right after means this one describes it.
      if (!endsClause && n && isCandidate(next) && !PREP.has(n) && !STOP.has(n) && !/(ed|ly)$/.test(n)
        && !/(tion|sion|ment|ness|ity)$/.test(lw)) return 'adj';
      return looksPlural(lw) ? 'nouns' : 'noun';
    }
    if (BE.has(p)) return /(tion|sion|ment|ness|ity|ship|ism|ist|ance|ence|er|or)$/.test(lw) ? 'noun' : 'adj';
  }

  // Suffixes.
  if (/(tions|sions|ments|nesses|ities|ships|isms|ists|ances|ences|ers|ors|hoods|doms)$/.test(lw)) return 'nouns';
  if (/(tion|sion|ment|ness|ity|ship|ism|ist|ance|ence|hood|dom|ery|ure|age)$/.test(lw)) return 'noun';
  if (/(ous|ful|ive|able|ible|less|ish|ical|ic|ary|ent|ant|est)$/.test(lw)) return 'adj';
  if (/(ize|ise|ify|ate)$/.test(lw)) return 'verb';
  if (looksPlural(lw)) return 'nouns';
  return 'noun';
}

// Classes that may stand in for each other when there aren't enough exact matches.
const NEAR = {
  noun: ['nouns'], nouns: ['noun'], name: [], num: [],
  verb: ['verbs'], verbs: ['verb', 'nouns'], ing: [], ed: ['adj'],
  adj: ['ed'], adv: [],
};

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

  // Tag every content word. A word seen several times takes its most common class.
  const votes = new Map(); // lower-case word -> { classCounts, forms: Map(form -> n), count, sentences: [] }
  const tagged = sentences.map((s, si) => s.map((w, i) => {
    if (!isCandidate(w)) return null;
    const c = core(w);
    const cls = wordClass(w, s[i - 1], s[i + 1], i === 0);
    const lw = c.toLowerCase();
    let v = votes.get(lw);
    if (!v) { v = { classCounts: {}, forms: new Map(), count: 0, sentences: [] }; votes.set(lw, v); }
    // A capital that only starts a sentence doesn't make a name.
    v.classCounts[cls] = (v.classCounts[cls] || 0) + 1;
    v.forms.set(c, (v.forms.get(c) || 0) + 1);
    v.count++;
    v.sentences.push(si);
    return cls;
  }));
  const bestClass = (lw) => {
    const cc = votes.get(lw).classCounts;
    return Object.keys(cc).sort((a, b) => cc[b] - cc[a])[0];
  };
  // Pool of possible wrong answers, by class. Each entry remembers how often and where it appears.
  const pool = {};
  for (const [lw, v] of votes) {
    const cls = bestClass(lw);
    // Use the spelling seen most often (keeps "Paris" capitalized, "storm" lower case).
    const form = [...v.forms.entries()].sort((a, b) => b[1] - a[1])[0][0];
    if (cls === 'name' || cls === 'num' || shape(form) === 'low') (pool[cls] ||= []).push({ lw, form, count: v.count, sentences: v.sentences });
  }

  const usable = sentences
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.length >= 8 && s.length <= 45);
  if (!usable.length) return [];

  // Spread questions across the passage.
  const picks = [];
  const step = usable.length / Math.min(count * 3, usable.length);
  for (let k = 0; k < usable.length && picks.length < count * 3; k += step) picks.push(usable[Math.floor(k)]);

  // Score a possible wrong answer: same class, appears more than once, nearby, similar length.
  function distractorsFor(target, cls, sIdx, inSentence) {
    const score = (d, exact) => {
      const near = Math.min(...d.sentences.map((x) => Math.abs(x - sIdx)));
      return (exact ? 6 : 0)
        + Math.min(d.count - 1, 3) * 1.5 // a word the passage keeps using
        + (near <= 3 ? 2 : near <= 10 ? 1 : 0) // from around the same part of the text
        - Math.abs(d.form.length - target.c.length) * 0.4 // similar length, so length doesn't give it away
        + Math.random() * 1.5; // a little variety between checks
    };
    const ok = (d) => d.lw !== target.c.toLowerCase() && !inSentence.has(d.lw)
      && !d.lw.startsWith(target.c.toLowerCase().slice(0, 5)) // not "walked" vs "walking"
      && Math.abs(d.form.length - target.c.length) <= 5;
    let list = (pool[cls] || []).filter(ok).map((d) => ({ d, s: score(d, true) }));
    if (list.length < 3) {
      for (const alt of NEAR[cls] || []) list = list.concat((pool[alt] || []).filter(ok).map((d) => ({ d, s: score(d, false) })));
    }
    list.sort((a, b) => b.s - a.s);
    const out = [];
    for (const { d } of list) {
      if (out.some((o) => o.toLowerCase() === d.lw || o.slice(0, 5).toLowerCase() === d.lw.slice(0, 5))) continue;
      out.push(d.form);
      if (out.length === 3) break;
    }
    return out;
  }

  const questions = [];
  const usedAnswers = new Set();
  const seen = new Set();
  for (const { s, idx } of picks) {
    if (questions.length >= count) break;
    const key = s.join(' ').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // Prefer names and numbers, then nouns and verbs, then the longest meaningful word.
    const options = s
      .map((w, i) => ({ w, i, c: core(w), cls: tagged[idx][i] }))
      .filter(({ w, i }) => isCandidate(w) && !(i === 0 && shape(core(w)) === 'cap'))
      .filter(({ c }) => !usedAnswers.has(c.toLowerCase()));
    if (!options.length) continue;
    const weight = { name: 10, num: 10, noun: 4, nouns: 4, verb: 3, verbs: 3, ed: 3, ing: 2, adj: 2, adv: 0 };
    options.sort((a, b) => (weight[b.cls] || 0) + b.c.length - ((weight[a.cls] || 0) + a.c.length));
    const inSentence = new Set(s.map((w) => core(w).toLowerCase()));
    for (const target of options.slice(0, 3)) {
      const choices = distractorsFor(target, target.cls, idx, inSentence);
      if (choices.length < 3) continue;
      usedAnswers.add(target.c.toLowerCase());
      const blanked = s.map((w, i) => (i === target.i ? w.replace(target.c, '_____') : w)).join(' ');
      questions.push({ prompt: blanked, answer: target.c, choices: shuffle([target.c, ...choices]) });
      break;
    }
  }
  return questions;
}
