// Dashboard metrics: the same derived indicators the official device web UI
// (https://es-dashboard.exptech.dev) shows, assembled from decoded info/status/data frames.
// Label tables and formulas are ported from that dashboard bundle.

// ---- label tables (from dashboard) ----
export const AUTH_LABELS = [
  "開放（無加密）", "WEP", "WPA-PSK", "WPA2-PSK", "WPA/WPA2-PSK", "WPA2-Enterprise",
  "WPA3-SAE", "WPA2/WPA3-PSK", "WAPI-PSK", "OWE", "WPA3-Enterprise 192-bit", "WPA3-SAE（H2E）",
];
export const PHY_BITS = ["802.11b", "802.11g", "802.11n", "LR", "802.11ax"];
export const TRANSPORT_LABELS = ["離線", "WebSocket", "UDP"];
export const TASK_STATE_LABELS = ["執行中", "就緒", "等待", "暫停", "已刪除", "無效"];
export const DISCONNECT_REASONS = {
  1: "未指明", 2: "認證過期", 3: "AP 要求離開", 4: "閒置太久被中斷", 5: "AP 連線數已滿",
  6: "未認證就送資料", 7: "未連結就送資料", 8: "裝置主動離開", 15: "四次交握逾時（密碼可能錯）",
  16: "群組金鑰更新逾時", 23: "802.1X 認證失敗", 200: "收不到 AP 的 beacon", 201: "找不到 AP",
  202: "認證失敗", 203: "連結失敗", 204: "交握逾時（密碼可能錯）", 205: "連線失敗",
  206: "AP 時間戳重置", 207: "漫遊", 208: "AP 要求稍後重試太久", 209: "SA Query 逾時",
  210: "找不到相容加密方式的 AP", 211: "AP 加密方式低於門檻", 212: "AP 訊號低於門檻",
};
const DIRS = ["北", "東北", "東", "東南", "南", "西南", "西", "西北"];
const TILT_WARN_DEG = 5;

export const authLabel = (v) => AUTH_LABELS[v] ?? `未知（${v}）`;
export const phyLabel = (e) => PHY_BITS.filter((_, n) => e & (1 << n)).join(" / ") || "—";
export const transportLabel = (v) => TRANSPORT_LABELS[v] ?? `未知（${v}）`;
export const taskStateLabel = (v) => TASK_STATE_LABELS[v] ?? `未知（${v}）`;
export const reasonLabel = (v) => (v === 0 ? "—" : `${DISCONNECT_REASONS[v] ?? "其他"}（${v}）`);

// RSSI quality (dashboard sa()): >=-55 極佳, >=-67 良好, >=-75 普通, else 微弱
export function rssiLevel(rssi) {
  if (rssi == null) return { label: "—", bars: 0 };
  if (rssi >= -55) return { label: "極佳", bars: 4 };
  if (rssi >= -67) return { label: "良好", bars: 3 };
  if (rssi >= -75) return { label: "普通", bars: 2 };
  return { label: "微弱", bars: 1 };
}

// Tilt from the gravity vector (dashboard va()): angle off the g axis + which side is low.
export function tiltFromGravity(g) {
  if (!g || g.length !== 3) return null;
  const [x, y, z] = g;
  const deg = (Math.atan2(Math.hypot(x, y), z) * 180) / Math.PI;
  const lowSide = (((Math.atan2(-x, -y) * 180) / Math.PI) + 360) % 360;
  return { deg, lowSide, dir: DIRS[Math.round(lowSide / 45) % 8] };
}

function rms(arr) {
  if (!arr || !arr.length) return null;
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
  return Math.sqrt(s / arr.length);
}
function peak(arr) {
  if (!arr || !arr.length) return null;
  let m = 0;
  for (let i = 0; i < arr.length; i++) {
    const a = Math.abs(arr[i]);
    if (a > m) m = a;
  }
  return m;
}
const round = (v, d = 3) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

function fmtUptime(s) {
  if (s == null) return null;
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const parts = [];
  if (d) parts.push(`${d} 天`);
  if (h) parts.push(`${h} 小時`);
  if (m) parts.push(`${m} 分`);
  parts.push(`${sec} 秒`);
  return parts.join(" ");
}

