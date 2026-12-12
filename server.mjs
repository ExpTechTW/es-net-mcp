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
// Env:
//   ES_NET_URL   full/base URL, tried first (same rules as --url)
//   ES_NET_IP    IP/host[:port] for direct connection, tried before the defaults
//   ES_PRO_URL   deprecated alias for ES_NET_URL
//   ES_NET_REDACT  1/true (default) = mask MAC/SSID/IP/hostname/chipId/bootId/sha in tool output; 0/off = raw
// Zero dependencies: Node >=18 built-ins only (fetch + ReadableStream).
import { decodeFrame, intensityBucket, redact, maskId, maskIp } from "./decode.mjs";
import { buildDashboard, waveStats as waveStatsLocal, intensityHistory as intensityHistoryLocal, authLabel, phyLabel, reasonLabel, rssiLevel, taskStateLabel, transportLabel } from "./dashboard.mjs";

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
    if (key === "--url" || key === "--ip" || key === "--host") {
      out[key.slice(2)] = val;
      if (eq < 0) i++;
    }
  }
  return out;
}
const CLI = parseArgs(process.argv.slice(2));
// --help / --version must not touch stdout JSON-RPC stream: print to stderr and exit before connecting.
if (CLI.help || CLI.h) {
  process.stderr.write(`es-net-mcp (ES-Net MCP server, stdio)\n\nUsage:\n  es-net-mcp [--ip <DEVICE_IP>] [--url <URL>] [--no-redact]\n  npx es-net-mcp [--ip <DEVICE_IP>]\n  node server.mjs [--ip <DEVICE_IP>]\n\nOptions:\n  --ip <host[:port]>   Direct IP first, es-net.local fallback (env ES_NET_IP)\n  --url <url>          Full/base URL, /events auto-appended (env ES_NET_URL)\n  --redact             Mask MAC/SSID/IP/hostname/chipId/bootId/sha in output (default)\n  --no-redact          Output raw values (env ES_NET_REDACT=0)\n  --help, -h           This help\n  --version, -v        Version\n`);
  process.exit(0);
}
if (CLI.version || CLI.v) {
  process.stderr.write("es-net-mcp 1.0.0\n");
  process.exit(0);
}
const DEVICE_URLS = (() => {
  const urls = [];
  const add = (u) => { if (u && !urls.includes(u)) urls.push(u); };
  add(toEventsUrl(CLI.url || process.env.ES_NET_URL || process.env.ES_PRO_URL));
  add(toIpUrl(CLI.ip || CLI.host || process.env.ES_NET_IP));
  add(PRIMARY_URL);
  add(toIpUrl(DEFAULT_FALLBACK_IP));
  return urls;
})();
const DEVICE_URL = DEVICE_URLS[0];
const REDACT_ENABLED = (() => {
  const pick = CLI.redact ?? process.env.ES_NET_REDACT;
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

// ---------------- SSE client ----------------
const state = {
  connected: false,
  lastError: null,
  bootId: null,
  info: null,
  status: null,
  statusAt: null,      // Date.now() of last status
  latestData: null,    // decoded data frame
  latestDataAt: null,
  history: [],         // decoded data frames (ring, capped)
  counts: { info: 0, status: 0, data: 0, errors: 0 },
  abort: null,
  evTimer: null,
  urlIndex: 0,
  activeUrl: null,
  urls: DEVICE_URLS,
  stream: { reconnects: 0, bytesTotal: 0, bytesPerSec: null, connectedAt: null },
};
const HISTORY_CAP = 2000;

function noteError(scope, err) {
  state.counts.errors++;
  state.lastError = `${scope}: ${err && err.message ? err.message : String(err)}`;
  process.stderr.write(`[es-net-mcp] ${state.lastError}\n`);
}

function handleFrame(eventName, id, dataB64) {
  let bytes;
  try { bytes = Buffer.from(dataB64, "base64"); } catch (e) { noteError("base64", e); return; }
  try {
    const decoded = decodeFrame(bytes);
    if (decoded.kind === "info") {
      state.info = decoded; state.bootId = decoded.bootId; state.counts.info++;
    } else if (decoded.kind === "status") {
      state.status = decoded; state.statusAt = Date.now(); state.counts.status++;
    } else if (decoded.kind === "data") {
      decoded.frameId = id != null ? Number(id) : null;
      decoded.receivedAt = Date.now();
      state.latestData = decoded; state.latestDataAt = decoded.receivedAt; state.counts.data++;
      state.history.push(decoded);
      if (state.history.length > HISTORY_CAP) state.history.splice(0, state.history.length - HISTORY_CAP);
    }
  } catch (e) {
    noteError(`decode ${eventName}#${id}`, e);
  }
}

async function connectLoop() {
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const ctrl = new AbortController();
    state.abort = ctrl;
    const url = DEVICE_URLS[state.urlIndex % DEVICE_URLS.length];
    try {
      const res = await fetch(url, {
        headers: { Accept: "text/event-stream" },
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      state.connected = true;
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
      const dec = new TextDecoder();
      let buf = "";
      let ev = "message", id = null, dataLines = [];
      const flush = () => {
        if (dataLines.length) handleFrame(ev, id, dataLines.join(""));
        ev = "message"; id = null; dataLines = [];
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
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
          if (line.startsWith(":")) continue;
          const colon = line.indexOf(":");
          if (colon < 0) continue;
          const key = line.slice(0, colon);
          const val = line.slice(colon + 1).replace(/^ /, "");
          if (key === "event") ev = val;
          else if (key === "id") id = val;
          else if (key === "data") dataLines.push(val);
          // retry: ignored (server sends retry: 2000)
        }
        if (state.evTimer) { clearTimeout(state.evTimer); state.evTimer = null; }
      }
      throw new Error("stream closed by device");
    } catch (e) {
      state.connected = false;
      state.urlIndex = (state.urlIndex + 1) % DEVICE_URLS.length;
      const nextUrl = DEVICE_URLS[state.urlIndex];
      noteError(`connection ${url}`, e);
      if (ctrl.signal.aborted) return;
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
       frames: { type: "number", description: "Number of frames to collect, default 10, max 200" },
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
];

async function callTool(name, args) {
  args = args || {};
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
      const startIdx = state.history.length;
      const startDataCount = state.counts.data;
      const ok = await waitFor(() => state.history.length - startIdx >= want || state.counts.data - startDataCount >= want, timeoutMs);
      void ok;
      const frames = state.history.slice(startIdx);
      return {
        requested: want,
        collected: frames.length,
        truncatedByTimeout: frames.length < want,
        frames: frames.map((d) => ({ summary: dataSummary(d) })),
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
        lastStatusAgeMs: state.statusAt ? Date.now() - state.statusAt : null,
        lastDataAgeMs: state.latestDataAt ? Date.now() - state.latestDataAt : null,
        hasInfo: !!state.info,
        hasStatus: !!state.status,
        hasData: !!state.latestData,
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
      dash.intensityHistory = includeHistory ? intensityHistoryLocal(state.history, historyMs) : [];
      const out = maybeRedact(dash);
      out.connected = state.connected;
      out.lastError = state.lastError;
      return out;
    }
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

// ---------------- JSON-RPC stdio ----------------
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
function result(id, r) { send({ jsonrpc: "2.0", id, result: r }); }
function rpcError(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return result(id, {
      protocolVersion: (params && params.protocolVersion) || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "es-net-mcp", version: "1.0.0" },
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
    handle(msg).catch((e) => rpcError(msg.id ?? null, -32603, String(e && e.message || e)));
  }
});

process.stderr.write(`[es-net-mcp] starting, redact=${REDACT_ENABLED}, urls=${displayUrls(DEVICE_URLS).join(" -> ")}\n`);
connectLoop().catch((e) => noteError("fatal", e));
