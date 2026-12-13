import { decodeFrame, redact, intensityBucket } from "./decode.mjs";
import { buildDashboard, tiltFromGravity, rssiLevel, authLabel, phyLabel, reasonLabel } from "./dashboard.mjs";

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
  svar(n) { const z = n >= 0 ? n * 2 : -n * 2 - 1; return this.varint(z); }
  str(s) { const a = new TextEncoder().encode(s); this.u8(a.length); this.b.push(...a); return this; }
  raw(a) { this.b.push(...a); return this; }
  u32le(n) { this.b.push(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff); return this; }
  u48le(n) { for (let i = 0; i < 6; i++) { this.b.push(n & 0xff); n = Math.floor(n / 256); } return this; }
  finish() { const c = crc16(this.b, this.b.length); this.b.push(c & 0xff, (c >> 8) & 0xff); return Uint8Array.from(this.b); }
}

let failures = 0;
let checksRun = 0;
function check(name, cond, detail) {
  checksRun++;
  if (cond) return;
  failures++;
  console.log(`FAIL ${name}`, detail ?? "");
}

// ---- INFO v2 (no detail) ----
const iw = new W();
iw.u8(0x32).u8(2).u32le(0x12345678)
  .str("ES-Net").str("test-fw").str("2.0").str("ESP32-test")
  .varint(310).u8(2).varint(240).varint(4096)
  .raw([0x00, 0x70, 0x07, 0x26, 0x86, 0xd0])
  .str("TESTID123").u8(1).str("5.x-test").u8(50).str("es-testhost");
const info = decodeFrame(iw.finish());
console.log("info ", JSON.stringify(redact(info)).slice(0, 300));
check("info.model", info.model === "ES-Net");
check("info.sampleHz", info.sampleHz === 50);
check("info.redacted.mac", redact(info).mac === "00:70:**:**:**:D0");

// ---- STATUS v5: v4 health block + v5 per-task stackSize must parse ----
const s5 = new W();
s5.u8(0x31).u8(5).varint(3601).u48le(1797061388052)
  .varint(93092).varint(65256).varint(90100).varint(226492)
  .u8(20).u8(28);                       // cpu 10 / 14
s5.u8(1).u8((-35) & 0xff).u8(5)
  .raw([0x3c, 0x7c, 0x3f, 0x53, 0x91, 0x82]).raw([192, 168, 50, 10]).str("TESTSSID");
s5.u8(1 | 4).varint(0).varint(0).varint(0).varint(0);
s5.u8(2 | 4).varint(65).varint(0).varint(1086).varint(1086);
s5.varint(0).u8(1).u8(0).u8(5).u8(60);
s5.u8(3).varint(116).svar(-4100);
s5.varint(4741).varint(0);
s5.varint(122020).varint(361).varint(15);          // v2 heapDetail
s5.raw([192, 168, 50, 1]).raw([255, 255, 255, 0]).raw([1, 1, 1, 1]);
s5.u8(4).u8(3).u8(78);
s5.varint(0).u8(0);
s5.u8(1 | 2).svar(134).svar(4).svar(10164);        // v3 level
// v4 health: bit0 temp, bit1 OLED, bit2 OLED running, bit3 OLED lit
s5.u8(1 | 2 | 4 | 8).svar(4120).varint(5000).varint(3).varint(0)
  .varint(1).varint(2).varint(0);
