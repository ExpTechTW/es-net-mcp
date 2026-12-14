import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread } from 'node:worker_threads';
import { openStoreSafe, SQLITE_AVAILABLE } from './db.mjs';
import { ANALYSIS_TOOLS, analysisOptions } from './analysis.mjs';
import { EVENT_TOOLS } from './events.mjs';

// The tools this file imports directly. server.mjs also spreads EVENT_TOOLS, so
// the full tool list is asserted as a superset where the server is exercised.
const analysisNames = ['get_history_stats', 'get_history_trend', 'query_status_history', 'check_data_quality',
  'get_health_report', 'get_noise_baseline', 'detect_events', 'get_spectrum', 'get_band_energy',
  'get_event_detail', 'get_event_comparison', 'get_storage_forecast', 'get_sensor_uptime_analysis',
  'get_waveform_summary', 'get_polarization', 'get_daily_report'];
const eventNames = ['save_events', 'list_events', 'get_event', 'replay_event'];
const names = [...analysisNames, ...eventNames];
const date = '2025-01-01';
const start = Date.parse(`${date}T00:00:00+08:00`);
const range = { from: start, to: start + 120000 };
const frame = (i, value, extra = {}) => ({
  receivedAt: start + i * 500, ts: start + i * 500 - 10, frameId: i,
  x: [value], y: [0], z: [0], sensorOnline: true, intensity: i / 10, ...extra,
});

async function exerciseServer(file) {
  // The worker entry below mocks only the network. Use the real JSON-RPC streams.
  const server = new Worker(new URL(import.meta.url), {
    stdin: true, stdout: true, stderr: true,
    argv: file ? ['--db', file, '--db-retention-days', '0'] : ['--no-db'],
  });
  let buffer = '';
  const waiters = new Map();
  let nextId = 0;
  server.stdout.setEncoding('utf8');
  server.on('error', (e) => { for (const w of waiters.values()) w.reject(e); waiters.clear(); });
  server.stderr.resume();
  server.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const { id, result } = JSON.parse(line);
      const waiter = waiters.get(id);
      if (waiter) { waiters.delete(id); waiter.resolve(result); }
    }
  });
  // Requests are handled concurrently by the server, so anything that depends on
  // an earlier call (save then read) has to be awaited rather than pipelined.
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, 20000);
    waiters.set(id, { resolve: (r) => { clearTimeout(timer); resolve(r); }, reject });
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const tool = (name, args = {}) => rpc('tools/call', { name, arguments: args });
  try {
    const tools = (await rpc('tools/list')).tools.map(t => t.name);
    assert.equal(new Set(tools).size, 35);
    const argsFor = name => name === 'get_daily_report' ? { date }
      : name === 'get_event_comparison' ? { ...range, compareFrom: start + 60000 } : range;
    for (const name of analysisNames) {
      assert.ok(tools.includes(name));
      const result = await tool(name, argsFor(name));
      assert.ok(!result.isError, result.content[0].text);
      const data = result.structuredContent;
      assert.deepEqual(JSON.parse(result.content[0].text), data);
      if (!file) assert.equal(data.enabled, false);
      else assert.equal(data.from, new Date(start).toISOString());
      assert.doesNotMatch(JSON.stringify(data), /private-ssid|chipId|hostname|bssid/i);
    }
    for (const name of eventNames) assert.ok(tools.includes(name), `${name} must be advertised`);
    if (file) {
      assert.equal((await tool('query_status_history', range)).structuredContent.count, 2); // [start, start + 120s)
      // The file path must survive the worker boundary or disk figures vanish.
      const forecast = (await tool('get_storage_forecast', {})).structuredContent;
      assert.ok(forecast.dbBytes > 0);
      assert.ok(forecast.disk && forecast.disk.freeBytes > 0, JSON.stringify(forecast.disk));
      assert.equal(forecast.frames, 10);
      assert.equal((await tool('get_daily_report', { date })).structuredContent.detection.count, 3);
      assert.equal((await tool('detect_events', { threshold: -1 })).isError, true);
      // Events: saving a scan makes its candidates addressable, and replay reads
      // the exact rows the detector picked rather than a timestamp window.
      const saved = await tool('save_events', { ...range, threshold: 8 });
      assert.ok(!saved.isError, saved.content[0].text);
      // Two candidates: the 8 and 10 frames sit 1 s apart and merge, the 20 one
      // stands alone after the gap.
      assert.equal(saved.structuredContent.count, 2, 'the range scan finds two candidates');
      assert.equal(saved.structuredContent.saved, 2);
      const again = await tool('save_events', { ...range, threshold: 8 });
      assert.equal(again.structuredContent.saved, 0, 'the same scan is not saved twice');
      assert.equal(again.structuredContent.existing, 2);
      const listed = (await tool('list_events', {})).structuredContent;
      assert.equal(listed.count, 2);
      assert.equal(listed.hasMore, false);
      // Candidates are saved strongest first, so event 1 is the lone 20 and
      // event 2 is the merged 8+10 pair; replay the pair to see more than one row.
      const merged = listed.events.find(e => e.triggeredFrames === 2);
      assert.ok(merged, 'the merged candidate is addressable');
      const one = (await tool('get_event', { eventId: merged.eventId })).structuredContent;
      assert.equal(one.eventId, merged.eventId);
      assert.equal(typeof one.firstRowId, 'number');
      assert.ok(one.firstRowId <= one.lastRowId);
      assert.equal(one.detector.threshold, 8, 'the detector settings travel with the event');
      const replay = (await tool('replay_event', { eventId: one.eventId, limit: 2 })).structuredContent;
      assert.equal(replay.historyStatus, 'complete');
      assert.equal(replay.count, 2);
      assert.equal(replay.frames[0].id, one.firstRowId, 'replay starts at the first trigger');
      const missing = await tool('get_event', { eventId: 99999 });
      assert.equal(missing.isError, true, 'an unknown event id is an error, not an empty result');
      assert.match(missing.content[0].text, /not found/);
    }
  } finally { await server.terminate(); }
}

