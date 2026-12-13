import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData, MessageChannel } from 'node:worker_threads';
import { encodeDataFrame, samples } from './fixtures.mjs';

// The server is exercised through its real JSON-RPC streams; only fetch is faked,
// so a synthetic device can push frames, stall, disconnect and replay at will.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rpcClient(worker) {
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  worker.stdout.setEncoding('utf8');
  worker.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(msg.id);
      if (waiter) { pending.delete(msg.id); waiter(msg); }
    }
  });
  return async (method, params = {}, timeoutMs = 20000) => {
    const id = nextId++;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, timeoutMs);
      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    });
    worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return reply;
  };
}

async function callTool(rpc, name, args = {}, timeoutMs) {
  const msg = await rpc('tools/call', { name, arguments: args }, timeoutMs);
  if (msg.error) throw new Error(`${name}: ${msg.error.message}`);
  if (msg.result.isError) throw new Error(`${name}: ${msg.result.content[0].text}`);
  return msg.result.structuredContent;
}

async function waitConnected(rpc, want = true) {
  for (let i = 0; i < 120; i++) {
    const s = await callTool(rpc, 'get_connection_status');
    if (s.connected === want) return s;
    await sleep(50);
  }
  throw new Error(`stream never became ${want ? 'connected' : 'disconnected'}`);
}

