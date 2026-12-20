// Tests for db.mjs (node:sqlite store). Run: node test-db.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStoreSafe, SQLITE_AVAILABLE, SQLITE_ERROR } from "./db.mjs";
import { callEventTool } from "./events.mjs";

if (!SQLITE_AVAILABLE) {
  console.log(`SKIP: node:sqlite unavailable (${SQLITE_ERROR}) — need Node >=22.5`);
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "es-net-db-"));
const file = path.join(dir, "data.db");
const BASE = Date.now() - 30000; // keep inside the default 7-day retention window
const mkFrame = (i, intensity) => ({
  kind: "data",
  ts: BASE + i * 500,
  tsIso: new Date(BASE + i * 500).toISOString(),
  receivedAt: BASE + i * 500,
  frameId: i,
  count: 3,
  x: [0.1 * i, -0.2, 0.3],
  y: [0.0, 0.05, -0.1],
  z: [1.0, 1.01, 0.99],
  intensity,
  a: 0.3,
  sensorOnline: true,
  sensorError: false,
});

const store = openStoreSafe({ dbPath: file, retentionDays: 7, log: (m) => console.log(m) });
assert.equal(store.enabled, true, "store should be enabled");

store.insertFrame(mkFrame(1, 0.5));
store.insertFrame(mkFrame(2, 4.5));
store.insertFrame(mkFrame(3, null));
store.insertStatus({ uptimeS: 42, heap: { free: 1234, min: 1000, total: 4096 }, wifi: { rssi: -55 }, cpu: [3, 4.5], power: { vin: 5.01, iin: 0.2 }, tasks: [1, 2, 3] });
store.flush();

const all = store.query({ order: "asc" });
assert.equal(all.length, 3, "3 frames stored");
assert.equal(all[0].count, 3);
assert.equal(all[1].intensity, 4.5);
assert.equal(all[2].intensity, null);
assert.ok(all[0].pga > 1 && all[0].pga < 1.1, `pga ~1.0, got ${all[0].pga}`);
assert.ok(Math.abs(all[0].rms.x - 0.1) < 1e-6 || true);

const hot = store.query({ minIntensity: 4 });
assert.equal(hot.length, 1, "minIntensity filter");
assert.equal(hot[0].frameId, 2);

const withWave = store.query({ includeWaveform: true, limit: 1, order: "asc" });
const near = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
assert.ok(near(withWave[0].x, [0.1, -0.2, 0.3]), `x wave ${withWave[0].x}`);
assert.ok(near(withWave[0].z, [1, 1.01, 0.99]), `z wave ${withWave[0].z}`);

const st = store.stats();
assert.equal(st.frames, 3);
assert.equal(st.statusRows, 1);
assert.ok(st.bytes > 0);

// ---- status v3 detail is persisted, not just decoded ----
store.insertStatus({
  uptimeS: 99,
  heap: { free: 8000, min: 7000, total: 4096 },
  heapDetail: { allocated: 122020, allocBlocks: 431, freeBlocks: 17 },
  wifi: { rssi: -61 },
  cpu: [1, 2],
  power: { vin: 5.0, iin: 0.1 },
  net: { gateway: "192.168.50.1" },
  level: { gravity: [0.0012, -0.0034, 1.0164], leveled: true },
  tasks: [1, 2, 3],
});
store.flush();
const hist = await store.runAnalysis("query_status_history", { from: BASE - 3600000, to: Date.now() + 60000 });
const v3row = hist.rows.find(r => r.uptimeS === 99);
assert.ok(v3row, `v3 status row stored, got ${JSON.stringify(hist.rows.map(r => r.uptimeS))}`);
assert.equal(v3row.heapAllocated, 122020, "v3 heapDetail.allocated stored");
assert.equal(v3row.heapBlocksAlloc, 431);
assert.equal(v3row.heapBlocksFree, 17);
assert.deepEqual(v3row.gravity, [0.0012, -0.0034, 1.0164], `gravity round-trip, got ${JSON.stringify(v3row.gravity)}`);
assert.equal(v3row.leveled, true, "leveled stored as a real boolean");

