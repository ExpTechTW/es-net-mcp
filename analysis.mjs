// Read-only analysis over existing frame summaries and numeric status records.
import fs from 'node:fs';
import path from 'node:path';
import { intensityBucket } from './decode.mjs';

const DAY = 86400000;
const MAX_EVENT_MS = 600000;
const iso = ms => ms == null ? null : new Date(ms).toISOString();
const integer = (minimum, maximum, value, description) => ({ type: 'integer', minimum, maximum, default: value, description });
const time = description => ({ type: ['string', 'integer'], description });
const range = {
  from: time('Inclusive receive time, ISO with zone or epoch ms. Defaults to 24 hours before to.'),
  to: time('Exclusive receive time, ISO with zone or epoch ms. Defaults to now.'),
};
const cadence = { frameMs: integer(1, 60000, 500, 'Expected frame interval in ms for gap and coverage estimates.') };
const trigger = {
  method: { type: 'string', enum: ['pga', 'sta_lta'], default: 'pga', description: 'Fixed PGA or short/long mean energy ratio.' },
  threshold: { type: 'number', exclusiveMinimum: 0, default: 8, description: 'PGA threshold in stored XYZ vector units for pga mode and summary counts.' },
  ratio: { type: 'number', exclusiveMinimum: 0, default: 3, description: 'Trigger ratio for sta_lta mode.' },
  staFrames: integer(1, 1000, 2, 'Short energy window in frames.'),
  ltaFrames: integer(2, 10000, 60, 'Long energy window in frames, includes the short window.'),
  mergeGapMs: integer(0, 60000, 2000, 'Maximum quiet time between triggers in an event.'),
  minFrames: integer(1, 10000, 1, 'Minimum triggered frames per event.'),
  limit: integer(1, 500, 20, 'Number of strongest events to return.'),
};
function tool(name, description, properties, required) {
  return { name, description: `${description} Requires local SQLite history.`,
    inputSchema: { type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false } };
}
export const ANALYSIS_TOOLS = [
  tool('get_history_stats', 'Frame/sample counts, PGA statistics and percentiles, peak time, intensity distribution and coverage.', {
    ...range, ...cadence, threshold: trigger.threshold,
  }),
  tool('get_history_trend', 'Aggregate nonempty receive-time buckets aligned to from. At most 2000 intervals.', {
    ...range, interval: { type: 'string', enum: ['minute', 'hour', 'day'], default: 'hour' },
  }),
  tool('query_status_history', 'Numeric minute-level uptime, heap, RSSI, CPU, power and task history.', {
    ...range, limit: integer(1, 2000, 100, 'Rows per page.'), offset: integer(0, 10000000, 0, 'Rows to skip.'),
    order: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
  }),
  tool('check_data_quality', 'Check adjacent frame IDs, gaps, clock anomalies, sample rate, sensor errors and estimated coverage.', { ...range, ...cadence }),
  tool('get_health_report', 'Historical device health based on status, sensor errors and data gaps. Also returns structured dataGaps and sequenceAnomaly objects (metrics plus a boolean) so health alerts can watch those two warnings.', { ...range, ...cadence }),
  tool('get_noise_baseline', 'Estimate typical vector RMS and PGA percentiles from valid frames, optionally excluding large peaks.', {
    ...range, maxPga: { type: 'number', exclusiveMinimum: 0, description: 'Exclude frames with PGA above this value.' },
  }),
  tool('detect_events', 'Find vibration candidates by PGA or STA/LTA and merge nearby triggers. Does not confirm earthquakes.', { ...range, ...cadence, ...trigger }),
  tool('get_spectrum', 'One-sided power spectral density of the stored waveform, so dominant vibration frequencies can be compared between periods.', {
    ...range, ...cadence,
    windowMs: integer(1000, 600000, 10000, 'Length of the waveform window to analyse, from the start of the range.'),
    axis: { type: 'string', enum: ['vector', 'x', 'y', 'z'], default: 'vector', description: 'vector sums the three axis spectra.' },
    bins: integer(8, 2048, 128, 'Number of output frequency bins after rebinning.'),
  }),
  tool('get_band_energy', 'Share of the waveform spectrum inside one frequency band, useful to separate traffic or machine noise from broadband shaking.', {
    ...range, ...cadence,
    windowMs: integer(1000, 600000, 10000, 'Length of the waveform window to analyse, from the start of the range.'),
    lowFreq: { type: 'number', minimum: 0, default: 1, description: 'Inclusive lower band edge in Hz.' },
    highFreq: { type: 'number', minimum: 0, default: 10, description: 'Exclusive upper band edge in Hz.' },
    axis: { type: 'string', enum: ['vector', 'x', 'y', 'z'], default: 'vector', description: 'vector sums the three axis spectra.' },
  }),
  tool('get_event_detail', 'Deep-dive one candidate event window: per-axis waveform extremes and RMS, frame continuity and the dominant frequencies.', {
    ...range, ...cadence,
    windowMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Waveform length from from. Defaults to ten minutes, the longest span analysed in one call.' },
    axis: { type: 'string', enum: ['vector', 'x', 'y', 'z'], default: 'vector', description: 'vector sums the three axis spectra.' },
    bins: integer(8, 2048, 128, 'Number of output frequency bins after rebinning.'),
  }),
  tool('get_event_comparison', 'Compare two windows side by side: PGA, per-axis RMS and the share of spectral energy in fixed frequency bands.', {
    ...range, ...cadence,
    compareFrom: time('Inclusive receive time of the second window. Required.'),
    compareTo: time('Exclusive receive time of the second window. Defaults to compareFrom plus the first window length.'),
    windowMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Waveform length per window. Defaults to ten minutes, the longest span analysed in one call.' },
    axis: { type: 'string', enum: ['vector', 'x', 'y', 'z'], default: 'vector', description: 'vector sums the three axis spectra.' },
  }, ['compareFrom']),
  tool('get_storage_forecast', 'Project database growth from the recent frame rate: bytes per day, when pruning reaches steady state, and how long the disk lasts.', {
    ...range,
    days: integer(1, 365, 7, 'Lookback window in days used to measure the current growth rate.'),
    horizonDays: integer(1, 3650, 90, 'How far ahead to project.'),
  }),
  tool('get_sensor_uptime_analysis', 'Availability of the device and its data over a range: status minute coverage, frame coverage, restarts and outage windows.', {
    ...range,
    limit: integer(1, 200, 20, 'Maximum restarts and outages to list.'),
  }),
  tool('get_waveform_summary', 'Chart-ready waveform envelope: per-bucket min, max and RMS for each axis, so a long window can be plotted without transferring every stored sample.', {
    ...range, ...cadence,
    windowMs: integer(1000, 600000, 60000, 'Length of the waveform window to summarise, from the start of the range.'),
    buckets: integer(10, 1000, 120, 'Number of equal time buckets in the envelope.'),
  }),
  tool('get_polarization', 'Three-axis spectral polarization of the waveform: rectilinearity, planarity and the azimuth/incidence of the dominant motion per frequency band.', {
    ...range, ...cadence,
    windowMs: integer(1000, 600000, 10000, 'Length of the waveform window to analyse, from the start of the range.'),
    bins: integer(4, 128, 16, 'Number of analysed frequency bands.'),
  }),
  tool('compare_periods', 'Compare two periods of history: frames, samples, PGA and vector RMS percentiles and trigger counts, plus how much the second period changed relative to the first.', {
    ...range, ...cadence, threshold: trigger.threshold,
    compareFrom: time('Inclusive receive time of the second period. Required.'),
    compareTo: time('Exclusive receive time of the second period. Defaults to compareFrom plus the length of the first period.'),
    maxPga: { type: 'number', exclusiveMinimum: 0, description: 'Exclude frames with PGA above this value from both periods, to compare background noise only.' },
    includeCoverage: { type: 'boolean', default: false, description: 'Also scan every frame of both periods for coverage and gaps; slower on long ranges.' },
  }, ['compareFrom']),
  tool('get_adaptive_threshold', 'Suggest an alert threshold from the measured background: PGA and vector RMS quantiles over the range, a margin above the noise, and how many frames the suggestion would trigger.', {
    ...range, ...cadence,
    quantile: { type: 'number', exclusiveMinimum: 0.5, default: 0.99, description: 'Background quantile used as the base level; must be above 0.5 and below 1.' },
    margin: { type: 'number', exclusiveMinimum: 0, default: 2, description: 'Multiplier applied to the quantile to leave headroom above the measured noise.' },
    maxPga: { type: 'number', exclusiveMinimum: 0, description: 'Exclude frames with PGA above this value, so one large event does not define the background.' },
    minThreshold: { type: 'number', exclusiveMinimum: 0, description: 'Floor for the recommendation, for example the intensity level that must raise an alert.' },
    currentThreshold: { type: 'number', exclusiveMinimum: 0, description: 'Existing threshold to compare against the measurement.' },
  }),
  tool('get_signal_quality', 'Waveform-level sensor check: per-axis DC level, drift, clipping and flatline runs, so a stuck, saturated or slowly drifting sensor is visible even while frames keep arriving.', {
    ...range, ...cadence,
    windowMs: integer(1000, 600000, 30000, 'Length of the waveform window to inspect, from the start of the range.'),
    clipLevel: { type: 'number', exclusiveMinimum: 0, default: 4, description: 'Absolute sample value counted as clipped.' },
    maxFlatSamples: integer(2, 10000, 10, 'Identical consecutive samples per axis that count as a flatline run.'),
  }),
  tool('get_noise_hourly_profile', 'Background vibration by hour of day across several days: per-hour PGA quantiles and frame counts, so quiet hours, diurnal traffic noise and quiet-morning patterns become visible.', {
    ...range, ...cadence,
    days: integer(1, 365, 7, 'Lookback in days used when from is omitted, so each hour of day collects several samples.'),
    utcOffsetMinutes: integer(-720, 840, 480, 'Fixed UTC offset in minutes for the local hour of day, default Taiwan UTC+8.'),
  }),
  tool('get_signal_quality_timeline', 'Per-window sensor quality over a range: the range is split into equal windows and each one reports its own quality flags, so the moment a sensor starts clipping, flatlining or drifting is visible.', {
    ...range, ...cadence,
    windows: integer(2, 96, 24, 'Number of equal windows the range is split into; each window reads its own waveform.'),
    clipLevel: { type: 'number', exclusiveMinimum: 0, default: 4, description: 'Absolute sample value counted as clipped.' },
    maxFlatSamples: integer(2, 10000, 10, 'Identical consecutive samples per axis that count as a flatline run.'),
  }),
  tool('get_spectral_trend', 'How the frequency content moves across a range: per-window dominant frequency, spectral centroid and band energy shares, plus how far the centroid drifted per hour.', {
    ...range, ...cadence,
    windows: integer(2, 96, 24, 'Number of equal windows the range is split into; each window runs its own FFT.'),
    axis: { type: 'string', enum: ['vector', 'x', 'y', 'z'], default: 'vector', description: 'vector sums the three axis spectra.' },
  }),
  tool('get_noise_spectrum_pdf', 'Distribution of the background level per frequency band: for each band the p50/p90/p99 and the spread across the range, so a band that is occasionally loud stands out from one that is always loud.', {
    ...range, ...cadence,
    windows: integer(2, 192, 48, 'Number of equal windows averaged; each window contributes one value per band.'),
    axis: { type: 'string', enum: ['vector', 'x', 'y', 'z'], default: 'vector', description: 'vector sums the three axis spectra.' },
  }),
  tool('get_data_presence_map', 'Chart-ready presence map: the range is split into equal buckets and each bucket reports how many frames it holds against the expected count, how many carry waveform, and which buckets are empty.', {
    ...range, ...cadence,
    buckets: integer(2, 2000, 60, 'Number of equal buckets the range is split into.'),
  }),
  tool('get_event_similarity', 'Compare stored event candidates with each other by spectral shape: per-event band shares, pairwise cosine similarity and groups of events that look alike.', {
    from: time('Inclusive event start time. Omit for no lower bound.'),
    to: time('Exclusive event start time. Omit for no upper bound.'),
    ...cadence,
    limit: integer(2, 20, 10, 'How many of the most recent stored events to compare.'),
    bins: integer(4, 32, 8, 'Number of equal frequency bands used for the comparison.'),
    minSimilarity: { type: 'number', exclusiveMinimum: 0, default: 0.9, description: 'Cosine similarity at or above which two events count as alike.' },
  }),
  tool('get_latency_profile', 'Device clock offset and transport delay over the range: per-bucket mean/p50/p95/max of receive time minus device time, plus the drift of that offset per day.', {
    ...range, ...cadence,
    buckets: integer(2, 500, 48, 'Number of equal buckets the range is split into.'),
  }),
  tool('get_alert_load_forecast', 'How many alerts a threshold would have raised over the range once the cooldown is applied: triggered frames, alerts, suppressed repeats and a per-day breakdown.', {
    ...range, ...cadence, threshold: trigger.threshold,
    cooldownMs: integer(0, 3600000, 30000, 'Quiet time after an alert during which further triggers count as suppressed.'),
    utcOffsetMinutes: integer(-720, 840, 480, 'Fixed UTC offset for the per-day breakdown, default Taiwan UTC+8.'),
  }),
  tool('get_event_trend', 'Stored event candidates over time: how many per local day or week, with peak PGA, mean duration and mean triggered frames per bucket.', {
    ...range,
    interval: { type: 'string', enum: ['day', 'week'], default: 'day' },
    utcOffsetMinutes: integer(-720, 840, 480, 'Fixed UTC offset for day and week boundaries, default Taiwan UTC+8.'),
  }),
  tool('get_recording_segments', 'Contiguous recording segments: runs of valid frames with no gap longer than the allowed interval, plus the longest run and how much of the range it covers.', {
    ...range, ...cadence,
    maxGapMs: integer(500, 86400000, 1500, 'A gap longer than this ends one recording segment and starts the next.'),
    limit: integer(1, 500, 20, 'Maximum segments to return, longest first.'),
  }),
  tool('get_data_recovery', 'Aggregate recorded gap diagnostics and verify previously skipped frame IDs against replayed frames stored in SQLite.', {
    ...range,
    limit: integer(1, 500, 20, 'Maximum individual incidents to list, most recent first.'),
  }),
  tool('get_restart_impact', 'Detect uptime drops in the status history and check when valid frames resumed, or whether observation ended before the grace period expired.', {
    ...range,
    graceMs: integer(0, 3600000, 60000, 'Maximum wait for the next valid frame before reporting a gap.'),
    limit: integer(1, 200, 20, 'Maximum restarts to return, newest first.'),
  }),
  tool('get_power_profile', 'Supply voltage and current over the range: per-bucket mean/min/max, brownout windows at or below lowVoltage, and how stable the rail was.', {
    ...range,
    buckets: integer(2, 500, 48, 'Number of equal buckets the range is split into.'),
    lowVoltage: { type: 'number', exclusiveMinimum: 0, default: 4.5, description: 'Voltage at or below which a status row counts as a brownout, in the units the device reports.' },
    limit: integer(1, 200, 20, 'Maximum brownout windows to list, longest first.'),
  }),
  tool('get_network_profile', 'WiFi signal quality over the range: per-bucket RSSI mean/p50/p95, weak-signal windows, and the disconnect or stall diagnostics recorded by the receiver.', {
    ...range,
    buckets: integer(2, 500, 48, 'Number of equal buckets the range is split into.'),
    weakRssi: integer(-120, 0, -80, 'RSSI at or below this value counts as a weak signal, in dBm.'),
    limit: integer(1, 200, 20, 'Maximum weak-signal windows to list, longest first.'),
  }),
  tool('get_daily_digest', 'One row per local day: frames, valid frames and coverage, peak PGA, triggers, saved events, restarts and recorded gaps. At most 366 local days.', {
    ...range, ...cadence, threshold: trigger.threshold,
    utcOffsetMinutes: integer(-720, 840, 480, 'Fixed UTC offset for the day boundaries, default Taiwan UTC+8.'),
  }),
  tool('get_memory_profile', 'Heap usage history: per-bucket free/allocated heap, lowest heap seen, free-block balance, low-heap windows and how fast free heap is drifting.', {
    ...range,
    buckets: integer(2, 500, 48, 'Number of equal buckets the range is split into.'),
    lowHeapBytes: integer(1, 100000000, 16384, 'Heap free at or below this many bytes counts as low.'),
    limit: integer(1, 200, 20, 'Maximum low-heap windows to list, longest first.'),
  }),
  tool('get_cpu_profile', 'CPU usage and task counts from the status history: per-bucket mean/max of both cores, busy rows and the load imbalance between cores.', {
    ...range,
    buckets: integer(2, 500, 48, 'Number of equal buckets the range is split into.'),
    busyPct: integer(1, 100, 90, 'CPU at or above this percent counts as busy.'),
  }),
  tool('get_tilt_profile', 'Sensor attitude from the status gravity vector: per-bucket tilt angle, leveled share, and how much the tilt changed across the range.', {
    ...range,
    buckets: integer(2, 500, 48, 'Number of equal buckets the range is split into.'),
    tiltLimitDeg: { type: 'number', exclusiveMinimum: 0, default: 5, description: 'Tilt change or spread above this many degrees counts as a tilt shift.' },
  }),
  tool('get_event_catalog_summary', 'Aggregate stored events by category or source: per-group count, mean confidence, max PGA, mean duration and mean triggered frames, with unlabeled events grouped as uncategorized.', {
    ...range,
    by: { type: 'string', enum: ['category', 'source'], default: 'category', description: 'Event attribute to group stored events by.' },
  }),
  tool('get_event_duplicates', 'Find pairs of stored events whose first/last frame-row ranges overlap, indicating the same vibration saved under different detector settings.', {
    ...range,
    limit: integer(1, 50, 10, 'Maximum overlapping pairs to return.'),
  }),
  tool('get_event_category_trend', 'Stored events per local day or week broken down by category, so how the mix of event types changes over time is visible.', {
    ...range,
    interval: { type: 'string', enum: ['day', 'week'], default: 'day' },
    utcOffsetMinutes: integer(-720, 840, 480, 'Fixed UTC offset for day and week boundaries, default Taiwan UTC+8.'),
  }),
  tool('get_retention_impact', 'Estimate what a retention cutoff would prune: frames, status, gap records and saved events below the cutoff, and which later events would lose waveform frames. Use before to state the cutoff directly, or keepDays to derive it from now; before wins when both are given.', {
    before: time('Cutoff time, ISO with zone or epoch ms. Events and frames at or after this are retained.'),
    keepDays: { type: 'number', exclusiveMinimum: 0, description: 'Derive the cutoff as now minus keepDays days. Defaults to 7 when neither before nor keepDays is given.' },
  }),
  tool('get_event_review_queue', 'List stored events needing manual review: uncategorized, no source, low or missing confidence, or overlapping another event\'s frame rows.', {
    ...range,
    minConfidence: { type: 'number', minimum: 0, maximum: 1, default: 0.5, description: 'Confidence below this counts as low; missing confidence also counts.' },
    limit: integer(1, 200, 20, 'Maximum queue entries to return.'),
  }),
  tool('get_threshold_sweep', 'Compare alert load across multiple thresholds in one scan: triggered frames, alerts after cooldown, suppressed repeats and alert rate per threshold.', {
    ...range, ...cadence,
    thresholds: { type: 'array', description: 'Thresholds to evaluate. Defaults to 2, 4, 8, 16.' },
    cooldownMs: integer(0, 3600000, 30000, 'Quiet time after an alert during which further triggers count as suppressed.'),
    utcOffsetMinutes: integer(-720, 840, 480, 'Fixed UTC offset for the per-day breakdown, default Taiwan UTC+8.'),
  }),
  tool('get_threshold_drift', 'Track how the adaptive threshold recommendation drifts across equal windows of the range.', {
    ...range, ...cadence,
    windows: integer(2, 96, 12, 'Number of equal windows the range is split into.'),
    quantile: { type: 'number', exclusiveMinimum: 0.5, default: 0.99, description: 'Background quantile used as the base level; must be above 0.5 and below 1.' },
    margin: { type: 'number', exclusiveMinimum: 0, default: 2, description: 'Multiplier applied to the quantile to leave headroom above the measured noise.' },
    maxPga: { type: 'number', exclusiveMinimum: 0, description: 'Exclude frames with PGA above this value, so one large event does not define the background.' },
  }),
  tool('get_spectrogram', 'Per-window spectrum energy grid (spectrogram / waterfall data): each equal window contributes one row of absolute energy per equal frequency band.', {
    ...range, ...cadence,
    windows: integer(2, 96, 24, 'Number of equal time windows the range is split into.'),
    bins: integer(4, 64, 16, 'Number of equal frequency bands from 0 Hz up to highHz.'),
    axis: { type: 'string', enum: ['vector', 'x', 'y', 'z'], default: 'vector', description: 'vector sums the three axis spectra.' },
    maxHz: { type: 'number', exclusiveMinimum: 0, description: 'Highest frequency in Hz; defaults to min(25, Nyquist).' },
  }),
  tool('get_pga_histogram', 'Logarithmically-spaced histogram of frame PGA values in the range.', {
    ...range,
    bins: integer(4, 64, 20, 'Number of bands.'),
    maxPga: { type: 'number', exclusiveMinimum: 0, description: 'Exclude frames with PGA above this value.' },
  }),
  tool('get_activity_heatmap', 'Day-by-hour activity heatmap: frames and peak PGA per local day and hour of day.', {
    ...range,
    utcOffsetMinutes: integer(-720, 840, 480, 'Fixed UTC offset for the day and hour boundaries, default Taiwan UTC+8.'),
  }),
  tool('get_daily_report', 'Local calendar day summary of vibration, quality, baseline, health and event candidates. Today stops at now.', {
    date: { type: 'string', description: 'YYYY-MM-DD, defaults to today.' },
    utcOffsetMinutes: integer(-720, 840, 480, 'Fixed UTC offset in minutes, default Taiwan UTC+8.'),
    ...cadence, ...trigger,
  }),
  tool('match_earthquakes', 'Compare detected vibration candidates with earthquake reports the caller supplies (origin time, magnitude, optional epicentre). Reports travel as arguments, so this works offline and with any source. A match means the timing is consistent, not that the earthquake is confirmed.', {
    ...range, ...cadence, ...trigger,
    reports: {
      type: 'array',
      description: 'Reports: [{id?,time,magnitude?,lat?,lon?,depthKm?,place?,source?}]. time is the origin time (ISO with zone or epoch ms).',
    },
    toleranceMs: integer(1000, 3600000, 120000, 'Maximum absolute difference between the predicted and the detected start, in ms.'),
    stationLat: { type: 'number', minimum: -90, maximum: 90, description: 'Station latitude; together with stationLon it enables distance and travel-time prediction.' },
    stationLon: { type: 'number', minimum: -180, maximum: 180, description: 'Station longitude; together with stationLat it enables distance and travel-time prediction.' },
  }),
];

