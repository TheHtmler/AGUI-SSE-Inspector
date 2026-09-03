**English** · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md)

# AG-UI SSE Inspector

![Chrome Manifest V3](https://img.shields.io/badge/manifest-v3-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

A Chrome DevTools extension (Manifest V3) for inspecting, debugging, and aggregating [AG-UI protocol](https://github.com/ag-ui-protocol/ag-ui) event streams in real time.

AG-UI backends stream agent activity — text messages, tool calls, state patches, reasoning — as SSE or NDJSON events. These streams are painful to follow in the Network tab: events arrive as raw chunks, and the payload you actually care about is the *aggregation* of hundreds of deltas. AG-UI SSE Inspector captures the stream at the source, lists every event, and reassembles the final messages, tool calls, and state for you.

![Events view — the live AG-UI event stream with categorized type badges and JSON payload detail](docs/screenshots/events-view.png)

## Features

**Live event capture**
- Hooks `fetch()` and `EventSource` in the page's main world at `document_start`, so streams are captured even when they start before DevTools opens.
- Detects `text/event-stream`, `application/x-ndjson`, `text/x-ndjson`, `application/stream+json`, and `application/jsonl` — by response `Content-Type` *or* by the request's `Accept` header (useful when proxies return `*/*`).
- Automatically distinguishes SSE framing from NDJSON framing by sniffing the first bytes of the stream.

**Events view**
- Every event listed with categorized type badges (lifecycle / text / tool / state / reasoning).
- Filter by event type or connection; full-text search across event payloads.
- Detail pane with a syntax-highlighted, collapsible JSON tree; JSON-encoded strings are auto-expanded, malformed JSON is best-effort pretty-printed.

**Aggregated view**

Reassembles streaming deltas into final results:
- Text & reasoning messages → deltas joined and rendered as Markdown.
- Tool calls → arguments reconstructed from deltas (handles both incremental and accumulated delta patterns), shown together with the tool result.
- `STATE_SNAPSHOT` + `STATE_DELTA` → merged via JSON Patch (RFC 6902).
- Activity snapshots + deltas → merged the same way.
- Per-connection isolation and de-duplication, so parallel or retried connections don't corrupt the aggregation.

**Robust hooking**
- The hook pins itself with a property getter, so page scripts and other extensions can't overwrite it afterwards.
- A status-bar indicator shows hook health; a watchdog re-injects the hook if it is ever lost.
- Bounded event queue (5,000 entries) with an overflow counter — a runaway stream can't exhaust memory.

**History capture**
- Detects conversation-history JSON responses (pydantic-ai `message_history` shape, or raw AG-UI event arrays) alongside live streams.
- History is reconstructed directly in the **Aggregated** view — messages, tool calls with results, and the latest state snapshot — marked with a `HISTORY` badge; no synthetic events are fabricated.
- The latest history `STATE_SNAPSHOT` seeds state aggregation when a live stream continues a thread without sending its own snapshot.
- Selecting a stream connection in the connection filter narrows merged history to the same session (matched via `threadId` ↔ `conversation_id`); selecting a history entry shows that history alone.
- Toolbar **History** toggle turns sniffing off per page; **Import** loads a history JSON file by hand.

**Minimal footprint**
- Empty `permissions` array; `<all_urls>` host access is used only to inject the capture hook into the pages you inspect.
- Plain JavaScript, no dependencies, no build step.

## Installation

### From the Chrome Web Store

Coming soon.

### From source (developer mode)

1. Clone this repository:
   ```bash
   git clone https://github.com/TheHtmler/AGUI-SSE-Inspector.git
   ```
2. Open `chrome://extensions` in Chrome (or `edge://extensions` in Edge).
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the cloned folder.
5. Open DevTools — the **AG-UI SSE** panel is now available.

Works in Chrome, Edge, and other Chromium browsers that support Manifest V3 DevTools extensions.

## Usage

1. Open a page that talks to an AG-UI agent (e.g. an app built with CopilotKit or an AG-UI `HttpAgent`).
2. Open DevTools → the **AG-UI SSE** tab.
3. Trigger an agent run. Events appear live in the **Events** tab; click any row to inspect its full payload.
4. Switch to **Aggregated** to see the reconstructed messages, tool calls, state, and activities.
5. Use the type filter, connection filter, and search box to narrow things down. **Clear** resets the capture.
6. Reloading the page starts a fresh capture — events, aggregated cards, and connections from the previous load are dropped. Check **Preserve log** to keep them across reloads; a `PAGE_NAVIGATED` marker then shows where each load began.

> Tip: the hook is installed in every frame (`all_frames`), so agents running inside iframes are captured too.

**Inspect the full JSON payload of any event:**

![Event detail — full JSON payload of a selected event](docs/screenshots/event-detail.png)

**Streaming deltas, reassembled into final results:**

![Aggregated view — messages, tool calls, reasoning, and state reconstructed from deltas](docs/screenshots/aggregated-view.png)

## How It Works

```
┌─ inspected page (MAIN world) ─────────────┐
│ injected.js hooks fetch / EventSource     │
│   → parses SSE & NDJSON chunks            │
│   → pushes events to __AGUI_SSE_QUEUE__   │
└──────────────────┬────────────────────────┘
                   │ polled via chrome.devtools.inspectedWindow.eval
┌──────────────────▼────────────────────────┐
│ devtools.js  — panel registration,        │
│                hook watchdog & re-inject  │
│ panel.js     — event list, JSON tree,     │
│                aggregation engine         │
└───────────────────────────────────────────┘
```

- **`injected.js`** — content script running in the page's main world before any page script. It wraps `window.fetch` and `window.EventSource`, tees streaming responses into a parser, and pushes parsed events onto `window.__AGUI_SSE_QUEUE__`.
- **`devtools/devtools.js`** — creates the DevTools panel and health-checks the hook, falling back to `eval` injection if the content script didn't run (e.g. the page was open before the extension loaded).
- **`devtools/panel.js`** — polls the queue with an adaptive interval (faster while events are flowing), renders the event list and JSON tree, and runs the aggregation engine (message joining, tool-argument reconstruction, RFC 6902 JSON Patch).

## Development

No build step — edit the files, click the reload button on `chrome://extensions`, and reopen DevTools.

```
├── manifest.json          # MV3 manifest
├── injected.js            # page-context hook: fetch / EventSource interception + history sniffing
├── devtools/
│   ├── devtools.js        # panel registration + hook watchdog
│   ├── history.js         # history payload detection & conversion (pure, Node-testable)
│   ├── panel.html/.css/.js
├── tests/                 # node --test unit tests + manual demo page
└── icons/
```

## Privacy

Everything runs locally in your browser. The extension collects no data and makes no network requests of its own — it only observes streams that the inspected page already produces.

## Contributing

Issues and pull requests are welcome — bug reports, feature ideas, and translations alike. For larger changes, please open an issue first to discuss what you have in mind.

## License

[MIT](LICENSE) © 2026 TheHtmler