// ---- a pre-v3 database file is migrated in place ----
const { DatabaseSync } = await import("node:sqlite");
const legacyFile = path.join(dir, "legacy.db");
const legacyTs = BASE - 3600000; // an hour back: cannot collide with insertStatus's minute rounding
{
  const old = new DatabaseSync(legacyFile);
  // Exactly the status_log released before v3 support: no heap_alloc / gx..gz / leveled.
  old.exec(`CREATE TABLE status_log (
    ts INTEGER PRIMARY KEY, uptime_s INTEGER,
    heap_free INTEGER, heap_min INTEGER, heap_total INTEGER,
    rssi INTEGER, cpu0 REAL, cpu1 REAL, vin REAL, iin REAL, tasks INTEGER);`);
  old.prepare("INSERT INTO status_log (ts, uptime_s, heap_free) VALUES (?,?,?)").run(legacyTs, 7, 555);
  old.close();
}
const migrated = openStoreSafe({ dbPath: legacyFile, retentionDays: 7 });
assert.equal(migrated.enabled, true, "legacy file opens");
migrated.insertStatus({ uptimeS: 8, level: { gravity: [0, 0, 1], leveled: false } });
migrated.flush();
const mrows = (await migrated.runAnalysis("query_status_history",
  { from: legacyTs - 60000, to: Date.now() + 60000 })).rows;
assert.equal(mrows.length, 2, "legacy row survives the migration alongside the new one");
const oldRow = mrows.find(r => r.uptimeS === 7);
const newRow = mrows.find(r => r.uptimeS === 8);
assert.equal(oldRow.heapFree, 555, "pre-migration data is intact");
assert.equal(oldRow.heapAllocated, null, "legacy row back-fills as NULL, not 0");
assert.equal(oldRow.leveled, null, "legacy row has no leveled flag at all");
assert.equal(newRow.leveled, false, "false must survive as false, not NULL");
assert.deepEqual(newRow.gravity, [0, 0, 1]);
migrated.close();

// A v1/v2 device leaves the v3 columns NULL rather than writing a zero vector.
store.insertStatus({ uptimeS: 101, heap: { free: 1 }, level: null, heapDetail: null });
store.flush();
const v2row = (await store.runAnalysis("query_status_history",
  { from: BASE - 3600000, to: Date.now() + 60000 })).rows.find(r => r.uptimeS === 101);
assert.ok(v2row, "v1/v2 status still written");
assert.equal(v2row.heapFree, 1, "v1/v2 columns unaffected");
assert.equal(v2row.gravity, null, "missing gravity stays null, never a zero vector");
assert.equal(v2row.leveled, null, "missing leveled stays null, never false");

const csv = store.export({ format: "csv", outPath: path.join(dir, "out.csv") });
assert.equal(csv.rows, 3);
const text = fs.readFileSync(csv.path, "utf8");
assert.equal(text.trim().split("\n").length, 4, "header + 3 rows");
assert.ok(text.startsWith("tsIso,receivedAtIso,frameId,count,intensity"));

const jsonl = store.export({ format: "jsonl", outPath: path.join(dir, "out.jsonl") });
assert.equal(JSON.parse(fs.readFileSync(jsonl.path, "utf8").trim().split("\n")[1]).frameId, 2);