function timestamp(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (typeof value === 'string') {
    const m = /^(\d{4}-\d\d-\d\d)(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.exec(value);
    if (!m || !Number.isFinite(Date.parse(m[1])) || iso(Date.parse(m[1])).slice(0, 10) !== m[1]) throw new Error('Invalid ISO date or timestamp with zone');
    value = Date.parse(value);
  }
  if (!Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) throw new Error('Invalid timestamp');
  return value;
}

export function analysisOptions(name, args, now = Date.now()) {
  const spec = ANALYSIS_TOOLS.find(t => t.name === name).inputSchema.properties;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected an arguments object');
  for (const key of Object.keys(args)) if (!Object.hasOwn(spec, key)) throw new Error(`Unknown parameter: ${key}`);
  const o = {};
  for (const [key, rule] of Object.entries(spec)) {
    const v = Object.hasOwn(args, key) ? args[key] : rule.default;
    if (v === undefined) continue;
    if ((rule.type === 'integer' && (!Number.isSafeInteger(v) || v < rule.minimum || v > rule.maximum)) ||
        (rule.type === 'number' && (!Number.isFinite(v) || v <= rule.exclusiveMinimum)) ||
        (rule.type === 'string' && typeof v !== 'string') || (rule.enum && !rule.enum.includes(v))) throw new Error(`Invalid ${key}`);
    o[key] = v;
  }
  if (o.method === 'sta_lta' && (o.staFrames >= o.ltaFrames || o.ratio <= 1 || o.ratio > o.ltaFrames / o.staFrames)) {
    throw new Error('STA/LTA requires staFrames < ltaFrames and 1 < ratio <= ltaFrames / staFrames');
  }
  if (name === 'get_retention_impact') {
    o.now = now;
    if (args.before !== undefined) {
      o.cutoffMs = timestamp(args.before);
      o.before = args.before;
    } else if (args.keepDays !== undefined) {
      if (!Number.isFinite(Number(args.keepDays)) || Number(args.keepDays) <= 0) throw new Error('keepDays must be a positive number');
      o.keepDays = Number(args.keepDays);
      o.cutoffMs = now - o.keepDays * DAY;
    } else {
      o.keepDays = 7;
      o.cutoffMs = now - 7 * DAY;
    }
    return o;
  }
  if (name === 'get_daily_report') {
    const shift = o.utcOffsetMinutes * 60000;
    o.date ??= iso(now + shift).slice(0, 10);
    if (!/^\d{4}-\d\d-\d\d$/.test(o.date)) throw new Error('Expected date YYYY-MM-DD');
    o.from = timestamp(o.date) - shift;
    if (o.from > now) throw new Error('Future report date');
    o.to = Math.min(o.from + DAY, now + 1);
  } else if (name === 'get_event_similarity') {
    if (o.from !== undefined) o.from = timestamp(o.from);
    if (o.to !== undefined) o.to = timestamp(o.to);
    if (o.from != null && o.to != null && o.from >= o.to) throw new Error('from must precede to');
  } else {
    o.to = o.to === undefined ? now + 1 : timestamp(o.to);
    o.from = o.from === undefined ? o.to - DAY : timestamp(o.from);
    if (o.from >= o.to || !Number.isFinite(new Date(o.from).getTime())) throw new Error('from must precede to');
  }
  if (name === 'get_event_detail' || name === 'get_event_comparison') {
    // An event is seconds to minutes long, so never analyse more than
    // MAX_EVENT_MS of waveform even when the caller passes a whole day range.
    o.requestedWindowMs = o.windowMs ?? MAX_EVENT_MS;
    o.windowMs = Math.min(o.requestedWindowMs, MAX_EVENT_MS);
  }
  if (name === 'get_event_comparison') {
    if (o.compareFrom === undefined) throw new Error('compareFrom is required');
    o.compareFrom = timestamp(o.compareFrom);
    o.compareTo = o.compareTo === undefined ? o.compareFrom + o.windowMs : timestamp(o.compareTo);
    if (o.compareFrom >= o.compareTo) throw new Error('compareFrom must precede compareTo');
  }
  if (name === 'compare_periods') {
    if (o.compareFrom === undefined) throw new Error('compareFrom is required');
    o.compareFrom = timestamp(o.compareFrom);
    o.compareTo = o.compareTo === undefined ? o.compareFrom + (o.to - o.from) : timestamp(o.compareTo);
    if (o.compareFrom >= o.compareTo) throw new Error('compareFrom must precede compareTo');
  }
  if (name === 'get_event_review_queue' && !(o.minConfidence >= 0 && o.minConfidence <= 1)) {
    throw new Error('minConfidence must be between 0 and 1');
  }
  if ((name === 'get_adaptive_threshold' || name === 'get_threshold_drift') && !(o.quantile > 0.5 && o.quantile < 1)) {
    throw new Error('quantile must be above 0.5 and below 1');
  }
  if (name === 'get_threshold_sweep') {
    if (o.thresholds === undefined) {
      o.thresholds = [2, 4, 8, 16];
    } else if (!Array.isArray(o.thresholds) || o.thresholds.length < 1 || o.thresholds.length > 12 || !o.thresholds.every(v => Number.isFinite(v) && v > 0)) {
      throw new Error('thresholds must be 1..12 positive numbers');
    }
  }
  if (name === 'get_storage_forecast' || name === 'get_restart_impact') o.now = now;
  if (name === 'get_noise_hourly_profile' && args.from === undefined) {
    // One day of history gives each hour of day a single sample; a week shows the pattern.
    o.from = o.to - o.days * DAY;
  }
  return o;
}

const windowSql = 'recv_at >= ? AND recv_at < ?';
const valid = 'online = 1 AND err = 0 AND n > 0 AND pga IS NOT NULL';
const aggregates = `COUNT(*) AS frames, COALESCE(SUM(n),0) AS samples,
  MIN(pga) AS minPga, AVG(pga) AS avgPga, MAX(pga) AS maxPga,
  AVG(intensity) AS avgIntensity, MAX(intensity) AS maxIntensity`;

function trend(db, o) {
  const step = { minute: 60000, hour: 3600000, day: DAY }[o.interval];
  if (Math.ceil((o.to - o.from) / step) > 2000) throw new Error('Over 2000 intervals; increase interval or shorten range');
  const rows = db.prepare(`SELECT CAST((recv_at - ?) / ? AS INTEGER) AS bucket, ${aggregates}
    FROM frames WHERE ${windowSql} AND ${valid} GROUP BY bucket ORDER BY bucket`).all(o.from, step, o.from, o.to);
  const buckets = rows.map(({ bucket, ...r }) => {
    const start = o.from + bucket * step;
    return { from: iso(start), to: iso(Math.min(start + step, o.to)), ...r };
  });
  return { interval: o.interval, count: buckets.length, buckets };
}

function statusHistory(db, o) {
  const dir = o.order === 'asc' ? 'ASC' : 'DESC';
  // heap_* v3 columns and the level columns are NULL for rows written before a
  // v3 status frame (and for v1/v2 devices), so a flat SELECT is safe.
  const rows = db.prepare(`SELECT ts, uptime_s AS uptimeS, heap_free AS heapFree, heap_min AS heapMin,
    heap_total AS heapTotal, rssi, cpu0, cpu1, vin, iin, tasks,
    heap_alloc AS heapAllocated, heap_blocks_alloc AS heapBlocksAlloc, heap_blocks_free AS heapBlocksFree,
    gx, gy, gz, leveled FROM status_log WHERE ts >= ? AND ts < ?
    ORDER BY ts ${dir} LIMIT ? OFFSET ?`).all(o.from, o.to, o.limit + 1, o.offset);
  const hasMore = rows.length > o.limit;
  if (hasMore) rows.pop();
  const out = rows.map(r => {
    const { gx, gy, gz, leveled, ...rest } = r;
    const gravity = gx == null && gy == null && gz == null ? null : [gx, gy, gz];
    return { ...rest, tsIso: iso(r.ts), gravity, leveled: leveled == null ? null : !!leveled };
  });
  return { count: out.length, offset: o.offset, hasMore, rows: out };
}

// Nearest-rank percentiles. SQLite sorts only numeric projections, never waveforms.
function percentiles(db, o, expression, root = false) {
  const row = db.prepare(`WITH ranked AS (
      SELECT ${expression} AS v, ROW_NUMBER() OVER (ORDER BY ${expression}) AS pos, COUNT(*) OVER () AS total
      FROM frames WHERE ${windowSql} AND ${valid} AND pga <= ? AND (${expression}) IS NOT NULL
    ) SELECT COUNT(*) AS frames, MIN(v) AS min, AVG(v) AS mean, MAX(v) AS max,
      MAX(CASE WHEN pos = (total*50+99)/100 THEN v END) AS p50,
      MAX(CASE WHEN pos = (total*95+99)/100 THEN v END) AS p95,
      MAX(CASE WHEN pos = (total*99+99)/100 THEN v END) AS p99 FROM ranked`)
    .get(o.from, o.to, o.maxPga ?? Number.MAX_VALUE);
  if (root) {
    for (const k of ['min', 'max', 'p50', 'p95', 'p99']) if (row[k] != null) row[k] = Math.sqrt(row[k]);
    row.rms = row.mean == null ? null : Math.sqrt(row.mean);
    delete row.mean;
  }
  return row;
}
function baseline(db, o, pga = percentiles(db, o, 'pga')) {
  const vectorRms = percentiles(db, o, 'rms_x*rms_x + rms_y*rms_y + rms_z*rms_z', true);
  return { maxPga: o.maxPga ?? null, frames: pga.frames, pga, vectorRms };
}
function stats(db, o, quality) {
  // maxPga caps the counts too, so a comparison that excludes large frames stays
  // internally consistent with the percentiles it reports.
  const cap = o.maxPga != null ? ' AND pga <= ?' : '';
  const capParams = o.maxPga != null ? [o.maxPga] : [];
  const r = db.prepare(`SELECT ${aggregates}, COUNT(CASE WHEN pga >= ? THEN 1 END) AS triggeredFrames
    FROM frames WHERE ${windowSql} AND ${valid}${cap}`).get(o.threshold, o.from, o.to, ...capParams);
  const peak = db.prepare(`SELECT recv_at FROM frames WHERE ${windowSql} AND ${valid} AND pga = ?${cap} ORDER BY recv_at LIMIT 1`)
    .get(o.from, o.to, r.maxPga, ...capParams);
  const distribution = {};
  for (const row of db.prepare(`SELECT intensity, COUNT(*) AS n FROM frames WHERE ${windowSql} AND ${valid}${cap} GROUP BY intensity`).all(o.from, o.to, ...capParams)) {
    const key = intensityBucket(row.intensity) ?? 'unknown';
    distribution[key] = (distribution[key] || 0) + row.n;
  }
  return { ...r, peakAt: iso(peak?.recv_at), pga: percentiles(db, o, 'pga'), threshold: o.threshold,
    intensityDistribution: distribution, estimatedCoveragePct: quality.estimatedCoveragePct };
}
function coverage(o, count) {
  return Math.min(100, 100 * count / Math.ceil((o.to - o.from) / o.frameMs));
}

// Keyset paging also works on early node:sqlite releases without iterate().
function* frames(db, o) {
  const energy = o.method === 'sta_lta' ? ', rms_x*rms_x + rms_y*rms_y + rms_z*rms_z AS energy' : '';
  const page = db.prepare(`SELECT id, recv_at, ts, frame_id, n, pga, intensity, online, err ${energy}
    FROM frames WHERE (recv_at, id) > (?, ?) AND recv_at < ? ORDER BY recv_at, id LIMIT 4096`);
  let time = o.from, id = 0;
  while (true) {
    const rows = page.all(time, id, o.to);
    yield* rows;
    if (rows.length < 4096) return;
    ({ recv_at: time, id } = rows.at(-1));
  }
}

// Compare mean squared vector acceleration in two trailing windows. A break in
// the device sequence invalidates both windows, including the warm-up period.
function energyRatio(short, long) {
  const ring = new Float64Array(long);
  let n = 0, sta = 0, lta = 0;
  return {
    reset() { n = sta = lta = 0; },
    push(value) {
      if (n >= short) sta -= ring[(n - short) % long];
      if (n >= long) lta -= ring[n % long];
      ring[n % long] = value;
      sta += value;
      lta += value;
      n++;
      return n >= long && lta > 0 ? (sta / short) / (lta / long) : 0;
    },
  };
}

function scan(db, o, detect) {
  const q = {
    frameMs: o.frameMs, frames: 0, validFrames: 0, samples: 0, offlineFrames: 0, errorFrames: 0,
    emptyFrames: 0, duplicateFrames: 0, missingIds: 0, idRegressions: 0, missingIdFields: 0,
    clockRegressions: 0, gapCount: 0, significantGapCount: 0, longestIntervalMs: null, gaps: [], firstAt: null, lastAt: null,
  };
  const events = [];
  const detector = detect && o.method === 'sta_lta' ? energyRatio(o.staFrames, o.ltaFrames) : null;
  let event = null, eventCount = 0;
  function finish() {
    if (event && event.triggeredFrames >= o.minFrames) {
      eventCount++;
      events.push(event);
      events.sort((a, b) => b.maxPga - a.maxPga || a.start - b.start);
      if (events.length > o.limit) events.pop();
    }
    event = null;
  }
  let prev, first, last, delay = 0, jitter = 0, pairs = 0, elapsed = 0, timedSamples = 0;
  for (const f of frames(db, o)) {
    const t = f.recv_at;
    first ??= t;
    last = t;
    q.frames++;
    if (!f.online) q.offlineFrames++;
    if (f.err) q.errorFrames++;
    if (!f.n) q.emptyFrames++;
    if (f.frame_id == null) q.missingIdFields++;
    delay += t - f.ts;
    if (prev) {
      const dt = t - prev.recv_at;
      const deviceDt = f.ts - prev.ts;
      const diff = f.frame_id == null || prev.frame_id == null ? null : f.frame_id - prev.frame_id;
      if (diff === 0 && deviceDt === 0) { q.duplicateFrames++; continue; }
      if (diff > 1) q.missingIds += diff - 1;
      if (diff != null && diff <= 0) q.idRegressions++;
      if (deviceDt <= 0) q.clockRegressions++;
      q.longestIntervalMs = Math.max(q.longestIntervalMs ?? 0, dt);
      if (dt > o.frameMs * 1.5) {
        q.gapCount++;
        // Jitter around 750 ms on a 500 ms cadence is common; a gap that lasts
        // at least 2 seconds (or four frames) is real data loss, and that is the
        // signal a health alert should react to.
        if (dt >= Math.max(2000, o.frameMs * 4)) q.significantGapCount++;
        if (q.gaps.length < 20) q.gaps.push({ from: iso(prev.recv_at), to: iso(t), intervalMs: dt });
      }
      if (deviceDt > 0 && deviceDt <= o.frameMs * 1.5 && (diff == null || diff === 1)) {
        jitter += Math.abs(dt - deviceDt);
        pairs++;
        if (prev.online && !prev.err && prev.n) { elapsed += deviceDt; timedSamples += prev.n; }
      } else if (detect) { finish(); detector?.reset(); }
    }
    prev = f;
    if (!f.online || f.err || !f.n || f.pga == null) {
      if (detect) { finish(); detector?.reset(); }
      continue;
    }
    q.validFrames++;
    q.samples += f.n;
    if (!detect) continue;
    const ratio = detector?.push(f.energy);
    if (detector ? ratio < o.ratio : f.pga < o.threshold) continue;
    if (event && t - event.last > o.frameMs + o.mergeGapMs) finish();
    event ??= { start: t, triggeredFrames: 0, maxPga: f.pga, peakAt: iso(t), maxIntensity: null, firstId: f.id };
    event.last = t;
    event.lastId = f.id;
    event.triggeredFrames++;
    if (detector) event.maxRatio = Math.max(event.maxRatio ?? 0, ratio);
    if (f.pga > event.maxPga) { event.maxPga = f.pga; event.peakAt = iso(t); }
    if (f.intensity != null && (event.maxIntensity == null || f.intensity > event.maxIntensity)) event.maxIntensity = f.intensity;
  }
  finish();
  q.firstAt = iso(first);
  q.lastAt = iso(last);
  q.estimatedCoveragePct = coverage(o, q.validFrames);
  q.sampleHz = elapsed ? timedSamples * 1000 / elapsed : null;
  q.meanReceiveMinusDeviceMs = q.frames ? delay / q.frames : null;
  q.meanAbsJitterMs = pairs ? jitter / pairs : null;
  const detection = {
    kind: 'vibration_candidate', method: o.method, frameMs: o.frameMs, mergeGapMs: o.mergeGapMs,
    ...(detector ? { ratio: o.ratio, staFrames: o.staFrames, ltaFrames: o.ltaFrames } : { threshold: o.threshold }),
    minFrames: o.minFrames, count: eventCount, truncated: eventCount > events.length,
    events: events.map(({ start, last, firstId, lastId, ...e }) => {
      const end = Math.min(last + o.frameMs, o.to);
      // Callers that persist a candidate need exact row bounds: several frames can
      // share one timestamp, so [start, end) alone cannot cut the event cleanly.
      return { start: iso(start), lastTriggeredAt: iso(last), end: iso(end), durationMs: end - start, ...e,
        ...(o.eventRowIds ? { firstRowId: firstId, lastRowId: lastId } : {}) };
    }),
  };
  return { quality: q, detection };
}

function health(db, o, q) {
  const status = db.prepare(`WITH readings AS (
    SELECT *, LAG(uptime_s) OVER (ORDER BY ts) AS previous FROM status_log WHERE ts >= ? AND ts < ?
    ) SELECT COUNT(*) AS rows, MAX(ts) AS lastAt, COUNT(CASE WHEN uptime_s < previous THEN 1 END) AS uptimeDrops,
      MIN(rssi) AS minRssi, AVG(rssi) AS avgRssi, MIN(heap_free) AS minFreeBytes,
      MIN(100.0 * heap_free / NULLIF(heap_total,0)) AS minFreePct, AVG(cpu0) AS avgCpu0, AVG(cpu1) AS avgCpu1,
      MAX(cpu0) AS maxCpu0, MAX(cpu1) AS maxCpu1, MIN(vin) AS minVin, MAX(vin) AS maxVin, AVG(iin) AS avgIin
      FROM readings`).get(o.from, o.to);
  status.lastAt = iso(status.lastAt);
  const warnings = [];
  if (!status.rows) warnings.push('no_status');
  if (!q.validFrames) warnings.push('no_valid_frames');
  if (q.errorFrames || q.offlineFrames) warnings.push('sensor_fault');
  const dataGaps = {
    present: !!(q.significantGapCount || q.missingIds || q.estimatedCoveragePct < 95),
    gapCount: q.gapCount ?? 0,
    significantGapCount: q.significantGapCount ?? 0,
    missingIds: q.missingIds ?? 0,
    estimatedCoveragePct: q.estimatedCoveragePct ?? null,
    longestIntervalMs: q.longestIntervalMs ?? null,
    thresholdCoveragePct: 95,
    significantGapThresholdMs: Math.max(2000, o.frameMs * 4),
  };
  const sequenceAnomaly = {
    present: !!(q.duplicateFrames || q.idRegressions || q.clockRegressions),
    duplicateFrames: q.duplicateFrames ?? 0,
    idRegressions: q.idRegressions ?? 0,
    clockRegressions: q.clockRegressions ?? 0,
  };
  if (dataGaps.present) warnings.push('data_gaps');
  if (sequenceAnomaly.present) warnings.push('sequence_anomaly');
  if (status.uptimeDrops) warnings.push('possible_restart');
  if (status.minRssi != null && status.minRssi < -80) warnings.push('weak_wifi');
  if (status.minFreePct != null && status.minFreePct < 10) warnings.push('low_heap');
  if (status.maxCpu0 >= 95 || status.maxCpu1 >= 95) warnings.push('high_cpu');
  const level = !q.frames && !status.rows ? 'unknown' : warnings.length ? 'warning' : 'ok';
  return { level, warnings, dataGaps, sequenceAnomaly, status, quality: q };
}

// --- frequency domain -----------------------------------------------------
// Waveforms are stored as interleaved float32 x,y,z. Read the BLOB directly:
// db.mjs imports this module, so it cannot be imported back from here.
function readWaveform(db, o) {
  const rows = db.prepare(`SELECT recv_at, n, wav FROM frames
    WHERE recv_at >= ? AND recv_at < ? AND wav IS NOT NULL AND n > 0
    ORDER BY recv_at, id LIMIT 4000`).all(o.from, o.to);
  const x = [], y = [], z = [];
  // Per-frame means keep the slow component of the signal, which a truncated
  // oscillation inside one frame would otherwise hide.
  const means = { x: [], y: [], z: [] };
  let first = null, last = null, frames = 0;
  for (const r of rows) {
    if (first == null) first = r.recv_at;
    if (r.recv_at - first >= o.windowMs) break;
    const buf = Buffer.from(r.wav);
    if (buf.length < r.n * 12) continue;
    let sx = 0, sy = 0, sz = 0;
    for (let i = 0; i < r.n; i++) {
      const vx = buf.readFloatLE(i * 12), vy = buf.readFloatLE(i * 12 + 4), vz = buf.readFloatLE(i * 12 + 8);
      x.push(vx); y.push(vy); z.push(vz);
      sx += vx; sy += vy; sz += vz;
    }
    means.x.push(sx / r.n); means.y.push(sy / r.n); means.z.push(sz / r.n);
    last = r.recv_at;
    frames++;
  }
  if (!frames) return { x, y, z, means, frames: 0, sampleRateHz: null, firstAt: null };
  const spanMs = Math.max(o.frameMs, last - first + o.frameMs);
  return { x, y, z, means, frames, sampleRateHz: x.length * 1000 / spanMs, firstAt: iso(first) };
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = -2 * Math.PI / len;
    const wr = Math.cos(angle), wi = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

// Hann taper, mean removal and zero padding to a power of two, split out so the
// polarization cross-spectra use exactly the same window as the PSD.
function prepare(signal) {
  const n = signal.length;
  let size = 1;
  while (size < n) size <<= 1;
  const win = new Float64Array(n);
  let wss = 0;
  for (let i = 0; i < n; i++) { win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1 || 1)); wss += win[i] * win[i]; }
  const mean = signal.reduce((s, v) => s + v, 0) / n;
  const re = new Float64Array(size), im = new Float64Array(size);
  for (let i = 0; i < n; i++) re[i] = (signal[i] - mean) * win[i];
  fft(re, im);
  return { re, im, size, wss };
}