async function testHistory(file) {
  const store = openStoreSafe({ dbPath: file, retentionDays: 0, identity: true });
  assert.ok(store.enabled, store.reason);
  const call = (name, args = {}) => store.runAnalysis(name, { ...range, ...args });
  try {
    const empty = await store.runAnalysis('get_daily_report', { date });
    assert.equal(empty.summary.peakAt, null);
    assert.equal(empty.baseline.vectorRms.p95, null);
    assert.equal(empty.health.level, 'unknown');
    assert.equal(empty.detection.count, 0);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file);
    try {
      const status = db.prepare('INSERT INTO status_log(ts, uptime_s, heap_free, heap_total, rssi, cpu0, vin) VALUES (?,?,?,?,?,?,?)');
      status.run(start, 400, 200, 1000, -55, 30, 5);
      status.run(start + 60000, 10, 50, 1000, -85, 98, 4.9);
      db.prepare('INSERT INTO net_log(ts, ssid) VALUES (?,?)').run(start, 'private-ssid');
    } finally { db.close(); }
    store.insertFrame(frame(-1, 111));
    for (const [i, pga] of [1, 8, 2, 10, 3].entries()) store.insertFrame(frame(i, pga));
    store.insertFrame(frame(5, 999, { sensorOnline: false }));
    store.insertFrame(frame(6, 888, { sensorError: true }));
    store.insertFrame(frame(120, 20, { intensity: null }));
    store.insertFrame(frame(240, 99)); // exclusive upper bound
    const stats = await call('get_history_stats');
    assert.equal(stats.frames, 6);
    assert.equal(stats.samples, 6);
    assert.equal(stats.pga.p50, 3);
    assert.equal(stats.pga.p95, 20);
    assert.equal(stats.triggeredFrames, 3);
    assert.equal(stats.peakAt, new Date(start + 60000).toISOString());
    assert.equal(stats.intensityDistribution.unknown, 1);
    const trend = await call('get_history_trend', { interval: 'minute' });
    assert.deepEqual(trend.buckets.map(b => b.frames), [5, 1]);
    const page = await call('query_status_history', { limit: 1 });
    assert.equal(page.hasMore, true);
    assert.equal(page.rows[0].uptimeS, 10);
    assert.equal((await call('query_status_history', { offset: 1 })).rows[0].rssi, -55);
    const q = await call('check_data_quality');
    assert.equal(q.offlineFrames, 1);
    assert.equal(q.errorFrames, 1);
    assert.equal(q.gapCount, 1);
    assert.equal(q.missingIds, 113);
    assert.equal(q.meanReceiveMinusDeviceMs, 10);
    assert.equal(q.sampleHz, 2);
    const health = await call('get_health_report');
    assert.equal(health.level, 'warning');
    for (const warning of ['possible_restart', 'low_heap', 'weak_wifi', 'sensor_fault', 'high_cpu']) assert.ok(health.warnings.includes(warning));
    const base = await call('get_noise_baseline', { maxPga: 3 });
    assert.equal(base.pga.frames, 3);
    assert.equal(base.vectorRms.p50, 2);
    assert.equal(base.vectorRms.rms, Math.sqrt(14 / 3));
    const events = await call('detect_events', { limit: 1 });
    assert.equal(events.count, 2);
    assert.ok(events.truncated);
    assert.equal(events.events[0].maxPga, 20);
    const merged = await call('detect_events', { minFrames: 2 });
    assert.equal(merged.count, 1);
    assert.equal(merged.events[0].durationMs, 1500);
    assert.equal((await call('detect_events', { mergeGapMs: 0 })).count, 3);
    const adaptive = await call('detect_events', { method: 'sta_lta', staFrames: 1, ltaFrames: 4, ratio: 2 });
    assert.equal(adaptive.count, 1); // warm up before the spike and reset after sensor faults
    assert.equal(adaptive.events[0].maxPga, 10);
    assert.equal(adaptive.events[0].maxRatio, 400 / 169);
    const daily = await store.runAnalysis('get_daily_report', { date });
    assert.equal(daily.summary.maxPga, 99);
    assert.equal(daily.detection.count, 3);
    assert.equal(daily.health.status.rows, 2);

    // Two status minutes inside a two minute range, with one uptime reset.
    const uptime = await call('get_sensor_uptime_analysis');
    assert.equal(uptime.expectedMinutes, 2);
    assert.equal(uptime.statusMinutes, 2);
    assert.equal(uptime.statusCoveragePct, 100);
    assert.equal(uptime.validFrameMinutes, 2);
    assert.equal(uptime.frameCoveragePct, 100);
    assert.equal(uptime.downMinutes, 0);
    assert.equal(uptime.restartCount, 1);
    assert.deepEqual(uptime.restarts[0], { at: new Date(start + 60000).toISOString(), fromS: 400, toS: 10 });
    assert.equal(uptime.meanUptimeS, 205);
    assert.equal(uptime.maxUptimeS, 400);
    assert.equal(uptime.outageCount, 0);
    assert.equal(uptime.longestOutageMs, 0);
    assert.deepEqual(uptime.warnings, ['device_restarts']);

    await assert.rejects(call('get_history_trend', { interval: 'minute', to: start + 3 * 86400000 }), /2000/);
    assert.equal((await call('get_history_stats')).maxPga, 20); // queue recovers
  } finally { store.close(); }
}

