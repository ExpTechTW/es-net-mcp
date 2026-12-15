// Tests for the FDSN web services (fdsn.mjs). Run: node test-fdsn.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStoreSafe } from "./db.mjs";
import { buildStationXml } from "./stationxml.mjs";
import { createFdsnService } from "./fdsn.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "es-net-fdsn-"));
const file = path.join(dir, "data.db");
const BASE = Date.UTC(2026, 0, 2, 0, 0, 0);
const store = openStoreSafe({ dbPath: file, retentionDays: 0 });
assert.equal(store.enabled, true, store.reason);

// Three frames three seconds apart in the middle, one later, and one far away:
// the availability service should report them as separate extents.
const mkFrame = (i, tsMs) => ({
  kind: "data", ts: tsMs, receivedAt: tsMs, frameId: i, count: 25,
  x: Array.from({ length: 25 }, (_, k) => 0.1 * k), y: Array.from({ length: 25 }, () => 0.05), z: Array.from({ length: 25 }, () => 1.0),
  intensity: 0.5, a: 0.3, sensorOnline: true, sensorError: false,
});
store.insertFrame(mkFrame(1, BASE));
store.insertFrame(mkFrame(2, BASE + 10000));
store.flush();

const meta = {
  deviceId: "12686D0", station: "686D0", network: "ES", location: "00",
  channels: ["SNZ", "SNN", "SNE"], sampleRate: 50, latitude: 24.9993, longitude: 121.5087,
  tableRow: { id: "12686D0", loc_code: "3" }, host: "192.0.2.7",
  siteName: "ExpTech ES-Pro 12686D0", sensitivity: 100000, startMs: BASE,
};
const frames = async ({ fromMs, toMs, limit }) => {
  const rows = store.query({ fromMs, toMs, order: "asc", includeWaveform: true, limit: 1000 });
  return { frames: rows, truncated: rows.length >= (limit ?? 20000) };
};
const availability = async () => {
  const rows = store.query({ order: "asc", limit: 1000 });
  const spans = rows.map((row) => ({ startMs: row.receivedAt, endMs: row.receivedAt + row.count * 20 }));
  return { spans, fromMs: BASE, toMs: BASE + 20000 };
};

const service = createFdsnService({
  port: 0, host: "127.0.0.1", network: "ES",
  stationMeta: async () => meta,
  stationXml: async () => buildStationXml({ ...meta, latitude: meta.latitude, longitude: meta.longitude, tableRow: meta.tableRow }),
  frames,
  availability,
});
const port = await service.start();
const base = `http://127.0.0.1:${port}`;
const get = (url, init) => fetch(base + url, init);

