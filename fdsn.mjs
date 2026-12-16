// Lightweight FDSN Web Services (fdsnws) for one ES-Net device.
//
// Implements the subset of the FDSN specifications that a single station can
// answer, so ObsPy's fdsn Client, Swarm and SeisComP can query this server the
// same way they query a data centre:
//
//   GET /fdsnws/station/1/query        StationXML 1.1      (application/xml)
//   GET /fdsnws/dataselect/1/query     miniSEED            (application/vnd.fdsn.mseed)
//   GET /fdsnws/availability/1/query   data extents        (xml, json or text)
//   GET /fdsnws/<service>/1/version    service version
//   GET /fdsnws/<service>/1/application.wadl
//
// Query parameters use the FDSN short names (net, sta, loc, cha, starttime,
// endtime) and their long equivalents (network, station, location, channel,
// start, end). Data comes from the local SQLite history, so the answer covers
// the retention window rather than the live stream.
import http from "node:http";
import { createMseedWriter } from "./mseed.mjs";
import { CHANNEL_ORIENTATION } from "./stationxml.mjs";

export const FDSN_VERSIONS = { station: "1.1", dataselect: "1.1", availability: "1.1" };
// The URL carries the major version only; /version reports the full one.
const PATH_VERSION = "1";
// Channel code to the frame array it carries.
export const CHANNEL_AXES = { SNZ: "z", SNN: "y", SNE: "x" };
const MEDIA = {
  xml: "application/xml",
  text: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
  mseed: "application/vnd.fdsn.mseed",
  wadl: "application/vnd.sun.wadl+xml",
};

function pick(params, ...names) {
  for (const name of names) {
    const value = params.get(name);
    if (value !== null && value !== undefined && value !== "") return value.trim();
  }
  return null;
}

