import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createWriteQueue, openAsyncStore, HISTORY_CAP, HISTORY_MS, FRAME_MS } from './async-store.mjs';
import { LiveBuffer, queryGaps } from './live-buffer.mjs';
import { openStoreSafe, SQLITE_AVAILABLE } from './db.mjs';

const start = Math.floor(Date.now() / 60000) * 60000 - 2 * 86400000;
const frame = id => ({ frameId: id, receivedAt: start + id * FRAME_MS, ts: start + id * FRAME_MS - 50,
  x: [1], y: [2], z: [3], sensorOnline: true });
const ring = new LiveBuffer(HISTORY_CAP, HISTORY_MS);
for (let i = 0; i <= 3600; i++) ring.push(i, start + i * 500);
assert.equal(ring.length, 3600);
assert.equal(ring.oldestAt, start + 500);
assert.deepEqual(ring.snapshot(start + 1800000, 1000), [3598, 3599, 3600]);
assert.deepEqual(ring.snapshot(start + 3600001), []);
assert.equal(ring.latest, null);

// Hold a transaction while a full 30 minutes of subsequent data accumulate.
let release, now = start;
const gate = new Promise(resolve => { release = resolve; });
const records = [];
const queue = createWriteQueue({ now: () => now, write: async batch => {
  await gate;
  records.push(...batch);
  return batch.filter(r => r.frame).length;
} });
queue.enqueue({ frame: frame(0) });
const first = queue.flush();
for (let i = 1; i <= 3600; i++) {
  now = start + i * 500;
  queue.enqueue({ frame: frame(i) });
  if (i % 4 === 0) queue.enqueue({ atMs: now, status: { uptimeS: i / 2 } });
}
assert.equal(queue.status().pendingFrames, 3601);
assert.equal(queue.status().inFlight, 1);
assert.equal(queue.status().droppedFrames, 0);
release();
await first;
await queue.flush();
assert.deepEqual(records.filter(r => r.frame).map(r => r.frame.frameId), Array.from({ length: 3601 }, (_, i) => i));
assert.equal(queue.status().pending, 0);
queue.stop();

// Age and capacity evictions must be observable, including the lost ID range.
const dropped = [], committed = [];
const small = createWriteQueue({ capacity: 3, now: () => now, onDiagnostic: g => dropped.push(g),
  write: async batch => { committed.push(...batch); return batch.filter(r => r.frame).length; } });
for (let i = 1; i <= 5; i++) small.enqueue({ frame: frame(i) });
assert.equal(small.status().pendingFrames, 3);
assert.equal(small.status().droppedFrames, 2);
assert.equal(dropped[0].firstFrameId, 1);
assert.equal(dropped[0].lastFrameId, 2);
await small.flush();
small.enqueue({ frame: frame(6) });
now += HISTORY_MS + 1;
await small.flush();
small.stop();
assert.deepEqual(committed.filter(r => r.frame).map(r => r.frame.frameId), [3, 4, 5]);
assert.deepEqual(committed.filter(r => r.gap).map(r => r.gap.droppedFrames), [2, 1]);

if (SQLITE_AVAILABLE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-net-recording-'));
  const dbPath = path.join(dir, 'recording.db');
  const opts = { dbPath, retentionDays: 0 };
  const store = await openAsyncStore({ ...opts, identity: true });
  assert.ok(store.enabled, store.reason);
  try {
    for (const i of [0, 1, 2]) {
      const atMs = start + i * 60000;
      store.enqueue({ atMs, status: { uptimeS: i * 60 }, info: { hostname: 'private' }, frame: frame(i),
        gap: { kind: 'missing_ids', atMs, missingIds: i + 1 } });
    }
    const [stats, page] = await Promise.all([store.stats(), queryGaps(store, ring, { from: start, to: start + 120000, limit: 1 })]);
    assert.equal(stats.frames, 3);
    assert.equal(stats.statusRows, 3);
    assert.equal(stats.identityRows, 3);
    assert.equal((await store.latestIdentity()).ts, start + 120000);
    assert.equal(page.total, 2);
    assert.equal(page.missingIds, 3);
    assert.equal(page.records[0].atMs, start + 60000);
    assert.equal(page.nextOffset, 1);
    assert.doesNotMatch(JSON.stringify(page), /private/);
    await assert.rejects(queryGaps(store, ring, { from: start, to: start }), /Invalid/);
    store.enqueue({ frame: frame(3) });
  } finally { await store.close(); }
  const reopened = openStoreSafe(opts);
  try {
    assert.equal(reopened.stats().frames, 4);
    const query = { from: start, to: start + 180000, limit: 100, offset: 0 };
    assert.equal(reopened.gapDiagnostics(query).total, 3);
    const scan = { fromMs: start, toMs: start + 1500, limit: 1 };
    const firstRow = reopened.scanExtents(scan)[0];
    const secondRow = reopened.scanExtents({ ...scan, after: { recvAt: firstRow.recv_at, id: firstRow.id } })[0];
    assert.equal(secondRow.id, firstRow.id + 1, 'even one-row pages must advance');
    assert.throws(() => reopened.writeBatch([{ frame: frame(4) }, { gap: { atMs: start, kind: null } }]));
    assert.equal(reopened.stats().frames, 4);
    assert.equal(reopened.query().length, 4, 'the partial batch must roll back');
    reopened.prune(1);
    assert.equal(reopened.gapDiagnostics(query).total, 0);
    assert.equal(reopened.stats().frames, 0);
  } finally {
    reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log('OK recording buffers, overflow diagnostics and commit barriers');