// One-sided PSD of one axis. Units are stored XYZ acceleration squared per Hz.
function powerSpectrum(signal, fs) {
  const { re, im, size, wss } = prepare(signal);
  const half = size / 2;
  const psd = new Float64Array(half);
  const scale = 2 / (fs * wss);
  for (let k = 0; k < half; k++) {
    const p = (re[k] * re[k] + im[k] * im[k]) * scale;
    psd[k] = k ? p : p / 2;
  }
  return { psd, df: fs / size };
}

function spectrumOf(db, o) {
  const w = readWaveform(db, o);
  const empty = { windowMs: o.windowMs, sampleRateHz: null, samples: 0, frames: 0, windowStart: null, axis: o.axis, frequencies: [], psd: [] };
  if (!w.frames || w.x.length < 8) return { empty, full: null, wave: w };
  const fs = w.sampleRateHz;
  const axes = o.axis === 'vector' ? ['x', 'y', 'z'] : [o.axis];
  let full = null;
  for (const a of axes) {
    const s = powerSpectrum(w[a], fs);
    if (!full) full = { psd: s.psd, df: s.df };
    else for (let k = 0; k < full.psd.length; k++) full.psd[k] += s.psd[k];
  }
  return { empty: { ...empty, sampleRateHz: +fs.toFixed(3), samples: w.x.length, frames: w.frames, windowStart: w.firstAt }, full, wave: w };
}

function spectrum(db, o) {
  const { empty, full } = spectrumOf(db, o);
  if (!full) return empty;
  const n = full.psd.length;
  const bins = Math.min(o.bins, n);
  const per = Math.max(1, Math.floor(n / bins));
  const frequencies = [], psd = [];
  let peakFreq = 0, peakPsd = -1;
  for (let k = 0; k < n; k++) if (full.psd[k] > peakPsd) { peakPsd = full.psd[k]; peakFreq = k * full.df; }
  for (let b = 0; b < bins; b++) {
    const start = b * per;
    const end = b === bins - 1 ? n : start + per;
    if (start >= n) break;
    let sum = 0;
    for (let k = start; k < end; k++) sum += full.psd[k];
    frequencies.push(+(((start + end - 1) / 2) * full.df).toFixed(4));
    psd.push(+(sum / (end - start)).toPrecision(6));
  }
  return { ...empty, frequencyStepHz: +(per * full.df).toPrecision(4),
    peakFrequencyHz: +peakFreq.toFixed(3), peakPsd: +peakPsd.toPrecision(6), frequencies, psd };
}

function bandEnergy(db, o) {
  const { empty, full } = spectrumOf(db, o);
  if (o.highFreq <= o.lowFreq) throw new Error('highFreq must exceed lowFreq');
  if (!full) return { ...empty, bandLowHz: o.lowFreq, bandHighHz: o.highFreq, bandEnergy: 0, totalEnergy: 0, share: 0, peakFrequencyHz: null };
  let band = 0, total = 0, peakFreq = 0, peakPsd = -1;
  for (let k = 0; k < full.psd.length; k++) {
    const f = k * full.df;
    const e = full.psd[k] * full.df;
    total += e;
    if (f >= o.lowFreq && f < o.highFreq) band += e;
    if (full.psd[k] > peakPsd) { peakPsd = full.psd[k]; peakFreq = f; }
  }
  return { ...empty, bandLowHz: o.lowFreq, bandHighHz: o.highFreq,
    bandEnergy: +band.toPrecision(6), totalEnergy: +total.toPrecision(6),
    share: total ? +(band / total).toFixed(4) : 0, peakFrequencyHz: +peakFreq.toFixed(3) };
}

// Fixed analysis bands, in Hz, used by the event tools so two windows stay
// comparable regardless of the requested spectrum resolution.
const BANDS = [[0.1, 1], [1, 5], [5, 10], [10, 25]];

function axisStats(signal) {
  let min = Infinity, max = -Infinity, sum = 0, squares = 0;
  for (const v of signal) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    squares += v * v;
  }
  const n = signal.length;
  const round = v => +v.toPrecision(6);
  return { min: round(min), max: round(max), peakToPeak: round(max - min),
    mean: round(sum / n), rms: round(Math.sqrt(squares / n)) };
}

function bandShares(full) {
  let total = 0;
  const energies = BANDS.map(() => 0);
  for (let k = 0; k < full.psd.length; k++) {
    const f = k * full.df, e = full.psd[k] * full.df;
    total += e;
    for (let i = 0; i < BANDS.length; i++) if (f >= BANDS[i][0] && f < BANDS[i][1]) energies[i] += e;
  }
  const bands = {};
  BANDS.forEach(([lo, hi], i) => { bands[`${lo}-${hi}Hz`] = total ? +(energies[i] / total).toFixed(4) : 0; });
  return { bands, totalEnergy: +total.toPrecision(6) };
}

// Frame-level summary of one window, independent of how much waveform is stored.
function windowFrames(db, o) {
  const r = db.prepare(`SELECT COUNT(*) AS frames, COALESCE(SUM(n),0) AS samples,
    MAX(pga) AS maxPga, AVG(pga) AS avgPga, MAX(intensity) AS maxIntensity,
    MIN(recv_at) AS firstAt, MAX(recv_at) AS lastAt
    FROM frames WHERE ${windowSql} AND ${valid}`).get(o.from, o.to);
  return { ...r,
    firstAt: iso(r.firstAt), lastAt: iso(r.lastAt),
    durationMs: r.firstAt == null ? 0 : r.lastAt - r.firstAt + o.frameMs };
}

// Stats plus spectrum for one window; the comparison tool calls it twice.
function windowWaveform(db, o) {
  const { empty, full, wave } = spectrumOf(db, o);
  const { frequencies: _, psd: __, ...base } = empty;
  if (!full) return { ...base, axes: null, bands: null, peakFrequencyHz: null };
  let peakFreq = 0, peakPsd = -1;
  for (let k = 0; k < full.psd.length; k++) if (full.psd[k] > peakPsd) { peakPsd = full.psd[k]; peakFreq = k * full.df; }
  return { ...base, axes: { x: axisStats(wave.x), y: axisStats(wave.y), z: axisStats(wave.z) },
    ...bandShares(full), peakFrequencyHz: +peakFreq.toFixed(3) };
}

function eventDetail(db, o) {
  const end = Math.min(o.from + o.windowMs, o.to);
  const w = { ...o, to: end };
  return { from: iso(w.from), to: iso(end), requestedWindowMs: o.requestedWindowMs,
    windowMs: end - w.from, truncatedByCap: end - w.from < o.requestedWindowMs,
    frames: windowFrames(db, w), waveform: windowWaveform(db, w) };
}

function eventComparison(db, o) {
  const first = { ...o, to: Math.min(o.from + o.windowMs, o.to) };
  const second = { ...o, from: o.compareFrom, to: Math.min(o.compareTo, o.compareFrom + o.windowMs) };
  const a = { from: iso(first.from), to: iso(first.to), windowMs: first.to - first.from,
    truncatedByCap: first.to - first.from < o.requestedWindowMs,
    frames: windowFrames(db, first), waveform: windowWaveform(db, first) };
  const b = { from: iso(second.from), to: iso(second.to), windowMs: second.to - second.from,
    truncatedByCap: second.to - second.from < o.requestedWindowMs,
    frames: windowFrames(db, second), waveform: windowWaveform(db, second) };
  const ratio = (x, y) => x != null && y ? +(x / y).toFixed(4) : null;
  return { first: a, second: b, delta: {
    maxPgaRatio: ratio(b.frames.maxPga, a.frames.maxPga),
    rmsRatioX: ratio(b.waveform.axes?.x.rms, a.waveform.axes?.x.rms),
    peakFrequencyDeltaHz: b.waveform.peakFrequencyHz == null || a.waveform.peakFrequencyHz == null
      ? null : +(b.waveform.peakFrequencyHz - a.waveform.peakFrequencyHz).toFixed(3),
  } };
}

// --- waveform envelope and polarization ------------------------------------

// Chart-friendly envelope: one min/max/RMS triple per bucket and axis, so a
// caller can plot a long window without transferring every stored sample.
function waveformSummary(db, o) {
  const w = readWaveform(db, o);
  const empty = { windowMs: o.windowMs, sampleRateHz: null, samples: 0, frames: 0, windowStart: null,
    bucketCount: 0, bucketMs: null, coveredMs: 0, envelope: null, peak: null, vectorPeak: null };
  if (!w.frames || w.x.length < 2) return empty;
  const fs = w.sampleRateHz;
  const count = Math.min(o.buckets, w.x.length);
  const per = w.x.length / count;
  const round = v => +v.toPrecision(6);
  const newAxis = () => ({ min: [], max: [], rms: [] });
  const envelope = { x: newAxis(), y: newAxis(), z: newAxis(), vector: { max: [], rms: [] } };
  for (let b = 0; b < count; b++) {
    const first = Math.floor(b * per);
    const last = b === count - 1 ? w.x.length : Math.floor((b + 1) * per);
    for (const [key, signal] of [['x', w.x], ['y', w.y], ['z', w.z]]) {
      let min = Infinity, max = -Infinity, squares = 0;
      for (let i = first; i < last; i++) {
        const v = signal[i];
        if (v < min) min = v;
        if (v > max) max = v;
        squares += v * v;
      }
      envelope[key].min.push(round(min));
      envelope[key].max.push(round(max));
      envelope[key].rms.push(round(Math.sqrt(squares / (last - first))));
    }
    let peak = 0, squares = 0;
    for (let i = first; i < last; i++) {
      const m = Math.hypot(w.x[i], w.y[i], w.z[i]);
      if (m > peak) peak = m;
      squares += m * m;
    }
    envelope.vector.max.push(round(peak));
    envelope.vector.rms.push(round(Math.sqrt(squares / (last - first))));
  }
  // A sample index maps to a wall time only because the derived sample rate is
  // the sample count spread over the analysed span.
  const firstMs = Date.parse(w.firstAt);
  const at = index => new Date(firstMs + (index / fs) * 1000).toISOString();
  let peakAbs = 0, peakIndex = 0, peakAxis = 'x';
  for (const key of ['x', 'y', 'z']) {
    for (let i = 0; i < w[key].length; i++) {
      const v = Math.abs(w[key][i]);
      if (v > peakAbs) { peakAbs = v; peakIndex = i; peakAxis = key; }
    }
  }
  let vectorAbs = 0, vectorIndex = 0;
  for (let i = 0; i < w.x.length; i++) {
    const m = Math.hypot(w.x[i], w.y[i], w.z[i]);
    if (m > vectorAbs) { vectorAbs = m; vectorIndex = i; }
  }
  return { windowMs: o.windowMs, sampleRateHz: round(fs), samples: w.x.length, frames: w.frames,
    windowStart: w.firstAt, bucketCount: count, bucketMs: round((per / fs) * 1000),
    coveredMs: round((w.x.length / fs) * 1000), envelope,
    peak: { at: at(peakIndex), axis: peakAxis, value: round(peakAbs) },
    vectorPeak: { at: at(vectorIndex), value: round(vectorAbs) } };
}

// Symmetric 3x3 Jacobi rotations. The cross-spectral matrix keeps only the
// co-spectrum, so everything stays real and a rotation sweep diagonalises it.
function eigen3(matrix) {
  const a = [[matrix[0][0], matrix[0][1], matrix[0][2]], [matrix[1][0], matrix[1][1], matrix[1][2]],
    [matrix[2][0], matrix[2][1], matrix[2][2]]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 20; sweep++) {
    const off = Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]);
    const trace = Math.abs(a[0][0]) + Math.abs(a[1][1]) + Math.abs(a[2][2]);
    if (off <= 1e-12 * trace) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (a[p][q] === 0) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = theta >= 0 ? 1 / (theta + Math.sqrt(theta * theta + 1)) : -1 / (-theta + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) { const kp = a[k][p], kq = a[k][q]; a[k][p] = c * kp - s * kq; a[k][q] = s * kp + c * kq; }
      for (let k = 0; k < 3; k++) { const pk = a[p][k], qk = a[q][k]; a[p][k] = c * pk - s * qk; a[q][k] = s * pk + c * qk; }
      for (let k = 0; k < 3; k++) { const kp = v[k][p], kq = v[k][q]; v[k][p] = c * kp - s * kq; v[k][q] = s * kp + c * kq; }
    }
  }
  const order = [0, 1, 2].sort((i, j) => a[j][j] - a[i][i]);
  const values = order.map(i => Math.max(0, a[i][i]));
  return { values, vectors: order.map(i => [v[0][i], v[1][i], v[2][i]]) };
}

// Rectilinearity, planarity and the direction of the dominant motion per band.
// Azimuth is measured from +x inside [0,180) and incidence from the horizontal
// plane, because one station cannot tell which way along the motion line the
// wave travelled.
function polarization(db, o) {
  const w = readWaveform(db, o);
  const empty = { windowMs: o.windowMs, sampleRateHz: null, samples: 0, frames: 0, windowStart: null,
    bins: 0, frequencyStepHz: null, totalEnergy: 0, axisEnergyShare: null,
    horizontalToVerticalRatio: null, dominant: null, bands: [] };
  if (!w.frames || w.x.length < 8) return empty;
  const fs = w.sampleRateHz;
  const ax = prepare(w.x), ay = prepare(w.y), az = prepare(w.z);
  const half = ax.size / 2, df = fs / ax.size;
  const scale = (2 * df) / (fs * ax.wss); // PSD scale folded together with the bin width
  const bands = Math.min(o.bins, half - 1);
  const per = Math.max(1, Math.floor((half - 1) / bands));
  const rows = [];
  const axisEnergy = [0, 0, 0];
  let totalEnergy = 0, dominantIndex = 0;
  for (let b = 0; b < bands; b++) {
    const first = 1 + b * per; // bin 0 is the DC term the mean removal already took out
    if (first >= half) break;
    const last = b === bands - 1 ? half : Math.min(half, first + per);
    const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    let energy = 0;
    for (let k = first; k < last; k++) {
      const xr = ax.re[k], xi = ax.im[k], yr = ay.re[k], yi = ay.im[k], zr = az.re[k], zi = az.im[k];
      const sxx = (xr * xr + xi * xi) * scale, syy = (yr * yr + yi * yi) * scale, szz = (zr * zr + zi * zi) * scale;
      m[0][0] += sxx; m[1][1] += syy; m[2][2] += szz;
      m[0][1] += (xr * yr + xi * yi) * scale;
      m[0][2] += (xr * zr + xi * zi) * scale;
      m[1][2] += (yr * zr + yi * zi) * scale;
      axisEnergy[0] += sxx; axisEnergy[1] += syy; axisEnergy[2] += szz;
      energy += sxx + syy + szz;
    }
    m[1][0] = m[0][1]; m[2][0] = m[0][2]; m[2][1] = m[1][2];
    const { values, vectors } = eigen3(m);
    const [l1, l2, l3] = values, v = vectors[0];
    let azimuthDeg = +((Math.atan2(v[1], v[0]) * 180) / Math.PI).toFixed(2);
    if (azimuthDeg < 0) azimuthDeg += 180;
    rows.push({ frequencyHz: +(((first + last - 1) / 2) * df).toFixed(3), energy: +energy.toPrecision(6),
      rectilinearity: l1 > 0 ? +(1 - (l2 + l3) / (2 * l1)).toFixed(4) : null,
      planarity: l1 + l2 > 0 ? +(1 - (2 * l3) / (l1 + l2)).toFixed(4) : null,
      azimuthDeg, incidenceDeg: +((Math.atan2(Math.hypot(v[0], v[1]), Math.abs(v[2])) * 180) / Math.PI).toFixed(2) });
    totalEnergy += energy;
    if (energy > rows[dominantIndex].energy) dominantIndex = rows.length - 1;
  }
  for (const row of rows) row.energyShare = totalEnergy ? +(row.energy / totalEnergy).toFixed(4) : 0;
  const share = i => totalEnergy ? +(axisEnergy[i] / totalEnergy).toFixed(4) : 0;
  const dominant = rows.length ? rows[dominantIndex] : null;
  return { ...empty, sampleRateHz: +fs.toFixed(3), samples: w.x.length, frames: w.frames,
    windowStart: w.firstAt, bins: rows.length, frequencyStepHz: +(per * df).toPrecision(4),
    totalEnergy: +totalEnergy.toPrecision(6),
    axisEnergyShare: { x: share(0), y: share(1), z: share(2) },
    horizontalToVerticalRatio: axisEnergy[2] > 0 ? +((axisEnergy[0] + axisEnergy[1]) / axisEnergy[2]).toFixed(2) : null,
    dominant: dominant && { frequencyHz: dominant.frequencyHz, energyShare: dominant.energyShare,
      rectilinearity: dominant.rectilinearity, planarity: dominant.planarity,
      azimuthDeg: dominant.azimuthDeg, incidenceDeg: dominant.incidenceDeg },
    bands: rows };
}

// --- capacity and availability --------------------------------------------

const perDay = (count, days) => days > 0 ? count / days : null;
const round6 = v => v == null ? null : +Number(v).toPrecision(6);

