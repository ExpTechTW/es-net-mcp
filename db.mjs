// Local micro-database for ES-Net MCP (single SQLite file via node:sqlite).
// Stores one row per DATA frame (summary stats + packed waveform) and a throttled
// STATUS log, so history survives restarts and can be queried/exported later.
// Zero npm dependencies: node:sqlite is a built-in (Node >=22.5, flag-free >=23.4).
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { Worker } from 'node:worker_threads';
import { analyze, analysisOptions, eventFrameWhere, eventPeakIso } from './analysis.mjs';
import { intensityBucket } from './decode.mjs';
import { createMseedWriter, stationFromDeviceId } from './mseed.mjs';

let DatabaseSync = null;
let sqliteError = null;
try { ({ DatabaseSync } = await import("node:sqlite")); } catch (e) { sqliteError = e; }

export const SQLITE_AVAILABLE = !!DatabaseSync;
export const SQLITE_ERROR = sqliteError ? String(sqliteError && sqliteError.message || sqliteError) : null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS frames (
  id        INTEGER PRIMARY KEY,
  ts        INTEGER NOT NULL,   -- device timestamp (ms since epoch)
  recv_at   INTEGER NOT NULL,   -- host receive time (ms since epoch)
  frame_id  INTEGER,
  n         INTEGER NOT NULL,   -- samples in this frame
  intensity REAL,
  a         REAL,
  pga       REAL,               -- max |v| in this frame
  rms_x REAL, rms_y REAL, rms_z REAL,
  pk_x  REAL, pk_y  REAL, pk_z  REAL,
  online    INTEGER,
  err       INTEGER,
  wav       BLOB                -- interleaved float32 x,y,z (12 bytes per sample)
);
CREATE INDEX IF NOT EXISTS ix_frames_ts   ON frames(ts);
CREATE INDEX IF NOT EXISTS ix_frames_recv ON frames(recv_at);
CREATE TABLE IF NOT EXISTS status_log (
  ts        INTEGER PRIMARY KEY, -- host time rounded to the minute (INSERT OR REPLACE)
  uptime_s  INTEGER,
  heap_free INTEGER, heap_min INTEGER, heap_total INTEGER,
  rssi      INTEGER,
  cpu0 REAL, cpu1 REAL,
  vin  REAL, iin  REAL,
  tasks     INTEGER,
  -- status v3: heapDetail + level (gravity vector and leveled flag). NULL before a
  -- v3 status frame arrives, so v1/v2 devices simply leave these columns empty.
  heap_alloc INTEGER, heap_blocks_alloc INTEGER, heap_blocks_free INTEGER,
  gx REAL, gy REAL, gz REAL, leveled INTEGER
);
CREATE TABLE IF NOT EXISTS net_log (
  ts        INTEGER PRIMARY KEY, -- host time rounded to the minute (INSERT OR REPLACE)
  ssid      TEXT, bssid TEXT, ip TEXT,
  gateway   TEXT, netmask TEXT, dns TEXT,
  auth      INTEGER, phy INTEGER, tx_dbm REAL,
  disconnects INTEGER, last_reason INTEGER,
  hostname  TEXT, chip_id TEXT, model TEXT, fw TEXT
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS gap_log (
  id INTEGER PRIMARY KEY,
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  missing_ids INTEGER NOT NULL,
  details TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_gap_log_at ON gap_log(at_ms);
`;

// Saved vibration candidates. Kept separate from SCHEMA because it references
// frames(id) bounds rather than owning any waveform: a candidate is a pair of
// row ids plus the detector settings that produced it.
export const EVENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id                INTEGER PRIMARY KEY,
  start_at          INTEGER NOT NULL, -- receive time of the first triggered frame
  end_at            INTEGER NOT NULL, -- exclusive end of the candidate window
  last_triggered_at INTEGER NOT NULL, -- receive time of the last triggered frame
  first_row_id      INTEGER NOT NULL, -- frames.id of the first triggered frame
  last_row_id       INTEGER NOT NULL, -- frames.id of the last triggered frame
  detector          TEXT    NOT NULL,
  triggered_frames  INTEGER NOT NULL,
  max_pga           REAL    NOT NULL,
  peak_at           TEXT    NOT NULL,
  max_intensity     REAL,
  max_ratio         REAL,
  saved_at          INTEGER NOT NULL,
  UNIQUE (first_row_id, last_row_id, detector)
);
CREATE INDEX IF NOT EXISTS ix_events_start ON events(start_at);
`;

export function defaultDbPath() {
  const home = os.homedir();
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(base, "es-net-mcp", "data.db");
  }
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "es-net-mcp", "data.db");
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "es-net-mcp", "data.db");
}

function packWave(d) {
  const n = Math.min(d.x?.length || 0, d.y?.length || 0, d.z?.length || 0);
  if (!n) return null;
  const buf = Buffer.allocUnsafe(n * 12);
  for (let i = 0; i < n; i++) {
    buf.writeFloatLE(d.x[i] || 0, i * 12);
    buf.writeFloatLE(d.y[i] || 0, i * 12 + 4);
    buf.writeFloatLE(d.z[i] || 0, i * 12 + 8);
  }
  return buf;
}

function unpackWave(buf, n) {
  const x = new Array(n), y = new Array(n), z = new Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = buf.readFloatLE(i * 12);
    y[i] = buf.readFloatLE(i * 12 + 4);
    z[i] = buf.readFloatLE(i * 12 + 8);
  }
  return { x, y, z };
}

function frameStats(d) {
  const n = Math.min(d.x?.length || 0, d.y?.length || 0, d.z?.length || 0);
  const sum = { x: 0, y: 0, z: 0 };
  const peak = { x: 0, y: 0, z: 0 };
  let pga = 0;
  for (let i = 0; i < n; i++) {
    const vx = d.x[i], vy = d.y[i], vz = d.z[i];
    sum.x += vx * vx; sum.y += vy * vy; sum.z += vz * vz;
    if (Math.abs(vx) > peak.x) peak.x = Math.abs(vx);
    if (Math.abs(vy) > peak.y) peak.y = Math.abs(vy);
    if (Math.abs(vz) > peak.z) peak.z = Math.abs(vz);
    const m = Math.hypot(vx, vy, vz);
    if (m > pga) pga = m;
  }
  const rms = (s) => (n ? Math.sqrt(s / n) : null);
  return {
    n,
    pga: n ? pga : null,
    rms_x: rms(sum.x), rms_y: rms(sum.y), rms_z: rms(sum.z),
    pk_x: n ? peak.x : null, pk_y: n ? peak.y : null, pk_z: n ? peak.z : null,
  };
}

