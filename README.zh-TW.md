[English](README.md) · [简体中文](README.zh-CN.md) · **繁體中文** · [日本語](README.ja.md)

# AG-UI SSE Inspector

![Chrome Manifest V3](https://img.shields.io/badge/manifest-v3-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

一個用於即時檢查、除錯與彙總 [AG-UI 協定](https://github.com/ag-ui-protocol/ag-ui)事件串流的 Chrome DevTools 擴充功能（Manifest V3）。

AG-UI 後端以 SSE 或 NDJSON 事件的形式串流輸出代理活動——文字訊息、工具呼叫、狀態修補、推理過程等。這類串流在 Network 面板裡很難追蹤：事件以原始資料區塊的形式抵達，而你真正關心的內容其實是數百個增量（delta）*彙總之後*的結果。AG-UI SSE Inspector 在源頭擷取事件串流，列出每個事件，並為你還原出最終的訊息、工具呼叫與狀態。

![事件檢視——依類別著色的即時 AG-UI 事件串流與 JSON 負載詳情](docs/screenshots/events-view.png)

## 功能特色

**即時事件擷取**
- 在 `document_start` 階段於頁面主世界（MAIN world）中 hook `fetch()` 與 `EventSource`，即使串流在 DevTools 開啟之前就已開始，也能完整擷取。
- 可識別 `text/event-stream`、`application/x-ndjson`、`text/x-ndjson`、`application/stream+json` 與 `application/jsonl`——同時檢查回應的 `Content-Type` 與請求的 `Accept` 標頭（對回傳 `*/*` 的代理伺服器很有用）。
- 透過嗅探串流的前幾個位元組，自動區分 SSE 與 NDJSON 兩種框架格式。

**事件檢視（Events）**
- 每個事件都帶有依類別著色的事件類型徽章（lifecycle / text / tool / state / reasoning）。
- 支援依事件類型、依連線篩選，以及跨事件負載的全文搜尋。
- 詳細資料面板提供語法高亮、可摺疊的 JSON 樹；自動展開 JSON 編碼的字串，對格式損壞的 JSON 做盡力而為的美化輸出。

**彙總檢視（Aggregated）**

將串流增量還原為最終結果：
- 文字與推理訊息 → 串接所有增量並以 Markdown 渲染。
- 工具呼叫 → 從增量中重建參數（同時相容增量式與累積式兩種 delta 模式），並與工具結果一併展示。
- `STATE_SNAPSHOT` + `STATE_DELTA` → 透過 JSON Patch（RFC 6902）合併。
- Activity 快照 + 增量 → 以同樣方式合併。
- 依連線隔離並去除重複，平行或重試的連線不會污染彙總結果。

**穩定可靠的 hook**
- hook 透過屬性 getter 固定自身，頁面腳本與其他擴充功能無法在事後覆寫它。
- 狀態列指示器即時顯示 hook 健康狀態；看門狗會在 hook 遺失時自動重新注入。
- 有界事件佇列（5,000 筆）並附溢位計數——失控的串流不會耗盡記憶體。

**歷史訊息擷取**
- 在即時串流之外，還能識別會話歷史的 JSON 回應（pydantic-ai 的 `message_history` 結構，或原始 AG-UI 事件陣列）。
- 歷史直接在 **Aggregated** 檢視中還原——訊息、附結果的工具呼叫、最新狀態快照——並帶有 `HISTORY` 徽章；不偽造任何合成事件。
- 當即時串流續跑執行緒而未攜帶自己的快照時，以最新的歷史 `STATE_SNAPSHOT` 作為狀態彙總的基線。
- 在連線篩選器中選取某個串流連線時，歷史合併範圍會收窄到同一會話（依 `threadId` ↔ `conversation_id` 比對）；選取歷史條目則只顯示該歷史。
- 工具列 **History** 開關可按頁面關閉嗅探；**Import** 支援手動匯入歷史 JSON 檔案。

**極簡佔用**
- `permissions` 為空陣列；`<all_urls>` 主機權限僅用於向你檢查的頁面注入擷取 hook。
- 純 JavaScript 實作，無相依套件，無建置步驟。

## 安裝

### 從 Chrome 線上應用程式商店安裝

即將推出。

### 從原始碼安裝（開發人員模式）

1. 複製本儲存庫：
   ```bash
   git clone https://github.com/TheHtmler/AGUI-SSE-Inspector.git
   ```
2. 在 Chrome 中開啟 `chrome://extensions`（Edge 為 `edge://extensions`）。
3. 啟用**開發人員模式**（右上角開關）。
4. 點擊**載入未封裝項目**，選擇複製下來的資料夾。
5. 開啟 DevTools，即可看到 **AG-UI SSE** 面板。

支援 Chrome、Edge 及其他相容 Manifest V3 DevTools 擴充功能的 Chromium 瀏覽器。

## 使用方式

1. 開啟一個與 AG-UI 代理通訊的頁面（例如使用 CopilotKit 或 AG-UI `HttpAgent` 建構的應用程式）。
2. 開啟 DevTools → 切換到 **AG-UI SSE** 分頁。
3. 觸發一次代理執行。事件會即時出現在 **Events** 分頁中；點擊任一列可檢視完整負載。
4. 切換到 **Aggregated** 分頁，檢視還原後的訊息、工具呼叫、狀態與 Activity。
5. 使用類型篩選、連線篩選與搜尋框縮小範圍。**Clear** 按鈕可清空擷取內容。
6. 重新載入頁面會開始一次全新的擷取——上一次載入的事件、聚合卡片與連線都會被清除。勾選 **Preserve log** 可跨重新載入保留它們，此時會插入 `PAGE_NAVIGATED` 標記事件以標示每次載入的起點。

> 提示：hook 會注入到所有框架（`all_frames`），因此執行於 iframe 中的代理同樣可以被擷取。

**檢視任一事件的完整 JSON 負載：**

![事件詳情——所選事件的完整 JSON 負載](docs/screenshots/event-detail.png)

**串流增量，彙總為最終結果：**

![彙總檢視——從增量重建的訊息、工具呼叫、推理與狀態](docs/screenshots/aggregated-view.png)

## 運作原理

```
┌─ 受檢頁面（MAIN world）────────────────────┐
│ injected.js hook fetch / EventSource       │
│   → 解析 SSE 與 NDJSON 資料區塊             │
│   → 將事件推入 __AGUI_SSE_QUEUE__          │
└──────────────────┬─────────────────────────┘
                   │ 透過 chrome.devtools.inspectedWindow.eval 輪詢
┌──────────────────▼─────────────────────────┐
│ devtools.js  — 註冊面板、hook 看門狗與重新注入 │
│ panel.js     — 事件清單、JSON 樹、彙總引擎     │
└────────────────────────────────────────────┘
```

- **`injected.js`**——內容腳本，先於任何頁面腳本在頁面主世界中執行。它包裝 `window.fetch` 與 `window.EventSource`，將串流回應旁路給解析器，並把解析出的事件推入 `window.__AGUI_SSE_QUEUE__`。
- **`devtools/devtools.js`**——建立 DevTools 面板並對 hook 做健康檢查；當內容腳本未能執行時（例如在擴充功能載入之前就已開啟的頁面），退回以 `eval` 方式注入。
- **`devtools/panel.js`**——以自適應間隔輪詢佇列（事件流動時自動加速），渲染事件清單與 JSON 樹，並執行彙總引擎（訊息串接、工具參數重建、RFC 6902 JSON Patch）。

## 開發

沒有建置步驟——直接編輯檔案，然後在 `chrome://extensions` 點擊重新載入按鈕，再重新開啟 DevTools 即可。

```
├── manifest.json          # MV3 資訊清單
├── injected.js            # 頁面內容 hook：攔截 fetch / EventSource + 歷史訊息嗅探
├── devtools/
│   ├── devtools.js        # 面板註冊 + hook 看門狗
│   ├── history.js         # 歷史載荷檢測與轉換（純函式，可用 Node 測試）
│   ├── panel.html/.css/.js
├── tests/                 # node --test 單元測試 + 手動驗證 demo 頁
└── icons/
```

## 隱私

所有處理都在你的瀏覽器本機完成。本擴充功能不收集任何資料，自身也不發起任何網路請求——它只觀察受檢頁面本就在產生的事件串流。

## 參與貢獻

歡迎提交 Issue 與 Pull Request——無論是 bug 回報、功能建議還是翻譯。對於較大的變更，請先開 Issue 討論你的想法。

## 授權條款

[MIT](LICENSE) © 2026 TheHtmler
