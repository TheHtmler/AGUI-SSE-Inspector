# History Message Capture & History+Live Merge — Design

Date: 2026-08-07
Status: Approved (pending implementation plan)

## Background

AG-UI SSE Inspector currently captures only live streams (SSE / NDJSON). AG-UI
applications also load **conversation history** when a chat page opens — in the
target application this is a plain JSON REST response (`application/json`, not a
stream). The AG-UI protocol standardizes the live event stream but **not** the
history persistence format, so history support is built around the observed
real-world payload shape.

Goal:

1. Intercept history responses and reconstruct them in the **Aggregated** view
   (complete messages, tool calls with results, state snapshots).
2. Merge history with the live stream: history groups appear first, live groups
   append; live `STATE_DELTA` applies on top of the latest history
   `STATE_SNAPSHOT` when the live stream does not send its own snapshot.

Non-goals (v1):

- Reconstructing per-delta events for history (impossible — original delta
  chunking and timing are not recoverable). History contributes **one**
  `HISTORY_LOADED` marker event to the Events view.
- Automatic thread/conversation correlation UI (grouping by `conversation_id`
  vs live `threadId`). Dedup by message/tool-call id is in scope; explicit
  thread grouping is future work.
- URL whitelist configuration (approach B). Revisit only if shape sniffing
  produces false positives in practice.
- Persisting UI toggles (would require the `storage` permission; the manifest
  keeps an empty `permissions` array).

## Key findings from the real case

The target backend's history payload (sanitized sample provided by the user)
is the **pydantic-ai message format**, consistent with AG-UI's first-party
Pydantic AI integration:

- Top level: `{ id, agent_name, session_name, message_history: [...],
  event_history, conversation-scoped fields, ... }`.
- Each `message_history` item: `{ kind: "request" | "response", parts: [...],
  run_id, conversation_id, timestamp, state?, finish_reason? }`.
- Part kinds observed:
  - `user-prompt` (in `request`): `content` is an array of `{ text, type }`.
  - `text` (in `response`): complete assistant text in `content`; `id` is null.
  - `tool-call` (in `response`): `tool_name`, `tool_call_id`, and `args` —
    `args` may be a **JSON string or an object**.
  - `tool-return` (in `request`): `tool_call_id`, `outcome`, and `content` —
    content may be a **string, object, or array** (e.g. `[{ image_url }]`).
- Parts carry AG-UI events in `part.metadata` (observed: full `STATE_SNAPSHOT`
  objects with `raw_event: null`).
- Top-level `event_history` exists and was `null` in the sample; if populated
  with AG-UI events, the Events view can be restored from it.
- Ordering quirks: part-level timestamps within one message can be **out of
  order** (observed descending tool-return timestamps); sort by part timestamp,
  falling back to the message timestamp, then array index.
- `run_id` changes per turn; `conversation_id` is constant per conversation —
  it is the correlation key.

## Architecture

```
page: JSON response ──► injected.js sniff (detect only) ──► __AGUI_SSE_QUEUE__
                                                                │ eval poll
devtools: panel.js poll ──► history.js convert ──► state.histories
                                                      │
                                                      ▼
                                   computeAggregated(): history groups + live
                                   groups, state baseline merge, id dedup
```

Three layers, each independently understandable and testable:

1. **Capture layer** (`injected.js`, page world): detects candidate history
   responses and enqueues them. No conversion logic page-side.
2. **Conversion layer** (`devtools/history.js`, new, pure functions, no DOM):
   shape detection (for the manual-import path) and payload → aggregated-group
   conversion. Unit-testable in Node.
3. **Presentation layer** (`devtools/panel.js`): stores histories, merges them
   into the Aggregated view, adds the Events-view marker, toolbar toggle and
   import button.

## Capture layer — `injected.js`

- In `hookedFetch`'s response handler, add a branch: if the response is **not**
  a stream, its Content-Type contains `application/json`, and
  `window.__AGUI_HISTORY_ENABLED__ !== false`, call
  `captureHistoryCandidate(response.clone(), method, url)`.
- `captureHistoryCandidate`:
  - Skip early if the `content-length` header exceeds 5 MB.
  - Read the body text asynchronously (off the page's code path; the clone
    means the page is unaffected). Skip if the text exceeds 5 MB.
  - `JSON.parse`; on failure, return silently.
  - Run `detectHistoryPayload(parsed)`; on a match, `pushToQueue({
    msgType: 'history', connId, url, method, format, payload, timestamp })`
    where `connId` is `method + ' ' + url` (same convention as streams).
- `detectHistoryPayload(json)` returns:
  - `'message-history'` — object with a non-empty `message_history` array
    where every sampled element (first 5) has `kind` of `'request'`/`'response'`
    and an array `parts`.
  - `'event-list'` — non-empty array where every sampled element (first 5) has
    a string `type` present in the known AG-UI event-type set.
  - `null` otherwise.
- The detector exists in two places: page-side in `injected.js` (gate before
  enqueueing, keeps the queue clean) and panel-side in `history.js` (for
  manual import). It is ~15 lines; keep the two copies in sync (comment at
  both sites).
- New global flag `window.__AGUI_HISTORY_ENABLED__` (default enabled when
  unset). The panel sets it via `inspectedWindow.eval` when the user toggles.
- EventSource hook: unchanged.

Note on transport size: a history payload travels page → panel as one queue
item inside the eval-polled batch; the 5 MB cap keeps the eval result sane.

## Conversion layer — `devtools/history.js` (new)

Pure functions, no DOM access, loaded via `<script src>` before `panel.js`:

