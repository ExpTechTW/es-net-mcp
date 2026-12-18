#!/usr/bin/env node
// ES-Net MCP server (stdio, JSON-RPC 2.0)
// Primary: http://es-net.local/events (mDNS). Fallback: direct IP via --ip / ES_NET_IP (no hardcoded LAN IP).
// Run: node server.mjs | npx es-net-mcp | es-net-mcp
// Usage:
//   node server.mjs                                  # primary es-net.local only
//   node server.mjs --ip <DEVICE_IP>                 # direct IP first, then es-net.local fallback
//   node server.mjs --url http://<DEVICE_IP>/events
//   node server.mjs --url http://<DEVICE_IP>/       # base URL: /events appended
//   node server.mjs --no-redact                      # disable output redaction (default: on)
//   node server.mjs --db <FILE>                      # local SQLite history (default: <data dir>/es-net-mcp/data.db)
//   node server.mjs --no-db                          # disable local persistence
//   node server.mjs --db-retention-days 7            # prune history older than N days (0 = keep forever)
// Env:
//   ES_NET_URL   full/base URL, tried first (same rules as --url)
//   ES_NET_IP    IP/host[:port] for direct connection, tried before the defaults
//   ES_PRO_URL   deprecated alias for ES_NET_URL
//   ES_NET_REDACT  1/true (default) = mask MAC/SSID/IP/hostname/chipId/bootId/sha in tool output; 0/off = raw
//   ES_NET_DB    path of the local SQLite file (or "off" to disable)
//   ES_NET_DB_RETENTION_DAYS  history retention in days (default 7, 0 = keep forever)
// Zero dependencies: Node >=18 built-ins only (fetch + ReadableStream). Local history needs node:sqlite (Node >=22.5).
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { decodeFrame, intensityBucket, redact, maskId, maskIp } from "./decode.mjs";
import { buildDashboard, waveStats as waveStatsLocal, intensityHistory as intensityHistoryLocal, authLabel, phyLabel, reasonLabel, rssiLevel, taskStateLabel, transportLabel } from "./dashboard.mjs";
import { openStoreSafe, defaultDbPath } from "./db.mjs";
import { ANALYSIS_TOOLS } from './analysis.mjs';
import { EVENT_TOOLS, callEventTool, saveEvents } from './events.mjs';
import { ALERT_TOOLS, createAlerts } from './alerts.mjs';
import { HEALTH_ALERT_TOOLS, createHealthAlerts } from './health-alerts.mjs';
import { loadConfig, validateArgs } from './config.mjs';
import { fetchStationTable, findStation, buildStationXml, stationXmlPath, writeStationXml, STATION_TABLE_URL, DEFAULT_CHANNELS } from "./stationxml.mjs";
import { stationFromDeviceId } from "./mseed.mjs";
import { createFdsnService, CHANNEL_AXES } from "./fdsn.mjs";

const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")).version || "0.0.0"; }
  catch { return "0.0.0"; }
})();

const PRIMARY_URL = "http://es-net.local/events";
const DEFAULT_FALLBACK_IP = process.env.ES_NET_FALLBACK_IP || null; // set via --ip / ES_NET_IP; no hardcoded LAN IP (redacted project)

function toEventsUrl(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (!u.pathname || u.pathname === "/") u.pathname = "/events";
    return u.toString();
  } catch { return null; }
}
function toIpUrl(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  return toEventsUrl(s.includes("://") ? s : `http://${s}/events`);
}
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf("=");
    const key = eq > 0 ? a.slice(0, eq) : a;
    const val = eq > 0 ? a.slice(eq + 1) : argv[i + 1];
    if (key === "--help" || key === "-h") { out.help = true; continue; }
    if (key === "--version" || key === "-v") { out.version = true; continue; }
    if (key === "--no-redact") { out.redact = "false"; continue; }
    if (key === "--redact") { out.redact = eq > 0 ? val : "true"; continue; }
    if (key === "--no-db") { out["no-db"] = true; continue; }
    if (key === "--db-identity") { out["db-identity"] = true; continue; }
    if (key === "--no-db-identity") { out["db-identity"] = "false"; continue; }
    if (key === "--url" || key === "--ip" || key === "--host" || key === "--db" || key === "--db-retention-days"
      || key === "--history-cap" || key === "--stall-ms" || key === "--analysis-workers"
      || key === "--analysis-timeout-ms" || key === "--config" || key === "--fdsn-port" || key === "--fdsn-host"
      || key === "--fdsn-max-frames") {
      out[key.slice(2)] = val;
      if (eq < 0) i++;
    }
    if (key === "--fdsn") { out.fdsn = "true"; continue; }
    if (key === "--no-fdsn") { out.fdsn = "false"; continue; }
    if (key === "--attach") {
      if (eq > 0) out.attach = val;
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) { out.attach = argv[i + 1]; i++; }
      else out.attach = "http://127.0.0.1:3031";
      continue;
    }
    if (key === "--mcp-port") {
      out["mcp-port"] = val;
      if (eq < 0) i++;
      continue;
    }
    if (key === "--no-log-ts") { out["log-ts"] = "false"; continue; }
    if (key === "--log-ts") { out["log-ts"] = eq > 0 ? val : "true"; continue; }
  }
  return out;
}
const CLI = parseArgs(process.argv.slice(2));
// --help / --version must not touch stdout JSON-RPC stream: print to stderr and exit before connecting.
if (CLI.help || CLI.h) {
  process.stderr.write(`es-net-mcp ${VERSION} (ES-Net MCP server, stdio)\n\nUsage:\n  es-net-mcp [--ip <DEVICE_IP>] [--url <URL>] [--no-redact] [--db <FILE>] [--no-db]\n  npx es-net-mcp [--ip <DEVICE_IP>]\n  node server.mjs [--ip <DEVICE_IP>]\n\nOptions:\n  --ip <host[:port]>       Direct IP first, es-net.local fallback (env ES_NET_IP)\n  --url <url>              Full/base URL, /events auto-appended (env ES_NET_URL)\n  --redact                 Mask MAC/SSID/IP/hostname/chipId/bootId/sha in output (default)\n  --no-redact              Output raw values (env ES_NET_REDACT=0)\n  --db <file>              Local SQLite history file (env ES_NET_DB; default: ${defaultDbPath()})\n  --no-db                  Disable local persistence (env ES_NET_DB=off)\n  --db-retention-days <n>  Prune history older than n days, 0 = keep forever (default 7)\n  --history-cap <n>        In-memory frames kept for live tools/windows (env ES_NET_HISTORY_CAP, default 2000)\n  --stall-ms <n>           Reconnect when a connected stream stays silent this long (env ES_NET_STALL_MS, default 20000)\n  --analysis-workers <n>   Parallel analysis readers, 1-8 (env ES_NET_ANALYSIS_WORKERS, default 2)\n  --analysis-timeout-ms <n> One analysis call fails after this many ms instead of hanging (env ES_NET_ANALYSIS_TIMEOUT_MS, default 60000)\n  --fdsn-max-frames <n>    FDSN dataselect guard: max frames per channel window (env ES_NET_FDSN_MAX_FRAMES, default 1000000)\n  --db-identity            Opt-in: also log SSID/BSSID/IP/MAC/hostname per minute (env ES_NET_DB_IDENTITY=1)\n  --no-db-identity         Keep identifiers out of the database (default)\n  --mcp-port <n>           Serve the MCP JSON-RPC over HTTP on 127.0.0.1:<n> (env ES_NET_MCP_PORT; 0 = off)\n  --attach <url>           Forward stdio JSON-RPC to a running daemon's --mcp-port (env ES_NET_ATTACH)\n  --log-ts / --no-log-ts   Prefix every stderr line with a local timestamp (env ES_NET_LOG_TS, default on)\n  --help, -h               This help\n  --version, -v            Version\n\nTools: get_device_info, get_device_status, get_latest_samples, get_sample_window,\n       stream_samples, get_connection_status, get_dashboard, query_history,\n       export_history, export_mseed, export_stationxml, get_db_stats, get_identity, get_device_settings, list_devices,\n       set_device_settings\n`);
process.stderr.write(`Analysis: ${ANALYSIS_TOOLS.map(t => t.name).join(', ')}\n`);
process.stderr.write(`Events: ${EVENT_TOOLS.map(t => t.name).join(', ')}\n`);
process.stderr.write(`Alerts: ${[...ALERT_TOOLS, ...HEALTH_ALERT_TOOLS].map(t => t.name).join(', ')}\n`);
  process.stderr.write('--config <file>  JSON settings (CLI > environment > file)\n');
  process.exit(0);
}
if (CLI.version || CLI.v) {
  process.stderr.write(`es-net-mcp ${VERSION}\n`);
  process.exit(0);
}
// Timestamp every stderr line: a daemon writes to a log file that has no other
// clock, and MCP clients show stderr verbatim. Applied after --help/--version so
// those stay clean; disable with --no-log-ts or ES_NET_LOG_TS=0.
const LOG_TIMESTAMPS = (() => {
  const pick = CLI['log-ts'] ?? process.env.ES_NET_LOG_TS;
  if (pick == null) return true;
  return !/^(0|false|off|no)$/i.test(String(pick));
})();
if (LOG_TIMESTAMPS) {
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const stamp = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  };
  const rawWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, callback) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    const out = text.split("\n").map((line, i, all) => (i === all.length - 1 && line === "" ? "" : `${stamp()} ${line}\n`)).join("");
    return rawWrite(out, typeof encoding === "string" ? encoding : callback);
  };
}
// Attach mode: proxy stdio JSON-RPC to a running daemon instead of recording.
// Nothing below this point runs: no database, device stream or FDSN server.
const ATTACH_URL = CLI.attach ?? process.env.ES_NET_ATTACH ?? null;
if (ATTACH_URL) {
  const { bridge } = await import("./attach.mjs");
  await bridge({ url: ATTACH_URL, log: (m) => process.stderr.write(`[es-net-mcp] ${m}\n`) });
  await new Promise(() => {});
}
const configPath = CLI.config ?? process.env.ES_NET_CONFIG;
const config = configPath ? loadConfig(configPath) : {};
const DEVICE_URLS = (() => {
  const urls = [];
  const add = (u) => { if (u && !urls.includes(u)) urls.push(u); };
  add(toEventsUrl(CLI.url || process.env.ES_NET_URL || process.env.ES_PRO_URL || config.url));
  add(toIpUrl(CLI.ip || CLI.host || process.env.ES_NET_IP || config.ip || config.host));
  add(PRIMARY_URL);
  add(toIpUrl(DEFAULT_FALLBACK_IP));
  return urls;
})();
const DEVICE_URL = DEVICE_URLS[0];
const REDACT_ENABLED = (() => {
  const pick = CLI.redact ?? process.env.ES_NET_REDACT ?? config.redact;
  if (pick == null) return true;
  const v = String(pick).toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
})();
function maybeRedact(obj) { return REDACT_ENABLED ? redact(obj) : obj; }
function displayUrl(u) {
  if (!REDACT_ENABLED || !u) return u;
  try { const x = new URL(u); x.hostname = maskIp(x.hostname); return x.toString(); } catch { return u; }
}
function displayUrls(list) { return list.map(displayUrl); }

