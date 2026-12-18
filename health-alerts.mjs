// Health alerts for get_health_report warnings.
//
// The PGA alert in alerts.mjs watches every live frame. This module watches the
// slower signal: a rolling get_health_report window. It raises one notification
// per cooldown when any configured warning (data_gaps, sequence_anomaly, ...)
// appears, so an MCP client or a webhook hears about a degrading device without
// having to poll get_health_report itself.
const MAX_ALERTS = 200;
const MAX_INTERVAL_MS = 3600000;
const MAX_WINDOW_MS = 86400000;
const MAX_COOLDOWN_MS = 86400000;
const DEFAULT_WARNINGS = ['data_gaps', 'sequence_anomaly'];
const ALLOWED_WARNINGS = new Set([
  'no_status', 'no_valid_frames', 'sensor_fault', 'data_gaps', 'sequence_anomaly',
  'possible_restart', 'weak_wifi', 'low_heap', 'high_cpu',
]);

function tool(name, description, properties) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, additionalProperties: false },
  };
}

function requireUrl(value) {
  if (value == null) return null;
  const url = String(value).trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('webhookUrl must be an http(s) URL');
  return url;
}

const iso = (ms) => ms == null ? null : new Date(ms).toISOString();

export const HEALTH_ALERT_TOOLS = [
  tool('set_health_alert_rule', 'Set or replace the rolling health alert rule. Every intervalMs it runs get_health_report over the last windowMs and raises one alert per cooldown when any configured warning appears. Defaults to data_gaps and sequence_anomaly. Notifications go out as MCP notifications/message and, if a webhook is given, as a JSON POST.', {
    warnings: {
      type: 'array',
      items: { type: 'string', enum: [...ALLOWED_WARNINGS] },
      description: 'Warning codes to alert on; defaults to ["data_gaps","sequence_anomaly"].',
    },
    intervalMs: { type: 'integer', minimum: 5000, maximum: MAX_INTERVAL_MS, description: 'How often to evaluate, default 300000 (5 minutes).' },
    windowMs: { type: 'integer', minimum: 60000, maximum: MAX_WINDOW_MS, description: 'Rolling get_health_report window, default 900000 (15 minutes).' },
    cooldownMs: { type: 'integer', minimum: 0, maximum: MAX_COOLDOWN_MS, description: 'Quiet period after a health alert, default 600000 (10 minutes).' },
    frameMs: { type: 'integer', minimum: 1, maximum: 60000, description: 'Expected frame interval passed to get_health_report, default 500.' },
    webhookUrl: { type: ['string', 'null'], description: 'Optional http(s) URL to POST each health alert to.' },
    enabled: { type: 'boolean', description: 'false keeps the rule but stops evaluating and notifying.' },
    checkNow: { type: 'boolean', description: 'Evaluate immediately after saving the rule and return the first check result.' },
    clear: { type: 'boolean', description: 'Remove the rule and stop the timer.' },
  }),
  tool('get_health_alert_status', 'Current health alert rule, timer state, last check result and counters.', {}),
  tool('list_health_alerts', 'Health alerts raised since the server started, newest first.', {
    limit: { type: 'integer', minimum: 1, maximum: MAX_ALERTS, description: 'Alerts per page, default 20.' },
    offset: { type: 'integer', minimum: 0, description: 'Rows to skip, default 0.' },
  }),
  tool('clear_health_alerts', 'Drop the recorded health alerts. The rule itself is kept unless clear is also used in set_health_alert_rule.', {}),
];

