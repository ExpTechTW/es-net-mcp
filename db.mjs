// Local micro-database for ES-Net MCP (single SQLite file via node:sqlite).
// Stores one row per DATA frame (summary stats + packed waveform) and a throttled
// STATUS log, so history survives restarts and can be queried/exported later.
// Zero npm dependencies: node:sqlite is a built-in (Node >=22.5, flag-free >=23.4).
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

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
  tasks     INTEGER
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
  if (/^\d+$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : fallback;
}

// openStore: returns a store handle. Never throws: on any failure it returns
// { enabled:false, reason } so the MCP server keeps working without persistence.
export function openStoreSafe({ dbPath, retentionDays = 7, identity = false, log = null } = {}) {
  const say = (m) => log && log(m);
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

    const stInsertFrame = db.prepare(`INSERT INTO frames
      (ts, recv_at, frame_id, n, intensity, a, pga, rms_x, rms_y, rms_z, pk_x, pk_y, pk_z, online, err, wav)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const stInsertStatus = db.prepare(`INSERT OR REPLACE INTO status_log
      (ts, uptime_s, heap_free, heap_min, heap_total, rssi, cpu0, cpu1, vin, iin, tasks)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    const stInsertIdentity = db.prepare(`INSERT OR REPLACE INTO net_log
      (ts, ssid, bssid, ip, gateway, netmask, dns, auth, phy, tx_dbm, disconnects, last_reason, hostname, chip_id, model, fw)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

    let queue = [];
    let lastFlush = 0;
    let closed = false;

    const flush = () => {
      if (!queue.length || closed) return 0;
      const batch = queue;
      queue = [];
      db.exec("BEGIN");
      try {
        for (const d of batch) {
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
        }
        db.exec("COMMIT");
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        say(`[db] insert failed: ${e && e.message || e}`);
        return 0;
      }
      lastFlush = Date.now();
      return batch.length;
    };

    const prune = (days = retentionDays) => {
      if (!days || days <= 0) return 0;
      const cutoff = Date.now() - days * 86400000;
      const r1 = db.prepare("DELETE FROM frames WHERE recv_at < ?").run(cutoff);
      const r2 = db.prepare("DELETE FROM status_log WHERE ts < ?").run(cutoff);
      let r3 = { changes: 0 };
      try { r3 = db.prepare("DELETE FROM net_log WHERE ts < ?").run(cutoff); } catch { /* table may not exist yet */ }
      return Number(r1.changes || 0) + Number(r2.changes || 0) + Number(r3.changes || 0);
    };

    let pruned = 0;
    try { pruned = prune(); } catch { /* ignore */ }
    const timer = setInterval(() => {
      try { flush(); prune(); } catch { /* ignore */ }
    }, 60000);
    if (timer.unref) timer.unref();

    const query = ({ fromMs, toMs, limit = 100, offset = 0, order = "desc", minIntensity = null, includeWaveform = false, maxLimit = 5000 } = {}) => {
      flush();
      const lim = Math.min(Math.max(Number(limit) || 100, 1), maxLimit);
      const off = Math.max(Number(offset) || 0, 0);
      const dir = String(order).toLowerCase() === "asc" ? "ASC" : "DESC";
      const where = [];
      const params = [];
      const from = parseTime(fromMs, null), to = parseTime(toMs, null);
      if (from != null) { where.push("recv_at >= ?"); params.push(from); }
      if (to != null) { where.push("recv_at <= ?"); params.push(to); }
      if (minIntensity != null && Number.isFinite(Number(minIntensity))) { where.push("intensity >= ?"); params.push(Number(minIntensity)); }
      const sql = `SELECT * FROM frames ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY recv_at ${dir} LIMIT ? OFFSET ?`;
      const rows = db.prepare(sql).all(...params, lim, off);
      return rows.map((r) => {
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
      });
    };

    const stats = () => {
      flush();
      const one = (sql, ...p) => db.prepare(sql).get(...p);
      const f = one("SELECT COUNT(*) AS c, MIN(recv_at) AS a, MAX(recv_at) AS b FROM frames");
      const s = one("SELECT COUNT(*) AS c, MIN(ts) AS a, MAX(ts) AS b FROM status_log");
      let idRows = 0;
      try { idRows = Number(one("SELECT COUNT(*) AS c FROM net_log").c || 0); } catch { /* ignore */ }
      let bytes = 0;
      try { bytes = fs.statSync(file).size; } catch { /* ignore */ }
      return {
        enabled: true, engine: "sqlite (node:sqlite)", path: file, bytes,
        frames: Number(f.c || 0),
        firstFrameAt: f.a ? new Date(f.a).toISOString() : null,
        lastFrameAt: f.b ? new Date(f.b).toISOString() : null,
        statusRows: Number(s.c || 0),
        retentionDays,
        pending: queue.length,
        identity: !!identity,
        identityRows: idRows,
      };
    };

    const latestIdentity = () => {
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

    const insertFrame = (d) => {
      if (closed || !d) return;
      queue.push(d);
      if (queue.length >= 64 || Date.now() - lastFlush > 500) flush();
    };

    const insertStatus = (st) => {
      if (closed || !st) return;
      try {
        stInsertStatus.run(
          Math.floor(Date.now() / 60000) * 60000,
          st.uptimeS ?? null,
          st.heap?.free ?? null, st.heap?.min ?? null, st.heap?.total ?? null,
          st.wifi?.rssi ?? null,
          st.cpu?.[0] ?? null, st.cpu?.[1] ?? null,
          st.power?.vin ?? null, st.power?.iin ?? null,
          Array.isArray(st.tasks) ? st.tasks.length : null,
        );
      } catch (e) { say(`[db] status insert failed: ${e && e.message || e}`); }
    };

    // Opt-in: only written when the user explicitly enables identity logging.
    // Holds the network/device identifiers that the redacted project omits by default.
    const insertIdentity = (st, info) => {
      if (closed || !st) return;
      const minute = Math.floor(Date.now() / 60000) * 60000;
      const n = st.net || {};
      const w = st.wifi || {};
      try {
        stInsertIdentity.run(
          minute,
          w.ssid ?? null, w.bssid ?? null, w.ip ?? null,
          n.gateway ?? null, n.netmask ?? null, n.dns ?? null,
          n.auth ?? null, n.phy ?? null, n.txPowerDbm ?? null,
          n.disconnects ?? null, n.lastReason ?? null,
          info?.hostname ?? null, info?.chipId ?? null, info?.model ?? null, info?.fw ?? null,
        );
      } catch (e) { say(`[db] identity insert failed: ${e && e.message || e}`); }
    };

    const exportRows = ({ format = "csv", fromMs, toMs, outPath = null, includeWaveform = false, limit = 0 } = {}) => {
      const fmt = String(format).toLowerCase() === "jsonl" ? "jsonl" : "csv";
      const rows = query({ fromMs, toMs, limit: limit || 1000000, offset: 0, order: "asc", includeWaveform, maxLimit: 2000000 });
      let text;
      if (fmt === "jsonl") {
        text = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
      } else {
        const cols = ["tsIso", "receivedAtIso", "frameId", "count", "intensity", "a", "pga", "rms_x", "rms_y", "rms_z", "pk_x", "pk_y", "pk_z", "sensorOnline", "sensorError"];
        const head = cols.join(",");
        const lines = rows.map((r) => [
          r.tsIso, r.receivedAtIso, r.frameId ?? "", r.count, r.intensity ?? "", r.a ?? "", r.pga ?? "",
          r.rms.x ?? "", r.rms.y ?? "", r.rms.z ?? "", r.peak.x ?? "", r.peak.y ?? "", r.peak.z ?? "",
          r.sensorOnline ? 1 : 0, r.sensorError ? 1 : 0,
        ].join(","));
        text = [head, ...lines].join("\n") + "\n";
      }
      const target = outPath || path.join(os.tmpdir(), `es-net-history-${Date.now()}.${fmt}`);
      fs.writeFileSync(target, text, "utf8");
      return { path: target, format: fmt, rows: rows.length, bytes: Buffer.byteLength(text) };
    };

    const close = () => {
      if (closed) return;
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
      insertFrame, insertStatus, insertIdentity, latestIdentity, flush, query, stats, prune, export: exportRows, close,
    };
  } catch (e) {
    say(`[db] open failed: ${e && e.message || e} (persistence disabled)`);
    return { enabled: false, reason: String(e && e.message || e), path: file };
  }
}