// Axis RMS/peak over the frames received within windowMs (dashboard 即時波形 header).
// The dashboard prints these with toFixed(3), so keep three decimals here too.
export function waveStats(frames, windowMs, now = Date.now()) {
  const cutoff = now - windowMs;
  const xs = [], ys = [], zs = [];
  for (const f of frames) {
    if (!f.receivedAt || f.receivedAt < cutoff) continue;
    for (let i = 0; i < f.x.length; i++) { xs.push(f.x[i]); ys.push(f.y[i]); zs.push(f.z[i]); }
  }
  const fixed3 = (v) => (v == null ? null : Number(v.toFixed(3)));
  const mk = (a) => ({ rms: fixed3(rms(a)), peak: fixed3(peak(a)), rmsText: rms(a)?.toFixed(3) ?? null, peakText: peak(a)?.toFixed(3) ?? null });
  return { samples: xs.length, x: mk(xs), y: mk(ys), z: mk(zs) };
}

// Intensity history ring for the 計測震度歷史 chart (one point per data frame).
export function intensityHistory(frames, windowMs, now = Date.now()) {
  const cutoff = now - windowMs;
  const pts = [];
  for (const f of frames) {
    if (!f.receivedAt || f.receivedAt < cutoff) continue;
    pts.push({ ts: f.ts, t: f.receivedAt, intensity: f.intensity, bucket: f.intensity == null ? null : bucketOf(f.intensity), a: f.a });
  }
  return pts;
}
function bucketOf(v) {
  if (v == null) return null;
  return v < 0.5 ? "0" : v < 1.5 ? "1" : v < 2.5 ? "2" : v < 3.5 ? "3" : v < 4.5 ? "4" : v < 5 ? "5-" : v < 5.5 ? "5+" : v < 6 ? "6-" : v < 6.5 ? "6+" : "7";
}

// Peak values over the last windowMs (dashboard tiles: 10 分鐘最大 / 30 分鐘).
export function peakStats(frames, windowMs, now = Date.now()) {
  const cutoff = now - windowMs;
  let maxIntensity = null, maxA = null, frames_ = 0;
  for (const f of frames) {
    if (!f.receivedAt || f.receivedAt < cutoff) continue;
    frames_++;
    if (f.intensity != null) maxIntensity = maxIntensity == null ? f.intensity : Math.max(maxIntensity, f.intensity);
    if (f.a != null) maxA = maxA == null ? f.a : Math.max(maxA, f.a);
  }
  return { windowMs, frames: frames_, maxIntensity, maxIntensityBucket: bucketOf(maxIntensity), maxPgaGal: maxA };
}

// Stream counters shown in 電源與串流 panel.
export function streamStats({ counts, stream, status, latestDataAt, now = Date.now() }) {
  const s = status?.servers ?? [];
  const primary = s.find((x) => x.transport === 1) ?? s[0] ?? null;
  const secondary = s.length > 1 ? s[1] : null;
  const tx = primary ? primary.tx : null;
  const ack = primary ? primary.ack : null;
  return {
    dataFramesReceived: counts?.data ?? null,
    decodeErrors: counts?.errors ?? null,
    reconnects: stream?.reconnects ?? null,
    wsDropped: status?.wsDropped ?? null,
    sseClients: status?.sseClients ?? null,
    usbV3: status?.usbV3 ?? null,
    tx, ack,
    retransmitGap: tx != null && ack != null ? Math.max(0, tx - ack) : null,
    lossPct: primary ? primary.lossPct : null,
    rttMs: primary ? primary.rttMs : null,
    transport: primary ? transportLabel(primary.transport) : null,
    transport2: secondary ? transportLabel(secondary.transport) : null,
    bytesPerSec: stream?.bytesPerSec ?? null,
    dataAgeMs: latestDataAt ? now - latestDataAt : null,
  };
}