function normalizeWarnings(input, fallback) {
  if (input === undefined) return fallback ?? [...DEFAULT_WARNINGS];
  if (!Array.isArray(input) || !input.length) throw new Error('warnings must be a non-empty array');
  const out = [];
  for (const value of input) {
    const code = String(value).trim();
    if (!ALLOWED_WARNINGS.has(code)) throw new Error(`unknown health warning ${code}`);
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

/**
 * evaluate({from, to, frameMs}) must return a get_health_report-shaped object.
 * notify/post are injected so the server owns the transport and tests can watch
 * both without a live MCP connection.
 */
export function createHealthAlerts({ evaluate = null, notify = null, post = null, now = Date.now, log = () => {}, defaultRule = null } = {}) {
  let rule = defaultRule ? {
    warnings: normalizeWarnings(defaultRule.warnings, DEFAULT_WARNINGS),
    intervalMs: Number(defaultRule.intervalMs) || 300000,
    windowMs: Number(defaultRule.windowMs) || 900000,
    cooldownMs: Number(defaultRule.cooldownMs) || 600000,
    frameMs: Number(defaultRule.frameMs) || 500,
    webhookUrl: requireUrl(defaultRule.webhookUrl),
    enabled: defaultRule.enabled === undefined ? true : !!defaultRule.enabled,
  } : null;
  const alerts = [];
  const counts = { checks: 0, raised: 0, suppressed: 0, notified: 0, webhookOk: 0,
    webhookFailed: 0, errors: 0, skipped: 0 };
  let timer = null;
  let checking = false;
  let lastCheckAt = null;
  let lastAlertAt = null;
  let lastResult = null;
  let lastError = null;

  const status = () => ({
    rule,
    running: !!timer,
    alertCount: alerts.length,
    counts: { ...counts },
    lastCheckAt: iso(lastCheckAt),
    lastAlertAt: iso(lastAlertAt),
    lastResult,
    lastError,
    capacity: MAX_ALERTS,
  });

  const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
  const start = () => {
    stop();
    if (!rule?.enabled || typeof evaluate !== 'function') return;
    timer = setInterval(() => { evaluateOnce().catch((e) => { lastError = String(e && e.message || e); }); }, rule.intervalMs);
    timer.unref?.();
  };

  const resultFrom = (report, from, to, matched) => ({
    at: iso(to), from: iso(from), to: iso(to),
    level: report?.level ?? null,
    warnings: Array.isArray(report?.warnings) ? report.warnings : [],
    matched,
    estimatedCoveragePct: report?.dataGaps?.estimatedCoveragePct ?? report?.quality?.estimatedCoveragePct ?? null,
    gapCount: report?.dataGaps?.gapCount ?? report?.quality?.gapCount ?? null,
    missingIds: report?.dataGaps?.missingIds ?? report?.quality?.missingIds ?? null,
    longestIntervalMs: report?.dataGaps?.longestIntervalMs ?? report?.quality?.longestIntervalMs ?? null,
    duplicateFrames: report?.sequenceAnomaly?.duplicateFrames ?? report?.quality?.duplicateFrames ?? null,
    idRegressions: report?.sequenceAnomaly?.idRegressions ?? report?.quality?.idRegressions ?? null,
    clockRegressions: report?.sequenceAnomaly?.clockRegressions ?? report?.quality?.clockRegressions ?? null,
  });

  async function evaluateOnce() {
    if (!rule || !rule.enabled) return null;
    if (typeof evaluate !== 'function') throw new Error('no health evaluator configured');
    if (checking) { counts.skipped++; return { skipped: 'previous check still running' }; }
    checking = true;
    try {
      const to = now();
      const from = to - rule.windowMs;
      const report = await evaluate({ from, to, frameMs: rule.frameMs });
      counts.checks++;
      lastCheckAt = to;
      const warnings = Array.isArray(report?.warnings) ? report.warnings : [];
      const matched = warnings.filter((w) => rule.warnings.includes(w));
      const result = resultFrom(report, from, to, matched);
      lastResult = result;
      if (!matched.length) return result;
      if (lastAlertAt !== null && to - lastAlertAt < rule.cooldownMs) {
        counts.suppressed++;
        return { ...result, suppressed: true };
      }
      const alert = {
        at: iso(to), atMs: to, level: report?.level ?? 'warning', warnings: matched,
        windowMs: rule.windowMs, from: iso(from), to: iso(to),
        estimatedCoveragePct: result.estimatedCoveragePct,
        gapCount: result.gapCount, missingIds: result.missingIds, longestIntervalMs: result.longestIntervalMs,
        duplicateFrames: result.duplicateFrames, idRegressions: result.idRegressions, clockRegressions: result.clockRegressions,
      };
      lastAlertAt = to;
      counts.raised++;
      alerts.unshift(alert);
      if (alerts.length > MAX_ALERTS) alerts.length = MAX_ALERTS;
      if (notify) {
        try { notify({ level: 'warning', logger: 'es-net-mcp', data: { type: 'health_alert', ...alert } }); counts.notified++; }
        catch (e) { lastError = `notify: ${e && e.message || e}`; }
      }
      if (rule.webhookUrl && post) {
        Promise.resolve()
          .then(() => post(rule.webhookUrl, { type: 'health_alert', source: 'es-net-mcp', ...alert }))
          .then(() => { counts.webhookOk++; })
          .catch((e) => { counts.webhookFailed++; lastError = `webhook: ${e && e.message || e}`; });
      }
      return { ...result, alert };
    } catch (e) {
      counts.errors++;
      lastError = `health check: ${e && e.message || e}`;
      log(lastError);
      return { at: iso(now()), error: lastError };
    } finally {
      checking = false;
    }
  }

  async function call(name, args = {}) {
    switch (name) {
      case 'set_health_alert_rule': {
        if (args.clear === true) {
          const previous = rule;
          rule = null;
          stop();
          return { cleared: true, previous };
        }
        const previous = rule;
        const intervalMs = args.intervalMs === undefined ? rule?.intervalMs ?? 300000 : Number(args.intervalMs);
        if (!Number.isSafeInteger(intervalMs) || intervalMs < 5000 || intervalMs > MAX_INTERVAL_MS) {
          throw new Error(`intervalMs must be an integer between 5000 and ${MAX_INTERVAL_MS}`);
        }
        const windowMs = args.windowMs === undefined ? rule?.windowMs ?? 900000 : Number(args.windowMs);
        if (!Number.isSafeInteger(windowMs) || windowMs < 60000 || windowMs > MAX_WINDOW_MS) {
          throw new Error(`windowMs must be an integer between 60000 and ${MAX_WINDOW_MS}`);
        }
        const cooldownMs = args.cooldownMs === undefined ? rule?.cooldownMs ?? 600000 : Number(args.cooldownMs);
        if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MAX_COOLDOWN_MS) {
          throw new Error(`cooldownMs must be an integer between 0 and ${MAX_COOLDOWN_MS}`);
        }
        const frameMs = args.frameMs === undefined ? rule?.frameMs ?? 500 : Number(args.frameMs);
        if (!Number.isSafeInteger(frameMs) || frameMs < 1 || frameMs > 60000) {
          throw new Error('frameMs must be an integer between 1 and 60000');
        }
        const warnings = normalizeWarnings(args.warnings, rule?.warnings);
        const webhookUrl = args.webhookUrl === undefined ? rule?.webhookUrl ?? null : requireUrl(args.webhookUrl);
        const enabled = args.enabled === undefined ? true : !!args.enabled;
        rule = { warnings, intervalMs, windowMs, cooldownMs, frameMs, webhookUrl, enabled, updatedAt: iso(now()) };
        if (!enabled) lastAlertAt = null;
        start();
        const out = { rule, previous, changed: true };
        if (args.checkNow) out.check = await evaluateOnce();
        return out;
      }
      case 'get_health_alert_status': return status();
      case 'list_health_alerts': {
        const limit = Math.min(Math.max(Number(args.limit) || 20, 1), MAX_ALERTS);
        const offset = Math.max(Number(args.offset) || 0, 0);
        const page = alerts.slice(offset, offset + limit);
        return { count: page.length, limit, offset, total: alerts.length,
          hasMore: offset + limit < alerts.length, nextOffset: offset + limit < alerts.length ? offset + limit : null,
          alerts: page };
      }
      case 'clear_health_alerts': {
        const cleared = alerts.length;
        alerts.length = 0;
        lastAlertAt = null;
        return { cleared };
      }
      default: throw new Error(`unknown health alert tool ${name}`);
    }
  }

  return { start, stop, evaluateOnce, status, rule: () => rule, call };
}
