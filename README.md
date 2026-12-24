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

所有設定都能用環境變數給，**CLI 旗標優先於環境變數，環境變數優先於 `--config` 檔**。主要項目如下（FDSN 相關變數另見 [FDSN 服務](#fdsn-服務fdsnws)）：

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
| `ES_NET_CONFIG` | `--config <FILE>` | — | JSON 設定檔；優先序為 CLI > 環境變數 > 設定檔 |
| `ES_NET_HISTORY_CAP` | `--history-cap <n>` | `3600` | 即時波形暫存的幀數上限。每秒 2 幀時可保留 30 分鐘，另按接收時間淘汰超過 30 分鐘的資料 |
| `ES_NET_STALL_MS` | `--stall-ms <n>` | `20000` | 已連線但這麼久沒有新資料就重新連線（最小 `1000`） |
| `ES_NET_ANALYSIS_WORKERS` | `--analysis-workers <n>` | `2` | 可同時執行的分析讀取槽數（1–8）；每個槽有獨立的唯讀 SQLite 連線 |
| `ES_NET_ANALYSIS_TIMEOUT_MS` | `--analysis-timeout-ms <n>` | `60000` | 單次分析超過這個毫秒數就回報錯誤並回收執行緒，而不是讓呼叫端無限等待 |
| `ES_NET_MCP_PORT` | `--mcp-port <n>` | `0`（關） | 在 `127.0.0.1:<n>` 上提供 MCP JSON-RPC，供 attach 模式連線；daemon 用 |
| `ES_NET_ATTACH` | `--attach <url>` | — | 只做 stdio↔HTTP 轉發，不錄影、不開 DB、不開 FDSN |
| `ES_NET_LOG_TS` | `--log-ts` / `--no-log-ts` | `1`（開） | 每行 stderr 加上本地時間戳（`YYYY-MM-DD HH:mm:ss.mmm`）；常駐 daemon 寫 log 檔時特別有用 |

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
| `info` | `0x32` `'2'` | 裝置資訊：model / fw / chip / MAC / hostname / partitions / RAM / NVS / flash；v4 再加 `detail.crash`（最後一次 panic/assert：task / pc / cause / vaddr / elfSha / reason / backtrace / truncated） |
| `status` | `0x31` `'1'` | 狀態：uptime / heap / CPU / WiFi / servers / sensor / time / power / FreeRTOS tasks；v2 加 heapDetail + net，v3 再加 gravity 向量與 leveled 旗標，v4 再加 `health`（tempC / sampleHz / missed / i2cErrors / `oled{running,lit,awakeS,busClears,initFails,txErrors}`），v5 再為每個 task 補上 `stackSize`，v6 最後補上 OLED 清醒秒數 `oled.awakeS` |
| (預設 `message`, 帶 `id:`) | `0x30` `'0'` | 加速度資料：Exp-Golomb bitstream，x/y/z 三軸，值 = int / 100，尾端可選 `intensity` (i8/10) 與 `a`/PGA (u24/1000) |

版本上限為 `info` 1–4、`status` 1–6。2026-12-13 的 ES-Pro 實機先送出 STATUS v5，稍後開始送出 v6。2026-12-14 再驗證韌體 `26w50h` 與[官方儀表板](https://es-dashboard.exptech.dev/assets/index-CMmxBiJd.js)，實機送出 INFO v4、STATUS v6 和 DATA。

`status` v4 的 `health` 與 v5/v6 的追加欄位位置很關鍵：

- `health` 夾在 `level` 與 task 列表**之間**
- v5 的 `stackSize` 是整份 task 列表**之後**才逐項依序讀取（不是每個 task 內跟著讀）
- v6 的 `awakeS` 是 v5 那串之後的**最後一個欄位**（CRC 之前），而且**一律要讀掉**——沒有 OLED 的裝置仍會送這些位元組，只是不寫進 `health.oled`；漏讀會讓整幀位移並在尾端長度檢查失敗

順序錯了整幀就會位移，這也是 [`test-decode.mjs`](./test-decode.mjs) 除了正常路徑外還特地測「v6 但沒有 OLED」的原因。

每幀：`data:` 為 base64，解開後尾 2 bytes 是 CRC-16 (poly 0x1021，init 0xFFFF)。Payload 用 LEB128 varint / zigzag `svar` / 長度前綴字串。解碼器見 [`decode.mjs`](./decode.mjs)（含 `redact()`）。

### 裝置的其他 HTTP 端點

ES-Pro 韌體 `26w50h` 實測端點：

| 路徑 | 回應 |
|---|---|
| `/` | 入口頁，載入官方的 `device.js` 儀表板，並用 `meta[name="esnet-device"]` 標記目前是裝置頁面 |
| `/events` | SSE 串流（上表三種幀），支援續傳，見下一節 |
| `/settings` | `GET` 回傳 OLED 與蜂鳴器設定。官方儀表板另使用 `POST` 儲存設定 |
| `/devices` | `GET` 回傳 `self`、`owner` 和 `devices`，供儀表板的裝置選單使用 |

兩個 JSON 端點皆帶 `Cache-Control: no-store` 與 `Access-Control-Allow-Origin: *`。`/events` 實測可同時建立至少三條連線。官方儀表板收到 HTTP 503 時會提示關閉其他分頁。

`/settings` 目前回傳（實機 `ES-Pro`）：

```json
{"has_oled":true,"has_buzzer":true,"oled_sleep":false,"oled_awake_s":0,"buzz1":2,"buzz2":4}
```

`oled_awake_s` 與 status v6 的 `health.oled.awakeS` 都表示 OLED 清醒剩餘秒數。儀表板優先使用串流提供的值。

欄位語意（取自官方儀表板設定頁文案）：

- `has_oled`／`has_buzzer`：這台硬體有沒有螢幕／蜂鳴器
- `oled_sleep`：啟用後，偵測到晃動時亮屏 60 秒，再次晃動會重新計時。開機或剛啟用休眠時也會先亮 60 秒
- `oled_awake_s`：目前這次亮屏的剩餘秒數（休眠關閉時為 0）
- `buzz1`／`buzz2`：警報震度等級，狀態一響 3 聲短音、狀態二響 5 聲長音；兩個都開時狀態二必須高於狀態一，設 0 等於關閉

官方儀表板的「儲存」按鈕送出以下請求：

```
POST /settings
X-ES-Settings: 1
Content-Type: application/x-www-form-urlencoded

oled_sleep=1&buzz1=2&buzz2=4
```

儀表板依硬體能力送出 `oled_sleep` 或 `buzz1`／`buzz2`。本專案以 [`get_device_settings`](#工具) 讀取、[`set_device_settings`](#工具) 寫入這個端點；寫入前會先讀一次，只送這台硬體有的欄位，並在 `buzz1`、`buzz2` 都大於 0 時要求 `buzz2` 高於 `buzz1`（與官方前端相同的規則）。實機 `ES-Pro`（fw `26w50h`）已驗證 `POST` 會被接受。

`/devices` 回傳範例：

```json
{"self":"123ABCD","owner":"123ABCD","devices":[{"id":"123ABCD","model":"ES-Pro","ip":"192.0.2.10","web":true}]}
```

官方儀表板讀取 `devices` 陣列，每筆包含 `id`、`model`、`ip` 和 `web`。`id` 為 7 碼十六進位，可組成主機名 `es-<id>.local`。實測清單有一筆，`self` 與 `owner` 都指向該裝置。

### SSE 續傳

`id:` 是十進位遞增序號。下列為串流開頭的兩行註解範例：

```
: boot 0123abcd
: replay -
```

- `: boot <bootId>`：開機識別碼。換了 boot id 就代表裝置重開過，續傳狀態要重置
- `: replay <from>-<to>`：這台裝置手上有的缺漏區間；`-` 表示沒有缺漏。帶 `?last=<id>` 連線時，裝置會先補送缺漏的幀再繼續

實測 `?last=14498` 回傳 `: replay 14499-14502`，補送這四幀後銜接即時資料。官方 client 據此統計補回、遺漏、重複及解碼失敗的幀。

獨立的 [SSE 接收執行緒](./sse-worker.mjs) 負責讀取、接收時間戳、解碼、去重、停滯偵測與重連。收到 `: boot` 就把游標綁到該開機識別碼，換了 boot 就重置。收到 `: replay <from>-<to>` 就記下裝置這次補送的範圍。重連時若同一端點已有游標，會自動帶上 `?last=<最後收到的 id>`，裝置先補送缺漏再銜接即時資料。曾經收到過資料的端點會優先重連，沒有資料才換備援位址。

去重鍵是 `boot|ts|frameId`，加上開機識別碼後，新開機重用相同 id 與時間戳的幀不會被誤刪。`get_connection_status` 的 `resume` 回報續傳狀況：`requests`（帶 `last` 的連線次數）、`recoveredFrames`（落在裝置補送範圍內、且是第一次收到的幀）、`skippedIds`（相鄰 id 之間沒收到的數量）、`bootChanges`、`requestedAfter`、`advertisedRange` 與 `lastFrameId`。

### 缺幀診斷

先查 `get_connection_status`。`resume.skippedIds` 是接收時觀察到的跳號數，`db.writer.pendingFrames` 是還沒收到交易成功回覆的幀數，`db.writer.droppedFrames` 才是本機待寫佇列淘汰的幀數。三者不要相加。`diagnostics.latest` 顯示近期最後一筆診斷。

`get_gap_diagnostics` 預設查 SQLite 最近 24 小時，支援 `from`（含）、`to`（不含）、`kind`、`limit`（預設 20、最多 200）、`offset`。`counts` 和 `missingIds` 涵蓋符合篩選的全部紀錄，`records` 按新到舊分頁。鎖庫期間可指定 `source: "memory"` 直接查 RAM，最多保留最近 30 分鐘的 1,000 筆。停用 SQLite 時預設查 RAM。升級前的歷史資料不會補建診斷。

| 想確認的狀況 | `get_gap_diagnostics` 參數 | 判讀方式 |
|---|---|---|
| 重連後仍有跳號 | `{"kind":"missing_ids","limit":10}` | 比對 `firstMissingId`、`lastMissingId`、`requestedAfter`、`advertisedRange` 和 `replayed`。後續遲到的幀不會改寫當時的紀錄 |
| 收到得比較晚 | `{"kind":"receive_gap"}` | 比對 `receiveIntervalMs` 與 `deviceIntervalMs`。接收間隔超過 750 ms 就會記錄，與健康告警採用的顯著缺口門檻分開 |
| SQLite 重試或淘汰 | `{"source":"memory","limit":20}` | 查看 `writer_retry`、`writer_overflow` 和 `pendingFrames`。`dispatchLagMs` 是接收執行緒到主執行緒的耗時 |

另外記錄 `missing_id`、`duplicate`、`sequence_anomaly`、`replay_frame`（裝置重播範圍內、補進來的新幀）、`decode_error`、`boot_change`、`stall`、`disconnect` 及執行緒異常退出。`atMs` 為 Unix 毫秒。`endpoint` 只記端點順序，診斷不保存 URL、boot ID、網路識別欄位或原始波形。

### 效能診斷

`get_performance_diagnostics` 是唯讀診斷工具，支援 `limit`（預設 20、最多 200）與 `slowOnly`（只列出慢於 250 ms 的 RPC／工具呼叫）。它分別回傳：主執行緒事件迴圈 lag 與 timer lag、`process.cpu`/記憶體，MCP/RPC 與工具的 mean/p50/p95/p99/max、最近呼叫及依工具統計，SSE 訊息從接收執行緒的時間戳到主執行緒處理的分派延遲，SQLite writer 的批次、佇列等待、重試與淘汰，以及 DB worker/分析 worker 的活躍度、佇列深度、等待與執行時間。資料只保留最近的環形緩衝，不會把參數、身分欄位或波形寫進 SQLite。

判讀高負載變慢時先看：`eventLoop.p95Ms` 是否有尖峰、`rpc.p95Ms` 是否和 `tools.p95Ms` 同步上升、`sseDispatch.p95Ms` 是否追上幀率、`db.writer.oldestPendingMs/retries/droppedFrames` 是否升高，以及 `db.db.analysis.queueDepth/busySlots/maxWaitMs` 是否持續大於零。若事件迴圈 lag 正常但分析 worker 有等待，表示瓶頸在分析 worker pool；若 DB worker round-trip 正常但 writer `lastBatchMs` 或 `retries` 區間變慢，表示鎖競爭或磁碟提交較慢；若三者都正常但單次工具 p95 上升，則針對 `recentRequests` 和 `db.operations.byName` 找出是哪個工具／SQL 操作。

## 工具

| 工具 | 說明 |
|---|---|
| `get_device_info` | 裝置資訊（快取，`waitMs` 可等第一幀；MAC/hostname/chipId/bootId/sha 預設遮罩） |
| `get_device_status` | 最新狀態：heap/CPU/WiFi/RSSI/sensor/time/power/tasks（SSID/BSSID/IP 預設遮罩） |
| `get_device_settings` | 讀取裝置設定（`GET /settings`）：`hasOled`／`hasBuzzer`、`oledSleep`、`oledAwakeS`（亮屏剩餘秒數，同 status v6 的 `health.oled.awakeS`）與蜂鳴器等級 `buzz1`／`buzz2`（0–9，0 為關閉）。舊韌體沒有此端點時回報 `supported: false` |
| `list_devices` | 讀取裝置清單（`GET /devices`）：`self`／`owner` 與 `devices[{id,model,ip,web}]`，即官方儀表板的裝置選單來源。裝置 id 與 IP 預設遮罩 |
| `set_device_settings` | **會改動裝置**：寫入 `oledSleep`／`buzz1`／`buzz2`（`POST /settings`，帶 `X-ES-Settings: 1`）。只送硬體支援的欄位，違反等級規則時直接拒絕並回傳原因，成功時回傳寫入前後的設定 |
| `get_latest_samples` | 最新一幀 x/y/z + summary（last sample、max \|v\|、intensity bucket） |
| `get_sample_window` | 用 RAM 查最近 `windowMs`（最多 1,800,000 ms）的幀數、樣本數、強度和峰值。`windowCoverage.coverage` 依幀數和首末幀跨度估計，可選 `includeSeries` 拉序列 |
| `stream_samples` | 即時等下 N 幀（地震當下抓波形用）；`includeWaveform` 一併回傳 x/y/z，環滿時仍照樣收到新幀 |
| `get_spectrum` | 計算指定時間範圍內波形的單邊功率譜密度 (PSD)，可用於比較不同時段的頻率成分 |
| `get_band_energy` | 計算特定頻率範圍內的總能量，可用於區分交通/機器噪音與寬頻震動 |
| `get_event_detail` | 單一事件視窗的深入分析：逐軸波形極值與 RMS、幀數與時長、主頻，以及固定頻段的能量占比 |
| `match_earthquakes` | 把偵測到的振動候選與呼叫端提供的地震報告（`reports`：起源時間、規模、可選震央）對時比對；有給測站座標時改用 S 波到時預測，回報時間差、距離與配對結果 |
| `get_event_comparison` | 兩個視窗並排比較：PGA 比值、逐軸 RMS 比值、主頻差與各頻段能量占比 |
| `get_storage_forecast` | 依近期成長率預測資料庫容量：每日位元組／幀數、保留期下的穩定狀態、磁碟剩餘空間可撐幾天 |
| `get_sensor_uptime_analysis` | 區間內的可用性：狀態分鐘覆蓋率、有效幀覆蓋率、重啟次數與斷線區段 |
| `get_waveform_summary` | 把一段波形降採樣成每桶每軸的 min／max／RMS 包絡，畫長區間時不必傳輸每個樣本 |
| `get_polarization` | 三軸頻譜極化：各頻段的直線度、平面性與主要運動的方位角／入射角 |
| `get_connection_status` | SSE 連線狀態、錯誤、幀計數（URL/bootId 預設遮罩）；`resume` 回報續傳請求、補回幀數、遺漏 id 數與 boot 變更 |
| `get_gap_diagnostics` | 查詢接收跳號、時間間隔、重連、解碼與寫入異常，支援 SQLite 歷史和即時 RAM 紀錄 |
| `get_performance_diagnostics` | 主執行緒事件迴圈、MCP/RPC 與工具延遲、SSE 分派、SQLite 寫入佇列、DB worker 與分析 worker 等待／執行時間；回傳慢請求、警告與建議，不會寫入資料庫 |
| `get_dashboard` | **官網儀表板全部指標一次帶走**：頂部狀態、六個指標磚、波形 RMS/峰值、震度歷史（環不足時自動從 SQLite 補回，`historyCoverage` 標示來源與覆蓋率）、網路（auth/PHY/TX power/斷線原因）、系統（heap 細項/任務）、感測器與時間（傾斜/時鐘漂移/延遲）、電源與串流計數 |
| `query_history` | 查本地 SQLite 歷史（重啟不消失）：時間區間內的每幀 intensity/PGA/RMS/峰值，可選帶原始 x/y/z 波形 |
| `export_history` | 把歷史匯出成 CSV、JSONL 或 **miniSEED** 檔，回傳 `path`、`rows`、`bytes`。未指定 `path` 時寫入系統暫存目錄 |
| `export_mseed` | 匯出三軸 **miniSEED v2.4**。站碼取裝置 ID 末五碼，頻道為 `ES.<站碼>.00.SNZ/SNN/SNE`，回傳 `records`、`samples`、`channels` |
| `export_stationxml` | 產生 **FDSN StationXML 1.1**：經緯度取自公開測站表（可用 `latitude`／`longitude` 覆寫），站碼取裝置 ID 末五碼，三軸含方位角／傾角與儀器靈敏度，回傳檔案 `path`、`station`、`latitude`、`longitude`、`seedlink` |
| `get_db_stats` | 資料庫狀態：引擎、檔案路徑與大小、幀數、首/末幀時間、狀態列數、保留天數。幀數由 SQLite `meta` 計數器維護，避免每次呼叫都對大表做 `COUNT(*)` |
| `get_identity` | 讀 opt-in 的身分紀錄（SSID/BSSID/IP/gateway/DNS/hostname/chipId…）；未開啟時回報如何啟用 |
| `get_history_stats` | 有效幀數、樣本數、PGA 最小／平均／最大值、P50／P95／P99、峰值時間、震度分布、達 `threshold` 的幀數與估計覆蓋率 |
| `get_history_trend` | 從 `from` 起按 `interval` 分組，支援 `minute`、`hour`（預設）、`day`。僅列有有效資料的時段，查詢範圍最多 2,000 個區間 |
| `query_status_history` | 查詢每分鐘的運行秒數、記憶體、RSSI、雙核 CPU、電壓、電流與任務數；status v3 另含 heap 細項（`heapAllocated`／`heapBlocksAlloc`／`heapBlocksFree`）與重力向量（`gravity`、`leveled`），未收到 v3 時為 `null`。`order` 預設 `desc`，可改 `asc`。`limit` 預設 100，最多 2,000，搭配 `offset`、`hasMore` 分頁 |
| `check_data_quality` | 檢查序號缺漏、重複、時間倒退、接收間隔、離線、空幀和錯誤幀，估算覆蓋率、取樣率、收訊時間差與抖動 |
| `get_health_report` | 結合狀態歷史與資料品質，回傳 `level`、`warnings` 及判定依據 |
| `get_noise_baseline` | 估計背景 PGA 與三軸合成 RMS 的分布，可用 `maxPga` 排除大幅振動 |
| `detect_events` | 以 PGA 或 STA/LTA 找出振動候選事件，依峰值排序並合併鄰近觸發幀 |
| `save_events` | 用 `detect_events` 的參數掃描一次並把候選存進 SQLite；同一組偵測設定重跑不會重複存（`save:false` 只試算）。存下的事件有 id，重啟後仍在；可額外帶 `category`、`confidence`、`source` 與 `notes` 做分類與標記 |
| `list_events` | 列出已存事件，預設依開始時間新到舊。可依事件開始時間 `from`（含）／`to`（不含）、`minPga`、分類 `category` 與來源 `source` 篩選；`limit` 最多 500，另有 `offset`、`hasMore`、`nextOffset` |
| `get_event` | 查看已存事件的偵測設定、起訖時間、最後觸發時間、峰值時間、幀列範圍與觸發幀數 |
| `replay_event` | 回放首末觸發列之間且接收時間在事件內的幀，可帶波形。部分或全部幀已過保留期時回報 `partial` 或 `missing` |
| `export_event` | 把單一事件寫成檔案：**miniSEED**（三軸波形，給 ObsPy／SeisComP）、CSV 或 JSONL；用的是事件的幀列範圍，所以內容與 `replay_event` 一致 |
| `export_events` | 批次把符合篩選條件的已存事件目錄（僅 metadata）寫成單一 CSV 或 JSONL 檔；最多 500 列 |
| `update_events` | 批次更新已存事件的標記屬性（`category`、`confidence`、`source`、`notes`），或以 `clear` 刪除這些屬性；只動標記，不動幀與偵測設定 |
| `prune_events` | 刪除已存事件：`before`／`keepDays` 依時間，或 `eventIds` 指定；只刪事件紀錄，不動幀 |
| `set_alert_rule` | 設定即時 PGA 警報規則：`threshold`、`cooldownMs`（預設 30000）、可選 `webhookUrl`；`capture:true` 會把觸發前後的視窗自動存成事件（`capturePreMs` 預設 10000、`capturePostMs` 預設 20000）；`enabled:false` 保留規則但停用，`clear:true` 移除規則 |
| `get_alert_status` | 目前規則、累計觸發／被冷卻抑制次數、通知與 webhook 成功失敗計數、自動捕捉次數與 `lastCapture`、最後一次警報時間 |
| `list_alerts` | 伺服器啟動後觸發的警報，最新在前，`limit`／`offset` 分頁 |
| `clear_alerts` | 清掉已記錄的警報（規則與累計計數保留） |
| `set_health_alert_rule` | 設定滾動健康警報：每隔 `intervalMs`（預設 5 分鐘）對最近 `windowMs`（預設 15 分鐘）執行一次 `get_health_report`，命中 `warnings`（預設 `data_gaps`、`sequence_anomaly`）就發出一次通知；`cooldownMs` 預設 10 分鐘 |
| `get_health_alert_status` | 目前健康警報規則、計時器狀態、最近一次檢查結果、累計檢查／警報／抑制／通知／webhook 次數 |
| `list_health_alerts` | 伺服器啟動後觸發的健康警報，最新在前，`limit`／`offset` 分頁 |
| `clear_health_alerts` | 清掉已記錄的健康警報（規則與累計計數保留） |
| `compare_periods` | 同一組參數比較兩個等長時段：幀數、樣本數、PGA／合成 RMS 分位數、峰值時間、強度與觸發幀數，附 `delta` 與 `level`（`louder`／`quieter`／`similar`） |
| `get_adaptive_threshold` | 由區間內的背景推估建議警報門檻（分位數 × `margin`；背景太平時改用 `p50 + margin × (p95 − p50)`），並估算建議與現行門檻各會觸發幾幀 |
| `get_signal_quality` | 逐軸訊號品質：卡住的區段、飽和裁切、線性漂移與死軸，回報旗標、發生時間與漂移率 |
| `get_noise_hourly_profile` | 跨日的晝夜背景分布：以當地時刻 0–23 時分組的幀數、PGA 分位數與強度，指出最安靜與最吵的時段 |
| `get_signal_quality_timeline` | 把區間切成等長視窗逐一檢查品質，回報每個視窗的旗標、各旗標出現次數與第一次告警的位置 |
| `get_spectral_trend` | 頻率成分隨時間的變化：每個視窗的主頻、頻譜重心與頻帶占比，以及重心每小時漂移多少 |
| `get_noise_spectrum_pdf` | 各頻帶背景噪音的分布：每頻帶的 p50／p90／p99／max 與 P99 相對中位數的展寬，區分「一直很吵」與「偶爾才吵」 |
| `get_data_presence_map` | 等寬時段的資料存在圖：每段幀數對預期幀數的百分比、帶波形比例與空段，另附最長連續空段 |
| `get_event_similarity` | 已存事件的頻譜形狀比對：逐事件頻帶占比、兩兩餘弦相似度，以及相似度門檻下自動分出的群組 |
| `get_latency_profile` | 逐段的裝置時鐘偏移與傳輸延遲：每段 mean／p50／p95／max，以及整段偏移每天漂移多少毫秒 |
| `get_alert_load_forecast` | 套用門檻與冷卻後的警報量：觸發幀數、實際警報、被冷卻抑制的次數與逐日明細 |
| `get_event_trend` | 已存事件隨時間的發生率：按當地日或週分組的筆數、峰值 PGA、平均持續時間與平均觸發幀數 |
| `get_recording_segments` | 連續錄製區段：依允許的最大間隔把有效幀切成一段段，附最長一段、各段幀數與樣本數，以及區間被覆蓋的百分比 |
| `get_data_recovery` | 彙整 `gap_log` 的缺號、重連、停滯、解碼失敗與寫入重試，並用實際落庫的重播幀核對缺號是否補回 |
| `get_restart_impact` | 由狀態歷史的運行秒數下降找出裝置重啟，對照重啟後下一幀；觀察時間尚未超過寬限期的重啟標為等待中 |
| `get_power_profile` | 逐段統計電壓與電流的平均／最小／最大，列出電壓小於或等於 `lowVoltage` 的區段及各段均值的極差 |
| `get_network_profile` | 逐段統計 Wi-Fi RSSI、列出弱訊號區段，並統計接收端的斷線、停滯與停止事件 |
| `get_daily_digest` | 每個當地日期一列的每日摘要：幀數、有效幀與覆蓋率、最大 PGA、觸發數、已存事件、重啟與缺口 |
| `get_memory_profile` | 查看可用堆積記憶體、變化速率與低記憶體區段 |
| `get_cpu_profile` | 查看各核心負載、忙碌次數與任務數 |
| `get_tilt_profile` | 查看重力向量、傾角變化與裝置回報的調平比例 |
| `get_event_catalog_summary` | 已存事件依分類或來源彙總：每組筆數、平均信心度、峰值 PGA、平均持續時間與平均觸發幀數，無標籤者歸 `uncategorized` |
| `get_event_duplicates` | 已存事件中幀列範圍重疊的配對：同一振動被不同偵測設定各存一次的線索，附重疊幀數與雙方偵測設定 |
| `get_event_category_trend` | 已存事件按當地日或週分組的分類明細：每時段各分類筆數，附整體分類總數 |
| `get_retention_impact` | 估算保留期截止點會刪掉什麼：幀、狀態、缺口紀錄與已存事件的 removable 計數，及哪些事件會因此失去波形 |
| `get_event_review_queue` | 列出待人工檢視的已存事件：無分類、無來源、信心度過低或幀列重疊，附判定原因 |
| `get_threshold_sweep` | 一次掃描多個門檻比較警報負載：各門檻的觸發幀數、冷卻後的警報數、被抑制次數與警報率 |
| `get_threshold_drift` | 把區間切成等長視窗，追蹤建議門檻隨時間的漂移，附首末值、變化百分比與每日變化率 |
| `get_spectrogram` | 逐視窗頻譜能量格（spectrogram／waterfall 資料）：每個等長視窗回傳各等寬頻帶的絕對能量 |
| `get_pga_histogram` | 依對數等寬分箱統計幀 PGA 的振幅分布，附各箱計數與百分比 |
| `get_activity_heatmap` | 日×時活動熱圖：每個當地日期回傳 24 個小時格的幀數與最大 PGA |
| `get_daily_report` | 依當地日期彙整統計、資料品質、健康、背景振動與事件，預設台灣時間今天 |

### 歷史分析範例

48 個歷史分析工具中，多數可用 `{}` 呼叫（`get_event_comparison` 與 `compare_periods` 另需 `compareFrom`，`match_earthquakes` 需帶 `reports`）。需要啟用 SQLite，停用時會回傳 `enabled: false` 和原因。只讀取既有資料表，開啟時最多補上 status v3 與事件表的欄位（`ALTER TABLE ADD COLUMN`／`CREATE TABLE IF NOT EXISTS`，原有列與數值不變），呼叫端不需要自行升級資料庫。檔案型資料庫會由背景執行緒處理分析請求，預設 2 個槽可同時跑，單份報告各自使用同一份 SQLite 快照（同一時間只會有一個槽處理一個請求，慢的掃描不會擋住其他分析工具；單次超過 60 秒會直接回報錯誤並回收該槽）；頻譜、事件、波形與極化工具會讀取時間窗內的波形 BLOB，其餘工具只查幀摘要及數值狀態，兩者都不讀身分紀錄。

SQLite 的 `events` 表保留每筆振動候選的偵測設定與首末觸發列號。以相同參數重掃同一時段會沿用既有事件，改用不同門檻則會另存一筆。`list_events` 可用 `from`（含）、`to`（不含）依事件開始時間篩選，也可用 `minPga` 只列峰值達門檻的候選；回傳的 `total` 與 `filters` 都反映套用後的條件。`replay_event`、`export_event` 與 `get_event_similarity` 只讀取列號在 `first_row_id` 到 `last_row_id` 之間、且接收時間落在 `[start, end)` 的幀。這樣能區分同一毫秒的多筆資料，也能排除清空後重用列號、時間在事件外的新幀。保留期清掉舊幀後事件仍在，回放會標示 `historyStatus` 為 `partial` 或 `missing`，並附 `retainedFrames` 和 `expectedFrames`。

回放與 JSONL 的 `id` 是 SQLite 列號，`frameId` 是裝置幀號。自 1.22.1 起，事件 CSV 的 `frameId` 也使用裝置幀號。幀號 `0` 會保留，裝置未提供幀號時 CSV 留空，回放與 JSONL 則為 `null`。miniSEED 的 `channels` 回傳值包含檔頭中的位置碼，例如 `ES.ESNET.00.SNZ`。

事件可自 1.22.2 起標記屬性：`save_events` 接受 `category`、`confidence`（0–1）、`source` 與 `notes`，存下的事件與 `get_event` 一起回傳；`list_events` 的 `filters` 欄位會回傳實際套用的 `from`／`to`／`minPga`。

`export_event` 用同一個列範圍把事件寫成檔案：`mseed`（預設，4096-byte records、預設 50 Hz，可直接進 ObsPy／SeisComP）、`csv`（每幀一列摘要）或 `jsonl`（`includeWaveform: true` 時帶原始波形，否則只有摘要）。未指定 `path` 時寫到系統暫存目錄的 `es-net-event-<id>-<毫秒時間戳>.<格式>`，開檔用獨佔模式，所以既有檔案不會被覆蓋。事件被保留期清掉一部分時，匯出仍會成功，並在 `historyStatus` 標示實際匯出的完整度；幀若已被清光，會回報 `rows: 0`、`empty: true`、`path: null`，也不留下 0 位元組的空檔（空檔會被 ObsPy 之類的工具當成有效錄製）。`prune_events` 只刪事件紀錄（`before`／`keepDays`／`eventIds`），幀與狀態列不受影響，刪除前不會自動備份。

| 想查的內容 | 工具 | 參數範例 |
|---|---|---|
| 過去 24 小時有多少幀達到 PGA 門檻 | `get_history_stats` | `{"threshold":8}` |
| 台灣時間某日逐小時趨勢 | `get_history_trend` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00","interval":"hour"}` |
| 最近 10 筆裝置狀態 | `query_status_history` | `{"limit":10}` |
| 預期每秒兩幀時的資料品質 | `check_data_quality` | `{"frameMs":500}` |
| 過去 24 小時裝置健康 | `get_health_report` | `{}` |
| 排除 PGA 大於 5 的振動後估算背景值 | `get_noise_baseline` | `{"maxPga":5}` |
| 至少兩幀達門檻的前五大事件 | `detect_events` | `{"threshold":8,"minFrames":2,"limit":5}` |
| 相對於近期背景突然增強的振動 | `detect_events` | `{"method":"sta_lta","staFrames":2,"ltaFrames":60,"ratio":3}` |
| 指定台灣日期的日報 | `get_daily_report` | `{"date":"2026-01-01","utcOffsetMinutes":480}` |
| 某次振動的波形與主頻 | `get_event_detail` | `{"from":"2026-01-01T03:12:00+08:00","to":"2026-01-01T03:15:00+08:00","windowMs":60000}` |
| 事件前後的能量與頻率差異 | `get_event_comparison` | `{"from":"2026-01-01T03:12:00+08:00","compareFrom":"2026-01-01T04:12:00+08:00","windowMs":60000}` |
| 這顆硬碟還能錄多久 | `get_storage_forecast` | `{"days":7,"horizonDays":180}` |
| 這週裝置與資料的可用率 | `get_sensor_uptime_analysis` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00+08:00"}` |
| 把某段時間的振動候選存下來 | `save_events` | `{"from":"2026-01-01T03:00:00+08:00","to":"2026-01-01T04:00:00+08:00","threshold":8}` |
| 已存事件的清單 | `list_events` | `{"limit":20,"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00+08:00","minPga":8}` |
| 回放某個事件的波形 | `replay_event` | `{"eventId":3,"includeWaveform":true,"limit":40}` |
| 把某個事件存成檔案給別人 | `export_event` | `{"eventId":3,"format":"mseed","path":"G:/tmp/es-3.mseed"}` |
| 批次匯出事件目錄給分析 | `export_events` | `{"format":"csv","from":"2026-01-01T00:00:00+08:00","to":"2026-01-15T00:00:00+08:00"}` |
| 清掉 30 天前的事件紀錄 | `prune_events` | `{"keepDays":30}` |
| 批次改標已存事件 | `update_events` | `{"eventIds":[3],"category":"earthquake","confidence":0.9}` |
| 清除已存事件的標記 | `update_events` | `{"eventIds":[3],"clear":["category","confidence"]}` |
| 這批振動有沒有對上官方地震報告 | `match_earthquakes` | `{"from":"2026-01-01T03:00:00+08:00","to":"2026-01-01T04:00:00+08:00","threshold":8,"stationLat":25.03,"stationLon":121.56,"reports":[{"id":"CWA-1","time":"2026-01-01T03:12:10+08:00","magnitude":5.2,"lat":24.1,"lon":121.6}]}` |
| PGA 超過 10 就在串流上通知我 | `set_alert_rule` | `{"threshold":10,"cooldownMs":60000}` |
| PGA 超過 10 就通知我並自動留下紀錄 | `set_alert_rule` | `{"threshold":10,"capture":true}` |
| 到目前為止發過幾次警報 | `get_alert_status` | `{}` |
| 把一段振動畫成波形圖 | `get_waveform_summary` | `{"from":"2026-01-01T03:12:00+08:00","windowMs":60000,"buckets":240}` |
| 這次振動是水平還是垂直、往哪個方向 | `get_polarization` | `{"from":"2026-01-01T03:12:00+08:00","windowMs":60000,"bins":32}` |
| 這週比上週吵多少 | `compare_periods` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00+08:00","compareFrom":"2026-01-08T00:00:00+08:00"}` |
| 警報門檻該設多少才合理 | `get_adaptive_threshold` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00","margin":3}` |
| 感測器是不是卡住或飽和了 | `get_signal_quality` | `{"from":"2026-01-01T03:12:00+08:00","windowMs":60000}` |
| 這附近幾點最安靜、幾點最吵 | `get_noise_hourly_profile` | `{"days":14}` |
| 感測器是什麼時候開始飄的 | `get_signal_quality_timeline` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00","windows":24}` |
| 背景的主頻這幾天有沒有改變 | `get_spectral_trend` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00+08:00","windows":48}` |
| 哪個頻帶平常就吵、哪個偶爾才吵 | `get_noise_spectrum_pdf` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00","windows":48}` |
| 昨天哪幾個時段真的沒有資料 | `get_data_presence_map` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00","buckets":96}` |
| 已存的事件裡有哪幾筆長得很像 | `get_event_similarity` | `{"limit":20,"minSimilarity":0.85}` |
| 這一天錄製被中斷過幾次、最長一段多久 | `get_recording_segments` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00"}` |
| 上次補回的缺號補回了多少 | `get_data_recovery` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00"}` |
| 裝置重啟後有沒有真的掉資料 | `get_restart_impact` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00+08:00"}` |
| 電池或電源供應這幾天穩不穩 | `get_power_profile` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00","buckets":48,"lowVoltage":4.5}` |
| WiFi 訊號什麼時候變差、有沒有斷線 | `get_network_profile` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00","buckets":48,"weakRssi":-80}` |
| 這週每天資料掉多少、有沒有重啟 | `get_daily_digest` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00+08:00"}` |
| 過去一天有多久可用記憶體偏低 | `get_memory_profile` | `{"buckets":24,"lowHeapBytes":16384}` |
| 哪一個核心最忙 | `get_cpu_profile` | `{"busyPct":90}` |
| 測站的傾角有明顯變化嗎 | `get_tilt_profile` | `{"tiltLimitDeg":5}` |
| 裝置時鐘是不是一天比一天慢 | `get_latency_profile` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00","buckets":24}` |
| 這個門檻加 30 秒冷卻一天會叫幾次 | `get_alert_load_forecast` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00+08:00","threshold":8,"cooldownMs":30000}` |
| 哪個門檻的警報負載最合理 | `get_threshold_sweep` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00+08:00","thresholds":[2,4,8,16],"cooldownMs":30000}` |
| 建議門檻這週有沒有在漂移 | `get_threshold_drift` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00+08:00","windows":12}` |
| 這週的頻譜能量隨時間怎麼變 | `get_spectrogram` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00","windows":24,"bins":16}` |
| 振幅大多落在什麼量級 | `get_pga_histogram` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-02T00:00:00+08:00"}` |
| 哪幾天、哪個時段活動最頻繁 | `get_activity_heatmap` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-08T00:00:00"}` |
| 這週事件是不是變多了 | `get_event_trend` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-15T00:00:00+08:00","interval":"day"}` |
| 已存事件大多被標成哪一類 | `get_event_catalog_summary` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-15T00:00:00+08:00","by":"category"}` |
| 有沒有同一段振動被存了兩次 | `get_event_duplicates` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-15T00:00:00+08:00"}` |
| 這幾天事件分類有沒有變化 | `get_event_category_trend` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-15T00:00:00+08:00","interval":"day"}` |
| 保留 7 天會刪掉多少資料 | `get_retention_impact` | `{"keepDays":7}` |
| 哪些已存事件還沒標好、需要人工檢視 | `get_event_review_queue` | `{"from":"2026-01-01T00:00:00+08:00","to":"2026-01-15T00:00:00+08:00"}` |
| 產生 SeedLink 客戶端要的測站中繼資料 | `export_stationxml` | `{"path":"G:/tmp/ES.686D0.xml"}` |

**時間與估計值**

- 日報以外的分析工具預設查最近 24 小時。`from` 含起點、`to` 不含終點，依主機接收時間篩選。接受 epoch 毫秒或含時區的 ISO 時間，單獨日期依 UTC 零時解讀。回傳時間使用 UTC。狀態時間已向下取整至分鐘。
- 日報使用 `date`（`YYYY-MM-DD`）與固定的 `utcOffsetMinutes`，預設 `480`。今天只計到查詢時刻，不接受未來日期。日報支援與事件偵測相同的參數。
- PGA 使用每幀三軸向量長度最大值，沿用 XYZ 單位。分位數採最近秩法。統計、趨勢及基準按有效資料列計算，排除離線、錯誤、空幀與無 PGA 的資料。`vectorRms` 的分位數按每幀合成 RMS 計算，`rms` 為各幀等權的均方根。沒有資料時統計量為 `null`，計數為 0。
- `frameMs` 預設 500。覆蓋率為有效幀數除以查詢期間預期幀數（向上取整），最高 100%。覆蓋率與事件偵測會略過相鄰且序號與裝置時間皆相同的重複幀。接收間隔超過 1.5 倍 `frameMs` 視為缺口，列出前 20 個。`missingIds` 為相鄰序號向前跳號的估計值。`meanReceiveMinusDeviceMs` 也受裝置時鐘偏差影響。
- 健康判定採經驗門檻。RSSI 低於 −80 dBm、可用記憶體低於 10%、單核心 CPU 達 95%、覆蓋率低於 95%、資料缺口、序號或時鐘異常、感測器錯誤及運行秒數下降等情況會產生警示。完全沒有資料時回傳 `unknown`。

**匯出檔案**

未指定 `path` 時，匯出檔寫到伺服器的系統暫存目錄（Windows 通常是 `%TEMP%`）。CSV 和 JSONL 使用 `es-net-history-<毫秒時間戳>.<csv|jsonl>`，miniSEED 使用 `es-net-history-<站碼>-<毫秒時間戳>.mseed`。回傳的 `path` 是檔案位置。若同名檔已存在，匯出會失敗。匯出檔會保留到手動清理為止。

CSV 欄位固定為 `tsIso, receivedAtIso, frameId, count, intensity, a, pga, rms_x, rms_y, rms_z, pk_x, pk_y, pk_z, sensorOnline, sensorError`；選 `format: "jsonl"` 再加 `includeWaveform: true` 才會帶入原始波形。輸出以分頁流式寫入，多日匯出不會把整份檔案放進記憶體。

`export_mseed` 和 `export_history` 的 `format: "mseed"` 使用相同的三軸 miniSEED v2.4 格式。站碼取裝置 ID 末五碼並轉成大寫，位置碼為 `00`。例如裝置 `ABCDEF1` 的頻道為 `ES.CDEF1.00.SNZ`（Z）、`ES.CDEF1.00.SNN`（Y）、`ES.CDEF1.00.SNE`（X）。有啟用身分紀錄時，優先採用匯出時段的裝置 ID，缺少紀錄時使用目前裝置的 INFO。無法取得 ID 或時段內有多個 ID 時，站碼使用 `ESNET`。

**SeedLink 與 FDSN 測站中繼資料**

裝置韌體 `26w50i` 起內建區網 SeedLink 伺服器（TCP `18000`），SeisComP、ObsPy、Swarm、slinktool 可直接連裝置收即時波形，不必經過本伺服器。`INFO STREAMS` 實測回報 station `686D0`、network `ES`、location `00`，三軸 `SNZ`／`SNN`／`SNE`；`INFO CAPABILITIES` 有 `multistation`、`window-extraction`、`info:streams` 等能力。依官方公告，串流為 50 Hz、INT32 miniSEED、1 count = 0.001 gal，每軸每秒一筆、延遲約 1～1.5 秒，一條連線約 1.6 KB/s；不存歷史，從連上後的新資料開始送，最多 2 條連線。

`export_stationxml` 產生客戶端要的 FDSN StationXML 1.1。座標來源是公開測站表 `https://static.core.exptech.dev/resource/station`（CSV，欄位 `loc_code,id,lat,lon,floor,code,net,time,work`），以裝置 chip ID 精確比對，比不到時改用站碼（ID 末五碼）比對；也可直接傳 `latitude`／`longitude`，或 `station`、`network`、`location`、`channels`、`sampleRate`、`elevation`、`depth`、`sensitivity`、`site` 覆寫。測站表沒有高程，預設 `0`。產出的檔案在 `<temp>/es-net-stationxml-<站碼>-<毫秒>.xml`，測站與每個頻道都帶座標、方位角（Z 為 −90° 傾角）、取樣率與儀器靈敏度（預設 100000 counts/(m/s²)，即 1 count = 0.001 gal），並以註解記下測站表其他欄位與 SeedLink 位址。

### FDSN 服務（fdsnws）

加上 `--fdsn`（或環境變數 `ES_NET_FDSN=1`）會啟動一個輕量 HTTP 服務，預設埠 **3030**（`--fdsn-port`／`ES_NET_FDSN_PORT`），預設綁 `0.0.0.0` 讓區網可用（`--fdsn-host`／`ES_NET_FDSN_HOST` 可改成只綁 `127.0.0.1`）。它完全用本機 SQLite 歷史回答，所以能查的範圍就是保留期內的資料。

dataselect 的回應是**邊讀邊送**的串流，長視窗不會整份放進記憶體；每個頻道視窗的上限是 `--fdsn-max-frames`（`ES_NET_FDSN_MAX_FRAMES`，預設 `1000000` 幀，2 Hz 下約六天），超過才回 `413`。

| 服務 | 路徑 | 回什麼 | 什麼時候用 |
|---|---|---|---|
| station | `/fdsnws/station/1/query` | StationXML：測站與頻道中繼資料、座標、取樣率、靈敏度 | 客戶端先問「這台裝置有哪些頻道、在哪裡」 |
| dataselect | `/fdsnws/dataselect/1/query` | miniSEED 波形檔（資料本身） | 「把 12/14 06:00–06:01 的 SNZ 波形給我」 |
| availability | `/fdsnws/availability/1/query` | 有資料的時段清單（extent），不含波形 | 先問「哪些時段有資料、哪裡有洞」，再決定抓哪一段 |

三者都有 `/version` 與 `/application.wadl`（ObsPy 建立 `Client` 時會先讀 WADL）。查詢參數同時接受短名（`net`／`sta`／`loc`／`cha`／`starttime`／`endtime`）與長名（`network`／`station`／`location`／`channel`／`start`／`end`）；station 另接受 `minlatitude`／`maxlatitude`／`minlongitude`／`maxlongitude` 與 `level`、`format`，availability 支援 `format=xml|json|text`。頻道代碼支援 FDSN 的 `?`（單一字元）與 `*`（任意長度）萬用字元，例如 `SN?`、`BH?,HH?,SH?` 都能正確比對；`loc=--` 與空值代表「不指定位置」。參數錯誤回 `400`、查無資料回 `404`（`nodata=204` 改回空內容）、超過 `--fdsn-max-frames` 回 `413`。

`format=text` 依 FDSN 規格輸出管線分隔的資料列，第一行是 `#` 開頭的欄位說明（客戶端會略過）。`level=station` 每列 8 欄（`Network|Station|Latitude|Longitude|Elevation|SiteName|StartTime|EndTime`），`level=channel` 每列 17 欄（多了 `Location|Channel|Depth|Azimuth|Dip|SensorDescription|Scale|ScaleFreq|ScaleUnits|SampleRate`）；時間是 `YYYY-MM-DDTHH:MM:SS.mmmm`（UTC，四位小數，結尾留空表示仍在運行）。QuakeNeko 這類客戶端會嚴格檢查欄位數，這兩種欄數不能任意增減。

dataselect 同時接受 GET（單一窗）與 POST（bulk，body 為 `text/plain`，每行 `net sta loc cha starttime [endtime]`），回傳串接好的 miniSEED。QuakeNeko 抓波形就是用 POST bulk，所以只支援 GET 的服務在它裡面會抓不到資料。

查詢裡的 `loc=--`（或空白）代表「不指定位置」，不是「位置碼為空」。本服務只有一個位置碼 `00`，因此 `--` 會被當成萬用字元；否則把位置欄位留空的客戶端（QuakeNeko 就是）每次掃描都會拿到 404。

```python
from obspy.clients.fdsn import Client
from obspy import UTCDateTime
c = Client("http://192.168.50.10:3030")
c.get_webservice_version("station")          # -> [1, 1]
c.get_stations(level="channel")              # station：ES.686D0.00.SNZ/SNN/SNE
c.get_waveforms("ES", "686D0", "00", "SNZ",  # dataselect：miniSEED 波形
                UTCDateTime("2026-12-14T06:00:00"), UTCDateTime("2026-12-14T06:01:00"))
```

限制：只有本機歷史（受 `--db-retention-days` 影響）、`level=response` 僅提供儀器靈敏度而非完整響應階段、沒有 event 服務、單站。

預設取樣率 50 Hz，可傳 `sampleRate` 指定。檔案使用 4096 位元組記錄及 IEEE float32 編碼，遇時間缺口會另開記錄。回傳另含 `records`、`samples`、`channels`、`sampleRate`、`firstFrameAt`、`lastFrameAt`。以下範例匯出台灣時間一分鐘。

```json
{"format":"mseed","from":"2026-12-14T08:00:00+08:00","to":"2026-12-14T08:01:00+08:00"}
```

**事件判讀**

預設 `method: "pga"` 以 PGA ≥ `threshold`（預設 8）觸發。`method: "sta_lta"` 比較短窗與長窗的平均三軸振動能量，長窗包含短窗，需累積完整長窗才開始判定。預設短窗 2 幀、長窗 60 幀、比值門檻 3。裝置時間中斷、序號不連續或感測器異常會重設視窗。日報中 `summary.triggeredFrames` 始終使用固定 PGA 門檻。

`get_event_detail` 與 `get_event_comparison` 一次最多分析 10 分鐘波形，期間以 `from` 起算，`truncatedByCap` 標示實際分析的長度是否小於請求值。兩者共用固定頻段 `0.1–1`、`1–5`、`5–10`、`10–25` Hz，讓不同視窗的能量占比可直接相比；主頻位於邊界時，Hann 窗的洩漏會把峰值分到相鄰兩段。取樣率由樣本數除以時間跨度推得，掉幀嚴重時頻率軸會偏移。

觸發幀中間的安靜時間不超過 `mergeGapMs`（預設 2,000）時可合併。`minFrames` 預設 1。`peakAt` 是觸發幀中首次達到最大 PGA 的接收時間，`lastTriggeredAt` 是最後一次觸發的接收時間。事件結束時間 `end` 取最後觸發時間加 `frameMs` 與查詢上界的較早者。`count` 是符合條件的總數，`events` 只列最強的 `limit` 筆（預設 20，最多 500）。`detect_events` 每次查詢即時計算，要留下可指名的紀錄用 `save_events`。**單站振動可能來自碰撞或施工，無法單憑觸發結果確認地震。**

1.22.0 及更早版本可能把峰值時間存成最後觸發時間。若原事件的最後觸發列仍在且接收時間符合事件範圍，讀取時會用它校正 `lastTriggeredAt`，不改寫舊紀錄。若該列已過保留期，只能沿用原值。`get_event_similarity` 可讀取 ISO 字串與 Unix 毫秒格式的峰值時間。

**分析成本與併發**

分析類工具的成本幾乎都隨「掃過的幀數」成長，24 小時的預設窗在每秒 2 幀的資料量下就是十多萬幀。`get_history_stats` 會掃描查詢區間以排除覆蓋率計算中的重複幀，並計算精確的 PGA 百分位數。縮小 `from`／`to` 能減少掃描與排序的資料量。

分析請求由獨立的唯讀執行緒處理，預設 2 個槽可同時執行（`--analysis-workers`）。1.8.0 只有一個槽且嚴格排隊，一個慢查詢會讓後面的分析工具全部等待：實測 24 小時 `get_history_stats` 進行中時，`get_spectrum` 從 0.1 秒被拖到 7 秒；改成多槽後同一情境回到 0.18 秒。分析開始執行後超過 `--analysis-timeout-ms`（預設 60000）會回報逾時並回收該槽。所有槽都忙碌時，後續請求仍會排隊，排隊時間另計。

**地震報告比對**

`match_earthquakes` 不連外，報告由呼叫端傳入 `reports`，所以任何來源（CWA、DPIP、USGS、自己的清單）都能用，離線環境也行。每筆報告需要 `time`（起源時間，ISO 或 epoch 毫秒），`magnitude`／`lat`／`lon`／`depthKm`／`place`／`id` 可選。給了 `stationLat`／`stationLon` 時，會用 Haversine 算震央距離，並以 S 波速度 3.5 km/s 推估到時（P 波 6.5 km/s 一併回報），配對改比對「預測到時」而不是起源時間；沒有座標時就只能比起源時間。配對採最接近優先、事件與報告各自最多用一次，`toleranceMs`（預設 120000）決定可接受的時間差。

輸出分成 `events`（每個候選帶 `match`，沒有配對時為 `null`）、`reports`（每筆帶 `matched` 與命中的事件）與 `summary`（配對數、未配對數、平均與平均絕對時間差）。**時間吻合只代表兩者一致，單站無法確認地震、也無法定位。**

**即時警報**

`set_alert_rule` 設好門檻後，每一幀 DATA 都會檢查三軸合成 PGA（與寫入資料庫的演算法相同）。超過門檻時：發出一次 MCP `notifications/message`（`level: warning`、`data.type: vibration_alert`，帶 `pga`、`intensity`、`frameId`、`deviceTs`），若有 `webhookUrl` 再 POST 同樣的 JSON（5 秒逾時，成功／失敗都計數），並存入記憶體清單（最多 200 筆）。`cooldownMs` 之內的重複觸發會被抑制並累計到 `counts.suppressed`；`counts.raised` 是累計觸發次數，`clear_alerts` 不會歸零它。規則與警報都只存在記憶體，伺服器重啟即消失；要長期保存請用 `save_events`。

webhook 只在設定 `webhookUrl` 時才會連外，其他情況這個伺服器不需要任何對外連線。

`capture: true` 時，警報會額外在觸發處前後各留一段（`capturePreMs`／`capturePostMs`）自動存成事件：等到後段視窗的幀都寫進資料庫後，才用與 `save_events` 相同的偵測器掃描並存入 `events` 表。一次連續觸發只做一次捕捉（同一個冷卻期間內不重複），結果記在 `counts.captures`／`counts.captured`／`counts.captureErrors` 與 `lastCapture`。這件事需要啟用 SQLite，停用時會記錄成 `captureErrors`。擷取視窗用主機接收時間，所以裝置時鐘偏移不影響。

**健康告警**

`set_health_alert_rule` 是慢速訊號的警報，與逐幀的 PGA 警報分開：它每隔 `intervalMs` 呼叫一次 `get_health_report`（預設看最近 15 分鐘），若回傳的 `warnings` 包含規則指定的代碼（預設 `data_gaps` 與 `sequence_anomaly`）就發出 `notifications/message`（`data.type: health_alert`），有 `webhookUrl` 時再 POST 同一份 JSON。`cooldownMs` 內的重複命中會累計到 `counts.suppressed`；`set_health_alert_rule` 的 `checkNow:true` 可立即檢查一次，`clear:true` 則移除規則。`get_health_report` 另外提供結構化的 `dataGaps` 與 `sequenceAnomaly` 物件（含 `present` 與各項計數），告警與客戶端不必再從 `warnings` 陣列猜原因。

**容量與可用性**

`get_storage_forecast` 以最近 `days`（預設 7）天的實際寫入量推算每日成長，`bytesPerFrame` 取資料庫檔案與 WAL 的總位元組除以總幀數，因此已含狀態列的開銷。保留期大於 0 時會算出穩定狀態（`steadyState`）與還要幾天才會達到；保留期為 0 表示不再修剪，會出現 `unbounded_growth` 警示，`disk.daysUntilDiskFull` 則以目前成長率估算剩餘空間可撐幾天。記憶體資料庫沒有檔案，`disk` 為 `null`。

`get_sensor_uptime_analysis` 同時看兩個覆蓋率：`statusCoveragePct` 是狀態列覆蓋的分鐘比例，`frameCoveragePct` 是有有效幀的分鐘比例，後者才是「真的收到可用資料」。狀態列缺超過兩分鐘即視為一段 `outages`，`uptime_s` 比上一列小則記為一次重啟。`longestOutageMs` 只涵蓋區間內記錄到的斷線，不包含區間開始前已發生的中斷。

**波形與極化**

`get_waveform_summary` 把 `windowMs` 內的樣本等分成 `buckets` 桶（預設 120，最多 1000），每桶回傳三軸與合成向量的 min／max／RMS，另附整段的 `peak`（最大單軸絕對值）與 `vectorPeak`（最大合成向量）。`bucketMs` 是每桶的標稱秒數，波形有缺口時時間軸會被壓縮，桶界只等分樣本、不對應真實時間差；`coveredMs` 是實際分析到的長度（同樣已壓縮缺口）。

`get_polarization` 對三軸套用與 PSD 相同的 Hann 窗與去均值，再取交叉頻譜的實部組成 3×3 矩陣分解，逐頻段回傳 `rectilinearity`（越接近 1 越像直線運動）、`planarity` 與主要運動方向的 `azimuthDeg`／`incidenceDeg`。方位角以 +x 軸為 0、範圍 [0,180)：單站無法判斷沿這條線往哪一側傳播。入射角 0 表示垂直、90 表示水平。`axisEnergyShare` 是三軸能量占比，`horizontalToVerticalRatio` 在完全沒有垂直能量時為 `null`，`dominant` 是能量最大頻段的極化結果。樣本少於 8 個時不做 FFT，回傳空結果。頻帶能量是積分後的能量，`totalEnergy` 約等於該窗的變異量。

**時段比較與門檻**

`compare_periods` 用同一組參數比較兩個時段。第一段是 `from`／`to`，第二段從 `compareFrom` 起算，`compareTo` 預設與第一段等長。兩段各自回報幀數、樣本數、PGA 與合成 RMS 分位數、峰值時間、強度與觸發幀數，另附 `delta`（`p95Ratio`、`maxPgaRatio`、`vectorRmsP95Ratio`、`p95ChangePct`）。`level` 以 P95 變化 ±20% 為界回報 `louder`／`quieter`／`similar`。任一段沒有有效幀，或第一段的 P95 為零時，`p95ChangePct` 為 `null`，`level` 為 `unknown`。警示包括 `no_frames_in_first_period`、`no_frames_in_second_period`、`periods_overlap`、`periods_differ_in_length`（兩段長度差超過一成）與 `large_frames_excluded`。`includeCoverage: true` 會多跑一次品質掃描並附上缺口、缺號與重複幀數。`maxPga` 同時限制兩段的計數與分位數。

`get_adaptive_threshold` 從區間內的有效幀推估「比背景高多少才值得觸發」。兩條規則並存：`quantile`（預設 0.99）乘上 `margin`（預設 2），以及 `p50 + margin × (p95 − p50)`；前者優先，`recommendedSource` 說明最後採用哪一條。`minThreshold` 是下限（採用時回報 `minimum_applied`）。`triggerEstimate` 與 `currentThreshold` 分別估算建議門檻與現行門檻會觸發幾幀、占多少百分比。設了 `maxPga` 時，超過上限的幀會同時排除於背景估計、觸發幀數與百分比的分母。警示包括 `no_frames`、`few_frames`（少於 100 幀）、`background_dominated_by_peaks`（P99 已接近最大值，背景被峰值主導）、`recommendation_at_or_below_noise` 與 `threshold_triggers_too_often`（會觸發超過 5% 的幀）。`suggestion` 直接給出可用的 `set_alert_rule` 參數，要不要套用由呼叫端決定。

**訊號品質**

`get_signal_quality` 讀取 `windowMs`（預設 30 秒）內的波形，逐軸回傳 `mean`／`std`／`rms`／`min`／`max`／`peakToPeak`、`clipped` 與 `clippedPct`（|樣本| ≥ `clipLevel`，預設 4，沿用 XYZ 單位）、`longestFlatSamples`／`longestFlatAt`（最長連續相同樣本，預設 10 個以上才算）以及 `driftPerHour`／`driftAcrossWindow`／`driftToStdRatio`（最小平方線性趨勢）與 `trendAgreement`（各幀平均值單向變化的比例）。旗標有 `dead_axis`（整軸毫無變化）、`flatline`（活著的軸裡出現卡住的區段）、`clipping` 與 `drift`：`drift` 需要視窗內漂移超過 0.5 倍標準差**且**至少 4 幀的平均值有 80% 以上同向，因為只取到不足整數個週期的振動也會略微傾斜，那不是感測器漂移。`warnings` 以 `旗標_軸` 形式列出（例如 `drift_x`），任一種出現時 `level` 為 `warning`。刻意不判定直流偏位：重力本身就會讓 z 軸帶固定偏移，所以只回報 `mean` 與漂移量，交由使用者判讀。時間窗內沒有波形時回傳 `axes: null` 與 `no_waveform`。

**長期趨勢與退化**

`get_noise_hourly_profile` 把區間內的幀依**當地時刻**分成 0–23 時（`utcOffsetMinutes` 預設 480），每小時回報幀數、占比、PGA 的 `p50`／`p95`／`avg`／`max` 與最大強度，並指出 `quietestHour`／`loudestHour`（以 `p95` 排序）。省略 `from` 時往回看 `days` 天（預設 7），讓每個時刻有數個樣本；只給一天的資料會回報 `short_span`，完全沒資料的時刻列在 `missingHours` 並回報 `missing_hours`。這種分布適合找維護時段，也讓日夜交通或機械噪音現形；單站只有一顆感測器，無法分辨噪音來自哪個方向。

`get_signal_quality_timeline` 把 `from`／`to` 切成 `windows`（預設 24，最多 96）個等長視窗，逐窗讀取波形並套用與 `get_signal_quality` 相同的判定，回報每個視窗的 `level`、`warnings`、三軸 `flags`／`rms`／`clippedPct`／`driftPerHour`／`trendAgreement`，以及整段的 `flagCounts`（每個旗標出現幾個視窗）、`firstWarning`（第一次出現旗標的視窗）與 `analysed`。視窗內沒有波形（被保留期清掉或裝置離線）時該視窗標記 `missing`，全部都沒有波形時回報 `no_waveform`。成本與 `windows` 成正比，每個視窗各讀一次波形，所以長區間請減少視窗數。

`get_spectral_trend` 用同樣的切窗方式，對每個視窗做一次 FFT（`axis` 預設 `vector`，即三軸頻譜相加），回報主頻 `peakFrequencyHz`、頻譜重心 `centroidHz`（能量加權的平均頻率）、總能量與固定頻帶占比，並彙總 `centroid`（第一／最後視窗、整段變化量與每小時變化量）、`averageBandShares` 與 `dominantBand`。重心上升通常代表高頻成分變多（機械、風、人為活動），下降則相反；掉幀或取樣率變動會讓頻率軸位移，判讀前先看 `sampleRateHz`。樣本少於 8 個的視窗不做 FFT。

**噪音分布與資料完整性**

`get_noise_spectrum_pdf` 把區間切成 `windows`（預設 48，最多 192）個等長視窗，每個視窗算一次三軸頻譜，然後對固定頻帶 `0.1–1`、`1–5`、`5–10`、`10–25` Hz 各取一個**絕對能量**，逐頻帶回報 `mean`／`p50`／`p90`／`p99`／`max` 與 `spreadP99P50`（P99 相對中位數的倍數）。中位數高的頻帶是平常就在吵的（例如持續的機械或風扇），中位數低但展寬大的頻帶則是偶爾才被激發——這兩種在只看平均值的 `get_spectrum` 裡長得一樣。與 `get_spectrum` 的差別是它回報的是單一時窗的 PSD 形狀，這裡回報的是整個區間內每個頻帶的分布。

`get_data_presence_map` 把區間等分成 `buckets`（預設 60，最多 2,000）段，段數最多等於區間的毫秒數。`bucketMs` 是理論段寬，可包含小數。每段的 `from` 包含在內、`to` 不包含在內，尾段的 `to` 與查詢上界一致。各段回報 `frames`（所有落庫的列）、`valid`（有效幀）、`waveform`（帶波形的列）、`samples`、`framesPct`（實際幀數除以該段依 `frameMs` 推算的預期幀數，最高 100%）與 `waveformPct`（帶波形的列占該段幀數的比例）。`summary` 給空段數、空段百分比與最長連續空段（`longestEmptyBuckets`／`longestEmptyMs`／`longestEmptyFrom`）。沒資料的段標記 `empty`，空段超過一成回報 `many_empty_buckets`，全部皆空則回報 `no_frames` 且 `level: unknown`。

`get_event_similarity` 依事件開始時間套用 `from`（含）與 `to`（不含），再從符合條件的已存事件取最近 `limit` 筆（預設 10，最多 20）。兩個時間參數都可省略，省略的邊界在回傳中為 `null`。每筆事件取幀列範圍內最多 200 幀的波形，算三軸合成頻譜後重採樣成 `bins`（預設 8）個等寬頻帶並正規化成占比，再兩兩算餘弦相似度。相似度大於等於 `minSimilarity`（預設 0.9）的配對列在 `pairs`，並用連通分量分成 `groups`，其餘列在 `ungrouped`。每筆事件另附 `centroidHz`、`peakFrequencyHz`、`totalEnergy` 與 `sampleRateHz`。只有一筆可用波形時仍回傳該筆頻譜摘要，`pairs` 留空並回報 `too_few_events`。事件表缺失或篩選後沒有事件時，分別回報 `no_events_table` 或 `no_events`。相似度衡量頻譜形狀，判定振動來源仍需要其他證據。

**運維可用性**

`get_latency_profile` 採用與 `get_data_presence_map` 相同的分段方式，`buckets` 預設 48，只列出有裝置時間的段。每段回報 `from`、`to` 與「接收時間 − 裝置時間」的 `mean`／`p50`／`p95`／`min`／`max`。這段差值同時包含裝置時鐘偏差與網路或佇列延遲。`driftPerDayMs` 以各段均值做線性擬合後換算成每天的漂移量。`medianOffsetMs` 是各段 P50 的中間值，段數為偶數時取中間較大的一筆。`clockAheadFrames` 是裝置時間超前接收時間的幀數。

`get_alert_load_forecast` 用歷史資料回答「這個門檻加這個冷卻，一天會叫幾次」。它取出 `pga >= threshold` 的有效幀，依 `recv_at` 順序模擬 `cooldownMs` 冷卻：距離上一次警報不到冷卻時間的觸發算 `suppressed`，其餘算 `alerts`。回傳 `triggeredSharePct`（觸發幀占全部有效幀）、`alertsPerDay`、警報間隔的平均與中位數，以及依 `utcOffsetMinutes`（預設 480）分日的 `days` 明細。與 `get_adaptive_threshold` 的分工：那支建議門檻，這支評估門檻加上冷卻後的實際負載。超過 20,000 個觸發幀時只計前 20,000 個並回報 `truncated_scan`；區間不到一天時 `alertsPerDay` 只是外推，會回報 `short_span`。

`get_event_trend` 讀 `events` 表，按 `interval`（`day` 或 `week`，邊界依 `utcOffsetMinutes` 預設 480）分組，每組給事件數、峰值 PGA、平均持續時間與平均觸發幀數，另附 `total`、`eventsPerDay` 與 `busiest`（事件最多的那一組）。它看的是「已存事件」的發生率，不是所有振動：只有被 `save_alert` 或 `set_alert_rule` 自動捕捉存下來的候選才會計入。事件表不存在或區間內沒有事件時回傳空結果與 `no_events_table`／`no_events`，少於三筆時回報 `few_events`。

**事件目錄與屬性分析**

`get_event_catalog_summary` 讀 `events` 表，依 `by`（`category` 預設或 `source`）分組已存事件，每組給 `key`、`count`、`meanConfidence`、`maxPga`、`meanDurationMs`、`meanTriggeredFrames` 與 `latestAt`，依 `count` 降序排列；沒有該屬性標記的事件歸入 `key: "uncategorized"`。整體附 `total` 與 `labeled`（有該屬性標記的事件數）。有未標記事件時回報 `unlabeled_events` 且 `level: warning`；區間內沒有事件或事件表不存在時回傳空結果與 `no_events`／`no_events_table`。

`get_event_duplicates` 找出 `first_row_id`..`last_row_id` 幀列範圍重疊的已存事件對：重疊幀數為 `min(last_row_id) − max(first_row_id) + 1`，須大於 0 才計入。回報 `pairs`（`a`／`b` 事件 ID、`overlapFrames`、雙方 `detector` 與開始時間）、`duplicatePairs` 總數，`limit`（預設 10）限制回傳配對數。這是同一振動被不同偵測設定各存一次的線索，不代表兩筆都是真實獨立事件；幀列欄位為 `null` 的事件不參與比對。無重疊時回報 `no_overlaps`，無事件時回報 `no_events`。

`get_event_category_trend` 依 `interval`（`day` 預設或 `week`，週以週一為起點）與 `utcOffsetMinutes`（預設 480）分組，統計每個時段內各分類的事件數：`buckets` 每項含 `from`、`to`、`total` 與 `categories`（分類→筆數），`category` 為 `null` 的事件計入 `uncategorized`；整體附 `total` 與 `categories` 總計。所有事件都無分類標記時回報 `no_category`；無事件或事件表不存在時回傳空結果與 `no_events`／`no_events_table`。這三個工具只讀 `events` 表，不讀波形與身分資料。

**錄製連續性與恢復**

`get_recording_segments` 只採有效幀（離線、錯誤、空幀與無 PGA 的列不算），依接收時間排序後，兩幀相隔超過 `maxGapMs`（預設 1,500 ms，也就是約三個幀距）就切段。每段給 `from`／`to`／`durationMs`／`frames`／`samples`／`maxPga`，`segmentList` 依持續時間由長到短列出前 `limit` 段，`longest` 是最長的一段，`coveragePct` 是所有區段時長合計佔整個查詢範圍的百分比。每段尾端以最後一幀加一個 `frameMs` 估計，但不會越過下一段的起點或查詢範圍的 `to`，所以相鄰段不會重疊、覆蓋率不會超過 100%。只有一段時 `level` 為 `ok`；出現多段時為 `warning` 並回報 `recording_interrupted`，完全沒有有效幀時為 `unknown` 與 `no_frames`。把 `maxGapMs` 調大可以把短暫掉幀合併成同一段，適合用來回答「整段到底斷過幾次」；`coveragePct` 不考慮查詢範圍外是否本來就沒有資料。

`get_data_recovery` 彙整 `gap_log` 的缺口診斷（見 `get_gap_diagnostics` 的即時與歷史來源）：`counts` 依 `kind` 計數，`missingIds` 是所有缺號紀錄的總和，`reconnects`（`disconnect`）、`stalls`（`stall`）、`writerRetries`（`writer_retry`）與 `droppedFrames`（寫入重試期間掉落的幀）分別統計。`recoveredIds` 不是看裝置宣告了什麼範圍，而是逐幀核對：先由 `missing_ids` 的 `firstMissingId`–`lastMissingId` 記下被跳過的幀號（同一開機期間累積，`boot_change` 或 `receiver_stopped` 會清空，因為新開機可能重用幀號），再看之後的 `replay_frame` 或帶 `replayed: true` 的診斷，其 `frameId` 落在被跳過的範圍內、`replayed` 為真、且 `frames` 表裡確實有 `recv_at` 等於診斷時間、`frame_id` 與裝置時間都相符的那一列，才計入一次（同一幀號只算一次）。`recoveryPct` 是 `recoveredIds` 對 `missingIds` 的百分比。`incidents` 列出最近 `limit` 筆原始事件，最新在前。缺號沒有全部補回時回報 `unrecovered_ids`，有解碼失敗或掉幀時回報 `decode_errors`／`frames_dropped`，`gap_log` 表不存在或區間內沒有任何事件時回傳空結果與 `no_gap_log`／`no_incidents`。**只宣告重播範圍不算補回，核對的是真的寫進資料庫的重播幀；即使補回，也只代表那個幀號有了新的一列，不代表內容一定等於原本遺漏的那一幀。**

`get_restart_impact` 掃 `status_log` 的 `uptimeS`，相鄰兩列若後者較小就記為一次裝置重啟；每次重啟再去找該時間點之後的第一個有效幀，得到 `gapMs`。可觀察的終點 `observedTo` 取查詢 `to` 與現在時間（`now + 1`）的較小者。若之後有有效幀且間隔不超過 `graceMs`（預設 60,000 ms），`dataLost` 為 `false`；若間隔超過 `graceMs`，或到 `observedTo` 都還沒等到幀而 `observedTo` 已經超過 `at + graceMs`，`dataLost` 為 `true`；若還沒等到幀但 `observedTo` 仍在 `at + graceMs` 之內，則 `pending` 為 `true`、不算掉資料。`restartsWithDataLoss` 是有掉資料的重啟次數，`restartsPending` 是等待中的次數，`longestGapMs` 是已知缺口中的最大值，`restartList` 依 `limit` 由新到舊列出每次重啟的 `at`／`fromS`／`toS`／`nextFrameAt`／`gapMs`／`pending`／`dataLost`。`level` 為 `warning` 表示有 `restart_lost_data`，`unknown` 用於沒有狀態列或仍有等待中的重啟，否則為 `ok`。這裡的「缺口」是相對裝置回報的運行秒數而言；若裝置只間歇送出狀態列而實際資料一直進來，`gapMs` 會偏小而 `dataLost` 自然為 `false`。沒有狀態列時回 `no_status`，有狀態列但找不到運行秒數下降時回 `no_restarts` 且 `level` 為 `ok`。

**站點健康**

以下三個工具使用每分鐘的狀態紀錄，預設查最近 24 小時，`buckets` 預設 48，可設 2 到 500。只列出有可用讀數的區段。整段沒有可用讀數時回傳 `level: unknown` 和 `no_status`。

`get_memory_profile` 統計可用記憶體、歷史最低值與配置區塊數。`lowHeapWindows` 列出可用量不超過 `lowHeapBytes`（預設 16,384 位元組）的時段，預設列出最長的 20 段。`driftPerHourBytes` 以分段均值做線性擬合。`declinePct` 表示末段相對首段的變化率，下降至少 20% 時回報 `heap_declining`。短期下降也可能來自工作負載變化，判讀時可搭配任務數。

`get_cpu_profile` 分別以每個核心的有效讀數計算平均值。任一核心達 `busyPct`（預設 90%）就計入 `busyRows`，同一列只算一次。兩核心平均負載相差超過 25 個百分點時回報 `cpu_imbalance`。`busiest` 指出峰值所在區段。

`get_tilt_profile` 排除零向量，計算每段平均重力向量與正 Z 軸的夾角。`tiltChangeDeg` 是末段減首段的角度，`tiltRangeDeg` 是最大與最小角度之差。極差超過 `tiltLimitDeg`（預設 5°）時回報 `tilt_shift`。`leveledPct` 只計入有調平旗標的讀數，無旗標時為 `null`，低於 50% 時回報 `not_leveled`。

`get_power_profile` 與 `get_network_profile` 將查詢區間等分成 `buckets`（預設 48）段，只列出有讀數的段。`bucketMs` 是每段的理論寬度，可包含小數。低電壓與弱訊號讀數相距不超過兩分鐘時可併成一段，期間若出現正常讀數就結束該段。異常區段的 `to` 為最後一筆異常讀數後一分鐘或查詢上界，取較早者。`durationMs` 依 `from` 和 `to` 計算，反映每分鐘一次的狀態取樣。

`get_power_profile` 讀取 `status_log` 的 `vin` 和 `iin`，分別統計 `mean`、`min` 和 `max`。只有電流讀數的列也會納入。`brownouts` 統計電壓小於或等於 `lowVoltage`（預設 4.5）的區段，回報區段數、最長時長，以及按長度排序的前 `limit` 段。`voltageRange` 是各段電壓均值的最小值、最大值與極差。低電壓區段和極差超過 0.5 分別觸發 `brownout` 和 `unstable_voltage`，任一警示都會將 `level` 設為 `warning`。完全沒有電壓或電流讀數時回報 `no_status`。

`get_network_profile` 逐段統計 `status_log.rssi` 的 `mean`、`p50`、`p95`、`min` 和 `max`，其中分位數採最近秩法。RSSI 小於或等於 `weakRssi`（預設 −80 dBm）時列入弱訊號區段。`gap_log` 的 `disconnect`、`stall` 和 `receiver_stopped` 分別列為 `disconnects`、`stalls` 和 `receiverStops`，對應 `reconnects`、`receiver_stalls` 和 `receiver_stopped` 警示。有弱訊號區段或接收端異常就回報 `level: warning`。缺少 RSSI 讀數時也會回報 `no_status`。這個工具使用數值狀態和接收端診斷，可在 `--db-identity` 關閉時使用。

`get_daily_digest` 依 `utcOffsetMinutes`（預設 480）彙整最多 366 個當地日。`date` 是當地日期，`from` 和 `to` 是每天實際納入查詢的 UTC 起訖時間。每列回報 `frames`、`validFrames`、`coveragePct`（有效幀除以 `frameMs` 推算的預期幀數，最高 100%）、`maxPga`、`triggeredFrames`（PGA ≥ `threshold`）、`events`（以 `start_at` 落在哪一天計算）、`restarts`（略過缺少 `uptime_s` 的列）、`gapIncidents` 和 `missingIds`。每日覆蓋率低於 95% 且有幀時，當日與整體 `warnings` 都包含 `low_coverage`。整體結果另附 `totals` 和 `worstDay`（有幀且覆蓋率最低的一天）。缺少 `events` 或 `gap_log` 表時，對應的計數為零。

每一幀 DATA 在 SQLite 存一列，STATUS 按接收當下的分鐘存一列。主執行緒收到解碼結果就更新 RAM、串流訂閱和 PGA 告警。SQLite 的波形打包、批次交易和保留期清理在獨立執行緒執行。即使 SQLite 在等待寫鎖，`get_sample_window`、`get_latest_samples` 和 `get_connection_status` 仍可使用。啟動後 RAM 從空白開始，預設保留 30 分鐘，最多 3,600 幀，密集補送或自訂較小的 `--history-cap` 會縮短可用時間。

待寫佇列獨立於即時波形暫存。每 500 ms 或累積 64 筆送出一批，收到提交成功的回覆才釋放。失敗時保留該批、依序重試，重試間隔上限 5 秒。佇列最多 7,200 筆（含狀態與診斷），超量或等候逾 30 分鐘時淘汰最舊的等待項，保留正在提交或重試的批次。`db.writer` 顯示 `pending`、`pendingFrames`、`oldestPendingMs`、`retries`、`lastError`、`lastCommitAt` 和丟棄計數。`--history-cap` 不調整待寫上限。

歷史查詢會等候呼叫前已接收的資料提交，等待超過 5 秒會回報逾時，寫入仍會重試。一般停止時先停止收流，再等候最多 10 秒排空待寫資料。強制結束、斷電或排空失敗可能遺失未提交的資料。若寫入執行緒異常退出，查看 `writer_stopped` 並重啟服務以恢復持久化。

| 項目 | 預設 |
|---|---|
| 檔案路徑 | Windows `%LOCALAPPDATA%\es-net-mcp\data.db`；macOS `~/Library/Application Support/es-net-mcp/data.db`；Linux `~/.local/share/es-net-mcp/data.db` |
| 保留天數 | 7 天（啟動與每分鐘自動清理，`0` = 永久保留） |
| 每幀內容 | `ts`/`recv_at`/`frame_id`/`n`/`intensity`/`a`/`pga`/三軸 RMS 與峰值/感測器旗標，波形以 float32 交錯打包成 BLOB（每樣本 12 bytes，50 Hz 約 6 MB/小時含索引） |

```bash
node server.mjs --db ./history.db              # 自訂檔案
node server.mjs --db-retention-days 30         # 保留 30 天
node server.mjs --no-db                        # 關閉持久化（純即時）
ES_NET_DB=off ES_NET_DB_RETENTION_DAYS=0 node server.mjs
```

> `node:sqlite` 需要 Node >= 22.5（Node 23.4 起免 `--experimental-sqlite`）。在較舊的 Node 上伺服器照常運作，只是資料庫停用，`get_db_stats` 會回報原因。

SQLite 採用 WAL 模式。`frames` 保存波形，`status_log` 保存數值狀態，`gap_log` 保存缺幀診斷並沿用相同保留天數，`meta` 保存幀數。舊資料庫首次開啟時會自動建立診斷表和時間索引。

`status_log` 另存 status v3 的 `heapDetail`（`heap_alloc`／`heap_blocks_alloc`／`heap_blocks_free`）與 `level`（`gx`／`gy`／`gz` 重力向量、`leveled` 水平旗標）。v1／v2 裝置或尚未收到 v3 狀態時這些欄位為 `NULL`，不會補 0。舊資料庫在開啟時會自動補上這些欄位（`ALTER TABLE ADD COLUMN`，只增不減），既有列不受影響。

### 身分欄位：預設不存，要存請自己開

`status_log` 刻意只留數值（heap/RSSI/CPU/電源/任務數、以及上面的 v3 數值與重力向量）。SSID、BSSID、IP、gateway、netmask、DNS、auth、PHY、TX power、斷線原因、hostname、chipId、model、fw 這些**識別資訊預設完全不落地**，即使 `--no-redact` 也一樣。

要留存才加 `--db-identity`（或 `ES_NET_DB_IDENTITY=1`），此時每分鐘寫一列到 `net_log` 表：

```bash
node server.mjs --ip <DEVICE_IP> --db-identity              # 連同識別資訊一起存
node server.mjs --ip <DEVICE_IP> --db-identity --no-redact # 存原始值
node server.mjs --ip <DEVICE_IP> --no-db-identity          # 明確關閉（預設值）
```

`net_log` 只在有 `--db-identity` 時才會被查詢與清理；`get_identity` 讀取最後一列，且**仍受脫敏控制**（脫敏開時 SSID 為 `***`、IP 為 `192.168.x.x`）。要匯出完整識別紀錄請自行用 sqlite 工具讀 `net_log`。

**保留期與批次匯出**

`get_retention_impact` 估算某個保留期截止點會刪掉什麼：`before`（ISO 或 epoch ms）直接給截止點，或 `keepDays`（>0）以 `now - keepDays 天` 計算；兩者都沒給時預設 `keepDays` 7，兩者都給時以 `before` 為準。回傳 `cutoff`、各表（`frames`、`status`、`gaps`、`events`）的 `removable`／`total`（幀另附 `pctRemovable`），以及 `eventsLosingFrames`：`start_at >= cutoff` 但幀列範圍內已無足夠保留幀的事件，區分為 `partial`（部分殘缺）與 `missing`（全部殘缺）。這是只讀估算，不會真的刪除任何資料；`events` 或 `gap_log` 表不存在時回空計數與 `no_events_table` 警示，截止點在未來時回報 `cutoff_in_future`。

`get_event_review_queue` 列出 `from`（含）至 `to`（不含）內待人工檢視的已存事件：判定原因包括 `uncategorized`（無分類）、`no_source`（無來源）、`low_confidence`（信心度缺失或低於 `minConfidence`，預設 0.5）與 `duplicate`（幀列範圍與另一筆重疊，附 `overlapWith`）。依原因數多寡、再依開始時間新到舊排序，`limit`（預設 20，最多 200）限制回傳筆數；`total` 是符合條件的事件總數。無事件或事件表不存在時回空結果與 `no_events`／`no_events_table`；全部事件都已標記時回報 `all_labeled`。

`export_events` 把符合 `from`／`to`、`minPga`、`category`、`source` 篩選條件的已存事件目錄（僅 metadata，不含波形）批次匯出成單一 CSV 或 JSONL 檔，`limit` 預設 500、最多 500 列，`order` 預設 `desc`。未指定 `path` 時寫到系統暫存目錄的 `es-net-events-<毫秒時間戳>.<format>`，開檔用獨佔模式（`wx`），既有檔案不會被覆蓋。無符合事件時不留檔，回報 `empty: true`、`path: null`。CSV 欄位包括 `eventId`、`start`、`end`、`durationMs`、`maxPga`、`triggeredFrames`、`category`、`confidence`、`source`、`notes`、`detector`；含逗號、引號或換行的欄位會以 CSV 引號規則跳脫。JSONL 每列為同一組欄位的 JSON 物件。

**門檻整備與事件標註**

`get_threshold_sweep` 一次評估多個門檻：對每個 `thresholds`（預設 `[2, 4, 8, 16]`，上限 12 個）套用 `cooldownMs`（預設 30000）與 `utcOffsetMinutes`（預設 480），回傳各門檻的觸發幀數、警報數、被抑制次數、警報率與警報間隔。成本與 `thresholds` 個數成正比，掃描量大時應縮短區間或減少門檻數；`truncated_scan` 表示觸發幀已達掃描上限，結果只計前 20000 個觸發幀。

`get_threshold_drift` 把區間切成 `windows` 個等長視窗（預設 12），逐視窗以 `quantile`（預設 0.99）與 `margin`（預設 2）計算建議門檻，回傳每視窗的 `recommended` 與來源、首末有效值、`changePct`（首末建議門檻的百分比變化）與 `changePerDay`。`changePct` 超過 50% 會標 `unstable_threshold`，屬背景明顯變化而非門檻本身的建議；空視窗回 `recommended: null` 並標 `windows_without_data`（全部空為 `no_frames`）。

`update_events` 批次更新已存事件的 `category`、`confidence`（0–1）、`source`、`notes`；`clear` 列出的欄位會設為 `null`，且優先於同名的設定值。只改標記，不動幀、偵測設定與事件起訖。找不到的 `eventIds` 會列入 `missing`，不影響其他 id 的寫入；空 `eventIds`、非法 `clear` 欄位或沒有任何要設／要清的內容會直接拒絕。

**視覺化資料**

`get_spectrogram` 把區間切成 `windows` 個等長視窗（預設 24），逐視窗計算三軸（或指定 `axis`）頻譜並相加，依 `bins`（預設 16）切成等寬頻帶，回傳每視窗各頻帶的絕對能量（`psd[k] * df` 的加總，未正規化）與 `totalEnergy`。`maxHz` 預設為 `min(25, Nyquist)`，`highHz` 與 `binHz` 依實際採樣率決定。波形不足 8 個樣本的視窗標 `missing: true`、`bands: []`；全部無波形為 `no_waveform`、部分缺失為 `windows_without_waveform`。

`get_pga_histogram` 以資料最小值與最大值為界，使用對數等寬分箱（`bins` 預設 20），回傳各箱邊界、計數與 `pct`；分箱在資料庫端以聚合查詢完成，長區間不會把全部 PGA 載入記憶體。最小值為 0 時以最大值的千分之一作為正數下界，0 值歸入第一箱，回傳的 `min` 仍是真實最小值。`maxPga` 可排除高於該值的幀。全部值相同時會把上界擴大至 `max * 1.001` 以維持非退化區間，所有值落入 bin 0。無幀時回報 `no_frames`。

`get_activity_heatmap` 以 `utcOffsetMinutes`（預設 480，台灣 UTC+8）換算當地日期與小時，回傳範圍涵蓋的每個當地日（連續日填滿，中間無資料的日子亦回傳 24 個零值格）、每日 `total`、各小時格的 `count` 與 `maxPga`，以及 `peak`（計數最大的格，同數取較早者）。無幀時回報 `no_frames`，範圍超過 92 天時回報 `many_days`。

## 常駐 daemon 與 attach 模式

MCP client（例如 magpie）是**隨選啟動**伺服器的：沒人呼叫工具，程序就不存在。但這個服務同時負責錄影（SSE → SQLite）與 FDSN，若跟著 MCP 一起生死，client 一重開就斷資料。

`1.16.0` 起可以把兩件事拆開：

| 角色 | 啟動方式 | 做什麼 |
|---|---|---|
| daemon | 開機常駐（工作排程器 / nssm / 手動） | 連裝置、寫 DB、跑 FDSN，並在 `--mcp-port` 上提供 MCP JSON-RPC |
| attach | MCP client 隨選啟動 | 只把 stdio 的 JSON-RPC 轉發給 daemon；不開 DB、不連裝置、不開 FDSN |

```bash
# daemon：常駐，錄影 + FDSN + MCP over HTTP
npx -y es-net-mcp@1.16.0 --ip 192.168.50.10 --fdsn --mcp-port 3031

# attach：MCP client 的 stdio 進入點
npx -y es-net-mcp@1.16.0 --attach http://127.0.0.1:3031
```

`--mcp-port` 只綁 `127.0.0.1`，不對外暴露；`GET /health` 可確認 daemon 還活著：

```bash
curl http://127.0.0.1:3031/health
# {"ok":true,"pid":12345,"version":"1.16.0","uptimeS":3600}
```

HTTP `/mcp` 不會把例外訊息、stack trace、SQL 或伺服器路徑回傳給客戶端。格式錯誤回 400 `invalid JSON`，超過 4 MB 回 413 `request body too large`，其他伺服器內部例外回 500 `internal server error`；完整例外只記在 daemon 的 stderr。

daemon 沒起來時，attach 會對每個請求回 JSON-RPC 錯誤（`-32000 es-net daemon unreachable`），不會靜默失敗。

**注意**：同一台機器只能有一個 daemon 連裝置 —— 兩個進程會各自開一條 SSE，把同一批 frame 重複寫進資料庫。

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

- [`server.mjs`](./server.mjs) — MCP JSON-RPC 進入點、即時視窗、警報與執行緒管理
- [`sse-worker.mjs`](./sse-worker.mjs) — 獨立 SSE 接收、續傳與缺幀判斷
- [`live-buffer.mjs`](./live-buffer.mjs) — 30 分鐘環形暫存與診斷查詢
- [`async-store.mjs`](./async-store.mjs) 和 [`db-worker.mjs`](./db-worker.mjs) — 待寫佇列、確認回覆、重試與 SQLite 執行緒
- [`attach.mjs`](./attach.mjs) — `--attach` 的 stdio↔HTTP 橋接：讓常駐 daemon 與隨選 MCP client 分離
- [`package.json`](./package.json) — `bin` + `files` 白名單，`npx -y es-net-mcp` 與安裝指令皆由此設定
- [`decode.mjs`](./decode.mjs) — info/status/data 二進位封包解碼器（含 CRC、Exp-Golomb、`redact()`；info v1–v4、status v1–v6）
- [`dashboard.mjs`](./dashboard.mjs) — 官網儀表板指標：RSSI 等級、傾斜角、auth/PHY/斷線原因標籤、RMS/峰值、震度歷史、串流統計
- [`db.mjs`](./db.mjs) — 本地 SQLite 歷史（`node:sqlite`）：建表/批次寫入/查詢/匯出/保留期清理，模組缺失時自動降級為停用
- [`mseed.mjs`](./mseed.mjs) — miniSEED v2.4 編碼器（4096-byte records、float32，三軸波形寫檔，零 npm 依賴）
- [`analysis.mjs`](./analysis.mjs) 與 [`analysis-worker.mjs`](./analysis-worker.mjs) — 歷史分析工具定義、查詢、振動偵測與背景執行
- [`events.mjs`](./events.mjs) — 已存振動候選的工具定義與回放介面（存進 SQLite 的 `events` 表，回放以幀列範圍為準）
- [`alerts.mjs`](./alerts.mjs) — 即時 PGA 警報規則、冷卻抑制、MCP 通知與 webhook 派送（狀態只在記憶體）
- [`config.mjs`](./config.mjs) — `--config` JSON 設定檔載入與 MCP 工具參數的 JSON-Schema 子集驗證
- [`fixtures.mjs`](./fixtures.mjs) — 測試用 DATA 幀編碼器（對應 `decode.mjs` 的 Exp-Golomb 規則），可合成裝置串流
- [`test-config.mjs`](./test-config.mjs) — 設定檔鍵值/型別/範圍與 `validateArgs` 的通過及錯誤案例
- [`test-analysis.mjs`](./test-analysis.mjs) — 合成歷史資料、分析結果、時間邊界及 MCP JSON-RPC 測試
- [`test-live.mjs`](./test-live.mjs) — 以假 SSE 裝置驅動真實 server：環滿仍可串流、重播去重、停滯重連、SQLite 補回與串流匯出
- [`test-decode.mjs`](./test-decode.mjs) — 離線合成樣本驗證解碼器（含 v3 細項、v4 health/crash、v5 stackSize）+ 儀表板指標 + 脫敏（樣本為合成資料，非實機擷取）
- [`test-db.mjs`](./test-db.mjs) — 資料庫測試：寫入/查詢/篩選/波形還原/匯出/重開後仍在