// FDSN times are UTC ISO8601, with or without fractional seconds and with Z.
function parseTime(value, fallback) {
  if (value == null) return fallback;
  if (/^\d+$/.test(value)) return Number(value);
  const text = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value}Z`;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new HttpError(400, `invalid time: ${value}`);
  return ms;
}

function splitList(value) {
  if (value == null) return null;
  const parts = value.split(",").map((v) => v.trim()).filter((v) => v !== "");
  return parts.length ? parts : null;
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// FDSN codes take two wildcards: "*" matches any run of characters and "?"
// exactly one. Clients lean on them for channels ("SN?", "BH?,HH?,SH?,EH?"),
// so a literal comparison silently rejects every request they make.
function patternToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === "*" ? ".*" : ch === "?" ? "." : `\\${ch}`));
  return new RegExp(`^${escaped}$`, "i");
}

function matches(list, value) {
  if (!list) return true;
  const target = String(value ?? "");
  return list.some((entry) => {
    if (entry === "*") return true;
    if (entry.includes("*") || entry.includes("?")) return patternToRegExp(entry).test(target);
    return entry.toUpperCase() === target.toUpperCase();
  });
}

// FDSN spells the empty location code "--", and clients also send it when they
// left the field blank (QuakeNeko does). This service has exactly one location
// ("00"), so an empty/"--" request means "no location preference" rather than a
// miss; treat it as a wildcard instead of answering 404.
function locationFilter(value) {
  if (value == null) return null;
  const parts = String(value).split(",").map((entry) => entry.trim()).filter((entry) => entry !== "" && entry !== "--");
  return parts.length ? parts : null;
}

// A single station either falls inside the requested box or it does not.
function withinBounds(params, latitude, longitude) {
  const limit = (name) => {
    const raw = pick(params, name);
    if (raw == null) return null;
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new HttpError(400, `invalid ${name}: ${raw}`);
    return value;
  };
  const minLat = limit("minlatitude"), maxLat = limit("maxlatitude");
  const minLon = limit("minlongitude"), maxLon = limit("maxlongitude");
  if (minLat != null && latitude < minLat) return false;
  if (maxLat != null && latitude > maxLat) return false;
  if (minLon != null && longitude < minLon) return false;
  if (maxLon != null && longitude > maxLon) return false;
  return true;
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000000Z");

// Text-format times are UTC without a zone suffix and with four decimals.
function fdsnTextTime(ms) {
  const iso = new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
  return `${iso.slice(0, 19)}.${iso.slice(20, 23)}0`;
}

// FDSN station text format: pipe separated rows behind an optional "#" header.
// Clients such as QuakeNeko accept exactly 8 columns at station level and 17 at
// channel level, so the layout matters more than it looks.
function buildStationText({ net, meta, level }) {
  const start = fdsnTextTime(meta.startMs);
  const lat = meta.latitude, lon = meta.longitude, elev = 0.0;
  const site = meta.siteName || `ExpTech ES-Pro ${meta.station}`;
  if (level === "network") {
    return ["#Network | Description | StartTime | EndTime",
      `${net}|ExpTech ES series|${start}|`].join("\n") + "\n";
  }
  if (level !== "channel" && level !== "response") {
    return ["#Network | Station | Latitude | Longitude | Elevation | SiteName | StartTime | EndTime",
      `${net}|${meta.station}|${lat}|${lon}|${elev}|${site}|${start}|`].join("\n") + "\n";
  }
  const lines = ["#Network | Station | Location | Channel | Latitude | Longitude | Elevation | Depth | Azimuth | Dip "
    + "| SensorDescription | Scale | ScaleFreq | ScaleUnits | SampleRate | StartTime | EndTime"];
  for (const channel of meta.channels) {
    const { azimuth, dip } = CHANNEL_ORIENTATION[channel] ?? { azimuth: 0, dip: 0 };
    lines.push([net, meta.station, meta.location, channel, lat, lon, elev, 0.0, azimuth, dip,
      "ExpTech ES-Pro accelerometer", meta.sensitivity ?? 100000, 1.0, "M/S**2",
      meta.sampleRate, start, ""].join("|"));
  }
  return lines.join("\n") + "\n";
}

function buildAvailabilityXml({ net, meta, channels, spans, fromMs, toMs, merge }) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<availability xmlns="http://www.fdsn.org/xml/availability/1">',
    "  <service>fdsnws-availability</service>",
    `  <timespan><start>${iso(fromMs)}</start><end>${iso(toMs)}</end></timespan>`,
    `  <network net="${net}" name="ExpTech ES series">`,
    `    <station sta="${meta.station}">`,
  ];
  for (const channel of channels) {
    lines.push(`      <channel loc="${meta.location}" cha="${channel}" merge="${merge}">`);
    for (const span of spans) {
      lines.push(`        <extent><start>${iso(span.startMs)}</start><end>${iso(span.endMs)}</end></extent>`);
    }
    lines.push("      </channel>");
  }
  lines.push("    </station>", "  </network>", "</availability>", "");
  return lines.join("\n");
}

function buildAvailabilityJson({ net, meta, channels, spans, fromMs, toMs, merge }) {
  return JSON.stringify({
    service: "fdsnws-availability",
    timespan: { start: iso(fromMs), end: iso(toMs) },
    network: {
      net, station: meta.station,
      channels: channels.map((channel) => ({
        loc: meta.location, cha: channel, merge,
        extents: spans.map((span) => ({ start: iso(span.startMs), end: iso(span.endMs) })),
      })),
    },
  }, null, 2);
}

function buildAvailabilityText({ net, meta, channels, spans }) {
  const lines = [`# net sta loc cha start end`];
  for (const channel of channels) {
    for (const span of spans) lines.push(`${net} ${meta.station} ${meta.location} ${channel} ${iso(span.startMs)} ${iso(span.endMs)}`);
  }
  return lines.join("\n") + "\n";
}

function buildWadl(service, params) {
  const entries = params.map((name) =>
    `            <param name="${name}" style="query" type="xs:string" required="false"/>`).join("\n");
  // ObsPy parses request/param out of this document when a Client is created,
  // so keep the canonical shape: resources/resource/method/request/param.
  return `<?xml version="1.0" encoding="UTF-8"?>
<application xmlns="http://wadl.dev.java.net/2009/02" xmlns:xs="http://www.w3.org/2001/XMLSchema">
  <doc>FDSN web service ${service} ${FDSN_VERSIONS[service]} served by es-net-mcp</doc>
  <resources base="/fdsnws/${service}/${PATH_VERSION}/">
    <resource path="query">
      <method id="query" name="GET">
        <request>
${entries}
        </request>
        <response status="200"/>
        <response status="400"/>
        <response status="404"/>
      </method>
    </resource>
    <resource path="version">
      <method id="version" name="GET"><response status="200"/></method>
    </resource>
    <resource path="application.wadl">
      <method id="wadl" name="GET"><response status="200"/></method>
    </resource>
  </resources>
</application>
`;
}

function send(res, status, type, body, extra = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  res.writeHead(status, { "content-type": type, "content-length": payload.length, "cache-control": "no-store", ...extra });
  res.end(payload);
}