// ---------------- device HTTP endpoints (settings, device list) ----------------
// The stream URL ends in /events; the same host serves JSON endpoints at the root.
function deviceHostOf(u) {
  try { return new URL(u).origin; } catch { return null; }
}
const DEVICE_HOSTS = [...new Set(DEVICE_URLS.map(deviceHostOf).filter(Boolean))];

async function deviceRequest(path, { method = "GET", body = null, headers = {}, timeoutMs = 6000 } = {}) {
  const failures = [];
  for (const host of DEVICE_HOSTS) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(host + path, {
        method, body, headers, cache: "no-store", redirect: "error", signal: ac.signal,
      });
      const text = await res.text();
      return { host, status: res.status, ok: res.ok, text, failures };
    } catch (e) {
      failures.push(`${displayUrl(host)}: ${e.name === "AbortError" ? `timeout after ${timeoutMs}ms` : e.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return { host: null, status: 0, ok: false, text: null, failures };
}

// Buzz levels are 0-9 (0 = off); the device rejects anything else.
function settingsLevel(v) {
  return Number.isInteger(v) && v >= 0 && v <= 9 ? v : null;
}
function parseDeviceSettings(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (typeof obj.has_oled !== "boolean" || typeof obj.has_buzzer !== "boolean") return null;
  return {
    hasOled: obj.has_oled,
    hasBuzzer: obj.has_buzzer,
    oledSleep: obj.oled_sleep === true,
    oledAwakeS: typeof obj.oled_awake_s === "number" && obj.oled_awake_s > 0 ? Math.round(obj.oled_awake_s) : 0,
    buzz1: settingsLevel(obj.buzz1),
    buzz2: settingsLevel(obj.buzz2),
  };
}
async function readDeviceSettings(timeoutMs = 6000) {
  const r = await deviceRequest("/settings", { timeoutMs });
  if (!r.host) return { error: "device unreachable", failures: r.failures };
  const host = displayUrl(r.host);
  if (r.status === 404 || r.status === 405) {
    return { host, supported: false, status: r.status, error: "this firmware has no /settings endpoint" };
  }
  if (!r.ok) return { host, supported: true, status: r.status, error: `device replied ${r.status}: ${(r.text || "").slice(0, 200)}` };
  let raw;
  try { raw = JSON.parse(r.text); } catch { return { host, supported: true, status: r.status, error: "device sent malformed JSON" }; }
  const settings = parseDeviceSettings(raw);
  if (!settings) return { host, supported: true, status: r.status, error: "device sent unexpected settings shape", raw };
  return { host, supported: true, status: r.status, settings, fetchedAt: Date.now() };
}

// ---------------- local history (SQLite via node:sqlite) ----------------
const DB_ARG = CLI.db ?? process.env.ES_NET_DB ?? config.db ?? null;
const DB_OFF = !!CLI["no-db"] || /^(off|none|0|false)$/i.test(String(DB_ARG ?? ""));
const DB_RETENTION_DAYS = (() => {
  const raw = CLI["db-retention-days"] ?? process.env.ES_NET_DB_RETENTION_DAYS ?? config['db-retention-days'];
  const n = Number(raw);
  if (raw == null || raw === "" || !Number.isFinite(n) || n < 0) return 7;
  return n;
})();
const DB_IDENTITY = (() => {
  const raw = CLI["db-identity"] ?? process.env.ES_NET_DB_IDENTITY ?? config['db-identity'];
  if (raw == null || raw === "") return false;
  return !/^(0|false|off|no)$/i.test(String(raw));
})();
// Analysis runs on a pool of read-only worker threads. One slot per concurrent
// call keeps a slow scan over days of history from blocking every other analysis
// tool, and the timeout turns a pathological query into an error, never a hang.
const ANALYSIS_WORKERS = (() => {
  const raw = CLI['analysis-workers'] ?? process.env.ES_NET_ANALYSIS_WORKERS ?? config['analysis-workers'];
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 && n <= 8 ? n : 2;
})();
const ANALYSIS_TIMEOUT_MS = (() => {
  const raw = CLI['analysis-timeout-ms'] ?? process.env.ES_NET_ANALYSIS_TIMEOUT_MS ?? config['analysis-timeout-ms'];
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1000 && n <= 600000 ? n : 60000;
})();
const store = DB_OFF
  ? { enabled: false, reason: "disabled (--no-db / ES_NET_DB=off)" }
  : openStoreSafe({
      dbPath: DB_ARG || defaultDbPath(),
      retentionDays: DB_RETENTION_DAYS,
      identity: DB_IDENTITY,
      analysisWorkers: ANALYSIS_WORKERS,
      analysisTimeoutMs: ANALYSIS_TIMEOUT_MS,
      log: (m) => process.stderr.write(`[es-net-mcp] ${m}\n`),
    });
function storeDisabled() {
  return { error: "local database disabled", reason: store.reason || "unknown", enabled: false };
}
function dbDisplayPath() {
  const p = store.path || null;
  if (!p || !REDACT_ENABLED) return p;
  const home = process.env.USERPROFILE || process.env.HOME;
  return home && p.toLowerCase().startsWith(home.toLowerCase()) ? `~${p.slice(home.length)}` : p;
}

// ---------------- FDSN web services (opt-in) ----------------
// A small HTTP service that answers fdsnws station/dataselect/availability from
// the local history, so ObsPy, Swarm or SeisComP can query it like a data centre.
const FDSN_ENABLED = (() => {
  const pick = CLI.fdsn ?? process.env.ES_NET_FDSN ?? config.fdsn;
  if (pick == null || pick === "") return false;
  return !/^(0|false|off|no)$/i.test(String(pick));
})();
const FDSN_PORT = (() => {
  const n = Number(CLI['fdsn-port'] ?? process.env.ES_NET_FDSN_PORT ?? config['fdsn-port']);
  return Number.isSafeInteger(n) && n > 0 && n < 65536 ? n : 3030;
})();
const FDSN_HOST = String(CLI['fdsn-host'] ?? process.env.ES_NET_FDSN_HOST ?? config['fdsn-host'] ?? "0.0.0.0");
const FDSN_MAX_FRAMES = (() => {
  const n = Number(CLI['fdsn-max-frames'] ?? process.env.ES_NET_FDSN_MAX_FRAMES ?? config['fdsn-max-frames']);
  return Number.isSafeInteger(n) && n > 0 ? n : 1000000;
})();
const FDSN_NETWORK = "ES";
const FDSN_GAP_MS = 1500; // longer than the 500 ms frame interval: a real gap

// Optional MCP-over-HTTP listener: lets a daemon record and serve FDSN while
// an on-demand stdio client (magpie) attaches to it (see attach.mjs).
const MCP_HTTP_PORT = (() => {
  const n = Number(CLI['mcp-port'] ?? process.env.ES_NET_MCP_PORT ?? config['mcp-port']);
  return Number.isSafeInteger(n) && n > 0 && n < 65536 ? n : 0;
})();

// The bind address is often 0.0.0.0, which is not something a client can dial;
// report a usable LAN address so the tool output can be pasted into ObsPy.
function fdsnLanUrl(port) {
  try {
    if (FDSN_HOST !== "0.0.0.0") return `http://${FDSN_HOST}:${port}/fdsnws/`;
    for (const list of Object.values(os.networkInterfaces())) {
      for (const entry of list ?? []) {
        if (entry.family === "IPv4" && !entry.internal) return `http://${entry.address}:${port}/fdsnws/`;
      }
    }
  } catch { /* fall through */ }
  return `http://127.0.0.1:${port}/fdsnws/`;
}