function fileBytes(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

// Disk figures need the database path, which only the store knows. An
// in-memory database has no file, so it reports null instead of guessing.
function diskSpace(file) {
  if (!file || file === ':memory:') return { disk: null, error: null };
  try {
    const s = fs.statfsSync(path.dirname(path.resolve(file)));
    const totalBytes = s.blocks * s.bsize;
    return { disk: { freeBytes: s.bavail * s.bsize, totalBytes,
      usedPct: totalBytes ? +((1 - s.bavail / s.blocks) * 100).toFixed(2) : null }, error: null };
  } catch (e) { return { disk: null, error: e && e.message || String(e) }; }
}

function storageForecast(db, o) {
  const pageBytes = db.prepare(`SELECT (SELECT page_count FROM pragma_page_count())
    * (SELECT page_size FROM pragma_page_size()) AS bytes`).get().bytes;
  const total = db.prepare(`SELECT COUNT(*) AS frames, COALESCE(SUM(n),0) AS samples,
    MIN(recv_at) AS firstAt, MAX(recv_at) AS lastAt FROM frames`).get();
  const statusRows = db.prepare(`SELECT COUNT(*) AS c FROM status_log`).get().c;
  const since = o.now - o.days * DAY;
  const recent = db.prepare(`SELECT COUNT(*) AS frames, COALESCE(SUM(n),0) AS samples
    FROM frames WHERE recv_at >= ? AND recv_at < ?`).get(since, o.now + 1);
  const recentStatus = db.prepare(`SELECT COUNT(*) AS c FROM status_log WHERE ts >= ? AND ts < ?`)
    .get(since, o.now + 1).c;

  const walBytes = o.file && o.file !== ':memory:' ? fileBytes(`${o.file}-wal`) : 0;
  const shmBytes = o.file && o.file !== ':memory:' ? fileBytes(`${o.file}-shm`) : 0;
  const totalBytes = pageBytes + walBytes + shmBytes;
  const { disk, error: diskError } = diskSpace(o.file);

  const framesPerDay = perDay(recent.frames, o.days);
  const bytesPerFrame = total.frames ? totalBytes / total.frames : null;
  const bytesPerDay = bytesPerFrame == null || framesPerDay == null ? null : bytesPerFrame * framesPerDay;
  const observedRetentionDays = total.firstAt == null ? null : (o.now - total.firstAt) / DAY;
  const retentionDays = o.retentionDays ?? 0;
  const pruneEnabled = retentionDays > 0;

  const rate = { framesPerDay: round6(framesPerDay), samplesPerDay: round6(perDay(recent.samples, o.days)),
    statusRowsPerDay: round6(perDay(recentStatus, o.days)), bytesPerFrame: round6(bytesPerFrame),
    bytesPerDay: bytesPerDay == null ? null : Math.round(bytesPerDay) };

  // With pruning on, the database stops growing once it holds retentionDays of
  // data; without pruning the projection simply keeps adding bytesPerDay.
  const growingDays = pruneEnabled ? Math.min(o.horizonDays, Math.max(0, retentionDays - (observedRetentionDays ?? 0))) : o.horizonDays;
  const steadyStateFrames = pruneEnabled && framesPerDay != null ? framesPerDay * retentionDays : null;
  const steadyStateBytes = steadyStateFrames != null && bytesPerFrame != null ? steadyStateFrames * bytesPerFrame : null;
  const projectedBytes = bytesPerDay == null ? totalBytes : Math.round(totalBytes + bytesPerDay * growingDays);
  const projectedFrames = framesPerDay == null ? total.frames : Math.round(total.frames + framesPerDay * growingDays);
  const daysUntilDiskFull = disk && bytesPerDay ? Math.floor(disk.freeBytes / bytesPerDay) : null;

  const warnings = [];
  if (!total.frames) warnings.push('no_frames');
  if (!pruneEnabled && framesPerDay > 0) warnings.push('unbounded_growth');
  if (diskError) warnings.push('disk_free_unknown');
  if (pruneEnabled && steadyStateBytes != null && disk && steadyStateBytes > disk.freeBytes) warnings.push('steady_state_exceeds_disk');
  if (!pruneEnabled && daysUntilDiskFull != null && daysUntilDiskFull < 30) warnings.push('disk_low');

  return { now: iso(o.now), dbBytes: pageBytes, walBytes, shmBytes, totalBytes,
    frames: total.frames, samples: total.samples, statusRows,
    firstFrameAt: iso(total.firstAt), lastFrameAt: iso(total.lastAt), observedRetentionDays: round6(observedRetentionDays),
    rate, retentionDays, pruneEnabled, horizonDays: o.horizonDays, lookbackDays: o.days,
    steadyState: steadyStateBytes == null ? null : { frames: Math.round(steadyStateFrames), bytes: Math.round(steadyStateBytes),
      reachedInDays: round6(Math.max(0, retentionDays - (observedRetentionDays ?? 0))) },
    projectedBytes, projectedFrames, projectedAt: iso(o.now + growingDays * DAY),
    disk: disk ? { ...disk, daysUntilDiskFull } : null, warnings };
}

// Availability is measured on two axes: status rows prove the device reported a
// minute, valid frames prove the sensor actually delivered usable data then.
function uptimeAnalysis(db, o) {
  const expectedMinutes = Math.max(1, Math.ceil((o.to - o.from) / 60000));
  const rows = db.prepare(`SELECT ts, uptime_s AS uptimeS FROM status_log WHERE ts >= ? AND ts < ? ORDER BY ts`)
    .all(o.from, o.to);
  const restarts = [];
  let prev = null, sumUptime = 0, countedUptime = 0, maxUptimeS = null, lastUptimeS = null;
  for (const r of rows) {
    if (r.uptimeS != null) {
      sumUptime += r.uptimeS;
      countedUptime++;
      maxUptimeS = maxUptimeS == null ? r.uptimeS : Math.max(maxUptimeS, r.uptimeS);
      lastUptimeS = r.uptimeS;
    }
    if (prev && prev.uptimeS != null && r.uptimeS != null && r.uptimeS < prev.uptimeS) {
      restarts.push({ at: iso(r.ts), fromS: prev.uptimeS, toS: r.uptimeS });
    }
    prev = r;
  }
  const outages = [];
  for (let i = 1; i < rows.length; i++) {
    const gap = rows[i].ts - rows[i - 1].ts;
    if (gap > 2 * 60000) outages.push({ from: iso(rows[i - 1].ts + 60000), to: iso(rows[i].ts), durationMs: gap - 60000 });
  }
  const frames = db.prepare(`SELECT COUNT(DISTINCT CAST(recv_at / 60000 AS INTEGER)) AS minutes, COUNT(*) AS c
    FROM frames WHERE ${windowSql} AND ${valid}`).get(o.from, o.to);
  const statusCoveragePct = Math.min(100, +((100 * rows.length) / expectedMinutes).toFixed(2));
  const frameCoveragePct = Math.min(100, +((100 * frames.minutes) / expectedMinutes).toFixed(2));
  const warnings = [];
  if (!rows.length) warnings.push('no_status');
  if (!frames.c) warnings.push('no_valid_frames');
  if (restarts.length) warnings.push('device_restarts');
  if (outages.length) warnings.push('status_gaps');
  if (statusCoveragePct < 95) warnings.push('low_status_coverage');
  if (frameCoveragePct < 95) warnings.push('low_frame_coverage');
  return { expectedMinutes, downMinutes: Math.max(0, expectedMinutes - rows.length),
    statusMinutes: rows.length, statusCoveragePct,
    validFrameMinutes: frames.minutes, validFrames: frames.c, frameCoveragePct,
    restartCount: restarts.length, restarts: restarts.slice(-o.limit),
    outageCount: outages.length, outages: outages.slice(0, o.limit),
    longestOutageMs: outages.reduce((m, x) => Math.max(m, x.durationMs), 0),
    meanUptimeS: countedUptime ? Math.round(sumUptime / countedUptime) : null,
    maxUptimeS, lastUptimeS, warnings };
}

// Nearest-rank quantile at any level: get_adaptive_threshold is not tied to P95/P99.
function quantileOf(db, o, expression, q) {
  const row = db.prepare(`WITH ranked AS (
      SELECT ${expression} AS v, ROW_NUMBER() OVER (ORDER BY ${expression}) AS pos, COUNT(*) OVER () AS total
      FROM frames WHERE ${windowSql} AND ${valid} AND pga <= ? AND (${expression}) IS NOT NULL
    ) SELECT MAX(CASE WHEN pos = CAST(total * ? + 0.999999 AS INTEGER) THEN v END) AS value FROM ranked`)
    .get(o.from, o.to, o.maxPga ?? Number.MAX_VALUE, q);
  return row.value ?? null;
}

function periodSummary(db, o, includeCoverage) {
  const quality = includeCoverage ? scan(db, o, false).quality : null;
  const s = stats(db, o, { estimatedCoveragePct: quality ? quality.estimatedCoveragePct : null });
  const b = baseline(db, o, s.pga);
  return {
    from: iso(o.from), to: iso(o.to), durationMs: o.to - o.from,
    frames: s.frames, samples: s.samples, peakAt: s.peakAt,
    pga: s.pga, vectorRms: b.vectorRms,
    maxIntensity: s.maxIntensity, avgIntensity: s.avgIntensity,
    triggeredFrames: s.triggeredFrames,
    estimatedCoveragePct: quality ? quality.estimatedCoveragePct : null,
    ...(quality ? { gaps: quality.gapCount, missingIds: quality.missingIds, duplicateFrames: quality.duplicateFrames } : {}),
  };
}

const ratioOf = (x, y) => x != null && y ? +(x / y).toFixed(4) : null;

function periodComparison(db, o) {
  const first = periodSummary(db, o, o.includeCoverage);
  const second = periodSummary(db, { ...o, from: o.compareFrom, to: o.compareTo }, o.includeCoverage);
  const p95ChangePct = first.pga.p95 > 0 && second.pga.p95 != null
    ? +((100 * (second.pga.p95 - first.pga.p95)) / first.pga.p95).toFixed(2) : null;
  const delta = {
    frames: second.frames - first.frames,
    triggeredFrames: second.triggeredFrames - first.triggeredFrames,
    maxPgaRatio: ratioOf(second.pga.max, first.pga.max),
    p95Ratio: ratioOf(second.pga.p95, first.pga.p95),
    vectorRmsP95Ratio: ratioOf(second.vectorRms.p95, first.vectorRms.p95),
    p95ChangePct,
  };
  const warnings = [];
  if (!first.frames) warnings.push('no_frames_in_first_period');
  if (!second.frames) warnings.push('no_frames_in_second_period');
  if (o.compareFrom < o.to && o.compareTo > o.from) warnings.push('periods_overlap');
  const longest = Math.max(first.durationMs, second.durationMs);
  if (longest && Math.abs(first.durationMs - second.durationMs) / longest > 0.1) warnings.push('periods_differ_in_length');
  if (o.maxPga != null) warnings.push('large_frames_excluded');
  // A reporting band, not a detection rule: within +-20% the periods count as similar.
  const level = p95ChangePct == null ? 'unknown' : p95ChangePct > 20 ? 'louder' : p95ChangePct < -20 ? 'quieter' : 'similar';
  return { periodA: first, periodB: second, delta, level, warnings };
}

function framesAbove(db, o, value, total) {
  const r = db.prepare(`SELECT COUNT(*) AS frames, MAX(pga) AS maxPga FROM frames
    WHERE ${windowSql} AND ${valid} AND pga >= ? AND pga <= ?`)
    .get(o.from, o.to, value, o.maxPga ?? Number.MAX_VALUE);
  const frames = Number(r.frames || 0);
  return { threshold: value, frames, pct: total ? +(100 * frames / total).toFixed(3) : null, maxPga: r.maxPga ?? null };
}

function adaptiveThreshold(db, o) {
  const s = stats(db, o, { estimatedCoveragePct: null });
  const pga = s.pga;
  const vectorRms = baseline(db, o, pga).vectorRms;
  const pgaLevel = quantileOf(db, o, 'pga', o.quantile);
  const vectorLevel = quantileOf(db, o, 'rms_x*rms_x + rms_y*rms_y + rms_z*rms_z', o.quantile);
  const spread = pga.p50 != null && pga.p95 != null ? pga.p95 - pga.p50 : null;
  const quantileRule = pgaLevel == null ? null : +(pgaLevel * o.margin).toPrecision(6);
  // Scale the margin by the measured spread, which survives a heavy tail better than the peak.
  const spreadRule = pga.p50 == null || spread == null ? null : +(pga.p50 + o.margin * spread).toPrecision(6);
  const minimum = o.minThreshold ?? null;
  const raw = quantileRule ?? spreadRule;
  const recommended = raw == null ? null : minimum == null ? raw : Math.max(raw, minimum);
  const recommendedSource = raw == null ? null
    : minimum != null && minimum > raw ? 'minimum' : quantileRule != null ? 'quantile' : 'spread';
  const triggerEstimate = recommended == null ? null : framesAbove(db, o, recommended, s.frames);
  const currentThreshold = o.currentThreshold == null ? null : framesAbove(db, o, o.currentThreshold, s.frames);
  const warnings = [];
  if (!s.frames) warnings.push('no_frames');
  else if (s.frames < 100) warnings.push('few_frames');
  if (o.maxPga != null) warnings.push('large_frames_excluded');
  if (pga.p99 != null && pga.max > 0 && pga.p99 / pga.max > 0.9) warnings.push('background_dominated_by_peaks');
  if (recommended != null && pga.p50 != null && recommended <= pga.p50) warnings.push('recommendation_at_or_below_noise');
  if (triggerEstimate && triggerEstimate.pct > 5) warnings.push('threshold_triggers_too_often');
  if (recommendedSource === 'minimum') warnings.push('minimum_applied');
  const level = !s.frames ? 'unknown'
    : warnings.some(w => w === 'few_frames' || w === 'recommendation_at_or_below_noise' || w === 'threshold_triggers_too_often')
      ? 'warning' : 'ok';
  return {
    frames: s.frames, samples: s.samples, quantile: o.quantile, margin: o.margin, maxPga: o.maxPga ?? null,
    noiseLevel: pga.p50, noiseSpread: spread, pga, vectorRms,
    quantileLevel: { quantile: o.quantile, pga: pgaLevel,
      vectorRms: vectorLevel == null ? null : Math.sqrt(vectorLevel) },
    rules: { quantileRule, spreadRule, minimum },
    recommended, recommendedSource, triggerEstimate, currentThreshold,
    suggestion: recommended == null ? null : {
      tool: 'set_alert_rule', arguments: { threshold: recommended },
      note: 'Call set_alert_rule with this threshold to alert on frames above the measured background.',
    },
    level, warnings,
  };
}

// Per-axis quality of one waveform read; get_signal_quality and its timeline share it.
function axesQuality(w, o) {
  const fs = w.sampleRateHz;
  const firstMs = Date.parse(w.firstAt);
  const axes = {};
  const warnings = [];
  for (const [key, signal] of [['x', w.x], ['y', w.y], ['z', w.z]]) {
    const n = signal.length;
    let sum = 0, sumSq = 0, min = Infinity, max = -Infinity, clipped = 0;
    let run = 0, longestFlat = 0, longestFlatAt = 0, prev = null;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) {
      const v = signal[i];
      sum += v; sumSq += v * v;
      if (v < min) min = v;
      if (v > max) max = v;
      if (Math.abs(v) >= o.clipLevel) clipped++;
      if (prev !== null && v === prev) { run++; if (run > longestFlat) { longestFlat = run; longestFlatAt = i; } } else run = 0;
      prev = v;
      sx += i; sy += v; sxx += i * i; sxy += i * v;
    }
    const mean = sum / n;
    const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
    const denom = n * sxx - sx * sx;
    const slope = denom ? (n * sxy - sx * sy) / denom : 0; // per sample
    const driftAcrossWindow = slope * (n - 1);
    const flatSamples = longestFlat ? longestFlat + 1 : 0;
    // A window that does not contain whole periods also leans one way, so drift
    // additionally requires the frame means to move in one direction.
    const series = w.means?.[key] ?? [];
    let up = 0, down = 0;
    for (let i = 1; i < series.length; i++) {
      if (series[i] > series[i - 1]) up++;
      else if (series[i] < series[i - 1]) down++;
    }
    const steps = Math.max(1, up + down);
    const trendAgreement = series.length > 1 ? +Math.max(up, down) / steps : null;
    const flags = [];
    if (std === 0) flags.push('dead_axis');
    // A wholly constant axis is already dead; flatline means a stuck run inside a live one.
    if (flatSamples >= o.maxFlatSamples && !(std === 0 && flatSamples === n)) flags.push('flatline');
    if (clipped) flags.push('clipping');
    // A window holding a whole number of periods cannot lean this far; below half
    // the spread the lean is the truncation of the last period, not sensor drift.
    if (std > 0 && Math.abs(driftAcrossWindow) > 0.5 * std && series.length >= 4 && trendAgreement >= 0.8) flags.push('drift');
    for (const flag of flags) warnings.push(`${flag}_${key}`);
    const round = v => v == null || !Number.isFinite(v) ? null : +v.toPrecision(6);
    axes[key] = {
      samples: n, mean: round(mean), std: round(std), rms: round(Math.sqrt(sumSq / n)),
      min: round(min), max: round(max), peakToPeak: round(max - min),
      clipped, clippedPct: +(100 * clipped / n).toFixed(3),
      longestFlatSamples: flatSamples,
      longestFlatAt: flatSamples ? new Date(firstMs + (longestFlatAt / fs) * 1000).toISOString() : null,
      driftPerHour: round(slope * fs * 3600), driftAcrossWindow: round(driftAcrossWindow),
      driftToStdRatio: std > 0 ? round(Math.abs(driftAcrossWindow) / std) : null,
      trendAgreement,
      flags,
    };
  }
  return { axes, warnings };
}

function signalQuality(db, o) {
  const w = readWaveform(db, o);
  const base = { windowMs: o.windowMs, sampleRateHz: null, samples: 0, frames: 0, windowStart: null,
    coveredMs: 0, clipLevel: o.clipLevel, maxFlatSamples: o.maxFlatSamples, axes: null,
    level: 'unknown', warnings: ['no_waveform'] };
  if (!w.frames || w.x.length < 2) return base;
  const samples = w.x.length;
  const { axes, warnings } = axesQuality(w, o);
  return { ...base, sampleRateHz: +w.sampleRateHz.toPrecision(6), samples, frames: w.frames, windowStart: w.firstAt,
    coveredMs: +(((samples - 1) / w.sampleRateHz) * 1000).toFixed(1), axes,
    level: warnings.length ? 'warning' : 'ok', warnings };
}

// Split [from, to) into equal windows: a long range then costs one waveform read
// per window instead of one giant read that the row limit would cut short.
function windowSpans(o, count) {
  const step = (o.to - o.from) / count;
  const spans = [];
  for (let i = 0; i < count; i++) {
    spans.push({
      from: o.from + Math.round(i * step),
      to: i === count - 1 ? o.to : o.from + Math.round((i + 1) * step),
    });
  }
  return { stepMs: Math.round(step), spans };
}

function hourlyProfile(db, o) {
  const shift = o.utcOffsetMinutes * 60000;
  const bucket = `CAST((((recv_at + ?) / 3600000) % 24) AS INTEGER)`;
  const rows = db.prepare(`WITH ranked AS (
      SELECT ${bucket} AS hour, pga, intensity,
        ROW_NUMBER() OVER (PARTITION BY ${bucket} ORDER BY pga) AS pos,
        COUNT(*) OVER (PARTITION BY ${bucket}) AS total
      FROM frames WHERE ${windowSql} AND ${valid}
    ) SELECT hour, COUNT(*) AS frames, MAX(pga) AS maxPga, AVG(pga) AS avgPga,
      MAX(CASE WHEN pos = CAST(total * 0.5 + 0.999999 AS INTEGER) THEN pga END) AS p50,
      MAX(CASE WHEN pos = CAST(total * 0.95 + 0.999999 AS INTEGER) THEN pga END) AS p95,
      MAX(intensity) AS maxIntensity
    FROM ranked GROUP BY hour ORDER BY hour`).all(shift, shift, shift, o.from, o.to);
  const total = rows.reduce((s, r) => s + r.frames, 0);
  const round = v => v == null || !Number.isFinite(v) ? null : +Number(v).toPrecision(6);
  const hours = rows.map(r => ({
    hour: r.hour,
    frames: r.frames,
    sharePct: total ? +(100 * r.frames / total).toFixed(2) : 0,
    pga: { p50: round(r.p50), p95: round(r.p95), avg: round(r.avgPga), max: round(r.maxPga) },
    maxIntensity: round(r.maxIntensity),
  }));
  const ranked = hours.filter(h => h.pga.p95 != null).sort((a, b) => a.pga.p95 - b.pga.p95);
  const spanDays = +((o.to - o.from) / DAY).toFixed(2);
  const missingHours = [];
  for (let h = 0; h < 24; h++) if (!rows.some(r => r.hour === h)) missingHours.push(h);
  const warnings = [];
  if (!total) warnings.push('no_frames');
  if (spanDays < 3) warnings.push('short_span');
  if (missingHours.length) warnings.push('missing_hours');
  return {
    from: iso(o.from), to: iso(o.to), utcOffsetMinutes: o.utcOffsetMinutes, days: o.days,
    spanDays, frames: total, hourCount: hours.length, hours,
    quietestHour: ranked.length ? ranked[0].hour : null,
    loudestHour: ranked.length ? ranked[ranked.length - 1].hour : null,
    missingHours,
    level: total ? 'ok' : 'unknown', warnings,
  };
}

function qualityTimeline(db, o) {
  const { stepMs, spans } = windowSpans(o, o.windows);
  const entries = [];
  const counts = {};
  let firstWarning = null;
  let analysed = 0;
  for (const span of spans) {
    const w = readWaveform(db, { ...o, from: span.from, to: span.to, windowMs: span.to - span.from });
    const entry = { from: iso(span.from), to: iso(span.to), windowMs: span.to - span.from,
      frames: w.frames, samples: w.x.length,
      sampleRateHz: w.sampleRateHz == null ? null : +w.sampleRateHz.toPrecision(6),
      missing: !w.frames || w.x.length < 2, level: 'unknown', warnings: [], axes: {} };
    if (entry.missing) {
      entry.warnings = ['no_waveform'];
    } else {
      analysed++;
      const q = axesQuality(w, o);
      entry.warnings = q.warnings;
      entry.level = q.warnings.length ? 'warning' : 'ok';
      for (const key of ['x', 'y', 'z']) {
        const a = q.axes[key];
        entry.axes[key] = { flags: a.flags, mean: a.mean, rms: a.rms, clippedPct: a.clippedPct,
          driftPerHour: a.driftPerHour, trendAgreement: a.trendAgreement };
      }
      for (const name of q.warnings) counts[name] = (counts[name] || 0) + 1;
      if (!firstWarning && q.warnings.length) firstWarning = { from: entry.from, to: entry.to, warnings: q.warnings };
    }
    entries.push(entry);
  }
  const flagCounts = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([flag, windows]) => ({ flag, windows }));
  const warnings = [];
  if (!analysed) warnings.push('no_waveform');
  else if (analysed < entries.length) warnings.push('windows_without_waveform');
  return {
    from: iso(o.from), to: iso(o.to), windows: o.windows, stepMs, stepSpan: stepMs,
    analysed, clipLevel: o.clipLevel, maxFlatSamples: o.maxFlatSamples,
    level: !analysed ? 'unknown' : flagCounts.length ? 'warning' : 'ok',
    flagCounts, firstWarning, warnings, entries,
  };
}

