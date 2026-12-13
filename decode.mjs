// Binary frame decoders for ES-Net device SSE stream.
// Ported from the official dashboard (https://es-dashboard.exptech.dev/assets/index-*.js):
//   - first byte: frame type (info/status/data log are decoded by caller; here: 0x32='info'? see below)
//   - last 2 bytes: CRC-16 (poly 0x1021 reflected in code as ^4129), little-endian
//   - payload reader: u8/i8/u24LE/u32LE/u48LE/varint(LEB128 unsigned)/svar(zigzag)/len-prefixed str
//   - data frames: Exp-Golomb bitstream with predictors (none / prev / 2nd-order), values /100
//     optional tail when flags&1: intensity i8/10, PGA u24/1000
//
// Frame type byte at offset 0 (observed):
//   0x32 (50) = info   0x31 (49) = status   0x30 (48) = data
// Decoders below skip byte 0 and start at offset 1, exactly like the dashboard.

// ---- CRC ---- //
export function crc16(bytes, len = bytes.length) {
  let crc = 0xffff;
  for (let i = 0; i < len; i++) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? ((crc << 1) ^ 4129) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}
export function checkCrc(bytes) {
  if (bytes.length < 3) throw new Error("frame too short");
  const expected = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
  return crc16(bytes, bytes.length - 2) === expected;
}

// ---- Reader ---- //
export class Reader {
  constructor(buf, off = 0) { this.p = buf; this.off = off; }
  need(n) { if (this.off + n > this.p.length) throw new Error(`out of bounds at ${this.off}+${n}`); }
  u8() { this.need(1); return this.p[this.off++]; }
  i8() { const v = this.u8(); return v & 128 ? v - 256 : v; }
  u24() { this.need(3); const t = this.off; this.off += 3; return this.p[t] | (this.p[t + 1] << 8) | (this.p[t + 2] << 16); }
  u32() { this.need(4); const t = this.off; this.off += 4; return (this.p[t] | (this.p[t + 1] << 8) | (this.p[t + 2] << 16)) + this.p[t + 3] * 16777216; }
  u48() { this.need(6); let e = 0; for (let t = 5; t >= 0; t--) e = e * 256 + this.p[this.off + t]; this.off += 6; return e; }
  varint() {
    let e = 0, t = 1;
    for (;;) {
      const n = this.u8();
      e += (n & 127) * t;
      if (!(n & 128)) return e;
      t *= 128;
      if (t > 2 ** 35) throw new Error("varint too long");
    }
  }
  svar() { const e = this.varint(); return e % 2 ? -(e + 1) / 2 : e / 2; }
  str() {
    const len = this.u8(); this.need(len);
    const s = new TextDecoder().decode(this.p.subarray(this.off, this.off + len));
    this.off += len; return s;
  }
  raw(n) { this.need(n); const t = this.p.subarray(this.off, this.off + n); this.off += n; return t; }
}

// ---- Bit reader (Exp-Golomb) ---- //
export class BitReader {
  constructor(buf, byteOff) { this.p = buf; this.bit = byteOff * 8; }
  get(n) {
    let t = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = this.bit >> 3;
      if (byteIdx >= this.p.length) throw new Error("bitstream out of bounds");
      t = t * 2 + ((this.p[byteIdx] >> (7 - (this.bit & 7))) & 1);
      this.bit++;
    }
    return t;
  }
  eg(e) { // exp-golomb with order e
    let t = 0;
    for (; this.get(1) === 0;) { if (++t > 32) throw new Error("exp-golomb too long"); }
    return 2 ** (t + e) + this.get(t + e) - 2 ** e;
  }
}

const hex2 = (b) => b.toString(16).padStart(2, "0").toUpperCase();

