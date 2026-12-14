import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread } from 'node:worker_threads';
import { openStoreSafe, SQLITE_AVAILABLE } from './db.mjs';
import { ANALYSIS_TOOLS, analysisOptions } from './analysis.mjs';

const names = ['get_history_stats', 'get_history_trend', 'query_status_history', 'check_data_quality',
  'get_health_report', 'get_noise_baseline', 'detect_events', 'get_spectrum', 'get_band_energy',
  'get_event_detail', 'get_event_comparison', 'get_storage_forecast', 'get_sensor_uptime_analysis',
  'get_waveform_summary', 'get_polarization', 'get_daily_report'];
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
  const argsFor = name => name === 'get_daily_report' ? { date }
    : name === 'get_event_comparison' ? { ...range, compareFrom: start + 60000 } : range;
  const calls = names.map(name => ({ method: 'tools/call', params: { name, arguments: argsFor(name) } }));
  const requests = [{ method: 'tools/list' }, ...calls];
  if (file) requests.push({ method: 'tools/call', params: { name: 'detect_events', arguments: { threshold: -1 } } });
  const replies = new Map();
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`RPC timeout after ${replies.size} replies`)), 20000);
      server.on('error', reject);
      server.stderr.resume();
      server.stdout.setEncoding('utf8');
      server.stdout.on('data', chunk => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const { id, result } = JSON.parse(line);
          replies.set(id, result);
        }
        if (replies.size === requests.length) resolve();
      });
      server.stdin.write(requests.map((r, id) => JSON.stringify({ jsonrpc: '2.0', id, ...r })).join('\n') + '\n');
    });
    const tools = replies.get(0).tools.map(t => t.name);
    assert.equal(new Set(tools).size, 31);
    for (const [i, name] of names.entries()) {
      assert.ok(tools.includes(name));
      const result = replies.get(i + 1);
      assert.ok(!result.isError, result.content[0].text);
      const data = result.structuredContent;
      assert.deepEqual(JSON.parse(result.content[0].text), data);
      if (!file) assert.equal(data.enabled, false);
      else assert.equal(data.from, new Date(start).toISOString());
      assert.doesNotMatch(JSON.stringify(data), /private-ssid|chipId|hostname|bssid/i);
    }
    if (file) {
      assert.equal(replies.get(3).structuredContent.count, 2); // query_status_history, [start, start + 120s)
      // The file path must survive the worker boundary or disk figures vanish.
      const forecast = replies.get(12).structuredContent;
      assert.ok(forecast.dbBytes > 0);
      assert.ok(forecast.disk && forecast.disk.freeBytes > 0, JSON.stringify(forecast.disk));
      assert.equal(forecast.frames, 10);
      assert.equal(replies.get(16).structuredContent.detection.count, 3); // get_daily_report, full local day
      assert.equal(replies.get(17).isError, true);
    }
  } finally { clearTimeout(timer); await server.terminate(); }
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
  assert.deepEqual(ANALYSIS_TOOLS.map(t => t.name), names);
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
