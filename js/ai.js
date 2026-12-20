// Smart questions: Claude writes comprehension questions about what you read and grades
// your typed answers. Requests go through your own Cloudflare inbox, which holds the
// Claude API key as a secret; the key is never on this phone or on GitHub.
import { getSettings, saveSettings } from './ui.js';

// Prices in US dollars per million tokens (Anthropic's price list, checked December 2026).
export const MODELS = [
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', note: 'fast and cheapest', inPrice: 0.10, outPrice: 0.50 },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', note: 'smarter questions and grading', inPrice: 2, outPrice: 10 },
];
export const DEFAULT_MODEL = 'claude-haiku-5-5';
export const MAX_WORDS = 40000; // longer stretches use the last 40,000 words (keeps Haiku in its lower price band)
const TOKENS_PER_WORD = 1.7; // rough, for English with current Claude models

export function modelInfo(id) {
  return MODELS.find((m) => m.id === id) || { id, name: id, note: 'custom model', inPrice: null, outPrice: null };
}

export function chosenModel(s) {
  if (s.aiModel === 'custom' && (s.aiModelCustom || '').trim()) return s.aiModelCustom.trim();
  return s.aiModel && s.aiModel !== 'custom' ? s.aiModel : DEFAULT_MODEL;
}

export function questionCount(words) {
  return words > 5000 ? 5 : words > 1500 ? 4 : 3;
}

// Approximate cost of one check, in dollars, or null if unknown. Typed answers take two
// requests (writing the questions, then grading); the tap-to-answer formats take one.
export function estimateCost(words, modelId, format = 'written') {
  const m = modelInfo(modelId);
  if (m.inPrice == null) return null;
  const passage = Math.min(words, MAX_WORDS) * TOKENS_PER_WORD;
  const graded = format === 'written';
  const input = (graded ? 2 : 1) * passage + 2000;
  const output = graded ? 6000 : 4500; // questions, summary, grading and Claude's thinking
  return (input * m.inPrice + output * m.outPrice) / 1e6;
}

// Question formats and levels for Smart checks.
export const FORMATS = [
  { id: 'mix', name: 'Both (multiple choice and fill in the blank)' },
  { id: 'mc', name: 'Multiple choice' },
  { id: 'blank', name: 'Fill in the blank' },
  { id: 'written', name: 'Written answers (graded by Claude)' },
];
export const LEVELS = [
  { id: 'easier', name: 'Easier' },
  { id: 'standard', name: 'Standard' },
  { id: 'harder', name: 'Harder' },
];
export const formatOf = (s) => (FORMATS.some((f) => f.id === s.aiFormat) ? s.aiFormat : 'mix');
export const levelOf = (s) => (LEVELS.some((l) => l.id === s.aiLevel) ? s.aiLevel : 'standard');

export function usageCost(usage, modelId) {
  const m = modelInfo(modelId);
  if (!usage || m.inPrice == null) return null;
  const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) * 1.25 + (usage.cache_read_input_tokens || 0) * 0.1;
  return (input * m.inPrice + (usage.output_tokens || 0) * m.outPrice) / 1e6;
}

export function money(d) {
  if (d == null) return 'unknown';
  if (d < 0.01) return `${(d * 100).toFixed(d < 0.001 ? 2 : 1)}¢`;
  return `$${d.toFixed(2)}`;
}

function aiError(msg, code) { const e = new Error(msg); e.code = code; return e; }