// ---- full dashboard assembly ----
export function buildDashboard({ info, status, statusAt, frames, latestData, latestDataAt, counts, stream, now = Date.now() }) {
  const st = status ?? null;
  const heapUsedPct = st && st.heap.total ? round((1 - st.heap.free / st.heap.total) * 100, 1) : null;
  const tilt = st?.level?.gravity ? tiltFromGravity(st.level.gravity) : null;
  const tiltTone = tilt && st.level.leveled ? (tilt.deg > TILT_WARN_DEG ? "warn" : "ok") : tilt ? "bad" : null;

  const out = {
    // 頂部狀態列
    header: {
      model: info?.model ?? null,
      firmware: info?.fw ?? null,
      build: info?.detail?.build ?? null,
      chip: info?.chip ?? null,
      chipId: info?.chipId ?? null,
      mac: info?.mac ?? null,
      hostname: info?.hostname ?? null,
      bootId: info?.bootId ?? null,
      resetReason: info?.resetReason ?? null,
      sampleHz: info?.sampleHz ?? null,
      uptimeS: st?.uptimeS ?? null,
      uptimeText: fmtUptime(st?.uptimeS ?? null),
      deviceTime: st?.unixIso ?? null,
      latencyMs: latestDataAt ? now - latestDataAt : null,
      statusAgeMs: statusAt ? now - statusAt : null,
      redactedNote: "欄位值若為 *** 表示已脫敏（--no-redact 可關閉）",
    },

    // 上方六個指標磚
    tiles: {
      intensity: latestData?.intensity ?? null,
      intensityBucket: bucketOf(latestData?.intensity ?? null),
      intensityMax10m: peakStats(frames, 10 * 60_000, now).maxIntensity,
      pgaGal: round(latestData?.a ?? null, 3),
      pgaMax10m: round(peakStats(frames, 10 * 60_000, now).maxPgaGal, 3),
      rssi: st?.wifi?.rssi ?? null,
      rssiLevel: rssiLevel(st?.wifi?.rssi ?? null),
      ssid: st?.wifi?.ssid ?? null,
      channel: st?.wifi?.channel ?? null,
      heapFreeKb: st ? round(st.heap.free / 1024, 1) : null,
      heapMinKb: st ? round(st.heap.min / 1024, 1) : null,
      heapUsedPct,
      cpuPct: st?.cpu ?? null,
      uptimeS: st?.uptimeS ?? null,
      uptimeText: fmtUptime(st?.uptimeS ?? null),
    },

    // 即時波形（30/60/120 秒，這裡給 30 秒 + 可指定）
    waveform: {
      windowMs: 30_000,
      ...waveStats(frames, 30_000, now),
      window_120s: waveStats(frames, 120_000, now),
    },

    // 計測震度歷史
    intensityHistory: intensityHistory(frames, 10 * 60_000, now),

    // 網路
    network: st
      ? {
        connected: st.wifi.state === 1,
        state: st.wifi.state,
        ssid: st.wifi.ssid,
        rssi: st.wifi.rssi,
        rssiLevel: rssiLevel(st.wifi.rssi),
        channel: st.wifi.channel,
        bssid: st.wifi.bssid,
        ip: st.wifi.ip,
        gateway: st.net?.gateway ?? null,
        netmask: st.net?.netmask ?? null,
        dns: st.net?.dns ?? null,
        auth: st.net ? authLabel(st.net.auth) : null,
        phy: st.net ? phyLabel(st.net.phy) : null,
        txPowerDbm: st.net?.txPowerDbm ?? null,
        disconnects: st.net?.disconnects ?? null,
        lastReason: st.net ? reasonLabel(st.net.lastReason) : null,
      }
      : null,

    // 系統
    system: st
      ? {
        heap: { free: st.heap.free, min: st.heap.min, largest: st.heap.largest, total: st.heap.total, usedPct: heapUsedPct },
        heapDetail: st.heapDetail,
        cpu: st.cpu,
        cpuTask: st.tasks.map((t) => ({ name: t.name, core: t.core, state: taskStateLabel(t.state), prio: t.prio, stackFree: t.stackFree, cpuPct: t.cpuPct })),
        uptimeS: st.uptimeS,
        uptimeText: fmtUptime(st.uptimeS),
      }
      : null,

    // 感測器與時間
    sensorAndTime: st
      ? {
        accelerometer: { online: st.sensor.online, error: st.sensor.error, intensityReady: st.sensor.intensityReady },
        sampleHz: info?.sampleHz ?? null,
        tilt: tilt
          ? {
            deg: round(tilt.deg, 1),
            direction: tilt.dir,
            text: `${round(tilt.deg, 1)}° · ${round(tilt.deg, 1) >= 0.5 ? `${tilt.dir}側較低` : "水平"}`,
            gravity: st.level.gravity,
            leveled: st.level.leveled,
            tone: tiltTone,
            note: st.level.leveled
              ? tilt.deg > TILT_WARN_DEG ? "傾斜較大，請確認有放穩（資料已自動轉正）" : "資料已自動轉正 · 方向以裝置 Y 軸朝北計"
              : "側放或倒放，資料沒有轉正，請平放",
          }
          : null,
        intensityBuffer: { fillS: st.sensor.fillS, targetS: st.sensor.fillS, ready: st.sensor.intensityReady },
        clock: { valid: st.time.valid, lastSyncAgeS: st.time.lastSyncAgeS, driftPpm: st.time.driftPpm },
        dataLatencyMs: latestDataAt ? now - latestDataAt : null,
      }
      : null,

    // 電源與串流
    power: st ? { vin: st.power.vin, iin: st.power.iin, watts: round(st.power.vin * st.power.iin, 3) } : null,
    stream: streamStats({ counts, stream, status: st, latestDataAt, now }),
  };
  return out;
}