// tasks (stackSize is NOT in the loop; it is appended after the whole list in v5)
s5.u8(2);
s5.str("MainSystem").u8(1).u8(5).varint(1500).u8(1);
s5.str("IDLE0").u8(0).u8(0).varint(900).u8(0);
s5.varint(2560).varint(0);                          // v5 stackSize, 0 -> null
const st5 = decodeFrame(s5.finish());
check("v5.version", st5.version === 5, st5.version);
check("v5.health.tempC", Math.abs(st5.health?.tempC - 41.2) < 1e-6, st5.health);
check("v5.health.sampleHz", st5.health?.sampleHz === 50, st5.health);
check("v5.health.missed", st5.health?.missed === 3, st5.health);
check("v5.health.oled.running", st5.health?.oled?.running === true);
check("v5.health.oled.lit", st5.health?.oled?.lit === true, st5.health?.oled);
check("v5.health.oled.counters", st5.health?.oled?.busClears === 1 && st5.health?.oled?.initFails === 2 && st5.health?.oled?.txErrors === 0, st5.health?.oled);
check("v5.task.stackSize", st5.tasks[0].stackSize === 2560, st5.tasks[0]);
check("v5.task.stackSize.zeroIsNull", st5.tasks[1].stackSize === null, st5.tasks[1]);
check("v5.net.stillAfterHealth", st5.net?.gateway === "192.168.50.1", st5.net);
check("v5.level.stillAfterHealth", st5.level?.leveled === true);
const red5 = redact(st5);
check("redact.v5.net.gateway", red5.net.gateway === "192.168.x.x", red5.net.gateway);

// ---- STATUS v6: OLED awake seconds, the last field before the CRC ----
const s6 = new W();
s6.u8(0x31).u8(6).varint(3601).u48le(1797061388052)
  .varint(93092).varint(65256).varint(90100).varint(226492)
  .u8(20).u8(28);
s6.u8(1).u8((-35) & 0xff).u8(5)
  .raw([0x3c, 0x7c, 0x3f, 0x53, 0x91, 0x82]).raw([192, 168, 50, 10]).str("TESTSSID");
s6.u8(1 | 4).varint(0).varint(0).varint(0).varint(0);
s6.u8(2 | 4).varint(65).varint(0).varint(1086).varint(1086);
s6.varint(0).u8(1).u8(0).u8(5).u8(60);
s6.u8(3).varint(116).svar(-4100);
s6.varint(4741).varint(0);
s6.varint(122020).varint(361).varint(15);
s6.raw([192, 168, 50, 1]).raw([255, 255, 255, 0]).raw([1, 1, 1, 1]);
s6.u8(4).u8(3).u8(78);
s6.varint(0).u8(0);
s6.u8(1 | 2).svar(134).svar(4).svar(10164);
s6.u8(1 | 2 | 4 | 8).svar(4120).varint(5000).varint(3).varint(0)
  .varint(1).varint(2).varint(0);
s6.u8(2);
s6.str("MainSystem").u8(1).u8(5).varint(1500).u8(1);
s6.str("IDLE0").u8(0).u8(0).varint(900).u8(0);
s6.varint(2560).varint(0);            // v5 stackSize list
s6.varint(1234);                      // v6 awakeS = 123.4 s
const st6 = decodeFrame(s6.finish());
check("v6.version", st6.version === 6, st6.version);
check("v6.oled.awakeS", Math.abs(st6.health?.oled?.awakeS - 123.4) < 1e-6, st6.health?.oled);
check("v6.stackSize.stillRead", st6.tasks[0].stackSize === 2560, st6.tasks[0]);
check("v6.v5FieldsIntact", st6.level?.leveled === true && st6.net?.gateway === "192.168.50.1");
check("v6.health.tempC", Math.abs(st6.health?.tempC - 41.2) < 1e-6);

// v6 on a device WITHOUT an OLED must still consume the awakeS varint: if the
// read were skipped the frame would end early and fail the trailing-byte check.
const s6b = new W();
s6b.u8(0x31).u8(6).varint(3601).u48le(1797061388052)
  .varint(93092).varint(65256).varint(90100).varint(226492)
  .u8(20).u8(28);
s6b.u8(1).u8((-35) & 0xff).u8(5)
  .raw([0x3c, 0x7c, 0x3f, 0x53, 0x91, 0x82]).raw([192, 168, 50, 10]).str("TESTSSID");