/**
 * @param {object} options
 * @param {number} [options.port] TCP port, default 3030.
 * @param {string} [options.host] Bind address, default 0.0.0.0 (LAN).
 * @param {string} [options.network] SEED network code.
 * @param {() => Promise<object>} options.stationMeta Live station metadata.
 * @param {(level: string) => Promise<string>} options.stationXml StationXML text.
 * @param {(q: object) => Promise<{frames: object[], truncated: boolean}>} options.frames Waveform page.
 * @param {(q: object) => Promise<{spans: object[], fromMs: number, toMs: number}>} options.availability Extents.
 * @param {(message: string) => void} [options.log]
 */
export function createFdsnService({
  port = 3030, host = "0.0.0.0", network = "ES",
  stationMeta, stationXml, frames, availability,
  // Records are streamed, so this is a runaway guard rather than a memory
  // bound: one million frames is about six days at the device's 2 Hz frame rate.
  maxFrames = 1000000, log = () => {},
} = {}) {
  const stats = { requests: 0, station: 0, dataselect: 0, availability: 0, errors: 0, bytes: 0, lastPath: null, startedAt: null, recent: [] };

  async function handleStation(url, res) {
    const level = (pick(url.searchParams, "level") ?? "station").toLowerCase();
    if (!["network", "station", "channel", "response"].includes(level)) throw new HttpError(400, `invalid level: ${level}`);
    const format = (pick(url.searchParams, "format") ?? "xml").toLowerCase();
    const meta = await stationMeta();
    const nets = splitList(pick(url.searchParams, "net", "network"));
    const stas = splitList(pick(url.searchParams, "sta", "station"));
    const locs = locationFilter(pick(url.searchParams, "loc", "location"));
    const chas = splitList(pick(url.searchParams, "cha", "channel"));
    if (!matches(nets, network) || !matches(stas, meta.station) || !matches(locs, meta.location)
      || (chas && !chas.some((c) => meta.channels.some((m) => matches([c], m))))) {
      throw new HttpError(404, `no matched stations: requested net=${nets ?? "*"} sta=${stas ?? "*"} loc=${locs ?? "*"} cha=${chas ?? "*"}; served ${network}.${meta.station}.${meta.location}.${meta.channels.join("/")}`);
    }
    if (!withinBounds(url.searchParams, meta.latitude, meta.longitude)) throw new HttpError(404, "no matched stations");
    if (format === "text") {
      return send(res, 200, MEDIA.text, buildStationText({ net: network, meta, level }));
    }
    if (format !== "xml") throw new HttpError(400, `invalid format: ${format}`);
    return send(res, 200, MEDIA.xml, await stationXml(level));
  }

  // Dataselect answers are streamed record by record: a long history window
  // must not be buffered in memory, and nothing is written until a record
  // exists, so the 404/204 answer is still decided before the first byte.
  async function streamOne({ wanted, fromMs, toMs, meta, write }) {
    const writer = createMseedWriter({
      sink: { write },
      rate: meta.sampleRate, network, station: meta.station, location: meta.location,
      channels: wanted, axes: wanted.map((channel) => CHANNEL_AXES[channel] ?? "z"),
    });
    const pageSize = 2000;
    let from = fromMs, seen = 0;
    for (;;) {
      const page = await frames({ fromMs: from, toMs, channels: wanted, limit: pageSize });
      for (const frame of page.frames) writer.pushFrame(frame.ts, frame);
      seen += page.frames.length;
      if (page.frames.length < pageSize) break;
      if (seen >= maxFrames) throw new HttpError(413, `window exceeds ${maxFrames} frames; narrow ${wanted.join("/")}`);
      from = page.frames.at(-1).receivedAt + 1;
      // Encoding a 2000-frame page is CPU work on the same event loop the frame
      // receiver uses; yield so a long export never starves the live stream.
      await new Promise((resolve) => setImmediate(resolve));
    }
    return writer.close();
  }

  async function streamDataselect(reqs, res, { nodata, meta }) {
    let sent = false, records = 0;
    const write = (buf) => {
      if (!sent) {
        sent = true;
        res.writeHead(200, {
          "content-type": MEDIA.mseed, "cache-control": "no-store",
          "content-disposition": `attachment; filename="${network}.${meta.station}.mseed"`,
        });
      }
      stats.bytes += buf.length;
      res.write(buf);
    };
    for (const request of reqs) {
      if (!matches([request.net], network) || !matches([request.sta], meta.station)) continue;
      const locs = locationFilter(request.loc);
      if (locs && !matches(locs, meta.location)) continue;
      const wanted = meta.channels.filter((channel) => matches(request.chas, channel));
      if (!wanted.length) continue;
      if (!Number.isFinite(request.fromMs) || !Number.isFinite(request.toMs)) throw new HttpError(400, "starttime and endtime are required");
      if (request.toMs <= request.fromMs) throw new HttpError(400, "endtime must be after starttime");
      records += (await streamOne({ wanted, fromMs: request.fromMs, toMs: request.toMs, meta, write })).records;
    }
    if (!sent) return send(res, nodata === "204" ? 204 : 404, MEDIA.text, nodata === "204" ? "" : "no data available\n");
    res.end();
    return { records };
  }

  async function handleDataselect(url, res) {
    const meta = await stationMeta();
    const nodata = (pick(url.searchParams, "nodata") ?? "404").toLowerCase();
    if (!["404", "204"].includes(nodata)) throw new HttpError(400, `invalid nodata: ${nodata}`);
    let fromMs = parseTime(pick(url.searchParams, "starttime", "start"), null);
    let toMs = parseTime(pick(url.searchParams, "endtime", "end"), null);
    // Only ask the store for its coverage when a bound is missing: that scan
    // covers the whole history and is the most expensive query this service runs.
    if (fromMs == null || toMs == null) {
      const coverage = await availability({ fromMs: null, toMs: null, channels: meta.channels });
      if (fromMs == null) fromMs = coverage.fromMs;
      if (toMs == null) toMs = coverage.toMs;
    }
    if (fromMs == null || toMs == null) {
      return send(res, nodata === "204" ? 204 : 404, MEDIA.text, nodata === "204" ? "" : "no data available\n");
    }
    return streamDataselect([{
      net: pick(url.searchParams, "net", "network") ?? network,
      sta: pick(url.searchParams, "sta", "station") ?? meta.station,
      loc: pick(url.searchParams, "loc", "location"),
      chas: splitList(pick(url.searchParams, "cha", "channel")),
      fromMs, toMs,
    }], res, { nodata, meta });
  }

  // fdsnws-dataselect also accepts bulk POST requests: one
  // "net sta loc cha start [end]" line per channel window, body text/plain.
  function parseBulkBody(body) {
    const requests = [];
    for (const raw of String(body).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const field = line.split(/\s+/);
      if (field.length < 5) throw new HttpError(400, `bulk line needs "net sta loc cha start [end]": ${line}`);
      requests.push({ net: field[0], sta: field[1], loc: field[2] === "--" ? "" : field[2], cha: field[3], start: field[4], end: field[5] ?? null });
    }
    if (!requests.length) throw new HttpError(400, "empty bulk request");
    return requests;
  }

  async function readBody(req, limitBytes = 1 << 20) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limitBytes) throw new HttpError(413, `request body larger than ${limitBytes} bytes`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async function handleDataselectBulk(req, res) {
    const meta = await stationMeta();
    const nodata = (pick(new URL(req.url, "http://localhost").searchParams, "nodata") ?? "404").toLowerCase();
    if (!["404", "204"].includes(nodata)) throw new HttpError(400, `invalid nodata: ${nodata}`);
    const parsed = parseBulkBody(await readBody(req)).map((line) => ({
      net: line.net, sta: line.sta, loc: line.loc, chas: [line.cha],
      fromMs: parseTime(line.start, null),
      toMs: parseTime(line.end, null),
    }));
    let coverage = null;
    if (parsed.some((line) => line.toMs == null)) {
      coverage = await availability({ fromMs: null, toMs: null, channels: meta.channels });
    }
    const requests = parsed.map((line) => (line.toMs == null ? { ...line, toMs: coverage.toMs } : line));
    const bad = requests.find((request) => !Number.isFinite(request.fromMs));
    if (bad) throw new HttpError(400, `bad start time in ${bad.net}.${bad.sta}.${bad.loc}.${bad.chas.join(",")}`);
    return streamDataselect(requests, res, { nodata, meta });
  }

  async function handleAvailability(url, res) {
    const meta = await stationMeta();
    const format = (pick(url.searchParams, "format") ?? "xml").toLowerCase();
    if (!["xml", "json", "text"].includes(format)) throw new HttpError(400, `invalid format: ${format}`);
    const merge = pick(url.searchParams, "merge") ?? "quality";
    const nets = splitList(pick(url.searchParams, "net", "network"));
    const stas = splitList(pick(url.searchParams, "sta", "station"));
    const locs = locationFilter(pick(url.searchParams, "loc", "location"));
    const chas = splitList(pick(url.searchParams, "cha", "channel"));
    if (!matches(nets, network) || !matches(stas, meta.station) || !matches(locs, meta.location)) {
      throw new HttpError(404, "no matched stations");
    }
    const wanted = meta.channels.filter((channel) => matches(chas, channel));
    if (!wanted.length) throw new HttpError(404, "no matched channels");

    const asked = await availability({ fromMs: null, toMs: null, channels: meta.channels });
    const fromMs = parseTime(pick(url.searchParams, "starttime", "start"), asked.fromMs);
    const toMs = parseTime(pick(url.searchParams, "endtime", "end"), asked.toMs);
    const spans = (asked.spans ?? []).filter((span) => span.endMs > fromMs && span.startMs < toMs);
    const context = { net: network, meta, channels: wanted, spans, fromMs, toMs, merge };
    if (format === "json") return send(res, 200, MEDIA.json, buildAvailabilityJson(context));
    if (format === "text") return send(res, 200, MEDIA.text, buildAvailabilityText(context));
    return send(res, 200, MEDIA.xml, buildAvailabilityXml(context));
  }

  const server = http.createServer(async (req, res) => {
    stats.requests++;
    let path = "/";
    try {
      const url = new URL(req.url, "http://localhost");
      path = url.pathname;
      stats.lastPath = path;
      // Clients send bulk dataselect requests with POST; everything else is GET.
      if (req.method === "POST") {
        if (path !== `/fdsnws/dataselect/${PATH_VERSION}/query`) {
          throw new HttpError(405, "only GET is supported (POST is accepted for dataselect bulk queries)");
        }
      } else if (req.method !== "GET") {
        throw new HttpError(405, "only GET is supported");
      }
      if (path === "/" || path === "/fdsnws" || path === "/fdsnws/") {
        return send(res, 200, MEDIA.text, [
          "es-net-mcp FDSN web services",
          `  /fdsnws/station/${PATH_VERSION}/query`,
          `  /fdsnws/dataselect/${PATH_VERSION}/query`,
          `  /fdsnws/availability/${PATH_VERSION}/query`,
          "",
        ].join("\n"));
      }
      const match = /^\/fdsnws\/(station|dataselect|availability)\/(1)\/(query|version|application\.wadl)$/.exec(path);
      if (!match) throw new HttpError(404, "unknown path");
      const [, service, , action] = match;
      stats[service]++;
      if (action === "version") return send(res, 200, MEDIA.text, `${FDSN_VERSIONS[service]}\n`);
      if (action === "application.wadl") {
        const params = service === "station"
          ? ["net", "sta", "loc", "cha", "network", "station", "location", "channel",
            "starttime", "endtime", "start", "end", "minlatitude", "maxlatitude", "minlongitude", "maxlongitude",
            "level", "format", "nodata"]
          : service === "dataselect"
            ? ["net", "sta", "loc", "cha", "network", "station", "location", "channel",
              "starttime", "endtime", "start", "end", "nodata", "format"]
            : ["net", "sta", "loc", "cha", "network", "station", "location", "channel",
              "starttime", "endtime", "start", "end", "format", "merge"];
        return send(res, 200, MEDIA.wadl, buildWadl(service, params));
      }
      if (service === "station") return await handleStation(url, res);
      if (service === "dataselect") {
        return req.method === "POST" ? await handleDataselectBulk(req, res) : await handleDataselect(url, res);
      }
      return await handleAvailability(url, res);
    } catch (e) {
      stats.errors++;
      const status = e instanceof HttpError ? e.status : 500;
      stats.recent.unshift({ at: Date.now(), status, path, message: e && e.message ? e.message : String(e) });
      if (stats.recent.length > 10) stats.recent.length = 10;
      log(`[fdsn] ${status} ${path}: ${e && e.message ? e.message : e}`);
      // Once a dataselect answer is streaming, the status line is already gone:
      // the only honest report left is closing the connection.
      if (res.headersSent) { try { res.destroy(); } catch { /* already gone */ } return; }
      return send(res, status, MEDIA.text, `Error ${status}: ${e && e.message ? e.message : e}\n`);
    }
  });

  return {
    stats,
    start: () => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        stats.startedAt = Date.now();
        const address = server.address();
        const actual = typeof address === "object" && address ? address.port : port;
        log(`[fdsn] listening on http://${host}:${actual}/fdsnws/`);
        resolve(actual);
      });
    }),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
    get port() { const address = server.address(); return typeof address === "object" && address ? address.port : port; },
  };
}
