// miniSEED v2.4 writer for ES-Net history exports.
//
// Records are 4096 bytes: a 48-byte fixed header, blockette 1000 at byte 48 and
// samples from byte 64. Samples are stored as big-endian IEEE float32 (encoding
// 4) because the device already reports physical units, not integer counts;
// ObsPy, libmseed, SeisComP and GISMO all read that encoding.
//
// One record carries one channel, so a three-axis frame becomes three records.
// Time gaps close the current record and open a new one at the next sample, so
// the absolute timing of every sample stays correct.
import fs from "node:fs";

const HEADER_BYTES = 48;
const DATA_OFFSET = 64;
const RECORD_LENGTH = 4096;
const RECORD_LENGTH_POWER = 12; // 2^12 === 4096
const ENCODING_FLOAT32 = 4;
const WORD_ORDER_BIG_ENDIAN = 1;
const CAPACITY = (RECORD_LENGTH - DATA_OFFSET) / 4; // 1008 float samples

// SEED 2.4 reserves five bytes for the station. Keep the low digits of the
// device ID, including leading zeroes. Never use a masked ID as a station.
export function stationFromDeviceId(id) {
  return typeof id === 'string' && /^[0-9a-f]{5,7}$/i.test(id) ? id.slice(-5).toUpperCase() : null;
}

function pad(str, len) {
  return String(str ?? "").padEnd(len, " ").slice(0, len);
}

// SEED split the start time into whole seconds plus 10 kHz fractions.
function seedTime(ms) {
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  const dayOfYear = Math.floor((Date.UTC(year, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(year, 0, 1)) / 86400000) + 1;
  const sec = d.getUTCSeconds();
  let frac = Math.round((ms - Math.floor(ms / 1000) * 1000) * 10); // 0.1 ms units
  let carry = 0;
  if (frac >= 10000) { frac -= 10000; carry = 1; }
  return { year, day: dayOfYear, hour: d.getUTCHours(), min: d.getUTCMinutes(), sec: sec + carry, frac };
}

// Integer rates use factor only; fractional rates are the factor divided by the
// (negative) multiplier, which is how SEED encodes e.g. 50.01 Hz.
function rateFields(rate) {
  if (Number.isInteger(rate)) return { factor: rate, multiplier: 1 };
  return { factor: Math.round(rate * 1000), multiplier: -1000 };
}

function buildRecord({ seq, trace, startMs, samples }) {
  const buf = Buffer.alloc(RECORD_LENGTH);
  const t = seedTime(startMs);
  const rate = rateFields(trace.rate);
  buf.write(String(seq % 1000000).padStart(6, "0"), 0, 6, "ascii");
  buf.write("D", 6, 1, "ascii");
  buf.write(" ", 7, 1, "ascii");
  buf.write(pad(trace.station, 5), 8, 5, "ascii");
  buf.write(pad(trace.location, 2), 13, 2, "ascii");
  buf.write(pad(trace.channel, 3), 15, 3, "ascii");
  buf.write(pad(trace.network, 2), 18, 2, "ascii");
  buf.writeUInt16BE(t.year, 20);
  buf.writeUInt16BE(t.day, 22);
  buf.writeUInt8(t.hour, 24);
  buf.writeUInt8(t.min, 25);
  buf.writeUInt8(t.sec, 26);
  buf.writeUInt8(0, 27);
  buf.writeUInt16BE(t.frac, 28);
  buf.writeUInt16BE(samples.length, 30);
  buf.writeInt16BE(rate.factor, 32);
  buf.writeInt16BE(rate.multiplier, 34);
  buf.writeUInt8(0, 36); // activity flags
  buf.writeUInt8(0, 37); // io flags
  buf.writeUInt8(0, 38); // data quality flags
  buf.writeUInt8(1, 39); // one blockette
  buf.writeInt32BE(0, 40); // time correction
  buf.writeUInt16BE(DATA_OFFSET, 44);
  buf.writeUInt16BE(HEADER_BYTES, 46);
  // blockette 1000
  buf.writeUInt16BE(1000, HEADER_BYTES);
  buf.writeUInt16BE(0, HEADER_BYTES + 2);
  buf.writeUInt8(ENCODING_FLOAT32, HEADER_BYTES + 4);
  buf.writeUInt8(WORD_ORDER_BIG_ENDIAN, HEADER_BYTES + 5);
  buf.writeUInt8(RECORD_LENGTH_POWER, HEADER_BYTES + 6);
  buf.writeUInt8(0, HEADER_BYTES + 7);
  for (let i = 0; i < samples.length; i++) {
    const v = Number(samples[i]);
    buf.writeFloatBE(Number.isFinite(v) ? v : 0, DATA_OFFSET + i * 4);
  }
  return buf;
}

export function createMseedWriter({
  outPath = null, sink = null, rate = 50, network = "ES", station = "ESNET", location = "00",
  channels = ["SNZ", "SNN", "SNE"], axes = ["z", "y", "x"],
} = {}) {
  // Either write to a file or push records into a caller supplied sink, which
  // is how the FDSN dataselect service answers an HTTP request in memory.
  if (!outPath && !sink) throw new Error("outPath or sink is required");
  const stepMs = 1000 / rate;
  const fd = outPath ? fs.openSync(outPath, "wx") : null;
  const traces = channels.map((channel) => ({ channel, network, station, location, rate }));
  const accs = traces.map(() => ({ startMs: null, samples: [] }));
  let records = 0, samples = 0, bytes = 0, seq = 0;
  let closed = false;

  const flush = (i) => {
    const acc = accs[i];
    if (!acc.samples.length) { acc.startMs = null; return; }
    const buf = buildRecord({ seq: ++seq, trace: traces[i], startMs: acc.startMs, samples: acc.samples });
    if (sink) sink.write(buf); else fs.writeSync(fd, buf);
    records++;
    bytes += buf.length;
    acc.samples = [];
    acc.startMs = null;
  };

  const append = (i, t, value) => {
    const acc = accs[i];
    if (acc.startMs == null) {
      acc.startMs = t;
    } else if (acc.samples.length) {
      const expected = acc.startMs + acc.samples.length * stepMs;
      // A gap, a backwards step or a duplicate closes the record so each one
      // keeps a single continuous time base.
      if (t - expected > stepMs * 1.5 || t < expected - stepMs * 0.5) {
        flush(i);
        acc.startMs = t;
      }
    }
    acc.samples.push(value);
    samples++;
    if (acc.samples.length >= CAPACITY) flush(i);
  };

  // axes are the sample arrays for the three channels, in `axes` order.
  const pushFrame = (tsMs, frame) => {
    if (closed) throw new Error("writer is closed");
    for (let i = 0; i < traces.length; i++) {
      const series = frame?.[axes[i]] ?? [];
      for (let j = 0; j < series.length; j++) append(i, tsMs + j * stepMs, series[j]);
    }
  };

  const close = () => {
    if (closed) return { path: outPath, records, samples, bytes, traces };
    for (let i = 0; i < traces.length; i++) flush(i);
    closed = true;
    if (fd !== null) fs.closeSync(fd);
    return { path: outPath, records, samples, bytes, traces };
  };

  return { pushFrame, close, capacity: CAPACITY, stepMs, traces };
}

export const MSEED_CONSTANTS = { HEADER_BYTES, DATA_OFFSET, RECORD_LENGTH, CAPACITY };
