import { Worker } from 'node:worker_threads';

export const HISTORY_MS = 30 * 60 * 1000;
export const FRAME_MS = 500;
export const HISTORY_CAP = HISTORY_MS / FRAME_MS;
const BATCH = 64;

// Only one unacknowledged message can sit in the writer's MessagePort. The
// remaining packets stay here, so lock contention cannot grow that port forever.
// A packet contains one DATA (+ optional gap), one status, or a diagnostic.
export function createWriteQueue({ write, log = () => {}, onDiagnostic = () => {},
  capacity = HISTORY_CAP * 2, now = Date.now }) {
  let sequence = 0, committed = 0, timer, batch, running = false, stopped = false;
  let overflow = null, attempts = 0;
  const pending = [], waiters = new Set();
  const metrics = { writtenFrames: 0, pendingFrames: 0, retries: 0, droppedFrames: 0, droppedRecords: 0,
    lastBatchMs: null, maxBatchMs: 0, lastCommitAt: null, lastError: null, highWaterMark: 0,
    batchCount: 0, lastBatchSize: 0, maxBatchSize: 0, lastQueueWaitMs: 0, maxQueueWaitMs: 0 };

  function status() {
    const oldest = batch?.atMs ?? pending[0]?.queuedAt;
    return { ...metrics, capacity, pending: pending.length + (batch?.size ?? 0),
      inFlight: running ? batch.size : 0, oldestPendingMs: oldest == null ? 0 : Math.max(0, now() - oldest) };
  }

  function schedule(delay) {
    if (running || timer || stopped) return;
    timer = setTimeout(pump, delay);
  }

  function trim(at) {
    while (pending.length && (pending.length + (batch?.size ?? 0) > capacity || pending[0].queuedAt < at - HISTORY_MS)) {
      const { record } = pending.shift();
      metrics.droppedRecords++;
      overflow ??= { kind: 'writer_overflow', atMs: at, droppedFrames: 0, droppedRecords: 0 };
      overflow.droppedRecords++;
      if (record.frame) {
        metrics.pendingFrames--;
        metrics.droppedFrames++;
        overflow.droppedFrames++;
        overflow.firstFrameId ??= record.frame.frameId;
        overflow.lastFrameId = record.frame.frameId;
      }
      if (overflow.droppedRecords === 1) {
        log('[db] write buffer exceeded, dropping oldest queued records');
        onDiagnostic(overflow);
      }
    }
  }

  function enqueue(record) {
    if (stopped) throw new Error('database writer closed');
    const queuedAt = now();
    pending.push({ queuedAt, seq: ++sequence, record });
    if (record.frame) metrics.pendingFrames++;
    trim(queuedAt);
    metrics.highWaterMark = Math.max(metrics.highWaterMark, pending.length + (batch?.size ?? 0));
    if (pending.length >= BATCH && !running && !batch) void pump();
    else schedule(500);
  }

  function settle(error) {
    for (const w of waiters) {
      if (!error && w.target > committed) continue;
      waiters.delete(w);
      clearTimeout(w.timer);
      if (error) w.reject(error); else w.resolve();
    }
  }

  async function pump() {
    if (running || stopped) return;
    clearTimeout(timer); timer = null;
    trim(now());
    if (!batch) {
      if (!pending.length && !overflow) return;
      const items = pending.splice(0, BATCH);
      const records = items.map(item => item.record);
      if (overflow) records.push({ gap: overflow });
      overflow = null;
      batch = { records, size: items.length, through: items.at(-1)?.seq ?? sequence, atMs: items[0]?.queuedAt ?? now() };
    }
    running = true;
    const started = now();
    metrics.lastQueueWaitMs = Math.max(0, started - batch.atMs);
    metrics.maxQueueWaitMs = Math.max(metrics.maxQueueWaitMs, metrics.lastQueueWaitMs);
    metrics.lastBatchSize = batch.size;
    metrics.maxBatchSize = Math.max(metrics.maxBatchSize, batch.size);
    try {
      const written = await write(batch.records);
      metrics.writtenFrames += written;
      metrics.pendingFrames -= written;
      metrics.lastBatchMs = now() - started;
      metrics.maxBatchMs = Math.max(metrics.maxBatchMs, metrics.lastBatchMs);
      metrics.batchCount++;
      metrics.lastCommitAt = new Date(now()).toISOString();
      metrics.lastError = null;
      committed = batch.through;
      batch = null;
      attempts = 0;
      settle();
    } catch (error) {
      // The writer rolled back. Keep exactly this batch for the next attempt.
      metrics.retries++;
      metrics.lastError = error.message;
      if (++attempts === 1) {
        const failure = { kind: 'writer_retry', atMs: now(), sqliteCode: error.errcode ?? null,
          pendingFrames: metrics.pendingFrames };
        // Commit the diagnostic alongside the recovered batch, even if the
        // next instruction after the ACK is shutdown.
        batch.records.push({ gap: failure });
        onDiagnostic(failure);
        log(`[db] retaining failed batch for retry: ${error.message}`);
      }
    } finally {
      running = false;
      if (batch) schedule(Math.min(5000, 100 * 2 ** Math.min(6, attempts - 1)));
      else if (pending.length || overflow) schedule(0);
    }
  }

  // Wait for writes accepted before the read, not for an ever-moving live tail.
  function flush(timeoutMs = 5000) {
    if (stopped) return Promise.reject(new Error('database writer closed'));
    if (sequence <= committed && !batch && !overflow) return Promise.resolve();
    const promise = new Promise((resolve, reject) => {
      const waiter = { target: sequence, resolve, reject };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`database flush timed out with ${metrics.pendingFrames} frames pending`));
      }, timeoutMs);
      waiters.add(waiter);
    });
    if (!batch || !attempts) void pump();
    return promise;
  }
  function stop(error = new Error('database writer closed')) {
    stopped = true;
    clearTimeout(timer);
    settle(error);
  }
  return { enqueue, flush, status, stop };
}