let fdsnContext = { at: 0, value: null };
async function fdsnStationContext({ maxAgeMs = 60000 } = {}) {
  if (fdsnContext.value && Date.now() - fdsnContext.at < maxAgeMs) return fdsnContext.value;
  if (!state.info) await waitFor(() => !!state.info, 5000);
  const deviceId = state.info?.chipId ?? null;
  const station = stationFromDeviceId(deviceId) ?? "ESNET";
  let tableRow = null;
  try { tableRow = findStation(await fetchStationTable({}), deviceId ?? station); } catch { /* table is optional */ }
  const latitude = tableRow?.lat;
  const longitude = tableRow?.lon;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error(`no station coordinates for ${station}; the public station table has no entry for this device`);
  }
  let host = null;
  try { host = new URL(state.activeUrl || DEVICE_URLS[0]).hostname; } catch { host = null; }
  // The station epoch starts where the stored history starts, so the text and
  // XML views agree on when this station's data begins.
  const firstFrameAt = store.enabled ? store.stats().firstFrameAt : null;
  const startMs = firstFrameAt ? Date.parse(firstFrameAt) : Date.now();
  const value = {
    deviceId, station, tableRow, latitude, longitude, host,
    network: FDSN_NETWORK, location: "00", channels: DEFAULT_CHANNELS,
    sampleRate: state.info?.sampleHz > 0 ? state.info.sampleHz : 50,
    siteName: `ExpTech ES-Pro ${deviceId ?? station}`,
    sensitivity: 100000,
    startMs,
    startDate: new Date(startMs).toISOString().replace(/\.(\d{3})Z$/, ".$1000000Z"),
  };
  fdsnContext = { at: Date.now(), value };
  return value;
}

let availabilityCache = { key: null, at: 0, value: null };

async function fdsnAvailability({ fromMs, toMs }) {
  if (!store.enabled) throw new Error("local database disabled");
  const stats = store.stats();
  const coverFrom = fromMs ?? (stats.firstFrameAt ? Date.parse(stats.firstFrameAt) : null);
  const coverTo = toMs ?? (stats.lastFrameAt ? Date.parse(stats.lastFrameAt) : null);
  if (coverFrom == null || coverTo == null) return { spans: [], fromMs: Date.now() - 60000, toMs: Date.now() };
  // A live stream moves coverTo every few hundred ms, so the default range is
  // cached in buckets: dataselect repeats the same scan until a page is gone.
  const cacheKey = fromMs == null && toMs == null
    ? `default:${Math.floor(Date.now() / 5000)}`
    : `${coverFrom}:${coverTo}`;
  if (availabilityCache.key === cacheKey && Date.now() - availabilityCache.at < 6000) return availabilityCache.value;
  const meta = await fdsnStationContext();
  const frameMs = 1000 / meta.sampleRate;
  const spans = [];
  let open = null;
  let cursor = null;
  const pageSize = 5000;
  for (;;) {
    const rows = store.scanExtents({ fromMs: coverFrom, toMs: coverTo + 1, after: cursor, limit: pageSize });
    for (const row of rows) {
      // The page starts at the cursor timestamp, so the boundary millisecond can
      // repeat rows the previous page already counted.
      if (cursor && row.recv_at === cursor.recvAt && row.id <= cursor.id) continue;
      const start = row.recv_at;
      const end = start + (row.n || 0) * frameMs;
      if (open == null) open = { startMs: start, endMs: end };
      else if (start - open.endMs > FDSN_GAP_MS) { spans.push(open); open = { startMs: start, endMs: end }; }
      else open.endMs = end;
    }
    if (rows.length < pageSize) break;
    const last = rows[rows.length - 1];
    cursor = { recvAt: last.recv_at, id: last.id };
    // node:sqlite is synchronous; yield between pages so HTTP, MCP and the
    // frame receiver are not starved by one long scan.
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (open) spans.push(open);
  const value = { spans, fromMs: coverFrom, toMs: coverTo };
  availabilityCache = { key: cacheKey, at: Date.now(), value };
  return value;
}

async function fdsnFrames({ fromMs, toMs, limit }) {
  if (!store.enabled) throw new Error("local database disabled");
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : 20000;
  const pageSize = 2000;
  const frames = [];
  let truncated = false;
  for (let offset = 0; offset < cap; offset += pageSize) {
    const rows = store.query({ fromMs, toMs: toMs + 1, order: "asc", includeWaveform: true, limit: pageSize, offset });
    frames.push(...rows);
    if (frames.length >= cap) { truncated = true; break; }
    if (rows.length < pageSize) break;
  }
  return { frames: frames.slice(0, cap), truncated };
}

const fdsn = FDSN_ENABLED
  ? createFdsnService({
      port: FDSN_PORT, host: FDSN_HOST, network: FDSN_NETWORK,
      maxFrames: FDSN_MAX_FRAMES,
      stationMeta: fdsnStationContext,
      stationXml: async (level) => {
        const meta = await fdsnStationContext();
        return buildStationXml({
          deviceId: meta.deviceId, station: meta.station, network: meta.network, location: meta.location,
          channels: meta.channels, sampleRate: meta.sampleRate,
          latitude: meta.latitude, longitude: meta.longitude,
          seedlinkHost: meta.host, tableRow: meta.tableRow, siteName: null,
        });
      },
      frames: fdsnFrames,
      availability: fdsnAvailability,
      log: (m) => process.stderr.write(`[es-net-mcp] ${m}\n`),
    })
  : null;

// Live threshold alerts. The notification path is the stdio JSON-RPC stream, and
// the optional webhook lets a headless setup react without an MCP client.
async function postJson(url, payload) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } finally { clearTimeout(timer); }
}

const alerts = createAlerts({
  notify: (params) => send({ jsonrpc: '2.0', method: 'notifications/message', params }),
  onAlert: (alert) => scheduleCapture(alert),
  post: postJson,
});

// Rolling health alerts: every 5 minutes evaluate get_health_report over the
// last 15 minutes and notify on data_gaps / sequence_anomaly. They are separate
// from the live PGA rule because a gap is a property of a window, not a frame.
const healthAlerts = createHealthAlerts({
  evaluate: ({ from, to, frameMs }) => store.enabled
    ? store.runAnalysis('get_health_report', { from, to, frameMs })
    : Promise.reject(new Error(store.reason || 'local database disabled')),
  notify: (params) => send({ jsonrpc: '2.0', method: 'notifications/message', params }),
  post: postJson,
  log: (m) => process.stderr.write(`[es-net-mcp] ${m}\n`),
  defaultRule: store.enabled ? {
    warnings: ['data_gaps', 'sequence_anomaly'],
    intervalMs: 300000,
    windowMs: 900000,
    cooldownMs: 600000,
    frameMs: 500,
  } : null,
});
healthAlerts.start();

// Automatic capture: when the rule asks for it, the window around an alert is
// saved as a candidate so a shaking event is on record even if no client was
// watching. One capture covers a whole burst, and it waits out the post window
// so the frames after the trigger are already stored.
let captureTimer = null;
let capturePending = null;

function scheduleCapture(alert) {
  capturePending = alert;
  if (captureTimer) return;
  const rule = alerts.rule();
  const waitMs = (rule?.capturePostMs ?? 20000) + 2000;
  captureTimer = setTimeout(runCapture, waitMs);
  captureTimer.unref?.();
}

async function runCapture() {
  captureTimer = null;
  const alert = capturePending;
  capturePending = null;
  const rule = alerts.rule();
  if (!alert || !rule?.capture) return;
  const from = alert.atMs - rule.capturePreMs;
  const to = alert.atMs + rule.capturePostMs;
  if (!store.enabled) { alerts.recordCapture({ from, to, error: storeDisabled().reason }); return; }
  try {
    const saved = await saveEvents(store, { from, to, threshold: rule.threshold });
    alerts.recordCapture({ from, to, count: saved.count, saved: saved.saved, existing: saved.existing });
  } catch (e) {
    alerts.recordCapture({ from, to, error: (e && e.message) || String(e) });
  }
}