// One window of spectral content: dominant frequency, centroid and band shares.
function spectralWindow(w, o) {
  if (!w.frames || w.x.length < 8) return null;
  const fs = w.sampleRateHz;
  const axes = o.axis === 'vector' ? ['x', 'y', 'z'] : [o.axis];
  let full = null;
  for (const a of axes) {
    const s = powerSpectrum(w[a], fs);
    if (!full) full = { psd: s.psd, df: s.df };
    else for (let k = 0; k < full.psd.length; k++) full.psd[k] += s.psd[k];
  }
  const { bands, totalEnergy } = bandShares(full);
  let energy = 0, weighted = 0, peak = -1, peakFrequencyHz = 0;
  for (let k = 1; k < full.psd.length; k++) {
    const p = full.psd[k];
    energy += p;
    weighted += p * k * full.df;
    if (p > peak) { peak = p; peakFrequencyHz = k * full.df; }
  }
  return { sampleRateHz: fs, samples: w.x.length, totalEnergy, bands,
    centroidHz: energy ? weighted / energy : null, peakFrequencyHz };
}

function spectralTrend(db, o) {
  const { stepMs, spans } = windowSpans(o, o.windows);
  const entries = [];
  let first = null, last = null;
  const bandWeight = {};
  let bandEnergy = 0;
  for (const span of spans) {
    const w = readWaveform(db, { ...o, from: span.from, to: span.to, windowMs: span.to - span.from });
    const s = spectralWindow(w, o);
    if (!s) {
      entries.push({ from: iso(span.from), to: iso(span.to), frames: w.frames, missing: true });
      continue;
    }
    const entry = { from: iso(span.from), to: iso(span.to), frames: w.frames, missing: false,
      samples: s.samples, sampleRateHz: +s.sampleRateHz.toPrecision(6),
      totalEnergy: +s.totalEnergy.toPrecision(6), bands: s.bands,
      centroidHz: s.centroidHz == null ? null : +s.centroidHz.toFixed(3),
      peakFrequencyHz: +s.peakFrequencyHz.toFixed(3) };
    entries.push(entry);
    for (const [name, share] of Object.entries(s.bands)) bandWeight[name] = (bandWeight[name] || 0) + share * s.totalEnergy;
    bandEnergy += s.totalEnergy;
    if (entry.centroidHz != null) {
      if (!first) first = { at: entry.from, centroidHz: entry.centroidHz };
      last = { at: entry.from, centroidHz: entry.centroidHz };
    }
  }
  const analysed = entries.filter(e => !e.missing).length;
  const averageBandShares = {};
  for (const [name, weight] of Object.entries(bandWeight)) averageBandShares[name] = bandEnergy ? +(weight / bandEnergy).toFixed(4) : 0;
  const dominantBand = Object.entries(averageBandShares).sort((a, b) => b[1] - a[1])[0];
  const changeHz = first && last ? +(last.centroidHz - first.centroidHz).toFixed(3) : null;
  const hours = (o.to - o.from) / 3600000;
  const warnings = [];
  if (!analysed) warnings.push('no_waveform');
  else if (analysed < 2) warnings.push('too_few_windows');
  if (analysed && analysed < entries.length) warnings.push('windows_without_waveform');
  return {
    from: iso(o.from), to: iso(o.to), windows: o.windows, stepMs, axis: o.axis, analysed,
    centroid: { first, last, changeHz, changePerHourHz: changeHz == null || !hours ? null : +(changeHz / hours).toFixed(4) },
    averageBandShares, dominantBand: dominantBand ? { band: dominantBand[0], share: dominantBand[1] } : null,
    level: !analysed ? 'unknown' : 'ok', warnings, entries,
  };
}

// Nearest-rank percentile of an ascending array; the analysis tools all use the
// same definition so a P95 means the same thing everywhere.
function nearestRank(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

// Absolute energy per band for one spectrum, unlike bandShares which normalises.
function bandEnergiesOf(full) {
  const energies = BANDS.map(() => 0);
  for (let k = 0; k < full.psd.length; k++) {
    const f = k * full.df, e = full.psd[k] * full.df;
    for (let i = 0; i < BANDS.length; i++) if (f >= BANDS[i][0] && f < BANDS[i][1]) energies[i] += e;
  }
  const bands = {};
  BANDS.forEach(([lo, hi], i) => { bands[`${lo}-${hi}Hz`] = +energies[i].toPrecision(6); });
  return bands;
}

function noiseSpectrumPdf(db, o) {
  const { stepMs, spans } = windowSpans(o, o.windows);
  const samples = {};
  let analysed = 0;
  let fs = null;
  for (const span of spans) {
    const w = readWaveform(db, { ...o, from: span.from, to: span.to, windowMs: span.to - span.from });
    if (!w.frames || w.x.length < 8) continue;
    const axes = o.axis === 'vector' ? ['x', 'y', 'z'] : [o.axis];
    let full = null;
    for (const a of axes) {
      const s = powerSpectrum(w[a], w.sampleRateHz);
      if (!full) full = { psd: s.psd, df: s.df };
      else for (let k = 0; k < full.psd.length; k++) full.psd[k] += s.psd[k];
    }
    fs ??= w.sampleRateHz;
    analysed++;
    for (const [name, energy] of Object.entries(bandEnergiesOf(full))) (samples[name] ??= []).push(energy);
  }
  const bands = [];
  for (const [name, values] of Object.entries(samples)) {
    values.sort((a, b) => a - b);
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    const p50 = nearestRank(values, 0.5), p90 = nearestRank(values, 0.9), p99 = nearestRank(values, 0.99);
    bands.push({
      band: name,
      samples: values.length,
      mean: +mean.toPrecision(6),
      p50, p90, p99, max: values[values.length - 1],
      // How far above its own typical level a band reaches: a band that only
      // occasionally wakes up has a large ratio even when its median is low.
      spreadP99P50: p50 > 0 ? +(p99 / p50).toFixed(3) : null,
    });
  }
  const warnings = [];
  if (!analysed) warnings.push('no_waveform');
  else if (analysed < 2) warnings.push('too_few_windows');
  if (analysed && analysed < spans.length) warnings.push('windows_without_waveform');
  return {
    from: iso(o.from), to: iso(o.to), windows: o.windows, stepMs, axis: o.axis, analysed,
    sampleRateHz: fs == null ? null : +fs.toPrecision(6),
    bands,
    level: !analysed ? 'unknown' : 'ok', warnings,
  };
}

function receiveBuckets(o, column = 'recv_at') {
  const span = o.to - o.from;
  const count = Math.min(o.buckets, span);
  // Assign frames using the exact range width. Round the displayed boundaries
  // up to the first integer millisecond assigned to each bucket.
  return {
    count, bucketMs: span / count,
    sql: `CAST((${column} - ?) * ? / ? AS INTEGER)`,
    params: [o.from, count, span, o.from, o.to],
    at: index => o.from + Math.ceil(index * span / count),
  };
}

function dataPresenceMap(db, o) {
  const { count, bucketMs, sql, params, at } = receiveBuckets(o);
  const expected = Math.max(1, bucketMs / o.frameMs);
  const rows = db.prepare(`SELECT ${sql} AS bucket,
      COUNT(*) AS frames,
      SUM(CASE WHEN ${valid} THEN 1 ELSE 0 END) AS valid,
      SUM(CASE WHEN wav IS NOT NULL AND n > 0 THEN 1 ELSE 0 END) AS waveform,
      COALESCE(SUM(n), 0) AS samples
    FROM frames WHERE ${windowSql} GROUP BY bucket ORDER BY bucket`)
    .all(...params);
  const byBucket = new Map(rows.map(r => [r.bucket, r]));
  const buckets = [];
  let empty = 0;
  let longestEmpty = 0, longestEmptyMs = 0, longestEmptyFrom = null;
  let run = 0, runStart = null;
  for (let i = 0; i < count; i++) {
    const from = at(i), to = at(i + 1);
    const r = byBucket.get(i);
    const frames = r ? r.frames : 0;
    const entry = {
      from: iso(from), to: iso(to),
      frames,
      valid: r ? r.valid : 0,
      waveform: r ? r.waveform : 0,
      samples: r ? r.samples : 0,
      framesPct: +(Math.min(1, frames / Math.max(1, (to - from) / o.frameMs)) * 100).toFixed(1),
      waveformPct: frames ? +((r.waveform / frames) * 100).toFixed(1) : 0,
      empty: frames === 0,
    };
    if (entry.empty) {
      if (run === 0) runStart = from;
      empty++;
      run++;
      if (to - runStart > longestEmptyMs) {
        longestEmpty = run;
        longestEmptyMs = to - runStart;
        longestEmptyFrom = iso(runStart);
      }
    } else {
      run = 0;
      runStart = null;
    }
    buckets.push(entry);
  }
  const emptyPct = +(100 * empty / count).toFixed(1);
  const warnings = [];
  if (empty === count) warnings.push('no_frames');
  else if (emptyPct > 10) warnings.push('many_empty_buckets');
  return {
    from: iso(o.from), to: iso(o.to), bucketCount: count, bucketMs, expectedFrames: +expected.toFixed(2),
    frames: rows.reduce((s, r) => s + r.frames, 0),
    summary: {
      buckets: count, emptyBuckets: empty, emptyPct,
      longestEmptyBuckets: longestEmpty,
      longestEmptyMs,
      longestEmptyFrom,
    },
    level: empty === count ? 'unknown' : emptyPct > 10 ? 'warning' : 'ok',
    warnings, buckets,
  };
}

// peak_at is TEXT. save_events writes ISO timestamps, but older direct inserts
// can contain epoch milliseconds stored as decimal strings by SQLite.
export function eventPeakIso(value) {
  if (value == null || String(value).trim() === '') return null;
  const numeric = Number(value);
  const ms = Number.isFinite(numeric) ? numeric : Date.parse(value);
  return Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime()) ? iso(ms) : null;
}

// Event rows: the worker sees the same SQLite file as the store, so the table is
// read directly instead of routing the request back through the main thread.
function storedEvents(db, o) {
  const conditions = [];
  const params = [];
  if (o.from != null) {
    conditions.push('start_at >= ?');
    params.push(o.from);
  }
  if (o.to != null) {
    conditions.push('start_at < ?');
    params.push(o.to);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  try {
    const rows = db.prepare(`SELECT id, start_at AS startAt, end_at AS endAt, first_row_id AS firstRowId,
        last_row_id AS lastRowId, triggered_frames AS triggeredFrames, max_pga AS maxPga, peak_at AS peakAt
      FROM events ${where} ORDER BY start_at DESC, id DESC LIMIT ?`).all(...params, o.limit);
    // Row values may be null or stored as text depending on how the event was
    // written, so normalise before any of them reach a date constructor.
    const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
    return rows.map(r => ({ ...r, startAt: num(r.startAt), endAt: num(r.endAt), peakAt: eventPeakIso(r.peakAt) }));
  } catch {
    return null;
  }
}

// Row IDs disambiguate simultaneous frames. The receive bounds exclude IDs
// reused by SQLite after retention emptied the frames table.
export const eventFrameWhere = 'id BETWEEN ? AND ? AND recv_at >= ? AND recv_at < ?';

// Three-axis summed spectrum of one stored event, with the sample rate derived
// from the rows themselves because the database does not store it.
function eventSpectrum(db, event, frameMs) {
  const rows = db.prepare(`SELECT recv_at, n, wav FROM frames
    WHERE ${eventFrameWhere} AND wav IS NOT NULL AND n > 0 ORDER BY recv_at, id LIMIT 200`)
    .all(event.firstRowId, event.lastRowId, event.startAt, event.endAt);
  const x = [], y = [], z = [];
  let first = null, last = null;
  for (const r of rows) {
    const buf = Buffer.from(r.wav);
    if (buf.length < r.n * 12) continue;
    if (first == null) first = r.recv_at;
    last = r.recv_at;
    for (let i = 0; i < r.n; i++) {
      x.push(buf.readFloatLE(i * 12));
      y.push(buf.readFloatLE(i * 12 + 4));
      z.push(buf.readFloatLE(i * 12 + 8));
    }
  }
  if (x.length < 8) return null;
  const fs = x.length * 1000 / Math.max(frameMs, last - first + frameMs);
  let full = null;
  for (const signal of [x, y, z]) {
    const s = powerSpectrum(signal, fs);
    if (!full) full = { psd: s.psd, df: s.df };
    else for (let k = 0; k < full.psd.length; k++) full.psd[k] += s.psd[k];
  }
  let energy = 0, weighted = 0, peak = -1, peakFrequencyHz = 0;
  for (let k = 1; k < full.psd.length; k++) {
    const p = full.psd[k];
    energy += p;
    weighted += p * k * full.df;
    if (p > peak) { peak = p; peakFrequencyHz = k * full.df; }
  }
  return { psd: full.psd, df: full.df, fs, samples: x.length,
    centroidHz: energy ? weighted / energy : null, peakFrequencyHz };
}

// Equal-width bands up to hiHz, normalised so two events can be compared by shape
// regardless of how loud each one was.
function rebinShares(full, bins, hiHz) {
  const sums = new Array(bins).fill(0);
  let total = 0;
  for (let k = 1; k < full.psd.length; k++) {
    const f = k * full.df;
    if (f >= hiHz) break;
    const b = Math.min(bins - 1, Math.floor((f / hiHz) * bins));
    const e = full.psd[k] * full.df;
    sums[b] += e;
    total += e;
  }
  return { bands: sums.map(v => total ? +(v / total).toFixed(4) : 0), totalEnergy: +total.toPrecision(6) };
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : null;
}

function eventSimilarity(db, o) {
  const rows = storedEvents(db, o);
  const empty = { limit: o.limit, bins: o.bins, minSimilarity: o.minSimilarity,
    eventCount: rows?.length ?? 0, analysed: 0, bandHighHz: null,
    events: [], pairs: [], groups: [], ungrouped: [], level: 'unknown' };
  if (!rows) return { ...empty, warnings: ['no_events_table'] };
  const spectra = [];
  for (const r of rows) {
    const s = eventSpectrum(db, r, o.frameMs);
    if (s) spectra.push({ event: r, spectrum: s });
  }
  if (!spectra.length) return { ...empty, warnings: [rows.length ? 'too_few_events' : 'no_events'] };
  // Events must be compared on the same frequency axis, so use the lowest
  // Nyquist among them and the same band count for every event.
  const hiHz = Math.min(25, Math.min(...spectra.map(s => s.spectrum.fs / 2)));
  const events = spectra.map(({ event, spectrum }) => {
    const { bands, totalEnergy } = rebinShares(spectrum, o.bins, hiHz);
    return {
      eventId: event.id,
      startAt: iso(event.startAt),
      durationMs: event.endAt - event.startAt,
      triggeredFrames: event.triggeredFrames,
      maxPga: event.maxPga,
      peakAt: event.peakAt,
      samples: spectrum.samples,
      sampleRateHz: +spectrum.fs.toPrecision(6),
      totalEnergy,
      centroidHz: spectrum.centroidHz == null ? null : +spectrum.centroidHz.toFixed(3),
      peakFrequencyHz: +spectrum.peakFrequencyHz.toFixed(3),
      bands,
    };
  });
  const bandHighHz = +hiHz.toFixed(3);
  if (events.length === 1) {
    const warnings = ['too_few_events'];
    if (rows.length > 1) warnings.push('events_without_waveform');
    return { ...empty, analysed: 1, bandHighHz, events, ungrouped: [events[0].eventId], warnings };
  }
  const pairs = [];
  for (let i = 0; i < events.length; i++) {
    for (let j = i + 1; j < events.length; j++) {
      const similarity = cosine(events[i].bands, events[j].bands);
      if (similarity != null && similarity >= o.minSimilarity) {
        pairs.push({ a: events[i].eventId, b: events[j].eventId, similarity: +similarity.toFixed(4) });
      }
    }
  }
  // Groups are connected components at the requested similarity: A alike B and
  // B alike C puts all three together even when A and C fall below the threshold.
  const parent = new Map(events.map(e => [e.eventId, e.eventId]));
  const find = id => (parent.get(id) === id ? id : (parent.set(id, find(parent.get(id))), parent.get(id)));
  for (const p of pairs) {
    const a = find(p.a), b = find(p.b);
    if (a !== b) parent.set(a, b);
  }
  const members = new Map();
  for (const e of events) {
    const root = find(e.eventId);
    if (!members.has(root)) members.set(root, []);
    members.get(root).push(e.eventId);
  }
  const groups = [];
  for (const ids of members.values()) {
    if (ids.length < 2) continue;
    const inner = pairs.filter(p => ids.includes(p.a) && ids.includes(p.b));
    groups.push({
      members: ids.sort((a, b) => a - b),
      size: ids.length,
      meanSimilarity: +(inner.reduce((s, p) => s + p.similarity, 0) / inner.length).toFixed(4),
    });
  }
  const grouped = new Set(groups.flatMap(g => g.members));
  const warnings = [];
  if (rows.length > spectra.length) warnings.push('events_without_waveform');
  if (!pairs.length) warnings.push('no_similar_pairs');
  return {
    ...empty, analysed: events.length, bandHighHz,
    events, pairs, groups,
    ungrouped: events.map(e => e.eventId).filter(id => !grouped.has(id)),
    level: 'ok', warnings,
  };
}

function latencyProfile(db, o) {
  const { count, bucketMs, sql, params, at } = receiveBuckets(o);
  const rows = db.prepare(`WITH raw AS (
      SELECT ${sql} AS b, recv_at - ts AS ms FROM frames WHERE ${windowSql} AND ts IS NOT NULL
    ), ranked AS (
      SELECT b, ms, ROW_NUMBER() OVER (PARTITION BY b ORDER BY ms) AS pos, COUNT(*) OVER (PARTITION BY b) AS total FROM raw
    ) SELECT b, COUNT(*) AS frames, AVG(ms) AS meanMs, MIN(ms) AS minMs, MAX(ms) AS maxMs,
      MAX(CASE WHEN pos = CAST(total * 0.5 + 0.999999 AS INTEGER) THEN ms END) AS p50Ms,
      MAX(CASE WHEN pos = CAST(total * 0.95 + 0.999999 AS INTEGER) THEN ms END) AS p95Ms
    FROM ranked GROUP BY b ORDER BY b`).all(...params);
  const round = v => v == null || !Number.isFinite(v) ? null : +v.toPrecision(6);
  const buckets = rows.map(r => ({
    from: iso(at(r.b)), to: iso(at(r.b + 1)),
    frames: r.frames,
    meanMs: round(r.meanMs), p50Ms: round(r.p50Ms), p95Ms: round(r.p95Ms),
    minMs: round(r.minMs), maxMs: round(r.maxMs),
  }));
  const clockAhead = db.prepare(`SELECT COUNT(*) AS c FROM frames WHERE ${windowSql} AND ts IS NOT NULL AND recv_at < ts`)
    .get(o.from, o.to).c;
  // A least-squares line through the bucket means shows whether the offset is
  // stable transport delay or the device clock is walking away. Use the SQL
  // bucket number as x, not the array index: a range with empty buckets would
  // otherwise squeeze the missing time out of the slope.
  let driftPerDay = null;
  if (rows.length >= 2) {
    const n = rows.length;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const r of rows) { sx += r.b; sy += r.meanMs; sxx += r.b * r.b; sxy += r.b * r.meanMs; }
    const denom = n * sxx - sx * sx;
    const slope = denom ? (n * sxy - sx * sy) / denom : 0;
    // slope is ms per bucket and one bucket spans bucketMs, so a day holds
    // 86400000 / bucketMs of them.
    driftPerDay = round(slope * 86400000 / bucketMs);
  }
  const warnings = [];
  if (!rows.length) warnings.push('no_frames');
  if (clockAhead > 0) warnings.push('device_clock_ahead');
  const p50s = buckets.map(b => b.p50Ms).filter(v => v != null).sort((a, b) => a - b);
  const median = p50s.length ? p50s[Math.floor(p50s.length / 2)] : null;
  return {
    from: iso(o.from), to: iso(o.to), bucketCount: count, bucketMs,
    frames: rows.reduce((s, r) => s + r.frames, 0),
    medianOffsetMs: median, driftPerDayMs: driftPerDay, clockAheadFrames: clockAhead,
    buckets, level: rows.length ? 'ok' : 'unknown', warnings,
  };
}

