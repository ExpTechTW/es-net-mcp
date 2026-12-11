import { decodeFrame, redact } from "./decode.mjs";

// Synthetic self-test: build frames with correct CRC, then decode + redact.
// (No captured real-device frames are committed in this redacted project.)
function crc16(bytes, len) {
  let crc = 0xffff;
  for (let i = 0; i < len; i++) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? ((crc << 1) ^ 4129) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}
class W {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 0xff); return this; }
  varint(n) { do { let x = n & 0x7f; n = Math.floor(n / 128); this.b.push(n ? x | 0x80 : x); } while (n); return this; }
  str(s) { const a = new TextEncoder().encode(s); this.u8(a.length); this.b.push(...a); return this; }
  raw(a) { this.b.push(...a); return this; }
  u32le(n) { this.b.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff); return this; }
  u48le(n) { for (let i = 0; i < 6; i++) { this.b.push(n & 0xff); n = Math.floor(n / 256); } return this; }
  finish() { const c = crc16(this.b, this.b.length); this.b.push(c & 0xff, (c >> 8) & 0xff); return Uint8Array.from(this.b); }
}

// INFO v2 (no detail): type '2', ver 2
const iw = new W();
iw.u8(0x32).u8(2).u32le(0x12345678)
  .str("ES-Net").str("test-fw").str("2.0").str("ESP32-test")
  .varint(310).u8(2).varint(240).varint(4096)
  .raw([0x00, 0x70, 0x07, 0x26, 0x86, 0xd0])
  .str("TESTID123").u8(1).str("5.x-test").u8(50).str("es-testhost");
const info = decodeFrame(iw.finish());
console.log("info ", JSON.stringify(redact(info)).slice(0, 600));

// STATUS v1: type '1', ver 1 ...
const sw = new W();
sw.u8(0x31).u8(1).varint(100).u48le(1796993400000)
  .varint(90000).varint(37000).varint(81908).varint(226532)
  .u8(22).u8(29); // cpu 11, 14.5
sw.u8(1); // wifi.state — i8 rssi follows
sw.b.push((-36) & 0xff); // rssi -36
sw.u8(5).raw([0x3c, 0x7c, 0x3f, 0x53, 0x91, 0x82]).raw([192, 168, 1, 10]).str("TESTSSID");
// servers x2: flag byte + rtt/loss/tx/ack varints
for (let i = 0; i < 2; i++) sw.u8(1).varint(0).varint(0).varint(0).varint(0);
sw.varint(0).u8(1).u8(0) // wsDropped, sseClients, usbV3
  .u8(5).u8(60);          // sensor flags + fillS
sw.u8(3).varint(5).u8(0x05); // time flags, lastSyncRaw, svar (zigzag small)
sw.varint(4742).varint(0); // power vin/iin (milli)
sw.u8(0);                 // tasks = 0
const status = decodeFrame(sw.finish());
console.log("status", JSON.stringify(redact(status)).slice(0, 600));
console.log("OK");