// ---- DATA frame (type byte skipped) ---- //
export function decodeData(bytes) {
  if (!checkCrc(bytes)) throw new Error("CRC mismatch (data)");
  const r = new Reader(bytes, 1);
  const ts = r.u48();
  const flags = r.u8();
  const count = r.u8();
  const cfg = [r.u8(), r.u8(), r.u8()];
  const br = new BitReader(bytes, r.off);
  const axes = cfg.map((c) => {
    const predMode = c >> 5;
    const order = c & 31;
    const raw = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      const code = br.eg(order);
      const delta = code % 2 ? -(code + 1) / 2 : code / 2;
      let pred = 0;
      if (predMode === 1 && i >= 1) pred = raw[i - 1];
      else if (predMode === 2 && i >= 2) pred = 2 * raw[i - 1] - raw[i - 2];
      else if (predMode === 2 && i === 1) pred = raw[0];
      raw[i] = delta + pred;
    }
    const vals = new Float32Array(count);
    for (let i = 0; i < count; i++) vals[i] = raw[i] / 100;
    return Array.from(vals);
  });
  r.off = (br.bit + 7) >> 3;
  let intensity = null, a = null;
  if (flags & 1) { intensity = r.i8() / 10; a = r.u24() / 1e3; }
  if (r.off !== bytes.length - 2) throw new Error(`DATA trailing bytes off=${r.off} len=${bytes.length}`);
  return {
    kind: "data",
    ts,
    tsIso: new Date(ts).toISOString(),
    count,
    x: axes[0], y: axes[1], z: axes[2],
    sensorOnline: !!(flags & 2),
    sensorError: !!(flags & 4),
    flags,
    intensity,
    a,
  };
}

// ---- STATUS frame ---- //
export function decodeStatus(bytes) {
  if (!checkCrc(bytes)) throw new Error("CRC mismatch (status)");
  const r = new Reader(bytes, 1);
  const ver = r.u8();
  if (ver < 1 || ver > 6) throw new Error(`STATUS bad version ${ver}`);
  const uptimeS = r.varint();
  const unixMs = r.u48();
  const heap = { free: r.varint(), min: r.varint(), largest: r.varint(), total: r.varint() };
  const cpu = [r.u8() / 2, r.u8() / 2];
  const wifi = {
    state: r.u8(), rssi: r.i8(), channel: r.u8(),
    bssid: Array.from(r.raw(6), hex2).join(":"),
    ip: Array.from(r.raw(4)).join("."),
    ssid: r.str(),
  };
  const readServer = () => {
    const e = r.u8();
    return { transport: e & 3, session: !!(e & 4), gridOff: !!(e & 8), rttMs: r.varint(), lossPct: r.varint() / 100, tx: r.varint(), ack: r.varint() };
  };
  const servers = [readServer(), readServer()];
  const wsDropped = r.varint();
  const sseClients = r.u8();
  const usbV3 = !!r.u8();
  const sensorP = r.u8();
  const sensor = { online: !!(sensorP & 1), error: !!(sensorP & 2), intensityReady: !!(sensorP & 4), fillS: r.u8() };
  const timeP = r.u8();
  const lastSyncRaw = r.varint();
  const time = { valid: !!(timeP & 1), lastSyncAgeS: lastSyncRaw ? lastSyncRaw - 1 : null, driftPpm: timeP & 2 ? r.svar() / 100 : null };
  const power = { vin: r.varint() / 1e3, iin: r.varint() / 1e3 };
  let heapDetail = null, net = null;
  if (ver >= 2) {
    heapDetail = { allocated: r.varint(), allocBlocks: r.varint(), freeBlocks: r.varint() };
    const ip4 = () => Array.from(r.raw(4)).join(".");
    net = { gateway: ip4(), netmask: ip4(), dns: ip4(), auth: r.u8(), phy: r.u8(), txPowerDbm: r.i8() / 4, disconnects: r.varint(), lastReason: r.u8() };
  }
  // v3: gravity vector (svar/1e4 per axis when bit0 set) + leveled flag bit1.
  let level = null;
  if (ver >= 3) {
    const p = r.u8();
    const gravity = p & 1 ? [r.svar() / 1e4, r.svar() / 1e4, r.svar() / 1e4] : null;
    level = { gravity, leveled: !!(p & 2) };
  }
  // v4: device health, carried between the level block and the task list.
  //   bit0 = temperature present (svar/100 °C), bit1 = OLED block present,
  //   bit2 = OLED running, bit3 = OLED panel lit (all three read only when
  //   bit1 is set; they are flags, so they add no bytes to the frame).
  //   awakeS is filled in by the v6 tail, hence the null placeholder.
  let health = null;
  if (ver >= 4) {
    const p = r.u8();
    health = {
      tempC: p & 1 ? r.svar() / 100 : null,
      sampleHz: r.varint() / 100,
      missed: r.varint(),
      i2cErrors: r.varint(),
      oled: p & 2 ? { running: !!(p & 4), lit: !!(p & 8), awakeS: null, busClears: r.varint(), initFails: r.varint(), txErrors: r.varint() } : null,
    };
  }
  const tasks = [];
  for (let n = r.u8(); n > 0; n--) {
    const name = r.str();
    const stateByte = r.u8();
    const prio = r.u8();
    const stackFree = r.varint();
    const cpuPct = r.u8();
    tasks.push({ name, core: (stateByte & 3) === 2 ? null : stateByte & 3, state: (stateByte >> 2) & 7, prio, stackFree, stackSize: null, cpuPct: cpuPct / 2 });
  }
  // v5: peak stack extent per task, appended after the whole task list (so it
  // cannot be read inside the loop above). 0 means "unknown" -> null.
  if (ver >= 5) for (const t of tasks) t.stackSize = r.varint() || null;
  // v6: OLED awake time in seconds (varint/10), the last field before the CRC.
  // It is ALWAYS consumed at v6; it is only kept when the frame carried an OLED
  // block. A device without an OLED still spends these bytes, so skipping the
  // read would misalign the frame.
  if (ver >= 6) {
    const awakeS = r.varint() / 10;
    if (health?.oled) health.oled.awakeS = awakeS;
  }
  if (r.off !== bytes.length - 2) throw new Error(`STATUS trailing bytes off=${r.off} len=${bytes.length}`);
  return {
    kind: "status", version: ver,
    uptimeS, unixMs,
    unixIso: new Date(unixMs).toISOString(),
    heap, cpu, wifi, servers, wsDropped, sseClients, usbV3, sensor, time, power,
    heapDetail, net, level, health, tasks,
  };
}