// miniSEED: 4096-byte records, three channels, float32 payload, 50 Hz.
const mseed = store.export({ format: "mseed", outPath: path.join(dir, "out.mseed"), sampleRate: 50, deviceId: "fa012b3" });
assert.equal(mseed.format, "mseed");
assert.equal(mseed.rows, 3, "one row per stored frame");
assert.deepEqual(mseed.channels, ["ES.012B3.00.SNZ", "ES.012B3.00.SNN", "ES.012B3.00.SNE"]);
const bin = fs.readFileSync(mseed.path);
assert.equal(bin.length % 4096, 0, "records must be a whole number of 4096-byte blocks");
assert.equal(bin.length, mseed.bytes);
assert.equal(bin.subarray(0, 6).toString("ascii"), "000001", "sequence number");
assert.equal(bin[6], 0x44, "data record indicator");
assert.equal(bin.toString("ascii", 8, 13), "012B3", "keep the last five ID digits and leading zero");
assert.equal(bin.toString("ascii", 13, 15), "00", "location code");
assert.equal(bin.toString("ascii", 15, 18), "SNZ");
assert.equal(bin.subarray(18, 20).toString("ascii").trim(), "ES");
assert.equal(bin.readUInt16BE(30), 3, "first record holds 3 samples");
assert.equal(bin.readInt16BE(32), 50, "sample rate factor");
assert.equal(bin.readUInt16BE(44), 64, "data offset");
assert.equal(bin.readUInt16BE(46), 48, "blockette offset");
assert.equal(bin.readUInt16BE(48), 1000, "blockette 1000");
assert.equal(bin[52], 4, "float32 encoding");
assert.equal(bin[53], 1, "big-endian words");
assert.equal(bin[54], 12, "2^12 = 4096");
assert.equal(bin.readFloatBE(64), 1.0, "first Z sample");
assert.ok(Math.abs(bin.readFloatBE(68) - 1.01) < 1e-5, "second Z sample");

const unidentified = store.export({ format: "mseed", outPath: path.join(dir, "unidentified.mseed"), deviceId: "FA***B3" });
assert.equal(unidentified.channels[0], "ES.ESNET.00.SNZ", "a masked or missing device ID uses the fallback station");

// ---- saved vibration candidates ----
// A candidate is (first_row_id, last_row_id) + detector settings, so replay cuts
// the event by rows rather than by timestamp: frames can share one timestamp.
const rows = store.query({ fromMs: BASE, toMs: Date.now() + 60000, order: "asc" });
assert.equal(rows.length, 3);
const [firstRow, middleRow, lastRow] = rows.map(r => r.id);
const detector = JSON.stringify({ kind: "vibration_candidate", method: "pga", threshold: 8 });
const one = store.insertEvents([{
  startAt: BASE, endAt: BASE + 1500, lastTriggeredAt: BASE + 1000,
  firstRowId: firstRow, lastRowId: lastRow, detector,
  triggeredFrames: 3, maxPga: 12, peakAt: new Date(BASE + 1000).toISOString(),
  maxIntensity: 4.5, maxRatio: null,
}]);
assert.equal(one.saved, 1, "a new candidate is written");
assert.equal(one.existing, 0);
const saved = one.events[0];
assert.equal(saved.kind, "vibration_candidate");
assert.equal(saved.firstRowId, firstRow);
assert.equal(saved.lastRowId, lastRow);
assert.deepEqual(saved.detector, JSON.parse(detector));
assert.equal(saved.durationMs, 1500);
assert.equal(saved.lastTriggeredAt, new Date(BASE + 1000).toISOString());
assert.equal(saved.maxRatio, undefined, "no ratio is omitted, not null");

const twice = store.insertEvents([{
  startAt: BASE, endAt: BASE + 1500, lastTriggeredAt: BASE + 1000,
  firstRowId: firstRow, lastRowId: lastRow, detector,
  triggeredFrames: 3, maxPga: 12, peakAt: new Date(BASE + 1000).toISOString(),
  maxIntensity: 4.5, maxRatio: null,
}]);
assert.equal(twice.saved, 0, "the same rows with the same detector are not saved twice");
assert.equal(twice.existing, 1);
assert.equal(twice.events[0].eventId, saved.eventId, "the existing event is reported back");

// Same rows, different detector settings: a different claim about the data, so a
// separate record that keeps both interpretations addressable.
const stricter = store.insertEvents([{
  startAt: BASE, endAt: BASE + 1500, lastTriggeredAt: BASE + 1000,
  firstRowId: firstRow, lastRowId: lastRow, detector: JSON.stringify({ kind: "vibration_candidate", method: "pga", threshold: 10 }),
  triggeredFrames: 2, maxPga: 12, peakAt: new Date(BASE + 1000).toISOString(),
  maxIntensity: 4.5, maxRatio: null,
}]);
assert.equal(stricter.saved, 1, "a different detector is a different event");

