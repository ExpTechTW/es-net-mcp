// This thread owns the only writable connection. The existing read-only
// analysis workers still run concurrently, even while another report is slow.
import { parentPort, workerData } from 'node:worker_threads';
import { openStoreSafe } from './db.mjs';
import { callEventTool } from './events.mjs';

const store = openStoreSafe({ ...workerData, log: log => parentPort.postMessage({ log }) });
const { enabled, path, identity, engine, reason } = store;
parentPort.postMessage({ ready: { enabled, path, identity, engine, reason } });
if (!enabled) parentPort.close();
else parentPort.on('message', async ({ id, method, args }) => {
  const started = process.hrtime.bigint();
  try {
    let result;
    switch (method) {
      case 'event': result = await callEventTool(args[0], store, args[1]); break;
      case 'runAnalysis': result = await store.runAnalysis(...args); break;
      case 'stats': case 'query': case 'scanExtents': case 'trendPoints':
      case 'latestIdentity': case 'writeBatch': case 'gapDiagnostics': case 'close':
        result = store[method](...args); break;
      case 'performanceStatus': result = store.performanceStatus?.() ?? null; break;
      default: throw new Error('Unknown database operation');
    }
    parentPort.postMessage({ id, result, durationMs: Number(process.hrtime.bigint() - started) / 1e6 });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message, errcode: error.errcode,
      durationMs: Number(process.hrtime.bigint() - started) / 1e6 });
  } finally {
    if (method === 'close') parentPort.close();
  }
});