// ---------------- SSE client ----------------
const state = {
  connected: false,
  shuttingDown: false,
  lastError: null,
  bootId: null,
  info: null,
  status: null,
  statusAt: null,      // Date.now() of last status
  latestData: null,    // decoded data frame
  latestDataAt: null,
  lastByteAt: null,    // Date.now() of the last SSE chunk (stall watchdog)
  history: [],         // decoded data frames (ring, capped)
  dataSeq: 0,          // monotonic unique-frame counter (ring index wraps, this does not)
  recentKeys: new Set(), // recent device boot, timestamp and frame id combinations
  resumeCursors: new Map(),
  resume: { requests: 0, recoveredFrames: 0, skippedIds: 0, bootChanges: 0, requestedAfter: null, advertisedRange: null },
  stalls: 0,
  counts: { info: 0, status: 0, data: 0, errors: 0, duplicates: 0 },
  abort: null,
  collectors: new Set(),
  urlIndex: 0,
  activeUrl: null,
  urls: DEVICE_URLS,
  stream: { reconnects: 0, bytesTotal: 0, bytesPerSec: null, connectedAt: null },
};
const HISTORY_CAP = (() => {
  const raw = CLI["history-cap"] ?? process.env.ES_NET_HISTORY_CAP ?? config['history-cap'];
  const n = Number(raw);
  return raw != null && raw !== "" && Number.isFinite(n) && n >= 1 ? Math.floor(n) : 2000;
})();
// A stream can stay open while the device stops sending: reconnect instead of waiting forever.
const STALL_MS = (() => {
  const raw = CLI["stall-ms"] ?? process.env.ES_NET_STALL_MS ?? config['stall-ms'];
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1000 && n <= 2147483647 ? n : 20000;
})();

