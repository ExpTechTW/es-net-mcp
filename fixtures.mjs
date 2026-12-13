import { crc16 } from './decode.mjs';

// Minimal DATA frame encoder for tests: predictor 0 / Exp-Golomb order 0, so the
// bytes decode with the same rules the device uses (see decode.mjs decodeData).
class BitWriter {
  constructor() { this.bits = []; }
  put(value, n) {
    for (let i = n - 1; i >= 0; i--) this.bits.push((value >> i) & 1);
  }
  eg(value) {
    // decode.mjs: eg(e) = 2^(t+e) + get(t+e) - 2^e after t zero bits, e = 0 here,
    // so value+1 must be written in (t+1) bits behind t zero bits.
    let t = 0;
    while (value + 1 >= 2 ** (t + 1)) t++;
    for (let i = 0; i < t; i++) this.bits.push(0);
    this.put(value + 1, t + 1);
  }
  bytes() {
    const out = Buffer.alloc(Math.ceil(this.bits.length / 8));
    this.bits.forEach((bit, i) => { if (bit) out[i >> 3] |= 0x80 >> (i & 7); });
    return out;
  }
}

const zigzag = (raw) => (raw >= 0 ? raw * 2 : -raw * 2 - 1);

/**
 * Build one DATA frame the way the device does.
 * Layout: type(1) ts(6 LE-ish big-endian u48) flags(1) count(1) cfg[3] payload crc(2).
 * @param {number} ts device timestamp, epoch ms
 * @param {number[][]} axes three arrays of samples (raw units, value*100 on the wire)
 * @param {number|null} intensity Shindo intensity, null to omit the tail
 * @param {number|null} a PGA scaled by 1000
 */
export function encodeDataFrame(ts, axes, intensity = null, a = null) {
  const [x, y, z] = axes;
  const count = x.length;
  const head = Buffer.alloc(12);
  head[0] = 0x30;
  // Reader.u48 reads little-endian, so lay the timestamp out the same way.
  for (let i = 0; i < 6; i++) head[1 + i] = Math.floor(ts / 256 ** i) & 0xff;
  head[7] = (intensity != null ? 1 : 0) | 2; // hasIntensity | sensorOnline
  head[8] = count;
  head[9] = 0; head[10] = 0; head[11] = 0; // predMode 0, order 0 for x, y, z
  const bw = new BitWriter();
  for (const axis of [x, y, z]) for (const v of axis) bw.eg(zigzag(Math.round(v * 100)));
  const body = Buffer.concat([head, bw.bytes()]);
  let full = body;
  if (intensity != null) {
    const tail = Buffer.alloc(4);
    tail.writeInt8(Math.round(intensity * 10), 0);
    const scaled = Math.round((a ?? 0) * 1000); // Reader.u24 is little-endian
    tail[1] = scaled & 0xff; tail[2] = (scaled >> 8) & 0xff; tail[3] = (scaled >> 16) & 0xff;
    full = Buffer.concat([body, tail]);
  }
  const crc = Buffer.alloc(2);
  crc.writeUInt16LE(crc16(full), 0);
  return Buffer.concat([full, crc]);
}

/** Sine-ish samples with a little noise, deterministic per (ts, axis). */
export function samples(ts, count = 25, amplitude = 1.5) {
  return [0, 1, 2].map((axis) => Array.from({ length: count }, (_, i) => {
    const phase = (ts % 100000) / 1200 + i / 7 + axis;
    return Math.round(Math.sin(phase) * amplitude * 100) / 100;
  }));
}
