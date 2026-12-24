// Saved vibration candidates.
//
// detect_events is a scan: its output is a hint that something moved, not a
// record. Saving turns a scan into something addressable — an id, the detector
// settings that produced it, and the exact frame rows so a replay cuts the event
// at the same place even if several frames share one timestamp.
import { ANALYSIS_TOOLS } from './analysis.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMseedWriter } from './mseed.mjs';

const detectSchema = ANALYSIS_TOOLS.find(t => t.name === 'detect_events').inputSchema;
const eventId = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: 'Saved event id.' };
const pageLimit = (value, maximum, description) => ({ type: 'integer', minimum: 1, maximum, default: value, description });
const offset = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0, description: 'Rows to skip.' };
export const MAX_WAVEFORM_FRAMES = 100;

function tool(name, description, properties, required = []) {
  return {
    name,
    description: `${description} Requires local SQLite history.`,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}

export const EVENT_TOOLS = [
  {
    name: 'save_events',
    description: 'Run the vibration candidate detector over stored frames and save what it finds. Saving the same scan again is a no-op; the same rows found with different detector settings are a separate event. Requires local SQLite history.',
    inputSchema: {
      ...detectSchema,
      properties: {
        ...detectSchema.properties,
        save: { type: 'boolean', default: true, description: 'false = report what would be saved without writing.' },
        category: { type: 'string', description: 'Event category label, e.g. earthquake, construction, traffic.' },
        confidence: { type: 'number', minimum: 0, maximum: 1, description: 'Classification confidence from 0 to 1.' },
        source: { type: 'string', description: 'Who or what classified the event, e.g. automatic, analyst, CWA.' },
        notes: { type: 'string', description: 'Free-form notes about the event.' },
      },
    },
  },
  tool('list_events', 'List saved vibration candidates, newest first by default.', {
    limit: pageLimit(50, 500, 'Events per page.'),
    offset,
    order: { type: 'string', enum: ['asc', 'desc'], default: 'desc', description: 'Order by event start time.' },
    from: { type: ['string', 'integer'], description: 'Inclusive event start: ISO with zone or epoch ms. Omit for no lower bound.' },
    to: { type: ['string', 'integer'], description: 'Exclusive event start: ISO with zone or epoch ms. Omit for no upper bound.' },
    minPga: { type: 'number', exclusiveMinimum: 0, description: 'Only candidates whose peak PGA is at least this value.' },
    category: { type: 'string', description: 'Only events with this category.' },
    source: { type: 'string', description: 'Only events with this source.' },
  }),
  tool('get_event', 'Get one saved vibration candidate with the detector settings that produced it.', { eventId }, ['eventId']),
  tool('replay_event', 'Read the frames of one saved candidate from the first trigger through the last, in receive order.', {
    eventId,
    limit: pageLimit(100, 500, `Frames per page (at most ${MAX_WAVEFORM_FRAMES} with waveform).`),
    offset,
    includeWaveform: { type: 'boolean', default: false, description: 'Include the stored x, y and z sample arrays.' },
  }, ['eventId']),
  tool('export_event', 'Write one saved candidate to a file: miniSEED (three-axis waveform for ObsPy/SeisComP), CSV or JSONL. Uses the event row range, so the clip matches replay_event.', {
    eventId,
    format: { type: 'string', enum: ['csv', 'jsonl', 'mseed'], default: 'mseed', description: 'Output format.' },
    path: { type: 'string', description: 'Output file path, default <temp>/es-net-event-<id>-<ms>.<fmt>' },
    sampleRate: { type: 'number', exclusiveMinimum: 0, description: 'miniSEED only: sampling rate in Hz, default 50.' },
    includeWaveform: { type: 'boolean', default: false, description: 'JSONL only: include the stored x, y and z arrays.' },
  }, ['eventId']),
  tool('export_events', 'Export a filtered batch of saved event catalog entries (metadata only) to a single CSV or JSONL file. At most 500 events.', {
    format: { type: 'string', enum: ['csv', 'jsonl'], default: 'csv', description: 'Output format.' },
    path: { type: 'string', description: 'Output file path, default <temp>/es-net-events-<ms>.<fmt>' },
    from: { type: ['string', 'integer'], description: 'Inclusive event start: ISO with zone or epoch ms.' },
    to: { type: ['string', 'integer'], description: 'Exclusive event start: ISO with zone or epoch ms.' },
    minPga: { type: 'number', exclusiveMinimum: 0, description: 'Only events whose peak PGA is at least this value.' },
    category: { type: 'string', description: 'Only events with this category.' },
    source: { type: 'string', description: 'Only events with this source.' },
    limit: { type: 'integer', minimum: 1, maximum: 500, default: 500, description: 'Maximum events to export.' },
    order: { type: 'string', enum: ['asc', 'desc'], default: 'desc', description: 'Order by event start time.' },
  }),
  tool('update_events', 'Batch-update saved event annotations: category, confidence, source or notes, or clear those fields.', {
    eventIds: { type: 'array', description: 'Saved event ids to update. Required.' },
    category: { type: 'string', description: 'Event category label.' },
    confidence: { type: 'number', minimum: 0, maximum: 1, description: 'Classification confidence from 0 to 1.' },
    source: { type: 'string', description: 'Who or what classified the event.' },
    notes: { type: 'string', description: 'Free-form notes about the event.' },
    clear: { type: 'array', description: 'Fields to clear: any of category, confidence, source, notes.' },
  }, ['eventIds']),
  tool('prune_events', 'Delete saved candidates, either older than before/keepDays or by explicit ids. Frames are untouched, so this only forgets the candidate records.', {
    before: { type: ['string', 'integer'], description: 'Delete candidates starting before this time: ISO with zone or epoch ms.' },
    keepDays: { type: 'number', exclusiveMinimum: 0, description: 'Shorthand for before = now - keepDays days.' },
    eventIds: { type: 'array', description: 'Explicit candidate ids to delete.' },
  }),
];

// Everything in a detection except the candidates themselves identifies the scan.
function detectorKey(detection) {
  const { events, count, truncated, ...config } = detection;
  return JSON.stringify(config);
}

export async function saveEvents(store, args = {}) {
  // "save" belongs to this tool, not to the detector, so it never reaches
  // analysisOptions (which rejects keys the detect_events schema does not know).
  const { save, category, confidence, source, notes, ...detectArgs } = args;
  const detection = await store.runAnalysis('detect_events', { ...detectArgs, eventRowIds: true });
  const detector = detectorKey(detection);
  const candidates = detection.events || [];
  const dryRun = save === false;
  const records = dryRun ? [] : candidates.map(candidate => ({
    startAt: Date.parse(candidate.start),
    endAt: Date.parse(candidate.end),
    lastTriggeredAt: Date.parse(candidate.lastTriggeredAt),
    firstRowId: candidate.firstRowId,
    lastRowId: candidate.lastRowId,
    detector,
    triggeredFrames: candidate.triggeredFrames,
    maxPga: candidate.maxPga,
    peakAt: candidate.peakAt,
    maxIntensity: candidate.maxIntensity ?? null,
    maxRatio: candidate.maxRatio ?? null,
    category: category ?? null,
    confidence: confidence ?? null,
    source: source ?? null,
    notes: notes ?? null,
  }));
  const written = store.insertEvents(records);
  return {
    from: detection.from,
    to: detection.to,
    detector: detection,
    count: candidates.length,
    truncated: !!detection.truncated,
    dryRun,
    saved: written.saved,
    existing: written.existing,
    events: written.events,
  };
}

export function listEvents(store, args = {}) {
  const timeMs = (value, label) => {
    if (value === undefined) return null;
    const ms = typeof value === 'string' && /^\d+$/.test(value) ? Number(value)
      : typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(new Date(ms).getTime())) throw new Error(`${label} must be an ISO timestamp or epoch ms`);
    return ms;
  };
  const fromMs = timeMs(args.from, 'from');
  const toMs = timeMs(args.to, 'to');
  if (fromMs != null && toMs != null && fromMs >= toMs) throw new Error('from must precede to');
  let minPga = null;
  if (args.minPga !== undefined) {
    minPga = Number(args.minPga);
    if (!Number.isFinite(minPga) || minPga < 0) throw new Error('minPga must be a non-negative number');
  }
  return store.listEvents({ limit: args.limit, offset: args.offset, order: args.order, fromMs, toMs, minPga, category: args.category, source: args.source });
}