function parseTime(v, fallback) {
  if (v == null || v === "") return fallback;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v).trim();
  const t = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  if (!Number.isSafeInteger(t) || !Number.isFinite(new Date(t).getTime())) throw new Error('Invalid time');
  return t;
}

function timeRange(fromMs, toMs, timeField) {
  const from = parseTime(fromMs, -8640000000000000), to = parseTime(toMs, 8640000000000000);
  if (from > to) throw new Error('from must not exceed to');
  return { from, to, column: timeField === 'device' ? 'ts' : 'recv_at' };
}
const summaryColumns = 'id,ts,recv_at,frame_id,n,intensity,a,pga,rms_x,rms_y,rms_z,pk_x,pk_y,pk_z,online,err';

const mapFrame = (r, includeWaveform) => {
  const out = {
    id: r.id,
    ts: r.ts, tsIso: new Date(r.ts).toISOString(),
    receivedAt: r.recv_at, receivedAtIso: new Date(r.recv_at).toISOString(),
    frameId: r.frame_id, count: r.n,
    intensity: r.intensity, a: r.a, pga: r.pga,
    rms: { x: r.rms_x, y: r.rms_y, z: r.rms_z },
    peak: { x: r.pk_x, y: r.pk_y, z: r.pk_z },
    sensorOnline: !!r.online, sensorError: !!r.err,
  };
  if (includeWaveform && r.wav && r.n > 0) Object.assign(out, unpackWave(Buffer.from(r.wav), r.n));
  return out;
};

// Keyset paging keeps memory bounded on large exports and works on early
// node:sqlite releases that have no iterate().
function* eachFrame(db, { from, to, column, includeWaveform, pageSize = 2048 }) {
  const page = db.prepare(`SELECT ${includeWaveform ? '*' : summaryColumns} FROM frames WHERE (${column}, id) > (?, ?) AND ${column} <= ? ORDER BY ${column}, id LIMIT ?`);
  let time = from, id = 0;
  for (;;) {
    const rows = page.all(time, id, to, pageSize);
    for (const r of rows) yield mapFrame(r, includeWaveform);
    if (rows.length < pageSize) return;
    time = rows.at(-1)[column];
    id = rows.at(-1).id;
  }
}

function exportStation(db, range, deviceId, identity) {
  const live = stationFromDeviceId(deviceId) ?? 'ESNET';
  if (!identity) return live;

  // net_log uses receive minutes even when the export filters on device time.
  const { from, to } = range.column === 'recv_at' ? range : db.prepare(
    'SELECT MIN(recv_at) AS "from", MAX(recv_at) AS "to" FROM frames WHERE ts BETWEEN ? AND ?'
  ).get(range.from, range.to);
  if (from == null) return live;
  const ids = db.prepare(`SELECT DISTINCT UPPER(chip_id) AS id FROM net_log
    WHERE ts BETWEEN ? AND ? AND chip_id IS NOT NULL AND chip_id <> '' LIMIT 2`)
    .all(Math.floor(from / 60000) * 60000, to);
  // A single station label would misattribute a recording spanning two devices.
  if (ids.length > 1) return 'ESNET';
  return stationFromDeviceId(ids[0]?.id) ?? live;
}

const CSV_COLUMNS = ["tsIso", "receivedAtIso", "frameId", "count", "intensity", "a", "pga", "rms_x", "rms_y", "rms_z", "pk_x", "pk_y", "pk_z", "sensorOnline", "sensorError"];
// Streamed page by page: a multi-day export never builds the whole file in memory.
export const exportRows = (db, { format = "csv", fromMs, toMs, timeField, outPath = null, includeWaveform = false, limit = 0, sampleRate = 50, deviceId, identity = false } = {}) => {
  const range = timeRange(fromMs, toMs, timeField);
  const requested = String(format).toLowerCase();
  const fmt = requested === "jsonl" ? "jsonl" : requested === "mseed" ? "mseed" : "csv";
  const station = fmt === 'mseed' ? exportStation(db, range, deviceId, identity) : null;
  const prefix = station ? `es-net-history-${station}` : 'es-net-history';
  const target = outPath || path.join(os.tmpdir(), `${prefix}-${Date.now()}.${fmt}`);

  // miniSEED needs the waveform and a fixed sampling rate, so it has its own
  // pass over the frames instead of the streaming text writer below.
  if (fmt === "mseed") {
    const writer = createMseedWriter({ outPath: target, rate: sampleRate, station });
    let counted = 0, first = null, last = null;
    let summary;
    try {
      for (const r of eachFrame(db, { ...range, includeWaveform: true })) {
        writer.pushFrame(r.ts, r);
        counted++;
        if (first == null) first = r.tsIso;
        last = r.tsIso;
        if (limit && counted >= limit) break;
      }
    } finally {
      summary = writer.close();
    }
    return {
      path: target, format: fmt, rows: counted, bytes: summary.bytes,
      records: summary.records, samples: summary.samples,
      channels: summary.traces.map((t) => `${t.network}.${t.station}.${t.location}.${t.channel}`),
      sampleRate, firstFrameAt: first, lastFrameAt: last,
    };
  }

  const fd = fs.openSync(target, "wx");
  let rows = 0, bytes = 0;
  let chunk = '';
  const drain = () => {
    if (!chunk) return;
    fs.writeFileSync(fd, chunk, 'utf8');
    bytes += Buffer.byteLength(chunk);
    chunk = '';
  };
  try {
    if (fmt === "csv") chunk = `${CSV_COLUMNS.join(",")}\n`;
    for (const r of eachFrame(db, { ...range, includeWaveform: fmt === 'jsonl' && includeWaveform })) {
      chunk += fmt === "jsonl" ? `${JSON.stringify(r)}\n` : [
        r.tsIso, r.receivedAtIso, r.frameId ?? "", r.count, r.intensity ?? "", r.a ?? "", r.pga ?? "",
        r.rms.x ?? "", r.rms.y ?? "", r.rms.z ?? "", r.peak.x ?? "", r.peak.y ?? "", r.peak.z ?? "",
        r.sensorOnline ? 1 : 0, r.sensorError ? 1 : 0,
      ].join(",") + "\n";
      rows++;
      if (chunk.length >= 65536) drain();
      if (limit && rows >= limit) break;
    }
    drain();
  } finally { fs.closeSync(fd); }
  return { path: target, format: fmt, rows, bytes };
};