function testLargeRange() {
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  try {
    for (let i = 0; i < 5100; i++) store.insertFrame(frame(i, i === 5099 ? 42 : 1, { receivedAt: start }));
    store.insertFrame(frame(5099, 42, { receivedAt: start }));
    store.insertFrame(frame(1, 1, { receivedAt: start + 500 }));
    const q = store.runAnalysis('check_data_quality', range);
    assert.equal(q.frames, 5102);
    assert.equal(q.duplicateFrames, 1);
    assert.equal(q.idRegressions, 1);
    assert.equal(q.clockRegressions, 1);
    assert.equal(store.runAnalysis('get_history_stats', range).maxPga, 42);
    assert.equal(store.runAnalysis('detect_events', range).events[0].triggeredFrames, 1);
  } finally { store.close(); }
}

function testSpectrum() {
  // In-memory keeps runAnalysis synchronous, so the assertions stay readable.
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  try {
    // 25 samples every 500 ms is 50 Hz. 500 samples of a 5 Hz sine put the peak
    // on an exact bin boundary, so the band share assertions stay stable.
    const hz = 5, sampleHz = 50;
    for (let i = 0; i < 40; i++) {
      const x = [], y = [], z = [];
      for (let k = 0; k < 25; k++) {
        const t = (i * 25 + k) / sampleHz;
        x.push(Math.sin(2 * Math.PI * hz * t));
        y.push(0);
        z.push(0);
      }
      store.insertFrame({ receivedAt: start + i * 500, ts: start + i * 500 - 10, frameId: i,
        n: 25, x, y, z, sensorOnline: true, intensity: 1 });
    }
    const spec = store.runAnalysis('get_spectrum', { ...range, windowMs: 10000, bins: 128 });
    assert.equal(spec.sampleRateHz, 50);
    assert.equal(spec.samples, 500);
    assert.equal(spec.frames, 20);
    assert.equal(spec.frequencies.length, 128);
    assert.ok(Math.abs(spec.peakFrequencyHz - hz) < 0.1, `peak ${spec.peakFrequencyHz}`);
    assert.ok(spec.psd.every(v => Number.isFinite(v) && v >= 0));
    assert.ok(spec.psd.some(v => v > 0));
    // The vector spectrum sums the axes, so zeroed y/z keep it identical to x.
    const xOnly = store.runAnalysis('get_spectrum', { ...range, windowMs: 10000, bins: 128, axis: 'x' });
    assert.deepEqual(xOnly.psd, spec.psd);
    const band = store.runAnalysis('get_band_energy', { ...range, windowMs: 10000, lowFreq: 4, highFreq: 6 });
    assert.ok(band.share > 0.9, `share ${band.share}`);
    assert.ok(band.bandEnergy > 0 && band.bandEnergy <= band.totalEnergy);
    assert.ok(Math.abs(band.peakFrequencyHz - hz) < 0.1);
    assert.ok(store.runAnalysis('get_band_energy', { ...range, windowMs: 10000, lowFreq: 0.1, highFreq: 2 }).share < 0.05);
    assert.throws(() => store.runAnalysis('get_band_energy', { ...range, lowFreq: 6, highFreq: 4 }), /exceed/);
    const empty = store.runAnalysis('get_spectrum', { ...range, from: start + 3600000, to: start + 7200000 });
    assert.equal(empty.samples, 0);
    assert.deepEqual(empty.psd, []);
  } finally { store.close(); }
}