async function ask(body, { timeout = 120000 } = {}) {
  const s = await getSettings();
  if (!s.inboxUrl || !s.inboxConnected) throw aiError('This device isn\'t connected to your Safari inbox, so Smart questions can\'t run here. Use the phone that is connected, or set up the inbox in Settings → Safari inbox.', 'NO_INBOX');
  if (typeof navigator !== 'undefined' && navigator.onLine === false) throw aiError('You are offline. Smart questions need the internet.', 'OFFLINE');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(s.inboxUrl + '/ai/messages', {
      method: 'POST', cache: 'no-store', signal: ctrl.signal,
      headers: { Authorization: 'Bearer ' + s.inboxToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    if (e.name === 'AbortError') throw aiError('Claude took more than two minutes to answer. Try again.', 'TIMEOUT');
    throw aiError('Could not reach your inbox. Are you online?', 'OFFLINE');
  } finally { clearTimeout(timer); }
  let data = {};
  try { data = await res.json(); } catch (_) { /* not JSON */ }
  if (res.status === 404) throw aiError('Your inbox is running the older code. It usually updates itself within a few minutes; if not, paste the new inbox code into Cloudflare (steps below).', 'OLD_WORKER');
  if (data.code === 'NO_KEY') throw aiError('Your inbox has no Claude API key yet. Follow the setup steps in Settings → Smart questions.', 'NO_KEY');
  if (data.code === 'DAILY_LIMIT') throw aiError(`${data.error} This limit protects your Claude credit. To raise it, add a plain variable AI_DAILY_LIMIT on the inbox worker in Cloudflare.`, 'DAILY_LIMIT');
  if (data.code === 'MODEL_NOT_ALLOWED') throw aiError(`${data.error}. Pick one of those in Settings, or allow this model by adding a plain variable AI_MODELS on the inbox worker in Cloudflare.`, 'BAD_MODEL');
  if (data.code === 'TOO_LONG') throw aiError(data.error, 'TOO_LONG');
  if (!res.ok) {
    const t = data.error?.type || '';
    const m = typeof data.error === 'string' ? data.error : data.error?.message || `error ${res.status}`;
    if (res.status === 401 && t === 'authentication_error') throw aiError('Claude did not accept the API key. Create a new key and save it in Cloudflare again.', 'BAD_KEY');
    if (/credit|billing/i.test(m)) throw aiError('Your Claude API credit has run out. Add credit in the Claude Console (Billing).', 'NO_CREDIT');
    if (t === 'not_found_error') throw aiError(`Claude does not know the model "${body.model}". Check the model name in Settings.`, 'BAD_MODEL');
    if (res.status === 429 || res.status === 529) throw aiError('Claude is busy right now. Try again in a minute.', 'BUSY');
    throw aiError(`Claude answered with an error: ${m}`, 'API');
  }
  if (data.stop_reason === 'refusal') throw aiError('Claude declined to write questions for this passage. Use the quick check instead.', 'REFUSAL');
  if (data.stop_reason === 'max_tokens') throw aiError('Claude\'s answer was cut off. Try again, or choose a shorter stretch.', 'CUT');
  const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { throw aiError('Claude\'s answer could not be read. Try again.', 'PARSE'); }
  const cost = usageCost(data.usage, body.model);
  if (cost != null) {
    const fresh = await getSettings();
    await saveSettings({ aiSpent: (fresh.aiSpent || 0) + cost });
  }
  return { parsed, usage: data.usage, cost };
}

function request(model, system, user, schema, effort) {
  const body = {
    model,
    max_tokens: 8000,
    system,
    messages: [{ role: 'user', content: user }],
    output_config: { effort, format: { type: 'json_schema', schema } },
  };
  // If Claude Sonnet 5.5's safety check declines, let Anthropic retry on a suitable model.
  if (model === 'claude-sonnet-5-5') { body.betas = ['server-side-fallback-2026-07-01']; body.fallbacks = 'default'; }
  return body;
}

const esc = (t) => String(t).replace(/</g, '‹');

const QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          answer: { type: 'string' },
          key_points: { type: 'array', items: { type: 'string' } },
          evidence: { type: 'string' },
        },
        required: ['question', 'answer', 'key_points', 'evidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['questions'],
  additionalProperties: false,
};

const GRADE_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: { score: { type: 'integer', enum: [0, 1, 2] }, feedback: { type: 'string' } },
        required: ['score', 'feedback'],
        additionalProperties: false,
      },
    },
    overall: { type: 'string' },
  },
  required: ['results', 'overall'],
  additionalProperties: false,
};