function alertLoadForecast(db, o) {
  const LIMIT = 20000;
  const rows = db.prepare(`SELECT recv_at, pga FROM frames
    WHERE ${windowSql} AND ${valid} AND pga >= ? ORDER BY recv_at, id LIMIT ?`)
    .all(o.from, o.to, o.threshold, LIMIT + 1);
  const truncated = rows.length > LIMIT;
  const triggers = truncated ? rows.slice(0, LIMIT) : rows;
  const totalFrames = db.prepare(`SELECT COUNT(*) AS c FROM frames WHERE ${windowSql} AND ${valid}`)
    .get(o.from, o.to).c;
  const shift = o.utcOffsetMinutes * 60000;
  const day = new Map();
  let alerts = 0, suppressed = 0, lastAlert = null, maxPga = null;
  const intervals = [];
  for (const r of triggers) {
    if (maxPga == null || r.pga > maxPga) maxPga = r.pga;
    const key = iso(r.recv_at + shift).slice(0, 10);
    const entry = day.get(key) ?? { date: key, alerts: 0, suppressed: 0, maxPga: null };
    day.set(key, entry);
    if (entry.maxPga == null || r.pga > entry.maxPga) entry.maxPga = +r.pga.toPrecision(6);
    if (lastAlert == null || r.recv_at - lastAlert >= o.cooldownMs) {
      if (lastAlert != null) intervals.push(r.recv_at - lastAlert);
      alerts++;
      entry.alerts++;
      lastAlert = r.recv_at;
    } else {
      suppressed++;
      entry.suppressed++;
    }
  }
  const spanDays = (o.to - o.from) / DAY;
  intervals.sort((a, b) => a - b);
  const warnings = [];
  if (!totalFrames) warnings.push('no_frames');
  else if (!alerts) warnings.push('no_triggers');
  if (spanDays < 1) warnings.push('short_span');
  if (truncated) warnings.push('truncated_scan');
  return {
    from: iso(o.from), to: iso(o.to), threshold: o.threshold, cooldownMs: o.cooldownMs,
    utcOffsetMinutes: o.utcOffsetMinutes, frames: totalFrames,
    triggeredFrames: triggers.length, alerts, suppressed,
    triggeredSharePct: totalFrames ? +(100 * triggers.length / totalFrames).toFixed(3) : 0,
    alertsPerDay: spanDays > 0 ? +(alerts / spanDays).toFixed(3) : null,
    meanIntervalBetweenAlertsMs: intervals.length
      ? Math.round(intervals.reduce((s, v) => s + v, 0) / intervals.length) : null,
    medianIntervalBetweenAlertsMs: nearestRank(intervals, 0.5),
    maxPga: maxPga == null ? null : +maxPga.toPrecision(6),
    days: [...day.values()].sort((a, b) => a.date.localeCompare(b.date)),
    level: !totalFrames ? 'unknown' : 'ok', warnings,
  };
}

function thresholdSweep(db, o) {
  const results = [];
  const warnings = [];
  let anyNoFrames = false, anyTruncated = false;
  for (const threshold of o.thresholds) {
    const r = alertLoadForecast(db, { ...o, threshold });
    if (r.frames === 0) anyNoFrames = true;
    if (r.warnings.includes('truncated_scan')) anyTruncated = true;
    for (const w of r.warnings) if (!warnings.includes(w)) warnings.push(w);
    results.push({ threshold, triggeredFrames: r.triggeredFrames, alerts: r.alerts, suppressed: r.suppressed, alertsPerDay: r.alertsPerDay, meanIntervalBetweenAlertsMs: r.meanIntervalBetweenAlertsMs });
  }
  const level = anyNoFrames ? 'unknown' : (anyTruncated || results.every(r => r.alerts === 0)) ? 'warning' : 'ok';
  return { thresholds: results, cooldownMs: o.cooldownMs, warnings, level };
}

function thresholdDrift(db, o) {
  const { spans, stepMs } = windowSpans(o, o.windows);
  const entries = [];
  for (const span of spans) {
    const r = adaptiveThreshold(db, { ...o, from: span.from, to: span.to });
    entries.push({ from: iso(span.from), to: iso(span.to), recommended: r.recommended ?? null, recommendedSource: r.recommendedSource ?? null });
  }
  const valid = entries.filter(e => e.recommended != null);
  const first = valid.length ? valid[0].recommended : null;
  const last = valid.length ? valid[valid.length - 1].recommended : null;
  const changePct = first == null || last == null || first === 0 ? null : 100 * (last - first) / first;
  const changePerDay = first == null || last == null ? null : (last - first) / ((o.to - o.from) / DAY);
  const warnings = [];
  if (!valid.length) warnings.push('no_frames');
  else if (valid.length < entries.length) warnings.push('windows_without_data');
  if (changePct != null && Math.abs(changePct) > 50) warnings.push('unstable_threshold');
  const level = !valid.length ? 'unknown' : changePct != null && Math.abs(changePct) > 50 ? 'warning' : 'ok';
  return { windows: o.windows, stepMs, quantile: o.quantile, margin: o.margin, entries, first, last, changePct, changePerDay, warnings, level };
}

function spectrogram(db, o) {
  const { stepMs, spans } = windowSpans(o, o.windows);
  const rows = [];
  let analysed = 0;
  let minFs = null, maxFs = null;
  for (const span of spans) {
    const w = readWaveform(db, { ...o, from: span.from, to: span.to, windowMs: span.to - span.from });
    if (!w.frames || w.x.length < 8) {
      rows.push({ span, psd: null, df: null });
      continue;
    }
    const axes = o.axis === 'vector' ? ['x', 'y', 'z'] : [o.axis];
    let full = null;
    for (const a of axes) {
      const s = powerSpectrum(w[a], w.sampleRateHz);
      if (!full) full = { psd: s.psd, df: s.df };
      else for (let k = 0; k < full.psd.length; k++) full.psd[k] += s.psd[k];
    }
    analysed++;
    minFs = minFs == null ? w.sampleRateHz : Math.min(minFs, w.sampleRateHz);
    maxFs = maxFs == null ? w.sampleRateHz : Math.max(maxFs, w.sampleRateHz);
    rows.push({ span, psd: full.psd, df: full.df });
  }
  // One shared frequency axis for every row: the lowest sample rate in the
  // range caps highHz, so band edges stay comparable when the rate changes.
  const highHz = minFs == null ? null : Math.min(o.maxHz ?? 25, minFs / 2);
  const grid = rows.map(r => {
    if (!r.psd) return { from: iso(r.span.from), to: iso(r.span.to), missing: true, bands: [], totalEnergy: null };
    const bands = new Array(o.bins).fill(0);
    if (highHz > 0) {
      for (let k = 1; k < r.psd.length; k++) {
        if (k * r.df >= highHz) break;
        const idx = Math.min(o.bins - 1, Math.floor((k * r.df / highHz) * o.bins));
        bands[idx] += r.psd[k] * r.df;
      }
    }
    return { from: iso(r.span.from), to: iso(r.span.to), missing: false,
      bands: bands.map(v => +v.toPrecision(6)), totalEnergy: +bands.reduce((s, v) => s + v, 0).toPrecision(6) };
  });
  const warnings = [];
  if (!analysed) warnings.push('no_waveform');
  else {
    if (analysed < spans.length) warnings.push('windows_without_waveform');
    if (maxFs > minFs) warnings.push('sample_rate_changed');
  }
  return {
    windows: o.windows, bins: o.bins, stepMs, axis: o.axis,
    highHz: highHz == null ? null : +highHz.toPrecision(6),
    binHz: highHz == null || !highHz ? null : +(highHz / o.bins).toPrecision(6),
    sampleRateHz: minFs == null ? null : +minFs.toPrecision(6),
    analysed, grid, warnings, level: warnings.length ? 'warning' : 'ok',
  };
}

function pgaHistogram(db, o) {
  const filter = o.maxPga !== undefined ? ' AND pga <= ?' : '';
  const filterParams = o.maxPga !== undefined ? [o.maxPga] : [];
  // Aggregate in SQLite: a long range must not load every PGA into memory.
  const agg = db.prepare(`SELECT COUNT(*) AS frames, MIN(pga) AS minPga, MAX(pga) AS maxPga
    FROM frames WHERE ${windowSql} AND ${valid}${filter}`).get(o.from, o.to, ...filterParams);
  if (!agg.frames) {
    return { frames: 0, bins: [], min: null, max: null, warnings: ['no_frames'], level: 'unknown' };
  }
  const actualMin = agg.minPga, actualMax = agg.maxPga;
  // Log-spaced bins need a positive low edge; zero-PGA frames fall in bin 0.
  const lo = actualMin > 0 ? actualMin : actualMax > 0 ? actualMax / 1000 : 1e-9;
  const hi = actualMax > lo ? actualMax : lo * 1.001;
  const edges = Array.from({ length: o.bins + 1 }, (_, i) => i === o.bins ? hi : lo * Math.pow(hi / lo, i / o.bins));
  // Placeholder order follows the SQL text: CASE edges, then the window, then the filter.
  const cases = [], params = [];
  for (let i = 0; i < o.bins - 1; i++) { cases.push(`WHEN pga <= ? THEN ${i}`); params.push(edges[i + 1]); }
  const grouped = db.prepare(`SELECT CASE ${cases.join(' ')} ELSE ${o.bins - 1} END AS b, COUNT(*) AS c
    FROM frames WHERE ${windowSql} AND ${valid}${filter} GROUP BY b`).all(...params, o.from, o.to, ...filterParams);
  const bins = edges.slice(0, o.bins).map((low, i) => ({ low, high: edges[i + 1], count: 0, pct: 0 }));
  for (const r of grouped) bins[r.b].count = Number(r.c);
  for (const b of bins) b.pct = +(100 * b.count / Number(agg.frames)).toFixed(2);
  return { frames: Number(agg.frames), bins, min: actualMin, max: actualMax, warnings: [], level: 'ok' };
}

function activityHeatmap(db, o) {
  const shift = o.utcOffsetMinutes * 60000;
  // Aggregate per local day/hour cell in SQLite; only grouped rows come back.
  const grouped = db.prepare(`SELECT CAST((recv_at + ?) / 86400000 AS INTEGER) AS d,
      CAST((recv_at + ?) / 3600000 AS INTEGER) AS hb, COUNT(*) AS c, MAX(pga) AS maxPga
    FROM frames WHERE ${windowSql} AND ${valid} GROUP BY d, hb`).all(shift, shift, o.from, o.to);
  const startDay = Math.floor((o.from + shift) / DAY);
  const endDay = Math.floor((o.to - 1 + shift) / DAY);
  const days = [];
  for (let d = startDay; d <= endDay; d++) {
    const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0, maxPga: null }));
    days.push({ date: iso(d * DAY).slice(0, 10), total: 0, hours });
  }
  for (const r of grouped) {
    const dayEntry = days[r.d - startDay];
    if (!dayEntry) continue;
    const cell = dayEntry.hours[r.hb - r.d * 24];
    if (!cell) continue;
    cell.count = Number(r.c);
    cell.maxPga = r.maxPga;
    dayEntry.total += Number(r.c);
  }
  let peak = null;
  for (const day of days) {
    for (const cell of day.hours) {
      if (cell.count > 0 && (!peak || cell.count > peak.count)) peak = { date: day.date, hour: cell.hour, count: cell.count, maxPga: cell.maxPga };
    }
  }
  const warnings = [];
  if (!grouped.length) warnings.push('no_frames');
  if (days.length > 92) warnings.push('many_days');
  return { utcOffsetMinutes: o.utcOffsetMinutes, days, peak, warnings, level: grouped.length ? 'ok' : 'unknown' };
}

function recordingSegments(db, o) {
  const rows = db.prepare(`SELECT recv_at, n, pga FROM frames
    WHERE ${windowSql} AND ${valid} ORDER BY recv_at, id`).all(o.from, o.to);
  const segments = [];
  let current = null;
  for (const r of rows) {
    if (!current || r.recv_at - current.lastAt > o.maxGapMs) {
      if (current) current.to = Math.min(current.to, r.recv_at);
      current = { from: r.recv_at, to: r.recv_at, lastAt: r.recv_at, frames: 0, samples: 0, maxPga: null };
      segments.push(current);
    }
    current.to = Math.min(o.to, r.recv_at + o.frameMs);
    current.lastAt = r.recv_at;
    current.frames++;
    current.samples += r.n;
    if (current.maxPga == null || r.pga > current.maxPga) current.maxPga = r.pga;
  }
  const mapped = segments.map(s => ({
    from: iso(s.from), to: iso(s.to), durationMs: s.to - s.from,
    frames: s.frames, samples: s.samples, maxPga: s.maxPga == null ? null : +s.maxPga.toPrecision(6),
  }));
  const longest = mapped.reduce((best, s) => (!best || s.durationMs > best.durationMs ? s : best), null);
  const coveredMs = mapped.reduce((sum, s) => sum + s.durationMs, 0);
  const rangeMs = o.to - o.from;
  const warnings = [];
  if (!rows.length) warnings.push('no_frames');
  else if (mapped.length > 1) warnings.push('recording_interrupted');
  return {
    from: iso(o.from), to: iso(o.to), maxGapMs: o.maxGapMs,
    frames: rows.length, segments: mapped.length,
    longest: longest ? { from: longest.from, to: longest.to, durationMs: longest.durationMs } : null,
    coveragePct: rangeMs > 0 ? +(Math.min(100, 100 * coveredMs / rangeMs)).toFixed(2) : null,
    segmentList: mapped.sort((a, b) => b.durationMs - a.durationMs).slice(0, o.limit),
    level: rows.length ? mapped.length > 1 ? 'warning' : 'ok' : 'unknown', warnings,
  };
}

function dataRecovery(db, o) {
  const hasLog = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gap_log'").get();
  const rows = hasLog ? db.prepare(`SELECT at_ms AS atMs, kind, missing_ids AS missingIds, details
    FROM gap_log WHERE at_ms >= ? AND at_ms < ? ORDER BY at_ms, id`).all(o.from, o.to) : [];
  const storedFrame = db.prepare('SELECT 1 FROM frames WHERE recv_at = ? AND frame_id = ? AND ts = ? LIMIT 1');
  const counts = new Map();
  const incidents = [];
  const skipped = [];
  const confirmed = new Set();
  let missingIds = 0, recoveredIds = 0, droppedFrames = 0;
  for (const [i, r] of rows.entries()) {
    counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
    missingIds += r.missingIds;
    let details = {};
    try { details = JSON.parse(r.details) ?? {}; } catch { /* keep {} */ }
    const dropped = Number.isSafeInteger(details.droppedFrames) && details.droppedFrames > 0 ? details.droppedFrames : 0;
    droppedFrames += dropped;
    if (i >= rows.length - o.limit) {
      incidents.push({ at: iso(r.atMs), kind: r.kind, missingIds: r.missingIds,
        replayed: details.replayed === true, afterReconnect: details.afterReconnect === true,
        request: details.requestedAfter ?? null, advertised: details.advertisedRange ?? null, droppedFrames: dropped });
    }

    // A reboot can reuse frame IDs, so only the current boot's skipped IDs are
    // candidates for replay; a reconnect or stall keeps the same cursor.
    if (r.kind === 'boot_change' || r.kind === 'receiver_stopped') {
      skipped.length = 0;
      confirmed.clear();
      continue;
    }
    const { firstMissingId, lastMissingId, frameId, deviceTs } = details;
    if (r.kind === 'missing_ids' && Number.isSafeInteger(firstMissingId) && Number.isSafeInteger(lastMissingId) &&
        lastMissingId >= firstMissingId && lastMissingId - firstMissingId + 1 === r.missingIds) {
      skipped.push([firstMissingId, lastMissingId]);
    }
    if (details.replayed === true && Number.isSafeInteger(frameId) && Number.isSafeInteger(deviceTs) && !confirmed.has(frameId) &&
        skipped.some(([first, last]) => frameId >= first && frameId <= last) && storedFrame.get(r.atMs, frameId, deviceTs)) {
      confirmed.add(frameId);
      recoveredIds++;
    }
  }
  const warnings = [];
  if (!rows.length) warnings.push(hasLog ? 'no_incidents' : 'no_gap_log');
  if (counts.has('decode_error')) warnings.push('decode_errors');
  if (droppedFrames > 0) warnings.push('frames_dropped');
  if (missingIds > recoveredIds) warnings.push('unrecovered_ids');
  return {
    from: iso(o.from), to: iso(o.to), total: rows.length, counts: Object.fromEntries(counts),
    missingIds, recoveredIds,
    recoveryPct: missingIds ? +(100 * recoveredIds / missingIds).toFixed(2) : null,
    reconnects: counts.get('disconnect') ?? 0, stalls: counts.get('stall') ?? 0,
    writerRetries: counts.get('writer_retry') ?? 0, droppedFrames,
    incidents: incidents.reverse(),
    level: !rows.length ? 'unknown' : warnings.length ? 'warning' : 'ok',
    warnings,
  };
}

function restartImpact(db, o) {
  const observedTo = Math.min(o.to, o.now + 1);
  const status = db.prepare(`SELECT ts, uptime_s AS uptimeS FROM status_log
    WHERE ts >= ? AND ts < ? ORDER BY ts`).all(o.from, observedTo);
  const restarts = [];
  for (let i = 1; i < status.length; i++) {
    if (status[i].uptimeS == null || status[i - 1].uptimeS == null) continue;
    if (status[i].uptimeS < status[i - 1].uptimeS) {
      restarts.push({ at: status[i].ts, fromS: status[i - 1].uptimeS, toS: status[i].uptimeS });
    }
  }
  const firstFrame = db.prepare(`SELECT recv_at FROM frames WHERE ${windowSql} AND ${valid} ORDER BY recv_at LIMIT 1`);
  const mapped = restarts.map(r => {
    const next = firstFrame.get(r.at, observedTo)?.recv_at;
    const gapMs = next == null ? null : next - r.at;
    // The end is exclusive. A frame exactly at the deadline would still be on time.
    const pending = next == null && observedTo <= r.at + o.graceMs;
    return {
      at: iso(r.at), fromS: r.fromS, toS: r.toS,
      nextFrameAt: next == null ? null : iso(next),
      gapMs, pending, dataLost: !pending && (gapMs == null || gapMs > o.graceMs),
    };
  });
  const withGap = mapped.filter(r => r.dataLost);
  const restartsPending = mapped.filter(r => r.pending).length;
  const warnings = [];
  if (!status.length) warnings.push('no_status');
  else if (!restarts.length) warnings.push('no_restarts');
  if (withGap.length) warnings.push('restart_lost_data');
  if (restartsPending) warnings.push('restart_observation_pending');
  return {
    from: iso(o.from), to: iso(o.to), graceMs: o.graceMs,
    statusRows: status.length, restarts: mapped.length,
    restartsWithDataLoss: withGap.length, restartsPending,
    longestGapMs: withGap.reduce((m, r) => r.gapMs == null ? m : Math.max(m, r.gapMs), 0) || null,
    restartList: mapped.slice().reverse().slice(0, o.limit),
    level: withGap.length ? 'warning' : !status.length || restartsPending ? 'unknown' : 'ok', warnings,
  };
}

function eventTrend(db, o) {
  let rows = null;
  try {
    rows = db.prepare(`SELECT start_at AS startAt, end_at AS endAt,
        max_pga AS maxPga, triggered_frames AS triggeredFrames
      FROM events WHERE start_at >= ? AND start_at < ? ORDER BY start_at`).all(o.from, o.to);
  } catch { rows = null; }
  if (!rows) return {
    from: iso(o.from), to: iso(o.to), interval: o.interval, utcOffsetMinutes: o.utcOffsetMinutes,
    total: 0, buckets: [], eventsPerDay: 0, busiest: null, level: 'unknown', warnings: ['no_events_table'],
  };
  const shift = o.utcOffsetMinutes * 60000;
  const dayStart = ms => Math.floor((ms + shift) / DAY) * DAY - shift;
  const weekStart = ms => dayStart(ms) - ((new Date(dayStart(ms) + shift).getUTCDay() + 6) % 7) * DAY;
  const step = o.interval === 'week' ? 7 * DAY : DAY;
  const map = new Map();
  for (const r of rows) {
    const from = o.interval === 'week' ? weekStart(r.startAt) : dayStart(r.startAt);
    const entry = map.get(from) ?? { from, count: 0, maxPga: null, totalDuration: 0, totalTriggered: 0 };
    map.set(from, entry);
    entry.count++;
    if (entry.maxPga == null || (r.maxPga != null && r.maxPga > entry.maxPga)) entry.maxPga = r.maxPga == null ? null : +r.maxPga.toPrecision(6);
    entry.totalDuration += r.endAt - r.startAt;
    entry.totalTriggered += r.triggeredFrames ?? 0;
  }
  const buckets = [...map.values()]
    .sort((a, b) => a.from - b.from)
    .map(e => ({
      from: iso(e.from), to: iso(e.from + step), count: e.count,
      maxPga: e.maxPga,
      meanDurationMs: e.count ? Math.round(e.totalDuration / e.count) : null,
      meanTriggeredFrames: e.count ? +(e.totalTriggered / e.count).toPrecision(6) : null,
    }));
  const busiest = buckets.reduce((best, b) => (!best || b.count > best.count ? b : best), null);
  const spanDays = (o.to - o.from) / DAY;
  const warnings = [];
  if (!rows.length) warnings.push('no_events');
  else if (rows.length < 3) warnings.push('few_events');
  return {
    from: iso(o.from), to: iso(o.to), interval: o.interval, utcOffsetMinutes: o.utcOffsetMinutes,
    total: rows.length, buckets, eventsPerDay: spanDays > 0 ? +(rows.length / spanDays).toFixed(3) : null,
    busiest: busiest ? { from: busiest.from, count: busiest.count } : null,
    level: rows.length ? 'ok' : 'unknown', warnings,
  };
}