export function getEvent(store, args = {}) {
  const event = store.getEvent(args);
  if (!event) throw new Error(`Event ${args.eventId} not found`);
  return event;
}

export function replayEvent(store, args = {}) {
  const event = store.getEvent(args);
  if (!event) throw new Error(`Event ${args.eventId} not found`);
  const includeWaveform = !!args.includeWaveform;
  const limit = includeWaveform ? Math.min(args.limit ?? 100, MAX_WAVEFORM_FRAMES) : args.limit ?? 100;
  return store.replayEvent({
    event, limit, offset: args.offset ?? 0, includeWaveform,
  });
}

const CSV_HEADER = 'tsIso,receivedAtIso,frameId,count,intensity,pga,rms_x,rms_y,rms_z,pk_x,pk_y,pk_z,sensorOnline,sensorError';

// Frames are read page by page so a long candidate never has to fit in memory,
// and waveform pages are capped the same way replay_event caps them.
function* eventPages(store, event, includeWaveform) {
  let offset = 0;
  for (;;) {
    const page = store.replayEvent({
      event, limit: includeWaveform ? MAX_WAVEFORM_FRAMES : 500, offset, includeWaveform,
    });
    yield page;
    if (!page.hasMore) return;
    offset = page.nextOffset;
  }
}

export function exportEvent(store, args = {}) {
  const event = store.getEvent(args);
  if (!event) throw new Error(`Event ${args.eventId} not found`);
  const requested = String(args.format ?? 'mseed').toLowerCase();
  const format = requested === 'csv' || requested === 'jsonl' ? requested : 'mseed';
  const target = args.path || path.join(os.tmpdir(), `es-net-event-${event.eventId}-${Date.now()}.${format}`);
  const sampleRate = Number(args.sampleRate) > 0 ? Number(args.sampleRate) : 50;
  // miniSEED is the waveform, so it always needs the samples; JSONL carries them
  // only when asked (a summary line is much smaller); CSV never does.
  const includeWaveform = format === 'mseed' || (format === 'jsonl' && !!args.includeWaveform);
  const writer = format === 'mseed' ? createMseedWriter({ outPath: target, rate: sampleRate }) : null;
  const fd = writer ? null : fs.openSync(target, 'wx');
  let rows = 0, bytes = 0, historyStatus = 'complete';
  try {
    if (fd !== null) {
      const first = format === 'csv' ? `${CSV_HEADER}\n` : '';
      if (first) { fs.writeSync(fd, first, null, 'utf8'); bytes += Buffer.byteLength(first); }
    }
    for (const page of eventPages(store, event, includeWaveform)) {
      historyStatus = page.historyStatus;
      for (const frame of page.frames) {
        rows++;
        if (writer) {
          writer.pushFrame(frame.ts, frame);
          continue;
        }
        const line = format === 'csv'
          ? `${frame.tsIso},${frame.receivedAtIso},${frame.frameId ?? ''},${frame.count},${frame.intensity ?? ''},${frame.pga ?? ''},` +
            `${frame.rms.x ?? ''},${frame.rms.y ?? ''},${frame.rms.z ?? ''},${frame.peak.x ?? ''},${frame.peak.y ?? ''},${frame.peak.z ?? ''},${frame.sensorOnline},${frame.sensorError}\n`
          : `${JSON.stringify(frame)}\n`;
        fs.writeSync(fd, line, null, 'utf8');
        bytes += Buffer.byteLength(line);
      }
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  // Nothing survived retention: an empty miniSEED or CSV file looks like a valid
  // recording to other tools, so say so instead of leaving a zero-byte file.
  if (!rows) {
    if (writer) writer.close();
    try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
    return { path: null, format, rows: 0, bytes: 0, event, historyStatus, empty: true };
  }
  if (writer) {
    const written = writer.close();
    return { path: written.path, format, rows, bytes: written.bytes, event, historyStatus,
      sampleRate, records: written.records, samples: written.samples,
      channels: written.traces.map(trace => `${trace.network}.${trace.station}.${trace.location}.${trace.channel}`) };
  }
  return { path: target, format, rows, bytes, event, historyStatus, includeWaveform };
}

const EVENT_EXPORT_FIELDS = ['eventId', 'start', 'end', 'durationMs', 'maxPga', 'triggeredFrames', 'category', 'confidence', 'source', 'notes', 'detector'];
function csvEscape(value) {
  const s = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\n\r]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}
export function exportEvents(store, args = {}) {
  const requestedFormat = String(args.format ?? 'csv').toLowerCase();
  if (requestedFormat !== 'csv' && requestedFormat !== 'jsonl') throw new Error('format must be csv or jsonl');
  const format = requestedFormat;
  if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 500)) throw new Error('limit must be an integer between 1 and 500');
  if (args.order !== undefined && args.order !== 'asc' && args.order !== 'desc') throw new Error('order must be asc or desc');
  const timeMs = (value, label) => {
    if (value === undefined) return null;
    const ms = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(new Date(ms).getTime())) throw new Error(`${label} must be an ISO timestamp or epoch ms`);
    return ms;
  };
  const fromMs = timeMs(args.from, 'from');
  const toMs = timeMs(args.to, 'to');
  if (fromMs != null && toMs != null && fromMs >= toMs) throw new Error('from must precede to');
  let minPga = null;
  if (args.minPga !== undefined) {
    minPga = Number(args.minPga);
    if (!Number.isFinite(minPga) || minPga <= 0) throw new Error('minPga must be a positive number');
  }
  const limit = args.limit ?? 500;
  const collected = [];
  let offset = 0;
  while (collected.length < limit) {
    const page = store.listEvents({ limit: Math.min(limit - collected.length, 500), offset, order: args.order ?? 'desc', fromMs, toMs, minPga, category: args.category ?? null, source: args.source ?? null });
    if (!page.events?.length) break;
    collected.push(...page.events);
    if (!page.hasMore) break;
    offset = page.nextOffset ?? (offset + page.events.length);
    if (offset >= (page.total ?? 0)) break;
  }
  if (!collected.length) return { path: null, format, rows: 0, bytes: 0, empty: true };
  const target = args.path || path.join(os.tmpdir(), `es-net-events-${Date.now()}.${format}`);
  const fd = fs.openSync(target, 'wx');
  let bytes = 0;
  try {
    if (format === 'csv') {
      const header = EVENT_EXPORT_FIELDS.join(',') + '\n';
      fs.writeSync(fd, header, null, 'utf8'); bytes += Buffer.byteLength(header);
      for (const e of collected) {
        const line = EVENT_EXPORT_FIELDS.map(f => csvEscape(e[f])).join(',') + '\n';
        fs.writeSync(fd, line, null, 'utf8'); bytes += Buffer.byteLength(line);
      }
    } else {
      for (const e of collected) {
        const line = JSON.stringify(Object.fromEntries(EVENT_EXPORT_FIELDS.map(f => [f, e[f] ?? null]))) + '\n';
        fs.writeSync(fd, line, null, 'utf8'); bytes += Buffer.byteLength(line);
      }
    }
  } finally { fs.closeSync(fd); }
  return { path: target, format, rows: collected.length, bytes };
}