export async function openAsyncStore({ log = () => {}, onDiagnostic, ...options }) {
  const worker = new Worker(new URL('./db-worker.mjs', import.meta.url), { workerData: options });
  const requests = new Map();
  let nextId = 0, dead, closing;
  const requestStats = {
    active: 0, maxActive: 0, total: 0, slowCount: 0, maxMs: 0, totalMs: 0,
    durations: [], recent: [], byMethod: {},
  };
  const percentile = (values, p) => {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const requestStatus = () => {
    const ms = requestStats.durations;
    const total = ms.length;
    const sum = ms.reduce((n, value) => n + value, 0);
    return {
      active: requestStats.active,
      maxActive: requestStats.maxActive,
      total: requestStats.total,
      slowCount: requestStats.slowCount,
      maxMs: Math.round(requestStats.maxMs * 100) / 100,
      meanMs: total ? Math.round(sum / total * 100) / 100 : 0,
      p95Ms: Math.round(percentile(ms, 0.95) * 100) / 100,
      p99Ms: Math.round(percentile(ms, 0.99) * 100) / 100,
      byMethod: requestStats.byMethod,
      recent: [...requestStats.recent].reverse().slice(0, 50),
    };
  };
  const finishRequest = (req, msg = {}) => {
    requestStats.active = Math.max(0, requestStats.active - 1);
    const ms = Number(process.hrtime.bigint() - req.started) / 1e6;
    const rounded = Math.round(ms * 100) / 100;
    requestStats.total++;
    requestStats.totalMs += rounded;
    requestStats.maxMs = Math.max(requestStats.maxMs, rounded);
    if (requestStats.durations.length >= 100) requestStats.durations.shift();
    requestStats.durations.push(rounded);
    const method = req.method;
    const item = requestStats.byMethod[method] ?? { count: 0, slowCount: 0, totalMs: 0, maxMs: 0 };
    item.count++;
    item.totalMs = Math.round((item.totalMs + rounded) * 100) / 100;
    item.maxMs = Math.max(item.maxMs, rounded);
    if (rounded >= 250) {
      requestStats.slowCount++;
      item.slowCount++;
    }
    requestStats.byMethod[method] = item;
    if (requestStats.recent.length >= 100) requestStats.recent.shift();
    requestStats.recent.push({
      at: new Date(req.atMs).toISOString(),
      method,
      durationMs: rounded,
      workerMs: typeof msg.durationMs === 'number' ? Math.round(msg.durationMs * 100) / 100 : null,
      slow: rounded >= 250,
      error: !!msg.error,
    });
  };
  const request = (method, ...args) => new Promise((resolve, reject) => {
    if (dead) return reject(dead);
    const id = ++nextId;
    const started = process.hrtime.bigint();
    const atMs = Date.now();
    requestStats.active++;
    requestStats.maxActive = Math.max(requestStats.maxActive, requestStats.active);
    requests.set(id, { resolve, reject, started, atMs, method });
    try { worker.postMessage({ id, method, args }); }
    catch (err) {
      requests.delete(id);
      const req = { started, atMs, method };
      finishRequest(req, { error: err.message });
      reject(err);
    }
  });
  const queue = createWriteQueue({ write: records => request('writeBatch', records), log, onDiagnostic });
  const store = {};
  const ready = new Promise(resolve => {
    worker.on('message', msg => {
      if (msg.log) return log(msg.log);
      if (msg.ready) return resolve(msg.ready);
      const req = requests.get(msg.id);
      if (!req) return;
      requests.delete(msg.id);
      finishRequest(req, msg);
      if (msg.error) req.reject(Object.assign(new Error(msg.error), { errcode: msg.errcode }));
      else req.resolve(msg.result);
    });
    const fail = err => {
      if (dead) return;
      dead = err;
      queue.stop(err);
      for (const r of requests.values()) {
        r.reject(err);
        finishRequest(r, { error: err.message });
      }
      requests.clear();
      if (store.enabled && !closing) {
        log(`[db] writer stopped with ${queue.status().pendingFrames} frames pending: ${err.message}`);
        store.enabled = false;
        store.reason = err.message;
        onDiagnostic?.({ kind: 'writer_stopped', atMs: Date.now(), pendingFrames: queue.status().pendingFrames });
      }
      resolve({ enabled: false, reason: err.message });
    };
    worker.on('error', fail);
    worker.on('exit', code => fail(new Error(`database worker exited (${code})`)));
  });
  Object.assign(store, await ready);
  if (!store.enabled) return store;
  for (const method of ['query', 'scanExtents', 'trendPoints', 'latestIdentity', 'event', 'runAnalysis', 'gapDiagnostics']) {
    store[method] = async (...args) => {
      await queue.flush();
      return request(method, ...args);
    };
  }
  store.enqueue = queue.enqueue;
  store.writerStatus = queue.status;
  store.performanceStatus = async () => {
    const db = await request('performanceStatus');
    return {
      writer: queue.status(),
      dbWorkerRequests: requestStatus(),
      db,
    };
  };
  store.stats = async () => {
    if (!queue.status().lastError) await queue.flush();
    const stats = await request('stats');
    const writer = queue.status();
    return { ...stats, writer, pending: writer.pendingFrames };
  };
  store.close = () => closing ??= (async () => {
    try {
      await queue.flush(10000);
      await request('close');
    } finally {
      queue.stop();
      await worker.terminate();
    }
  })();
  return store;
}