function testCapacity() {
  // The growth rate is measured against the wall clock, so seed frames near now.
  const seed = (store, frames) => {
    const now = Date.now();
    for (let i = 0; i < frames; i++) {
      store.insertFrame({ receivedAt: now - i * 500, ts: now - i * 500 - 10, frameId: 1000 + i,
        n: 1, x: [Math.sin(i)], y: [0], z: [0], sensorOnline: true, intensity: 1 });
    }
  };
  const run = (retentionDays) => {
    const store = openStoreSafe({ dbPath: ':memory:', retentionDays });
    try {
      seed(store, 60);
      return store.runAnalysis('get_storage_forecast', { days: 1, horizonDays: 30 });
    } finally { store.close(); }
  };
  // retentionDays 0 means history is never pruned, so growth has no ceiling.
  const open = run(0);
  assert.equal(open.frames, 60);
  assert.equal(open.lookbackDays, 1);
  assert.equal(open.horizonDays, 30);
  assert.equal(open.rate.framesPerDay, 60);
  assert.ok(open.dbBytes > 0);
  assert.ok(open.rate.bytesPerFrame > 0);
  assert.ok(open.rate.bytesPerDay > 0);
  assert.equal(open.retentionDays, 0);
  assert.equal(open.pruneEnabled, false);
  assert.equal(open.steadyState, null);
  assert.equal(open.disk, null); // an in-memory database has no file to measure
  assert.ok(open.observedRetentionDays >= 0);
  assert.equal(open.projectedFrames, 60 * 31);
  assert.ok(open.projectedBytes > open.totalBytes);
  assert.deepEqual(open.warnings, ['unbounded_growth']);

  const pruned = run(30);
  assert.equal(pruned.pruneEnabled, true);
  assert.equal(pruned.retentionDays, 30);
  assert.equal(pruned.steadyState.frames, 60 * 30);
  assert.ok(pruned.steadyState.bytes > 0);
  assert.ok(!pruned.warnings.includes('unbounded_growth'));
  // Growth stops at steady state, well before the 30 day horizon ends.
  assert.ok(pruned.projectedBytes < pruned.totalBytes + pruned.rate.bytesPerDay * 30);
}