// Each request keeps only its next N accepted frames, independently of ring eviction.
function collectFrames(want, timeoutMs) {
  return new Promise(resolve => {
    const batch = [];
    const finish = () => {
      clearTimeout(timer);
      state.collectors.delete(accept);
      resolve(batch);
    };
    const accept = frame => {
      batch.push(frame);
      if (batch.length === want) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    state.collectors.add(accept);
  });
}

function noteError(scope, err) {
  state.counts.errors++;
  state.lastError = `${scope}: ${err && err.message ? err.message : String(err)}`;
  process.stderr.write(`[es-net-mcp] ${state.lastError}\n`);
}

function frameId(value) {
  const id = /^\d+$/.test(value ?? '') ? Number(value) : NaN;
  return Number.isSafeInteger(id) ? id : null;
}

function beginResume(url) {
  const saved = state.resumeCursors.get(url);
  const requestedAfter = saved?.lastFrameId ?? null;
  const requestUrl = new URL(url);
  if (requestedAfter !== null) {
    requestUrl.searchParams.set('last', requestedAfter);
    state.resume.requests++;
  }
  state.resume.requestedAfter = requestedAfter;
  state.resume.advertisedRange = null;
  // A connection without a ": boot" comment is not evidence of a reboot, so the
  // cursor from the previous connection is kept until a new boot id says otherwise.
  return { url, requestUrl, requestedAfter, requestedBoot: saved?.boot ?? null, cursor: saved ?? null, hasData: false };
}

function resumeComment(session, line) {
  const boot = /^:\s*boot\s+([\w-]{1,128})\s*$/.exec(line);
  if (boot) {
    const previous = state.resumeCursors.get(session.url);
    if (previous?.boot === boot[1]) {
      session.cursor = previous;
    } else {
      if (previous?.boot != null) {
        state.resume.bootChanges++;
        state.resume.advertisedRange = null;
      }
      // Keep the id continuity when the first boot id arrives after data already
      // flowed without one; only a real boot change starts the cursor over.
      session.cursor = { boot: boot[1], lastFrameId: previous?.boot == null ? previous?.lastFrameId ?? null : null };
      state.resumeCursors.set(session.url, session.cursor);
    }
    return;
  }
  const replay = /^:\s*replay\s+(\d+)-(\d+)\s*$/.exec(line);
  if (!replay || session.requestedAfter === null || session.requestedBoot === null
    || session.cursor?.boot !== session.requestedBoot) return;
  const from = frameId(replay[1]), to = frameId(replay[2]);
  if (from !== null && to !== null && from <= to && to > session.requestedAfter) {
    state.resume.advertisedRange = { from: Math.max(from, session.requestedAfter + 1), to };
  }
}

function acceptResumeFrame(session, id) {
  if (id === null) return;
  const cursor = session.cursor ??= { boot: null, lastFrameId: null };
  if (!state.resumeCursors.has(session.url)) state.resumeCursors.set(session.url, cursor);
  const last = cursor.lastFrameId;
  if (last !== null && id <= last) return;
  session.hasData = true;
  if (last !== null) state.resume.skippedIds += id - last - 1;
  cursor.lastFrameId = id;
  const replay = state.resume.advertisedRange;
  if (replay && id >= replay.from && id <= replay.to) state.resume.recoveredFrames++;
}

function handleFrame(eventName, id, dataB64, session) {
  let bytes;
  try { bytes = Buffer.from(dataB64, "base64"); } catch (e) { noteError("base64", e); return; }
  try {
    const decoded = decodeFrame(bytes);
    if (decoded.kind === "info") {
      state.info = decoded; state.bootId = decoded.bootId; state.counts.info++;
      if (store.enabled && store.identity) store.insertIdentity(state.status, decoded);
    } else if (decoded.kind === "status") {
      state.status = decoded; state.statusAt = Date.now(); state.counts.status++;
      if (store.enabled) store.insertStatus(decoded);
      if (store.enabled && store.identity) store.insertIdentity(decoded, state.info);
    } else if (decoded.kind === "data") {
      decoded.frameId = frameId(id);
      decoded.receivedAt = Date.now();
      // After a reconnect the device replays its backlog; keep each frame once.
      const key = decoded.frameId == null ? null : `${session.cursor?.boot ?? ''}|${decoded.ts}|${decoded.frameId}`;
      if (key) {
        if (state.recentKeys.has(key)) { state.counts.duplicates++; return; }
        state.recentKeys.add(key);
        if (state.recentKeys.size > 512) state.recentKeys.delete(state.recentKeys.values().next().value);
      }
      decoded.seq = ++state.dataSeq;
      state.latestData = decoded; state.latestDataAt = decoded.receivedAt; state.counts.data++;
      state.history.push(decoded);
      for (const accept of state.collectors) accept(decoded);
      if (state.history.length > HISTORY_CAP) state.history.splice(0, state.history.length - HISTORY_CAP);
      if (store.enabled) store.insertFrame(decoded);
      acceptResumeFrame(session, decoded.frameId);
      alerts.observe(decoded);
    }
  } catch (e) {
    noteError(`decode ${eventName}#${id}`, e);
  }
}

async function connectLoop() {
  while (!state.shuttingDown) {
    const ctrl = new AbortController();
    state.abort = ctrl;
    let stalled = false;
    const watchdog = setTimeout(() => {
      state.stalls++;
      stalled = true;
      ctrl.abort();
    }, STALL_MS);
    const url = DEVICE_URLS[state.urlIndex % DEVICE_URLS.length];
    const session = beginResume(url);
    try {
      const res = await fetch(session.requestUrl, {
        headers: { Accept: "text/event-stream" },
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      state.connected = true;
      state.lastByteAt = null;
      watchdog.refresh();
      state.activeUrl = url;
      state.lastError = null;
      state.stream.connectedAt = Date.now();
      state.stream.bytesTotal = 0;
      if (state.counts.info + state.counts.status + state.counts.data > 0) state.stream.reconnects++;
      if (state.urlIndex % DEVICE_URLS.length !== 0) {
        process.stderr.write(`[es-net-mcp] connected via fallback ${displayUrl(url)} (primary ${displayUrl(DEVICE_URLS[0])} unavailable)\n`);
      } else {
        process.stderr.write(`[es-net-mcp] connected to ${displayUrl(url)}\n`);
      }
      const reader = res.body.getReader();
      let lastSeq = state.dataSeq;
      const dec = new TextDecoder();
      let buf = "";
      let ev = "message", id = null, dataLines = [];
      const flush = () => {
        if (dataLines.length) handleFrame(ev, id, dataLines.join(""), session);
        ev = "message"; id = null; dataLines = [];
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          state.lastByteAt = Date.now();
          state.stream.bytesTotal += value.length;
          const elapsedS = (Date.now() - (state.stream.connectedAt || Date.now())) / 1000;
          state.stream.bytesPerSec = elapsedS > 1 ? Math.round(state.stream.bytesTotal / elapsedS) : null;
        }
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (line === "") { flush(); continue; }
          if (line.startsWith(":")) { resumeComment(session, line); continue; }
          const colon = line.indexOf(":");
          if (colon < 0) continue;
          const key = line.slice(0, colon);
          const val = line.slice(colon + 1).replace(/^ /, "");
          if (key === "event") ev = val;
          else if (key === "id") id = val;
          else if (key === "data") dataLines.push(val);
          // retry: ignored (server sends retry: 2000)
        }
        if (state.dataSeq !== lastSeq) {
          lastSeq = state.dataSeq;
          watchdog.refresh();
        }
      }
      throw new Error("stream closed by device");
    } catch (e) {
      clearTimeout(watchdog);
      ctrl.abort();
      state.connected = false;
      if (state.shuttingDown) return;
      // Give the device that sent these frames one chance to replay before trying a fallback.
      if (!session.hasData) state.urlIndex = (state.urlIndex + 1) % DEVICE_URLS.length;
      const nextUrl = DEVICE_URLS[state.urlIndex];
      noteError(`connection ${displayUrl(url)}`, stalled ? `No new data for ${STALL_MS} ms` : e);
      if (DEVICE_URLS.length > 1) {
        process.stderr.write(`[es-net-mcp] retrying with ${displayUrl(nextUrl)} in 1s (tried ${displayUrl(url)})\n`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

// ---------------- tools ----------------
function dataSummary(d) {
  if (!d) return null;
  const mags = d.x.map((vx, i) => Math.hypot(vx, d.y[i], d.z[i]));
  const pga = mags.length ? Math.max(...mags) : null;
  const tsFirst = d.ts;
  const last = d.x.length ? { x: d.x[d.x.length - 1], y: d.y[d.y.length - 1], z: d.z[d.z.length - 1] } : null;
  return {
    frameId: d.frameId,
    ts: d.ts, tsIso: d.tsIso,
    count: d.count,
    lastSample: last,
    pgaGal: pga != null ? Math.round(pga * 1000) / 1000 : null, // |a| in gal = cm/s^2 if units mm/s^2... kept as |v| max
    pgaVecMax: pga,
    intensity: d.intensity,
    intensityBucket: intensityBucket(d.intensity),
    a: d.a,
    sensorOnline: d.sensorOnline,
    sensorError: d.sensorError,
    ageMs: d.receivedAt ? Date.now() - d.receivedAt : null,
  };
}

function statsSince(msAgo) {
  const cutoff = Date.now() - msAgo;
  let frames = 0, samples = 0, maxIntensity = null, maxA = null, maxVec = null;
  for (const d of state.history) {
    if (!d.receivedAt || d.receivedAt < cutoff) continue;
    frames++; samples += d.count;
    if (d.intensity != null) maxIntensity = maxIntensity == null ? d.intensity : Math.max(maxIntensity, d.intensity);
    if (d.a != null) maxA = maxA == null ? d.a : Math.max(maxA, d.a);
    for (let i = 0; i < d.x.length; i++) {
      const m = Math.hypot(d.x[i], d.y[i], d.z[i]);
      if (maxVec == null || m > maxVec) maxVec = m;
    }
  }
  return { windowMs: msAgo, frames, samples, maxIntensity, maxIntensityBucket: intensityBucket(maxIntensity), maxA, maxVecMagnitude: maxVec };
}

// The ring holds HISTORY_CAP frames, so a window longer than that is silently
// short. Report how much of the requested window the buffer can actually cover.
const FRAME_MS = 500;
function windowCoverage(windowMs) {
  const oldest = state.history.length ? state.history[0].receivedAt : null;
  const capped = windowMs > HISTORY_CAP * FRAME_MS;
  const usableMs = Math.min(windowMs, HISTORY_CAP * FRAME_MS);
  const coverage = Math.min(1, usableMs / windowMs);
  return {
    requestedWindowMs: windowMs,
    usableWindowMs: usableMs,
    coverage,
    capped,
    truncated: coverage < 0.999,
    historyCap: HISTORY_CAP,
    historyFrames: state.history.length,
    oldestFrameAt: oldest ? new Date(oldest).toISOString() : null,
  };
}

function waitFor(pred, timeoutMs) {  return new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (pred()) { clearInterval(iv); resolve(true); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); resolve(false); }
    }, 100);
  });
}

const TOOLS = [
  {
    name: "get_device_info",
    description: "Get cached ES-Net device info frame (model, firmware, chip, MAC, hostname, partitions, RAM/NVS/flash detail when version>=3). Waits briefly for the next info frame if none cached yet.",
    inputSchema: { type: "object", properties: { waitMs: { type: "number", description: "Max wait for first info frame, default 5000" } } },
  },
  {
    name: "get_device_status",
    description: "Get latest decoded status frame: uptime, heap, CPU, WiFi (SSID/IP/RSSI), servers, sensor, time sync, power, net, FreeRTOS tasks. Optionally waits for a fresh frame.",
    inputSchema: { type: "object", properties: { waitMs: { type: "number", description: "Wait up to this long for a status frame newer than call time, default 0" } } },
  },
  {
    name: "get_latest_samples",
    description: "Get the most recent accelerometer data frame (x/y/z arrays, per-frame PGA, intensity, timestamp) plus a compact summary (last sample, max |v|, intensity bucket).",
    inputSchema: { type: "object", properties: { waitMs: { type: "number", description: "Wait up to this long for a fresh data frame, default 0" } } },
  },
  {
    name: "get_sample_window",
    description: "Aggregate samples received in the last windowMs: frame/sample counts, max intensity (with JM bucket), max a, max vector magnitude. Also returns flattened x/y/z series optionally downsampled.",
    inputSchema: {
      type: "object",
      properties: {
        windowMs: { type: "number", description: "Lookback window in ms, default 30000, max 300000" },
        includeSeries: { type: "boolean", description: "Include flattened series arrays, default false" },
        maxPoints: { type: "number", description: "When includeSeries, downsample to at most this many points, default 500" },
      },
    },
  },
  {
    name: "stream_samples",
    description: "Wait for and return the next N data frames live from the device (blocking up to timeoutMs). Useful to capture an earthquake event as it happens. Each frame includes x/y/z, intensity, a/PGA.",
    inputSchema: {
      type: "object",
      properties: {
        frames: { type: "integer", minimum: 1, maximum: 200, description: "Number of frames to collect, default 10, max 200" },
        includeWaveform: { type: 'boolean', description: 'Include XYZ arrays for each frame (default false)' },
        timeoutMs: { type: "number", description: "Max wait in ms, default 15000" },
      },
      required: [],
    },
  },
  {
    name: "get_connection_status",
    description: "Report SSE connection state (URLs/IP/bootId masked when redaction is on), last error, frame counters, cache timestamps and history size.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_dashboard",
    description: "All indicators shown on the device web dashboard (http://<DEVICE>/), in one call: header/tiles (intensity, PGA, RSSI quality, heap, CPU, uptime), live waveform axis RMS/peak, intensity history, network (auth/PHY/TX power/disconnect reason), system (heap detail, tasks), sensor & time (tilt, clock drift, latency), power and stream counters. Values are redacted by default.",
    inputSchema: {
      type: "object",
      properties: {
        waitMs: { type: "number", description: "Wait up to this long for a fresh status frame, default 0" },
        historyMs: { type: "number", description: "Intensity history window, default 600000 (10 min), max 1800000" },
        waveSeconds: { type: "number", description: "Waveform window for RMS/peak, 30/60/120, default 30" },
        includeHistory: { type: "boolean", description: "Include intensity history points, default true" },
      },
    },
  },
  {
    name: "query_history",
    description: "Query the local SQLite history (persists across restarts, unlike the in-memory ring): frames in a time range with intensity/PGA/RMS/peak per frame, optionally the raw x/y/z waveform. Requires node:sqlite (Node >=22.5); on older Node the database is disabled and this returns an error explaining why.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: ['string','integer'], description: 'Start time: ISO or epoch ms' },
        to: { type: ['string','integer'], description: 'End time: ISO or epoch ms' },
        timeField: { type: 'string', enum: ['received','device'], default: 'received' },
        limit: { type: 'integer', minimum: 1, maximum: 5000, default: 100 },
        offset: { type: 'integer', minimum: 0, default: 0 },
        order: { type: "string", enum: ["asc", "desc"], description: "Sort by receive time, default desc (newest first)" },
        minIntensity: { type: "number", description: "Only frames with intensity >= this value" },
        includeWaveform: { type: "boolean", description: "Include x/y/z sample arrays (float32 precision), default false" },
      },
    },
  },
  {
    name: "export_history",
    description: "Export stored history to a file: CSV (summary columns), JSONL (full frame objects, optional waveform) or miniSEED (three-axis waveform, readable by ObsPy/libmseed). Writes to the given path or a temp file and returns {path, rows, bytes}; miniSEED also reports records, samples and channel codes.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["csv", "jsonl", "mseed"], description: "Output format, default csv" },
        from: { type: ['string','integer'], description: 'Start time: ISO or epoch ms' },
        to: { type: ['string','integer'], description: 'End time: ISO or epoch ms' },
        timeField: { type: 'string', enum: ['received','device'], default: 'received' },
        path: { type: "string", description: "Default <temp>/es-net-history-<ms>.<fmt>. miniSEED includes the device station code before the timestamp." },
        includeWaveform: { type: "boolean", description: "JSONL only: include x/y/z arrays, default false" },
        sampleRate: { type: "number", description: "miniSEED only: sampling rate in Hz, default 50 (the device frame rate)" },
      },
    },
  },
  {
    name: "get_db_stats",
    description: "Local history database status: engine, file path and size, stored frame count, first/last frame time, status rows, retention days and pending writes. If persistence is unavailable it reports the reason.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "export_mseed",
    description: "Export three-axis miniSEED v2.4 (4096-byte records, float32, default 50 Hz). Channels ES.<station>.00.SNZ/SNN/SNE use the last five device ID digits, or ESNET if unknown. Returns path, rows, bytes, records, samples and channels.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: ['string','integer'], description: 'Start time: ISO or epoch ms' },
        to: { type: ['string','integer'], description: 'End time: ISO or epoch ms' },
        timeField: { type: 'string', enum: ['received','device'], default: 'received' },
        path: { type: "string", description: "Output file path, default <temp>/es-net-history-<station>-<ms>.mseed" },
        sampleRate: { type: "number", description: "Sampling rate in Hz, default 50 (the device frame rate)" },
      },
    },
  },
  {
    name: "export_stationxml",
    description: "Write FDSN StationXML 1.1 for this device's SeedLink channels (ES.<station>.00.SNZ/SNN/SNE, 50 Hz). Latitude and longitude come from the public ExpTech station table matched by the device chip ID, unless latitude/longitude are passed. Returns the file path and the coordinates used.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Output file, default <temp>/es-net-stationxml-<station>-<ms>.xml" },
        station: { type: "string", description: "Override the station code (default: last five digits of the device ID)" },
        network: { type: "string", description: "SEED network code, default ES" },
        location: { type: "string", description: "SEED location code, default 00" },
        channels: { type: "array", items: { type: "string" }, description: "Channel codes, default SNZ/SNN/SNE" },
        sampleRate: { type: "number", description: "Sample rate in Hz, default 50" },
        latitude: { type: "number", description: "Override the station table latitude (degrees)" },
        longitude: { type: "number", description: "Override the station table longitude (degrees)" },
        elevation: { type: "number", description: "Elevation in metres, default 0 (the station table has none)" },
        depth: { type: "number", description: "Channel depth below surface in metres, default 0" },
        sensitivity: { type: "number", description: "Counts per m/s^2, default 100000 (1 count = 0.001 gal)" },
        seedlinkHost: { type: "string", description: "SeedLink host recorded in a comment, default the device host" },
        seedlinkPort: { type: "integer", minimum: 1, maximum: 65535, description: "SeedLink port, default 18000" },
        site: { type: "string", description: "Station site name" },
        waitMs: { type: "number", description: "Wait up to this long for an info frame (needed for the device ID), default 3000" },
        refresh: { type: "boolean", description: "Bypass the 10 minute station table cache" },
      },
    },
  },
  {
    name: "get_identity",
    description: "Latest network/device identifiers recorded by the opt-in identity log (SSID, BSSID, IP, gateway, netmask, DNS, auth/PHY, TX power, disconnect reason, hostname, chipId, model, firmware). Requires the server to be started with --db-identity (or ES_NET_DB_IDENTITY=1); otherwise it explains how to enable it. Values still honour redaction unless --no-redact.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_device_settings",
    description: "Read the device settings over HTTP (GET /settings): hasOled, hasBuzzer, oledSleep, oledAwakeS (remaining lit seconds, the same quantity as status v6 health.oled.awakeS) and the buzzer alert levels buzz1/buzz2 (0-9, 0 = off). Reports unsupported for firmware without the endpoint.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_devices",
    description: "List the devices this one knows about (GET /devices): self, owner and a devices array of {id, model, ip, web}, the same list the official dashboard shows. Device ids and IPs are masked unless the server runs with --no-redact.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "set_device_settings",
    description: "CHANGES THE DEVICE. Write OLED sleep and buzzer alert levels (POST /settings with the X-ES-Settings header). Only fields this hardware has are sent, and buzz2 must be higher than buzz1 unless one of them is 0 (off). Returns the settings before and after the write.",
    inputSchema: {
      type: "object",
      properties: {
        oledSleep: { type: "boolean", description: "true = screen sleeps until shaken (then lit 60s), false = screen stays on" },
        buzz1: { type: "integer", minimum: 0, maximum: 9, description: "Alert level 1 (3 short beeps), 0 = off" },
        buzz2: { type: "integer", minimum: 0, maximum: 9, description: "Alert level 2 (5 long beeps), must exceed buzz1 unless 0, 0 = off" },
      },
    },
  },
  ...ANALYSIS_TOOLS,
  ...EVENT_TOOLS,
  ...ALERT_TOOLS,
  ...HEALTH_ALERT_TOOLS,
];

