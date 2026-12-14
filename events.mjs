// Saved vibration candidates.
//
// detect_events is a scan: its output is a hint that something moved, not a
// record. Saving turns a scan into something addressable — an id, the detector
// settings that produced it, and the exact frame rows so a replay cuts the event
// at the same place even if several frames share one timestamp.
import { ANALYSIS_TOOLS } from './analysis.mjs';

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
      },
    },
  },
  tool('list_events', 'List saved vibration candidates, newest first by default.', {
    limit: pageLimit(50, 500, 'Events per page.'),
    offset,
    order: { type: 'string', enum: ['asc', 'desc'], default: 'desc', description: 'Order by event start time.' },
  }),
  tool('get_event', 'Get one saved vibration candidate with the detector settings that produced it.', { eventId }, ['eventId']),
  tool('replay_event', 'Read the frames of one saved candidate from the first trigger through the last, in receive order.', {
    eventId,
    limit: pageLimit(100, 500, `Frames per page (at most ${MAX_WAVEFORM_FRAMES} with waveform).`),
    offset,
    includeWaveform: { type: 'boolean', default: false, description: 'Include the stored x, y and z sample arrays.' },
  }, ['eventId']),
];

// Everything in a detection except the candidates themselves identifies the scan.
function detectorKey(detection) {
  const { events, count, truncated, ...config } = detection;
  return JSON.stringify(config);
}

export async function saveEvents(store, args = {}) {
  // "save" belongs to this tool, not to the detector, so it never reaches
  // analysisOptions (which rejects keys the detect_events schema does not know).
  const { save, ...detectArgs } = args;
  const detection = await store.runAnalysis('detect_events', { ...detectArgs, eventRowIds: true });
  const detector = detectorKey(detection);
  const candidates = detection.events || [];
  const dryRun = save === false;
  const records = dryRun ? [] : candidates.map(candidate => ({
    startAt: Date.parse(candidate.start),
    endAt: Date.parse(candidate.end),
    lastTriggeredAt: Date.parse(candidate.peakAt),
    firstRowId: candidate.firstRowId,
    lastRowId: candidate.lastRowId,
    detector,
    triggeredFrames: candidate.triggeredFrames,
    maxPga: candidate.maxPga,
    peakAt: candidate.peakAt,
    maxIntensity: candidate.maxIntensity ?? null,
    maxRatio: candidate.maxRatio ?? null,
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
  return store.listEvents(args);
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

export function callEventTool(name, store, args = {}) {
  switch (name) {
    case 'save_events': return saveEvents(store, args);
    case 'list_events': return listEvents(store, args);
    case 'get_event': return getEvent(store, args);
    case 'replay_event': return replayEvent(store, args);
    default: throw new Error(`unknown event tool ${name}`);
  }
}
