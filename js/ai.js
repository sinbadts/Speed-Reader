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

// Approximate cost of one check (writing the questions + grading), in dollars, or null if unknown.
export function estimateCost(words, modelId) {
  const m = modelInfo(modelId);
  if (m.inPrice == null) return null;
  const passage = Math.min(words, MAX_WORDS) * TOKENS_PER_WORD;
  const input = 2 * passage + 2000;
  const output = 6000; // questions, grading and Claude's thinking
  return (input * m.inPrice + output * m.outPrice) / 1e6;
}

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
  if (!s.inboxUrl || !s.inboxConnected) throw aiError('Smart questions go through your Safari inbox. Set it up first in Settings → Safari inbox.', 'NO_INBOX');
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
  if (res.status === 404) throw aiError('Your inbox is running the older code. Paste the new inbox code into Cloudflare once (steps below).', 'OLD_WORKER');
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

// passage: the text that was read. Returns { questions, cost, model }.
export async function makeQuestions({ passage, title, label, count, model }) {
  const system = 'You write reading-comprehension questions for one adult who has just speed-read a passage and wants to know whether they really understood it. '
    + 'Test understanding, not trivia: the main point, the author\'s argument or reasoning, cause and effect, how ideas connect, and what can fairly be inferred. '
    + 'For fiction, ask about motives, turning points, and what changed and why. At most one question may be about a specific fact, and only an important one. '
    + 'Every question must be answerable from the passage alone in a sentence or two. Never ask about wording, minor names, dates or numbers. '
    + 'Write in plain American English.';
  const user = `${passageBlock(passage, title, label)}\n\nWrite exactly ${count} questions, in the order the ideas appear in the passage. For each, give:\n`
    + '- question: the question, one sentence\n'
    + '- answer: a model answer in one or two sentences\n'
    + '- key_points: the one to three points a good answer must contain\n'
    + '- evidence: a short quote from the passage (under 25 words) that supports the answer';
  const { parsed, cost } = await ask(request(model, system, user, QUESTION_SCHEMA, 'medium'));
  const questions = (parsed.questions || []).filter((q) => q.question).slice(0, count);
  if (!questions.length) throw aiError('Claude did not write any questions. Try again.', 'EMPTY');
  return { questions, cost, model };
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