function eventCatalogSummary(db, o) {
  const attribute = o.by === 'source' ? 'source' : 'category';
  const empty = { by: o.by, total: 0, labeled: 0, groups: [], level: 'unknown', warnings: ['no_events_table'] };
  let rows = null;
  try {
    rows = db.prepare(`SELECT start_at AS startAt, end_at AS endAt, triggered_frames AS triggeredFrames,
        max_pga AS maxPga, confidence AS confidence, category AS category, source AS source
      FROM events WHERE start_at >= ? AND start_at < ? ORDER BY start_at`).all(o.from, o.to);
  } catch { rows = null; }
  if (!rows) return { ...empty };
  if (!rows.length) return { ...empty, warnings: ['no_events'] };
  const groups = new Map();
  let labeled = 0;
  for (const r of rows) {
    const value = r[attribute];
    const key = value == null || String(value).trim() === '' ? 'uncategorized' : String(value);
    if (key !== 'uncategorized') labeled++;
    const entry = groups.get(key) ?? { key, count: 0, confidenceSum: 0, confidenceCount: 0, maxPga: null, totalDuration: 0, totalTriggered: 0, latestAt: null };
    groups.set(key, entry);
    entry.count++;
    if (r.confidence != null && Number.isFinite(Number(r.confidence))) { entry.confidenceSum += Number(r.confidence); entry.confidenceCount++; }
    if (r.maxPga != null && Number.isFinite(Number(r.maxPga)) && (entry.maxPga == null || Number(r.maxPga) > entry.maxPga)) entry.maxPga = Number(r.maxPga);
    if (r.startAt != null && Number.isFinite(Number(r.startAt)) && r.endAt != null && Number.isFinite(Number(r.endAt))) entry.totalDuration += Number(r.endAt) - Number(r.startAt);
    if (r.triggeredFrames != null && Number.isFinite(Number(r.triggeredFrames))) entry.totalTriggered += Number(r.triggeredFrames);
    if (r.startAt != null && Number.isFinite(Number(r.startAt)) && (entry.latestAt == null || Number(r.startAt) > entry.latestAt)) entry.latestAt = Number(r.startAt);
  }
  const out = [...groups.values()].sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(e => ({
    key: e.key, count: e.count,
    meanConfidence: e.confidenceCount ? +(e.confidenceSum / e.confidenceCount).toPrecision(6) : null,
    maxPga: e.maxPga == null ? null : +e.maxPga.toPrecision(6),
    meanDurationMs: e.count ? Math.round(e.totalDuration / e.count) : null,
    meanTriggeredFrames: e.count ? +(e.totalTriggered / e.count).toPrecision(6) : null,
    latestAt: e.latestAt == null ? null : iso(e.latestAt),
  }));
  const warnings = [];
  if (labeled < rows.length) warnings.push('unlabeled_events');
  return { by: o.by, total: rows.length, labeled, groups: out, level: warnings.length ? 'warning' : 'ok', warnings };
}

function eventDuplicates(db, o) {
  const empty = { duplicatePairs: 0, pairs: [], level: 'unknown', warnings: ['no_events_table'] };
  let rows = null;
  try {
    rows = db.prepare(`SELECT id, start_at AS startAt, first_row_id AS firstRowId, last_row_id AS lastRowId, detector AS detector
      FROM events WHERE start_at >= ? AND start_at < ? ORDER BY start_at, id`).all(o.from, o.to);
  } catch { rows = null; }
  if (!rows) return { ...empty };
  if (!rows.length) return { ...empty, warnings: ['no_events'] };
  const usable = rows.filter(r => r.firstRowId != null && r.lastRowId != null && Number.isFinite(Number(r.firstRowId)) && Number.isFinite(Number(r.lastRowId)));
  const pairs = [];
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const overlap = Math.min(Number(usable[i].lastRowId), Number(usable[j].lastRowId)) - Math.max(Number(usable[i].firstRowId), Number(usable[j].firstRowId)) + 1;
      if (overlap > 0) pairs.push({
        a: usable[i].id, b: usable[j].id, overlapFrames: overlap,
        aDetector: usable[i].detector ?? null, bDetector: usable[j].detector ?? null,
        aStart: iso(Number(usable[i].startAt)), bStart: iso(Number(usable[j].startAt)),
      });
    }
  }
  if (!pairs.length) return { ...empty, warnings: ['no_overlaps'] };
  return { duplicatePairs: pairs.length, pairs: pairs.slice(0, o.limit), level: 'warning', warnings: ['duplicate_events'] };
}