function passageBlock(passage, title, label) {
  return `<passage title="${esc(title || '')}"${label ? ` part="${esc(label)}"` : ''}>\n${esc(passage)}\n</passage>`;
}

const MC_ITEM = {
  type: 'object',
  properties: {
    question: { type: 'string' },
    correct_answer: { type: 'string' },
    wrong_answers: { type: 'array', items: { type: 'string' } },
    explanation: { type: 'string' },
    evidence: { type: 'string' },
  },
  required: ['question', 'correct_answer', 'wrong_answers', 'explanation', 'evidence'],
  additionalProperties: false,
};
const BLANK_ITEM = {
  type: 'object',
  properties: {
    sentence: { type: 'string' },
    answer: { type: 'string' },
    also_accept: { type: 'array', items: { type: 'string' } },
    wrong_answers: { type: 'array', items: { type: 'string' } },
    explanation: { type: 'string' },
    evidence: { type: 'string' },
  },
  required: ['sentence', 'answer', 'also_accept', 'wrong_answers', 'explanation', 'evidence'],
  additionalProperties: false,
};
const WRITTEN_ITEM = QUESTION_SCHEMA.properties.questions.items;

const LEVEL_TEXT = {
  easier: 'Level: easier. The reader is still building speed, so keep it encouraging. Ask about the main point, the big events or steps, and what the author plainly says, not subtle inferences. '
    + 'Anyone who followed the passage at all should get most of them right.',
  standard: 'Level: standard. Test understanding, not trivia: the main point, the author\'s argument or reasoning, cause and effect, and how ideas connect. '
    + 'For fiction, ask about motives, turning points, and what changed and why.',
  harder: 'Level: harder. Ask about reasoning, implications, how parts of the passage relate, and what can fairly be inferred. '
    + 'For fiction, ask about motives, turning points, and what changed and why.',
};
const WRONG_TEXT = {
  easier: 'Wrong answers must be plausible-sounding but clearly wrong to someone who read the passage.',
  standard: 'Wrong answers must be plausible to someone who skimmed, about the same length and style as the right one, and clearly wrong given the passage.',
  harder: 'Wrong answers should be close: things a careless reader could believe, about the same length and style as the right one, but still clearly wrong given the passage.',
};

// How many of each kind of question to ask.
export function questionPlan(format, count) {
  if (format === 'mix') { const mc = Math.ceil(count / 2); return { mc, blank: count - mc, written: 0 }; }
  return { mc: format === 'mc' ? count : 0, blank: format === 'blank' ? count : 0, written: format === 'written' ? count : 0 };
}

const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const clean = (list, avoid) => {
  const seen = new Set(avoid.map((x) => x.trim().toLowerCase()));
  return (list || []).map((x) => String(x).trim()).filter((x) => x && !seen.has(x.toLowerCase()) && (seen.add(x.toLowerCase()), true));
};

