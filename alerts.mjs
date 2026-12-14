// Threshold alerts for live frames.
//
// A rule watches the PGA of incoming DATA frames and, when one crosses the
// threshold, records an alert and hands it to whatever notifications are
// configured: an MCP `notifications/message` line for clients that listen, and
// optionally a webhook for anything headless. Alerts live in memory: they are a
// signal that something just happened, not a history (that is what the saved
// events in events.mjs are for).
const MAX_ALERTS = 200;
const MAX_COOLDOWN_MS = 3600000;

function tool(name, description, properties) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, additionalProperties: false },
  };
}

export const ALERT_TOOLS = [
  tool('set_alert_rule', 'Set or replace the live PGA alert rule: frames at or above the threshold raise one alert per cooldown. Notifications go out as MCP notifications/message and, if a webhook is given, as a JSON POST. Lives in memory and survives until changed or the server stops.', {
    threshold: { type: 'number', exclusiveMinimum: 0, description: 'PGA (stored XYZ vector units) at or above which an alert is raised.' },
    cooldownMs: { type: 'integer', minimum: 0, maximum: MAX_COOLDOWN_MS, description: 'Quiet period after an alert, default 30000.' },
    webhookUrl: { type: ['string', 'null'], description: 'Optional http(s) URL to POST each alert to.' },
    capture: { type: 'boolean', description: 'true = after an alert, save the surrounding window as a candidate event so the record survives even when nobody asks for it.' },
    capturePreMs: { type: 'integer', minimum: 1000, maximum: 300000, description: 'Frames kept before the alert when capturing, default 10000.' },
    capturePostMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Frames kept after the alert when capturing, default 20000.' },
    enabled: { type: 'boolean', description: 'false = keep the rule but stop alerting, default true.' },
    clear: { type: 'boolean', description: 'true = remove the rule and stop alerting.' },
  }),
  tool('get_alert_status', 'Current alert rule, how many alerts fired, what was suppressed by the cooldown, webhook delivery counters and how many automatic captures saved a candidate.', {}),
  tool('list_alerts', 'Alerts raised since the server started, newest first.', {
    limit: { type: 'integer', minimum: 1, maximum: MAX_ALERTS, description: 'Alerts per page, default 20.' },
    offset: { type: 'integer', minimum: 0, description: 'Rows to skip, default 0.' },
  }),
  tool('clear_alerts', 'Drop the recorded alerts. The rule itself is kept unless clear is also used in set_alert_rule.', {}),
];

function requireUrl(value) {
  if (value == null) return null;
  const url = String(value).trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('webhookUrl must be an http(s) URL');
  return url;
}

// A live DATA frame carries the samples, not a PGA: the stored row gets one from
// the database. Compute the same vector peak here so the rule sees what the
// history sees, and prefer a PGA if the caller already has one.
function framePga(frame) {
  if (frame.pga != null) return Number(frame.pga);
  const { x, y, z } = frame;
  if (!Array.isArray(x) || !Array.isArray(y) || !Array.isArray(z) || !x.length) return null;
  let peak = 0;
  for (let i = 0; i < x.length; i++) {
    const magnitude = Math.hypot(x[i], y[i], z[i]);
    if (magnitude > peak) peak = magnitude;
  }
  return Number.isFinite(peak) ? peak : null;
}

/**
 * alerts.observe(frame) is called for every accepted DATA frame; notify and post
 * are injected so the server owns the transport and tests can watch both.
 */
