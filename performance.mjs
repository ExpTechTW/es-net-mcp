import os from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';

export const performanceTool = {
  name: 'get_performance_diagnostics',
  description: 'Diagnose slow MCP tools and queries under load: event-loop lag, RPC/tool latency, SSE dispatch delay, SQLite writer pressure and analysis worker queue/execution time. Read-only and redaction-safe.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    limit: { type: 'integer', minimum: 1, maximum: 200, default: 20, description: 'Maximum recent request records to return.' },
    slowOnly: { type: 'boolean', default: false, description: 'Return only requests above the slow threshold.' },
  } },
};

function elapsedMs(started) {
  return Number(process.hrtime.bigint() - started) / 1e6;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}

function pushRing(ring, value, capacity) {
  ring.push(value);
  if (ring.length > capacity) ring.shift();
}

function summarize(samples) {
  const n = samples.length;
  if (!n) return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  const total = samples.reduce((sum, value) => sum + value, 0);
  return {
    count: n,
    meanMs: round(total / n),
    p50Ms: round(percentile(samples, 0.50)),
    p95Ms: round(percentile(samples, 0.95)),
    p99Ms: round(percentile(samples, 0.99)),
    maxMs: round(Math.max(...samples)),
  };
}

export function createPerformanceMonitor({ slowRpcMs = 250, slowToolMs = 250, capacity = 100, lagSampleMs = 500 } = {}) {
  const eventLoop = monitorEventLoopDelay({ resolution: 10 });
  eventLoop.enable();

  const startedAt = Date.now();
  let cpuPrevious = process.cpuUsage();
  let lagAt = Date.now();
  const lagRing = [];
  const lagTimer = setInterval(() => {
    const now = Date.now();
    pushRing(lagRing, Math.max(0, now - lagAt - lagSampleMs), capacity);
    lagAt = now;
  }, lagSampleMs);
  lagTimer.unref?.();

  const rpc = {
    active: 0, maxActive: 0, total: 0, slowCount: 0, maxMs: 0,
    totalMs: 0, durations: [], recent: [], byMethod: {},
  };
  const tools = {
    active: 0, maxActive: 0, total: 0, slowCount: 0, maxMs: 0,
    totalMs: 0, durations: [], recent: [], byTool: {},
  };
  const sse = { count: 0, slowCount: 0, maxMs: 0, totalMs: 0, durations: [], recent: [] };

  function recordBase(base, nameKey, name, durationMs, startedAtMs, error, extra = {}) {
    const ms = round(durationMs);
    base.total++;
    base.totalMs += ms;
    base.maxMs = Math.max(base.maxMs, ms);
    pushRing(base.durations, ms, capacity);
    const key = name || 'unknown';
    const item = base[nameKey][key] ?? { count: 0, slowCount: 0, totalMs: 0, maxMs: 0 };
    item.count++;
    item.totalMs += ms;
    item.maxMs = Math.max(item.maxMs, ms);
    base[nameKey][key] = item;
    const record = { at: new Date(startedAtMs).toISOString(), name: key, durationMs: ms,
      slow: ms >= (nameKey === 'byTool' ? slowToolMs : slowRpcMs), error: !!error, ...extra };
    if (record.slow) base.slowCount++;
    if (record.slow) item.slowCount++;
    pushRing(base.recent, record, capacity);
  }

  function startRpc(message) {
    const started = process.hrtime.bigint();
    const atMs = Date.now();
    rpc.active++;
    rpc.maxActive = Math.max(rpc.maxActive, rpc.active);
    const method = message?.method || 'unknown';
    const toolName = method === 'tools/call' ? (message?.params?.name || 'unknown') : null;
    if (toolName) {
      tools.active++;
      tools.maxActive = Math.max(tools.maxActive, tools.active);
    }
    return (error = null) => {
      const ms = elapsedMs(started);
      rpc.active = Math.max(0, rpc.active - 1);
      recordBase(rpc, 'byMethod', method, ms, atMs, error);
      if (toolName) {
        tools.active = Math.max(0, tools.active - 1);
        recordBase(tools, 'byTool', toolName, ms, atMs, error);
      }
    };
  }

  function recordSseDispatch(atMs, kind = 'frame') {
    const ms = round(Math.max(0, Date.now() - (Number(atMs) || Date.now())));
    sse.count++;
    sse.totalMs += ms;
    sse.maxMs = Math.max(sse.maxMs, ms);
    pushRing(sse.durations, ms, capacity);
    const record = { at: new Date(atMs || Date.now()).toISOString(), kind, durationMs: ms,
      slow: ms >= slowRpcMs };
    if (record.slow) sse.slowCount++;
    pushRing(sse.recent, record, capacity);
  }

  function status({ limit = 20, slowOnly = false, sse: sseState = null, db = null } = {}) {
    const cpu = process.cpuUsage(cpuPrevious);
    cpuPrevious = process.cpuUsage();
    const mem = process.memoryUsage();
    const eventLoopMs = {
      meanMs: round(eventLoop.mean / 1e6),
      p50Ms: round(eventLoop.percentile(50) / 1e6),
      p95Ms: round(eventLoop.percentile(95) / 1e6),
      p99Ms: round(eventLoop.percentile(99) / 1e6),
      maxMs: round(eventLoop.max / 1e6),
    };

    const rpcSummary = summarize(rpc.durations);
    const toolSummary = summarize(tools.durations);
    const sseSummary = summarize(sse.durations);
    const lagSummary = summarize(lagRing);
    const maxRecords = Math.min(Math.max(Number(limit) || 20, 1), 200);
    let records = [...rpc.recent].reverse();
    if (slowOnly) records = records.filter(record => record.slow);
    records = records.slice(0, maxRecords);

    const warnings = [];
    const recommendations = [];
    if (eventLoopMs.p95Ms >= 50) {
      warnings.push('event_loop_lag');
      recommendations.push('P95 event-loop lag is high; reduce synchronous JSON/tool work and external-process calls on the main thread.');
    }
    if (rpcSummary.p95Ms >= slowRpcMs || rpc.slowCount) {
      warnings.push('slow_rpc_requests');
      recommendations.push('Check recent RPC records and compare tool duration with SQLite writer/worker queue pressure.');
    }
    if (toolSummary.p95Ms >= slowToolMs) {
      warnings.push('slow_tool_requests');
    }
    if (sseSummary.p95Ms >= slowRpcMs) {
      warnings.push('sse_dispatch_lag');
      recommendations.push('SSE frames are arriving later on the main thread; keep receive handling lightweight and inspect receiver message throughput.');
    }

    const writer = db?.writer ?? null;
    if (writer?.retries > 0 || writer?.oldestPendingMs >= 5000) {
      warnings.push('sqlite_writer_pressure');
      recommendations.push('SQLite writes are retrying or queued for 5 seconds or longer; inspect lock holders and batch commit latency.');
    }
    if (writer?.droppedFrames > 0) {
      warnings.push('sqlite_queue_overflow');
      recommendations.push('The bounded write queue dropped frames; increase capacity only if memory permits, or reduce lock contention.');
    }

    const analysis = db?.db?.analysis ?? db?.analysis ?? null;
    if (analysis?.queueDepth > 0 || analysis?.maxWaitMs >= slowToolMs) {
      warnings.push('analysis_worker_queue');
      recommendations.push('Analysis calls are waiting for worker slots; increase --analysis-workers only when CPU/SQLite permits.');
    }
    if (db?.dbWorkerRequests?.slowCount > 0) {
      warnings.push('slow_db_worker_requests');
      recommendations.push('SQLite worker request round trips are slow; inspect db operations and writer lock latency.');
    }

    const dbOperations = db?.db?.operations ?? db?.operations ?? null;
    if (dbOperations?.slowCount > 0) {
      warnings.push('slow_db_operations');
    }

    return {
      generatedAt: new Date().toISOString(),
      uptimeMs: Date.now() - startedAt,
      process: {
        pid: process.pid,
        node: process.version,
        platform: `${process.platform}/${process.arch}`,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
        cpuUserMsDelta: round(cpu.user / 1000),
        cpuSystemMsDelta: round(cpu.system / 1000),
        loadAverage1m: round(os.loadavg()[0], 3),
      },
      eventLoop: {
        ...eventLoopMs,
        timerLagP95Ms: lagSummary.p95Ms,
        timerLagMaxMs: lagSummary.maxMs,
      },
      rpc: {
        active: rpc.active,
        maxActive: rpc.maxActive,
        slowThresholdMs: slowRpcMs,
        slowCount: rpc.slowCount,
        ...rpcSummary,
        byMethod: Object.fromEntries(Object.entries(rpc.byMethod).map(([name, value]) => [name, {
          ...value, meanMs: round(value.totalMs / value.count),
        }])),
      },
      tools: {
        active: tools.active,
        maxActive: tools.maxActive,
        slowThresholdMs: slowToolMs,
        slowCount: tools.slowCount,
        ...toolSummary,
        byTool: Object.fromEntries(Object.entries(tools.byTool).map(([name, value]) => [name, {
          ...value, meanMs: round(value.totalMs / value.count),
        }])),
      },
      sseDispatch: {
        slowThresholdMs: slowRpcMs,
        slowCount: sse.slowCount,
        ...sseSummary,
        recent: [...sse.recent].reverse().slice(0, maxRecords),
        state: sseState,
      },
      db,
      recentRequests: records,
      warnings: [...new Set(warnings)],
      recommendations: [...new Set(recommendations)],
      slowOnly: !!slowOnly,
      limit: maxRecords,
    };
  }

  function close() {
    clearInterval(lagTimer);
    eventLoop.disable();
  }

  return { startRpc, recordSseDispatch, status, close };
}