s6b.u8(1 | 4).varint(0).varint(0).varint(0).varint(0);
s6b.u8(2 | 4).varint(65).varint(0).varint(1086).varint(1086);
s6b.varint(0).u8(1).u8(0).u8(5).u8(60);
s6b.u8(3).varint(116).svar(-4100);
s6b.varint(4741).varint(0);
s6b.varint(122020).varint(361).varint(15);
s6b.raw([192, 168, 50, 1]).raw([255, 255, 255, 0]).raw([1, 1, 1, 1]);
s6b.u8(4).u8(3).u8(78);
s6b.varint(0).u8(0);
s6b.u8(1 | 2).svar(134).svar(4).svar(10164);
s6b.u8(1).svar(4120).varint(5000).varint(3).varint(0);   // bit1 clear => no OLED block
s6b.u8(1);
s6b.str("MainSystem").u8(1).u8(5).varint(1500).u8(1);
s6b.varint(2560);
s6b.varint(1234);                     // still present on the wire
const st6b = decodeFrame(s6b.finish());
check("v6b.noOled.block", st6b.health?.oled === null, st6b.health);
check("v6b.noOled.awakeSConsumed", st6b.tasks.length === 1 && st6b.tasks[0].stackSize === 2560);
check("v6b.noOled.tempStillRead", Math.abs(st6b.health?.tempC - 41.2) < 1e-6);

// ---- INFO v4: appended crash record ----
const i4 = new W();
i4.u8(0x32).u8(4).u32le(0xabcdef01)
  .str("ES-Pro").str("26w50f").str("2.0").str("ESP32-test")
  .varint(301).u8(2).varint(240).varint(4096)
  .raw([0x00, 0x70, 0x07, 0x26, 0x86, 0xd0])
  .str("TESTID123").u8(1).str("5.5.2.260116").u8(50).str("es-testhost");
i4.str("2026-12-13 14:30:09").str("")
  .raw([0x15, 0x44, 0x1d, 0x86])
  .u8(50).varint(0);
i4.raw([0x06, 0x83, 0x15]).u8(2).u8(80);              // flash jedec/mode/mhz
i4.varint(794768).u8(1);                              // appSize, 1 partition
i4.str("nvs").u8(1).u8(2).varint(36864).varint(20480).u8(0);
i4.u8(1);                                             // otaState
i4.u8(0);                                             // no otherApp
i4.varint(100).varint(200).varint(300).varint(2);     // nvs
i4.varint(0);                                         // coredumpSize
i4.varint(1000).varint(2000).varint(300).varint(400).varint(500).varint(600);
i4.u8(1)                                              // v4: crash present
  .str("loopTask").u32le(0x40095fa5).u8(0).u32le(0)
  .raw([0xac, 0x45, 0xa8, 0x26]).str("assert failed: udp_remove")
  .u8(2).u32le(0x40095fa5).u32le(0x40095f6d);
const info4 = decodeFrame(i4.finish());
check("i4.version", info4.version === 4, info4.version);
check("i4.crash.task", info4.detail.crash?.task === "loopTask", info4.detail.crash);
check("i4.crash.reason", info4.detail.crash?.reason.includes("udp_remove"));
check("i4.crash.pc", info4.detail.crash?.pc === 0x40095fa5);
check("i4.crash.backtrace", info4.detail.crash?.backtrace.length === 2, info4.detail.crash?.backtrace);
check("i4.crash.truncated", info4.detail.crash?.truncated === false);
check("i4.ram.unaffected", info4.detail.ram.iramCap === 600, info4.detail.ram);
const red4 = redact(info4);
check("redact.i4.crash.elfSha", red4.detail.crash.elfSha === "ac***26", red4.detail.crash.elfSha);
check("redact.i4.detail.elfSha", red4.detail.elfSha === "15***86", red4.detail.elfSha);
check("redact.i4.crash.reason.kept", red4.detail.crash.reason.includes("udp_remove"));