try {
  // version and wadl, one per service
  for (const name of ["station", "dataselect", "availability"]) {
    const v = await get(`/fdsnws/${name}/1/version`);
    assert.equal(v.status, 200, `${name} version`);
    assert.equal((await v.text()).trim(), "1.1");
    const wadl = await get(`/fdsnws/${name}/1/application.wadl`);
    assert.equal(wadl.status, 200);
    assert.match(await wadl.text(), /<application/);
  }

  // station: the whole document, then a filtered query and a miss
  const station = await get("/fdsnws/station/1/query?net=ES&sta=686D0&level=channel");
  assert.equal(station.status, 200);
  assert.match(station.headers.get("content-type"), /application\/xml/);
  const xml = await station.text();
  assert.match(xml, /<Station code="686D0"/);
  assert.match(xml, /<Channel code="SNZ"/);
  assert.equal((await get("/fdsnws/station/1/query?sta=NOPE")).status, 404, "unknown station is 404");
  assert.equal((await get("/fdsnws/station/1/query?level=bogus")).status, 400, "bad level is 400");
  // Text format must follow the FDSN column layout: QuakeNeko reads 8 columns at
  // station level and 17 at channel level, and rejects any other count.
  const stationText = (await (await get("/fdsnws/station/1/query?format=text&level=station")).text()).trim().split("\n");
  assert.match(stationText[0], /^#Network \| Station \| Latitude/);
  assert.equal(stationText.length, 2, "header plus one station row");
  assert.equal(stationText[1].split("|").length, 8, "station level rows carry 8 columns");
  assert.equal(stationText[1].split("|")[1], "686D0");
  assert.equal(stationText[1].split("|")[6], "2026-01-02T00:00:00.0000", "times have four decimals");
  const channelText = (await (await get("/fdsnws/station/1/query?format=text&level=channel")).text()).trim().split("\n");
  assert.match(channelText[0], /^#Network \| Station \| Location \| Channel \|/);
  assert.equal(channelText.length, 4, "header plus three channel rows");
  for (const row of channelText.slice(1)) {
    const field = row.split("|");
    assert.equal(field.length, 17, `channel rows carry 17 columns, got ${field.length}`);
    assert.equal(field[0], "ES");
    assert.equal(field[2], "00");
    assert.equal(field[13], "M/S**2");
    assert.equal(field[14], "50");
  }
  assert.deepEqual(channelText.slice(1).map((row) => row.split("|")[3]), ["SNZ", "SNN", "SNE"]);
  assert.equal(channelText.slice(1).map((row) => row.split("|")[9]).join(","), "-90,0,0", "dip per axis");

  // QuakeNeko sends loc=-- when its location field is blank; that must mean "no
  // location preference", not "the empty location", or every scan returns 404.
  for (const level of ["station", "channel"]) {
    const dashed = await get(`/fdsnws/station/1/query?level=${level}&format=text&net=*&sta=*&loc=--&cha=*`);
    assert.equal(dashed.status, 200, `loc=-- is accepted at ${level} level`);
  }
  assert.equal((await get("/fdsnws/availability/1/query?loc=--&format=text")).status, 200, "loc=-- works for availability");
  // Long parameter names and the bounding box behave like the short ones.
  assert.equal((await get("/fdsnws/station/1/query?network=ES&station=686D0")).status, 200);
  assert.equal((await get("/fdsnws/station/1/query?minlatitude=24&maxlatitude=25&minlongitude=121&maxlongitude=122")).status, 200);
  assert.equal((await get("/fdsnws/station/1/query?minlatitude=10&maxlatitude=11")).status, 404, "outside the box is 404");
  assert.equal((await get("/fdsnws/station/1/query?minlatitude=abc")).status, 400);

  // dataselect: miniSEED with only the requested channel
  const ds = await get(`/fdsnws/dataselect/1/query?net=ES&sta=686D0&loc=00&cha=SNZ&starttime=${new Date(BASE).toISOString()}&endtime=${new Date(BASE + 20000).toISOString()}`);
  assert.equal(ds.status, 200);
  assert.equal(ds.headers.get("content-type"), "application/vnd.fdsn.mseed");
  const records = Buffer.from(await ds.arrayBuffer());
  assert.equal(records.length % 4096, 0, "records are 4096 byte blocks");
  assert.equal(records.toString("ascii", 8, 13), "686D0");
  assert.equal(records.toString("ascii", 15, 18), "SNZ");
  assert.ok(records.length >= 8192, "two frames 10 s apart need one record each");
  assert.equal(records.readUInt16BE(30), 25, "first record carries one frame");

  // empty window: 404 by default, 204 with nodata=204, and bad input is 400
  const empty = `/fdsnws/dataselect/1/query?net=ES&sta=686D0&cha=SNZ&starttime=${new Date(BASE + 3600000).toISOString()}&endtime=${new Date(BASE + 3660000).toISOString()}`;
  assert.equal((await get(empty)).status, 404, "no data is 404");
  assert.equal((await get(`${empty}&nodata=204`)).status, 204, "nodata=204 gives an empty body");
  assert.equal((await get("/fdsnws/dataselect/1/query?starttime=not-a-time")).status, 400);
  assert.equal((await get("/fdsnws/dataselect/1/query?nodata=999")).status, 400);
  assert.equal((await get("/fdsnws/nope/1/query")).status, 404);
  assert.equal((await get("/fdsnws/station/1/query", { method: "POST" })).status, 405);
  // Bulk POST: one "net sta loc cha start [end]" line per window, which is how
  // QuakeNeko asks for waveforms.
  const stamp = (ms) => new Date(ms).toISOString().slice(0, 19);
  const bulkBody = [
    `ES 686D0 00 SNZ ${stamp(BASE)} ${stamp(BASE + 20000)}`,
    `ES 686D0 00 SNN ${stamp(BASE + 10000)} ${stamp(BASE + 20000)}`,
  ].join("\n");
  const bulk = await get("/fdsnws/dataselect/1/query", { method: "POST", headers: { "content-type": "text/plain" }, body: bulkBody });
  assert.equal(bulk.status, 200, "bulk POST is accepted");
  assert.equal(bulk.headers.get("content-type"), "application/vnd.fdsn.mseed");
  const bulkRecords = Buffer.from(await bulk.arrayBuffer());
  assert.equal(bulkRecords.length % 4096, 0);
  assert.ok(bulkRecords.length >= 12288, `one record per window and channel, got ${bulkRecords.length} bytes`);
  assert.equal(bulkRecords.toString("ascii", 15, 18), "SNZ", "the first window comes first");
  assert.equal((await get("/fdsnws/dataselect/1/query", { method: "POST", headers: { "content-type": "text/plain" }, body: "ES 686D0\n" })).status, 400, "a short bulk line is rejected");
  assert.equal((await get("/fdsnws/dataselect/1/query", { method: "POST", headers: { "content-type": "text/plain" }, body: "" })).status, 400, "an empty bulk body is rejected");
  assert.equal((await get("/fdsnws/dataselect/1/query", { method: "POST", headers: { "content-type": "text/plain" }, body: `ES 686D0 00 SNZ ${stamp(BASE + 3600000)} ${stamp(BASE + 3660000)}` })).status, 404, "bulk beyond the data is 404");

  // availability: xml, json and text all describe the same extents
  const av = await get("/fdsnws/availability/1/query?net=ES&sta=686D0&cha=SNZ");
  assert.equal(av.status, 200);
  const avXml = await av.text();
  assert.match(avXml, /<availability xmlns="http:\/\/www\.fdsn\.org\/xml\/availability\/1">/);
  assert.match(avXml, /<timespan><start>/);
  assert.match(avXml, /<extent><start>/);
  const avJson = await (await get("/fdsnws/availability/1/query?format=json")).json();
  assert.equal(avJson.service, "fdsnws-availability");
  assert.equal(avJson.network.channels[0].cha, "SNZ");
  assert.equal(avJson.network.channels[0].extents.length, 2);
  const avText = await (await get("/fdsnws/availability/1/query?format=text")).text();
  assert.match(avText, /^# net sta loc cha start end/m);
  assert.equal((await get("/fdsnws/availability/1/query?cha=XYZ")).status, 404, "unknown channel is 404");

  const index = await get("/fdsnws/");
  assert.equal(index.status, 200);
  assert.match(await index.text(), /fdsnws\/dataselect\/1\/query/);

  assert.equal(service.stats.dataselect, 11, "GET and bulk POST dataselect requests are counted");
  assert.equal(service.stats.availability, 7, "version and wadl requests are counted per service");
  assert.equal(service.stats.station, 13, "station requests include the filtered, text, dashed-location and bounding box queries");
  console.log("OK fdsn tests");
} finally {
  await service.stop();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