async function callTool(name, args) {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) throw new Error(`unknown tool ${name}`);
  validateArgs(tool.inputSchema, args);
  if (ANALYSIS_TOOLS.some(t => t.name === name)) {
    return store.enabled ? store.runAnalysis(name, args) : storeDisabled();
  }
  if (EVENT_TOOLS.some(t => t.name === name)) {
    return store.enabled ? callEventTool(name, store, args) : storeDisabled();
  }
  if (ALERT_TOOLS.some(t => t.name === name)) return alerts.call(name, args);
  if (HEALTH_ALERT_TOOLS.some(t => t.name === name)) return healthAlerts.call(name, args);
  switch (name) {
    case "get_device_info": {
      const waitMs = Math.min(Math.max(Number(args.waitMs ?? 5000) || 0, 0), 30000);
      if (!state.info && waitMs > 0) await waitFor(() => !!state.info, waitMs);
      return state.info ? maybeRedact({ ...state.info, cachedAt: state.statusAt }) : { error: "no info frame received yet", lastError: state.lastError, connected: state.connected };
    }
    case "get_device_status": {
      const waitMs = Math.min(Math.max(Number(args.waitMs ?? 0) || 0, 0), 30000);
      const since = Date.now();
      if (waitMs > 0) await waitFor(() => state.statusAt && state.statusAt >= since, waitMs);
      return state.status ? maybeRedact({ ...state.status, ageMs: state.statusAt ? Date.now() - state.statusAt : null }) : { error: "no status frame received yet", lastError: state.lastError, connected: state.connected };
    }
    case "get_latest_samples": {
      const waitMs = Math.min(Math.max(Number(args.waitMs ?? 0) || 0, 0), 30000);
      const since = Date.now();
      if (waitMs > 0) await waitFor(() => state.latestDataAt && state.latestDataAt >= since, waitMs);
      if (!state.latestData) return { error: "no data frame received yet", lastError: state.lastError, connected: state.connected };
      const d = state.latestData;
      return { summary: dataSummary(d), x: d.x, y: d.y, z: d.z };
    }
    case "get_sample_window": {
      const windowMs = Math.min(Math.max(Number(args.windowMs ?? 30000) || 30000, 1000), 300000);
      const includeSeries = !!args.includeSeries;
      const maxPoints = Math.min(Math.max(Number(args.maxPoints ?? 500) || 500, 10), 10000);
      const cutoff = Date.now() - windowMs;
      const frames = state.history.filter((d) => d.receivedAt >= cutoff);
      const out = { stats: statsSince(windowMs), framesInWindow: frames.length, ...statsSince(windowMs) };
      delete out.stats;
      out.windowCoverage = windowCoverage(windowMs);
      if (includeSeries) {
        let xs = [], ys = [], zs = [], tsArr = [];
        for (const d of frames) {
          const dt = d.count > 0 ? (d.ts) : d.ts;
          for (let i = 0; i < d.x.length; i++) {
            xs.push(d.x[i]); ys.push(d.y[i]); zs.push(d.z[i]);
            tsArr.push(d.ts + (d.count > 1 ? Math.round((i * (1000 / Math.max(1, (state.info?.sampleHz || 100))))) : 0));
          }
        }
        const total = xs.length;
        if (total > maxPoints) {
          const step = Math.ceil(total / maxPoints);
          const pick = (arr) => arr.filter((_, i) => i % step === 0);
          xs = pick(xs); ys = pick(ys); zs = pick(zs); tsArr = pick(tsArr);
        }
        out.series = { points: xs.length, totalPointsBeforeDownsample: total, ts: tsArr, x: xs, y: ys, z: zs };
      }
      out.connected = state.connected;
      return out;
    }
    case "stream_samples": {
      const want = Math.min(Math.max(Number(args.frames ?? 10) || 10, 1), 200);
      const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 15000) || 15000, 1000), 120000);
      const frames = await collectFrames(want, timeoutMs);
      return {
        requested: want,
        collected: frames.length,
        truncatedByTimeout: frames.length < want,
        frames: frames.map((d) => ({ summary: dataSummary(d), ...(args.includeWaveform ? { x: d.x, y: d.y, z: d.z } : {}) })),
        connected: state.connected,
        lastError: state.lastError,
      };
    }
    case "get_connection_status": {
      return {
        redact: REDACT_ENABLED,
        url: displayUrl(DEVICE_URL),
        urls: displayUrls(DEVICE_URLS),
        activeUrl: displayUrl(state.activeUrl),
        urlIndex: state.urlIndex,
        fallback: DEVICE_URLS.length > 1 ? displayUrls(DEVICE_URLS.slice(1)) : [],
        primary: displayUrl(DEVICE_URLS[0]),
        connected: state.connected,
        lastError: state.lastError,
        bootId: REDACT_ENABLED ? maskId(state.bootId) : state.bootId,
        counts: state.counts,
        historyFrames: state.history.length,
        historyCap: HISTORY_CAP, stalls: state.stalls, stallMs: STALL_MS,
        reconnects: state.stream.reconnects, lastByteAgeMs: state.lastByteAt ? Date.now() - state.lastByteAt : null,
        resume: { ...state.resume, lastFrameId: state.resumeCursors.get(state.activeUrl)?.lastFrameId ?? null },
        lastStatusAgeMs: state.statusAt ? Date.now() - state.statusAt : null,
        lastDataAgeMs: state.latestDataAt ? Date.now() - state.latestDataAt : null,
        hasInfo: !!state.info,
        hasStatus: !!state.status,
        hasData: !!state.latestData,
        db: {
          enabled: !!store.enabled,
          path: dbDisplayPath(),
          engine: store.engine || null,
          reason: store.reason || null,
          identity: !!DB_IDENTITY,
        },
        fdsn: fdsn ? {
          enabled: true,
          host: FDSN_HOST,
          port: fdsn.port,
          url: `http://${FDSN_HOST === "0.0.0.0" ? "127.0.0.1" : FDSN_HOST}:${fdsn.port}/fdsnws/`,
          lanUrl: fdsnLanUrl(fdsn.port),
          network: FDSN_NETWORK,
          requests: fdsn.stats.requests,
          stationRequests: fdsn.stats.station,
          dataselectRequests: fdsn.stats.dataselect,
          availabilityRequests: fdsn.stats.availability,
          bytes: fdsn.stats.bytes,
          errors: fdsn.stats.errors,
          startedAt: fdsn.stats.startedAt,
        } : { enabled: false, port: FDSN_PORT, hint: "start with --fdsn (or ES_NET_FDSN=1) to serve /fdsnws/" },
      };
    }
    case "get_dashboard": {
      const waitMs = Math.min(Math.max(Number(args.waitMs ?? 0) || 0, 0), 30000);
      const since = Date.now();
      if (waitMs > 0) await waitFor(() => state.statusAt && state.statusAt >= since, waitMs);
      // make sure there is at least one data frame to compute waveforms/peaks from
      if (!state.latestData) await waitFor(() => !!state.latestData, Math.max(waitMs, 3000));
      const historyMs = Math.min(Math.max(Number(args.historyMs ?? 600000) || 600000, 10000), 1800000);
      const waveSeconds = [30, 60, 120].includes(Number(args.waveSeconds)) ? Number(args.waveSeconds) : 30;
      const includeHistory = args.includeHistory === undefined ? true : !!args.includeHistory;
      const dash = buildDashboard({
        info: state.info,
        status: state.status,
        statusAt: state.statusAt,
        frames: state.history,
        latestData: state.latestData,
        latestDataAt: state.latestDataAt,
        counts: state.counts,
        stream: state.stream,
      });
      // widen/narrow the waveform + history windows per request
      dash.waveform = { windowMs: waveSeconds * 1000, ...waveStatsLocal(state.history, waveSeconds * 1000) };
      dash.intensityHistory = [];
      if (includeHistory) {
        const now = Date.now();
        const backfill = store.enabled && (!state.history.length || state.history[0].receivedAt > now - historyMs);
        const points = backfill ? store.trendPoints({ fromMs: now - historyMs, toMs: now + 1 })
          : intensityHistoryLocal(state.history, historyMs, now);
        const actual = points.length ? points.at(-1).t - points[0].t : 0;
        const coverage = Math.min(1, points.length * 500 / historyMs, (actual + 500) / historyMs);
        dash.intensityHistory = points;
        dash.historyCoverage = { source: backfill ? 'sqlite' : 'memory', requestedWindowMs: historyMs,
          actualWindowMs: actual, coverage, truncated: coverage < 0.999, expectedFrameMs: 500,
          ...(backfill ? {} : windowCoverage(historyMs)) };
      }
      const out = maybeRedact(dash);
      out.connected = state.connected;
      out.lastError = state.lastError;
      return out;
    }
    case "query_history": {
      if (!store.enabled) return storeDisabled();
      const limit = Math.min(Math.max(Number(args.limit ?? 100) || 100, 1), 5000);
      const offset = Math.max(Number(args.offset ?? 0) || 0, 0);
      const order = String(args.order || "desc").toLowerCase() === "asc" ? "asc" : "desc";
      const frames = store.query({
        fromMs: args.from, toMs: args.to, timeField: args.timeField, limit, offset, order,
        minIntensity: args.minIntensity, includeWaveform: !!args.includeWaveform,
      });
      return {
        database: dbDisplayPath(),
        count: frames.length, limit, offset, order,
        from: args.from ?? null, to: args.to ?? null, timeField: args.timeField ?? 'received',
        frames,
      };
    }
    case "export_mseed":
    case "export_history": {
      if (!store.enabled) return storeDisabled();
      const format = name === 'export_mseed' ? 'mseed' : args.format ?? 'csv';
      if (format === 'mseed' && !state.info) await waitFor(() => !!state.info, 1500);
      const r = await store.runAnalysis('export_history', {
        format, fromMs: args.from, toMs: args.to, timeField: args.timeField,
        deviceId: format === 'mseed' ? state.info?.chipId : undefined,
        outPath: args.path || null, includeWaveform: !!args.includeWaveform,
        sampleRate: Number(args.sampleRate) > 0 ? Number(args.sampleRate) : 50,
      });
      return { ...r, database: dbDisplayPath() };
    }
    case "get_db_stats": {
      if (!store.enabled) return storeDisabled();
      const s = store.stats();
      return { ...s, path: dbDisplayPath(), identity: !!DB_IDENTITY };
    }
    case "export_stationxml": {
      if (!state.info) await waitFor(() => !!state.info, Math.min(Math.max(Number(args.waitMs ?? 3000) || 0, 0), 10000));
      const deviceId = state.info?.chipId ?? null;
      const station = args.station || stationFromDeviceId(deviceId) || "ESNET";
      let row = null, tableError = null;
      try { row = findStation(await fetchStationTable({ force: !!args.refresh }), deviceId ?? station); }
      catch (e) { tableError = e.message; }
      const latitude = Number.isFinite(args.latitude) ? args.latitude : row?.lat;
      const longitude = Number.isFinite(args.longitude) ? args.longitude : row?.lon;
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return {
          error: "no coordinates for this device", station,
          tableError: tableError ?? "device id not in the station table",
          hint: "pass latitude and longitude explicitly",
        };
      }
      const network = args.network || "ES";
      const location = args.location || "00";
      const channels = Array.isArray(args.channels) && args.channels.length ? args.channels : DEFAULT_CHANNELS;
      let host = args.seedlinkHost || null;
      if (!host) { try { host = new URL(state.activeUrl || DEVICE_URLS[0]).hostname; } catch { host = null; } }
      const port = Number.isFinite(args.seedlinkPort) ? args.seedlinkPort : 18000;
      const xml = buildStationXml({
        deviceId, station, network, location, channels,
        sampleRate: Number.isFinite(args.sampleRate) && args.sampleRate > 0 ? args.sampleRate : 50,
        latitude, longitude,
        elevation: Number.isFinite(args.elevation) ? args.elevation : 0,
        depth: Number.isFinite(args.depth) ? args.depth : 0,
        siteName: args.site || null,
        seedlinkHost: host, seedlinkPort: port,
        tableRow: row,
        sensitivity: Number.isFinite(args.sensitivity) && args.sensitivity > 0 ? args.sensitivity : 100000,
      });
      const outPath = stationXmlPath(station, args.path || null);
      writeStationXml(xml, outPath);
      return {
        path: outPath, station, network, location,
        channels: channels.map((c) => `${network}.${station}.${location}.${c}`),
        latitude, longitude,
        seedlink: host ? `tcp://${REDACT_ENABLED ? maskIp(host) : host}:${port}` : null,
        source: row ? STATION_TABLE_URL : "explicit",
        bytes: Buffer.byteLength(xml),
      };
    }
    case "get_identity": {
      if (!store.enabled) return storeDisabled();
      if (!DB_IDENTITY) {
        return { enabled: false, error: "identity logging disabled", hint: "start with --db-identity or ES_NET_DB_IDENTITY=1 to store SSID/BSSID/IP/MAC/hostname" };
      }
      const row = store.latestIdentity();
      return { enabled: true, database: store.path ? dbDisplayPath() : null, latest: row ? maybeRedact(row) : null };
    }
    case "get_device_settings": {
      const r = await readDeviceSettings();
      if (r.error) return { host: r.host ?? null, supported: r.supported ?? null, error: r.error, failures: r.failures ?? [] };
      return {
        host: r.host, supported: r.supported, ...r.settings, fetchedAt: r.fetchedAt,
        // Same counter the stream carries in STATUS v6; a mismatch means one of them is stale.
        statusAwakeS: state.status?.health?.oled?.awakeS ?? null,
      };
    }
    case "list_devices": {
      const r = await deviceRequest("/devices");
      if (!r.host) return { error: "device unreachable", failures: r.failures };
      const host = displayUrl(r.host);
      if (r.status === 404 || r.status === 405) return { host, supported: false, status: r.status, error: "this firmware has no /devices endpoint" };
      if (!r.ok) return { host, status: r.status, error: `device replied ${r.status}` };
      let body;
      try { body = JSON.parse(r.text); } catch { return { host, error: "device sent malformed JSON" }; }
      const list = Array.isArray(body?.devices) ? body.devices : [];
      const hideId = (v) => (REDACT_ENABLED && v != null ? maskId(v) : v ?? null);
      const hideIp = (v) => (REDACT_ENABLED && v != null ? maskIp(v) : v ?? null);
      return {
        host, redact: REDACT_ENABLED,
        self: hideId(body?.self ?? null), owner: hideId(body?.owner ?? null),
        count: list.length,
        devices: list.map((d) => ({ id: hideId(d?.id ?? null), model: d?.model ?? null, ip: hideIp(d?.ip ?? null), web: !!d?.web })),
      };
    }
    case "set_device_settings": {
      const want = {};
      if (args.oledSleep !== undefined) want.oledSleep = !!args.oledSleep;
      if (args.buzz1 !== undefined) want.buzz1 = Number(args.buzz1);
      if (args.buzz2 !== undefined) want.buzz2 = Number(args.buzz2);
      if (!Object.keys(want).length) {
        return { applied: false, error: "nothing to change", hint: "pass oledSleep, buzz1 or buzz2" };
      }
      const before = await readDeviceSettings(8000);
      if (before.error) return { applied: false, host: before.host ?? null, error: before.error, failures: before.failures ?? [] };
      const cur = before.settings;
      const form = new URLSearchParams();
      if (want.oledSleep !== undefined) {
        if (!cur.hasOled) return { applied: false, error: "this device has no OLED", settings: cur };
        form.set("oled_sleep", want.oledSleep ? "1" : "0");
      }
      if (want.buzz1 !== undefined || want.buzz2 !== undefined) {
        if (!cur.hasBuzzer) return { applied: false, error: "this device has no buzzer", settings: cur };
        const next1 = want.buzz1 !== undefined ? want.buzz1 : cur.buzz1;
        const next2 = want.buzz2 !== undefined ? want.buzz2 : cur.buzz2;
        if (next1 > 0 && next2 > 0 && next2 <= next1) {
          return { applied: false, error: "buzz2 must be higher than buzz1, or either set to 0 (off)", requested: { buzz1: next1, buzz2: next2 }, settings: cur };
        }
        if (want.buzz1 !== undefined) form.set("buzz1", String(want.buzz1));
        if (want.buzz2 !== undefined) form.set("buzz2", String(want.buzz2));
      }
      const r = await deviceRequest("/settings", {
        method: "POST", body: form.toString(), timeoutMs: 8000,
        headers: { "content-type": "application/x-www-form-urlencoded", "x-es-settings": "1" },
      });
      if (!r.host) return { applied: false, error: "device unreachable", sent: Object.fromEntries(form), failures: r.failures };
      if (r.status === 503) return { applied: false, status: 503, error: "device is busy, try again later", sent: Object.fromEntries(form) };
      if (!r.ok) {
        let msg = (r.text || "").slice(0, 200);
        try { const j = JSON.parse(r.text); if (typeof j?.error === "string" && j.error) msg = j.error; } catch { /* plain-text body */ }
        return { applied: false, status: r.status, error: msg || `device replied ${r.status}`, sent: Object.fromEntries(form) };
      }
      let after = null;
      try { after = parseDeviceSettings(JSON.parse(r.text)); } catch { /* the device may answer without a body */ }
      if (!after) {
        const check = await readDeviceSettings(4000);
        after = check.settings ?? null;
      }
      return { applied: true, host: displayUrl(r.host), sent: Object.fromEntries(form), before: cur, after };
    }
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

