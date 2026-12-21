// Own the socket, device clock observations, replay cursors and watchdog here.
// Neither an MCP response nor a busy SQLite connection runs on this event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { decodeFrame } from './decode.mjs';
import { FRAME_MS, HISTORY_CAP } from './async-store.mjs';

const { urls, stallMs } = workerData;
const cursors = new Map();
const seen = new Set();
const resume = { requests: 0, recoveredFrames: 0, skippedIds: 0, bootChanges: 0,
  requestedAfter: null, advertisedRange: null, lastFrameId: null };
const counts = { info: 0, status: 0, data: 0, errors: 0, duplicates: 0 };
const stream = { reconnects: 0, bytesTotal: 0, bytesPerSec: null, connectedAt: null };
let urlIndex = 0, activeIndex = null, stalls = 0, connected = false, lastByteAt = null;
let stopping = false, controller, retry;
parentPort.on('message', () => {
  stopping = true;
  controller?.abort();
  clearTimeout(retry);
  parentPort.close();
});

function publish(event = {}) {
  parentPort.postMessage({ ...event, state: { connected, urlIndex, activeIndex, counts, stream, resume, stalls, lastByteAt } });
}

function frameId(value) {
  const n = /^\d+$/.test(value ?? '') ? Number(value) : NaN;
  return Number.isSafeInteger(n) ? n : null;
}

function begin(url) {
  const cursor = cursors.get(url) ?? { boot: null, lastFrameId: null, previous: null };
  cursors.set(url, cursor);
  const requestUrl = new URL(url);
  resume.requestedAfter = cursor.lastFrameId;
  resume.advertisedRange = null;
  if (cursor.lastFrameId != null) {
    requestUrl.searchParams.set('last', cursor.lastFrameId);
    resume.requests++;
  }
  return { cursor, requestUrl, requestedBoot: cursor.boot, hasData: false };
}

function diagnostic(kind, atMs, extra = {}) {
  return { kind, atMs, endpoint: activeIndex, reconnects: stream.reconnects, connectedAtMs: stream.connectedAt,
    requestedAfter: resume.requestedAfter, advertisedRange: resume.advertisedRange, ...extra };
}

function comment(session, line) {
  const { cursor } = session;
  const boot = /^:\s*boot\s+([\w-]{1,128})\s*$/.exec(line);
  if (boot) {
    // A missing boot comment is not evidence of a restart.
    if (cursor.boot != null && cursor.boot !== boot[1]) {
      resume.bootChanges++;
      resume.advertisedRange = null;
      resume.lastFrameId = cursor.lastFrameId = cursor.previous = null;
      publish({ gap: diagnostic('boot_change', Date.now()) });
    }
    cursor.boot = boot[1];
    return;
  }
  const replay = /^:\s*replay\s+(\d+)-(\d+)\s*$/.exec(line);
  if (!replay || resume.requestedAfter == null || !session.requestedBoot || session.requestedBoot !== cursor.boot) return;
  const from = frameId(replay[1]), to = frameId(replay[2]);
  if (from != null && to != null && from <= to && to > resume.requestedAfter) {
    resume.advertisedRange = { from: Math.max(from, resume.requestedAfter + 1), to };
  }
}

function accept(session, data, id, atMs) {
  const { cursor } = session;
  if (id != null) {
    const key = `${cursor.boot ?? ''}|${data.ts}|${id}`;
    if (seen.has(key)) {
      counts.duplicates++;
      publish({ gap: diagnostic('duplicate', atMs, { frameId: id, deviceTs: data.ts }) });
      return;
    }
    seen.add(key);
    if (seen.size > HISTORY_CAP) seen.delete(seen.values().next().value);
  }
  const prev = cursor.previous, last = cursor.lastFrameId;
  const replay = resume.advertisedRange;
  const replayed = !!(replay && id != null && id >= replay.from && id <= replay.to);
  const missingIds = last != null && id != null ? Math.max(0, id - last - 1) : 0;
  const receiveIntervalMs = prev ? atMs - prev.atMs : null;
  const deviceIntervalMs = prev ? data.ts - prev.ts : null;
  const regressed = prev && (deviceIntervalMs <= 0 || (id != null && prev.id != null && id <= prev.id));
  const kind = missingIds ? 'missing_ids' : regressed ? 'sequence_anomaly' : id == null ? 'missing_id'
    : receiveIntervalMs > 1.5 * FRAME_MS ? 'receive_gap' : replayed ? 'replay_frame' : null;
  const gap = kind && diagnostic(kind, atMs, {
    previousFrameId: prev?.id ?? null, cursorFrameId: last, frameId: id, missingIds,
    previousReceivedAt: prev?.atMs ?? null, previousDeviceTs: prev?.ts ?? null, deviceTs: data.ts,
    ...(missingIds ? { firstMissingId: last + 1, lastMissingId: id - 1 } : {}),
    receiveIntervalMs, deviceIntervalMs, replayed, afterReconnect: !session.hasData && !!prev,
  });
  session.hasData = true;
  cursor.previous = { ts: data.ts, id, atMs };
  if (id != null && (last == null || id > last)) {
    resume.skippedIds += missingIds;
    resume.lastFrameId = cursor.lastFrameId = id;
    if (replayed) resume.recoveredFrames++;
  }
  data.seq = ++counts.data;
  data.receivedAt = atMs;
  data.frameId = id;
  publish({ frame: data, atMs, gap });
}

