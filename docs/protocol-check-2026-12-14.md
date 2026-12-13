# ES-Pro 協定檢查（2026-12-14）

以台灣時間 04:30–04:45 讀取的官方儀表板程式與 ES-Pro 韌體 `26w50h` 實測為準。上次記錄的韌體為 `26w50f`，舊儀表板檔案這次回傳 HTTP 404。以下差異以先前的實測紀錄為基準。 [官方入口](https://es-dashboard.exptech.dev/device.js) · [本次儀表板](https://es-dashboard.exptech.dev/assets/index-CMmxBiJd.js) · [上次儀表板](https://es-dashboard.exptech.dev/assets/index-5XFbbpLn.js)

## 裝置與串流

- `GET /devices` 實測回傳 HTTP 200。JSON 欄位為 `self`、`owner` 與 `devices`，清單只有一筆 ES-Pro，含 `id`、`model`、`ip`、`web`。官方儀表板用它填裝置選單。 [實機裝置清單](http://192.168.50.10/devices) · [官方儀表板 `pr()`](https://es-dashboard.exptech.dev/assets/index-CMmxBiJd.js)
- `/` 與 `/index.html` 都回傳帶有 `esnet-device` 標記的入口頁。官方儀表板依此識別目前開在裝置頁。 [實機首頁](http://192.168.50.10/) · [官方儀表板 `rr()`](https://es-dashboard.exptech.dev/assets/index-CMmxBiJd.js)
- `/events` 可同時建立至少三條連線。串流帶有 `: boot` 與 `: replay` 註解。實測用 `?last=14498` 重連，裝置回報 `: replay 14499-14502`，依序補送四幀後銜接即時資料。先前記錄只統計註解行數，這次確認了實際續傳行為。 [實機串流](http://192.168.50.10/events) · [官方儀表板 `resumeId()`](https://es-dashboard.exptech.dev/assets/index-CMmxBiJd.js)
- 官方解碼器接受 INFO v1–v4、STATUS v1–v6。實機在 8.7 秒內送出 INFO v4 一幀、STATUS v6 五幀、DATA 18 幀，工作區解碼器全部讀取成功。STATUS v6 仍在任務堆疊大小之後讀取以 0.1 秒為單位的 OLED 清醒時間。 [官方儀表板 `gi()`／`ai()`](https://es-dashboard.exptech.dev/assets/index-CMmxBiJd.js) · [實機串流](http://192.168.50.10/events)

## 設定

- `GET /settings` 實測維持六個欄位。這次為 `has_oled=true`、`has_buzzer=true`、`oled_sleep=false`、`oled_awake_s=0`、`buzz1=2`、`buzz2=4`。官方設定頁顯示螢幕休眠、亮屏倒數與兩級蜂鳴器警報。開啟休眠後，偵測到晃動會亮屏 60 秒，再次晃動會重新計時。 [實機設定](http://192.168.50.10/settings) · [官方儀表板 `ho()`](https://es-dashboard.exptech.dev/assets/index-CMmxBiJd.js)
- 官方儲存按鈕會送 `POST /settings`，帶 `X-ES-Settings: 1`，並以表單送出硬體支援的欄位 `oled_sleep`、`buzz1`、`buzz2`。兩級警報都開啟時，前端要求第二級高於第一級。實測以原值寫回（`oled_sleep=0`、`buzz1=2`、`buzz2=4`）得到 `applied: true`，寫入前後設定相同，表示這台韌體接受該請求；跨來源限制仍未實測。 [官方儀表板 `Hr()`／`ho()`](https://es-dashboard.exptech.dev/assets/index-CMmxBiJd.js)

## MCP 驗證

工作區的五組測試全部通過。新增的 `get_device_settings`、`list_devices` 與 `set_device_settings` 已對實機驗證。目前連線中的 ES-Net MCP 是已發佈的 1.2.0，可接收 DATA，仍回報 `STATUS bad version 6`，且工具回報尚未取得 INFO 或 STATUS；要讓它使用 v4–v6 解碼器，需改用它指向本專案或更新已發佈版本。 [專案解碼器](../decode.mjs) · [串流客戶端](../server.mjs)