// ---------------- JSON-RPC stdio ----------------
// A request's output is collected in an AsyncLocalStorage bucket so the same
// send() can serve stdout (stdio) and HTTP (/mcp) without mixing replies.
const rpcScope = new AsyncLocalStorage();
const queuedNotifications = [];

function send(obj) {
  const bucket = rpcScope.getStore();
  if (bucket) { bucket.push(obj); return; }
  if (MCP_HTTP_PORT) {
    // Daemon mode has no stdio reader: keep server-initiated notifications for
    // the next /mcp call instead of losing them on a closed stdout.
    queuedNotifications.push(obj);
    if (queuedNotifications.length > 200) queuedNotifications.shift();
    return;
  }
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function result(id, r) { send({ jsonrpc: "2.0", id, result: r }); }
function rpcError(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return result(id, {
      protocolVersion: (params && params.protocolVersion) || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "es-net-mcp", version: VERSION },
    });
  }
  if (method === "notifications/initialized" || method === "ping") {
    if (id !== undefined) result(id, {});
    return;
  }
  if (method === "tools/list") {
    return result(id, { tools: TOOLS });
  }
  if (method === "tools/call") {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      const data = await callTool(name, args);
      return result(id, {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
      });
    } catch (e) {
      return result(id, {
        content: [{ type: "text", text: `Error: ${e.message}` }],
        isError: true,
      });
    }
  }
  if (id !== undefined) rpcError(id, -32601, `method not found: ${method}`);
}