// A v4 frame whose crash flag bit0 is clear carries no crash record at all.
const i4b = new W();
i4b.u8(0x32).u8(4).u32le(0xabcdef01)
  .str("ES-Pro").str("26w50f").str("2.0").str("ESP32-test")
  .varint(301).u8(2).varint(240).varint(4096)
  .raw([0x00, 0x70, 0x07, 0x26, 0x86, 0xd0])
  .str("TESTID123").u8(1).str("5.5.2.260116").u8(50).str("es-testhost");
i4b.str("2026-12-13 14:30:09").str("")
  .raw([0x15, 0x44, 0x1d, 0x86]).u8(50).varint(0);
i4b.raw([0x06, 0x83, 0x15]).u8(2).u8(80);
i4b.varint(794768).u8(1);
i4b.str("nvs").u8(1).u8(2).varint(36864).varint(20480).u8(0);
i4b.u8(1).u8(0);
i4b.varint(100).varint(200).varint(300).varint(2);
i4b.varint(0);
i4b.varint(1000).varint(2000).varint(300).varint(400).varint(500).varint(600);
i4b.u8(0);                                            // no crash
const info4b = decodeFrame(i4b.finish());
check("i4b.crash.absent", info4b.detail.crash === null, info4b.detail.crash);

// ---- STATUS v1 ----
const sw = new W();
sw.u8(0x31).u8(1).varint(100).u48le(1796993400000)
  .varint(90000).varint(37000).varint(81908).varint(226532)
  .u8(22).u8(29); // cpu 11, 14.5
sw.u8(1); // wifi.state — i8 rssi follows
sw.b.push((-36) & 0xff); // rssi -36
sw.u8(5).raw([0x3c, 0x7c, 0x3f, 0x53, 0x91, 0x82]).raw([192, 168, 1, 10]).str("TESTSSID");
for (let i = 0; i < 2; i++) sw.u8(1).varint(0).varint(0).varint(0).varint(0);
sw.varint(0).u8(1).u8(0) // wsDropped, sseClients, usbV3
  .u8(5).u8(60);          // sensor flags + fillS
sw.u8(3).varint(5).u8(0x05); // time flags, lastSyncRaw, svar
sw.varint(4742).varint(0); // power vin/iin (milli)
sw.u8(0);                 // tasks = 0
const status = decodeFrame(sw.finish());
console.log("status", JSON.stringify(redact(status)).slice(0, 300));
check("status.version", status.version === 1);
check("status.cpu", status.cpu[0] === 11 && status.cpu[1] === 14.5);
check("status.level.v1", status.level === null);

// ---- STATUS v3: heapDetail + net + level(gravity/leveled) must parse ----
const s3 = new W();
s3.u8(0x31).u8(3).varint(3601).u48le(1797061388052)
  .varint(93092).varint(65256).varint(90100).varint(226492)
  .u8(20).u8(28);                       // cpu 10 / 14
s3.u8(1).u8((-35) & 0xff).u8(5)         // wifi.state, rssi -35, channel 5
  .raw([0x3c, 0x7c, 0x3f, 0x53, 0x91, 0x82]).raw([192, 168, 50, 10]).str("TESTSSID");
// servers: transport1(ws, session) + transport2(udp) with rtt/loss/tx/ack
s3.u8(1 | 4).varint(0).varint(0).varint(0).varint(0);
s3.u8(2 | 4).varint(65).varint(0).varint(1086).varint(1086);
s3.varint(0).u8(1).u8(0)                // wsDropped, sseClients, usbV3
  .u8(5).u8(60)                         // sensor online+intensityReady, fillS 60
  .u8(3).varint(116).svar(-4100);       // time flags(valid+drift), lastSyncRaw, drift -41.00ppm