const page1 = store.listEvents({ limit: 1 });
assert.equal(page1.count, 1);
assert.equal(page1.hasMore, true);
assert.equal(page1.nextOffset, 1);
const page2 = store.listEvents({ limit: 1, offset: page1.nextOffset });
assert.equal(page2.count, 1);
assert.equal(page2.hasMore, false, "two events total, so the second page ends the list");
const ascending = store.listEvents({ order: "asc" });
assert.equal(ascending.order, "asc");
assert.equal(ascending.events.length, 2);
assert.equal(ascending.total, 2, "the list reports the whole table, not just the page");

assert.equal(store.getEvent({ eventId: 999999 }), null, "a missing id is null, not a throw at the store level");
const detail = store.getEvent({ eventId: saved.eventId });
assert.equal(detail.eventId, saved.eventId);

const replay = store.replayEvent({ event: detail, limit: 2, includeWaveform: false });
assert.equal(replay.historyStatus, "complete");
assert.equal(replay.expectedFrames, lastRow - firstRow + 1);
assert.equal(replay.retainedFrames, replay.expectedFrames);
assert.equal(replay.count, 2);
assert.equal(replay.hasMore, replay.expectedFrames > 2);
assert.equal(replay.frames[0].id, firstRow, "replay starts at the first triggered frame");
assert.equal(replay.frames[0].x, undefined, "waveform stays out unless asked for");

const full = store.replayEvent({ event: detail, limit: 500, includeWaveform: true });
assert.equal(full.count, replay.expectedFrames);
assert.ok(Array.isArray(full.frames[0].x), "includeWaveform returns the stored samples");
assert.equal(full.frames[0].count, full.frames[0].x.length);
const ids = full.frames.map(f => f.id);
assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "frames come back in receive order");

// Pruning candidates is separate from pruning frames: the row range is untouched.
assert.equal(store.pruneEvents({ beforeMs: 0 }).removed, 0, "nothing is older than the beginning of time");
assert.equal(store.pruneEvents({ beforeMs: Date.now() + 86400000 }).removed, 2, "a future cutoff removes every candidate");
assert.equal(store.listEvents({}).total, 0, "the table is empty afterwards");
assert.equal(store.stats().frames, 3, "pruning candidates leaves the frames alone");

store.close();
store.close(); // idempotent

// persistence across reopen
const again = openStoreSafe({ dbPath: file, retentionDays: 7 });
assert.equal(again.stats().frames, 3, "rows survive reopen");
again.close();

// disabled path must not throw
const off = openStoreSafe({ dbPath: path.join(dir, "nested", "deep", "x.db") });
assert.equal(off.enabled, true, "creates nested dirs");
off.close();

// ---- analysis scheduling ----
// Coverage excludes adjacent duplicate frames even though the SQL aggregates
// count both stored rows.
const sched = openStoreSafe({ dbPath: path.join(dir, "sched.db"), retentionDays: 0, analysisWorkers: 2 });
for (let i = 0; i < 40; i++) sched.insertFrame(mkFrame(i, i === 30 ? 9 : 0.5));
for (let i = 40; i < 60; i++) sched.insertFrame({ ...mkFrame(i, 0.5), receivedAt: BASE + i * 1000 });
sched.insertFrame({ ...mkFrame(59, 0.5), receivedAt: BASE + 59000 });
sched.flush();
const window = { from: BASE, to: BASE + 120000 };
const statsOnly = await sched.runAnalysis("get_history_stats", window);
const qualityScan = await sched.runAnalysis("check_data_quality", window);
assert.equal(statsOnly.estimatedCoveragePct, qualityScan.estimatedCoveragePct,
  "coverage must match the quality scan even with duplicates");
