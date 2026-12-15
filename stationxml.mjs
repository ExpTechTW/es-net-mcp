// FDSN StationXML 1.1 for an ES-Net device, so SeedLink clients (ObsPy, Swarm,
// SeisComP) know where the station is before they connect to the device.
//
// Station coordinates come from the public station table
// (https://static.core.exptech.dev/resource/station), which is CSV:
//   loc_code,id,lat,lon,floor,code,net,time,work
// Only id, lat and lon are needed here; the remaining columns describe the
// deployment site and are kept in the output as a comment for traceability.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stationFromDeviceId } from "./mseed.mjs";

export const STATION_TABLE_URL = "https://static.core.exptech.dev/resource/station";
export const DEFAULT_CHANNELS = ["SNZ", "SNN", "SNE"];
// Azimuth/dip describe how each axis is mounted; SNZ points down.
export const CHANNEL_ORIENTATION = { SNZ: { azimuth: 0, dip: -90 }, SNN: { azimuth: 0, dip: 0 }, SNE: { azimuth: 90, dip: 0 } };

// The table is small (a few kB) and rarely changes; a short cache keeps tool
// calls from re-downloading it on every request.
const CACHE_MS = 10 * 60 * 1000;
let cache = { at: 0, rows: null, error: null };

export function parseStationTable(text) {
  const lines = String(text).trim().split(/\r?\n/);
  if (!lines.length) return [];
  const header = lines[0].split(",").map((h) => h.trim());
  const out = [];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const cells = line.split(",");
    const row = {};
    header.forEach((key, i) => { row[key] = (cells[i] ?? "").trim(); });
    if (!row.id) continue;
    const lat = Number(row.lat), lon = Number(row.lon);
    out.push({ ...row, lat: Number.isFinite(lat) ? lat : null, lon: Number.isFinite(lon) ? lon : null });
  }
  return out;
}

export async function fetchStationTable({ url = STATION_TABLE_URL, timeoutMs = 10000, force = false } = {}) {
  if (!force && cache.rows && Date.now() - cache.at < CACHE_MS) return cache.rows;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: "no-store", signal: ac.signal });
    if (!res.ok) throw new Error(`station table replied ${res.status}`);
    const rows = parseStationTable(await res.text());
    cache = { at: Date.now(), rows, error: null };
    return rows;
  } catch (e) {
    cache = { at: 0, rows: null, error: e.name === "AbortError" ? `timeout after ${timeoutMs}ms` : e.message };
    throw new Error(`station table unavailable: ${cache.error}`);
  } finally {
    clearTimeout(timer);
  }
}

// Exact ID first; the station code is also the last five ID digits, which lets
// an operator look a device up when only the SeedLink station name is at hand.
export function findStation(rows, deviceId) {
  const id = String(deviceId ?? "").trim().toUpperCase();
  if (!id) return null;
  const station = stationFromDeviceId(id);
  return rows.find((r) => String(r.id).toUpperCase() === id)
    ?? (station ? rows.find((r) => stationFromDeviceId(String(r.id).toUpperCase()) === station) ?? null : null);
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));

function iso(ms) {
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000000Z");
}

export function buildStationXml({
  deviceId, station, network = "ES", location = "00", channels = DEFAULT_CHANNELS,
  sampleRate = 50, latitude, longitude, elevation = 0, depth = 0,
  siteName = null, startDate = null, seedlinkHost = null, seedlinkPort = 18000,
  tableRow = null, source = "es-net-mcp", sensitivity = 100000,
} = {}) {
  if (!station) station = stationFromDeviceId(deviceId) ?? "ESNET";
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) throw new Error("latitude and longitude are required");
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error("sampleRate must be positive");
  if (!Number.isFinite(sensitivity) || sensitivity <= 0) throw new Error("sensitivity must be positive");
  const created = iso(Date.now());
  const start = startDate ?? created;
  const site = siteName ?? `ExpTech ES-Pro ${deviceId ?? station}`;
  const host = seedlinkHost ? `SeedLink tcp://${seedlinkHost}:${seedlinkPort}` : null;
  const channelNotes = {
    SNZ: "Vertical (device Z axis)", SNN: "North-south (device Y axis)", SNE: "East-west (device X axis)",
  };
  // How each axis is mounted: Z points down, N north, E east.
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<FDSNStationXML xmlns="http://www.fdsn.org/xml/station/1" schemaVersion="1.1">',
    `  <Source>${esc(source)}</Source>`,
    "  <Sender>es-net-mcp</Sender>",
    "  <Module>es-net-mcp stationxml</Module>",
    `  <Created>${created}</Created>`,
    `  <Network code="${esc(network)}" startDate="${start}">`,
    "    <Description>ExpTech ES series</Description>",
    `    <Station code="${esc(station)}" startDate="${start}">`,
    `      <Latitude unit="DEGREES">${latitude}</Latitude>`,
    `      <Longitude unit="DEGREES">${longitude}</Longitude>`,
    `      <Elevation>${Number(elevation)}</Elevation>`,
    `      <Site><Name>${esc(site)}</Name></Site>`,
    `      <CreationDate>${created}</CreationDate>`,
  ];
  if (tableRow) {
    const detail = Object.entries(tableRow)
      .filter(([k]) => !["id", "lat", "lon"].includes(k))
      .map(([k, v]) => `${k}=${v}`).join(", ");
    if (detail) lines.push(`      <Comment><Value>${esc(detail)}</Value></Comment>`);
  }
  if (host) lines.push(`      <Comment><Value>${esc(host)}</Value></Comment>`);
  for (const channel of channels) {
    const { azimuth, dip } = CHANNEL_ORIENTATION[channel] ?? { azimuth: 0, dip: 0 };
    lines.push(
      `      <Channel code="${esc(channel)}" locationCode="${esc(location)}" startDate="${start}">`,
      `        <Latitude unit="DEGREES">${latitude}</Latitude>`,
      `        <Longitude unit="DEGREES">${longitude}</Longitude>`,
      `        <Elevation>${Number(elevation)}</Elevation>`,
      `        <Depth>${Number(depth)}</Depth>`,
      `        <Azimuth unit="DEGREES">${azimuth}</Azimuth>`,
      `        <Dip unit="DEGREES">${dip}</Dip>`,
      `        <SampleRate>${sampleRate}</SampleRate>`,
      `        <Description>${esc(channelNotes[channel] ?? "ES-Pro accelerometer")}</Description>`,
      "        <Response>",
      "          <InstrumentSensitivity>",
      `            <Value>${sensitivity}</Value>`,
      "            <Frequency>1</Frequency>",
      "            <InputUnits><Name>M/S**2</Name><Description>Acceleration (counts / 1000 = gal)</Description></InputUnits>",
      "            <OutputUnits><Name>COUNT</Name><Description>Digital counts</Description></OutputUnits>",
      "          </InstrumentSensitivity>",
      "        </Response>",
      "      </Channel>",
    );
  }
  lines.push("    </Station>", "  </Network>", "</FDSNStationXML>", "");
  return lines.join("\n");
}

export function stationXmlPath(station, outPath = null) {
  return outPath || path.join(os.tmpdir(), `es-net-stationxml-${station}-${Date.now()}.xml`);
}

export function writeStationXml(xml, outPath) {
  fs.writeFileSync(outPath, xml, { encoding: "utf8", flag: "wx" });
  return outPath;
}