s3.varint(4741).varint(0);              // power vin/iin
// v2 tail: heapDetail + net
s3.varint(122020).varint(361).varint(15);
s3.raw([192, 168, 50, 1]).raw([255, 255, 255, 0]).raw([1, 1, 1, 1]);
s3.u8(4).u8(3).u8(78);                  // auth WPA/WPA2-PSK, phy b|g, txPower 19.5dBm
s3.varint(0).u8(0);                     // disconnects, lastReason
// v3 tail: level
s3.u8(1 | 2).svar(134).svar(4).svar(10164); // gravity + leveled
s3.u8(0);                               // tasks = 0
const st3 = decodeFrame(s3.finish());
check("v3.version", st3.version === 3);
check("v3.heapDetail.allocated", st3.heapDetail?.allocated === 122020, st3.heapDetail);
check("v3.net.gateway", st3.net?.gateway === "192.168.50.1");
check("v3.net.txPowerDbm", st3.net?.txPowerDbm === 19.5);
check("v3.level.leveled", st3.level?.leveled === true);
check("v3.level.gravity", Math.abs(st3.level.gravity[2] - 1.0164) < 1e-6, st3.level.gravity);
check("v3.time.driftPpm", Math.abs(st3.time.driftPpm - -41) < 1e-6, st3.time);
// a v3 frame must not acquire the v4/v5 blocks
check("v3.noHealth", st3.health === null, st3.health);

// ---- dashboard derived indicators ----
check("rssi 極佳", rssiLevel(-35).label === "極佳");
check("rssi 微弱", rssiLevel(-80).label === "微弱");
check("auth label", authLabel(4) === "WPA/WPA2-PSK");
check("phy label", phyLabel(3) === "802.11b / 802.11g");
check("reason 0", reasonLabel(0) === "—");
check("reason 15", reasonLabel(15).includes("四次交握逾時"));

const tilt = tiltFromGravity([0.0134, 0.0004, 1.0164]);
check("tilt.deg", tilt && Math.abs(tilt.deg - 0.76) < 0.05, tilt);
check("tilt.dir", tilt && tilt.dir === "西", tilt);

const t0 = Date.now();
const frames = [
  { receivedAt: t0 - 1000, ts: t0 - 1000, count: 2, x: [1, -1], y: [2, -2], z: [0.5, 0.5], intensity: 0.4, a: 2 },
  { receivedAt: t0 - 500, ts: t0 - 500, count: 2, x: [2, -2], y: [1, -1], z: [1, 1], intensity: 3.2, a: 4 },
];
const dash = buildDashboard({
  info, status: st3, statusAt: t0, frames,
  latestData: frames[1], latestDataAt: t0 - 500,
  counts: { info: 1, status: 1, data: 2, errors: 0 },
  stream: { reconnects: 1, bytesPerSec: 700 },
  now: t0,
});
check("dash.tiles.intensity", dash.tiles.intensity === 3.2);
check("dash.tiles.intensityBucket", dash.tiles.intensityBucket === "3", dash.tiles.intensityBucket);
check("dash.tiles.rssiLevel", dash.tiles.rssiLevel.label === "極佳");
check("dash.tiles.heapUsedPct", dash.tiles.heapUsedPct === 58.9 || dash.tiles.heapUsedPct === 59, dash.tiles.heapUsedPct);
check("dash.waveform.x.peak", dash.waveform.x.peak === 2, dash.waveform.x);
check("dash.waveform.samples", dash.waveform.samples === 4, dash.waveform.samples);
check("dash.network.auth", dash.network.auth === "WPA/WPA2-PSK");
check("dash.sensorAndTime.tilt", dash.sensorAndTime.tilt != null);
check("dash.stream.retransmitGap", dash.stream.retransmitGap === 0);
check("dash.power.vin", dash.power.vin === 4.741);
check("dash.history", dash.intensityHistory.length === 2);
check("dash.header.uptimeText", dash.header.uptimeText.includes("1 小時"), dash.header.uptimeText);

// redaction must cover the new v3 fields (gateway/netmask/dns/level untouched otherwise)
const red = redact(st3);
check("redact.net.gateway", red.net.gateway === "192.168.x.x", red.net.gateway);
check("redact.wifi.ip", red.wifi.ip === "192.168.x.x", red.wifi.ip);
check("redact.ssid", red.wifi.ssid === "***");

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log(`OK (${checksRun} checks)`);