// Optional MCP-over-HTTP endpoint for attach clients (see attach.mjs).
if (MCP_HTTP_PORT) {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, pid: process.pid, version: VERSION, uptimeS: Math.round(process.uptime()) }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST /mcp or GET /health" }));
      return;
    }
    let body = "";
    try {
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4 * 1024 * 1024) throw new Error("request body too large");
      }
      const msg = JSON.parse(body);
      const bucket = queuedNotifications.splice(0);
      await rpcScope.run(bucket, () => handle(msg));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(bucket));
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e && e.message || e) }));
    }
  });
  server.listen(MCP_HTTP_PORT, "127.0.0.1", () => {
    process.stderr.write(`[es-net-mcp] MCP bridge on http://127.0.0.1:${MCP_HTTP_PORT}/mcp\n`);
  });
}

let stdinBuf = "";
process.stdin.on("error", () => {});
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  let idx;
  while ((idx = stdinBuf.indexOf("\n")) >= 0) {
    const line = stdinBuf.slice(0, idx).trim();
    stdinBuf = stdinBuf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const bucket = [];
    rpcScope.run(bucket, () => handle(msg)).catch((e) => {
      bucket.push({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32603, message: String(e && e.message || e) } });
    }).finally(() => {
      for (const out of bucket) process.stdout.write(JSON.stringify(out) + "\n");
    });
  }
});

process.stderr.write(`[es-net-mcp] starting, redact=${REDACT_ENABLED}, urls=${displayUrls(DEVICE_URLS).join(" -> ")}\n`);
if (store.enabled) process.stderr.write(`[es-net-mcp] history db: ${dbDisplayPath()} (retention ${DB_RETENTION_DAYS}d)\n`);
else process.stderr.write(`[es-net-mcp] history db disabled: ${store.reason}\n`);
const shutdown = () => { state.shuttingDown = true; state.abort?.abort(); store.close?.(); fdsn?.stop?.(); };
process.on("exit", shutdown);
process.on("SIGINT", () => { shutdown(); process.exit(0); });
process.on("SIGTERM", () => { shutdown(); process.exit(0); });
if (fdsn) fdsn.start().catch((e) => process.stderr.write(`[es-net-mcp] fdsn failed to start: ${e && e.message || e}\n`));
else process.stderr.write(`[es-net-mcp] fdsn disabled (--fdsn to serve /fdsnws/ on port ${FDSN_PORT})\n`);
connectLoop().catch((e) => noteError("fatal", e));