// Partition type labels (from dashboard)
const PART_TYPE = { 0: "app", 1: "data" };
const PART_SUB = { 0: "otadata", 1: "phy", 2: "nvs", 3: "coredump", 4: "nvs_keys", 5: "efuse", 128: "esphttpd", 129: "fat", 130: "spiffs", 131: "littlefs" };
function partLabel(p) {
  if (p.type === 0) return p.subtype === 0 ? "app / factory" : p.subtype >= 16 && p.subtype < 32 ? `app / ota_${p.subtype - 16}` : `app / 0x${p.subtype.toString(16)}`;
  if (p.type === 1) return `data / ${PART_SUB[p.subtype] ?? `0x${p.subtype.toString(16)}`}`;
  return `0x${p.type.toString(16)} / 0x${p.subtype.toString(16)}`;
}

function readInfoDetail(r, ver) {
  const build = r.str(), arduino = r.str();
  const sha4 = () => Array.from(r.raw(4), (b) => b.toString(16).padStart(2, "0")).join("");
  const elfSha = sha4();
  const features = r.u8();
  const psramKb = r.varint();
  const flash = { jedec: r.u24(), mode: r.u8(), mhz: r.u8() };
  const appSize = r.varint();
  const partitions = [];
  for (let n = r.u8(); n > 0; n--) {
    const label = r.str(), type = r.u8(), subtype = r.u8(), offset = r.varint(), size = r.varint(), fl = r.u8();
    const p = { label, type, subtype, offset, size, running: !!(fl & 1), next: !!(fl & 2), encrypted: !!(fl & 4) };
    p.kind = partLabel(p);
    partitions.push(p);
  }
  const otaState = r.u8();
  const otherApp = r.u8() ? { elfSha: sha4(), state: r.u8() } : null;
  const nvs = { used: r.varint(), free: r.varint(), total: r.varint(), namespaces: r.varint() };
  const coredumpSize = r.varint();
  const ram = { dramUsed: r.varint(), dramCap: r.varint(), data: r.varint(), bss: r.varint(), iramUsed: r.varint(), iramCap: r.varint() };
  // v4: the most recent panic/assert record, appended after the RAM block.
  //   bit0 = a crash record is present, bit1 = its backtrace was truncated.
  let crash = null;
  if (ver >= 4) {
    const p = r.u8();
    if (p & 1) {
      const task = r.str();
      const pc = r.u32(), cause = r.u8(), vaddr = r.u32();
      const crashSha = sha4();
      const reason = r.str();
      const backtrace = [];
      for (let n = r.u8(); n > 0; n--) backtrace.push(r.u32());
      crash = { task, pc, cause, vaddr, elfSha: crashSha, reason, backtrace, truncated: !!(p & 2) };
    }
  }
  return { build, arduino, elfSha, features, psramKb, flash, appSize, partitions, otaState, otherApp, nvs, coredumpSize, ram, crash };
}

