import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread } from 'node:worker_threads';
import { openStoreSafe, SQLITE_AVAILABLE } from './db.mjs';
import { ANALYSIS_TOOLS, analysisOptions } from './analysis.mjs';
import { EVENT_TOOLS, exportEvents, callEventTool } from './events.mjs';

// The tools this file imports directly. server.mjs also spreads EVENT_TOOLS, so
// the full tool list is asserted as a superset where the server is exercised.
const analysisNames = ['get_history_stats', 'get_history_trend', 'query_status_history', 'check_data_quality',
  'get_health_report', 'get_noise_baseline', 'detect_events', 'get_spectrum', 'get_band_energy',
  'get_event_detail', 'get_event_comparison', 'get_storage_forecast', 'get_sensor_uptime_analysis',
  'get_waveform_summary', 'get_polarization', 'compare_periods', 'get_adaptive_threshold',
  'get_signal_quality', 'get_noise_hourly_profile', 'get_signal_quality_timeline', 'get_spectral_trend',
  'get_noise_spectrum_pdf', 'get_data_presence_map', 'get_event_similarity',
  'get_latency_profile', 'get_alert_load_forecast', 'get_event_trend',
  'get_recording_segments', 'get_data_recovery', 'get_restart_impact',
  'get_power_profile', 'get_network_profile', 'get_daily_digest',
  'get_memory_profile', 'get_cpu_profile', 'get_tilt_profile',
  'get_event_catalog_summary', 'get_event_duplicates', 'get_event_category_trend', 'get_retention_impact', 'get_event_review_queue', 'get_threshold_sweep', 'get_threshold_drift', 'get_spectrogram', 'get_pga_histogram', 'get_activity_heatmap', 'get_daily_report'];
const quakeNames = ['match_earthquakes'];
const eventNames = ['save_events', 'list_events', 'get_event', 'replay_event', 'export_event', 'export_events', 'update_events', 'prune_events'];
const alertNames = ['set_alert_rule', 'get_alert_status', 'list_alerts', 'clear_alerts'];
const names = [...analysisNames, ...quakeNames, ...eventNames, ...alertNames];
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
    assert.equal(new Set(tools).size, 82);
    assert.ok(tools.includes('get_gap_diagnostics'));
    assert.ok(tools.includes('get_performance_diagnostics'));
    const diagnostics = (await tool('get_gap_diagnostics')).structuredContent;
    assert.equal(diagnostics.source, file ? 'sqlite' : 'memory');
    assert.equal(diagnostics.total, 0);
    const performance = (await tool('get_performance_diagnostics')).structuredContent;
    assert.equal(performance.rpc.slowThresholdMs, 250);
    assert.equal(performance.tools.slowThresholdMs, 250);
    assert.ok(Array.isArray(performance.recentRequests));
    assert.ok(Array.isArray(performance.warnings));
    const live = (await tool('get_sample_window', { windowMs: 1800000 })).structuredContent;
    assert.equal(live.windowMs, 1800000);
    assert.equal(live.windowCoverage.historyCap, 3600);
    assert.equal(live.windowCoverage.coverage, 0);
    const argsFor = name => name === 'update_events' ? { eventIds: [1] }
      : name === 'get_retention_impact' ? { before: new Date(start + 120000).toISOString() }
      : name === 'get_daily_report' ? { date }
      : name === 'match_earthquakes' ? { ...range, threshold: 8, reports: [{ id: 't', time: new Date(start + 500).toISOString(), magnitude: 4 }] }
      : name === 'get_event_comparison' || name === 'compare_periods' ? { ...range, compareFrom: start + 60000 }
      : name === 'get_signal_quality_timeline' || name === 'get_spectral_trend' || name === 'get_noise_spectrum_pdf'
        ? { ...range, windows: 2 }
      : name === 'get_data_presence_map' ? { ...range, buckets: 2 }
      : name === 'get_event_similarity' ? { ...range, limit: 5 } : range;
    for (const name of [...analysisNames, ...quakeNames]) {
      assert.ok(tools.includes(name));
      const result = await tool(name, argsFor(name));
      assert.ok(!result.isError, result.content[0].text);
      const data = result.structuredContent;
      assert.deepEqual(JSON.parse(result.content[0].text), data);
      if (!file) assert.equal(data.enabled, false);
      else if (name === 'get_retention_impact') assert.equal(data.cutoff, new Date(start + 120000).toISOString());
      else assert.equal(data.from, new Date(start).toISOString());
      assert.doesNotMatch(JSON.stringify(data), /private-ssid|chipId|hostname|bssid/i);
    }
    for (const name of eventNames) assert.ok(tools.includes(name), `${name} must be advertised`);
    // Alerts are live state, not history: they answer with their own rule and
    // counters, so they get their own assertions instead of the range check.
    for (const name of alertNames) {
      assert.ok(tools.includes(name), `${name} must be advertised`);
      const result = await tool(name, name === 'set_alert_rule' ? { threshold: 8 } : {});
      assert.ok(!result.isError, result.content[0].text);
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    }
    const rule = (await tool('set_alert_rule', { threshold: 9, cooldownMs: 1000 })).structuredContent;
    assert.equal(rule.rule.threshold, 9);
    assert.equal(rule.rule.cooldownMs, 1000);
    const alertStatus = (await tool('get_alert_status', {})).structuredContent;
    assert.equal(alertStatus.rule.threshold, 9);
    assert.equal(alertStatus.counts.raised, 0, 'no frames arrive in this harness, so nothing fires');
    assert.equal((await tool('clear_alerts', {})).structuredContent.cleared, 0);
    assert.equal((await tool('set_alert_rule', { clear: true })).structuredContent.cleared, true);
    // Health alerts have their own rule; keep it disabled so a test server never
    // starts a background evaluation, but prove the tool route is wired.
    const healthRule = (await tool('set_health_alert_rule', { warnings: ['data_gaps'], intervalMs: 300000, enabled: false })).structuredContent;
    assert.deepEqual(healthRule.rule.warnings, ['data_gaps']);
    assert.equal(healthRule.rule.enabled, false);
    assert.equal((await tool('get_health_alert_status', {})).structuredContent.rule.enabled, false);
    assert.equal((await tool('set_health_alert_rule', { clear: true })).structuredContent.cleared, true);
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
      const strong = (await tool('list_events', { minPga: 15 })).structuredContent;
      assert.equal(strong.total, 1, 'minPga keeps only the strongest candidate');
      assert.equal(strong.events[0].maxPga, 20);
      assert.deepEqual(strong.filters, { from: null, to: null, minPga: 15, category: null, source: null });
      const future = (await tool('list_events', { from: start + 30 * 86400000 })).structuredContent;
      assert.equal(future.total, 0);
      assert.equal(future.count, 0);
      const attributed = await tool('save_events', { ...range, threshold: 9, category: 'earthquake', confidence: 0.88, source: 'CWA', notes: 'felt report match' });
      assert.ok(!attributed.isError, attributed.content[0].text);
      assert.equal(attributed.structuredContent.saved, 2, 'attributes are stored with the events');
      for (const attributedEvent of attributed.structuredContent.events) {
        assert.equal(attributedEvent.category, 'earthquake');
        assert.equal(attributedEvent.confidence, 0.88);
        assert.equal(attributedEvent.source, 'CWA');
        assert.equal(attributedEvent.notes, 'felt report match');
        const fetched = (await tool('get_event', { eventId: attributedEvent.eventId })).structuredContent;
        assert.equal(fetched.category, 'earthquake');
        assert.equal(fetched.confidence, 0.88);
        assert.equal(fetched.source, 'CWA');
        assert.equal(fetched.notes, 'felt report match');
      }
      const badRange = await tool('list_events', { from: start + 60000, to: start });
      assert.equal(badRange.isError, true, 'a reversed event window is rejected');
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
      assert.deepEqual(replay.frames.map(f => f.frameId), [1, 2], 'device sequence numbers survive paging');
      const missing = await tool('get_event', { eventId: 99999 });
      assert.equal(missing.isError, true, 'an unknown event id is an error, not an empty result');
      assert.match(missing.content[0].text, /not found/);
      // export_event writes the same row range the replay reads, and the file is
      // what leaves the machine, so check the format on disk, not just the reply.
      const csvPath = path.join(path.dirname(file), 'event.csv');
      const csv = (await tool('export_event', { eventId: one.eventId, format: 'csv', path: csvPath })).structuredContent;
      assert.equal(csv.format, 'csv');
      assert.equal(csv.rows, replay.expectedFrames);
      assert.equal(csv.bytes, fs.statSync(csvPath).size);
      const csvLines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
      assert.match(csvLines[0], /^tsIso,receivedAtIso,frameId,/);
      assert.deepEqual(csvLines.slice(1).map(s => s.split(',')[2]), ['1', '2', '3']);
      const mseedPath = path.join(path.dirname(file), 'event.mseed');
      const mseed = (await tool('export_event', { eventId: one.eventId, format: 'mseed', path: mseedPath, sampleRate: 50 })).structuredContent;
      assert.equal(mseed.rows, replay.expectedFrames);
      assert.equal(mseed.records > 0, true);
      assert.equal(mseed.channels.length, 3);
      assert.equal(fs.statSync(mseedPath).size % 4096, 0, 'miniSEED records are 4096-byte blocks');
      assert.equal(fs.statSync(mseedPath).size, mseed.bytes);
      const binary = fs.readFileSync(mseedPath);
      const channelIds = new Set();
      for (let pos = 0; pos < binary.length; pos += 4096) {
        const field = (a, b) => binary.toString('ascii', pos + a, pos + b).trim();
        channelIds.add([field(18, 20), field(8, 13), field(13, 15), field(15, 18)].join('.'));
      }
      assert.deepEqual(new Set(mseed.channels), channelIds, 'channel metadata matches the miniSEED headers');
      // JSONL is summary-only by default; the samples are a separate request.
      const plainPath = path.join(path.dirname(file), 'event.jsonl');
      const plain = (await tool('export_event', { eventId: one.eventId, format: 'jsonl', path: plainPath })).structuredContent;
      // rms/peak also carry an "x" key, so check for the sample array itself.
      const plainRow = JSON.parse(fs.readFileSync(plainPath, 'utf8').trim().split('\n')[0]);
      assert.equal(plainRow.id, one.firstRowId);
      assert.equal(plainRow.frameId, 1);
      assert.equal(Array.isArray(plainRow.x), false, 'JSONL omits the samples unless asked');
      const wavePath = path.join(path.dirname(file), 'event-wave.jsonl');
      const wave = (await tool('export_event', { eventId: one.eventId, format: 'jsonl', includeWaveform: true, path: wavePath })).structuredContent;
      const waveRow = JSON.parse(fs.readFileSync(wavePath, 'utf8').trim().split('\n')[0]);
      assert.equal(waveRow.frameId, plainRow.frameId);
      assert.equal(Array.isArray(waveRow.x), true);
      assert.equal(waveRow.x.length, waveRow.count);
      assert.ok(wave.bytes > plain.bytes, 'asking for the waveform makes the file bigger');
      assert.equal(wave.rows, plain.rows);
      // Pruning is explicit: an id that does not exist removes nothing, and the
      // saved candidates survive until they are really asked for.
      const gone = (await tool('prune_events', { eventIds: [999999] })).structuredContent;
      assert.equal(gone.removed, 0);
      assert.equal((await tool('list_events', {})).structuredContent.total, 4, 'two candidates per detector setting');
      assert.equal((await tool('prune_events', { before: '2000-01-01' })).structuredContent.removed, 0);
      assert.equal((await tool('prune_events', { eventIds: [one.eventId] })).structuredContent.removed, 1);
      assert.equal((await tool('list_events', {})).structuredContent.total, 3);
      assert.equal((await tool('get_event', { eventId: one.eventId })).isError, true, 'a pruned candidate is gone');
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
    assert.equal(health.dataGaps.present, true);
    assert.equal(health.dataGaps.gapCount, 1);
    assert.equal(health.dataGaps.significantGapCount, 1);
    assert.ok(health.dataGaps.estimatedCoveragePct < 95);
    assert.equal(typeof health.sequenceAnomaly.present, 'boolean');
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

