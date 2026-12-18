import assert from 'node:assert/strict';
import { createHealthAlerts, HEALTH_ALERT_TOOLS } from './health-alerts.mjs';

console.log('health alert tests');

assert.ok(HEALTH_ALERT_TOOLS.some((t) => t.name === 'set_health_alert_rule'));

let nowMs = 1_700_000_000_000;
const notifications = [];
const webhooks = [];
let report = {
  level: 'warning',
  warnings: ['data_gaps', 'sequence_anomaly', 'weak_wifi'],
  dataGaps: { present: true, gapCount: 4, significantGapCount: 2, missingIds: 6, estimatedCoveragePct: 91, longestIntervalMs: 5000 },
  sequenceAnomaly: { present: true, duplicateFrames: 1, idRegressions: 1, clockRegressions: 0 },
};
let fail = null;

const engine = createHealthAlerts({
  evaluate: async () => { if (fail) throw new Error(fail); return report; },
  notify: (payload) => notifications.push(payload),
  post: async (url, payload) => { webhooks.push({ url, payload }); },
  now: () => nowMs,
  log: () => {},
});

// Defaults are the two warnings the user asked for, with a long interval so a
// unit test does not wait for the timer.
const set = await engine.call('set_health_alert_rule', { intervalMs: 300000, windowMs: 900000, cooldownMs: 600000, webhookUrl: 'http://hooks.test/health' });
assert.deepEqual(set.rule.warnings, ['data_gaps', 'sequence_anomaly']);
assert.equal(set.rule.enabled, true);
assert.equal(engine.status().running, true);

const first = await engine.evaluateOnce();
assert.deepEqual(first.matched, ['data_gaps', 'sequence_anomaly']);
assert.equal(first.alert.gapCount, 4);
assert.equal(first.alert.missingIds, 6);
assert.equal(notifications.length, 1);
assert.equal(notifications[0].data.type, 'health_alert');
assert.equal(notifications[0].level, 'warning');
await new Promise((resolve) => setImmediate(resolve));
assert.equal(webhooks.length, 1);
assert.equal(webhooks[0].url, 'http://hooks.test/health');
assert.equal(webhooks[0].payload.type, 'health_alert');

// Inside the cooldown the same condition is suppressed, but still visible in
// lastResult so a client can explain why no new notification arrived.
nowMs += 1000;
const suppressed = await engine.evaluateOnce();
assert.equal(suppressed.suppressed, true);
assert.equal(notifications.length, 1);
assert.equal(engine.status().counts.suppressed, 1);

// A window without a matching warning does not alert.
nowMs += 600000;
report = { level: 'ok', warnings: ['weak_wifi'], dataGaps: { estimatedCoveragePct: 99 }, sequenceAnomaly: { present: false } };
const quiet = await engine.evaluateOnce();
assert.deepEqual(quiet.matched, []);
assert.equal(notifications.length, 1);

// The next matching window after the cooldown raises again.
nowMs += 1000;
report = { level: 'warning', warnings: ['sequence_anomaly'], dataGaps: { estimatedCoveragePct: 99 }, sequenceAnomaly: { present: true, duplicateFrames: 0, idRegressions: 2, clockRegressions: 0 } };
const second = await engine.evaluateOnce();
assert.deepEqual(second.matched, ['sequence_anomaly']);
assert.equal(notifications.length, 2);
assert.equal(engine.status().counts.raised, 2);

const page = await engine.call('list_health_alerts', { limit: 1 });
assert.equal(page.total, 2);
assert.equal(page.hasMore, true);
assert.equal((await engine.call('clear_health_alerts')).cleared, 2);
assert.equal(engine.status().alertCount, 0);
assert.ok(engine.status().rule, 'clearing alerts keeps the rule');

// A failed evaluation is counted and does not break the engine.
fail = 'database is busy';
const failed = await engine.evaluateOnce();
assert.match(failed.error, /database is busy/);
assert.equal(engine.status().counts.errors, 1);
fail = null;

await assert.rejects(engine.call('set_health_alert_rule', { warnings: ['bogus'] }), /unknown health warning/);
await assert.rejects(engine.call('set_health_alert_rule', { intervalMs: 100 }), /intervalMs/);

const cleared = await engine.call('set_health_alert_rule', { clear: true });
assert.equal(cleared.cleared, true);
assert.equal(engine.status().rule, null);
assert.equal(engine.status().running, false);
engine.stop();

console.log('health alert tests passed');