function retentionImpact(db, o) {
  const cutoff = o.cutoffMs;
  const counts = { frames: { removable: 0, total: 0 }, status: { removable: 0, total: 0 }, gaps: { removable: 0, total: 0 }, events: { removable: 0, total: 0 } };
  try {
    const r = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(recv_at < ?), 0) AS removable FROM frames`).get(cutoff);
    counts.frames = { removable: Number(r.removable || 0), total: Number(r.total || 0) };
  } catch { /* frames table unavailable: leave zeros */ }
  try {
    const r = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(ts < ?), 0) AS removable FROM status_log`).get(cutoff);
    counts.status = { removable: Number(r.removable || 0), total: Number(r.total || 0) };
  } catch { /* status_log unavailable */ }
  try {
    const r = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(at_ms < ?), 0) AS removable FROM gap_log`).get(cutoff);
    counts.gaps = { removable: Number(r.removable || 0), total: Number(r.total || 0) };
  } catch { /* gap_log unavailable */ }
  let eventRows = null;
  try {
    eventRows = db.prepare(`SELECT id, start_at AS startAt, first_row_id AS firstRowId, last_row_id AS lastRowId FROM events`).all();
    counts.events = { removable: eventRows.filter(r => r.startAt != null && Number(r.startAt) < cutoff).length, total: eventRows.length };
  } catch { eventRows = null; }
  let partial = 0, missing = 0;
  if (eventRows) {
    for (const r of eventRows) {
      if (r.startAt == null || Number(r.startAt) < cutoff) continue;
      if (r.firstRowId == null || r.lastRowId == null || !Number.isFinite(Number(r.firstRowId)) || !Number.isFinite(Number(r.lastRowId))) continue;
      let retained = 0;
      try {
        const q = db.prepare(`SELECT COUNT(*) AS c FROM frames WHERE id BETWEEN ? AND ? AND recv_at >= ?`).get(Number(r.firstRowId), Number(r.lastRowId), cutoff);
        retained = Number(q.c || 0);
      } catch { retained = 0; }
      const expected = Number(r.lastRowId) - Number(r.firstRowId) + 1;
      if (retained < expected) { if (retained === 0) missing++; else partial++; }
    }
  }
  const warnings = [];
  if (cutoff > o.now) warnings.push('cutoff_in_future');
  if (counts.frames.total === 0) warnings.push('no_frames');
  if (eventRows === null) warnings.push('no_events_table');
  if (counts.events.removable > 0 || counts.frames.removable > 0 || counts.status.removable > 0 || counts.gaps.removable > 0 || partial > 0 || missing > 0) {
    warnings.push('prune_would_remove_data');
  } else if (!warnings.includes('no_frames') && eventRows !== null) {
    warnings.push('nothing_to_prune');
  }
  const level = (counts.frames.total === 0 && counts.events.total === 0) ? 'unknown' : (warnings.includes('cutoff_in_future') || partial > 0 || missing > 0 || counts.events.removable > 0 || counts.frames.removable > 0 || counts.status.removable > 0 || counts.gaps.removable > 0 ? 'warning' : 'ok');
  return {
    cutoff: iso(cutoff), frames: { removable: counts.frames.removable, total: counts.frames.total, pctRemovable: counts.frames.total ? +(counts.frames.removable / counts.frames.total * 100).toPrecision(6) : null },
    status: counts.status, gaps: counts.gaps, events: counts.events,
    eventsLosingFrames: { partial, missing }, warnings, level,
  };
}

function eventReviewQueue(db, o) {
  const empty = { total: 0, queue: [], level: 'unknown', warnings: ['no_events_table'] };
  let rows = null;
  try {
    rows = db.prepare(`SELECT id, start_at AS startAt, first_row_id AS firstRowId, last_row_id AS lastRowId, category AS category, confidence AS confidence, source AS source FROM events WHERE start_at >= ? AND start_at < ? ORDER BY start_at, id`).all(o.from, o.to);
  } catch { rows = null; }
  if (!rows) return { ...empty };
  if (!rows.length) return { ...empty, warnings: ['no_events'] };
  const flagged = [];
  for (const r of rows) {
    const reasons = [];
    if (r.category == null || String(r.category).trim() === '') reasons.push('uncategorized');
    if (r.source == null || String(r.source).trim() === '') reasons.push('no_source');
    if (r.confidence == null || !Number.isFinite(Number(r.confidence)) || Number(r.confidence) < o.minConfidence) reasons.push('low_confidence');
    let overlapWith;
    if (r.firstRowId != null && r.lastRowId != null && Number.isFinite(Number(r.firstRowId)) && Number.isFinite(Number(r.lastRowId))) {
      const other = rows.find(x => x.id !== r.id && x.firstRowId != null && x.lastRowId != null && Number.isFinite(Number(x.firstRowId)) && Number.isFinite(Number(x.lastRowId)) && Math.min(Number(r.lastRowId), Number(x.lastRowId)) - Math.max(Number(r.firstRowId), Number(x.firstRowId)) + 1 > 0);
      if (other) { reasons.push('duplicate'); overlapWith = other.id; }
    }
    if (reasons.length) flagged.push({ eventId: r.id, start: iso(Number(r.startAt)), reasons, category: r.category ?? null, confidence: r.confidence ?? null, source: r.source ?? null, ...(overlapWith !== undefined ? { overlapWith } : {}), _startMs: Number(r.startAt) });
  }
  if (!flagged.length) return { total: 0, queue: [], level: 'ok', warnings: ['all_labeled'] };
  flagged.sort((a, b) => b.reasons.length - a.reasons.length || b._startMs - a._startMs);
  const queue = flagged.slice(0, o.limit).map(({ _startMs, ...rest }) => rest);
  return { total: flagged.length, queue, level: 'warning', warnings: [] };
}

function eventCategoryTrend(db, o) {
  const empty = { interval: o.interval, utcOffsetMinutes: o.utcOffsetMinutes, total: 0, categories: {}, buckets: [], level: 'unknown', warnings: ['no_events_table'] };
  let rows = null;
  try {
    rows = db.prepare(`SELECT start_at AS startAt, category AS category FROM events WHERE start_at >= ? AND start_at < ? ORDER BY start_at`).all(o.from, o.to);
  } catch { rows = null; }
  if (!rows) return { ...empty };
  if (!rows.length) return { ...empty, warnings: ['no_events'] };
  const shift = o.utcOffsetMinutes * 60000;
  const dayStart = ms => Math.floor((ms + shift) / DAY) * DAY - shift;
  const weekStart = ms => dayStart(ms) - ((new Date(dayStart(ms) + shift).getUTCDay() + 6) % 7) * DAY;
  const step = o.interval === 'week' ? 7 * DAY : DAY;
  const map = new Map();
  const totals = {};
  let labeled = 0;
  for (const r of rows) {
    if (r.startAt == null || !Number.isFinite(Number(r.startAt))) continue;
    const from = o.interval === 'week' ? weekStart(Number(r.startAt)) : dayStart(Number(r.startAt));
    const key = r.category == null || String(r.category).trim() === '' ? 'uncategorized' : String(r.category);
    if (key !== 'uncategorized') labeled++;
    totals[key] = (totals[key] || 0) + 1;
    const entry = map.get(from) ?? { from, total: 0, categories: {} };
    map.set(from, entry);
    entry.total++;
    entry.categories[key] = (entry.categories[key] || 0) + 1;
  }
  const buckets = [...map.values()].sort((a, b) => a.from - b.from).map(e => ({
    from: iso(e.from), to: iso(e.from + step), total: e.total, categories: e.categories,
  }));
  const warnings = [];
  if (!labeled) warnings.push('no_category');
  return { interval: o.interval, utcOffsetMinutes: o.utcOffsetMinutes, total: rows.length, categories: totals, buckets, level: warnings.length ? 'warning' : 'ok', warnings };
}

// A run ends at a normal reading or when more than one minute of readings is missing.
function thresholdWindows(readings, threshold, to, limit) {
  const minute = 60000;
  const runs = [];
  let run = null;
  for (const r of readings) {
    if (r.value > threshold) {
      run = null;
    } else if (run && r.ts - run.last <= 2 * minute) {
      run.last = r.ts;
      run.rows++;
      run.min = Math.min(run.min, r.value);
      run.max = Math.max(run.max, r.value);
    } else {
      run = { from: r.ts, last: r.ts, rows: 1, min: r.value, max: r.value };
      runs.push(run);
    }
  }
  const round = v => +v.toPrecision(6);
  const list = runs
    .map(w => {
      const end = Math.min(w.last + minute, to);
      return { from: iso(w.from), to: iso(end), durationMs: end - w.from,
        rows: w.rows, min: round(w.min), max: round(w.max) };
    })
    .sort((a, b) => b.durationMs - a.durationMs);
  return {
    count: runs.length,
    longestMs: list[0]?.durationMs ?? 0,
    list: list.slice(0, limit),
  };
}

function powerProfile(db, o) {
  const span = o.to - o.from;
  const bucketMs = span / o.buckets;
  const rows = db.prepare(`SELECT CAST((ts - ?) * ? / ? AS INTEGER) AS b, COUNT(*) AS rows,
      AVG(vin) AS meanV, MIN(vin) AS minV, MAX(vin) AS maxV,
      AVG(iin) AS meanI, MIN(iin) AS minI, MAX(iin) AS maxI
    FROM status_log WHERE ts >= ? AND ts < ? AND (vin IS NOT NULL OR iin IS NOT NULL)
    GROUP BY b ORDER BY b`).all(o.from, o.buckets, span, o.from, o.to);
  const voltage = db.prepare(`SELECT ts, vin AS value FROM status_log
    WHERE ts >= ? AND ts < ? AND vin IS NOT NULL ORDER BY ts`).all(o.from, o.to);
  const total = rows.reduce((s, r) => s + r.rows, 0);
  const round = v => v == null || !Number.isFinite(v) ? null : +Number(v).toPrecision(6);
  const buckets = rows.map(r => ({
    from: iso(o.from + Math.ceil(r.b * span / o.buckets)),
    rows: r.rows,
    voltage: { mean: round(r.meanV), min: round(r.minV), max: round(r.maxV) },
    current: { mean: round(r.meanI), min: round(r.minI), max: round(r.maxI) },
  }));
  const brownouts = thresholdWindows(voltage, o.lowVoltage, o.to, o.limit);
  const means = buckets.map(b => b.voltage.mean).filter(v => v != null);
  const spread = means.length > 1 ? Math.max(...means) - Math.min(...means) : 0;
  const warnings = [];
  if (!total) warnings.push('no_status');
  if (brownouts.count) warnings.push('brownout');
  if (spread > 0.5) warnings.push('unstable_voltage');
  return {
    from: iso(o.from), to: iso(o.to), bucketCount: o.buckets, bucketMs,
    statusRows: total, lowVoltage: o.lowVoltage,
    voltageRange: means.length ? { min: round(Math.min(...means)), max: round(Math.max(...means)), spread: round(spread) } : null,
    buckets, brownouts,
    level: !total ? 'unknown' : warnings.length ? 'warning' : 'ok', warnings,
  };
}

function networkProfile(db, o) {
  const span = o.to - o.from;
  const bucketMs = span / o.buckets;
  const rows = db.prepare(`WITH raw AS (
      SELECT CAST((ts - ?) * ? / ? AS INTEGER) AS b, rssi FROM status_log
      WHERE ts >= ? AND ts < ? AND rssi IS NOT NULL
    ), ranked AS (
      SELECT b, rssi, ROW_NUMBER() OVER (PARTITION BY b ORDER BY rssi) AS pos, COUNT(*) OVER (PARTITION BY b) AS total FROM raw
    ) SELECT b, COUNT(*) AS rows, AVG(rssi) AS mean, MIN(rssi) AS min, MAX(rssi) AS max,
      MAX(CASE WHEN pos = CAST(total * 0.5 + 0.999999 AS INTEGER) THEN rssi END) AS p50,
      MAX(CASE WHEN pos = CAST(total * 0.95 + 0.999999 AS INTEGER) THEN rssi END) AS p95
    FROM ranked GROUP BY b ORDER BY b`).all(o.from, o.buckets, span, o.from, o.to);
  const signal = db.prepare(`SELECT ts, rssi AS value FROM status_log
    WHERE ts >= ? AND ts < ? AND rssi IS NOT NULL ORDER BY ts`).all(o.from, o.to);
  let kinds = [];
  try {
    kinds = db.prepare(`SELECT kind, COUNT(*) AS n FROM gap_log
      WHERE at_ms >= ? AND at_ms < ? AND kind IN ('disconnect', 'stall', 'receiver_stopped')
      GROUP BY kind`).all(o.from, o.to);
  } catch { kinds = []; }
  const total = rows.reduce((s, r) => s + r.rows, 0);
  const counts = Object.fromEntries(kinds.map(k => [k.kind, k.n]));
  const round = v => v == null || !Number.isFinite(v) ? null : +Number(v).toPrecision(6);
  const buckets = rows.map(r => ({
    from: iso(o.from + Math.ceil(r.b * span / o.buckets)),
    rows: r.rows,
    rssi: { mean: round(r.mean), p50: round(r.p50), p95: round(r.p95), min: round(r.min), max: round(r.max) },
  }));
  const weakWindows = thresholdWindows(signal, o.weakRssi, o.to, o.limit);
  const warnings = [];
  if (!total) warnings.push('no_status');
  if (weakWindows.count) warnings.push('weak_signal');
  if (counts.disconnect) warnings.push('reconnects');
  if (counts.stall) warnings.push('receiver_stalls');
  if (counts.receiver_stopped) warnings.push('receiver_stopped');
  return {
    from: iso(o.from), to: iso(o.to), bucketCount: o.buckets, bucketMs,
    statusRows: total, weakRssi: o.weakRssi,
    buckets, weakWindows,
    disconnects: counts.disconnect ?? 0, stalls: counts.stall ?? 0, receiverStops: counts.receiver_stopped ?? 0,
    level: weakWindows.count || kinds.length ? 'warning' : total ? 'ok' : 'unknown', warnings,
  };
}

function dailyDigest(db, o) {
  const shift = o.utcOffsetMinutes * 60000;
  const dayOf = ms => Math.floor((ms + shift) / DAY);
  const firstDay = dayOf(o.from);
  const lastDay = dayOf(o.to - 1);
  if (lastDay - firstDay + 1 > 366) throw new Error('Daily digest supports at most 366 local days');
  if (![firstDay, lastDay].every(d => Number.isFinite(new Date(d * DAY).getTime()))) {
    throw new Error('Invalid local day');
  }
  // SQLite truncates towards zero, so shift negative times before casting to floor the day index.
  const frameRows = db.prepare(`WITH local_frames AS (
      SELECT recv_at + ? AS localMs, online, err, n, pga FROM frames WHERE ${windowSql}
    ) SELECT CAST((CASE WHEN localMs < 0 THEN localMs - ${DAY - 1} ELSE localMs END) / ${DAY} AS INTEGER) AS d,
      COUNT(*) AS frames,
      SUM(CASE WHEN ${valid} THEN 1 ELSE 0 END) AS validFrames,
      MAX(CASE WHEN ${valid} THEN pga END) AS maxPga,
      SUM(CASE WHEN ${valid} AND pga >= ? THEN 1 ELSE 0 END) AS triggered
    FROM local_frames GROUP BY d ORDER BY d`).all(shift, o.from, o.to, o.threshold);
  const status = db.prepare(`SELECT ts, uptime_s AS uptimeS FROM status_log
    WHERE ts >= ? AND ts < ? AND uptime_s IS NOT NULL ORDER BY ts`)
    .all(o.from, o.to);
  let gaps = [];
  try {
    gaps = db.prepare('SELECT at_ms AS atMs, missing_ids AS missingIds FROM gap_log WHERE at_ms >= ? AND at_ms < ?')
      .all(o.from, o.to);
  } catch { gaps = []; }
  let events = [];
  try {
    events = db.prepare('SELECT start_at AS startAt FROM events WHERE start_at >= ? AND start_at < ?')
      .all(o.from, o.to);
  } catch { events = []; }
  const restarts = new Map();
  for (let i = 1; i < status.length; i++) {
    if (status[i].uptimeS < status[i - 1].uptimeS) {
      const d = dayOf(status[i].ts);
      restarts.set(d, (restarts.get(d) ?? 0) + 1);
    }
  }
  const gapCount = new Map();
  const gapMissing = new Map();
  for (const g of gaps) {
    const d = dayOf(g.atMs);
    gapCount.set(d, (gapCount.get(d) ?? 0) + 1);
    gapMissing.set(d, (gapMissing.get(d) ?? 0) + (g.missingIds ?? 0));
  }
  const saved = new Map();
  for (const e of events) {
    const d = dayOf(e.startAt);
    saved.set(d, (saved.get(d) ?? 0) + 1);
  }
  const frames = new Map(frameRows.map(r => [r.d, r]));
  const round = v => v == null || !Number.isFinite(v) ? null : +Number(v).toPrecision(6);
  const days = [];
  for (let d = firstDay; d <= lastDay; d++) {
    // A day at the edge of the query is only measured over the part that was asked for.
    const from = Math.max(o.from, d * DAY - shift);
    const to = Math.min(o.to, (d + 1) * DAY - shift);
    const r = frames.get(d);
    const validFrames = r ? Number(r.validFrames || 0) : 0;
    const expected = Math.max(1, Math.ceil((to - from) / o.frameMs));
    const coveragePct = +Math.min(100, 100 * validFrames / expected).toFixed(2);
    const restartsToday = restarts.get(d) ?? 0;
    const gapIncidents = gapCount.get(d) ?? 0;
    const framesToday = r ? r.frames : 0;
    const warnings = [];
    if (!framesToday) warnings.push('no_frames');
    if (framesToday && coveragePct < 95) warnings.push('low_coverage');
    if (restartsToday) warnings.push('restart');
    if (gapIncidents) warnings.push('gaps');
    days.push({
      date: iso(d * DAY).split('T')[0],
      from: iso(from), to: iso(to),
      frames: framesToday, validFrames, coveragePct,
      maxPga: r ? round(r.maxPga) : null,
      triggeredFrames: r ? Number(r.triggered || 0) : 0,
      events: saved.get(d) ?? 0,
      restarts: restartsToday,
      gapIncidents,
      missingIds: gapMissing.get(d) ?? 0,
      level: !framesToday ? 'unknown' : warnings.length ? 'warning' : 'ok',
      warnings,
    });
  }
  const totals = days.reduce((t, d) => ({
    frames: t.frames + d.frames,
    validFrames: t.validFrames + d.validFrames,
    triggeredFrames: t.triggeredFrames + d.triggeredFrames,
    events: t.events + d.events,
    restarts: t.restarts + d.restarts,
    gapIncidents: t.gapIncidents + d.gapIncidents,
    missingIds: t.missingIds + d.missingIds,
  }), { frames: 0, validFrames: 0, triggeredFrames: 0, events: 0, restarts: 0, gapIncidents: 0, missingIds: 0 });
  const withFrames = days.filter(d => d.frames);
  const worst = withFrames.length ? withFrames.reduce((a, b) => (b.coveragePct < a.coveragePct ? b : a)) : null;
  const warnings = [];
  if (!withFrames.length) warnings.push('no_frames');
  if (withFrames.length && withFrames.length < days.length) warnings.push('days_without_frames');
  if (withFrames.some(d => d.coveragePct < 95)) warnings.push('low_coverage');
  if (days.some(d => d.restarts)) warnings.push('restarts');
  if (days.some(d => d.gapIncidents)) warnings.push('gaps');
  return {
    from: iso(o.from), to: iso(o.to), utcOffsetMinutes: o.utcOffsetMinutes,
    threshold: o.threshold, dayCount: days.length,
    totals, worstDay: worst ? { date: worst.date, coveragePct: worst.coveragePct } : null,
    days,
    level: !withFrames.length ? 'unknown' : warnings.length ? 'warning' : 'ok',
    warnings,
  };
}

const statusBuckets = o => receiveBuckets(o, 'ts');

const roundStatus = v => v == null || !Number.isFinite(v) ? null : +Number(v).toPrecision(6);

function memoryProfile(db, o) {
  const { count, bucketMs, sql, params, at } = statusBuckets(o);
  const rows = db.prepare(`WITH raw AS (
      SELECT ${sql} AS b, heap_free, heap_min, heap_total, heap_alloc, heap_blocks_alloc, heap_blocks_free
      FROM status_log WHERE ts >= ? AND ts < ? AND heap_free IS NOT NULL
    ) SELECT b, COUNT(*) AS rows, AVG(heap_free) AS freeMean, MIN(heap_free) AS freeMin, MAX(heap_free) AS freeMax,
      MIN(heap_min) AS heapMin, AVG(heap_total) AS totalMean, MAX(heap_total) AS totalMax,
      AVG(heap_alloc) AS allocMean, AVG(heap_blocks_alloc) AS blocksAlloc, AVG(heap_blocks_free) AS blocksFree
    FROM raw GROUP BY b ORDER BY b`).all(...params);
  const buckets = rows.map(r => ({
    from: iso(at(r.b)), to: iso(at(r.b + 1)), rows: r.rows,
    heapFree: { mean: roundStatus(r.freeMean), min: roundStatus(r.freeMin), max: roundStatus(r.freeMax) },
    heapTotal: { mean: roundStatus(r.totalMean), max: roundStatus(r.totalMax) },
    heapMin: roundStatus(r.heapMin),
    heapAlloc: roundStatus(r.allocMean),
    blocks: { alloc: roundStatus(r.blocksAlloc), free: roundStatus(r.blocksFree) },
  }));
  const total = rows.reduce((s, r) => s + r.rows, 0);
  // Least-squares line through bucket free-heap means. Bucket numbers keep the
  // time spacing of empty buckets.
  let driftPerHourBytes = null;
  let declinePct = null;
  if (rows.length >= 2) {
    const n = rows.length;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const r of rows) { sx += r.b; sy += r.freeMean; sxx += r.b * r.b; sxy += r.b * r.freeMean; }
    const denom = n * sxx - sx * sx;
    const slope = denom ? (n * sxy - sx * sy) / denom : 0;
    driftPerHourBytes = roundStatus(slope * 3600000 / bucketMs);
    const first = rows[0].freeMean, last = rows[rows.length - 1].freeMean;
    declinePct = first ? +(((last - first) / first) * 100).toFixed(1) : null;
  }
  const readings = db.prepare(`SELECT ts, heap_free AS value FROM status_log
    WHERE ts >= ? AND ts < ? AND heap_free IS NOT NULL ORDER BY ts`).all(o.from, o.to);
  const lowHeapWindows = thresholdWindows(readings, o.lowHeapBytes, o.to, o.limit);
  const freeMeans = rows.map(r => r.freeMean);
  const warnings = [];
  if (!total) warnings.push('no_status');
  if (lowHeapWindows.count) warnings.push('low_heap');
  if (declinePct != null && declinePct <= -20) warnings.push('heap_declining');
  return {
    from: iso(o.from), to: iso(o.to), bucketCount: count, bucketMs,
    statusRows: total, lowHeapBytes: o.lowHeapBytes,
    heapFreeRange: freeMeans.length ? { min: roundStatus(Math.min(...freeMeans)), max: roundStatus(Math.max(...freeMeans)) } : null,
    driftPerHourBytes, declinePct, buckets, lowHeapWindows,
    level: !total ? 'unknown' : warnings.length ? 'warning' : 'ok', warnings,
  };
}

function cpuProfile(db, o) {
  const { count, bucketMs, sql, params, at } = statusBuckets(o);
  const rows = db.prepare(`WITH raw AS (
      SELECT ${sql} AS b, cpu0, cpu1, tasks FROM status_log
      WHERE ts >= ? AND ts < ? AND (cpu0 IS NOT NULL OR cpu1 IS NOT NULL)
    ) SELECT b, COUNT(*) AS rows, COUNT(cpu0) AS n0, COUNT(cpu1) AS n1,
      AVG(cpu0) AS c0Mean, MAX(cpu0) AS c0Max,
      AVG(cpu1) AS c1Mean, MAX(cpu1) AS c1Max, AVG(tasks) AS tasksMean, MAX(tasks) AS tasksMax,
      SUM(CASE WHEN cpu0 >= ? OR cpu1 >= ? THEN 1 ELSE 0 END) AS busy
    FROM raw GROUP BY b ORDER BY b`).all(...params, o.busyPct, o.busyPct);
  const buckets = rows.map(r => ({
    from: iso(at(r.b)), to: iso(at(r.b + 1)), rows: r.rows,
    cpu0: { mean: roundStatus(r.c0Mean), max: roundStatus(r.c0Max) },
    cpu1: { mean: roundStatus(r.c1Mean), max: roundStatus(r.c1Max) },
    tasks: { mean: roundStatus(r.tasksMean), max: roundStatus(r.tasksMax) },
    busyRows: Number(r.busy || 0),
  }));
  const total = rows.reduce((s, r) => s + r.rows, 0);
  const busyRows = rows.reduce((s, r) => s + Number(r.busy || 0), 0);
  const weightedMean = (field, weight) => {
    let sum = 0, n = 0;
    for (const r of rows) if (r[weight]) { sum += r[field] * r[weight]; n += r[weight]; }
    return n ? sum / n : null;
  };
  const mean0 = weightedMean('c0Mean', 'n0');
  const mean1 = weightedMean('c1Mean', 'n1');
  const imbalancePct = mean0 != null && mean1 != null ? roundStatus(Math.abs(mean0 - mean1)) : null;
  let busiest = null;
  for (const r of rows) {
    const peak = Math.max(r.c0Max ?? -Infinity, r.c1Max ?? -Infinity);
    if (!Number.isFinite(peak)) continue;
    if (!busiest || peak > busiest.peakPct) busiest = { from: iso(at(r.b)), peakPct: roundStatus(peak) };
  }
  const warnings = [];
  if (!total) warnings.push('no_status');
  if (busyRows > 0) warnings.push('cpu_busy');
  if (imbalancePct != null && imbalancePct > 25) warnings.push('cpu_imbalance');
  return {
    from: iso(o.from), to: iso(o.to), bucketCount: count, bucketMs,
    statusRows: total, busyPct: o.busyPct, busyRows,
    meanCpu: { cpu0: roundStatus(mean0), cpu1: roundStatus(mean1) }, imbalancePct, busiest,
    buckets, level: !total ? 'unknown' : warnings.length ? 'warning' : 'ok', warnings,
  };
}

function tiltProfile(db, o) {
  const { count, bucketMs, sql, params, at } = statusBuckets(o);
  const rows = db.prepare(`WITH raw AS (
      SELECT ${sql} AS b, gx, gy, gz, leveled FROM status_log
      WHERE ts >= ? AND ts < ? AND gx IS NOT NULL AND gy IS NOT NULL AND gz IS NOT NULL
        AND (gx <> 0 OR gy <> 0 OR gz <> 0)
    ) SELECT b, COUNT(*) AS rows, AVG(gx) AS gx, AVG(gy) AS gy, AVG(gz) AS gz,
      COUNT(leveled) AS known, SUM(CASE WHEN leveled = 1 THEN 1 ELSE 0 END) AS leveledRows
    FROM raw GROUP BY b ORDER BY b`).all(...params);
  const tiltOf = (x, y, z) => {
    const mag = Math.sqrt(x * x + y * y + z * z);
    return mag ? Math.acos(Math.min(1, Math.max(-1, z / mag))) * 180 / Math.PI : null;
  };
  const buckets = rows.map(r => ({
    from: iso(at(r.b)), to: iso(at(r.b + 1)), rows: r.rows,
    gravity: { x: roundStatus(r.gx), y: roundStatus(r.gy), z: roundStatus(r.gz) },
    tiltDeg: roundStatus(tiltOf(r.gx, r.gy, r.gz)),
    leveledPct: r.known ? +(100 * r.leveledRows / r.known).toFixed(1) : null,
  }));
  const total = rows.reduce((s, r) => s + r.rows, 0);
  const tilts = buckets.map(b => b.tiltDeg).filter(v => v != null);
  const tiltRangeDeg = tilts.length ? roundStatus(Math.max(...tilts) - Math.min(...tilts)) : null;
  const tiltChangeDeg = tilts.length >= 2 ? roundStatus(tilts[tilts.length - 1] - tilts[0]) : null;
  const known = rows.reduce((s, r) => s + r.known, 0);
  const leveledSum = rows.reduce((s, r) => s + r.leveledRows, 0);
  const leveledPct = known ? +(100 * leveledSum / known).toFixed(1) : null;
  const warnings = [];
  if (!total) warnings.push('no_status');
  if (tiltRangeDeg != null && tiltRangeDeg > o.tiltLimitDeg) warnings.push('tilt_shift');
  if (leveledPct != null && leveledPct < 50) warnings.push('not_leveled');
  return {
    from: iso(o.from), to: iso(o.to), bucketCount: count, bucketMs, statusRows: total,
    tiltLimitDeg: o.tiltLimitDeg, tiltRangeDeg, tiltChangeDeg, leveledPct, buckets,
    level: !total ? 'unknown' : warnings.length ? 'warning' : 'ok', warnings,
  };
}

const EARTH_RADIUS_KM = 6371;
const P_VELOCITY_KMS = 6.5;
const S_VELOCITY_KMS = 3.5;
const MAX_REPORTS = 500;

function haversineKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Reports come from the caller, so anything malformed has to be rejected with a
// message that names the entry instead of quietly matching the wrong origin.
function parseReports(list, o) {
  if (!Array.isArray(list) || !list.length) throw new Error('reports must be a non-empty array');
  if (list.length > MAX_REPORTS) throw new Error(`reports must hold at most ${MAX_REPORTS} entries`);
  const hasStation = Number.isFinite(o.stationLat) && Number.isFinite(o.stationLon);
  return list.map((report, index) => {
    if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error(`reports[${index}] must be an object`);
    if (report.time === undefined) throw new Error(`reports[${index}].time is required`);
    const origin = timestamp(report.time);
    const lat = report.lat == null ? null : Number(report.lat);
    const lon = report.lon == null ? null : Number(report.lon);
    if (lat !== null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) throw new Error(`reports[${index}].lat must be between -90 and 90`);
    if (lon !== null && (!Number.isFinite(lon) || lon < -180 || lon > 180)) throw new Error(`reports[${index}].lon must be between -180 and 180`);
    const magnitude = report.magnitude == null ? null : Number(report.magnitude);
    if (magnitude !== null && !Number.isFinite(magnitude)) throw new Error(`reports[${index}].magnitude must be a number`);
    const depthKm = report.depthKm == null ? null : Number(report.depthKm);
    if (depthKm !== null && !Number.isFinite(depthKm)) throw new Error(`reports[${index}].depthKm must be a number`);
    const distanceKm = hasStation && lat !== null && lon !== null ? haversineKm(o.stationLat, o.stationLon, lat, lon) : null;
    // Shaking arrives with the S wave. Without an epicentre the origin time is the
    // only prediction available, which is why the station coordinates are optional.
    const travelMs = distanceKm === null ? 0 : Math.round((distanceKm / S_VELOCITY_KMS) * 1000);
    return {
      id: report.id == null ? `report-${index + 1}` : String(report.id),
      origin: iso(origin), originMs: origin,
      magnitude, depthKm, lat, lon,
      place: report.place == null ? null : String(report.place),
      source: report.source == null ? null : String(report.source),
      distanceKm: distanceKm === null ? null : +distanceKm.toFixed(1),
      travelMs, predictedStart: iso(origin + travelMs), predictedStartMs: origin + travelMs,
    };
  });
}

function matchEarthquakes(db, o) {
  const { detection } = scan(db, o, true);
  const reports = parseReports(o.reports, o);
  const hasStation = Number.isFinite(o.stationLat) && Number.isFinite(o.stationLon);
  const candidates = detection.events.map(event => ({ ...event, startMs: Date.parse(event.start) }));

  // Closest pairs first, each candidate and each report used once: the same greedy
  // pairing a person does when reading a station record against a report list.
  const pairs = [];
  for (const [i, candidate] of candidates.entries()) {
    for (const [j, report] of reports.entries()) {
      const deltaMs = candidate.startMs - report.predictedStartMs;
      if (Math.abs(deltaMs) <= o.toleranceMs) pairs.push({ i, j, deltaMs });
    }
  }
  pairs.sort((a, b) => Math.abs(a.deltaMs) - Math.abs(b.deltaMs) || a.i - b.i || a.j - b.j);
  const eventMatch = new Map();
  const reportMatch = new Map();
  for (const pair of pairs) {
    if (eventMatch.has(pair.i) || reportMatch.has(pair.j)) continue;
    const report = reports[pair.j];
    eventMatch.set(pair.i, {
      reportId: report.id, origin: report.origin, magnitude: report.magnitude,
      distanceKm: report.distanceKm, travelMs: report.travelMs,
      deltaMs: pair.deltaMs, predictedStart: report.predictedStart,
    });
    reportMatch.set(pair.j, {
      start: candidates[pair.i].start, maxPga: candidates[pair.i].maxPga,
      deltaMs: pair.deltaMs,
    });
  }
  const offsets = [...eventMatch.values()].map(match => match.deltaMs);
  const mean = offsets.length ? offsets.reduce((sum, value) => sum + value, 0) / offsets.length : null;
  const meanAbs = offsets.length ? offsets.reduce((sum, value) => sum + Math.abs(value), 0) / offsets.length : null;
  return {
    toleranceMs: o.toleranceMs,
    station: hasStation ? { lat: o.stationLat, lon: o.stationLon, sVelocityKms: S_VELOCITY_KMS, pVelocityKms: P_VELOCITY_KMS } : null,
    method: detection.method,
    ...(detection.method === 'sta_lta'
      ? { ratio: detection.ratio, staFrames: detection.staFrames, ltaFrames: detection.ltaFrames }
      : { threshold: detection.threshold }),
    events: candidates.map((candidate, i) => {
      const { startMs, ...event } = candidate;
      return { ...event, match: eventMatch.get(i) ?? null };
    }),
    reports: reports.map((report, j) => {
      const { originMs, predictedStartMs, ...rest } = report;
      return { ...rest, matched: reportMatch.has(j), ...(reportMatch.has(j) ? { match: reportMatch.get(j) } : {}) };
    }),
    summary: {
      candidates: candidates.length,
      matched: eventMatch.size,
      unmatchedCandidates: candidates.length - eventMatch.size,
      reports: reports.length,
      unmatchedReports: reports.length - reportMatch.size,
      toleranceMs: o.toleranceMs,
      travelTimeUsed: reports.some(report => report.distanceKm !== null),
      meanOffsetMs: mean === null ? null : Math.round(mean),
      meanAbsOffsetMs: meanAbs === null ? null : Math.round(meanAbs),
      // A single station can show that the timing agrees, never that the ground
      // motion came from that earthquake.
      caveat: 'Time agreement only: one station cannot confirm an earthquake or its location.',
    },
  };
}

export function analyze(db, name, o) {
  const bounds = { from: iso(o.from), to: iso(o.to) };
  switch (name) {
    case 'match_earthquakes': return { ...bounds, ...matchEarthquakes(db, o) };
    case 'get_history_stats': return { ...bounds, ...stats(db, o, scan(db, o, false).quality) };
    case 'get_history_trend': return { ...bounds, ...trend(db, o) };
    case 'query_status_history': return { ...bounds, ...statusHistory(db, o) };
    case 'get_noise_baseline': return { ...bounds, ...baseline(db, o) };
    case 'check_data_quality': return { ...bounds, ...scan(db, o, false).quality };
    case 'detect_events': return { ...bounds, ...scan(db, o, true).detection };
    case 'get_health_report': return { ...bounds, ...health(db, o, scan(db, o, false).quality) };
    case 'get_spectrum': return { ...bounds, ...spectrum(db, o) };
    case 'get_band_energy': return { ...bounds, ...bandEnergy(db, o) };
    case 'get_event_detail': return { ...bounds, ...eventDetail(db, o) };
    case 'get_event_comparison': return { ...bounds, ...eventComparison(db, o) };
    case 'get_storage_forecast': return { ...bounds, ...storageForecast(db, o) };
    case 'get_sensor_uptime_analysis': return { ...bounds, ...uptimeAnalysis(db, o) };
    case 'get_waveform_summary': return { ...bounds, ...waveformSummary(db, o) };
    case 'get_polarization': return { ...bounds, ...polarization(db, o) };
    case 'compare_periods': return { ...bounds, ...periodComparison(db, o) };
    case 'get_adaptive_threshold': return { ...bounds, ...adaptiveThreshold(db, o) };
    case 'get_signal_quality': return { ...bounds, ...signalQuality(db, o) };
    case 'get_noise_hourly_profile': return { ...bounds, ...hourlyProfile(db, o) };
    case 'get_signal_quality_timeline': return { ...bounds, ...qualityTimeline(db, o) };
    case 'get_spectral_trend': return { ...bounds, ...spectralTrend(db, o) };
    case 'get_noise_spectrum_pdf': return { ...bounds, ...noiseSpectrumPdf(db, o) };
    case 'get_data_presence_map': return { ...bounds, ...dataPresenceMap(db, o) };
    case 'get_event_similarity': return { ...bounds, ...eventSimilarity(db, o) };
    case 'get_latency_profile': return { ...bounds, ...latencyProfile(db, o) };
    case 'get_alert_load_forecast': return { ...bounds, ...alertLoadForecast(db, o) };
    case 'get_event_trend': return { ...bounds, ...eventTrend(db, o) };
    case 'get_recording_segments': return { ...bounds, ...recordingSegments(db, o) };
    case 'get_data_recovery': return { ...bounds, ...dataRecovery(db, o) };
    case 'get_restart_impact': return { ...bounds, ...restartImpact(db, o) };
    case 'get_power_profile': return { ...bounds, ...powerProfile(db, o) };
    case 'get_network_profile': return { ...bounds, ...networkProfile(db, o) };
    case 'get_daily_digest': return { ...bounds, ...dailyDigest(db, o) };
    case 'get_memory_profile': return { ...bounds, ...memoryProfile(db, o) };
    case 'get_cpu_profile': return { ...bounds, ...cpuProfile(db, o) };
    case 'get_tilt_profile': return { ...bounds, ...tiltProfile(db, o) };
    case 'get_event_catalog_summary': return { ...bounds, ...eventCatalogSummary(db, o) };
    case 'get_event_duplicates': return { ...bounds, ...eventDuplicates(db, o) };
    case 'get_event_category_trend': return { ...bounds, ...eventCategoryTrend(db, o) };
    case 'get_retention_impact': return retentionImpact(db, o);
    case 'get_event_review_queue': return { ...bounds, ...eventReviewQueue(db, o) };
    case 'get_threshold_sweep': return { ...bounds, ...thresholdSweep(db, o) };
    case 'get_threshold_drift': return { ...bounds, ...thresholdDrift(db, o) };
    case 'get_spectrogram': return { ...bounds, ...spectrogram(db, o) };
    case 'get_pga_histogram': return { ...bounds, ...pgaHistogram(db, o) };
    case 'get_activity_heatmap': return { ...bounds, ...activityHeatmap(db, o) };
    case 'get_daily_report': {
      const { quality, detection } = scan(db, o, true);
      const summary = stats(db, o, quality);
      const { quality: _, ...device } = health(db, o, quality);
      return { ...bounds, date: o.date, utcOffsetMinutes: o.utcOffsetMinutes, summary, quality,
        health: device, baseline: baseline(db, o, summary.pga), detection };
    }
    default: throw new Error('Unknown analysis tool');
  }
}
