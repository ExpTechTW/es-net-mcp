import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { analyze } from './analysis.mjs';
import { exportRows } from './db.mjs';

// One read-only reader reused for many jobs: db.mjs serializes requests, and each
// job runs inside its own read transaction so it sees one consistent WAL snapshot
// while the SSE reader keeps writing.
const db = new DatabaseSync(workerData.file, { readOnly: true });
db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=3000;');

parentPort.on('message', ({ id, name, options }) => {
  let reply;
  const started = process.hrtime.bigint();
  try {
    db.exec('BEGIN');
    const result = name === 'export_history' ? exportRows(db, options) : analyze(db, name, options);
    db.exec('COMMIT');
    reply = { id, ok: true, result, durationMs: Number(process.hrtime.bigint() - started) / 1e6 };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    reply = { id, ok: false, error: String((e && e.message) || e),
      durationMs: Number(process.hrtime.bigint() - started) / 1e6 };
  }
  parentPort.postMessage(reply);
});