export function updateEvents(store, args = {}) {
  const ids = args.eventIds;
  if (!Array.isArray(ids) || !ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('eventIds must be a non-empty array of positive integers');
  const clearList = args.clear ?? [];
  if (!Array.isArray(clearList) || clearList.some(f => !['category', 'confidence', 'source', 'notes'].includes(f))) throw new Error('clear may only contain category, confidence, source, notes');
  const fields = {};
  for (const f of ['category', 'confidence', 'source', 'notes']) {
    if (clearList.includes(f)) { fields[f] = null; continue; }
    if (Object.hasOwn(args, f) && args[f] !== undefined) {
      if (f === 'confidence' && (!Number.isFinite(args[f]) || args[f] < 0 || args[f] > 1)) throw new Error('confidence must be between 0 and 1');
      if (f !== 'confidence' && typeof args[f] !== 'string') throw new Error(`${f} must be a string`);
      fields[f] = args[f];
    }
  }
  if (!Object.keys(fields).length) throw new Error('nothing to update');
  const result = store.updateEvents(ids, fields);
  return { updated: result.updated, missing: result.missing, fields: Object.keys(fields) };
}

export function pruneEvents(store, args = {}) {
  const eventIds = Array.isArray(args.eventIds) && args.eventIds.length ? args.eventIds : null;
  let beforeMs = null;
  if (args.before !== undefined) {
    const value = typeof args.before === 'string' && /^\d+$/.test(args.before) ? Number(args.before) : args.before;
    beforeMs = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(beforeMs)) throw new Error('before must be an ISO timestamp or epoch ms');
  } else if (args.keepDays !== undefined) {
    const days = Number(args.keepDays);
    if (!Number.isFinite(days) || days <= 0) throw new Error('keepDays must be a positive number');
    beforeMs = Date.now() - days * 86400000;
  }
  if (beforeMs === null && !eventIds) throw new Error('before, keepDays or eventIds is required');
  const result = store.pruneEvents({ beforeMs, eventIds });
  return {
    removed: result.removed,
    ...(beforeMs === null ? {} : { before: new Date(beforeMs).toISOString() }),
    ...(eventIds ? { eventIds } : {}),
    remaining: store.listEvents({ limit: 1 }).total ?? null,
  };
}

export function callEventTool(name, store, args = {}) {
  switch (name) {
    case 'save_events': return saveEvents(store, args);
    case 'list_events': return listEvents(store, args);
    case 'get_event': return getEvent(store, args);
    case 'replay_event': return replayEvent(store, args);
    case 'export_event': return exportEvent(store, args);
    case 'export_events': return exportEvents(store, args);
    case 'update_events': return updateEvents(store, args);
    case 'prune_events': return pruneEvents(store, args);
    default: throw new Error(`unknown event tool ${name}`);
  }
}