async function suite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-net-live-'));
  const file = path.join(dir, 'live.db');
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL(import.meta.url), {
    stdin: true, stdout: true, stderr: true, transferList: [port2],
    argv: ['--url', 'http://device.local/events', '--db', file, '--db-retention-days', '0',
      '--history-cap', '3', '--stall-ms', '1000', '--no-redact'],
    workerData: { mock: true, control: port2 },
  });
  worker.stderr.setEncoding('utf8');
  worker.stderr.on('data', (d) => { if (process.env.ES_NET_TEST_VERBOSE) process.stderr.write(`[server] ${d}`); });
  const device = port1;
  const send = (msg) => device.postMessage(msg);
  const rpc = rpcClient(worker);
  // Frames pushed before the server connects are lost, so replay each burst
  // until the expected frame is observed instead of guessing at timing.
  const burst = async (count, tsBase, frameIdBase) => {
    for (let attempt = 0; attempt < 60; attempt++) {
      for (let i = 0; i < count; i++) send({ type: 'push', ts: tsBase + i * 500, frameId: frameIdBase + i });
      await sleep(150);
      const s = await callTool(rpc, 'get_connection_status');
      if (s.counts.data >= count) return s;
    }
    throw new Error('device frames never reached the server');
  };
  try {
    await waitConnected(rpc);

    const base = Date.parse('2026-01-02T00:00:00Z');
    // 1. A full ring must not stop stream_samples from collecting new frames.
    await burst(3, base, 100);
    const ring = await callTool(rpc, 'get_connection_status');
    assert.equal(ring.historyCap, 3);
    assert.equal(ring.stallMs, 1000);
    assert.equal(ring.historyFrames, 3, 'ring must stay at --history-cap');
    const pendingStream = callTool(rpc, 'stream_samples', { frames: 4, timeoutMs: 5000, includeWaveform: true });
    await sleep(100);
    for (let i = 0; i < 4; i++) send({ type: 'push', ts: base + 2000 + i * 500, frameId: 200 + i });
    const streamed = await pendingStream;
    assert.equal(streamed.collected, 4, 'stream must deliver every requested frame while the ring is full');
    assert.equal(streamed.truncatedByTimeout, false);
    assert.ok(Array.isArray(streamed.frames[0].x), 'includeWaveform must return xyz arrays');

    // 2. Replayed frames (same ts + SSE id) are dropped, and counted as duplicates.
    const before = await callTool(rpc, 'get_connection_status');
    for (let i = 0; i < 3; i++) send({ type: 'push', ts: base + 2000 + i * 500, frameId: 200 + i });
    await sleep(200);
    const after = await callTool(rpc, 'get_connection_status');
    assert.equal(after.counts.data - before.counts.data, 0, 'replayed frames must not be stored again');
    assert.equal(after.counts.duplicates - before.counts.duplicates, 3, 'replays must be counted as duplicates');

    // 3. stream_samples times out cleanly when the device stays quiet.
    const empty = await callTool(rpc, 'stream_samples', { frames: 2, timeoutMs: 1200 });
    assert.equal(empty.collected, 0);
    assert.equal(empty.truncatedByTimeout, true);

    // 4. A quiet-but-open stream is dropped by the watchdog and reconnected.
    const stalledFrom = await callTool(rpc, 'get_connection_status');
    send({ type: 'mode', mode: 'silent' });
    for (let i = 0; i < 60; i++) {
      const s = await callTool(rpc, 'get_connection_status');
      if (s.stalls > stalledFrom.stalls) break;
      await sleep(100);
    }
    const stalledTo = await callTool(rpc, 'get_connection_status');
    assert.ok(stalledTo.stalls > stalledFrom.stalls, 'watchdog must record a stall');
    send({ type: 'mode', mode: 'open' });
    await waitConnected(rpc);
    const reconnected = await callTool(rpc, 'get_connection_status');
    assert.ok(reconnected.counts.data >= 7, 'frames from before the stall must survive the reconnect');

    // 5. A window longer than the ring is backfilled from SQLite, with coverage.
    const dash = await callTool(rpc, 'get_dashboard', { historyMs: 1800000, includeHistory: true });
    assert.ok(Array.isArray(dash.intensityHistory));
    assert.ok(dash.intensityHistory.length > 3, 'long windows must include stored points beyond the ring');
    assert.equal(dash.historyCoverage.source, 'sqlite');
    assert.ok(dash.historyCoverage.coverage > 0 && dash.historyCoverage.coverage <= 1);
    assert.equal(typeof dash.historyCoverage.truncated, 'boolean');

    // 5b. A memory-only window reports that the ring cannot cover it.
    const window = await callTool(rpc, 'get_sample_window', { windowMs: 300000 });
    assert.equal(window.windowCoverage.requestedWindowMs, 300000);
    assert.equal(window.windowCoverage.historyCap, 3);
    assert.equal(window.windowCoverage.capped, true);
    assert.ok(window.windowCoverage.coverage < 0.01, 'a 5 min window cannot fit a 3 frame ring');
    assert.equal(window.windowCoverage.truncated, true);

    // 6. Invalid arguments are rejected by the schema validator, not the tool body.
    const bad = await rpc('tools/call', { name: 'stream_samples', arguments: { frames: 0 } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /frames must be >= 1/);
    const unknown = await rpc('tools/call', { name: 'stream_samples', arguments: { nope: 1 } });
    assert.match(unknown.result.content[0].text, /Unknown argument: nope/);

    // 7. Export streams every stored row to disk.
    const exported = await callTool(rpc, 'export_history', { format: 'csv', path: path.join(dir, 'out.csv') });
    assert.ok(exported.rows >= 7, `expected stored rows, got ${exported.rows}`);
    const csv = fs.readFileSync(exported.path, 'utf8').trim().split('\n');
    assert.equal(csv.length, exported.rows + 1);
    const jsonl = await callTool(rpc, 'export_history', { format: 'jsonl', path: path.join(dir, 'out.jsonl') });
    assert.equal(jsonl.rows, exported.rows);
    const stats = await callTool(rpc, 'get_db_stats');
    assert.ok(stats.bytes > 0 && stats.walBytes >= 0, 'db stats must report file and WAL size');

    // 8. Device HTTP endpoints: settings read, device list, and a guarded write.
    const s0 = await callTool(rpc, 'get_device_settings');
    assert.equal(s0.supported, true, 'the fake device serves /settings');
    assert.equal(s0.hasOled, true);
    assert.equal(s0.oledSleep, false);
    assert.equal(s0.buzz2, 4);
    assert.equal(s0.oledAwakeS, 0);
    const devices = await callTool(rpc, 'list_devices');
    assert.equal(devices.count, 1);
    assert.equal(devices.self, 'ABCDEF1');
    assert.deepEqual(devices.devices[0], { id: 'ABCDEF1', model: 'ES-Pro', ip: '192.0.2.7', web: true });

    const badWrite = await callTool(rpc, 'set_device_settings', { buzz1: 5, buzz2: 3 });
    assert.equal(badWrite.applied, false);
    assert.match(badWrite.error, /buzz2 must be higher/);
    const quiet = await callTool(rpc, 'set_device_settings', {});
    assert.equal(quiet.applied, false);
    assert.match(quiet.error, /nothing to change/);

    const wrote = await callTool(rpc, 'set_device_settings', { buzz1: 1, buzz2: 6, oledSleep: true });
    assert.equal(wrote.applied, true, 'write must be accepted by the device');
    assert.deepEqual(wrote.sent, { oled_sleep: '1', buzz1: '1', buzz2: '6' });
    assert.equal(wrote.before.buzz2, 4);
    assert.equal(wrote.after.buzz2, 6);
    assert.equal(wrote.after.oledSleep, true);
    const s1 = await callTool(rpc, 'get_device_settings');
    assert.equal(s1.buzz1, 1);
    assert.equal(s1.oledSleep, true);

    console.log('OK live stream tests');
  } finally {
    worker.stdin.end();
    await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---- worker side: fake fetch behaving like the device SSE endpoint ----
async function fakeServer(control) {
  const enc = new TextEncoder();
  let mode = 'open';
  const listeners = new Set();

  control.on('message', (msg) => {
    if (msg.type === 'mode') { mode = msg.mode; return; }
    if (msg.type !== 'push' || mode === 'silent') return;
    const bytes = encodeDataFrame(msg.ts, samples(msg.ts), 12.3, 0.42);
    const text = `event: message\nid: ${msg.frameId}\ndata: ${Buffer.from(bytes).toString('base64')}\n\n`;
    for (const send of listeners) send(enc.encode(text));
  });

  // JSON endpoints the device serves next to /events.
  const settings = { has_oled: true, has_buzzer: true, oled_sleep: false, oled_awake_s: 0, buzz1: 2, buzz2: 4 };
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

  globalThis.fetch = async (url, opts = {}) => {
    const target = new URL(String(url));
    if (target.pathname === '/settings') {
      if ((opts.method || 'GET').toUpperCase() === 'POST') {
        if (!opts.headers || opts.headers['x-es-settings'] !== '1') return json({ error: 'missing X-ES-Settings' }, 403);
        const form = new URLSearchParams(String(opts.body ?? ''));
        if (form.has('oled_sleep')) settings.oled_sleep = form.get('oled_sleep') === '1';
        for (const key of ['buzz1', 'buzz2']) if (form.has(key)) settings[key] = Number(form.get(key));
        return json(settings);
      }
      return json(settings);
    }
    if (target.pathname === '/devices') {
      return json({ self: 'ABCDEF1', owner: 'ABCDEF1', devices: [{ id: 'ABCDEF1', model: 'ES-Pro', ip: '192.0.2.7', web: true }] });
    }
    const body = new ReadableStream({
      start(controller) {
        const send = (bytes) => { try { controller.enqueue(bytes); } catch { /* already closed */ } };
        listeners.add(send);
        if (mode !== 'silent') send(enc.encode(': connected\n\n'));
        const drop = () => {
          listeners.delete(send);
          try { controller.close(); } catch { /* already closed */ }
        };
        opts.signal?.addEventListener('abort', drop, { once: true });
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  await import('./server.mjs');
}

if (isMainThread) {
  await suite();
} else if (workerData?.mock) {
  await fakeServer(workerData.control);
}