// passage: the text that was read. Returns { questions, summary, points, cost, model }.
// Each question has a kind: 'mc' (choices, answer), 'blank' (question with _____, answer,
// accept, choices) or 'written' (question, answer, key_points). Summary comes from the same
// request, so seeing it first costs nothing extra.
export async function makeQuestions({ passage, title, label, count, model, format = 'written', level = 'standard' }) {
  const plan = questionPlan(format, count);
  const system = 'You write reading-comprehension questions for one adult who has just speed-read a passage and wants to know whether they really understood it. '
    + LEVEL_TEXT[level] + ' '
    + 'At most one question may be about a specific fact, and only an important one. '
    + 'Every question must be answerable from the passage alone. Never ask about wording, minor names, dates or numbers. '
    + 'Write in plain American English.';
  const parts = [];
  const props = {
    summary: { type: 'string' },
    key_points: { type: 'array', items: { type: 'string' } },
  };
  parts.push('summary: three to five sentences giving the main point of this passage and how it develops, for the reader to look over before the questions.');
  parts.push('key_points: three to six short points, one sentence each, in the order they appear.');
  if (plan.mc) {
    props.multiple_choice = { type: 'array', items: MC_ITEM };
    parts.push(`multiple_choice: exactly ${plan.mc} multiple-choice questions. Each has a one-sentence question, the correct_answer, and exactly three wrong_answers. ${WRONG_TEXT[level]} `
      + 'Never use "all of the above" or "none of the above". explanation: one sentence saying why the right answer is right. evidence: a short quote from the passage (under 25 words).');
  }
  if (plan.blank) {
    props.fill_in = { type: 'array', items: BLANK_ITEM };
    parts.push(`fill_in: exactly ${plan.blank} fill-in-the-blank items. Each sentence is your own one-sentence statement of an important idea from the passage (not a copied sentence), with one key word or short phrase (one to three words) replaced by _____. `
      + 'The blank must be the heart of the idea (a key term, person, cause or result), not a filler word, and only one answer should fit given the passage. '
      + 'answer: the missing word or phrase. also_accept: other wordings that mean the same and should count as right (synonyms, singular/plural), or an empty list. '
      + `wrong_answers: exactly three other words or phrases of the same kind that fit the sentence grammatically. ${WRONG_TEXT[level]} `
      + 'explanation: one sentence. evidence: a short quote from the passage (under 25 words).');
  }
  if (plan.written) {
    props.questions = { type: 'array', items: WRITTEN_ITEM };
    parts.push(`questions: exactly ${plan.written} open questions the reader answers in a sentence or two. For each: question (one sentence), answer (a model answer in one or two sentences), key_points (the one to three points a good answer must contain), evidence (a short quote from the passage, under 25 words).`);
  }
  const schema = { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false };
  const user = `${passageBlock(passage, title, label)}\n\nWrite the following, with questions in the order the ideas appear in the passage:\n- ${parts.join('\n- ')}`;
  const { parsed, cost } = await ask(request(model, system, user, schema, 'medium'));

  const mc = (parsed.multiple_choice || []).filter((q) => q.question && q.correct_answer).slice(0, plan.mc).map((q) => {
    const answer = q.correct_answer.trim();
    const wrong = clean(q.wrong_answers, [answer]).slice(0, 3);
    return { kind: 'mc', question: q.question, answer, choices: shuffle([answer, ...wrong]), explanation: q.explanation || '', evidence: q.evidence || '' };
  }).filter((q) => q.choices.length >= 3);
  const blank = (parsed.fill_in || []).filter((q) => q.sentence && q.answer && /_{3,}/.test(q.sentence)).slice(0, plan.blank).map((q) => {
    const answer = q.answer.trim();
    const accept = clean(q.also_accept, [answer]);
    return {
      kind: 'blank', question: q.sentence.replace(/_{3,}/, '_____'), answer, accept,
      choices: shuffle([answer, ...clean(q.wrong_answers, [answer, ...accept]).slice(0, 3)]),
      explanation: q.explanation || '', evidence: q.evidence || '',
    };
  });
  const written = (parsed.questions || []).filter((q) => q.question).slice(0, plan.written).map((q) => ({ kind: 'written', ...q }));
  // Mix: alternate the two kinds, as the passage goes.
  const questions = [];
  for (let i = 0; i < Math.max(mc.length, blank.length); i++) { if (mc[i]) questions.push(mc[i]); if (blank[i]) questions.push(blank[i]); }
  questions.push(...written);
  if (!questions.length) throw aiError('Claude did not write any questions. Try again.', 'EMPTY');
  return { questions, summary: parsed.summary || '', points: (parsed.key_points || []).slice(0, 8), cost, model, format, level };
}

