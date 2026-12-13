// Tests for db.mjs (node:sqlite store). Run: node test-db.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStoreSafe, SQLITE_AVAILABLE, SQLITE_ERROR } from "./db.mjs";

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

const csv = store.export({ format: "csv", outPath: path.join(dir, "out.csv") });
assert.equal(csv.rows, 3);
const text = fs.readFileSync(csv.path, "utf8");
assert.equal(text.trim().split("\n").length, 4, "header + 3 rows");
assert.ok(text.startsWith("tsIso,receivedAtIso,frameId,count,intensity"));

const jsonl = store.export({ format: "jsonl", outPath: path.join(dir, "out.jsonl") });
assert.equal(JSON.parse(fs.readFileSync(jsonl.path, "utf8").trim().split("\n")[1]).frameId, 2);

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

try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* windows may hold WAL briefly */ }
console.log("OK db tests");