// openStore: returns a store handle. Never throws: on any failure it returns
// { enabled:false, reason } so the MCP server keeps working without persistence.
export function openStoreSafe({ dbPath, retentionDays = 7, identity = false, log = null,
  analysisWorkers = 2, analysisTimeoutMs = 60000 } = {}) {
  const say = (m) => log && log(m);
  const workers = Math.min(Math.max(Number(analysisWorkers) || 2, 1), 8);
  // The CLI and config file enforce a 1000 ms floor; the store itself only needs
  // the deadline to be positive, so tests can drive the timeout path directly.
  const timeoutMs = Number(analysisTimeoutMs) > 0 ? Number(analysisTimeoutMs) : 60000;
  const storeStartedAt = Date.now();
  const operationPerf = { total: 0, slowCount: 0, maxMs: 0, durations: [], recent: [], byName: {} };
  const analysisPerf = {
    active: 0, maxActive: 0, total: 0, slowCount: 0, maxWaitMs: 0,
    durations: [], waitMs: [], workerMs: [], recent: [], byName: {},
  };
  const percentile = (values, p) => {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const summarizeValues = (values) => {
    if (!values.length) return { count: 0, meanMs: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    const sum = values.reduce((n, value) => n + value, 0);
    return {
      count: values.length,
      meanMs: Math.round(sum / values.length * 100) / 100,
      p95Ms: Math.round(percentile(values, 0.95) * 100) / 100,
      p99Ms: Math.round(percentile(values, 0.99) * 100) / 100,
      maxMs: Math.round(Math.max(...values) * 100) / 100,
    };
  };
  const recordAnalysis = ({ name, waitMs, durationMs, workerMs, error = false }) => {
    const wait = Math.round(waitMs * 100) / 100;
    const duration = Math.round(durationMs * 100) / 100;
    const worker = workerMs == null ? null : Math.round(workerMs * 100) / 100;
    analysisPerf.active = Math.max(0, analysisPerf.active - 1);
    analysisPerf.total++;
    if (duration >= 250) analysisPerf.slowCount++;
    if (analysisPerf.waitMs.length >= 100) analysisPerf.waitMs.shift();
    analysisPerf.waitMs.push(wait);
    if (analysisPerf.durations.length >= 100) analysisPerf.durations.shift();
    analysisPerf.durations.push(duration);
    if (worker != null) {
      if (analysisPerf.workerMs.length >= 100) analysisPerf.workerMs.shift();
      analysisPerf.workerMs.push(worker);
    }
    const item = analysisPerf.byName[name] ?? { count: 0, slowCount: 0, totalMs: 0, maxMs: 0, maxWaitMs: 0 };
    item.count++;
    item.totalMs = Math.round((item.totalMs + duration) * 100) / 100;
    item.maxMs = Math.max(item.maxMs, duration);
    item.maxWaitMs = Math.max(item.maxWaitMs, wait);
    if (duration >= 250) item.slowCount++;
    analysisPerf.byName[name] = item;
    if (analysisPerf.recent.length >= 100) analysisPerf.recent.shift();
    analysisPerf.recent.push({ at: new Date(Date.now()).toISOString(), name,
      waitMs: wait, durationMs: duration, workerMs: worker, slow: duration >= 250, error });
  };
  const observeDbOperation = (name, fn) => {
    const started = process.hrtime.bigint();
    const atMs = Date.now();
    let error = null;
    try { return fn(); }
    catch (e) { error = e; throw e; }
    finally {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const rounded = Math.round(ms * 100) / 100;
      operationPerf.total++;
      operationPerf.maxMs = Math.max(operationPerf.maxMs, rounded);
      if (operationPerf.durations.length >= 100) operationPerf.durations.shift();
      operationPerf.durations.push(rounded);
      const item = operationPerf.byName[name] ?? { count: 0, slowCount: 0, totalMs: 0, maxMs: 0 };
      item.count++;
      item.totalMs = Math.round((item.totalMs + rounded) * 100) / 100;
      item.maxMs = Math.max(item.maxMs, rounded);
      if (rounded >= 250) {
        operationPerf.slowCount++;
        item.slowCount++;
      }
      operationPerf.byName[name] = item;
      if (operationPerf.recent.length >= 100) operationPerf.recent.shift();
      operationPerf.recent.push({ at: new Date(atMs).toISOString(), name,
        durationMs: rounded, slow: rounded >= 250, error: !!error });
    }
  };
  if (!DatabaseSync) {
    return { enabled: false, reason: `node:sqlite unavailable (${SQLITE_ERROR || "unknown"}); need Node >=22.5 (>=23.4 flag-free)` };
  }
  const file = dbPath || defaultDbPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec("PRAGMA synchronous=NORMAL;");
    db.exec("PRAGMA busy_timeout=3000;");
    db.exec(SCHEMA);
    db.exec(EVENTS_SCHEMA);

    // The v3 status columns were added after the first release, so a database
    // created earlier needs them APPENDED; CREATE TABLE IF NOT EXISTS will not
    // touch an existing table. sqlite has no ADD COLUMN IF NOT EXISTS, so check
    // table_info first and keep this list in step with the status_log schema.
    const statusColumns = new Set(db.prepare("PRAGMA table_info(status_log)").all().map((c) => c.name));
    for (const [name, type] of [["heap_alloc", "INTEGER"], ["heap_blocks_alloc", "INTEGER"],
      ["heap_blocks_free", "INTEGER"], ["gx", "REAL"], ["gy", "REAL"], ["gz", "REAL"], ["leveled", "INTEGER"]]) {
      if (!statusColumns.has(name)) db.exec(`ALTER TABLE status_log ADD COLUMN ${name} ${type}`);
    }

    // 1.22.2 added event attributes after the first release; append them when
    // missing. sqlite has no ADD COLUMN IF NOT EXISTS, so check table_info first.
    const eventColumns = new Set(db.prepare("PRAGMA table_info(events)").all().map((c) => c.name));
    for (const [name, type] of [["category", "TEXT"], ["confidence", "REAL"], ["source", "TEXT"], ["notes", "TEXT"]]) {
      if (!eventColumns.has(name)) db.exec(`ALTER TABLE events ADD COLUMN ${name} ${type}`);
    }

    const stInsertFrame = db.prepare(`INSERT INTO frames
      (ts, recv_at, frame_id, n, intensity, a, pga, rms_x, rms_y, rms_z, pk_x, pk_y, pk_z, online, err, wav)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const stInsertStatus = db.prepare(`INSERT OR REPLACE INTO status_log
      (ts, uptime_s, heap_free, heap_min, heap_total, rssi, cpu0, cpu1, vin, iin, tasks,
       heap_alloc, heap_blocks_alloc, heap_blocks_free, gx, gy, gz, leveled)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const stInsertIdentity = db.prepare(`INSERT OR REPLACE INTO net_log
      (ts, ssid, bssid, ip, gateway, netmask, dns, auth, phy, tx_dbm, disconnects, last_reason, hostname, chip_id, model, fw)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const stInsertGap = db.prepare('INSERT INTO gap_log(at_ms,kind,missing_ids,details) VALUES (?,?,?,?)');
    const stInsertEvent = db.prepare(`INSERT INTO events
      (start_at, end_at, last_triggered_at, first_row_id, last_row_id, detector, triggered_frames,
       max_pga, peak_at, max_intensity, max_ratio, saved_at, category, confidence, source, notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const stEventIdentity = db.prepare('SELECT * FROM events WHERE first_row_id = ? AND last_row_id = ? AND detector = ?');
    const stEventById = db.prepare('SELECT * FROM events WHERE id = ?');
    const stEventReplay = db.prepare(`SELECT ${summaryColumns} FROM frames
      WHERE ${eventFrameWhere} ORDER BY recv_at, id LIMIT ? OFFSET ?`);
    const stEventReplayWave = db.prepare(`SELECT ${summaryColumns},wav FROM frames
      WHERE ${eventFrameWhere} ORDER BY recv_at, id LIMIT ? OFFSET ?`);
    const stEventReplayCount = db.prepare(`SELECT COUNT(*) AS c, MIN(id) AS firstId, MAX(id) AS lastId
      FROM frames WHERE ${eventFrameWhere}`);
    const stEventLastRow = db.prepare('SELECT recv_at FROM frames WHERE id = ?');
    // COUNT(*) on a 300 MB frames table reads every page and has made
    // get_db_stats take longer than the caller's timeout. Keep the count in a
    // meta row, maintain it on insert/prune, and backfill it once in the
    // background for databases created before this counter existed.
    const stMetaGet = db.prepare('SELECT v FROM meta WHERE k = ?');
    const stMetaSet = db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
    let frameCount = null;
    try {
      const row = stMetaGet.get('frame_count');
      const saved = Number(row?.v);
      if (Number.isFinite(saved) && saved >= 0) frameCount = saved;
    } catch { /* meta may be missing on an old file */ }
    const rememberFrameCount = (n) => {
      frameCount = n;
      try { stMetaSet.run('frame_count', String(n)); } catch { /* counting still works in memory */ }
    };
    const warmFrameCount = () => {
      if (frameCount != null) return;
      try { rememberFrameCount(Number(db.prepare('SELECT COUNT(*) AS c FROM frames').get().c || 0)); } catch { /* leave null */ }
    };
    if (frameCount == null) {
      const warm = setTimeout(warmFrameCount, 0);
      warm.unref?.();
    }

    let queue = [];
    let lastFlush = 0;
    let closed = false;

    // One transaction per worker message. A failed transaction must propagate
    // to the queue owner, which retains the batch until COMMIT succeeds.
    const writeBatchInternal = (records) => {
      if (closed) throw new Error('database closed');
      let added = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const { frame: d, status, info, atMs, gap } of records) {
          if (gap) stInsertGap.run(gap.atMs, gap.kind, gap.missingIds ?? 0, JSON.stringify(gap));
          if (status) {
            writeStatus(status, atMs);
            if (identity) writeIdentity(status, info, atMs);
          }
          if (!d) continue;
          const s = frameStats(d);
          stInsertFrame.run(
            d.ts ?? d.receivedAt ?? Date.now(),
            d.receivedAt ?? Date.now(),
            d.frameId ?? null,
            s.n,
            d.intensity ?? null,
            d.a ?? null,
            s.pga,
            s.rms_x, s.rms_y, s.rms_z,
            s.pk_x, s.pk_y, s.pk_z,
            d.sensorOnline ? 1 : 0,
            d.sensorError ? 1 : 0,
            s.n ? packWave(d) : null,
          );
          added++;
        }
        if (added && frameCount != null) stMetaSet.run('frame_count', String(frameCount + added));
        db.exec("COMMIT");
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw e;
      }
      if (frameCount != null) frameCount += added;
      lastFlush = Date.now();
      return added;
    };
    const writeBatch = (records) => observeDbOperation('writeBatch', () => writeBatchInternal(records));

    const flush = () => {
      if (!queue.length || closed) return 0;
      const written = writeBatch(queue);
      queue = [];
      return written;
    };

    const prune = (days = retentionDays) => {
      if (!days || days <= 0) return 0;
      const cutoff = Date.now() - days * 86400000;
      db.exec('BEGIN IMMEDIATE');
      try {
        const removed = Number(db.prepare('DELETE FROM frames WHERE recv_at < ?').run(cutoff).changes);
        const status = db.prepare('DELETE FROM status_log WHERE ts < ?').run(cutoff);
        const net = db.prepare('DELETE FROM net_log WHERE ts < ?').run(cutoff);
        const gaps = db.prepare('DELETE FROM gap_log WHERE at_ms < ?').run(cutoff);
        const next = frameCount == null ? null : Math.max(0, frameCount - removed);
        if (removed && next != null) stMetaSet.run('frame_count', String(next));
        db.exec('COMMIT');
        frameCount = next;
        return removed + Number(status.changes) + Number(net.changes) + Number(gaps.changes);
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* original failure wins */ }
        throw error;
      }
    };

    let pruned = 0;
    try { pruned = prune(); } catch { /* ignore */ }
    const timer = setInterval(() => {
      try { flush(); prune(); } catch { /* ignore */ }
    }, 60000);
    if (timer.unref) timer.unref();

    const queryInternal = ({ fromMs, toMs, timeField, limit = 100, offset = 0, order = "desc", minIntensity = null, includeWaveform = false, maxLimit = 5000 } = {}) => {
      flush();
      const lim = Math.min(Math.max(Number(limit) || 100, 1), maxLimit);
      const off = Math.max(Number(offset) || 0, 0);
      const dir = String(order).toLowerCase() === "asc" ? "ASC" : "DESC";
      const { from, to, column } = timeRange(fromMs, toMs, timeField);
      const where = [`${column} BETWEEN ? AND ?`];
      const params = [from, to];
      if (minIntensity != null && Number.isFinite(Number(minIntensity))) { where.push("intensity >= ?"); params.push(Number(minIntensity)); }
      const sql = `SELECT ${includeWaveform ? '*' : summaryColumns} FROM frames WHERE ${where.join(' AND ')} ORDER BY ${column} ${dir}, id ${dir} LIMIT ? OFFSET ?`;
      const rows = db.prepare(sql).all(...params, lim, off);
      return rows.map((r) => mapFrame(r, includeWaveform));
    };
    const query = (args) => observeDbOperation('query', () => queryInternal(args));

    // Availability scan without OFFSET: the cursor is the last (recv_at, id) the
    // caller consumed, so every page starts with an index seek on ix_frames_recv
    // instead of re-walking the preceding history. LIMIT/OFFSET is O(n^2) here:
    // on a ~370k-row history it held the event loop for ~13 s per call.
    // Returns the three raw columns the span builder needs (no waveform, no mapFrame).
    const scanExtentsInternal = ({ fromMs, toMs, after = null, limit = 5000 }) => {
      flush();
      const lim = Math.min(Math.max(Number(limit) || 5000, 1), 5000);
      return db.prepare(`SELECT id, recv_at, n FROM frames
        WHERE (recv_at,id) > (?,?) AND recv_at <= ? ORDER BY recv_at, id LIMIT ?`)
        .all(after?.recvAt ?? fromMs, after?.id ?? 0, toMs, lim);
    };
    const scanExtents = (args) => observeDbOperation('scanExtents', () => scanExtentsInternal(args));

    // Preserve every point and peak without loading the waveform BLOBs.
    const trendPointsInternal = ({ fromMs, toMs }) => {
      flush();
      return db.prepare(`SELECT ts,recv_at AS t,intensity,a FROM frames WHERE recv_at >= ? AND recv_at < ?
        ORDER BY recv_at,id`).all(fromMs, toMs).map(r => ({ ...r, bucket: intensityBucket(r.intensity) }));
    };
    const trendPoints = (args) => observeDbOperation('trendPoints', () => trendPointsInternal(args));

    const statsInternal = () => {
      flush();
      const one = (sql, ...p) => db.prepare(sql).get(...p);
      // Separate seeks let SQLite take each edge of ix_frames_recv directly.
      const f = one('SELECT (SELECT MIN(recv_at) FROM frames) AS a, (SELECT MAX(recv_at) FROM frames) AS b');
      let frames = frameCount;
      if (frames == null) {
        try { frames = Number(one("SELECT COUNT(*) AS c FROM frames").c || 0); rememberFrameCount(frames); }
        catch { frames = 0; }
      }
      const s = one("SELECT COUNT(*) AS c, MIN(ts) AS a, MAX(ts) AS b FROM status_log");
      let idRows = 0;
      try { idRows = Number(one("SELECT COUNT(*) AS c FROM net_log").c || 0); } catch { /* ignore */ }
      let bytes = 0, walBytes = 0, shmBytes = 0;
      try { bytes = fs.statSync(file).size; } catch { /* ignore */ }
      try { walBytes = fs.statSync(`${file}-wal`).size; } catch { /* ignore */ }
      try { shmBytes = fs.statSync(`${file}-shm`).size; } catch { /* ignore */ }
      return {
        enabled: true, engine: "sqlite (node:sqlite)", path: file, bytes, walBytes, shmBytes, totalBytes: bytes + walBytes + shmBytes,
        frames,
        firstFrameAt: f.a != null ? new Date(f.a).toISOString() : null,
        lastFrameAt: f.b != null ? new Date(f.b).toISOString() : null,
        statusRows: Number(s.c || 0),
        retentionDays,
        pending: queue.length,
        identity: !!identity,
        identityRows: idRows,
      };
    };
    const stats = () => observeDbOperation('stats', statsInternal);

    const latestIdentityInternal = () => {
      if (!identity) return null;
      try {
        flush();
        const r = db.prepare("SELECT * FROM net_log ORDER BY ts DESC LIMIT 1").get();
        if (!r) return null;
        return {
          ts: r.ts, tsIso: new Date(r.ts).toISOString(),
          ssid: r.ssid, bssid: r.bssid, ip: r.ip,
          gateway: r.gateway, netmask: r.netmask, dns: r.dns,
          auth: r.auth, phy: r.phy, txPowerDbm: r.tx_dbm,
          disconnects: r.disconnects, lastReason: r.last_reason,
          hostname: r.hostname, chipId: r.chip_id, model: r.model, fw: r.fw,
        };
      } catch { return null; }
    };
    const latestIdentity = () => observeDbOperation('latestIdentity', latestIdentityInternal);

    const insertFrame = (d) => {
      if (closed || !d) return;
      queue.push({ frame: d });
      if (queue.length >= 64 || Date.now() - lastFlush > 500) flush();
    };

    function writeStatus(st, receivedAt) {
        const hd = st.heapDetail || {}, g = st.level?.gravity || null;
        stInsertStatus.run(
          Math.floor(receivedAt / 60000) * 60000,
          st.uptimeS ?? null,
          st.heap?.free ?? null, st.heap?.min ?? null, st.heap?.total ?? null,
          st.wifi?.rssi ?? null,
          st.cpu?.[0] ?? null, st.cpu?.[1] ?? null,
          st.power?.vin ?? null, st.power?.iin ?? null,
          Array.isArray(st.tasks) ? st.tasks.length : null,
          hd.allocated ?? null, hd.allocBlocks ?? null, hd.freeBlocks ?? null,
          g?.[0] ?? null, g?.[1] ?? null, g?.[2] ?? null,
          st.level?.leveled == null ? null : (st.level.leveled ? 1 : 0),
        );
    }
    const insertStatus = (st) => {
      if (!closed && st) writeStatus(st, Date.now());
    };

    const gapDiagnosticsInternal = ({ from, to, kind, limit, offset }) => {
      const where = `at_ms >= ? AND at_ms < ?${kind ? ' AND kind = ?' : ''}`;
      const args = kind ? [from, to, kind] : [from, to];
      const groups = db.prepare(`SELECT kind, COUNT(*) AS n, SUM(missing_ids) AS missing
        FROM gap_log WHERE ${where} GROUP BY kind`).all(...args);
      const rows = db.prepare(`SELECT details FROM gap_log WHERE ${where}
        ORDER BY at_ms DESC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
      return {
        total: groups.reduce((n, g) => n + g.n, 0),
        counts: Object.fromEntries(groups.map(g => [g.kind, g.n])),
        missingIds: groups.reduce((n, g) => n + g.missing, 0),
        records: rows.map(r => JSON.parse(r.details)),
      };
    };
    const gapDiagnostics = (args) => observeDbOperation('gapDiagnostics', () => gapDiagnosticsInternal(args));

    // Opt-in: only written when the user explicitly enables identity logging.
    // Holds the network/device identifiers that the redacted project omits by default.
    // ---- saved vibration candidates ----
    // A candidate is a pair of frame row ids plus the detector settings, so the
    // identity key is (first,last,detector): rescanning with the same settings is
    // a no-op, while a different threshold over the same rows is a new event.
    const mapEventRow = (row) => {
      if (!row) return null;
      let detector = {};
      try { detector = JSON.parse(row.detector); } catch { /* keep {} */ }
      const peakAt = eventPeakIso(row.peak_at);
      let lastTriggeredAt = row.last_triggered_at;
      // Through 1.22.0 the saver copied the peak into last_triggered_at.
      // Recover the actual receive time while the last trigger is retained.
      if (row.triggered_frames > 1 && peakAt && lastTriggeredAt === Date.parse(peakAt)) {
        const last = stEventLastRow.get(row.last_row_id)?.recv_at;
        if (last > lastTriggeredAt && last < row.end_at && last >= row.start_at) lastTriggeredAt = last;
      }
      return {
        eventId: row.id,
        kind: 'vibration_candidate',
        detector,
        start: new Date(row.start_at).toISOString(),
        end: new Date(row.end_at).toISOString(),
        durationMs: row.end_at - row.start_at,
        lastTriggeredAt: new Date(lastTriggeredAt).toISOString(),
        firstRowId: row.first_row_id,
        lastRowId: row.last_row_id,
        triggeredFrames: row.triggered_frames,
        maxPga: row.max_pga,
        peakAt,
        maxIntensity: row.max_intensity,
        ...(row.max_ratio == null ? {} : { maxRatio: row.max_ratio }),
        savedAt: new Date(row.saved_at).toISOString(),
        category: row.category ?? null,
        confidence: row.confidence ?? null,
        source: row.source ?? null,
        notes: row.notes ?? null,
      };
    };

    const insertEvents = (records) => {
      if (!records || !records.length) return { saved: 0, existing: 0, events: [] };
      const savedAt = Date.now();
      let saved = 0, existing = 0;
      const events = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of records) {
          const found = stEventIdentity.get(r.firstRowId, r.lastRowId, r.detector);
          if (found) { existing++; events.push(mapEventRow(found)); continue; }
          const info = stInsertEvent.run(
            r.startAt, r.endAt, r.lastTriggeredAt ?? r.startAt, r.firstRowId, r.lastRowId, r.detector,
            r.triggeredFrames, r.maxPga, r.peakAt, r.maxIntensity ?? null,
            r.maxRatio ?? null, savedAt,
            r.category ?? null, r.confidence ?? null, r.source ?? null, r.notes ?? null,
          );
          saved++;
          events.push(mapEventRow(stEventById.get(info.lastInsertRowid)));
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
      return { saved, existing, events };
    };

    const listEvents = ({ limit = 50, offset = 0, order = 'desc', fromMs = null, toMs = null, minPga = null, category = null, source = null } = {}) => {
      flush();
      const lim = Math.min(Math.max(Number(limit) || 50, 1), 500);
      const off = Math.max(Number(offset) || 0, 0);
      const asc = String(order).toLowerCase() === 'asc';
      const conditions = [], params = [];
      if (fromMs != null) { conditions.push('start_at >= ?'); params.push(Number(fromMs)); }
      if (toMs != null) { conditions.push('start_at < ?'); params.push(Number(toMs)); }
      if (minPga != null) { conditions.push('max_pga >= ?'); params.push(Number(minPga)); }
      if (category != null) { conditions.push('category = ?'); params.push(category); }
      if (source != null) { conditions.push('source = ?'); params.push(source); }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM events ${where}`).get(...params).c || 0);
      const rows = db.prepare(`SELECT * FROM events ${where} ORDER BY start_at ${asc ? 'ASC' : 'DESC'}, id ${asc ? 'ASC' : 'DESC'} LIMIT ? OFFSET ?`)
        .all(...params, lim + 1, off);
      const hasMore = rows.length > lim;
      const page = hasMore ? rows.slice(0, lim) : rows;
      return {
        count: page.length, limit: lim, offset: off, order: asc ? 'asc' : 'desc',
        total,
        filters: {
          from: fromMs == null ? null : new Date(Number(fromMs)).toISOString(),
          to: toMs == null ? null : new Date(Number(toMs)).toISOString(),
          minPga: minPga == null ? null : Number(minPga),
          category: category ?? null,
          source: source ?? null,
        },
        hasMore, nextOffset: hasMore ? off + lim : null,
        events: page.map(mapEventRow),
      };
    };

    const getEvent = ({ eventId }) => {
      flush();
      const row = stEventById.get(eventId);
      return row ? mapEventRow(row) : null;
    };

    // Candidates are cheap to keep but not free: aging them out is a separate
    // decision from pruning frames, because a candidate outlives its waveform.
    const updateEvents = (ids, fields) => {
      if (!Array.isArray(ids) || !ids.length) return { updated: 0, missing: [] };
      const cols = [];
      for (const [k, v] of Object.entries(fields ?? {})) {
        if (['category', 'confidence', 'source', 'notes'].includes(k)) cols.push([k, v]);
      }
      if (!cols.length) return { updated: 0, missing: [...ids] };
      const stmt = db.prepare(`UPDATE events SET ${cols.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`);
      const updated = [];
      const missing = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const id of ids) {
          const info = stmt.run(...cols.map(([, v]) => v ?? null), id);
          if (Number(info.changes || 0) > 0) updated.push(id); else missing.push(id);
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
      return { updated: updated.length, missing };
    };

    const pruneEvents = ({ beforeMs = null, eventIds = null } = {}) => {
      flush();
      if (Array.isArray(eventIds) && eventIds.length) {
        const stmt = db.prepare('DELETE FROM events WHERE id = ?');
        let removed = 0;
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const id of eventIds) removed += Number(stmt.run(id).changes || 0);
          db.exec('COMMIT');
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          throw e;
        }
        return { removed };
      }
      if (beforeMs === null || !Number.isFinite(Number(beforeMs))) throw new Error('beforeMs or eventIds is required');
      const info = db.prepare('DELETE FROM events WHERE start_at < ?').run(Number(beforeMs));
      return { removed: Number(info.changes || 0) };
    };

    // Count and page exactly the same rows, including on a partially pruned event.
    const replayEvent = ({ event, limit = 100, offset = 0, includeWaveform = false }) => {
      flush();
      const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
      const off = Math.max(Number(offset) || 0, 0);
      const bounds = [event.firstRowId, event.lastRowId, Date.parse(event.start), Date.parse(event.end)];
      const expected = event.lastRowId - event.firstRowId + 1;
      const { c: retained, firstId, lastId } = stEventReplayCount.get(...bounds);
      const historyStatus = !retained ? 'missing' : (retained < expected ? 'partial' : 'complete');
      const stmt = includeWaveform ? stEventReplayWave : stEventReplay;
      const rows = stmt.all(...bounds, lim + 1, off);
      const hasMore = rows.length > lim;
      const page = hasMore ? rows.slice(0, lim) : rows;
      return {
        event, historyStatus,
        firstRowPresent: firstId === event.firstRowId, lastRowPresent: lastId === event.lastRowId,
        retainedFrames: retained, expectedFrames: expected,
        count: page.length, limit: lim, offset: off,
        hasMore, nextOffset: hasMore ? off + lim : null,
        frames: page.map(r => mapFrame(r, includeWaveform)),
      };
    };

    function writeIdentity(st, info, receivedAt) {
      const minute = Math.floor(receivedAt / 60000) * 60000;
      const n = st.net || {};
      const w = st.wifi || {};
      stInsertIdentity.run(
          minute,
          w.ssid ?? null, w.bssid ?? null, w.ip ?? null,
          n.gateway ?? null, n.netmask ?? null, n.dns ?? null,
          n.auth ?? null, n.phy ?? null, n.txPowerDbm ?? null,
          n.disconnects ?? null, n.lastReason ?? null,
          info?.hostname ?? null, info?.chipId ?? null, info?.model ?? null, info?.fw ?? null,
      );
    }
    const insertIdentity = (st, info) => {
      if (identity && !closed && st) writeIdentity(st, info, Date.now());
    };

    // Analysis runs on reused worker threads, each with its own read-only reader.
    // One slot per concurrent call: a slow scan over days of history used to block
    // every other analysis tool behind it, which a client sees as a frozen server.
    const slots = Array.from({ length: workers }, () => ({
      worker: null, idle: null, job: null, chain: Promise.resolve(), depth: 0,
    }));
    let nextJobId = 1;
    const stopSlot = (slot, reason) => {
      if (slot.idle) { clearTimeout(slot.idle); slot.idle = null; }
      const w = slot.worker;
      slot.worker = null;
      const job = slot.job;
      slot.job = null;
      if (job) {
        clearTimeout(job.timer);
        recordAnalysis({ name: job.name, waitMs: job.waitMs,
          durationMs: Number(process.hrtime.bigint() - job.submittedAt) / 1e6,
          workerMs: job.dispatchedAt ? Number(process.hrtime.bigint() - job.dispatchedAt) / 1e6 : null,
          error: true });
        job.reject(new Error(`analysis worker stopped (${reason})`));
      }
      if (!w) return;
      try { w.terminate(); } catch { /* ignore */ }
      say(`[db] analysis worker stopped (${reason})`);
    };
    const ensureWorker = (slot) => {
      if (slot.worker) return slot.worker;
      const w = new Worker(new URL('./analysis-worker.mjs', import.meta.url), { workerData: { file } });
      const fail = (err) => {
        if (slot.worker !== w) return;
        slot.worker = null;
        const job = slot.job;
        slot.job = null;
        if (job) {
          clearTimeout(job.timer);
          recordAnalysis({ name: job.name, waitMs: job.waitMs,
            durationMs: Number(process.hrtime.bigint() - job.submittedAt) / 1e6,
            workerMs: job.dispatchedAt ? Number(process.hrtime.bigint() - job.dispatchedAt) / 1e6 : null,
            error: true });
          job.reject(err);
        }
      };
      w.on('message', ({ id, ok, result, error, durationMs: workerDurationMs }) => {
        const job = slot.job;
        if (!job || job.id !== id) return;
        clearTimeout(job.timer);
        slot.job = null;
        const durationMs = Number(process.hrtime.bigint() - job.submittedAt) / 1e6;
        recordAnalysis({ name: job.name, waitMs: job.waitMs,
          durationMs, workerMs: workerDurationMs ?? (job.dispatchedAt ? Number(process.hrtime.bigint() - job.dispatchedAt) / 1e6 : null),
          error: !ok });
        if (ok) job.resolve(result); else job.reject(new Error(error));
        if (slot.worker === w) {
          w.unref();
          slot.idle = setTimeout(() => stopSlot(slot, 'idle'), 60000);
          slot.idle.unref?.();
        }
      });
      w.on('error', (e) => fail(e));
      w.on('exit', (code) => fail(new Error(`analysis worker exited (${code})`)));
      slot.worker = w;
      say('[db] analysis worker started');
      return w;
    };
    const runAnalysis = (name, args = {}) => {
      // Internal plumbing: a caller that will persist the candidates needs exact
      // row bounds, but row ids are not part of the public tool schema, so the
      // flag is taken out before validation and put back on the result options.
      const rowIds = name === 'detect_events' && args && args.eventRowIds === true;
      const clean = rowIds ? (({ eventRowIds, ...rest }) => rest)(args) : args;
      const options = name === 'export_history' ? { ...clean, identity } : analysisOptions(name, clean);
      if (rowIds) options.eventRowIds = true;
      // The forecast needs the file path and the configured retention, which
      // only the store knows; the worker receives them with the job.
      if (name === 'get_storage_forecast') { options.file = file; options.retentionDays = retentionDays; }
      flush();
      if (file === ':memory:' && name === 'export_history') {
        return observeDbOperation('exportHistoryMemory', () => exportRows(db, options));
      }
      if (file === ':memory:') {
        return observeDbOperation(`analysis:${name}`, () => analyze(db, name, options));
      }
      // Least busy slot: a slow scan only delays the calls queued behind it.
      let slot = slots[0];
      for (const candidate of slots) if (candidate.depth < slot.depth) slot = candidate;
      slot.depth++;
      analysisPerf.active++;
      analysisPerf.maxActive = Math.max(analysisPerf.maxActive, analysisPerf.active);
      const submittedAt = process.hrtime.bigint();
      const task = slot.chain.then(() => new Promise((resolve, reject) => {
        if (closed) {
          const wait = Number(process.hrtime.bigint() - submittedAt) / 1e6;
          recordAnalysis({ name, waitMs: wait, durationMs: wait, workerMs: null, error: true });
          return reject(new Error('database closed'));
        }
        if (slot.idle) { clearTimeout(slot.idle); slot.idle = null; }
        const id = nextJobId++;
        const waitMs = Number(process.hrtime.bigint() - submittedAt) / 1e6;
        analysisPerf.maxWaitMs = Math.max(analysisPerf.maxWaitMs, waitMs);
        const timer = setTimeout(() => {
          const job = slot.job;
          if (!job || job.id !== id) return;
          slot.job = null;
          recordAnalysis({ name: job.name, waitMs: job.waitMs,
            durationMs: Number(process.hrtime.bigint() - job.submittedAt) / 1e6,
            workerMs: job.dispatchedAt ? Number(process.hrtime.bigint() - job.dispatchedAt) / 1e6 : null,
            error: true });
          job.reject(new Error(`analysis timed out after ${timeoutMs} ms (${name})`));
          // The worker cannot report anything useful any more, so recycle it and
          // let the next call start from a clean reader instead of a stuck one.
          stopSlot(slot, 'timeout');
        }, timeoutMs);
        // A deadline must fire even when nothing else keeps the loop alive.
        const dispatchedAt = process.hrtime.bigint();
        slot.job = { id, resolve, reject, timer, name, submittedAt, dispatchedAt, waitMs };
        try { const w = ensureWorker(slot); w.ref(); w.postMessage({ id, name, options }); }
        catch (e) {
          slot.job = null;
          clearTimeout(timer);
          recordAnalysis({ name, waitMs,
            durationMs: Number(process.hrtime.bigint() - submittedAt) / 1e6,
            workerMs: null, error: true });
          reject(e);
        }
      }));
      const settle = () => { slot.depth--; };
      task.then(settle, settle);
      slot.chain = task.catch(() => {});
      return task;
    };

    const performanceStatus = () => {
      const operationSummary = summarizeValues(operationPerf.durations);
      const queueDepth = slots.reduce((n, slot) => n + Math.max(0, slot.depth - (slot.job ? 1 : 0)), 0);
      return {
        uptimeMs: Date.now() - storeStartedAt,
        operations: {
          ...operationSummary,
          slowCount: operationPerf.slowCount,
          recent: [...operationPerf.recent].reverse().slice(0, 50),
          byName: operationPerf.byName,
        },
        analysis: {
          configuredWorkers: workers,
          active: analysisPerf.active,
          maxActive: analysisPerf.maxActive,
          queueDepth,
          busySlots: slots.filter(slot => !!slot.job).length,
          idleSlots: slots.filter(slot => !slot.worker).length,
          total: analysisPerf.total,
          slowCount: analysisPerf.slowCount,
          maxWaitMs: Math.round(analysisPerf.maxWaitMs * 100) / 100,
          wait: summarizeValues(analysisPerf.waitMs),
          duration: summarizeValues(analysisPerf.durations),
          worker: summarizeValues(analysisPerf.workerMs),
          recent: [...analysisPerf.recent].reverse().slice(0, 50),
          byName: analysisPerf.byName,
          timeoutMs,
        },
      };
    };

    const close = () => {
      if (closed) return;
      for (const slot of slots) stopSlot(slot, 'close');
      try { flush(); } catch { /* ignore */ }
      closed = true;
      try { clearInterval(timer); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
    };

    if (pruned) say(`[db] pruned ${pruned} rows older than ${retentionDays} day(s)`);
    say(`[db] sqlite ready: ${file} (retention ${retentionDays}d)`);
    return {
      enabled: true, path: file, engine: "sqlite (node:sqlite)",
      identity: !!identity,
      writeBatch, gapDiagnostics,
      insertFrame, insertStatus, insertIdentity, latestIdentity, flush, query, scanExtents, stats, prune, trendPoints,
      insertEvents, updateEvents, listEvents, getEvent, replayEvent,
      pruneEvents,
      export: options => { flush(); return exportRows(db, { ...options, identity }); }, runAnalysis, performanceStatus, close,
    };
  } catch (e) {
    say(`[db] open failed: ${e && e.message || e} (persistence disabled)`);
    return { enabled: false, reason: String(e && e.message || e), path: file };
  }
}
