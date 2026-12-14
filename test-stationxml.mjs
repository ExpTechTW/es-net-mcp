// Tests for the station table and FDSN StationXML output. Run: node test-stationxml.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseStationTable, findStation, buildStationXml, stationXmlPath, writeStationXml } from "./stationxml.mjs";

// The real table is CSV with this header; only id/lat/lon matter here.
const TABLE = `loc_code,id,lat,lon,floor,code,net,time,work
1,125313C,23.3188,121.4564,2,962,3,2026-02-16,1
3,12686D0,24.9993,121.5087,2,235,4,2025-12-12,1
,12601E8,-1,-1,1,979,3,2025-12-12,0
`;

const rows = parseStationTable(TABLE);
assert.equal(rows.length, 3, "blank ids are dropped only when missing, not when lat/lon are placeholders");
assert.equal(rows[1].lat, 24.9993);
assert.equal(typeof rows[1].lat, "number");

// Exact chip ID wins; the five digit station code is the fallback lookup.
assert.equal(findStation(rows, "12686D0")?.id, "12686D0", "exact id match");
assert.equal(findStation(rows, "12686d0")?.id, "12686D0", "match is case insensitive");
assert.equal(findStation(rows, "12686D0")?.lat, 24.9993);
assert.equal(findStation(rows, "125313C")?.id, "125313C");
assert.equal(findStation(rows, "9999999"), null, "an unknown device is null, not a wrong station");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "es-net-stationxml-"));
try {
  const row = findStation(rows, "12686D0");
  const xml = buildStationXml({
    deviceId: "12686D0", latitude: row.lat, longitude: row.lon, tableRow: row,
    seedlinkHost: "192.0.2.7", sampleRate: 50,
  });
  // Station code is the last five ID digits, as the device's SeedLink reports.
  assert.match(xml, /<Station code="686D0" startDate=/);
  assert.match(xml, /<Network code="ES" startDate=/);
  assert.match(xml, /<Latitude unit="DEGREES">24\.9993<\/Latitude>/);
  assert.match(xml, /<Longitude unit="DEGREES">121\.5087<\/Longitude>/);
  for (const channel of ["SNZ", "SNN", "SNE"]) {
    assert.match(xml, new RegExp(`<Channel code="${channel}" locationCode="00"`), `${channel} present`);
  }
  assert.match(xml, /<Azimuth unit="DEGREES">0<\/Azimuth>\s*<Dip unit="DEGREES">-90<\/Dip>/, "vertical channel points down");
  assert.match(xml, /<Azimuth unit="DEGREES">90<\/Azimuth>/, "east channel azimuth");
  assert.match(xml, /<SampleRate>50<\/SampleRate>/);
  assert.match(xml, /<Value>100000<\/Value>/, "1 count = 0.001 gal");
  assert.match(xml, /SeedLink tcp:\/\/192\.0\.2\.7:18000/, "connection is recorded");
  assert.match(xml, /loc_code=3/, "the site columns of the station table are kept for traceability");
  assert.match(xml, /<\/FDSNStationXML>\s*$/);

  assert.throws(() => buildStationXml({ deviceId: "12686D0" }), /latitude and longitude are required/, "coordinates are mandatory");
  assert.throws(() => buildStationXml({ deviceId: "12686D0", latitude: 1, longitude: 1, sensitivity: 0 }), /sensitivity must be positive/);

  const fallback = buildStationXml({ deviceId: "AB***B3", latitude: 1, longitude: 2 });
  assert.match(fallback, /<Station code="ESNET"/, "a masked or unknown device id uses the fallback station");

  const outPath = stationXmlPath("686D0", path.join(dir, "station.xml"));
  writeStationXml(xml, outPath);
  assert.equal(fs.readFileSync(outPath, "utf8"), xml);
  assert.throws(() => writeStationXml(xml, outPath), /EEXIST/, "an existing file is never overwritten");
  console.log("OK stationxml tests");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