async function testEventCatalog() {
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(store.enabled, store.reason);
  try {
    const inserted = store.insertEvents([
      { startAt: start + 1000, endAt: start + 3000, lastTriggeredAt: start + 2000, firstRowId: 100, lastRowId: 110, detector: 'det-a', triggeredFrames: 5, maxPga: 10, peakAt: start + 2000, category: 'earthquake', confidence: 0.9, source: 'CWA', notes: null },
      { startAt: start + 6000, endAt: start + 9000, lastTriggeredAt: start + 7000, firstRowId: 105, lastRowId: 115, detector: 'det-b', triggeredFrames: 4, maxPga: 12, peakAt: start + 7000, category: 'earthquake', confidence: 0.7, source: 'CWA', notes: null },
      { startAt: start + 2 * 86400000 + 5000, endAt: start + 2 * 86400000 + 8000, lastTriggeredAt: start + 2 * 86400000 + 6000, firstRowId: 200, lastRowId: 205, detector: 'det-a', triggeredFrames: 3, maxPga: 9, peakAt: start + 2 * 86400000 + 6000, category: null, confidence: null, source: null, notes: null },
      { startAt: start + 2 * 86400000 + 10000, endAt: start + 2 * 86400000 + 12000, lastTriggeredAt: start + 2 * 86400000 + 11000, firstRowId: 300, lastRowId: 305, detector: 'det-c', triggeredFrames: 2, maxPga: 8, peakAt: start + 2 * 86400000 + 11000, category: 'explosion', confidence: 0.5, source: 'local', notes: null },
    ]);
    assert.equal(inserted.saved, 4);
    const [e1, e2] = inserted.events;
    const rangeAll = { from: start, to: start + 3 * 86400000 };

    const catalog = await store.runAnalysis('get_event_catalog_summary', rangeAll);
    assert.equal(catalog.total, 4);
    assert.equal(catalog.labeled, 3);
    assert.equal(catalog.groups[0].key, 'earthquake');
    assert.equal(catalog.groups[0].count, 2);
    assert.equal(catalog.groups[0].meanConfidence, 0.8);
    assert.equal(catalog.groups[0].maxPga, 12);
    assert.equal(catalog.groups[0].meanDurationMs, 2500);
    assert.equal(catalog.groups[0].meanTriggeredFrames, 4.5);
    assert.equal(catalog.groups[0].latestAt, new Date(start + 6000).toISOString());
    assert.ok(catalog.groups.some(g => g.key === 'uncategorized' && g.count === 1));
    assert.ok(catalog.warnings.includes('unlabeled_events'));
    const bySource = await store.runAnalysis('get_event_catalog_summary', { ...rangeAll, by: 'source' });
    assert.equal(bySource.groups[0].key, 'CWA');
    assert.equal(bySource.groups[0].count, 2);
    assert.ok(bySource.groups.some(g => g.key === 'uncategorized' && g.count === 1));

    const dup = await store.runAnalysis('get_event_duplicates', rangeAll);
    assert.equal(dup.duplicatePairs, 1);
    assert.equal(dup.pairs.length, 1);
    assert.equal(dup.pairs[0].a, e1.eventId);
    assert.equal(dup.pairs[0].b, e2.eventId);
    assert.equal(dup.pairs[0].overlapFrames, 6);
    assert.equal(dup.pairs[0].aDetector, 'det-a');
    assert.equal(dup.pairs[0].bDetector, 'det-b');

    const trend = await store.runAnalysis('get_event_category_trend', rangeAll);
    assert.equal(trend.total, 4);
    assert.equal(trend.buckets.length, 2);
    assert.equal(trend.buckets[0].total, 2);
    assert.deepEqual(trend.buckets[0].categories, { earthquake: 2 });
    assert.equal(trend.buckets[1].total, 2);
    assert.deepEqual(trend.buckets[1].categories, { uncategorized: 1, explosion: 1 });
    assert.equal(trend.categories.earthquake, 2);
    assert.equal(trend.categories.uncategorized, 1);
    assert.equal(trend.categories.explosion, 1);
    const weekly = await store.runAnalysis('get_event_category_trend', { ...rangeAll, interval: 'week' });
    assert.equal(weekly.buckets.length, 1);
    assert.equal(weekly.buckets[0].total, 4);

    const emptyRange = { from: start + 30 * 86400000, to: start + 31 * 86400000 };
    const noCatalog = await store.runAnalysis('get_event_catalog_summary', emptyRange);
    assert.equal(noCatalog.total, 0);
    assert.deepEqual(noCatalog.groups, []);
    assert.ok(noCatalog.warnings.includes('no_events'));
    const noDup = await store.runAnalysis('get_event_duplicates', emptyRange);
    assert.equal(noDup.duplicatePairs, 0);
    assert.deepEqual(noDup.pairs, []);
    assert.ok(noDup.warnings.includes('no_events'));
    const noTrend = await store.runAnalysis('get_event_category_trend', emptyRange);
    assert.equal(noTrend.total, 0);
    assert.deepEqual(noTrend.buckets, []);
    assert.ok(noTrend.warnings.includes('no_events'));
  } finally { store.close(); }
}

