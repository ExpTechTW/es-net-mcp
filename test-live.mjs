import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData, MessageChannel } from 'node:worker_threads';
import { encodeDataFrame, samples } from './fixtures.mjs';
import { crc16 } from './decode.mjs';

// Exercise real JSON-RPC and HTTP SSE. Only auxiliary requests are stubbed.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rpcClient(worker, notifications = []) {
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
      if (msg.method) { notifications.push(msg); continue; }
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

async function waitStatus(rpc, predicate, message) {
  for (let i = 0; i < 120; i++) {
    const s = await callTool(rpc, 'get_connection_status');
    if (predicate(s)) return s;
    await sleep(50);
  }
  throw new Error(message);
}

const waitConnected = (rpc) => waitStatus(rpc, (s) => s.connected, 'stream never connected');

// Poll any check until it returns something truthy: alerts are raised on the
// frame path and their webhook lands asynchronously.
async function waitUntil(check, message) {
  for (let i = 0; i < 120; i++) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(message);
}

async function suite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-net-live-'));
  const file = path.join(dir, 'live.db');
  const mcpProbe = http.createServer();
  const mcpPort = await new Promise((resolve, reject) => {
    mcpProbe.once('error', reject);
    mcpProbe.listen(0, '127.0.0.1', () => {
      const port = mcpProbe.address().port;
      mcpProbe.close(() => resolve(port));
    });
  });
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL(import.meta.url), {
    stdin: true, stdout: true, stderr: true, transferList: [port2],
    argv: ['--db', file, '--db-retention-days', '0',
      '--history-cap', '3', '--stall-ms', '1000', '--no-redact', '--mcp-port', String(mcpPort)],
    workerData: { mock: true, control: port2 },
  });
  worker.stderr.setEncoding('utf8');
  worker.stderr.on('data', (d) => { if (process.env.ES_NET_TEST_VERBOSE) process.stderr.write(`[server] ${d}`); });
  const device = port1;
  const send = (msg) => device.postMessage(msg);
  const notifications = [];
  const rpc = rpcClient(worker, notifications);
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

    // 0. MCP-over-HTTP must redact implementation details from external errors.
    const health = await waitUntil(async () => {
      try { const r = await fetch(`http://127.0.0.1:${mcpPort}/health`); return r.ok ? r : null; }
      catch { return null; }
    }, 'MCP HTTP endpoint never became ready');
    assert.equal(health.status, 200);
    const invalidJson = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
    });
    assert.equal(invalidJson.status, 400);
    assert.deepEqual(await invalidJson.json(), { error: 'invalid JSON' });
    const oversized = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: ' '.repeat(4 * 1024 * 1024 + 1),
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(await oversized.json(), { error: 'request body too large' });
    const internal = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null',
    });
    assert.equal(internal.status, 500);
    assert.deepEqual(await internal.json(), { error: 'internal server error' });

    const base = Date.parse('2026-01-02T00:00:00Z');
    // 1. A full ring must not stop stream_samples from collecting new frames.
    await burst(3, base, 100);
    const ring = await callTool(rpc, 'get_connection_status');
    assert.equal(ring.historyCap, 3);
    assert.equal(ring.stallMs, 1000);
    assert.equal(ring.historyFrames, 3, 'ring must stay at --history-cap');
    assert.equal(ring.resume.requests, 0);
    assert.equal(ring.resume.lastFrameId, 102);
    // The stall watchdog cycles the connection when the device goes quiet, so the
    // burst is repeated until the stream has collected all four frames.
    const pendingStream = callTool(rpc, 'stream_samples', { frames: 4, timeoutMs: 8000, includeWaveform: true });
    pendingStream.catch(() => {});
    let streamed = null;
    for (let attempt = 0; attempt < 15 && !streamed; attempt++) {
      await sleep(100);
      for (let i = 0; i < 4; i++) send({ type: 'push', ts: base + 2000 + i * 500, frameId: 200 + i });
      streamed = await Promise.race([pendingStream, sleep(250).then(() => null)]);
    }
    streamed ??= await pendingStream;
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
    assert.equal((await callTool(rpc, 'get_gap_diagnostics', { source: 'memory', kind: 'duplicate' })).total, after.counts.duplicates);

    // 3. The watchdog reconnects. The device can replay 206–207 but has lost 204–205.
    send({ type: 'nextConnection', after: 203, range: [206, 207], frames: [
      { ts: base + 3500, frameId: 203 },
      { ts: base + 5000, frameId: 206 }, { ts: base + 5500, frameId: 207 }, { ts: base + 6000, frameId: 208 },
    ] });
    const reconnected = await waitStatus(rpc, (s) => s.resume.lastFrameId === 208, 'replay never arrived');
    assert.ok(reconnected.stalls > after.stalls);
    assert.equal(reconnected.activeUrl, ring.activeUrl, 'resume must first try the endpoint that was streaming');
    assert.equal(reconnected.resume.requestedAfter, 203);
    assert.deepEqual(reconnected.resume.advertisedRange, { from: 206, to: 207 });
    assert.equal(reconnected.resume.recoveredFrames, 2);
    assert.equal(reconnected.resume.skippedIds - after.resume.skippedIds, 2);
    assert.equal(reconnected.counts.data - after.counts.data, 3);
    assert.equal(reconnected.counts.duplicates - after.counts.duplicates, 1);
    const replayed = await callTool(rpc, 'query_history', { from: base + 5000, to: base + 5500, timeField: 'device', order: 'asc' });
    assert.deepEqual(replayed.frames.map((frame) => frame.frameId), [206, 207]);
    const gaps = await callTool(rpc, 'get_gap_diagnostics', { kind: 'missing_ids', limit: 1 });
    assert.equal(gaps.source, 'sqlite');
    assert.equal(gaps.total, 2);
    assert.equal(gaps.missingIds, 99);
    assert.equal(gaps.nextOffset, 1);
    const gap = gaps.records[0];
    assert.deepEqual([gap.previousFrameId, gap.firstMissingId, gap.lastMissingId, gap.frameId], [203, 204, 205, 206]);
    assert.equal(gap.deviceIntervalMs, 1500);
    assert.equal(gap.replayed, true);
    assert.equal(gap.afterReconnect, true);
    assert.deepEqual(gap.advertisedRange, { from: 206, to: 207 });
    assert.doesNotMatch(JSON.stringify(gaps), /0123abcd|127\.0\.0\.1|ABCDEF1/);
    const memory = await callTool(rpc, 'get_gap_diagnostics', { source: 'memory', kind: 'missing_ids' });
    assert.deepEqual(memory.records[0], gap);

    // 4. On reboot the device can reuse both ids and timestamps. Reconnect again
    // to check that the next request uses the new boot's cursor.
    send({ type: 'nextConnection', close: true, boot: 'fedcba98', after: 208, range: [209, 210], frames: [
      { ts: base, frameId: 100 },
    ] });
    const rebooted = await waitStatus(rpc, (s) => s.resume.bootChanges === 1 && s.resume.lastFrameId === 100, 'new boot never arrived');
    assert.equal(rebooted.counts.data - reconnected.counts.data, 1);
    assert.equal(rebooted.resume.advertisedRange, null, 'a replay range advertised by a new boot must be ignored');
    assert.equal(rebooted.resume.skippedIds, reconnected.resume.skippedIds);
    send({ type: 'nextConnection', close: true, after: 100, range: [101, 101], frames: [{ ts: base + 500, frameId: 101 }] });
    const resumedAgain = await waitStatus(rpc, (s) => s.resume.lastFrameId === 101, 'new boot cursor was not reused');
    assert.equal(resumedAgain.resume.requestedAfter, 100);
    assert.equal(resumedAgain.resume.recoveredFrames, 3);

    // 4b. A connection that sends no ": boot" comment is not a reboot: the cursor
    // must survive it, so the next request still asks for the frames after 101.
    send({ type: 'nextConnection', close: true, noBoot: true, after: 101, range: [102, 102], frames: [{ ts: base + 1000, frameId: 102 }] });
    const bootless = await waitStatus(rpc, (s) => s.resume.lastFrameId === 102, 'frames without a boot comment were not accepted');
    assert.equal(bootless.resume.bootChanges, 1, 'a missing boot comment must not count as a reboot');
    assert.equal(bootless.resume.requests - resumedAgain.resume.requests, 1);
    assert.equal(bootless.resume.requestedAfter, 101);
    assert.equal((await callTool(rpc, 'get_gap_diagnostics', { kind: 'boot_change' })).total, 1);
    assert.equal((await callTool(rpc, 'get_gap_diagnostics', { kind: 'sequence_anomaly' })).total, 0);

    const empty = await callTool(rpc, 'stream_samples', { frames: 2, timeoutMs: 1200 });
    assert.equal(empty.collected, 0);
    assert.equal(empty.truncatedByTimeout, true);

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
    const channels = ['ES.CDEF1.00.SNZ', 'ES.CDEF1.00.SNN', 'ES.CDEF1.00.SNE'];
    const mseed = await callTool(rpc, 'export_mseed', { path: path.join(dir, 'out.mseed') });
    const historyMseed = await callTool(rpc, 'export_history', { format: 'mseed', path: path.join(dir, 'history.mseed') });
    assert.equal(mseed.rows, exported.rows);
    assert.deepEqual(mseed.channels, channels);
    assert.deepEqual(historyMseed.channels, channels);
    const stationXml = await callTool(rpc, 'export_stationxml', { path: path.join(dir, 'station.xml') });
    assert.equal(stationXml.station, 'CDEF1', 'station code is the last five device ID digits');
    assert.deepEqual(stationXml.channels, channels);
    assert.equal(stationXml.latitude, 24.5);
    assert.equal(stationXml.longitude, 121.5);
    assert.equal(stationXml.seedlink, 'tcp://127.0.0.1:18000');
    const stationText = fs.readFileSync(stationXml.path, 'utf8');
    assert.match(stationText, /<Latitude unit="DEGREES">24\.5<\/Latitude>/);
    assert.match(stationText, /<Station code="CDEF1"/);
    assert.match(stationText, /SeedLink tcp:\/\/127\.0\.0\.1:18000/);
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

    // 9. Threshold alerts: a rule fires once per cooldown, notifies the client
    // over the JSON-RPC stream and POSTs the webhook, all from the live frame path.
    const rule = await callTool(rpc, 'set_alert_rule', { threshold: 10, cooldownMs: 60000, webhookUrl: 'http://hooks.test/alert' });
    assert.equal(rule.rule.threshold, 10);
    assert.equal(rule.rule.webhookUrl, 'http://hooks.test/alert');
    assert.equal((await callTool(rpc, 'get_alert_status')).counts.raised, 0, 'the rule alone must not raise anything');

    // The watchdog cycles the connection while the earlier sections run, so a
    // burst has to be repeated with fresh ids until the server has it.
    await waitConnected(rpc);
    let attempt = 0;
    const status = await waitUntil(async () => {
      attempt++;
      for (let i = 0; i < 3; i++) send({ type: 'push', ts: base + 12000 + attempt * 10000 + i * 500, frameId: 301 + attempt * 10 + i, amp: 20 });
      const s = await callTool(rpc, 'get_alert_status');
      return s.counts.raised >= 1 && s.counts.suppressed >= 1 ? s : null;
    }, 'alert burst did not raise and suppress frames');
    assert.equal(status.counts.raised, 1, 'three loud frames inside one cooldown raise a single alert');
    assert.ok(status.counts.suppressed >= 1, 'the rest of the burst is suppressed by the cooldown');
    assert.equal(status.counts.notified, 1);
    const httpNotification = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9901, method: 'ping' }),
    });
    assert.equal(httpNotification.status, 200);
    const httpMessages = await httpNotification.json();
    const notice = httpMessages.find((msg) => msg.method === 'notifications/message');
    assert.ok(notice, 'the alert must reach an HTTP client as a queued notification');
    assert.equal(notice.params.level, 'warning');
    assert.equal(notice.params.data.type, 'vibration_alert');
    assert.ok(notice.params.data.pga >= 10);
    assert.ok(notice.params.data.frameId >= 301);

    const delivered = await waitUntil(async () => {
      const s = await callTool(rpc, 'get_alert_status');
      return s.counts.webhookOk === 1 ? s : null;
    }, 'webhook never delivered');
    assert.equal(delivered.counts.webhookOk, 1, 'the webhook must be POSTed once');
    assert.equal(delivered.counts.webhookFailed, 0);

    const listed = await callTool(rpc, 'list_alerts', { limit: 1 });
    assert.equal(listed.total, 1);
    assert.equal(listed.hasMore, false);
    assert.ok(listed.alerts[0].frameId >= 301);
    assert.ok(listed.alerts[0].pga >= 10);
    assert.equal((await callTool(rpc, 'clear_alerts')).cleared, 1);
    const afterClear = await callTool(rpc, 'get_alert_status');
    assert.equal(afterClear.alertCount, 0);
    assert.equal(afterClear.rule.threshold, 10, 'clearing the alerts keeps the rule');
    assert.equal(afterClear.counts.raised, 1, 'counters are cumulative, not reset by clearing');
    const cleared = await callTool(rpc, 'set_alert_rule', { clear: true });
    assert.equal(cleared.cleared, true);
    assert.equal((await callTool(rpc, 'get_alert_status')).rule, null);

    // 10. Automatic capture: the alert rule can save the window around a trigger,
    // so a shaking event is on record even when no client asked for it.
    const captureRule = await callTool(rpc, 'set_alert_rule', {
      threshold: 10, cooldownMs: 60000, capture: true, capturePreMs: 3000, capturePostMs: 1500,
    });
    assert.equal(captureRule.rule.capture, true);
    assert.equal(captureRule.rule.capturePreMs, 3000);
    await waitConnected(rpc);
    let captureAttempt = 0;
    await waitUntil(async () => {
      captureAttempt++;
      for (let i = 0; i < 3; i++) send({ type: 'push', ts: base + 200000 + captureAttempt * 10000 + i * 500, frameId: 500 + captureAttempt * 10 + i, amp: 20 });
      const s = await callTool(rpc, 'get_alert_status');
      return s.counts.raised >= 1 ? s : null;
    }, 'capture alert never fired');
    // Keep this loopback stream active during the capture window. Otherwise a
    // second silent connection would redirect the receiver to real mDNS.
    let heartbeat = 1000;
    const keepAlive = setInterval(() => send({ type: 'push', frameId: ++heartbeat, ts: base + heartbeat * 500, amp: 0.2 }), 250);
    let captured;
    try {
      captured = await waitUntil(async () => {
        const s = await callTool(rpc, 'get_alert_status');
        return s.counts.captures >= 1 ? s : null;
      }, 'alert never captured an event');
    } finally { clearInterval(keepAlive); }
    assert.ok(captured.counts.captured >= 1, 'the capture must save at least one candidate');
    assert.ok(captured.lastCapture.from && captured.lastCapture.to, 'the capture reports its window');
    assert.equal(captured.counts.captureErrors, 0);

    const saved = await callTool(rpc, 'list_events', {});
    assert.ok(saved.total >= 1, 'the captured candidate is addressable');
    const eventId = saved.events[0].eventId;
    assert.equal(saved.events[0].kind, 'vibration_candidate');
    const capturedReplay = await callTool(rpc, 'replay_event', { eventId, limit: 5 });
    assert.equal(capturedReplay.historyStatus, 'complete');
    assert.ok(capturedReplay.count >= 1);
    const capturedExport = await callTool(rpc, 'export_event', { eventId, format: 'mseed', path: path.join(dir, 'captured.mseed') });
    assert.ok(capturedExport.rows >= 1);
    assert.equal(capturedExport.records >= 1, true);
    assert.equal(capturedExport.channels.length, 3);
    assert.ok(fs.statSync(capturedExport.path).size > 0);
    assert.equal((await callTool(rpc, 'prune_events', { eventIds: [eventId] })).removed, 1);
    assert.equal((await callTool(rpc, 'list_events', {})).total, saved.total - 1);

    // Hold the only SQLite write lock past busy_timeout. SSE and RAM reads
    // must keep advancing, then a history read must see the entire retry once.
    const { DatabaseSync } = await import('node:sqlite');
    const lock = new DatabaseSync(file);
    let last = 10000, timer;
    const push = () => send({ type: 'push', frameId: ++last, ts: base + last * 500, amp: 0.2 });
    try {
      // The preceding export leaves the fixture idle, possibly near its stall
      // timeout. Confirm a fresh frame before measuring stalls under the lock.
      const warm = ++last;
      send({ type: 'push', frameId: warm, ts: base + warm * 500, amp: 0.2 });
      const beforeLock = await waitStatus(rpc,
        s => s.connected && s.resume.lastFrameId === warm, 'pre-lock frame never arrived');
      lock.exec('BEGIN IMMEDIATE');
      push();
      timer = setInterval(push, 120);
      const retry = await waitStatus(rpc, s => s.db.writer.retries > 0, 'locked batch was never retried');
      assert.equal(retry.stalls, beforeLock.stalls);
      assert.ok(retry.db.writer.pendingFrames >= 10);
      assert.equal(retry.db.writer.droppedFrames, 0);
      const live = await callTool(rpc, 'get_latest_samples');
      assert.ok(live.summary.frameId >= 10010);
      const retryLog = await callTool(rpc, 'get_gap_diagnostics', { source: 'memory', kind: 'writer_retry' });
      assert.equal(retryLog.total, 1);
      const buffered = await callTool(rpc, 'get_dashboard', { historyMs: 1800000 });
      assert.equal(buffered.historyCoverage.source, 'memory');
      assert.equal(buffered.intensityHistory.length, 3);
    } finally {
      clearInterval(timer);
      lock.close(); // rolls back and releases the lock
    }
    await waitStatus(rpc, s => s.resume.lastFrameId === last, 'live tail did not arrive');
    const drained = await callTool(rpc, 'query_history', { from: base + 10001 * 500, timeField: 'device', order: 'asc' });
    assert.deepEqual(drained.frames.map(f => f.frameId), Array.from({ length: last - 10000 }, (_, i) => i + 10001));
    assert.equal((await callTool(rpc, 'get_gap_diagnostics', { kind: 'writer_retry' })).total, 1);
    assert.equal((await callTool(rpc, 'get_connection_status')).db.writer.pendingFrames, 0);
    console.log(`OK SQLite lock recovery: ${drained.count} frames, ordered, no loss or duplicates`);

    // An HTTP daemon intentionally ignores stdio EOF. Ask it to handle SIGTERM
    // through the loopback control channel and verify that shutdown drains the tail.
    await waitConnected(rpc);
    push();
    await waitStatus(rpc, s => s.resume.lastFrameId === last, 'shutdown frame never arrived');
    const exit = new Promise(resolve => worker.once('exit', resolve));
    device.postMessage({ type: 'shutdown' });
    assert.equal(await exit, 0);
    const check = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(check.prepare('SELECT frame_id FROM frames ORDER BY id DESC LIMIT 1').get().frame_id, last); }
    finally { check.close(); }
    console.log('OK live stream tests');
  } finally {
    if (worker.threadId !== -1) await worker.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---- worker side: loopback device SSE endpoint ----
async function fakeServer(control) {
  let boot = '0123abcd';
  let nextConnection = null;
  const listeners = new Set();
  const webhooks = [];
  const text = (value) => Buffer.concat([Buffer.from([Buffer.byteLength(value)]), Buffer.from(value)]);
  const info = Buffer.concat([
    Buffer.from([0x32, 1, 0x78, 0x56, 0x34, 0x12]), // INFO v1 and boot ID
    text('ES-Pro'), text('test-fw'), text('test-hw'), text('ESP32'),
    Buffer.from([0, 2, 80, 64]), // chip revision, cores, CPU MHz, flash size
    Buffer.alloc(6), text('ABCDEF1'), Buffer.from([1]), text('test-idf'), Buffer.from([50]),
  ]);
  const crc = Buffer.alloc(2);
  crc.writeUInt16LE(crc16(info));
  const infoFrame = `event: info\ndata: ${Buffer.concat([info, crc]).toString('base64')}\n\n`;
  const sseFrame = ({ ts, frameId, amp = 1.5 }) => {
    const bytes = encodeDataFrame(ts, samples(ts, 25, amp), 12.3, 0.42);
    return `event: message\nid: ${frameId}\ndata: ${Buffer.from(bytes).toString('base64')}\n\n`;
  };

  control.on('message', (msg) => {
    if (msg.type === 'nextConnection') {
      nextConnection = msg;
      if (msg.close) for (const listener of listeners) listener.drop();
    } else if (msg.type === 'push') {
      for (const listener of listeners) listener.send(sseFrame(msg));
    } else if (msg.type === 'shutdown') {
      process.emit('SIGTERM');
    }
  });

  // JSON endpoints the device serves next to /events.
  const settings = { has_oled: true, has_buzzer: true, oled_sleep: false, oled_awake_s: 0, buzz1: 2, buzz2: 4 };
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

  globalThis.fetch = async (url, opts = {}) => {
    const target = new URL(String(url));
    // The alert webhook is posted by the server, so the fake device answers it.
    if (target.hostname === 'hooks.test') {
      if ((opts.method || 'GET').toUpperCase() !== 'POST') return json({ error: 'POST only' }, 405);
      try { webhooks.push(JSON.parse(String(opts.body ?? '{}'))); } catch { webhooks.push(null); }
      return json({ ok: true });
    }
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
    // Station coordinates for the FDSN output come from this public CSV table.
    if (target.hostname === 'static.core.exptech.dev') {
      return new Response('loc_code,id,lat,lon,floor,code,net,time,work\n3,ABCDEF1,24.5,121.5,2,235,4,2025-12-12,1\n',
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected fetch ${target.pathname}`);
  };
  const endpoint = http.createServer((req, res) => {
    const target = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const listener = { send: text => res.write(text), drop: () => res.end() };
    listeners.add(listener);
    res.on('close', () => listeners.delete(listener));
    const next = nextConnection;
    nextConnection = null;
    boot = next?.boot ?? boot;
    const replay = next && target.searchParams.get('last') === String(next.after)
      && target.searchParams.get('fixture') === '1';
    if (!next?.noBoot) listener.send(`: boot ${boot}\r\n`);
    listener.send(`: replay ${replay ? next.range.join('-') : '-'}\r\n\r\n`);
    listener.send(infoFrame);
    if (replay) for (const frame of next.frames) listener.send(sseFrame(frame));
  });
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  process.argv.push('--url', `http://127.0.0.1:${endpoint.address().port}/events?fixture=1`);
  await import('./server.mjs');
}

if (isMainThread) {
  await suite();
} else if (workerData?.mock) {
  await fakeServer(workerData.control);
}
