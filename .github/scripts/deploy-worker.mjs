// Uploads worker/inbox-worker.js to the existing Cloudflare worker, keeping
// everything that was set up in the Cloudflare dashboard.
//
// How it keeps your settings: it reads the bindings of the version that is live
// now (the INBOX storage, the ANTHROPIC_API_KEY, any plain variables such as
// AI_MODELS) and asks Cloudflare to carry each one over unchanged ("inherit").
// It also keeps the compatibility date/flags and the Logs (observability) setting.
// Afterwards it checks that the new live version has the same bindings, and fails
// loudly if not. It never prints IDs or values.
//
// The upload is built the way Cloudflare's own wrangler tool builds it
// (fetch + FormData, metadata as a plain field, the module as a file).
//
// Needs: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID. Optional: WORKER_NAME, CF_API.
import { readFile } from 'node:fs/promises';

const token = process.env.CLOUDFLARE_API_TOKEN;
const account = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
const name = process.env.WORKER_NAME || 'speed-reader-inbox';
const file = process.env.SCRIPT_FILE || 'worker/inbox-worker.js';
const api = process.env.CF_API || 'https://api.cloudflare.com/client/v4';
const base = `${api}/accounts/${account}/workers/scripts/${name}`;
const MODULE = 'inbox-worker.js';

function fail(msg) {
  console.log(`::error::${msg}`);
  process.exit(1);
}

async function cf(path, init = {}) {
  const res = await fetch(base + path, { ...init, headers: { Authorization: `Bearer ${(token || '').trim()}`, ...(init.headers || {}) } });
  let data = null;
  try { data = await res.json(); } catch (_) { /* not JSON */ }
  if (!res.ok || !data?.success) {
    const errs = (data?.errors || []).map((e) => ({ code: e.code, message: e.message }));
    fail(`Cloudflare said no (HTTP ${res.status}) to ${init.method || 'GET'} ${path.split('?')[0] || '/'}: ${JSON.stringify(errs)}`);
  }
  return data.result;
}

async function liveVersion() {
  const r = await cf('/deployments');
  const versions = r?.deployments?.[0]?.versions || [];
  if (!versions.length) fail(`No live version found for ${name}.`);
  return versions.reduce((a, b) => (b.percentage > a.percentage ? b : a)).version_id;
}

const sig = (v) => JSON.stringify((v.resources?.bindings || []).map((b) => `${b.name}:${b.type}`).sort());

console.log(`Reading the live version of ${name}…`);
const oldId = await liveVersion();
const old = await cf(`/versions/${oldId}`);
const settings = await cf('/script-settings');
const bindings = old.resources?.bindings || [];
console.log('Bindings carried over:');
for (const b of bindings) console.log(`  ${b.name} (${b.type})`);
if (!bindings.some((b) => b.name === 'INBOX')) fail('The live worker has no INBOX binding, so this would not be a working inbox. Nothing was changed.');

const rt = old.resources?.script_runtime || {};
const metadata = {
  main_module: MODULE,
  bindings: bindings.map((b) => ({ type: 'inherit', name: b.name })),
  compatibility_date: rt.compatibility_date || '2024-09-23',
  compatibility_flags: rt.compatibility_flags || [],
};
if (settings?.observability) metadata.observability = settings.observability;
if (settings?.logpush != null) metadata.logpush = settings.logpush;
if (settings?.tail_consumers) metadata.tail_consumers = settings.tail_consumers;

const form = new FormData();
form.set('metadata', JSON.stringify(metadata));
form.set(MODULE, new File([await readFile(file)], MODULE, { type: 'application/javascript+module' }));

console.log('Uploading the new code…');
await cf('?bindings_inherit=strict', { method: 'PUT', body: form });

console.log('Checking the new live version…');
const newId = await liveVersion();
if (newId === oldId) fail('Cloudflare accepted the upload but the live version did not change.');
const now = await cf(`/versions/${newId}`);
if (sig(old) !== sig(now)) fail(`Bindings changed. Before: ${sig(old)} After: ${sig(now)}`);
console.log(`Done: ${name} is running the new code, with the same bindings.`);