async function testRetentionAndExport() {
  // Empty DB: no frames, no events.
  {
    const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
    assert.ok(store.enabled, store.reason);
    try {
      const r = await store.runAnalysis('get_retention_impact', { before: start });
      assert.equal(r.cutoff, new Date(start).toISOString());
      assert.equal(r.frames.total, 0);
      assert.equal(r.frames.removable, 0);
      assert.equal(r.events.total, 0);
      assert.equal(r.eventsLosingFrames.partial, 0);
      assert.equal(r.eventsLosingFrames.missing, 0);
      assert.ok(r.warnings.includes('no_frames'));
      assert.equal(r.level, 'unknown');
      const q = await store.runAnalysis('get_event_review_queue', { from: start, to: start + 10000 });
      assert.equal(q.total, 0);
      assert.deepEqual(q.queue, []);
      assert.ok(q.warnings.includes('no_events'));
    } finally { store.close(); }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-net-retention-'));
  try {
    const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
    assert.ok(store.enabled, store.reason);
    try {
      // 10 frames at start..start+4500 (500 ms apart).
      for (let i = 0; i < 10; i++) {
        store.insertFrame({ receivedAt: start + i * 500, ts: start + i * 500 - 10, frameId: i, n: 1, x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
      }
      const frameIds = store.query({ fromMs: start, toMs: start + 10000, order: 'asc', limit: 100 }).map(f => f.id);
      assert.equal(frameIds.length, 10);
      const inserted = store.insertEvents([
        { startAt: start + 1000, endAt: start + 3000, lastTriggeredAt: start + 2000, firstRowId: frameIds[2], lastRowId: frameIds[4], detector: 'det-a', triggeredFrames: 3, maxPga: 10, peakAt: start + 2000, category: 'earthquake', confidence: 0.9, source: 'CWA', notes: null },
        { startAt: start + 2000, endAt: start + 4000, lastTriggeredAt: start + 3000, firstRowId: frameIds[3], lastRowId: frameIds[5], detector: 'det-b', triggeredFrames: 3, maxPga: 12, peakAt: start + 3000, category: null, confidence: 0.1, source: null, notes: 'bad, "quoted"\nline' },
        { startAt: start + 6000, endAt: start + 8000, lastTriggeredAt: start + 7000, firstRowId: frameIds[8], lastRowId: frameIds[9], detector: 'det-c', triggeredFrames: 2, maxPga: 9, peakAt: start + 7000, category: 'explosion', confidence: 0.9, source: 'local', notes: null },
      ]);
      assert.equal(inserted.saved, 3);
      // Cutoff at start+2500: first two events are below cutoff (removable events),
      // second event's frames are below cutoff too; third event is after cutoff and its
      // frames are retained, so eventsLosingFrames must stay 0 for this cutoff.
      const mid = await store.runAnalysis('get_retention_impact', { before: start + 2500 });
      assert.equal(mid.cutoff, new Date(start + 2500).toISOString());
      assert.equal(mid.frames.total, 10);
      assert.equal(mid.frames.removable, 5);
      assert.equal(mid.events.total, 3);
      assert.equal(mid.events.removable, 2);
      assert.equal(mid.eventsLosingFrames.partial, 0);
      assert.equal(mid.eventsLosingFrames.missing, 0);
      // Cutoff at start+3500: first event removable, second event (start 2000) also removable,
      // so still no losing-frames event; frames removable = 7.
      const late = await store.runAnalysis('get_retention_impact', { before: start + 3500 });
      assert.equal(late.frames.removable, 7);
      assert.equal(late.events.removable, 2);
      assert.equal(late.eventsLosingFrames.partial, 0);
      assert.equal(late.eventsLosingFrames.missing, 0);
      // Cutoff after all frames: everything removable, nothing losing (all events are removable).
      const after = await store.runAnalysis('get_retention_impact', { before: start + 10000 });
      assert.equal(after.frames.removable, 10);
      assert.equal(after.events.removable, 3);
      assert.equal(after.eventsLosingFrames.partial, 0);
      assert.equal(after.eventsLosingFrames.missing, 0);
      // Very old cutoff: nothing to prune.
      const old = await store.runAnalysis('get_retention_impact', { before: start - 10000 });
      assert.equal(old.frames.removable, 0);
      assert.equal(old.events.removable, 0);
      assert.ok(old.warnings.includes('nothing_to_prune'));
      // Cutoff between event 3's frames and its start: event 3 is not removable
      // (start >= cutoff) but one of its frame rows is below the cutoff.
      const partial = await store.runAnalysis('get_retention_impact', { before: start + 4500 });
      assert.equal(partial.events.removable, 2);
      assert.equal(partial.eventsLosingFrames.partial, 1);
      assert.equal(partial.eventsLosingFrames.missing, 0);
      // Review queue: second event is uncategorized, no source, low confidence and overlaps first.
      const queue = await store.runAnalysis('get_event_review_queue', { from: start, to: start + 10000 });
      assert.equal(queue.total, 2);
      assert.equal(queue.queue.length, 2);
      assert.equal(queue.queue[0].eventId, inserted.events[1].eventId);
      assert.ok(queue.queue[0].reasons.includes('uncategorized'));
      assert.ok(queue.queue[0].reasons.includes('no_source'));
      assert.ok(queue.queue[0].reasons.includes('low_confidence'));
      assert.ok(queue.queue[0].reasons.includes('duplicate'));
      assert.equal(queue.queue[0].overlapWith, inserted.events[0].eventId);
      assert.equal(queue.queue[1].eventId, inserted.events[0].eventId);
      assert.ok(queue.queue[1].reasons.includes('duplicate'));
      // Export: CSV with escaping, then JSONL, then empty filter.
      const csvPath = path.join(dir, 'events.csv');
      const csv = exportEvents(store, { format: 'csv', path: csvPath, from: start, to: start + 10000 });
      assert.equal(csv.rows, 3);
      assert.ok(csv.bytes > 0);
      const csvText = fs.readFileSync(csvPath, 'utf8');
      assert.ok(csvText.startsWith('eventId,start,end,'));
      assert.ok(csvText.includes('"bad, ""quoted""\nline"'), 'CSV must quote fields containing commas, quotes and newlines');
      assert.ok(csvText.includes('earthquake') && csvText.includes('explosion'));
      const jsonlPath = path.join(dir, 'events.jsonl');
      const jsonl = exportEvents(store, { format: 'jsonl', path: jsonlPath, from: start, to: start + 10000 });
      assert.equal(jsonl.rows, 3);
      assert.equal(jsonl.format, 'jsonl');
      const jsonlLines = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n');
      assert.equal(jsonlLines.length, 3);
      assert.ok(JSON.parse(jsonlLines[0]).eventId);
      const emptyExport = exportEvents(store, { format: 'csv', from: start + 20000, to: start + 30000 });
      assert.equal(emptyExport.empty, true);
      assert.equal(emptyExport.path, null);
      assert.equal(emptyExport.rows, 0);
    } finally { store.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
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

function testEarthquakeMatching() {
  // Two peaks a minute apart so the detector reports them separately, and one
  // report per peak: each candidate and each report may be used only once.
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  const second = start + 60000;
  try {
    const push = (offsetMs, pga) => store.insertFrame({ receivedAt: start + offsetMs, ts: start + offsetMs - 10,
      frameId: offsetMs / 500, x: [pga], y: [0], z: [0], sensorOnline: true, intensity: 1 });
    push(0, 1); push(1000, 9); push(2000, 2); push(60000, 10); push(61000, 2);
    store.flush();
    const base = { from: start, to: start + 120000, threshold: 8, toleranceMs: 30000 };
    const matchedEvent = (result, reportId) => result.events.find(event => event.match?.reportId === reportId);

    // Without a station the origin time is the prediction, so an exact hit is 0.
    const plain = store.runAnalysis('match_earthquakes', { ...base, reports: [
      { id: 'A', time: new Date(start + 1000).toISOString(), magnitude: 5.1 },
      { id: 'B', time: new Date(second).toISOString(), magnitude: 4.2 },
    ]});
    assert.equal(plain.summary.candidates, 2);
    assert.equal(plain.summary.matched, 2);
    assert.equal(plain.summary.unmatchedReports, 0);
    assert.equal(plain.summary.travelTimeUsed, false);
    assert.equal(plain.summary.meanAbsOffsetMs, 0);
    assert.equal(plain.station, null);
    assert.match(plain.summary.caveat, /cannot confirm/);
    assert.equal(matchedEvent(plain, 'A').match.deltaMs, 0);
    assert.equal(matchedEvent(plain, 'B').match.deltaMs, 0);
    assert.equal(plain.reports[0].matched, true);
    assert.equal(plain.reports[0].origin, new Date(start + 1000).toISOString());

    // With a station the prediction moves to the S-wave arrival, so the same
    // report only lines up once its travel time is accounted for.
    const site = { stationLat: 25.03, stationLon: 121.56 };
    const epicentre = { lat: 24.1, lon: 121.6 };
    const early = store.runAnalysis('match_earthquakes', { ...base, ...site, toleranceMs: 5000, reports: [
      { id: 'C', time: new Date(second).toISOString(), lat: epicentre.lat, lon: epicentre.lon, magnitude: 6, depthKm: 15 },
    ]});
    assert.equal(early.summary.matched, 0, 'a report cannot match before its shaking arrives');
    assert.ok(early.reports[0].distanceKm > 100 && early.reports[0].distanceKm < 110, `distance ${early.reports[0].distanceKm}`);
    const travelMs = early.reports[0].travelMs;
    assert.ok(travelMs > 25000 && travelMs < 35000, `travel ${travelMs}`);

    const timed = store.runAnalysis('match_earthquakes', { ...base, ...site, toleranceMs: 5000, reports: [
      { id: 'D', time: new Date(second - travelMs).toISOString(), lat: epicentre.lat, lon: epicentre.lon, magnitude: 6 },
    ]});
    assert.equal(timed.summary.matched, 1);
    assert.equal(timed.summary.travelTimeUsed, true);
    assert.equal(timed.station.lat, site.stationLat);
    const hit = matchedEvent(timed, 'D');
    assert.ok(Math.abs(hit.match.deltaMs) <= 500, `delta ${hit.match.deltaMs}`);
    assert.equal(hit.match.distanceKm, early.reports[0].distanceKm);

    // Out of tolerance: nothing is claimed and no average is invented.
    const late = store.runAnalysis('match_earthquakes', { ...base, reports: [{ id: 'E', time: new Date(start + 300000).toISOString() }] });
    assert.equal(late.summary.matched, 0);
    assert.equal(late.summary.unmatchedReports, 1);
    assert.equal(late.summary.unmatchedCandidates, 2);
    assert.equal(late.summary.meanOffsetMs, null);

    // Two reports about the same shake: the closer one wins, the other stays free.
    const greedy = store.runAnalysis('match_earthquakes', { ...base, reports: [
      { id: 'offbyone', time: new Date(start + 1001).toISOString() },
      { id: 'exact', time: new Date(start + 1000).toISOString() },
    ]});
    assert.equal(greedy.summary.matched, 1);
    assert.equal(greedy.summary.unmatchedReports, 1);
    assert.equal(greedy.events.find(event => event.match).match.reportId, 'exact');

    // Caller input is validated before anything is matched.
    assert.equal(analysisOptions('match_earthquakes', { reports: [{ time: start }] }).toleranceMs, 120000);
    for (const [args, expected] of [
      [{ reports: [] }, /non-empty array/],
      [{ reports: [{ magnitude: 4 }] }, /time is required/],
      [{ reports: [{ time: start, lat: 99 }] }, /lat must be between/],
      [{ reports: [{ time: start, lon: 181 }] }, /lon must be between/],
      [{ reports: [{ time: start, magnitude: 'big' }] }, /magnitude must be a number/],
      [{ reports: Array.from({ length: 501 }, () => ({ time: start })) }, /at most 500/],
      [{ reports: [null] }, /must be an object/],
    ]) assert.throws(() => store.runAnalysis('match_earthquakes', { ...base, ...args }), expected);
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

async function testPeriodsAndThresholds() {
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(store.enabled, store.reason);
  try {
    // Period A is quiet and period B is four times louder; both are the same length.
    for (let i = 0; i < 20; i++) store.insertFrame(frame(i, 1));
    for (let i = 0; i < 20; i++) {
      store.insertFrame({ receivedAt: start + 30000 + i * 500, ts: start + 30000 + i * 500, frameId: 100 + i,
        x: [4], y: [0], z: [0], sensorOnline: true, intensity: 1 });
    }
    const cmp = await store.runAnalysis('compare_periods', {
      from: start, to: start + 10000, compareFrom: start + 30000, compareTo: start + 40000,
    });
    assert.equal(cmp.periodA.frames, 20);
    assert.equal(cmp.periodB.frames, 20);
    assert.equal(cmp.delta.p95Ratio, 4, 'the second period is four times louder at P95');
    assert.equal(cmp.delta.vectorRmsP95Ratio, 4);
    assert.equal(cmp.delta.p95ChangePct, 300);
    assert.equal(cmp.level, 'louder');
    assert.deepEqual(cmp.warnings, []);
    const overlapping = await store.runAnalysis('compare_periods', {
      from: start, to: start + 10000, compareFrom: start + 5000, compareTo: start + 15000,
    });
    assert.ok(overlapping.warnings.includes('periods_overlap'));
    const unbalanced = await store.runAnalysis('compare_periods', {
      from: start, to: start + 10000, compareFrom: start + 30000, compareTo: start + 46000,
    });
    assert.ok(unbalanced.warnings.includes('periods_differ_in_length'));
    const capped = await store.runAnalysis('compare_periods', {
      from: start, to: start + 10000, compareFrom: start + 30000, compareTo: start + 40000, maxPga: 2,
    });
    assert.equal(capped.periodA.frames, 20, 'maxPga caps the counts as well as the percentiles');
    assert.equal(capped.periodB.frames, 0);
    assert.ok(capped.warnings.includes('large_frames_excluded'));
    assert.equal(capped.delta.p95ChangePct, null, 'an empty period has no measurable change');
    assert.equal(capped.level, 'unknown');
    store.insertFrame(frame(100, 0, { frameId: 200 }));
    const zero = await store.runAnalysis('compare_periods', {
      from: start, to: start + 10000, compareFrom: start + 50000, compareTo: start + 60000,
    });
    assert.equal(zero.delta.p95ChangePct, -100, 'a measured zero still represents a decrease');
    assert.equal(zero.level, 'quieter');

    // The estimate follows the measured background, not the biggest frame seen.
    const estimate = await store.runAnalysis('get_adaptive_threshold', {
      from: start, to: start + 10000, quantile: 0.95, margin: 3,
    });
    assert.equal(estimate.noiseLevel, 1);
    assert.equal(estimate.recommended, 3, 'quantile rule: background 1 x margin 3');
    assert.equal(estimate.recommendedSource, 'quantile');
    assert.equal(estimate.triggerEstimate.frames, 0);
    assert.equal(estimate.suggestion.tool, 'set_alert_rule');
    assert.equal(estimate.suggestion.arguments.threshold, 3);
    assert.ok(estimate.warnings.includes('few_frames'), '20 frames is too few to trust blindly');
    const floored = await store.runAnalysis('get_adaptive_threshold', {
      from: start, to: start + 10000, quantile: 0.95, margin: 3, minThreshold: 100,
    });
    assert.equal(floored.recommended, 100);
    assert.equal(floored.recommendedSource, 'minimum');
    assert.ok(floored.warnings.includes('minimum_applied'));
    const counted = await store.runAnalysis('get_adaptive_threshold', {
      from: start, to: start + 10000, quantile: 0.95, margin: 3, currentThreshold: 0.5,
    });
    assert.equal(counted.currentThreshold.frames, 20);
    assert.equal(counted.currentThreshold.pct, 100);
    const cappedEstimate = await store.runAnalysis('get_adaptive_threshold', {
      from: start, to: start + 40000, maxPga: 2, currentThreshold: 0.5,
    });
    assert.equal(cappedEstimate.frames, 20);
    assert.deepEqual(cappedEstimate.currentThreshold, { threshold: 0.5, frames: 20, pct: 100, maxPga: 1 });
    assert.deepEqual(cappedEstimate.triggerEstimate, { threshold: 2, frames: 0, pct: 0, maxPga: null });
    const silent = await store.runAnalysis('get_adaptive_threshold', { from: start + 600000, to: start + 660000 });
    assert.equal(silent.recommended, null);
    assert.equal(silent.level, 'unknown');
    assert.deepEqual(silent.warnings, ['no_frames']);
  } finally { store.close(); }

  const wave = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(wave.enabled, wave.reason);
  try {
    // x: a 12-sample stuck run inside a slowly rising axis. y: dead. z: a big sine.
    for (let i = 0; i < 20; i++) {
      const x = [], y = [], z = [];
      for (let k = 0; k < 25; k++) {
        x.push(k < 12 ? 0.25 : 0.05 * i + (k % 2 ? 0.01 : -0.01));
        y.push(0);
        z.push(1.5 * Math.sin(2 * Math.PI * 5 * ((i * 25 + k) / 50)));
      }
      wave.insertFrame({ receivedAt: start + i * 500, ts: start + i * 500, frameId: i, x, y, z, sensorOnline: true, intensity: 1 });
    }
    const quality = await wave.runAnalysis('get_signal_quality', {
      from: start, to: start + 10000, windowMs: 10000, clipLevel: 1,
    });
    assert.equal(quality.samples, 500);
    assert.equal(quality.sampleRateHz, 50);
    assert.equal(quality.level, 'warning');
    assert.ok(quality.axes.x.flags.includes('flatline'), 'a stuck run inside a live axis');
    assert.ok(quality.axes.x.flags.includes('drift'), 'a rising mean shows up as drift');
    assert.ok(quality.axes.x.driftPerHour > 0);
    assert.ok(quality.axes.y.flags.includes('dead_axis'));
    assert.ok(!quality.axes.y.flags.includes('flatline'), 'a wholly constant axis is dead, not flatlined');
    assert.ok(quality.axes.z.flags.includes('clipping'));
    assert.ok(!quality.axes.z.flags.includes('drift'), 'a clean sine is not drift');
    assert.ok(quality.axes.z.clippedPct > 0);
    assert.deepEqual(quality.warnings, ['flatline_x', 'drift_x', 'dead_axis_y', 'clipping_z']);
    const relaxed = await wave.runAnalysis('get_signal_quality', {
      from: start, to: start + 10000, windowMs: 10000, clipLevel: 4,
    });
    assert.equal(relaxed.axes.z.clipped, 0, 'the default clip level sits above this test signal');
    assert.ok(!relaxed.warnings.includes('clipping_z'));
    const none = await wave.runAnalysis('get_signal_quality', { from: start + 600000, to: start + 660000 });
    assert.equal(none.samples, 0);
    assert.equal(none.axes, null);
    assert.equal(none.level, 'unknown');
    assert.deepEqual(none.warnings, ['no_waveform']);
  } finally { wave.close(); }
}

async function testLongTermTrends() {
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(store.enabled, store.reason);
  try {
    // Three local days at one frame per hour: quiet at 04:00, loud at 09:00.
    const base = Date.parse('2025-01-01T00:00:00+08:00');
    for (let day = 0; day < 3; day++) {
      for (let hour = 0; hour < 24; hour++) {
        const at = base + day * 86400000 + hour * 3600000 + 60000;
        const pga = hour === 4 ? 0.2 : hour === 9 ? 8 : 1;
        store.insertFrame({ receivedAt: at, ts: at - 10, frameId: day * 24 + hour,
          x: [pga], y: [0], z: [0], sensorOnline: true, intensity: pga });
      }
    }
    const profile = await store.runAnalysis('get_noise_hourly_profile', { from: base, to: base + 3 * 86400000 });
    assert.equal(profile.hourCount, 24);
    assert.equal(profile.spanDays, 3);
    assert.equal(profile.frames, 72);
    assert.equal(profile.quietestHour, 4);
    assert.equal(profile.loudestHour, 9);
    assert.equal(profile.hours.find(h => h.hour === 9).pga.p95, 8);
    assert.equal(profile.hours.find(h => h.hour === 4).pga.p50, 0.2);
    assert.deepEqual(profile.missingHours, []);
    assert.deepEqual(profile.warnings, []);
    assert.equal(profile.level, 'ok');
    // The hour of day follows the requested offset, not UTC.
    const utc = await store.runAnalysis('get_noise_hourly_profile', { from: base, to: base + 3 * 86400000, utcOffsetMinutes: 0 });
    assert.equal(utc.loudestHour, 1, 'UTC+8 09:00 is 01:00 UTC');
    assert.equal(utc.quietestHour, 20, 'UTC+8 04:00 is 20:00 UTC the day before');
    const short = await store.runAnalysis('get_noise_hourly_profile', { from: base, to: base + 86400000 });
    assert.ok(short.warnings.includes('short_span'));
    const empty = await store.runAnalysis('get_noise_hourly_profile', { from: base + 30 * 86400000, to: base + 31 * 86400000 });
    assert.equal(empty.level, 'unknown');
    assert.equal(empty.quietestHour, null);
    assert.ok(empty.warnings.includes('no_frames'));
    // A few hours of data leave most of the day unmeasured, which the profile says.
    const sparse = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
    try {
      for (let hour = 0; hour < 3; hour++) {
        const at = base + hour * 3600000;
        sparse.insertFrame({ receivedAt: at, ts: at, frameId: hour, x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
      }
      const partial = await sparse.runAnalysis('get_noise_hourly_profile', { from: base, to: base + 86400000 });
      assert.equal(partial.missingHours.length, 21);
      assert.ok(partial.warnings.includes('missing_hours'));
    } finally { sparse.close(); }
  } finally { store.close(); }

  const wave = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(wave.enabled, wave.reason);
  try {
    // Four five-second windows: the first two are clean 5 Hz, the last two clip at 2 Hz.
    for (let win = 0; win < 4; win++) {
      const amp = win < 2 ? 1.5 : 6;
      const freq = win < 2 ? 5 : 2;
      for (let i = 0; i < 10; i++) {
        const x = [], y = [], z = [];
        for (let k = 0; k < 25; k++) {
          const t = (i * 25 + k) / 50;
          x.push(amp * Math.sin(2 * Math.PI * freq * t));
          y.push(0.2 * Math.sin(2 * Math.PI * 7 * t));
          z.push(0.3 * Math.sin(2 * Math.PI * 3 * t));
        }
        const at = start + win * 5000 + i * 500;
        wave.insertFrame({ receivedAt: at, ts: at, frameId: win * 10 + i, x, y, z, sensorOnline: true, intensity: 1 });
      }
    }
    const timeline = await wave.runAnalysis('get_signal_quality_timeline', {
      from: start, to: start + 20000, windows: 4, clipLevel: 4,
    });
    assert.equal(timeline.analysed, 4);
    assert.equal(timeline.stepMs, 5000);
    assert.equal(timeline.level, 'warning');
    assert.deepEqual(timeline.entries[0].axes.x.flags, [], 'a clean window carries no flag');
    assert.deepEqual(timeline.entries[3].axes.x.flags, ['clipping']);
    assert.ok(timeline.entries[3].axes.x.clippedPct > 50);
    assert.deepEqual(timeline.flagCounts, [{ flag: 'clipping_x', windows: 2 }]);
    assert.equal(timeline.firstWarning.warnings.join(','), 'clipping_x', 'the first warning is where clipping starts');
    assert.equal(timeline.entries[2].from, new Date(start + 10000).toISOString());
    const relaxed = await wave.runAnalysis('get_signal_quality_timeline', {
      from: start, to: start + 20000, windows: 4, clipLevel: 8,
    });
    assert.equal(relaxed.level, 'ok', 'a clip level above the signal clears every flag');
    assert.deepEqual(relaxed.flagCounts, []);
    const noWave = await wave.runAnalysis('get_signal_quality_timeline', {
      from: start + 600000, to: start + 660000, windows: 3,
    });
    assert.equal(noWave.analysed, 0);
    assert.equal(noWave.level, 'unknown');
    assert.deepEqual(noWave.warnings, ['no_waveform']);

    const trend = await wave.runAnalysis('get_spectral_trend', { from: start, to: start + 20000, windows: 4 });
    assert.equal(trend.analysed, 4);
    assert.equal(trend.axis, 'vector');
    assert.ok(trend.entries[0].peakFrequencyHz > 4.5 && trend.entries[0].peakFrequencyHz < 5.5);
    assert.ok(trend.entries[3].peakFrequencyHz > 1.5 && trend.entries[3].peakFrequencyHz < 2.5);
    assert.ok(trend.centroid.first.centroidHz > 4.5, 'the first window sits near 5 Hz');
    assert.ok(trend.centroid.last.centroidHz < 2.5, 'the last window sits near 2 Hz');
    assert.ok(trend.centroid.changeHz < -2);
    assert.equal(trend.dominantBand.band, '1-5Hz');
    assert.ok(trend.averageBandShares['1-5Hz'] > 0.9);
    assert.deepEqual(trend.warnings, []);
    assert.equal(trend.level, 'ok');
    const yAxis = await wave.runAnalysis('get_spectral_trend', { from: start, to: start + 20000, windows: 2, axis: 'y' });
    assert.ok(yAxis.entries[0].peakFrequencyHz > 6.5 && yAxis.entries[0].peakFrequencyHz < 7.5, 'axis y holds the 7 Hz signal');
    const noSpectrum = await wave.runAnalysis('get_spectral_trend', { from: start + 600000, to: start + 660000, windows: 4 });
    assert.equal(noSpectrum.analysed, 0);
    assert.equal(noSpectrum.level, 'unknown');
    assert.equal(noSpectrum.dominantBand, null);
    assert.equal(noSpectrum.centroid.changeHz, null);
    assert.deepEqual(noSpectrum.warnings, ['no_waveform']);
  } finally { wave.close(); }
}

async function testNoisePdfPresenceAndSimilarity() {
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(store.enabled, store.reason);
  try {
    // Three five-second blocks: two at 5 Hz, one at 2 Hz, all with the same axes.
    const blocks = [[0, 5], [5000, 5], [10000, 2]];
    for (const [offset, freq] of blocks) {
      for (let i = 0; i < 10; i++) {
        const x = [], y = [], z = [];
        for (let k = 0; k < 25; k++) {
          const t = (i * 25 + k) / 50;
          x.push(1.5 * Math.sin(2 * Math.PI * freq * t));
          y.push(0.2 * Math.sin(2 * Math.PI * 7 * t));
          z.push(0.3 * Math.sin(2 * Math.PI * 3 * t));
        }
        const at = start + offset + i * 500;
        store.insertFrame({ receivedAt: at, ts: at, frameId: (offset / 5000) * 10 + i, x, y, z, sensorOnline: true, intensity: 1 });
      }
    }
    // Presence: the last three of six buckets of a 30 s range hold nothing.
    const presence = await store.runAnalysis('get_data_presence_map', { from: start, to: start + 30000, buckets: 6 });
    assert.equal(presence.bucketMs, 5000);
    assert.equal(presence.expectedFrames, 10);
    assert.equal(presence.frames, 30);
    assert.equal(presence.buckets.length, 6);
    assert.equal(presence.buckets[0].framesPct, 100);
    assert.equal(presence.buckets[0].waveformPct, 100);
    assert.deepEqual(presence.buckets.slice(3).map(b => b.empty), [true, true, true]);
    assert.equal(presence.summary.emptyBuckets, 3);
    assert.equal(presence.summary.emptyPct, 50);
    assert.equal(presence.summary.longestEmptyBuckets, 3);
    assert.equal(presence.summary.longestEmptyMs, 15000);
    assert.equal(presence.summary.longestEmptyFrom, new Date(start + 15000).toISOString());
    assert.equal(presence.level, 'warning');
    assert.deepEqual(presence.warnings, ['many_empty_buckets']);
    const uneven = { from: start, to: start + 10001, buckets: 4 };
    const unevenPresence = await store.runAnalysis('get_data_presence_map', uneven);
    const unevenLatency = await store.runAnalysis('get_latency_profile', uneven);
    for (const profile of [unevenPresence, unevenLatency]) {
      assert.equal(profile.frames, 21);
      assert.deepEqual(profile.buckets.map(b => b.frames), [6, 5, 5, 5]);
      assert.deepEqual(profile.buckets.map(b => Date.parse(b.from) - start), [0, 2501, 5001, 7501]);
      assert.equal(Date.parse(profile.buckets.at(-1).to), uneven.to);
    }
    const oneMs = await store.runAnalysis('get_data_presence_map', { from: start, to: start + 1, buckets: 4 });
    assert.equal(oneMs.bucketCount, 1);
    assert.equal(oneMs.buckets[0].frames, 1);
    assert.equal(oneMs.summary.emptyBuckets, 0);
    const noFrames = await store.runAnalysis('get_data_presence_map', { from: start + 600000, to: start + 660001, buckets: 4 });
    assert.equal(noFrames.level, 'unknown');
    assert.deepEqual(noFrames.warnings, ['no_frames']);
    assert.equal(noFrames.summary.longestEmptyMs, 60001);
    // Two frames 30 hours apart in a 40-hour range leave the two middle buckets
    // empty. The drift must follow the bucket numbers (3 buckets apart), not the
    // array positions (1 apart), or the clock looks three times as fast.
    const gapStore = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
    try {
      gapStore.insertFrame({ receivedAt: start, ts: start - 20, frameId: 1, x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
      gapStore.insertFrame({ receivedAt: start + 30 * 3600000, ts: start + 30 * 3600000 - 30, frameId: 2, x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
      const gap = await gapStore.runAnalysis('get_latency_profile', { from: start, to: start + 40 * 3600000, buckets: 4 });
      assert.equal(gap.frames, 2);
      assert.equal(gap.buckets.length, 2, 'empty buckets are left out of the answer');
      assert.ok(gap.driftPerDayMs > 7 && gap.driftPerDayMs < 9, `10 ms over three buckets is ~8 ms/day, got ${gap.driftPerDayMs}`);
    } finally { gapStore.close(); }

    // Spectrum distribution: one value per window per band, so percentiles work.
    const pdf = await store.runAnalysis('get_noise_spectrum_pdf', { from: start, to: start + 15000, windows: 3 });
    assert.equal(pdf.analysed, 3);
    assert.equal(pdf.sampleRateHz, 50);
    assert.equal(pdf.level, 'ok');
    assert.deepEqual(pdf.warnings, []);
    const fiveToTen = pdf.bands.find(b => b.band === '5-10Hz');
    const oneToFive = pdf.bands.find(b => b.band === '1-5Hz');
    assert.ok(fiveToTen.p50 > 0, 'the 5 Hz blocks put energy in the 5-10 Hz band');
    assert.ok(oneToFive.p50 > 0, 'the 2 Hz block puts energy in the 1-5 Hz band');
    assert.ok(fiveToTen.max >= fiveToTen.p99 && fiveToTen.p99 >= fiveToTen.p50);
    assert.ok(oneToFive.spreadP99P50 > fiveToTen.spreadP99P50,
      'the band that only one window fills spreads more than the steady one');
    const pdfEmpty = await store.runAnalysis('get_noise_spectrum_pdf', { from: start + 600000, to: start + 660000, windows: 4 });
    assert.equal(pdfEmpty.analysed, 0);
    assert.equal(pdfEmpty.level, 'unknown');
    assert.deepEqual(pdfEmpty.bands, []);
    assert.deepEqual(pdfEmpty.warnings, ['no_waveform']);

    // Similarity: the two 5 Hz events group together, the 2 Hz one stays alone.
    const ids = store.query({ fromMs: start, toMs: start + 15000, order: 'asc', limit: 100 }).map(f => f.id);
    const ranges = [ids.slice(0, 10), ids.slice(10, 20), ids.slice(20, 30)];
    store.insertEvents(ranges.map((rows, i) => ({
      startAt: start + i * 5000, endAt: start + (i + 1) * 5000,
      firstRowId: rows[0], lastRowId: rows[rows.length - 1],
      detector: 'test', triggeredFrames: 10, maxPga: 1.5, peakAt: start + i * 5000 + 1000,
    })));
    const sim = await store.runAnalysis('get_event_similarity', {});
    assert.equal(sim.eventCount, 3);
    assert.equal(sim.from, null);
    assert.equal(sim.to, null);
    assert.equal(sim.analysed, 3);
    assert.equal(sim.events[0].peakAt, new Date(start + 11000).toISOString(), 'numeric peak times are supported too');
    assert.equal(sim.bandHighHz, 25);
    assert.equal(sim.pairs.length, 1, 'only the two 5 Hz events are alike');
    assert.equal(sim.pairs[0].similarity, 1);
    // Group members are reported in ascending id order, not pair order.
    assert.deepEqual(sim.groups, [{ members: [sim.pairs[0].a, sim.pairs[0].b].sort((x, y) => x - y), size: 2, meanSimilarity: 1 }]);
    assert.equal(sim.ungrouped.length, 1);
    const alone = sim.events.find(e => e.eventId === sim.ungrouped[0]);
    assert.ok(alone.peakFrequencyHz > 1.5 && alone.peakFrequencyHz < 2.5, 'the ungrouped event is the 2 Hz block');
    assert.equal(sim.events.every(e => e.sampleRateHz === 50), true);
    assert.deepEqual(sim.warnings, []);
    const strict = await store.runAnalysis('get_event_similarity', { minSimilarity: 0.999 });
    assert.equal(strict.pairs.length, 1, 'identical shapes stay above a 0.999 threshold');
    const bounded = await store.runAnalysis('get_event_similarity', { from: start, to: start + 10000, limit: 2 });
    assert.equal(bounded.eventCount, 2, 'filter event starts before applying the limit');
    assert.deepEqual(bounded.pairs, sim.pairs, 'an event starting at the exclusive upper bound is left out');
    const later = await store.runAnalysis('get_event_similarity', { from: start + 10000 });
    assert.equal(later.eventCount, 1);
    assert.equal(later.analysed, 1);
    assert.deepEqual(later.events, [alone]);
    assert.deepEqual(later.ungrouped, [alone.eventId]);
    assert.equal(later.level, 'unknown');
    assert.deepEqual(later.warnings, ['too_few_events']);
    const earlier = await store.runAnalysis('get_event_similarity', { to: start + 5000 });
    assert.deepEqual(earlier.events.map(e => e.startAt), [new Date(start).toISOString()]);
  } finally { store.close(); }

  // No stored events at all: an empty answer, not an error.
  const empty = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  try {
    const none = await empty.runAnalysis('get_event_similarity', {});
    assert.equal(none.level, 'unknown');
    assert.deepEqual(none.pairs, []);
    assert.deepEqual(none.warnings, ['no_events']);
  } finally { empty.close(); }
}

async function testOpsTrends() {
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(store.enabled, store.reason);
  try {
    // Receive time runs ahead of device time by 20 ms plus 10 ms per day.
    for (let i = 0; i < 40; i++) {
      const at = start + i * 3600000;
      const lag = 20 + (i / 24) * 10;
      store.insertFrame({ receivedAt: at, ts: at - Math.round(lag), frameId: i,
        x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
    }
    const latency = await store.runAnalysis('get_latency_profile', {
      from: start, to: start + 40 * 3600000, buckets: 4,
    });
    assert.equal(latency.frames, 40);
    assert.equal(latency.medianOffsetMs, 30);
    assert.ok(latency.driftPerDayMs > 9 && latency.driftPerDayMs < 11, `the clock walks ~10 ms/day, got ${latency.driftPerDayMs}`);
    assert.equal(latency.clockAheadFrames, 0);
    assert.deepEqual(latency.warnings, []);
    assert.equal(latency.level, 'ok');
    assert.ok(latency.buckets[0].meanMs < latency.buckets[3].meanMs, 'the offset grows across the buckets');
    assert.ok(latency.buckets[0].p95Ms >= latency.buckets[0].p50Ms);
    const noFrames = await store.runAnalysis('get_latency_profile', {
      from: start + 900 * 3600000, to: start + 940 * 3600000, buckets: 4,
    });
    assert.equal(noFrames.level, 'unknown');
    assert.deepEqual(noFrames.warnings, ['no_frames']);

    // Twenty loud frames every 500 ms with a 2 s cooldown: one alert per four.
    for (let i = 0; i < 20; i++) {
      const at = start + i * 500;
      const pga = i % 2 === 0 ? 10 : 12;
      store.insertFrame({ receivedAt: at, ts: at, frameId: 100 + i, x: [pga], y: [0], z: [0], sensorOnline: true, intensity: 2 });
    }
    const load = await store.runAnalysis('get_alert_load_forecast', {
      from: start, to: start + 10000, threshold: 8, cooldownMs: 2000,
    });
    assert.equal(load.frames, 21, 'the hourly frame and the loud ones are all valid frames');
    assert.equal(load.triggeredFrames, 20);
    assert.equal(load.alerts, 5);
    assert.equal(load.suppressed, 15);
    assert.equal(load.days.length, 1);
    assert.equal(load.days[0].alerts, 5);
    assert.equal(load.days[0].suppressed, 15);
    assert.equal(load.days[0].maxPga, 12);
    assert.equal(load.meanIntervalBetweenAlertsMs, 2000);
    assert.equal(load.medianIntervalBetweenAlertsMs, 2000);
    assert.ok(load.warnings.includes('short_span'), 'a ten-second span cannot forecast a day');
    const quiet = await store.runAnalysis('get_alert_load_forecast', {
      from: start + 400 * 3600000, to: start + 440 * 3600000, threshold: 8,
    });
    assert.equal(quiet.alerts, 0);
    assert.deepEqual(quiet.warnings, ['no_frames']);
    const noCooldown = await store.runAnalysis('get_alert_load_forecast', {
      from: start, to: start + 10000, threshold: 8, cooldownMs: 0,
    });
    assert.equal(noCooldown.alerts, 20, 'with no cooldown every trigger is an alert');
    // A trigger two days later must land in a second day bucket, and the day
    // list has to stay in calendar order for charting.
    store.insertFrame({ receivedAt: start + 2 * 86400000 + 1000, ts: start + 2 * 86400000, frameId: 500, x: [9], y: [0], z: [0], sensorOnline: true, intensity: 2 });
    const multiDay = await store.runAnalysis('get_alert_load_forecast', {
      from: start, to: start + 3 * 86400000, threshold: 8, cooldownMs: 60000,
    });
    assert.equal(multiDay.days.length, 2);
    assert.deepEqual(multiDay.days.map(d => d.date), [...multiDay.days.map(d => d.date)].sort());
    assert.equal(multiDay.days[1].alerts, 1);

    // Three saved candidates over four days: two on the first local day.
    const ids = store.query({ fromMs: start, toMs: start + 10000, order: 'asc', limit: 100 }).map(f => f.id);
    store.insertEvents([
      { startAt: start + 1000, endAt: start + 3000, firstRowId: ids[0], lastRowId: ids[4], detector: 'test', triggeredFrames: 5, maxPga: 10, peakAt: start + 2000 },
      { startAt: start + 6000, endAt: start + 9000, firstRowId: ids[5], lastRowId: ids[9], detector: 'test', triggeredFrames: 4, maxPga: 12, peakAt: start + 7000 },
      { startAt: start + 2 * 86400000 + 5000, endAt: start + 2 * 86400000 + 8000, firstRowId: ids[0], lastRowId: ids[1], detector: 'test', triggeredFrames: 3, maxPga: 9, peakAt: start + 2 * 86400000 + 6000 },
    ]);
    const trend = await store.runAnalysis('get_event_trend', { from: start, to: start + 4 * 86400000 });
    assert.equal(trend.total, 3);
    assert.equal(trend.eventsPerDay, 0.75);
    assert.equal(trend.busiest.count, 2);
    assert.equal(trend.buckets.length, 2);
    assert.equal(trend.buckets[0].count, 2);
    assert.equal(trend.buckets[0].maxPga, 12);
    assert.equal(trend.buckets[0].meanDurationMs, 2500);
    assert.equal(trend.buckets[0].meanTriggeredFrames, 4.5);
    assert.equal(trend.buckets[1].count, 1);
    assert.equal(trend.buckets[1].maxPga, 9);
    assert.deepEqual(trend.warnings, []);
    const weekly = await store.runAnalysis('get_event_trend', { from: start, to: start + 14 * 86400000, interval: 'week' });
    assert.equal(weekly.buckets.length, 1);
    assert.equal(weekly.buckets[0].count, 3, 'a fortnight of events lands in one ISO Monday week');
    assert.equal(weekly.busiest.count, 3);
  } finally { store.close(); }

  const empty = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  try {
    const none = await empty.runAnalysis('get_event_trend', { from: start, to: start + 86400000 });
    assert.equal(none.level, 'unknown');
    assert.equal(none.total, 0);
    assert.deepEqual(none.warnings, ['no_events']);
  } finally { empty.close(); }
}

async function testRecordingRecovery() {
  // Segments: 10 s of frames, a 5 s hole, then 5 s more.
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  try {
    for (let i = 0; i < 20; i++) store.insertFrame(frame(i, 1));
    for (let i = 30; i < 40; i++) store.insertFrame(frame(i, 1));
    const split = await store.runAnalysis('get_recording_segments', { from: start, to: start + 20000, maxGapMs: 1500 });
    assert.equal(split.segments, 2);
    assert.equal(split.frames, 30);
    assert.equal(split.longest.durationMs, 10000);
    assert.equal(split.coveragePct, 75);
    assert.equal(split.level, 'warning');
    assert.deepEqual(split.warnings, ['recording_interrupted']);
    assert.equal(split.segmentList[0].frames, 20, 'the longest segment comes first');
    const merged = await store.runAnalysis('get_recording_segments', { from: start, to: start + 20000, maxGapMs: 6000 });
    assert.equal(merged.segments, 1);
    assert.equal(merged.coveragePct, 100);
    assert.deepEqual(merged.warnings, []);
    // A frame's estimated tail cannot cross the next segment or the range end.
    const clipped = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
    try {
      clipped.insertFrame({ receivedAt: start, ts: start, frameId: 0, x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
      clipped.insertFrame({ receivedAt: start + 600, ts: start + 600, frameId: 1, x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
      const tail = await clipped.runAnalysis('get_recording_segments', { from: start, to: start + 620, frameMs: 1000, maxGapMs: 500 });
      assert.equal(tail.segments, 2);
      assert.equal(tail.segmentList[0].durationMs, 600, 'the first segment stops where the second starts');
      assert.equal(tail.segmentList[1].durationMs, 20, 'the last segment stops at the range end');
      assert.equal(tail.coveragePct, 100);
    } finally { clipped.close(); }
    const emptySeg = await store.runAnalysis('get_recording_segments', { from: start + 900000, to: start + 960000 });
    assert.equal(emptySeg.level, 'unknown');
    assert.equal(emptySeg.longest, null);
    assert.deepEqual(emptySeg.warnings, ['no_frames']);

    // Recovery: an advertised replay range alone proves nothing. A skipped id
    // counts only once a replayed frame for it actually landed in SQLite.
    const landed = (id, recvAt, deviceTs) => store.insertFrame({ receivedAt: recvAt, ts: deviceTs, frameId: id,
      x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
    landed(204, start + 201000, start + 204000);
    landed(205, start + 201500, start + 205000);
    store.writeBatch([
      { gap: { kind: 'missing_ids', atMs: start + 102000, requestedAfter: 99, advertisedRange: null,
        previousFrameId: 99, frameId: 102, firstMissingId: 100, lastMissingId: 101, missingIds: 2,
        replayed: false, afterReconnect: false, endpoint: 0, reconnects: 1, connectedAtMs: start + 1000,
        deviceTs: start + 102000 } },
      { gap: { kind: 'replay_frame', atMs: start + 102500, replayed: true, frameId: 100, deviceTs: start + 100000,
        endpoint: 0, reconnects: 1, connectedAtMs: start + 1000 } },
      { gap: { kind: 'disconnect', atMs: start + 150000, missingIds: 0, replayed: false } },
      { gap: { kind: 'writer_retry', atMs: start + 160000, missingIds: 0, droppedFrames: 1 } },
      { gap: { kind: 'missing_ids', atMs: start + 200000, requestedAfter: 203, advertisedRange: { from: 206, to: 207 },
        previousFrameId: 203, frameId: 206, firstMissingId: 204, lastMissingId: 205, missingIds: 2,
        replayed: false, afterReconnect: true, endpoint: 0, reconnects: 1, connectedAtMs: start + 1000,
        deviceTs: start + 206000 } },
      { gap: { kind: 'replay_frame', atMs: start + 201000, replayed: true, frameId: 204, deviceTs: start + 204000,
        endpoint: 0, reconnects: 1, connectedAtMs: start + 1000 } },
      { gap: { kind: 'replay_frame', atMs: start + 201500, replayed: true, frameId: 205, deviceTs: start + 205000,
        endpoint: 0, reconnects: 1, connectedAtMs: start + 1000 } },
    ]);
    const recovery = await store.runAnalysis('get_data_recovery', { from: start, to: start + 300000 });
    assert.equal(recovery.total, 7);
    assert.equal(recovery.counts.missing_ids, 2);
    assert.equal(recovery.counts.replay_frame, 3);
    assert.equal(recovery.missingIds, 4);
    assert.equal(recovery.recoveredIds, 2, 'only 204 and 205 landed after being skipped');
    assert.equal(recovery.recoveryPct, 50);
    assert.equal(recovery.reconnects, 1);
    assert.equal(recovery.writerRetries, 1);
    assert.equal(recovery.droppedFrames, 1);
    assert.equal(recovery.level, 'warning');
    assert.ok(recovery.warnings.includes('unrecovered_ids'));
    assert.ok(recovery.warnings.includes('frames_dropped'));
    assert.equal(recovery.incidents[0].kind, 'replay_frame', 'newest incident first');
    assert.equal(recovery.incidents[0].advertised, null);
    const noIncidents = await store.runAnalysis('get_data_recovery', { from: start + 900000, to: start + 960000 });
    assert.equal(noIncidents.total, 0);
    assert.deepEqual(noIncidents.warnings, ['no_incidents']);
  } finally { store.close(); }

  // A reboot can reuse frame IDs, so IDs skipped by the previous boot are not
  // recovered by a replay after the change.
  const boot = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  try {
    boot.insertFrame({ receivedAt: start + 500, ts: start + 500, frameId: 6, x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
    boot.writeBatch([
      { gap: { kind: 'missing_ids', atMs: start + 400, previousFrameId: 5, frameId: 7,
        firstMissingId: 6, lastMissingId: 6, missingIds: 1, replayed: false, deviceTs: start + 400 } },
      { gap: { kind: 'boot_change', atMs: start + 450, missingIds: 0 } },
      { gap: { kind: 'replay_frame', atMs: start + 500, replayed: true, frameId: 6, deviceTs: start + 500 } },
    ]);
    const reset = await boot.runAnalysis('get_data_recovery', { from: start, to: start + 10000 });
    assert.equal(reset.missingIds, 1);
    assert.equal(reset.recoveredIds, 0, 'a replay after boot_change cannot recover the old boot');
    assert.equal(reset.recoveryPct, 0);
    assert.ok(reset.warnings.includes('unrecovered_ids'));
  } finally { boot.close(); }

  // Restart impact: status rows come from the minute-rounded writer, so seed
  // them at explicit timestamps with a second connection.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-net-restart-'));
  const file = path.join(dir, 'restart.db');
  const seeded = openStoreSafe({ dbPath: file, retentionDays: 0 });
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(file);
    try {
      const status = raw.prepare('INSERT INTO status_log(ts, uptime_s, heap_free) VALUES (?,?,?)');
      for (let m = 0; m < 30; m++) {
        // Uptime climbs, then drops at minute 10 and minute 20: two restarts.
        const uptimeS = m < 10 ? 100 + m * 60 : m < 20 ? 10 + (m - 10) * 60 : 200 + (m - 20) * 60;
        status.run(start + m * 60000, uptimeS, 1000);
      }
    } finally { raw.close(); }
    for (let i = 0; i < 60; i++) {
      if (i >= 20 && i < 26) continue; // six 30 s frames missing after the first restart
      if (i >= 40 && i < 42) continue; // one minute missing after the second restart, inside the grace
      const at = start + i * 30000;
      seeded.insertFrame({ receivedAt: at, ts: at, frameId: i, x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
    }
    const impact = await seeded.runAnalysis('get_restart_impact', { from: start, to: start + 30 * 60000, graceMs: 60000 });
    assert.equal(impact.statusRows, 30);
    assert.equal(impact.restarts, 2);
    assert.equal(impact.restartsWithDataLoss, 1, 'only the restart before the 3 minute hole lost data');
    assert.equal(impact.longestGapMs, 180000);
    assert.equal(impact.level, 'warning');
    assert.deepEqual(impact.warnings, ['restart_lost_data']);
    assert.equal(impact.restartList[0].fromS, 550, 'newest restart first');
    assert.equal(impact.restartList[0].toS, 200);
    assert.equal(impact.restartList[1].gapMs, 180000);
    const strict = await seeded.runAnalysis('get_restart_impact', { from: start, to: start + 30 * 60000, graceMs: 0 });
    assert.equal(strict.restartsWithDataLoss, 2, 'with no grace every restart is followed by a gap');
    const limited = await seeded.runAnalysis('get_restart_impact', { from: start, to: start + 30 * 60000, limit: 1 });
    assert.equal(limited.restartList.length, 1);
    const noStatus = await seeded.runAnalysis('get_restart_impact', { from: start + 40 * 60000, to: start + 50 * 60000 });
    assert.equal(noStatus.level, 'unknown');
    assert.deepEqual(noStatus.warnings, ['no_status']);
  } finally { seeded.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }

  // A restart whose grace period is still open at observation time is pending,
  // not reported as lost data.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'es-net-pending-'));
  const file2 = path.join(dir2, 'pending.db');
  const pending = openStoreSafe({ dbPath: file2, retentionDays: 0 });
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(file2);
    try {
      const st = raw.prepare('INSERT INTO status_log(ts, uptime_s) VALUES (?,?)');
      st.run(start, 400);
      st.run(start + 60000, 10);
    } finally { raw.close(); }
    const waiting = await pending.runAnalysis('get_restart_impact', { from: start, to: start + 90000, graceMs: 60000 });
    assert.equal(waiting.restarts, 1);
    assert.equal(waiting.restartsPending, 1);
    assert.equal(waiting.restartsWithDataLoss, 0);
    assert.equal(waiting.level, 'unknown', 'nothing can be concluded yet');
    assert.ok(waiting.warnings.includes('restart_observation_pending'));
    assert.equal(waiting.restartList[0].pending, true);
    const expired = await pending.runAnalysis('get_restart_impact', { from: start, to: start + 130000, graceMs: 60000 });
    assert.equal(expired.restartsPending, 0);
    assert.equal(expired.restartsWithDataLoss, 1, 'no frame within the grace period after the deadline');
    assert.equal(expired.level, 'warning');
    assert.ok(expired.warnings.includes('restart_lost_data'));
  } finally { pending.close(); fs.rmSync(dir2, { recursive: true, force: true, maxRetries: 5 }); }
}

async function testPowerNetworkDigest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-net-site-'));
  const file = path.join(dir, 'site.db');
  try {
    const seed = openStoreSafe({ dbPath: file, retentionDays: 0 });
    assert.ok(seed.enabled, seed.reason);
    for (let i = 0; i < 60; i++) {
      const at = start + i * 30000;
      seed.insertFrame({ receivedAt: at, ts: at, frameId: i, x: [i === 30 ? 12 : 1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
    }
    seed.insertFrame(frame(60, 1, { receivedAt: -1, ts: -1 }));
    seed.close();
    // Status rows are written at Date.now(), so history is seeded on a second
    // connection the same way the restart fixtures do it.
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(file);
    const status = raw.prepare('INSERT INTO status_log (ts, uptime_s, rssi, vin, iin) VALUES (?,?,?,?,?)');
    for (let m = 0; m < 180; m++) {
      const at = start + m * 60000;
      const vin = m >= 60 && m < 63 ? 4.2 : 5.0;
      const rssi = m >= 120 && m < 125 ? -88 : -60;
      const uptime = m < 100 ? 100 + m * 60 : 10 + (m - 100) * 60;
      status.run(at, m === 40 ? null : uptime, rssi, vin, 0.18);
    }
    const profileStart = start + 180 * 60000;
    status.run(profileStart, 4810, -88, 4.5, 0.18);
    status.run(profileStart + 60000, 4870, -60, 5.2, 0.19);
    status.run(profileStart + 120000, 4930, -88, 4.5, 0.2);
    status.run(profileStart + 180000, 4990, null, null, 0.22);
    const gap = raw.prepare('INSERT INTO gap_log (at_ms, kind, missing_ids, details) VALUES (?,?,?,?)');
    gap.run(start + 90 * 60000, 'disconnect', 0, JSON.stringify({ reason: 'timeout' }));
    gap.run(start + 91 * 60000, 'stall', 2, JSON.stringify({}));
    gap.run(profileStart + 240000, 'receiver_stopped', 0, '{}');
    const resources = raw.prepare(`UPDATE status_log SET heap_free=?, cpu0=?, cpu1=?, tasks=12,
      gx=?, gy=0, gz=?, leveled=? WHERE ts=?`);
    resources.run(40000, 10, 10, 0, 1, 1, start);
    resources.run(40000, null, 20, 0, 1, null, start + 60000);
    resources.run(16000, 90, null, 1, 1, 0, start + 120000);
    resources.run(12000, 95, 30, 0, 0, 0, start + 180000);
    raw.close();

    const store = openStoreSafe({ dbPath: file, retentionDays: 0 });
    try {
      const range = { from: start, to: start + 180 * 60000 };
      const shortRange = { from: start, to: start + 240000, buckets: 2 };
      const memory = await store.runAnalysis('get_memory_profile', shortRange);
      assert.equal(memory.statusRows, 4);
      assert.equal(memory.declinePct, -65);
      assert.equal(memory.driftPerHourBytes, -780000);
      assert.equal(memory.lowHeapWindows.longestMs, 120000);
      assert.equal(memory.buckets[0].heapAlloc, null);
      assert.deepEqual(memory.warnings, ['low_heap', 'heap_declining']);
      const cpu = await store.runAnalysis('get_cpu_profile', shortRange);
      assert.deepEqual(cpu.meanCpu, { cpu0: 65, cpu1: 20 });
      assert.equal(cpu.busyRows, 2);
      assert.equal(cpu.busiest.peakPct, 95);
      assert.equal(cpu.buckets[0].tasks.mean, 12);
      assert.deepEqual(cpu.warnings, ['cpu_busy', 'cpu_imbalance']);
      const tilt = await store.runAnalysis('get_tilt_profile', shortRange);
      assert.equal(tilt.statusRows, 3);
      assert.equal(tilt.tiltChangeDeg, 45);
      assert.equal(tilt.leveledPct, 50);
      assert.deepEqual(tilt.warnings, ['tilt_shift']);
      const unknown = await store.runAnalysis('get_tilt_profile', { from: start + 60000, to: start + 120000 });
      assert.equal(unknown.leveledPct, null);
      assert.equal(unknown.tiltChangeDeg, null);
      assert.deepEqual(unknown.warnings, []);
      for (const name of ['get_memory_profile', 'get_cpu_profile', 'get_tilt_profile']) {
        const empty = await store.runAnalysis(name, { from: shortRange.to, to: range.to });
        assert.equal(empty.level, 'unknown');
        assert.deepEqual(empty.warnings, ['no_status']);
      }
      const power = await store.runAnalysis('get_power_profile', { ...range, buckets: 6 });
      assert.equal(power.statusRows, 180);
      assert.equal(power.buckets.length, 6);
      assert.deepEqual(power.buckets[0].current, { mean: 0.18, min: 0.18, max: 0.18 });
      assert.equal(power.buckets[2].voltage.min, 4.2, 'the third bucket holds the brownout');
      assert.equal(power.brownouts.count, 1);
      assert.equal(power.brownouts.longestMs, 180000);
      assert.equal(power.brownouts.list[0].min, 4.2);
      assert.equal(power.level, 'warning');
      assert.deepEqual(power.warnings, ['brownout']);
      assert.ok(power.voltageRange.spread < 0.5, 'a brief sag does not make the rail unstable');
      const noBrownout = await store.runAnalysis('get_power_profile', { ...range, buckets: 6, lowVoltage: 4 });
      assert.equal(noBrownout.brownouts.count, 0);
      assert.equal(noBrownout.level, 'ok');
      assert.deepEqual(noBrownout.warnings, []);

      const network = await store.runAnalysis('get_network_profile', { ...range, buckets: 6 });
      assert.equal(network.statusRows, 180);
      assert.equal(network.weakWindows.count, 1);
      assert.equal(network.weakWindows.longestMs, 300000);
      assert.equal(network.weakWindows.list[0].min, -88);
      assert.equal(network.disconnects, 1);
      assert.equal(network.stalls, 1);
      assert.equal(network.level, 'warning');
      assert.deepEqual(network.warnings, ['weak_signal', 'reconnects', 'receiver_stalls']);
      assert.equal(network.buckets[4].rssi.min, -88, 'the fifth bucket holds the weak window');
      const strict = await store.runAnalysis('get_network_profile', { ...range, buckets: 6, weakRssi: -90 });
      assert.equal(strict.weakWindows.count, 0);
      assert.ok(!strict.warnings.includes('weak_signal'));
      assert.ok(strict.warnings.includes('reconnects'));

      const short = { from: profileStart, to: profileStart + 120001, buckets: 3 };
      const shortPower = await store.runAnalysis('get_power_profile', short);
      const shortNetwork = await store.runAnalysis('get_network_profile', short);
      for (const profile of [shortPower, shortNetwork]) {
        assert.deepEqual(profile.buckets.map(b => Date.parse(b.from) - profileStart), [0, 40001, 80001]);
      }
      for (const windows of [shortPower.brownouts, shortNetwork.weakWindows]) {
        assert.equal(windows.count, 2, 'a normal reading separates threshold windows');
        assert.deepEqual(windows.list.map(w => w.durationMs), [60000, 1]);
        assert.equal(windows.list[1].to, new Date(short.to).toISOString());
      }
      const unstable = await store.runAnalysis('get_power_profile', { ...short, lowVoltage: 4 });
      assert.equal(unstable.level, 'warning');
      assert.deepEqual(unstable.warnings, ['unstable_voltage']);
      const currentOnly = await store.runAnalysis('get_power_profile', { from: profileStart + 180000, to: profileStart + 181000 });
      assert.equal(currentOnly.statusRows, 1);
      assert.equal(currentOnly.voltageRange, null);
      assert.deepEqual(currentOnly.buckets[0].current, { mean: 0.22, min: 0.22, max: 0.22 });
      const stop = await store.runAnalysis('get_network_profile', { from: profileStart + 240000, to: profileStart + 241000 });
      assert.equal(stop.receiverStops, 1);
      assert.equal(stop.level, 'warning');
      assert.deepEqual(stop.warnings, ['no_status', 'receiver_stopped']);

      const digest = await store.runAnalysis('get_daily_digest', { ...range, frameMs: 30000 });
      assert.equal(digest.dayCount, 1);
      assert.equal(digest.totals.frames, 60);
      assert.equal(digest.totals.validFrames, 60);
      assert.equal(digest.totals.triggeredFrames, 1);
      assert.equal(digest.totals.restarts, 1, 'the uptime drop at minute 100 counts as a restart');
      assert.equal(digest.totals.gapIncidents, 2);
      assert.equal(digest.totals.missingIds, 2);
      const day = digest.days[0];
      assert.equal(day.date, date, 'use the local day label even when its UTC start was the previous date');
      assert.equal(day.frames, 60);
      assert.equal(day.coveragePct, 16.67, '60 frames against the 360 expected in three hours');
      assert.equal(day.maxPga, 12);
      assert.equal(day.level, 'warning');
      assert.ok(day.warnings.includes('low_coverage'));
      assert.ok(day.warnings.includes('restart'));
      assert.ok(day.warnings.includes('gaps'));
      assert.equal(digest.worstDay.date, day.date);
      assert.equal(digest.level, 'warning');

      const utcDigest = await store.runAnalysis('get_daily_digest', {
        from: start, to: start + 120000, frameMs: 500, utcOffsetMinutes: 0,
      });
      assert.equal(utcDigest.days[0].date, '2024-12-31');
      assert.equal(utcDigest.level, 'warning');
      assert.deepEqual(utcDigest.warnings, ['low_coverage']);
      const epoch = await store.runAnalysis('get_daily_digest', { from: -2, to: 1, utcOffsetMinutes: 0 });
      assert.deepEqual(epoch.days.map(d => [d.date, d.frames]), [['1969-12-31', 1], ['1970-01-01', 0]]);
      await assert.rejects(store.runAnalysis('get_daily_digest', { from: start, to: start + 367 * 86400000 }), /366 local days/);

      const emptyRange = { from: start + 30 * 86400000, to: start + 31 * 86400000 };
      const noPower = await store.runAnalysis('get_power_profile', { ...emptyRange, buckets: 4 });
      assert.equal(noPower.level, 'unknown');
      assert.deepEqual(noPower.warnings, ['no_status']);
      const noNetwork = await store.runAnalysis('get_network_profile', { ...emptyRange, buckets: 4 });
      assert.equal(noNetwork.level, 'unknown');
      assert.deepEqual(noNetwork.warnings, ['no_status']);
      const noDigest = await store.runAnalysis('get_daily_digest', emptyRange);
      assert.equal(noDigest.level, 'unknown');
      assert.deepEqual(noDigest.warnings, ['no_frames']);
    } finally { store.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

async function testThresholdAndUpdate() {
  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(store.enabled, store.reason);
  try {
    for (let i = 0; i < 40; i++) {
      const at = start + i * 500;
      const pga = i % 3 === 0 ? 1 : i % 3 === 1 ? 10 : 20;
      store.insertFrame({ receivedAt: at, ts: at, frameId: i, x: [pga], y: [0], z: [0], sensorOnline: true, intensity: 2 });
    }
    const sweep = await store.runAnalysis('get_threshold_sweep', { from: start, to: start + 20000, thresholds: [5, 15], cooldownMs: 2000 });
    assert.equal(sweep.thresholds.length, 2);
    assert.ok(sweep.thresholds[0].triggeredFrames > sweep.thresholds[1].triggeredFrames, 'lower threshold triggers more frames');
    assert.ok(sweep.thresholds[0].alerts > sweep.thresholds[1].alerts, 'alerts decrease with threshold');
    assert.ok(sweep.thresholds[0].alerts < sweep.thresholds[0].triggeredFrames, 'cooldown suppresses alerts');
    // Drift on a separate store: first half quiet (pga 1), second half louder (pga 4).
    const driftStore = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
    assert.ok(driftStore.enabled, driftStore.reason);
    try {
      for (let i = 0; i < 20; i++) {
        const at = start + i * 500;
        driftStore.insertFrame({ receivedAt: at, ts: at, frameId: i, x: [1], y: [0], z: [0], sensorOnline: true, intensity: 1 });
      }
      for (let i = 0; i < 20; i++) {
        const at = start + 60000 + i * 500;
        driftStore.insertFrame({ receivedAt: at, ts: at, frameId: 1000 + i, x: [4], y: [0], z: [0], sensorOnline: true, intensity: 2 });
      }
      const drift = await driftStore.runAnalysis('get_threshold_drift', { from: start, to: start + 120000, windows: 2, margin: 3, quantile: 0.95 });
      assert.equal(drift.entries.length, 2);
      assert.ok(drift.entries[1].recommended > drift.entries[0].recommended, 'second window recommendation is higher');
      assert.ok(drift.changePct > 0);
    } finally { driftStore.close(); }
    // Empty ranges.
    const emptySweep = await store.runAnalysis('get_threshold_sweep', { from: start + 30 * 86400000, to: start + 30 * 86400000 + 10000, thresholds: [5, 15], cooldownMs: 0 });
    assert.equal(emptySweep.level, 'unknown');
    assert.ok(emptySweep.warnings.includes('no_frames'));
    const emptyDrift = await store.runAnalysis('get_threshold_drift', { from: start + 30 * 86400000, to: start + 30 * 86400000 + 100000, windows: 2 });
    assert.equal(emptyDrift.level, 'unknown');
    assert.ok(emptyDrift.warnings.includes('no_frames'));
    // update_events.
    const inserted = store.insertEvents([
      { startAt: start + 1000, endAt: start + 3000, lastTriggeredAt: start + 2000, firstRowId: 100, lastRowId: 110, detector: 'test-threshold', triggeredFrames: 5, maxPga: 10, peakAt: start + 2000 },
      { startAt: start + 6000, endAt: start + 9000, lastTriggeredAt: start + 7000, firstRowId: 200, lastRowId: 210, detector: 'test-threshold', triggeredFrames: 4, maxPga: 12, peakAt: start + 7000 },
    ]);
    assert.equal(inserted.saved, 2);
    const [victim] = inserted.events;
    const upd = await callEventTool('update_events', store, { eventIds: [victim.eventId, 999999], category: 'earthquake', confidence: 0.9 });
    assert.equal(upd.updated, 1);
    assert.ok(upd.missing.includes(999999));
    const got = store.getEvent({ eventId: victim.eventId });
    assert.equal(got.category, 'earthquake');
    assert.equal(got.confidence, 0.9);
    const cleared = await callEventTool('update_events', store, { eventIds: [victim.eventId], clear: ['category', 'confidence'] });
    assert.equal(cleared.updated, 1);
    const got2 = store.getEvent({ eventId: victim.eventId });
    assert.equal(got2.category, null);
    assert.equal(got2.confidence, null);
    assert.throws(() => callEventTool('update_events', store, { eventIds: [] }), /eventIds/);
    assert.throws(() => callEventTool('update_events', store, { eventIds: [victim.eventId], clear: ['detector'] }), /clear/);
    assert.throws(() => callEventTool('update_events', store, { eventIds: [victim.eventId] }), /nothing to update/);
  } finally { store.close(); }
}

async function testVisualizationData() {
  const wave = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(wave.enabled, wave.reason);
  try {
    for (let win = 0; win < 4; win++) {
      const freq = win < 2 ? 5 : 2;
      for (let i = 0; i < 10; i++) {
        const x = [], y = [], z = [];
        for (let k = 0; k < 25; k++) {
          const t = (i * 25 + k) / 50;
          x.push(1.5 * Math.sin(2 * Math.PI * freq * t));
          y.push(0.2 * Math.sin(2 * Math.PI * 7 * t));
          z.push(0.3 * Math.sin(2 * Math.PI * 3 * t));
        }
        const at = start + win * 5000 + i * 500;
        wave.insertFrame({ receivedAt: at, ts: at, frameId: win * 10 + i, x, y, z, sensorOnline: true, intensity: 1 });
      }
    }
    const spec = await wave.runAnalysis('get_spectrogram', { from: start, to: start + 20000, windows: 4, bins: 10, maxHz: 10 });
    assert.equal(spec.analysed, 4);
    assert.equal(spec.grid.length, 4);
    assert.equal(spec.stepMs, 5000);
    assert.ok(spec.grid[0].bands[5] > spec.grid[2].bands[5], '5 Hz windows must dominate the 5-6 Hz band');
    assert.ok(spec.grid[1].bands[5] > spec.grid[3].bands[5], '5 Hz windows must dominate the 5-6 Hz band');
    assert.ok(spec.grid[2].bands[2] > spec.grid[0].bands[2], '2 Hz windows must dominate the 2-3 Hz band');
    assert.ok(spec.grid[3].bands[2] > spec.grid[1].bands[2], '2 Hz windows must dominate the 2-3 Hz band');
  } finally { wave.close(); }

  // A sample-rate change mid-range rebases every row onto one frequency axis.
  const mixed = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(mixed.enabled, mixed.reason);
  try {
    for (let i = 0; i < 10; i++) {
      const x = [], y = [], z = [];
      for (let k = 0; k < 25; k++) {
        const t = (i * 25 + k) / 50;
        x.push(1.5 * Math.sin(2 * Math.PI * 5 * t));
        y.push(0);
        z.push(0);
      }
      mixed.insertFrame({ receivedAt: start + i * 500, ts: start + i * 500, frameId: i, x, y, z, sensorOnline: true, intensity: 1 });
    }
    for (let i = 0; i < 5; i++) {
      const x = [], y = [], z = [];
      for (let k = 0; k < 50; k++) {
        const t = (i * 50 + k) / 55.5556;
        x.push(1.5 * Math.sin(2 * Math.PI * 5 * t));
        y.push(0);
        z.push(0);
      }
      mixed.insertFrame({ receivedAt: start + 5000 + i * 1000, ts: start + 5000 + i * 1000, frameId: 100 + i, x, y, z, sensorOnline: true, intensity: 1 });
    }
    const mixedSpec = await mixed.runAnalysis('get_spectrogram', { from: start, to: start + 10000, windows: 2, bins: 10 });
    assert.equal(mixedSpec.analysed, 2);
    assert.ok(mixedSpec.warnings.includes('sample_rate_changed'));
    assert.equal(mixedSpec.level, 'warning');
    assert.ok(Number.isFinite(mixedSpec.highHz) && mixedSpec.highHz > 0);
    assert.equal(mixedSpec.grid[0].bands.length, 10);
    assert.equal(mixedSpec.grid[1].bands.length, 10);
  } finally { mixed.close(); }

  const store = openStoreSafe({ dbPath: ':memory:', retentionDays: 0 });
  assert.ok(store.enabled, store.reason);
  try {
    for (let i = 0; i < 10; i++) {
      const at = start + i * 3600000;
      store.insertFrame({ receivedAt: at, ts: at, frameId: i, x: [i + 1], y: [0], z: [0], sensorOnline: true, intensity: i + 1 });
    }
    const hist = await store.runAnalysis('get_pga_histogram', { from: start, to: start + 10 * 3600000 });
    assert.equal(hist.frames, 10);
    assert.equal(hist.bins.length, 20);
    assert.equal(hist.bins.reduce((s, b) => s + b.count, 0), 10);
    assert.ok(Math.abs(hist.bins.reduce((s, b) => s + b.pct, 0) - 100) < 1, 'pct must sum to about 100');
    assert.ok(Math.abs(hist.bins[0].low - 1) < 1e-6);
    assert.ok(Math.abs(hist.bins.at(-1).high - 10) < 1e-6);
    const capped = await store.runAnalysis('get_pga_histogram', { from: start, to: start + 10 * 3600000, maxPga: 5 });
    assert.equal(capped.frames, 5);
    const emptyHist = await store.runAnalysis('get_pga_histogram', { from: start + 30 * 86400000, to: start + 30 * 86400000 + 3600000 });
    assert.equal(emptyHist.frames, 0);
    assert.deepEqual(emptyHist.warnings, ['no_frames']);
    assert.equal(emptyHist.level, 'unknown');

    const heat = await store.runAnalysis('get_activity_heatmap', { from: start, to: start + 2 * 86400000 });
    assert.equal(heat.days.length, 2);
    assert.equal(heat.days[0].hours[0].count, 1);
    assert.equal(heat.days[0].hours[0].maxPga, 1);
    assert.equal(heat.days[0].hours[9].count, 1);
    assert.equal(heat.days[0].hours[9].maxPga, 10);
    assert.equal(heat.days[1].total, 0);
    assert.equal(heat.peak.date, '2025-01-01');
    assert.equal(heat.peak.hour, 0);
    assert.equal(heat.peak.count, 1);
    const emptyHeat = await store.runAnalysis('get_activity_heatmap', { from: start + 30 * 86400000, to: start + 30 * 86400000 + 86400000 });
    assert.equal(emptyHeat.peak, null);
    assert.deepEqual(emptyHeat.warnings, ['no_frames']);
    assert.equal(emptyHeat.level, 'unknown');

    // A zero-PGA range edge must not produce NaN bin boundaries.
    store.insertFrame({ receivedAt: start + 10 * 3600000, ts: start + 10 * 3600000, frameId: 99, x: [0], y: [0], z: [0], sensorOnline: true, intensity: 0 });
    const zeroHist = await store.runAnalysis('get_pga_histogram', { from: start, to: start + 11 * 3600000 });
    assert.equal(zeroHist.min, 0);
    assert.equal(zeroHist.frames, 11);
    assert.equal(zeroHist.bins.reduce((s, b) => s + b.count, 0), 11);
    assert.ok(zeroHist.bins.every(b => Number.isFinite(b.low) && Number.isFinite(b.high)), 'bin edges must stay finite');
    assert.ok(zeroHist.bins[0].count >= 1, 'the zero frame lands in the first bin');
  } finally { store.close(); }
}

if (!isMainThread) {
  globalThis.fetch = () => new Promise(() => {});
  // The receiver has its own fetch. Keep it on a silent local fixture.
  const { createServer } = await import('node:http');
  const endpoint = createServer((req, res) => res.write(': idle\n\n'));
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
  process.argv.push('--url', `http://127.0.0.1:${endpoint.address().port}/events`);
  await import('./server.mjs');
} else {
  assert.deepEqual(ANALYSIS_TOOLS.map(t => t.name), [...analysisNames, ...quakeNames]);
  assert.deepEqual(EVENT_TOOLS.map(t => t.name), ['save_events', 'list_events', 'get_event', 'replay_event', 'export_event', 'export_events', 'update_events', 'prune_events']);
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
  assert.throws(() => analysisOptions('compare_periods', { ...range }), /compareFrom is required/);
  assert.equal(analysisOptions('compare_periods', { ...range, compareFrom: start + 60000 }).compareTo, start + 180000,
  'the second period defaults to the same length as the first');
  assert.deepEqual(ANALYSIS_TOOLS.find(t => t.name === 'compare_periods').inputSchema.required, ['compareFrom']);
  assert.equal(analysisOptions('get_adaptive_threshold', {}).quantile, 0.99);
  assert.equal(analysisOptions('get_adaptive_threshold', {}).margin, 2);
  assert.throws(() => analysisOptions('get_adaptive_threshold', { quantile: 0.5 }), /quantile/);
  assert.throws(() => analysisOptions('get_adaptive_threshold', { quantile: 1 }), /quantile/);
  assert.equal(analysisOptions('get_signal_quality', {}).windowMs, 30000);
  assert.equal(analysisOptions('get_signal_quality', {}).clipLevel, 4);
  assert.equal(analysisOptions('get_signal_quality', {}).maxFlatSamples, 10);
  assert.equal(analysisOptions('get_noise_hourly_profile', {}).days, 7);
  assert.equal(analysisOptions('get_noise_hourly_profile', {}).utcOffsetMinutes, 480);
  assert.throws(() => analysisOptions('get_noise_hourly_profile', { days: 0 }), /Invalid/);
  assert.equal(analysisOptions('get_noise_hourly_profile', {}, 2000000000000).from, 2000000000001 - 7 * 86400000,
  'without from the profile looks back the configured number of days');
  assert.equal(analysisOptions('get_noise_hourly_profile', { from: start, to: start + 1000 }, 2000000000000).from, start);
  assert.equal(analysisOptions('get_signal_quality_timeline', {}).windows, 24);
  assert.throws(() => analysisOptions('get_signal_quality_timeline', { windows: 1 }), /Invalid/);
  assert.throws(() => analysisOptions('get_signal_quality_timeline', { windows: 97 }), /Invalid/);
  assert.equal(analysisOptions('get_spectral_trend', {}).windows, 24);
  assert.equal(analysisOptions('get_spectral_trend', {}).axis, 'vector');
  assert.equal(analysisOptions('get_noise_spectrum_pdf', {}).windows, 48);
  assert.throws(() => analysisOptions('get_noise_spectrum_pdf', { windows: 1 }), /Invalid/);
  assert.equal(analysisOptions('get_data_presence_map', {}).buckets, 60);
  assert.throws(() => analysisOptions('get_data_presence_map', { buckets: 1 }), /Invalid/);
  assert.equal(analysisOptions('get_event_similarity', {}).limit, 10);
  assert.equal(analysisOptions('get_event_similarity', {}).bins, 8);
  assert.equal(analysisOptions('get_event_similarity', {}).minSimilarity, 0.9);
  assert.throws(() => analysisOptions('get_event_similarity', { minSimilarity: 0 }), /Invalid/);
  assert.equal(analysisOptions('get_latency_profile', {}).buckets, 48);
  assert.throws(() => analysisOptions('get_latency_profile', { buckets: 1 }), /Invalid/);
  assert.equal(analysisOptions('get_alert_load_forecast', {}).cooldownMs, 30000);
  assert.throws(() => analysisOptions('get_alert_load_forecast', { cooldownMs: -1 }), /Invalid/);
  assert.equal(analysisOptions('get_event_trend', {}).interval, 'day');
  assert.throws(() => analysisOptions('get_event_trend', { interval: 'hour' }), /Invalid/);
  assert.equal(analysisOptions('get_recording_segments', {}).maxGapMs, 1500);
  assert.equal(analysisOptions('get_recording_segments', {}).limit, 20);
  assert.throws(() => analysisOptions('get_recording_segments', { maxGapMs: 100 }), /Invalid/);
  assert.equal(analysisOptions('get_data_recovery', {}).limit, 20);
  assert.throws(() => analysisOptions('get_data_recovery', { limit: 0 }), /Invalid/);
  assert.equal(analysisOptions('get_restart_impact', {}).graceMs, 60000);
  assert.equal(analysisOptions('get_restart_impact', {}).limit, 20);
  assert.throws(() => analysisOptions('get_restart_impact', { graceMs: -1 }), /Invalid/);
  assert.equal(analysisOptions('get_power_profile', {}).buckets, 48);
  assert.equal(analysisOptions('get_power_profile', {}).lowVoltage, 4.5);
  assert.throws(() => analysisOptions('get_power_profile', { buckets: 1 }), /Invalid/);
  assert.throws(() => analysisOptions('get_power_profile', { lowVoltage: 0 }), /Invalid/);
  assert.equal(analysisOptions('get_network_profile', {}).weakRssi, -80);
  assert.throws(() => analysisOptions('get_network_profile', { weakRssi: 5 }), /Invalid/);
  assert.equal(analysisOptions('get_daily_digest', {}).utcOffsetMinutes, 480);
  assert.equal(analysisOptions('get_daily_digest', {}).threshold, 8);
  assert.equal(analysisOptions('get_memory_profile', {}).buckets, 48);
  assert.equal(analysisOptions('get_memory_profile', {}).lowHeapBytes, 16384);
  assert.throws(() => analysisOptions('get_memory_profile', { lowHeapBytes: 0 }), /Invalid/);
  assert.equal(analysisOptions('get_cpu_profile', {}).busyPct, 90);
  assert.throws(() => analysisOptions('get_cpu_profile', { busyPct: 101 }), /Invalid/);
  assert.equal(analysisOptions('get_tilt_profile', {}).tiltLimitDeg, 5);
  assert.throws(() => analysisOptions('get_tilt_profile', { tiltLimitDeg: 0 }), /Invalid/);
  assert.equal(analysisOptions('get_daily_report', {}, start + 1000).from, start);
  assert.equal(analysisOptions('get_event_catalog_summary', {}).by, 'category');
  assert.throws(() => analysisOptions('get_event_catalog_summary', { by: 'detector' }), /Invalid/);
  assert.equal(analysisOptions('get_event_duplicates', {}).limit, 10);
  assert.throws(() => analysisOptions('get_event_duplicates', { limit: 51 }), /Invalid/);
  assert.equal(analysisOptions('get_event_category_trend', {}).interval, 'day');
  assert.equal(analysisOptions('get_event_category_trend', {}).utcOffsetMinutes, 480);
  assert.throws(() => analysisOptions('get_event_category_trend', { interval: 'hour' }), /Invalid/);
  assert.equal(analysisOptions('get_retention_impact', {}, 2000000000000).cutoffMs, 2000000000000 - 7 * 86400000);
  assert.equal(analysisOptions('get_retention_impact', { keepDays: 1 }, 2000000000000).cutoffMs, 2000000000000 - 86400000);
  assert.equal(analysisOptions('get_retention_impact', { before: start, keepDays: 30 }, 2000000000000).cutoffMs, start, 'before wins over keepDays');
  assert.throws(() => analysisOptions('get_retention_impact', { keepDays: 0 }), /Invalid|positive/);
  assert.throws(() => analysisOptions('get_retention_impact', { keepDays: -1 }), /Invalid|positive/);
  assert.throws(() => analysisOptions('get_retention_impact', { before: 'not-a-date' }), /Invalid/);
  assert.equal(analysisOptions('get_event_review_queue', { from: start, to: start + 1000 }).minConfidence, 0.5);
  assert.equal(analysisOptions('get_event_review_queue', { from: start, to: start + 1000 }).limit, 20);
  assert.throws(() => analysisOptions('get_event_review_queue', { from: start, to: start + 1000, minConfidence: 1.5 }), /minConfidence/);
  assert.throws(() => analysisOptions('get_event_review_queue', { from: start, to: start + 1000, limit: 201 }), /Invalid/);
  assert.deepEqual(analysisOptions('get_threshold_sweep', { from: start, to: start + 1000 }).thresholds, [2, 4, 8, 16]);
  assert.throws(() => analysisOptions('get_threshold_sweep', { thresholds: [] }), /thresholds/);
  assert.throws(() => analysisOptions('get_threshold_sweep', { thresholds: [0] }), /thresholds/);
  assert.throws(() => analysisOptions('get_threshold_sweep', { thresholds: Array(13).fill(1) }), /thresholds/);
  assert.equal(analysisOptions('get_threshold_drift', { from: start, to: start + 1000 }).windows, 12);
  assert.equal(analysisOptions('get_threshold_drift', { from: start, to: start + 1000 }).quantile, 0.99);
  assert.equal(analysisOptions('get_threshold_drift', { from: start, to: start + 1000 }).margin, 2);
  assert.throws(() => analysisOptions('get_threshold_drift', { windows: 1 }), /Invalid/);
  assert.equal(analysisOptions('get_spectrogram', { from: start, to: start + 1000 }).windows, 24);
  assert.equal(analysisOptions('get_spectrogram', { from: start, to: start + 1000 }).bins, 16);
  assert.equal(analysisOptions('get_spectrogram', { from: start, to: start + 1000 }).axis, 'vector');
  assert.throws(() => analysisOptions('get_spectrogram', { windows: 1 }), /Invalid/);
  assert.throws(() => analysisOptions('get_spectrogram', { axis: 'foo' }), /Invalid/);
  assert.equal(analysisOptions('get_pga_histogram', { from: start, to: start + 1000 }).bins, 20);
  assert.throws(() => analysisOptions('get_pga_histogram', { bins: 2 }), /Invalid/);
  assert.equal(analysisOptions('get_activity_heatmap', { from: start, to: start + 1000 }).utcOffsetMinutes, 480);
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
      testEarthquakeMatching();
      testWaveformAndPolarization();
      await testPeriodsAndThresholds();
      await testLongTermTrends();
      await testNoisePdfPresenceAndSimilarity();
      await testOpsTrends();
      await testRecordingRecovery();
      await testPowerNetworkDigest();
      await testEventCatalog();
      await testRetentionAndExport();
      await testThresholdAndUpdate();
      await testVisualizationData();
      testCapacity();
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
  } else console.log('SKIP analysis SQLite tests (node:sqlite unavailable)');
  console.log('OK analysis and MCP tests');
}
