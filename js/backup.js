// Backup to a file and restore from a file. Restore MERGES: it never deletes anything already in the app.
import { db } from './db.js';

export async function buildBackup() {
  const [docs, sessions, quizzes, settings] = await Promise.all([
    db.all('docs'), db.all('sessions'), db.all('quizzes'), db.getKV('settings', null),
  ]);
  return {
    app: 'speed-reader',
    format: 1,
    exportedAt: new Date().toISOString(),
    docs, sessions, quizzes, settings,
  };
}

export async function exportBackup() {
  const data = await buildBackup();
  const json = JSON.stringify(data);
  const stamp = new Date().toISOString().slice(0, 10);
  const name = `speed-reader-backup-${stamp}.json`;
  const file = new File([json], name, { type: 'application/json' });

  let method = 'download';
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Speed Reader backup' });
      method = 'share';
    } catch (e) {
      if (e && e.name === 'AbortError') return { cancelled: true };
      method = 'download';
    }
  }
  if (method === 'download') {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  await db.setKV('lastBackupAt', Date.now());
  return { cancelled: false, docs: data.docs.length, sessions: data.sessions.length, bytes: json.length };
}

// Merge a backup into the app. For a document that exists in both places, keep the
// copy that was read most recently (so reading progress is never moved backwards).
export async function importBackup(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (_) {
    throw new Error('That file is not a Speed Reader backup (it could not be read as JSON).');
  }
  if (!data || data.app !== 'speed-reader' || !Array.isArray(data.docs)) {
    throw new Error('That file is not a Speed Reader backup.');
  }
  const result = { added: 0, updated: 0, kept: 0, sessions: 0, quizzes: 0 };
  for (const d of data.docs) {
    if (!d || !d.id || typeof d.text !== 'string') continue;
    const existing = await db.get('docs', d.id);
    if (!existing) { await db.put('docs', d); result.added++; continue; }
    const newer = (d.lastReadAt || d.addedAt || 0) > (existing.lastReadAt || existing.addedAt || 0);
    if (newer) { await db.put('docs', d); result.updated++; } else result.kept++;
  }
  for (const s of data.sessions || []) {
    if (!s || !s.id) continue;
    const existing = await db.get('sessions', s.id);
    if (!existing || (s.words || 0) > (existing.words || 0)) { await db.put('sessions', s); result.sessions++; }
  }
  for (const q of data.quizzes || []) {
    if (q && q.id && !(await db.get('quizzes', q.id))) { await db.put('quizzes', q); result.quizzes++; }
  }
  const current = await db.getKV('settings', null);
  if (!current && data.settings) await db.setKV('settings', data.settings);
  return result;
}