function testEventTools() {
  // Twenty seconds of quiet, then twenty seconds of a 5 Hz shake on x only, so
  // the two windows differ in amplitude but not in frequency content.
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  try {
    const hz = 5, sampleHz = 50;
    for (let i = 0; i < 80; i++) {
      const amplitude = i < 40 ? 0.2 : 4;
      const x = [], y = [], z = [];
      for (let k = 0; k < 25; k++) {
        const t = (i * 25 + k) / sampleHz;
        x.push(amplitude * Math.sin(2 * Math.PI * hz * t));
        y.push(0);
        z.push(0);
      }
      store.insertFrame({ receivedAt: start + i * 500, ts: start + i * 500 - 10, frameId: i,
        n: 25, x, y, z, sensorOnline: true, intensity: i < 40 ? 0 : 3 });
    }
    const shake = store.runAnalysis('get_event_detail', { from: start + 20000, to: start + 40000, windowMs: 20000 });
    assert.equal(shake.windowMs, 20000);
    assert.equal(shake.truncatedByCap, false);
    assert.equal(shake.frames.frames, 40);
    assert.equal(shake.frames.samples, 1000);
    assert.equal(shake.waveform.sampleRateHz, 50);
    assert.ok(shake.waveform.axes.x.rms > 2, `rms ${shake.waveform.axes.x.rms}`);
    assert.ok(shake.waveform.axes.x.peakToPeak > 7, `pk ${shake.waveform.axes.x.peakToPeak}`);
    assert.equal(shake.waveform.axes.y.rms, 0);
    assert.ok(Math.abs(shake.waveform.peakFrequencyHz - hz) < 0.1, `peak ${shake.waveform.peakFrequencyHz}`);
    const shares = Object.values(shake.waveform.bands);
    assert.ok(Math.abs(shares.reduce((a, b) => a + b, 0) - 1) < 0.02, `shares ${shares}`);
    // 5 Hz sits on the 1-5/5-10 boundary, so the Hann leakage splits the peak
    // between both bands; only the combined share and the low band are stable.
    assert.ok(shake.waveform.bands['1-5Hz'] + shake.waveform.bands['5-10Hz'] > 0.99, `bands ${JSON.stringify(shake.waveform.bands)}`);
    assert.ok(shake.waveform.bands['0.1-1Hz'] < 0.01, `bands ${JSON.stringify(shake.waveform.bands)}`);

    const compare = store.runAnalysis('get_event_comparison',
      { from: start, to: start + 20000, compareFrom: start + 20000, windowMs: 20000 });
    assert.equal(compare.first.frames.frames, 40);
    assert.equal(compare.second.frames.frames, 40);
    assert.ok(compare.delta.maxPgaRatio > 10, `pga ratio ${compare.delta.maxPgaRatio}`);
    assert.ok(compare.delta.rmsRatioX > 10, `rms ratio ${compare.delta.rmsRatioX}`);
    assert.ok(Math.abs(compare.delta.peakFrequencyDeltaHz) < 0.1);
    assert.ok(compare.second.waveform.axes.x.rms > compare.first.waveform.axes.x.rms);

    // A window without waveform rows still reports its frame counts.
    const empty = store.runAnalysis('get_event_detail', { from: start + 3600000, to: start + 7200000 });
    assert.equal(empty.frames.frames, 0);
    assert.equal(empty.waveform.axes, null);
    assert.equal(empty.waveform.bands, null);
    // An explicit to shortens the analysed span below windowMs.
    const clipped = store.runAnalysis('get_event_detail', { from: start, to: start + 5000, windowMs: 20000 });
    assert.equal(clipped.windowMs, 5000);
    assert.equal(clipped.truncatedByCap, true);
    assert.throws(() => store.runAnalysis('get_event_comparison',
      { ...range, compareFrom: start + 10000, compareTo: start + 5000 }), /precede/);
  } finally { store.close(); }
}