// ---- INFO frame ---- //
export function decodeInfo(bytes) {
  if (!checkCrc(bytes)) throw new Error("CRC mismatch (info)");
  const r = new Reader(bytes, 1);
  const ver = r.u8();
  if (ver < 1 || ver > 4) throw new Error(`INFO bad version ${ver}`);
  const bootId = r.u32().toString(16).padStart(8, "0");
  const model = r.str(), fw = r.str(), hw = r.str(), chip = r.str();
  const chipRevRaw = r.varint();
  const cores = r.u8();
  const cpuMhz = r.varint();
  const flashKb = r.varint();
  const mac = Array.from(r.raw(6), hex2).join(":");
  const chipId = r.str();
  const resetReason = r.u8();
  const idf = r.str();
  const sampleHz = r.u8();
  const hostname = ver >= 2 ? r.str() : null;
  const detail = ver >= 3 ? readInfoDetail(r, ver) : null;
  if (r.off !== bytes.length - 2) throw new Error(`INFO trailing bytes off=${r.off} len=${bytes.length}`);
  return {
    kind: "info", version: ver, bootId, model, fw, hw, chip,
    chipRev: `v${Math.floor(chipRevRaw / 100)}.${chipRevRaw % 100}`,
    cores, cpuMhz, flashKb, mac, chipId, resetReason, idf, sampleHz, hostname, detail,
  };
}

export function decodeFrame(bytes) {
  const typeByte = bytes[0];
  if (typeByte === 0x32) return decodeInfo(bytes);   // '2'
  if (typeByte === 0x31) return decodeStatus(bytes); // '1'
  if (typeByte === 0x30) return decodeData(bytes);   // '0'
  throw new Error(`unknown frame type byte 0x${typeByte.toString(16)} (len=${bytes.length})`);
}

// Live intensity bucket (dashboard Fa())
export function intensityBucket(v) {
  if (v == null) return null;
  return v < 0.5 ? "0" : v < 1.5 ? "1" : v < 2.5 ? "2" : v < 3.5 ? "3" : v < 4.5 ? "4" : v < 5 ? "5-" : v < 5.5 ? "5+" : v < 6 ? "6-" : v < 6.5 ? "6+" : "7";
}

// ---- Redaction (opt-out via --no-redact / ES_NET_REDACT=0 in server.mjs) ----
export function maskMac(v) {
  if (!v || typeof v !== "string") return v;
  const parts = v.split(":");
  if (parts.length !== 6) return "***";
  return `${parts[0]}:${parts[1]}:**:**:**:${parts[5]}`;
}
export function maskIp(v) {
  if (!v || typeof v !== "string") return v;
  const parts = v.split(".");
  if (parts.length !== 4) return "***";
  return `${parts[0]}.${parts[1]}.x.x`;
}
export function maskId(v) {
  if (!v || typeof v !== "string") return v;
  return v.length <= 4 ? "***" : `${v.slice(0, 2)}***${v.slice(-2)}`;
}
export function redact(obj) {
  if (!obj || typeof obj !== "object") return obj;
  const c = Array.isArray(obj) ? [...obj] : { ...obj };
  if (c.mac !== undefined) c.mac = maskMac(c.mac);
  if (c.bssid !== undefined) c.bssid = maskMac(c.bssid);
  if (c.ssid !== undefined) c.ssid = "***";
  if (c.ip !== undefined) c.ip = maskIp(c.ip);
  if (c.gateway !== undefined) c.gateway = maskIp(c.gateway);
  if (c.netmask !== undefined) c.netmask = maskIp(c.netmask);
  if (c.dns !== undefined) c.dns = maskIp(c.dns);
  if (c.hostname !== undefined && c.hostname != null) c.hostname = "***";
  if (c.chipId !== undefined) c.chipId = maskId(c.chipId);
  if (c.bootId !== undefined) c.bootId = maskId(c.bootId);
  if (c.elfSha !== undefined) c.elfSha = maskId(c.elfSha);
  if (c.detail && typeof c.detail === "object") {
    c.detail = redact(c.detail);
    if (c.detail.otherApp && typeof c.detail.otherApp === "object") {
      c.detail.otherApp = { ...c.detail.otherApp, elfSha: maskId(c.detail.otherApp.elfSha) };
    }
    // v4 crash record: mask the failing image hash like other elf hashes. The
    // assert text, PC and backtrace are kept: they describe the fault, not the user.
    if (c.detail.crash && typeof c.detail.crash === "object") {
      c.detail.crash = { ...c.detail.crash, elfSha: maskId(c.detail.crash.elfSha) };
    }
  }
  if (c.wifi && typeof c.wifi === "object") c.wifi = redact(c.wifi);
  if (c.net && typeof c.net === "object") c.net = redact(c.net);
  return c;
}