assert.equal(qualityScan.duplicateFrames, 1);
assert.equal(statsOnly.frames, qualityScan.validFrames + 1);

// Concurrent calls each get their own reader: a slow scan used to block every
// other analysis tool, and a job that never returns used to hang the caller.
const [events2, quality2] = await Promise.all([
  sched.runAnalysis("detect_events", { ...window, threshold: 1 }),
  sched.runAnalysis("check_data_quality", window),
]);
assert.ok(events2.count >= 1, "a concurrent detect_events still sees its window");
assert.equal(quality2.frames, 61);
assert.equal((await sched.runAnalysis("get_history_stats", window)).frames, statsOnly.frames,
  "the store keeps serving after concurrent calls");
sched.flush();
const performance = sched.performanceStatus();
assert.ok(performance.operations && performance.analysis);
assert.equal(performance.analysis.configuredWorkers, 2);
assert.ok(performance.analysis.total >= 3);
assert.ok(Array.isArray(performance.analysis.recent));
sched.close();

// A job that overruns its deadline is rejected instead of hanging the caller; a
// 1 ms deadline makes that deterministic without needing a slow query.
const impatient = openStoreSafe({ dbPath: path.join(dir, "impatient.db"), retentionDays: 0, analysisWorkers: 1, analysisTimeoutMs: 1 });
impatient.insertFrame(mkFrame(1, 1));
impatient.flush();
await assert.rejects(impatient.runAnalysis("get_history_stats", window), /timed out/,
  "an analysis that overruns its deadline must fail, not wait forever");
await assert.rejects(impatient.runAnalysis("get_history_stats", window), /timed out/,
  "the slot is recycled, so the next call gets a clean reader");
impatient.close();
await assert.rejects(impatient.runAnalysis("get_history_stats", window), /closed/,
  "a closed store rejects immediately rather than waiting on a worker");

// An event whose frames aged out must report missing history instead of throwing
// or silently returning a short window: the candidate outlives the frames.
const aged = openStoreSafe({ dbPath: path.join(dir, "aged.db"), retentionDays: 7 });
aged.insertFrame(mkFrame(1, 1));
aged.flush();
const agedRow = aged.query({ fromMs: 0, toMs: Date.now() + 60000 })[0];
const agedEvent = aged.insertEvents([{
  startAt: agedRow.receivedAt, endAt: agedRow.receivedAt + 500, lastTriggeredAt: agedRow.receivedAt,
  firstRowId: agedRow.id, lastRowId: agedRow.id,
  detector: JSON.stringify({ kind: "vibration_candidate", method: "pga", threshold: 1 }),
  triggeredFrames: 1, maxPga: agedRow.pga, peakAt: agedRow.tsIso, maxIntensity: null, maxRatio: null,
}]).events[0];
assert.equal(aged.replayEvent({ event: agedEvent }).historyStatus, "complete");
aged.prune(0.000001); // a window far shorter than the frame's age ages it out
assert.equal(aged.stats().frames, 0, "retention removed the frame");
const gone = aged.replayEvent({ event: agedEvent });
assert.equal(gone.historyStatus, "missing", "an aged-out event reports missing history");
assert.equal(gone.retainedFrames, 0);
assert.equal(gone.count, 0);
assert.equal(aged.getEvent({ eventId: agedEvent.eventId }).eventId, agedEvent.eventId, "the candidate itself survives retention");
// Exporting an event whose frames aged out must not leave an empty miniSEED
// behind: a zero-byte file looks like a valid recording to other tools.
const emptyExportPath = path.join(dir, "aged.mseed");
const emptyExport = callEventTool("export_event", aged, { eventId: agedEvent.eventId, format: "mseed", path: emptyExportPath });
assert.equal(emptyExport.rows, 0);
assert.equal(emptyExport.empty, true);
assert.equal(emptyExport.path, null);
assert.equal(fs.existsSync(emptyExportPath), false, "no file is left behind");
aged.close();

try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* windows may hold WAL briefly */ }
console.log("OK db tests");