// Fill in the blank, typed: forgiving about case, punctuation, "the/a", plurals and small typos.
const norm = (t) => String(t).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\b(the|a|an)\b/g, ' ').replace(/\s+/g, ' ').trim();
const stem = (t) => t.split(' ').map((w) => w.replace(/(ies)$/, 'y').replace(/(es|s)$/, '')).join(' ');
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}
export function blankMatches(typed, answer, accept = []) {
  const t = norm(typed);
  if (!t) return false;
  return [answer, ...accept].some((a) => {
    const n = norm(a);
    if (!n) return false;
    if (t === n || stem(t) === stem(n)) return true;
    const slack = n.length >= 9 ? 2 : n.length >= 5 ? 1 : 0; // small typos in longer words
    return editDistance(stem(t), stem(n)) <= slack;
  });
}

// Returns { results: [{score 0-2, feedback}], overall, cost }.
export async function gradeAnswers({ passage, title, label, questions, answers, model }) {
  const system = 'You grade a reader\'s short typed answers to comprehension questions about a passage they just read. '
    + 'Be fair, not picky: accept any wording, and any answer the passage supports even if it differs from the model answer. Ignore spelling, grammar and brevity. '
    + 'Score 2 if the answer has the key points, 1 if it is partly right, 0 if it is wrong or blank. '
    + 'Feedback: one or two sentences, speaking to the reader as "you". If they missed something, say exactly what, and where it comes in the passage. If the answer is fully right, a few words are enough. '
    + 'Overall: one sentence on what to pay attention to next time. Plain American English.';
  const items = questions.map((q, i) => ({
    n: i + 1, question: q.question, model_answer: q.answer, key_points: q.key_points, reader_answer: (answers[i] || '').trim() || '(blank)',
  }));
  const user = `${passageBlock(passage, title, label)}\n\nGrade these answers, one result per question, in the same order:\n${JSON.stringify(items, null, 1)}`;
  const { parsed, cost } = await ask(request(model, system, user, GRADE_SCHEMA, 'low'));
  const results = questions.map((_, i) => {
    const r = parsed.results?.[i] || {};
    return { score: [0, 1, 2].includes(r.score) ? r.score : 0, feedback: r.feedback || '' };
  });
  return { results, overall: parsed.overall || '', cost };
}

// A tiny request to check the setup. Costs a tiny fraction of a cent.
export async function testSetup(model) {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
  const body = request(model, 'Reply with {"ok": true}.', 'Are you there?', schema, 'low');
  body.max_tokens = 2000;
  return ask(body, { timeout: 60000 });
}

// Articles only: a short summary and the key points.
const SUMMARY_SCHEMA = {
  type: 'object',
  properties: { summary: { type: 'string' }, key_points: { type: 'array', items: { type: 'string' } } },
  required: ['summary', 'key_points'],
  additionalProperties: false,
};
export function estimateSummaryCost(words, modelId) {
  const m = modelInfo(modelId);
  if (m.inPrice == null) return null;
  return ((Math.min(words, MAX_WORDS) * TOKENS_PER_WORD + 600) * m.inPrice + 2500 * m.outPrice) / 1e6;
}
export async function summarize({ passage, title, model }) {
  const system = 'You summarize an article for one adult reader in plain American English. '
    + 'Summary: three to five sentences giving the main point and how the author supports it. '
    + 'Key points: four to seven short bullet points, each one sentence, in the order they appear. '
    + 'Use only what the article says. No opinions of your own, no preamble.';
  const user = `${passageBlock(passage, title, '')}\n\nSummarize this article and list its key points.`;
  const { parsed, cost } = await ask(request(model, system, user, SUMMARY_SCHEMA, 'low'));
  return { summary: parsed.summary || '', points: (parsed.key_points || []).slice(0, 8), cost, model, at: Date.now() };
}