function testWaveformAndPolarization() {
  // One 5 Hz sine of amplitude 1.5, moved between the axes, so the envelope and
  // the polarization geometry can both be checked against a known answer.
  const hz = 5, sampleHz = 50, amplitude = 1.5;
  const seed = on => {
    const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
    for (let i = 0; i < 40; i++) {
      const x = [], y = [], z = [];
      for (let k = 0; k < 25; k++) {
        const v = amplitude * Math.sin(2 * Math.PI * hz * ((i * 25 + k) / sampleHz));
        x.push(on === 'x' ? v : 0);
        y.push(on === 'y' ? v : 0);
        z.push(on === 'z' ? v : 0);
      }
      store.insertFrame({ receivedAt: start + i * 500, ts: start + i * 500 - 10, frameId: i,
        n: 25, x, y, z, sensorOnline: true, intensity: 1 });
    }
    return store;
  };
  const win = { ...range, windowMs: 10000 };

  const horizontal = seed('x');
  try {
    const env = horizontal.runAnalysis('get_waveform_summary', { ...win, buckets: 20 });
    assert.equal(env.sampleRateHz, 50);
    assert.equal(env.samples, 500);
    assert.equal(env.frames, 20);
    assert.equal(env.bucketCount, 20);
    assert.equal(env.bucketMs, 500);
    assert.equal(env.coveredMs, 10000);
    assert.equal(env.envelope.x.max.length, 20);
    // 5 Hz at 50 Hz sampling hits sin(pi/5) = 0.951 at best, never a full peak.
    assert.ok(env.envelope.x.max[0] > 1.4 && env.envelope.x.max[0] < amplitude, `max ${env.envelope.x.max[0]}`);
    assert.ok(env.envelope.x.min[0] < -1.4, `min ${env.envelope.x.min[0]}`);
    assert.ok(Math.abs(env.envelope.x.rms[0] - amplitude / Math.SQRT2) < 0.01, `rms ${env.envelope.x.rms[0]}`);
    assert.deepEqual(env.envelope.y.rms.slice(0, 3), [0, 0, 0]);
    assert.equal(env.envelope.vector.rms.length, 20);
    assert.equal(env.peak.axis, 'x');
    assert.ok(env.peak.value > 1.4 && env.peak.value < amplitude);
    assert.ok(env.vectorPeak.value > 1.4);
    assert.ok(env.peak.at > env.windowStart);
    const fallback = horizontal.runAnalysis('get_waveform_summary', win);
    assert.equal(fallback.bucketCount, 120);

    const pol = horizontal.runAnalysis('get_polarization', { ...win, bins: 32 });
    assert.equal(pol.sampleRateHz, 50);
    assert.equal(pol.bins, 32);
    assert.equal(pol.bands.length, 32);
    assert.ok(Math.abs(pol.frequencyStepHz - 0.684) < 0.01, `step ${pol.frequencyStepHz}`);
    // The band energies are PSD integrated, so the total is the signal variance.
    assert.ok(Math.abs(pol.totalEnergy - amplitude ** 2 / 2) < 0.2, `energy ${pol.totalEnergy}`);
    assert.ok(pol.axisEnergyShare.x > 0.99, `share ${JSON.stringify(pol.axisEnergyShare)}`);
    assert.ok(pol.axisEnergyShare.y < 0.001 && pol.axisEnergyShare.z < 0.001);
    assert.equal(pol.horizontalToVerticalRatio, null); // nothing on z at all
    assert.ok(Math.abs(pol.dominant.frequencyHz - hz) < 0.4, `dominant ${pol.dominant.frequencyHz}`);
    // Motion along x: rectilinear, horizontal, and pointing at the +x axis.
    assert.ok(pol.dominant.rectilinearity > 0.95, `rectilinearity ${pol.dominant.rectilinearity}`);
    assert.ok(pol.dominant.incidenceDeg > 85, `incidence ${pol.dominant.incidenceDeg}`);
    assert.ok(pol.dominant.azimuthDeg < 5 || pol.dominant.azimuthDeg > 175, `azimuth ${pol.dominant.azimuthDeg}`);
    assert.ok(pol.bands.every(b => b.energy >= 0 && b.energyShare >= 0));

    const none = horizontal.runAnalysis('get_waveform_summary', { from: start + 3600000, to: start + 7200000 });
    assert.equal(none.samples, 0);
    assert.equal(none.envelope, null);
    const noWave = horizontal.runAnalysis('get_polarization', { from: start + 3600000, to: start + 7200000 });
    assert.equal(noWave.bins, 0);
    assert.equal(noWave.dominant, null);
  } finally { horizontal.close(); }

  const vertical = seed('z');
  try {
    const pol = vertical.runAnalysis('get_polarization', { ...win, bins: 32 });
    assert.ok(pol.axisEnergyShare.z > 0.99);
    assert.ok(pol.dominant.incidenceDeg < 5, `incidence ${pol.dominant.incidenceDeg}`);
    assert.ok(pol.dominant.rectilinearity > 0.95);
    assert.equal(pol.horizontalToVerticalRatio, 0); // no horizontal motion at all
  } finally { vertical.close(); }
}