export function createAlerts({ notify = null, post = null, onAlert = null, now = Date.now } = {}) {
  let rule = null;
  const alerts = [];
  const counts = { raised: 0, suppressed: 0, notified: 0, webhookOk: 0, webhookFailed: 0,
    captures: 0, captured: 0, captureErrors: 0 };
  let lastCapture = null;
  let lastAlertAt = null;
  let lastError = null;

  const status = () => ({
    rule,
    alertCount: alerts.length,
    counts: { ...counts },
    lastAlertAt: lastAlertAt === null ? null : new Date(lastAlertAt).toISOString(),
    lastError,
    lastCapture,
    capacity: MAX_ALERTS,
  });

  // Recording what a capture did stays here so the counters and the status view
  // are one object, while the server owns the actual detection and write.
  const recordCapture = (info) => {
    lastCapture = { at: new Date(now()).toISOString(), ...info };
    if (info.error) { counts.captureErrors++; lastError = `capture: ${info.error}`; return; }
    counts.captures++;
    counts.captured += Number(info.saved || 0);
  };

  const observe = (frame) => {
    if (!rule || !rule.enabled || frame == null) return null;
    const pga = framePga(frame);
    if (pga === null || pga < rule.threshold) return null;
    const at = now();
    if (lastAlertAt !== null && at - lastAlertAt < rule.cooldownMs) { counts.suppressed++; return null; }
    const alert = {
      at: new Date(at).toISOString(),
      atMs: at,
      pga: +pga.toPrecision(6),
      intensity: frame.intensity ?? null,
      frameId: frame.frameId ?? null,
      threshold: rule.threshold,
      cooldownMs: rule.cooldownMs,
      deviceTs: frame.ts ?? null,
    };
    lastAlertAt = at;
    counts.raised++;
    alerts.unshift(alert);
    if (alerts.length > MAX_ALERTS) alerts.length = MAX_ALERTS;
    if (notify) {
      try { notify({ level: 'warning', logger: 'es-net-mcp', data: { type: 'vibration_alert', ...alert } }); counts.notified++; }
      catch (e) { lastError = `notify: ${e && e.message || e}`; }
    }
    if (rule.webhookUrl && post) {
      Promise.resolve()
        .then(() => post(rule.webhookUrl, { type: 'vibration_alert', source: 'es-net-mcp', ...alert }))
        .then(() => { counts.webhookOk++; })
        .catch((e) => { counts.webhookFailed++; lastError = `webhook: ${e && e.message || e}`; });
    }
    if (rule.capture && onAlert) {
      try { onAlert(alert, rule); }
      catch (e) { counts.captureErrors++; lastError = `capture: ${e && e.message || e}`; }
    }
    return alert;
  };

  return {
    observe,
    status,
    recordCapture,
    rule: () => rule,
    call(name, args = {}) {
      switch (name) {
        case 'set_alert_rule': {
          if (args.clear === true) {
            const previous = rule;
            rule = null;
            lastAlertAt = null;
            return { cleared: true, previous };
          }
          const threshold = args.threshold === undefined ? rule?.threshold : Number(args.threshold);
          if (!Number.isFinite(threshold) || threshold <= 0) throw new Error('threshold must be a number greater than 0');
          const cooldownMs = args.cooldownMs === undefined ? rule?.cooldownMs ?? 30000 : Number(args.cooldownMs);
          if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MAX_COOLDOWN_MS) {
            throw new Error(`cooldownMs must be an integer between 0 and ${MAX_COOLDOWN_MS}`);
          }
          const webhookUrl = args.webhookUrl === undefined ? rule?.webhookUrl ?? null : requireUrl(args.webhookUrl);
          const enabled = args.enabled === undefined ? true : !!args.enabled;
          const capture = args.capture === undefined ? rule?.capture ?? false : !!args.capture;
          const capturePreMs = args.capturePreMs === undefined ? rule?.capturePreMs ?? 10000 : Number(args.capturePreMs);
          const capturePostMs = args.capturePostMs === undefined ? rule?.capturePostMs ?? 20000 : Number(args.capturePostMs);
          for (const [name, value, low, high] of [['capturePreMs', capturePreMs, 1000, 300000], ['capturePostMs', capturePostMs, 1000, 600000]]) {
            if (!Number.isSafeInteger(value) || value < low || value > high) throw new Error(`${name} must be an integer between ${low} and ${high}`);
          }
          const previous = rule;
          rule = { threshold, cooldownMs, webhookUrl, enabled, capture, capturePreMs, capturePostMs,
            updatedAt: new Date(now()).toISOString() };
          if (!enabled) lastAlertAt = null;
          return { rule, previous, changed: true };
        }
        case 'get_alert_status': return status();
        case 'list_alerts': {
          const limit = Math.min(Math.max(Number(args.limit) || 20, 1), MAX_ALERTS);
          const offset = Math.max(Number(args.offset) || 0, 0);
          const page = alerts.slice(offset, offset + limit);
          return { count: page.length, limit, offset, total: alerts.length,
            hasMore: offset + limit < alerts.length, nextOffset: offset + limit < alerts.length ? offset + limit : null,
            alerts: page };
        }
        case 'clear_alerts': {
          const cleared = alerts.length;
          alerts.length = 0;
          lastAlertAt = null;
          return { cleared };
        }
        default: throw new Error(`unknown alert tool ${name}`);
      }
    },
  };
}
