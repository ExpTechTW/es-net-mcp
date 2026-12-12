# ES-Net MCP Server

透過 `http://es-net.local/events`（SSE，mDNS 主要）拿資料的 MCP 工具；mDNS 不通時用 `--ip` / `ES_NET_IP` 帶 IP 直連備援。零依賴，Node.js >= 18 即可。支援三種跑法：`node`、`npx`、安裝後 `es-net-mcp` 指令。

> 本專案已脫敏：不含任何真實區網 IP、使用者路徑、MAC/SSID/hostname。範例一律用佔位符。

## 執行（三種跑法）

```bash
# 1) node（在地目錄）
node server.mjs --ip <DEVICE_IP>

# 2) npx（已發佈到 npm 時免安裝；或用在地目錄）
npx -y es-net-mcp --ip <DEVICE_IP>
npx -y --prefix <PATH_TO_ES_NET_MCP> es-net-mcp --ip <DEVICE_IP>   # 本專案在地跑

# 3) 安裝後指令（npm i -g es-net-mcp 之後）
es-net-mcp --ip <DEVICE_IP>
```

`--help` / `--version` 可用（輸出到 stderr，不污染 stdio JSON-RPC）。

## 連線（主要 mDNS / 備援 IP）

預設順序：`http://es-net.local/events`（主要）。給了 `--ip` 或 `ES_NET_IP` 時，該 IP URL 排第一、`.local` 為備援。

```bash
node server.mjs                                  # es-net.local (mDNS)
node server.mjs --ip <DEVICE_IP>                 # IP 直連優先，.local 備援
node server.mjs --url http://<DEVICE_IP>/events  # 或只給 base，自動補 /events
ES_NET_URL=http://<DEVICE_IP>/events node server.mjs
ES_NET_IP=<DEVICE_IP> node server.mjs
```

`get_connection_status` 回傳 `primary` / `urls` / `activeUrl` / `fallback`（脫敏開時 IP 會遮罩）。

> 注意：Windows 若 DNS 指向公用解析器（如 1.1.1.1），`.local` 解析不到，會改走 IP（需帶 `--ip`/`ES_NET_IP`）；要讓 mDNS 生效需允許本機 mDNS 解析。

## 脫敏（redact）

工具輸出**預設遮罩（redact）**下列欄位：`mac`、`wifi.bssid`、`wifi.ssid`、`wifi.ip`、`net.gateway/netmask/dns`、`hostname`、`chipId`、`bootId`、`elfSha`（含 `detail.otherApp.elfSha`），以及連線狀態裡的 URL 主機名。

環境變數 `ES_NET_REDACT` 控制是否脫敏 — 它就是上面的預設值，**不設也是開**：

| 值 | 意義 |
|---|---|
| `1` / `true` | 脫敏開（預設，不設也是這個行為） |
| `0` / `false` / `off` / `no` | 脫敏關，輸出原始 MAC/SSID/IP/hostname 等 |

```bash
node server.mjs                       # 脫敏開 = ES_NET_REDACT=1 (預設)
node server.mjs --no-redact           # 脫敏關（與 ES_NET_REDACT=0 相同）
ES_NET_REDACT=0 node server.mjs       # 脫敏關
```

## 協定摘要（官方儀表板 JS 移植）

`GET /events` 回 `text/event-stream`，三種事件：

| event | 首 byte | 內容 |
|---|---|---|
| `info` | `0x32` `'2'` | 裝置資訊：model / fw / chip / MAC / hostname / partitions / RAM / NVS / flash |
| `status` | `0x31` `'1'` | 狀態：uptime / heap / CPU / WiFi / servers / sensor / time / power / FreeRTOS tasks；v2 加 heapDetail + net，v3 再加 gravity 向量與 leveled 旗標 |
| (預設 `message`, 帶 `id:`) | `0x30` `'0'` | 加速度資料：Exp-Golomb bitstream，x/y/z 三軸，值 = int / 100，尾端可選 `intensity` (i8/10) 與 `a`/PGA (u24/1000) |

每幀：`data:` 為 base64，解開後尾 2 bytes 是 CRC-16 (poly 0x1021，init 0xFFFF)。Payload 用 LEB128 varint / zigzag `svar` / 長度前綴字串。解碼器見 [`decode.mjs`](./decode.mjs)（含 `redact()`）。

## 工具

| 工具 | 說明 |
|---|---|
| `get_device_info` | 裝置資訊（快取，`waitMs` 可等第一幀；MAC/hostname/chipId/bootId/sha 預設遮罩） |
| `get_device_status` | 最新狀態：heap/CPU/WiFi/RSSI/sensor/time/power/tasks（SSID/BSSID/IP 預設遮罩） |
| `get_latest_samples` | 最新一幀 x/y/z + summary（last sample、max \|v\|、intensity bucket） |
| `get_sample_window` | 近 `windowMs` 聚合：幀數、樣本數、max intensity/a/vector；可選 `includeSeries` 拉序列 |
| `stream_samples` | 即時等下 N 幀（地震當下抓波形用） |
| `get_connection_status` | SSE 連線狀態、錯誤、幀計數（URL/bootId 預設遮罩） |
| `get_dashboard` | **官網儀表板全部指標一次帶走**：頂部狀態、六個指標磚、波形 RMS/峰值、震度歷史、網路（auth/PHY/TX power/斷線原因）、系統（heap 細項/任務）、感測器與時間（傾斜/時鐘漂移/延遲）、電源與串流計數 |

## 接入 MCP client

npx（已發佈）或在地 `--prefix`，見 [`mcp-config.json`](./mcp-config.json)。在地目錄速寫：

```json
{
  "mcpServers": {
    "es-net": {
      "command": "npx",
      "args": ["-y", "es-net-mcp", "--ip", "<DEVICE_IP>"],
      "env": { "ES_NET_IP": "<DEVICE_IP>" }
    }
  }
}
```

不用 npx 時，`command` 改 `node`、`args` 改 `["<PATH_TO_ES_NET_MCP>/server.mjs", "--ip", "<DEVICE_IP>"]` 亦可。

## 檔案

- [`server.mjs`](./server.mjs) — MCP JSON-RPC over stdio + SSE 客戶端（mDNS 主要 / IP 備援、預設脫敏、`bin` 進入點、history ring buffer 2000 幀）
- [`package.json`](./package.json) — `bin` + `files` 白名單，`npx -y es-net-mcp` 與安裝指令皆由此設定
- [`decode.mjs`](./decode.mjs) — info/status/data 二進位封包解碼器（含 CRC、Exp-Golomb、`redact()`；status v1/v2/v3）
- [`dashboard.mjs`](./dashboard.mjs) — 官網儀表板指標：RSSI 等級、傾斜角、auth/PHY/斷線原因標籤、RMS/峰值、震度歷史、串流統計
- [`test-decode.mjs`](./test-decode.mjs) — 離線合成樣本驗證解碼器（含 v3）+ 儀表板指標 + 脫敏（樣本為合成資料，非實機擷取）