if (!isMainThread) {
  globalThis.fetch = () => new Promise(() => {});
  await import('./server.mjs');
} else {
  assert.deepEqual(ANALYSIS_TOOLS.map(t => t.name), analysisNames);
  assert.deepEqual(EVENT_TOOLS.map(t => t.name), ['save_events', 'list_events', 'get_event', 'replay_event']);
  assert.deepEqual(EVENT_TOOLS.find(t => t.name === 'get_event').inputSchema.required, ['eventId']);
  assert.equal(EVENT_TOOLS.find(t => t.name === 'replay_event').inputSchema.properties.includeWaveform.type, 'boolean');
  assert.equal(EVENT_TOOLS.find(t => t.name === 'save_events').inputSchema.properties.save.default, true);
  assert.throws(() => analysisOptions('detect_events', { from: 2, to: 1 }), /precede/);
  assert.throws(() => analysisOptions('detect_events', { method: 'sta_lta', ltaFrames: 2 }), /STA\/LTA/);
  assert.throws(() => analysisOptions('get_daily_report', { date: '2025-02-29' }), /Invalid/);
  assert.throws(() => analysisOptions('get_history_trend', { interval: 'bogus' }), /Invalid/);
  assert.throws(() => analysisOptions('query_status_history', { limit: 0 }), /Invalid/);
  assert.throws(() => analysisOptions('get_spectrum', { windowMs: 10 }), /Invalid/);
  assert.equal(analysisOptions('get_spectrum', {}).bins, 128);
  assert.equal(analysisOptions('get_event_detail', {}).windowMs, 600000);
  assert.throws(() => analysisOptions('get_event_comparison', {}), /compareFrom is required/);
  assert.equal(analysisOptions('get_event_comparison', { compareFrom: start }).compareTo, start + 600000);
  assert.deepEqual(ANALYSIS_TOOLS.find(t => t.name === 'get_event_comparison').inputSchema.required, ['compareFrom']);
  assert.equal(analysisOptions('get_storage_forecast', {}).horizonDays, 90);
  assert.throws(() => analysisOptions('get_storage_forecast', { days: 0 }), /Invalid/);
  assert.throws(() => analysisOptions('get_sensor_uptime_analysis', { limit: 0 }), /Invalid/);
  assert.equal(analysisOptions('get_waveform_summary', {}).windowMs, 60000);
  assert.equal(analysisOptions('get_waveform_summary', {}).buckets, 120);
  assert.throws(() => analysisOptions('get_waveform_summary', { buckets: 5 }), /Invalid/);
  assert.equal(analysisOptions('get_polarization', {}).bins, 16);
  assert.throws(() => analysisOptions('get_polarization', { bins: 2 }), /Invalid/);
  assert.equal(analysisOptions('get_daily_report', {}, start + 1000).from, start);
  await exerciseServer(null);
  if (SQLITE_AVAILABLE) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-net-analysis-'));
    const file = path.join(dir, 'test.db');
    try {
      await testHistory(file);
      await exerciseServer(file);
      testLargeRange();
      testSpectrum();
      testEventTools();
      testWaveformAndPolarization();
      testCapacity();
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
  } else console.log('SKIP analysis SQLite tests (node:sqlite unavailable)');
  console.log('OK analysis and MCP tests');
}