function decode(session, id, text, atMs) {
  let frame;
  try { frame = decodeFrame(Buffer.from(text, 'base64')); }
  catch (err) {
    counts.errors++;
    const reason = err.message.startsWith('CRC mismatch') ? 'crc_mismatch' : 'invalid_frame';
    publish({ error: `frame decode failed (${reason})`, gap: diagnostic('decode_error', atMs, { frameId: id, reason }) });
    return;
  }
  if (frame.kind === 'data') accept(session, frame, id, atMs);
  else if (frame.kind === 'info' || frame.kind === 'status') {
    counts[frame.kind]++;
    publish({ frame, atMs });
  }
}

async function readStream(body, session, watchdog) {
  const reader = body.getReader(), decoder = new TextDecoder();
  let buf = '', data = '', id = null;
  while (!stopping) {
    const { done, value } = await reader.read();
    if (done) throw new Error('stream closed by device');
    const at = lastByteAt = Date.now();
    stream.bytesTotal += value.length;
    const seconds = (at - stream.connectedAt) / 1000;
    stream.bytesPerSec = seconds > 1 ? Math.round(stream.bytesTotal / seconds) : null;
    const before = counts.data;
    buf += decoder.decode(value, { stream: true });
    let index;
    while ((index = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, index).replace(/\r$/, '');
      buf = buf.slice(index + 1);
      if (!line) {
        if (data) decode(session, id, data, at);
        data = ''; id = null;
      } else if (line.startsWith(':')) comment(session, line);
      else if (line.startsWith('id:')) id = frameId(line.slice(3).trim());
      else if (line.startsWith('data:')) data += line.slice(5).trimStart();
      if (data.length > 1048576) throw new Error('oversize SSE event');
    }
    if (buf.length > 1048576) throw new Error('oversize SSE line');
    if (before !== counts.data) watchdog.refresh();
  }
}

async function connect() {
  const session = begin(urls[urlIndex]);
  controller = new AbortController();
  let stalled = false;
  const watchdog = setTimeout(() => { stalls++; stalled = true; controller.abort(); }, stallMs);
  try {
    const res = await fetch(session.requestUrl, { headers: { Accept: 'text/event-stream' }, signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    if (stopping) return;
    connected = true;
    activeIndex = urlIndex;
    resume.lastFrameId = session.cursor.lastFrameId;
    lastByteAt = null;
    watchdog.refresh();
    if (stream.connectedAt != null) stream.reconnects++;
    Object.assign(stream, { connectedAt: Date.now(), bytesTotal: 0, bytesPerSec: null });
    publish({ opened: true });
    await readStream(res.body, session, watchdog);
  } catch (err) {
    if (stopping) return;
    const endpoint = urlIndex;
    if (!session.hasData) urlIndex = (urlIndex + 1) % urls.length;
    connected = false;
    counts.errors++;
    const error = stalled ? `No new data for ${stallMs} ms` : err.message;
    publish({ error, endpoint, gap: diagnostic(stalled ? 'stall' : 'disconnect', Date.now(), {
      endpoint, previousFrameId: session.cursor.lastFrameId, lastByteAt,
    }) });
    retry = setTimeout(connect, 1000);
  } finally {
    clearTimeout(watchdog);
    controller.abort();
  }
}

await connect();