- `detectHistoryPayload(json)` — same signatures as above.
- `convertMessageHistory(payload)` →
  `{ conversationId, sessionName, agentName, groups, latestStateSnapshot, events }`:
  - Flatten `message_history` to `(message, part)` pairs; sort by part
    timestamp → message timestamp → original index.
  - `user-prompt` → text group `{ role: 'user', result: content[].text
    joined with '\n' }`.
  - `text` (response) → text group `{ role: 'assistant', result: content }`.
    `part.id` is null in history, so synthesize `hist-{run_id}-{seq}`.
  - `tool-call` → tool group keyed by `tool_call_id`; `args` kept as object,
    or parsed from string when possible (fallback: raw string, mirroring the
    existing tool-args strategies).
  - `tool-return` → attach to the group with the same `tool_call_id`:
    `toolResult` holds the raw content — string | object | array — so the
    existing Tool Result renderer works unchanged; the outcome is preserved as
    `toolOutcome`. If no matching call exists, create a result-only orphan
    group (tolerate, never drop).
  - Collect AG-UI events from `part.metadata`; `latestStateSnapshot` = the
    `STATE_SNAPSHOT` with the max timestamp.
  - If top-level `event_history` is a non-empty `'event-list'`, return it as
    `events`; otherwise `events: []`.
  - Every group gets `source: 'history'`, `deltaCount: 0`, `completed: true`,
    `events: []`, and its real `timestamp`.

## Presentation layer — `devtools/panel.js` (+ `panel.html` / `panel.css`)

- New `state.histories: []` holding
  `{ connId, url, timestamp, conversationId, groups, latestStateSnapshot, events, raw }`.
- Poll handles `msgType: 'history'`:
  - Convert via `history.js`; push to `state.histories`.
  - Register the connId in `state.connections` (existing connection filter
    keeps working).
  - Append **one** `HISTORY_LOADED` marker event to `state.events`
    (`{ type: 'HISTORY_LOADED', url, messageCount, conversationId, payload }`)
    — the Events-view anchor; selecting it shows the raw payload in the
    existing detail-pane JSON tree (same depth-limited rendering as any large
    event today). Add `HISTORY_LOADED: 'other'` to `TYPE_CATEGORIES` and a
    `getEventSummary` case (`msgs:N conv:{shortId}`).
  - If the payload carried `events` (from `event_history`), ingest them into
    `state.events` under this connId as real AG-UI events.
- `computeAggregated()` merge rules:
  - Output order: history groups (sorted by timestamp), then live groups.
  - **Dedup:** if a live group and a history group share the same
    `toolCallId`/`messageId`, merge into one group: union of `events`, live
    content wins for `result` when present, `source` stays `'history'` with a
    merged badge.
  - **State baseline:** if no live `STATE_SNAPSHOT` exists, seed state
    aggregation with the most recent `latestStateSnapshot` across histories,
    then apply live `STATE_DELTA`s on top. A live snapshot replaces the
    history baseline.
- Toolbar (`panel.html`/`panel.css`):
  - "History" toggle (checkbox, default on) → eval-sets
    `window.__AGUI_HISTORY_ENABLED__`.
  - "Import JSON" button → hidden `<input type="file"
    accept=".json,application/json">`; the file is read with FileReader, run
    through `detectHistoryPayload` + conversion, and ingested exactly like a
    captured history, with `connId` set to `'IMPORT ' + filename` and the
    current time as timestamp. An unrecognized file shows a brief error in the
    status bar. This is the debugging path for formats the sniffer misses.
- Aggregated cards for history groups get a `HISTORY` badge; otherwise reuse
  existing rendering (Markdown for text, JSON tree for tool/state).

## Error handling

- JSON parse failure or oversize body: skip silently (page-side
  `console.debug` only).
- Missing/malformed fields: tolerate per part; never let one bad part drop the
  whole payload. Orphan tool-returns become standalone result-only groups.
- Queue overflow protection already exists (5,000 entries + counter).
- The history flag defaults to on; if sniffing ever causes trouble on a page,
  the user can turn it off without reloading the extension.

## Testing

The project has no test infrastructure; keep it that way except for the
conversion layer, which is pure and worth pinning down:

- `tests/history.test.mjs` — runs with `node --test` (built-in `node:test` +
  `node:assert`, zero dependencies). Loads `devtools/history.js` directly.
- `tests/fixtures/message-history.sample.json` — a sanitized trim of the real
  case provided by the user.
- Cases: tool-call/tool-return pairing by `tool_call_id`; out-of-order part
  sorting; `args` as string vs object; `tool-return` content as string vs
  object vs array; metadata `STATE_SNAPSHOT` extraction (latest wins); orphan
  tool-return tolerance; `detectHistoryPayload` accept/reject paths.

No tests for `injected.js`/`panel.js` (DOM/Chrome-API bound), consistent with
the current project.

## File changes

- `injected.js` — history capture branch, page-side detector, enable flag.
- `devtools/history.js` — **new**, detector + converter (pure).
- `devtools/panel.html` — script tag, toolbar toggle + import input.
- `devtools/panel.js` — `state.histories`, poll branch, merge rules, marker
  event, toolbar wiring.
- `devtools/panel.css` — HISTORY badge, toolbar additions.
- `tests/history.test.mjs`, `tests/fixtures/message-history.sample.json` — new.
- `README.md` — brief feature mention (Events/Aggregated sections + How It
  Works diagram note).

## Future work (explicitly out of scope)

- Thread/conversation grouping UI keyed by `conversation_id` ↔ live
  `RUN_STARTED.threadId`.
- URL whitelist mode if sniffing false-positives appear.
- Persisted settings via the `storage` permission.
- Additional history format converters beyond pydantic-ai (the converter layer
  is the seam for them).
