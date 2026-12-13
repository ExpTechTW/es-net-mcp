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

## 環境變數（完整清單）

所有設定都能用環境變數給，**CLI 旗標優先於環境變數**。共 8 個：

| 環境變數 | 對應旗標 | 預設 | 說明 |
|---|---|---|---|
| `ES_NET_URL` | `--url <URL>` | — | 主要 SSE URL；只給 base（`http://<IP>/`）會自動補 `/events` |
| `ES_PRO_URL` | — | — | `ES_NET_URL` 的舊別名（已棄用，仍相容） |
| `ES_NET_IP` | `--ip <IP>` | — | 直連裝置 IP／host，排序在 `.local` 之前（Windows 解析不到 mDNS 時用） |
| `ES_NET_FALLBACK_IP` | — | 無 | `.local` 與主要 URL 都失敗後的最後備援 IP |
| `ES_NET_REDACT` | `--redact` / `--no-redact` | `true` | 輸出脫敏；`0`/`false`/`off`/`no` 關閉 |
| `ES_NET_DB` | `--db <FILE>` | 平台預設路徑 | SQLite 歷史檔路徑；設 `off` 等同 `--no-db` |
| `ES_NET_DB_RETENTION_DAYS` | `--db-retention-days <n>` | `7` | 保留天數；`0` = 永久保留 |
| `ES_NET_DB_IDENTITY` | `--db-identity` / `--no-db-identity` | 關 | opt-in 身分欄位（SSID/BSSID/IP/gateway/DNS/hostname/chipId…） |

### 連線 URL 的優先順序

1. `--url` → `ES_NET_URL` → `ES_PRO_URL`
2. `--ip` / `--host` → `ES_NET_IP`
3. `http://es-net.local/events`（mDNS）
4. `ES_NET_FALLBACK_IP`

重複的 URL 會自動去重；`get_connection_status` 會回報實際使用的 `activeUrl`。

### 布林值的寫法

`ES_NET_REDACT` 與 `ES_NET_DB_IDENTITY` 都接受：`1` / `true` / `yes` / `on` 視為開；`0` / `false` / `no` / `off` 視為關；空字串等於未設定（用預設）。

### 範例

```bash
# bash / zsh
ES_NET_IP=192.168.50.10 ES_NET_DB_RETENTION_DAYS=30 node server.mjs
ES_NET_REDACT=0 ES_NET_DB_IDENTITY=1 node server.mjs
ES_NET_DB=off node server.mjs                      # 不落地
```

```powershell
# PowerShell
$env:ES_NET_IP = "192.168.50.10"
$env:ES_NET_DB_RETENTION_DAYS = 30
node server.mjs

$env:ES_NET_REDACT = 0
$env:ES_NET_DB_IDENTITY = 1
node server.mjs
```

> `USERPROFILE`（Windows）/ `HOME`（macOS、Linux）只用來推算預設資料庫路徑，不是本專案的設定項。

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
| `query_history` | 查本地 SQLite 歷史（重啟不消失）：時間區間內的每幀 intensity/PGA/RMS/峰值，可選帶原始 x/y/z 波形 |
| `export_history` | 把歷史匯出成 CSV 或 JSONL 檔（回傳 `path`/`rows`/`bytes`） |
| `get_db_stats` | 資料庫狀態：引擎、檔案路徑與大小、幀數、首/末幀時間、狀態列數、保留天數 |
| `get_identity` | 讀 opt-in 的身分紀錄（SSID/BSSID/IP/gateway/DNS/hostname/chipId…）；未開啟時回報如何啟用 |

## 本地微型資料庫（SQLite）

收到的每一幀 DATA 會落一列到單一 SQLite 檔（`node:sqlite` 內建模組，零 npm 依賴），STATUS 每分鐘一列。記憶體 ring buffer（2000 幀）只保留近期資料，資料庫則用來事後回查／匯出。

| 項目 | 預設 |
|---|---|
| 檔案路徑 | Windows `%LOCALAPPDATA%\es-net-mcp\data.db`；macOS `~/Library/Application Support/es-net-mcp/data.db`；Linux `~/.local/share/es-net-mcp/data.db` |
| 保留天數 | 7 天（啟動與每小時自動清理；`0` = 永久保留） |
| 每幀內容 | `ts`/`recv_at`/`frame_id`/`n`/`intensity`/`a`/`pga`/三軸 RMS 與峰值/感測器旗標，波形以 float32 交錯打包成 BLOB（每樣本 12 bytes，50 Hz 約 6 MB/小時含索引） |

```bash
node server.mjs --db ./history.db              # 自訂檔案
node server.mjs --db-retention-days 30         # 保留 30 天
node server.mjs --no-db                        # 關閉持久化（純即時）
ES_NET_DB=off ES_NET_DB_RETENTION_DAYS=0 node server.mjs
```

> `node:sqlite` 需要 Node >= 22.5（Node 23.4 起免 `--experimental-sqlite`）。在較舊的 Node 上伺服器照常運作，只是資料庫停用，`get_db_stats` 會回報原因。

資料表：`frames`（每幀一列，含 `wav` BLOB）、`status_log`（每分鐘一列 heap/CPU/WiFi/電源）、`meta`。採 WAL 模式，寫入以每 64 幀或 500 ms 批次交易。

### 身分欄位：預設不存，要存請自己開

`status_log` 刻意只留數值（heap/RSSI/CPU/電源/任務數）。SSID、BSSID、IP、gateway、netmask、DNS、auth、PHY、TX power、斷線原因、hostname、chipId、model、fw 這些**識別資訊預設完全不落地**，即使 `--no-redact` 也一樣。

要留存才加 `--db-identity`（或 `ES_NET_DB_IDENTITY=1`），此時每分鐘寫一列到 `net_log` 表：

```bash
node server.mjs --ip <DEVICE_IP> --db-identity              # 連同識別資訊一起存
node server.mjs --ip <DEVICE_IP> --db-identity --no-redact # 存原始值
node server.mjs --ip <DEVICE_IP> --no-db-identity          # 明確關閉（預設值）
```

`net_log` 只在有 `--db-identity` 時才會被查詢與清理；`get_identity` 讀取最後一列，且**仍受脫敏控制**（脫敏開時 SSID 為 `***`、IP 為 `192.168.x.x`）。要匯出完整識別紀錄請自行用 sqlite 工具讀 `net_log`。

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
- [`db.mjs`](./db.mjs) — 本地 SQLite 歷史（`node:sqlite`）：建表/批次寫入/查詢/匯出/保留期清理，模組缺失時自動降級為停用
- [`test-decode.mjs`](./test-decode.mjs) — 離線合成樣本驗證解碼器（含 v3）+ 儀表板指標 + 脫敏（樣本為合成資料，非實機擷取）
- [`test-db.mjs`](./test-db.mjs) — 資料庫測試：寫入/查詢/篩選/波形還原/匯出/重開後仍在
