# History Message Capture & History+Live Merge — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the extension to capture conversation-history JSON responses (pydantic-ai `message_history` shape), reconstruct them in the Aggregated view, and merge them with the live event stream (history first, live appends, state baseline from history).

**Architecture:** Three layers per the spec — page-side capture in `injected.js` (detect + enqueue only), a new pure conversion module `devtools/history.js` (dual-loaded: classic script in the panel, `module.exports` for Node tests), and presentation changes in `devtools/panel.js` (merge into `computeAggregated`, one `HISTORY_LOADED` marker event, toolbar toggle + import).

**Tech Stack:** Chrome MV3 extension, plain JavaScript (no dependencies, no build step), Node built-in test runner (`node --test`, zero deps) for the conversion layer only.

**Spec:** `docs/superpowers/specs/2026-08-07-history-message-capture-design.md`

## Global Constraints

- `manifest.json` unchanged: `permissions` stays `[]`, no new permissions.
- No third-party dependencies anywhere; no build step.
- `injected.js` and `devtools/history.js` are written ES5-compatible (`var`, `function`) — both run in constrained contexts (page world / dual browser+Node).
- The history detector exists in two places — page-side in `injected.js` and panel-side in `devtools/history.js` — as **verbatim copies** with a `Keep in sync` comment at both sites.
- History body cap constant: `MAX_HISTORY_BYTES = 5 * 1024 * 1024`.
- Commit style: conventional commits as in repo history (`feat:`, `test:`, `docs:`).
- Run tests with `node --test` from the repo root.

### Shared interface contracts (referenced by later tasks)

`devtools/history.js` exposes (as `window.AGUIHistory` in the panel and `module.exports` in Node):

```
detectHistoryPayload(json) -> 'message-history' | 'event-list' | null
convertMessageHistory(payload) -> ConvertedHistory
KNOWN_EVENT_TYPES: string[]
```

`ConvertedHistory`:

```
{
  conversationId: string | null,
  sessionName: string | null,
  agentName: string | null,
  groups: Group[],                       // sorted by part timestamp ascending
  latestStateSnapshot: { type: 'STATE_SNAPSHOT', snapshot: object, timestamp: number } | null,
  events: object[]                       // AG-UI events from top-level event_history, else []
}
```

`Group` (matches the shape `renderAggregated()` in `panel.js` already consumes; `toolResult` holds the **raw** tool-return content — string | object | array — so the existing Tool Result renderer works unchanged; `toolOutcome` preserves the return's `outcome`):

```
{
  type: 'text' | 'tool',
  title: string,                         // 'Text Message' | 'Tool Call: <name>' | 'Tool Result (unmatched): <name>'
  id: string,                            // tool_call_id for tools; synthesized 'hist-<run_id>-<seq>' for text
  role: 'user' | 'assistant',            // text groups only
  result: string | object | null,        // text content, or parsed tool args
  resultType: 'text' | 'json',
  toolResult: string | object | array | null,   // tool groups only
  toolOutcome: string | null,                   // tool groups only
  deltaCount: 0,
  completed: true,
  events: [],
  source: 'history',
  timestamp: number                      // ms epoch, from part/message timestamp
}
```

`panel.js` gains `ingestHistory(msg)` where `msg` is the queue item
`{ msgType: 'history', connId, url, method, format, payload, timestamp }`.

---

### Task 1: Test harness, fixture, and `detectHistoryPayload`

**Files:**
- Create: `tests/fixtures/message-history.sample.json`
- Create: `tests/history.test.mjs`
- Create: `devtools/history.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `detectHistoryPayload`, `KNOWN_EVENT_TYPES` (see Global Constraints). Tasks 2–3 add `convertMessageHistory` to the same file; Task 4 copies the detector into `injected.js`.

- [ ] **Step 1: Verify Node is available**

Run: `node --version`
Expected: v18.13 or later (built-in test runner with directory discovery). If missing, stop and tell the user.

- [ ] **Step 2: Write the sanitized fixture**

This is a trimmed, desensitized copy of the real case from the spec, keeping every structural quirk: out-of-order part timestamps, `args` as string vs object, `tool-return` content as string vs object, two `STATE_SNAPSHOT` metadata entries, missing part timestamp (falls back to message timestamp), `event_history: null`.

Create `tests/fixtures/message-history.sample.json`:

```json
{
  "id": 16461,
  "agent_name": "creative-agent",
  "session_name": "夏季连衣裙东南亚素材策略",
  "message_history": [
    {
      "kind": "request",
      "parts": [
        {
          "content": [{ "text": "夏季连衣裙东南亚素材策略", "type": "text" }],
          "part_kind": "user-prompt",
          "timestamp": "2026-08-07T08:14:01.917210Z"
        }
      ],
      "run_id": "run-1",
      "metadata": null,
      "timestamp": "2026-08-07T08:14:01.974146Z",
      "conversation_id": "conv-1"
    },
    {
      "kind": "response",
      "parts": [
        { "id": null, "content": "正在梳理商品信息...", "part_kind": "text" },
        {
          "id": null,
          "args": "{\"path\": \"/workspace/shared/case1upload.jpg\"}",
          "part_kind": "tool-call",
          "timestamp": "2026-08-07T08:14:14.026000Z",
          "tool_name": "read_media_file",
          "tool_call_id": "call-1"
        },
        {
          "id": null,
          "args": { "spec": "{}", "type": "form", "title": "请选择创意路径" },
          "part_kind": "tool-call",
          "timestamp": "2026-08-07T08:14:15.000000Z",
          "tool_name": "ask_user",
          "tool_call_id": "call-2",
          "metadata": [
            {
              "type": "STATE_SNAPSHOT",
              "snapshot": { "artifact_seq": 0, "approvals_acked": [] },
              "raw_event": null,
              "timestamp": 1786090501845
            }
          ]
        }
      ],
      "state": "complete",
      "run_id": "run-1",
      "metadata": null,
      "timestamp": "2026-08-07T08:14:06.318725Z",
      "finish_reason": "tool_call",
      "conversation_id": "conv-1"
    },
    {
      "kind": "request",
      "parts": [
        {
          "content": "result A",
          "outcome": "success",
          "part_kind": "tool-return",
          "timestamp": "2026-08-07T08:14:21.284989Z",
          "tool_name": "read_media_file",
          "tool_call_id": "call-1"
        },
        {
          "content": { "submitted": true },
          "outcome": "success",
          "part_kind": "tool-return",
          "timestamp": "2026-08-07T08:14:17.893478Z",
          "tool_name": "ask_user",
          "tool_call_id": "call-2"
        }
      ],
      "run_id": "run-1",
      "metadata": null,
      "timestamp": "2026-08-07T08:14:21.287022Z",
      "conversation_id": "conv-1"
    },
    {
      "kind": "response",
      "parts": [
        {
          "id": null,
          "content": "4 张创意卡片已全部生成并提交。\n\n<task_finished />",
          "part_kind": "text",
          "metadata": [
            {
              "type": "STATE_SNAPSHOT",
              "snapshot": { "artifact_seq": 3, "approvals_acked": ["call-2"] },
              "raw_event": null,
              "timestamp": 1786091159174
            }
          ]
        }
      ],
      "state": "complete",
      "run_id": "run-1",
      "metadata": null,
      "timestamp": "2026-08-07T08:25:54.397843Z",
      "finish_reason": "stop",
      "conversation_id": "conv-1"
    }
  ],
  "compressed_messages": null,
  "event_history": null,
  "message_count": 4
}
```

- [ ] **Step 3: Write the failing detection tests**

Create `tests/history.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import AGUIHistory from '../devtools/history.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'message-history.sample.json'), 'utf8')
);

test('detects message-history payloads', () => {
  assert.equal(AGUIHistory.detectHistoryPayload(fixture), 'message-history');
});

test('detects event-list payloads', () => {
  assert.equal(
    AGUIHistory.detectHistoryPayload([
      { type: 'RUN_STARTED', threadId: 't', runId: 'r' },
      { type: 'TEXT_MESSAGE_START', messageId: 'm' },
    ]),
    'event-list'
  );
});

test('rejects non-history payloads', () => {
  assert.equal(AGUIHistory.detectHistoryPayload(null), null);
  assert.equal(AGUIHistory.detectHistoryPayload({}), null);
  assert.equal(AGUIHistory.detectHistoryPayload([]), null);
  assert.equal(AGUIHistory.detectHistoryPayload([{ type: 'NOT_A_REAL_TYPE' }]), null);
  assert.equal(AGUIHistory.detectHistoryPayload({ message_history: 'nope' }), null);
  assert.equal(
    AGUIHistory.detectHistoryPayload({ message_history: [{ kind: 'weird', parts: [] }] }),
    null
  );
});
```

- [ ] **Step 4: Run tests to verify they fail**

Run: `node --test`
Expected: FAIL — cannot find module `../devtools/history.js`.

- [ ] **Step 5: Implement `devtools/history.js` (module skeleton + detector)**

```js
// AG-UI SSE Inspector — history payload detection & conversion.
// Pure functions, no DOM access. Dual-loaded:
//   - panel.html as a classic script  -> window.AGUIHistory
//   - tests via Node                  -> module.exports
(function (root) {
  'use strict';

  // Keep in sync with the page-side copy in injected.js.
  var KNOWN_EVENT_TYPES = [
    'RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR', 'STEP_STARTED', 'STEP_FINISHED',
    'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'TEXT_MESSAGE_CHUNK',
    'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'TOOL_CALL_CHUNK',
    'STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT',
    'REASONING_START', 'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT',
    'REASONING_MESSAGE_END', 'REASONING_MESSAGE_CHUNK', 'REASONING_END',
    'REASONING_ENCRYPTED_VALUE',
    'ACTIVITY_SNAPSHOT', 'ACTIVITY_DELTA', 'RAW', 'CUSTOM',
  ];

  function isKnownEventType(t) {
    return KNOWN_EVENT_TYPES.indexOf(t) !== -1;
  }

  // Returns 'message-history' | 'event-list' | null.
  // Keep in sync with the page-side copy in injected.js.
  function detectHistoryPayload(json) {
    if (!json || typeof json !== 'object') return null;

    if (Array.isArray(json)) {
      if (json.length === 0) return null;
      var evSample = json.slice(0, 5);
      var allEvents = evSample.every(function (e) {
        return e && typeof e === 'object' && typeof e.type === 'string' && isKnownEventType(e.type);
      });
      return allEvents ? 'event-list' : null;
    }

    if (Array.isArray(json.message_history) && json.message_history.length > 0) {
      var msgSample = json.message_history.slice(0, 5);
      var allMessages = msgSample.every(function (m) {
        return m && typeof m === 'object' &&
          (m.kind === 'request' || m.kind === 'response') &&
          Array.isArray(m.parts);
      });
      return allMessages ? 'message-history' : null;
    }

    return null;
  }

  var api = {
    KNOWN_EVENT_TYPES: KNOWN_EVENT_TYPES,
    detectHistoryPayload: detectHistoryPayload,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.AGUIHistory = api;
})(typeof self !== 'undefined' ? self : globalThis);
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `node --test`
Expected: PASS — 3 tests.

- [ ] **Step 7: Commit**

```bash
git add devtools/history.js tests/history.test.mjs tests/fixtures/message-history.sample.json
git commit -m "feat: add history payload detector with test harness"
```

---

### Task 2: `convertMessageHistory` — message & tool groups

**Files:**
- Modify: `devtools/history.js`
- Test: `tests/history.test.mjs`

**Interfaces:**
- Consumes: `detectHistoryPayload` (Task 1).
- Produces: `convertMessageHistory` returning the `Group[]` contract in Global Constraints (this task fills `groups`; `latestStateSnapshot`/`events`/meta fields are Task 3 — for now return them as `null`/`[]`/stub values so the shape is complete).

- [ ] **Step 1: Append failing tests to `tests/history.test.mjs`**

```js
test('converts user-prompt and text parts into text groups', () => {
  const { groups } = AGUIHistory.convertMessageHistory(fixture);
  const texts = groups.filter((g) => g.type === 'text');
  assert.equal(texts.length, 3);
  assert.equal(texts[0].role, 'user');
  assert.equal(texts[0].result, '夏季连衣裙东南亚素材策略');
  assert.equal(texts[1].role, 'assistant');
  assert.equal(texts[1].result, '正在梳理商品信息...');
  assert.equal(texts[2].result, '4 张创意卡片已全部生成并提交。\n\n<task_finished />');
  for (const g of groups) {
    assert.equal(g.source, 'history');
    assert.equal(g.completed, true);
    assert.equal(g.deltaCount, 0);
    assert.deepEqual(g.events, []);
  }
});

test('pairs tool-call and tool-return by tool_call_id', () => {
  const { groups } = AGUIHistory.convertMessageHistory(fixture);
  const tools = groups.filter((g) => g.type === 'tool');
  assert.equal(tools.length, 2);

  const call1 = tools.find((g) => g.id === 'call-1');
  assert.equal(call1.title, 'Tool Call: read_media_file');
  assert.deepEqual(call1.result, { path: '/workspace/shared/case1upload.jpg' }); // args string parsed
  assert.equal(call1.toolResult, 'result A');
  assert.equal(call1.toolOutcome, 'success');

  const call2 = tools.find((g) => g.id === 'call-2');
  assert.deepEqual(call2.result, { spec: '{}', type: 'form', title: '请选择创意路径' }); // args object kept
  assert.deepEqual(call2.toolResult, { submitted: true });
});

test('sorts groups by part timestamp, not array order', () => {
  const { groups } = AGUIHistory.convertMessageHistory(fixture);
  // text part without its own timestamp falls back to the message timestamp.
  assert.deepEqual(
    groups.map((g) => g.id),
    ['hist-run-1-0', 'hist-run-1-1', 'call-1', 'call-2', 'hist-run-1-2']
  );
  for (let i = 1; i < groups.length; i++) {
    assert.ok(groups[i].timestamp >= groups[i - 1].timestamp);
  }
});

test('tolerates orphan tool-returns as standalone groups', () => {
  const payload = {
    message_history: [
      {
        kind: 'request',
        parts: [
          {
            content: 'orphan result',
            outcome: 'success',
            part_kind: 'tool-return',
            timestamp: '2026-08-07T09:00:00Z',
            tool_name: 'mystery_tool',
            tool_call_id: 'call-orphan',
          },
        ],
        run_id: 'run-x',
        timestamp: '2026-08-07T09:00:01Z',
        conversation_id: 'conv-x',
      },
    ],
  };
  const { groups } = AGUIHistory.convertMessageHistory(payload);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, 'Tool Result (unmatched): mystery_tool');
  assert.equal(groups[0].toolResult, 'orphan result');
  assert.equal(groups[0].result, null);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test`
Expected: FAIL — `AGUIHistory.convertMessageHistory is not a function`.

- [ ] **Step 3: Implement `convertMessageHistory` in `devtools/history.js`**

Insert before the `var api = ...` block, and add `convertMessageHistory: convertMessageHistory` to the `api` object:

```js
  function userPromptText(part) {
    if (Array.isArray(part.content)) {
      return part.content
        .map(function (c) { return c && typeof c.text === 'string' ? c.text : ''; })
        .filter(Boolean)
        .join('\n');
    }
    return typeof part.content === 'string' ? part.content : '';
  }

  function parseArgs(args) {
    if (args && typeof args === 'object') return args;
    if (typeof args === 'string') {
      try { return JSON.parse(args); } catch (_) { return args; }
    }
    return args == null ? '' : String(args);
  }

  // pydantic-ai message_history payload -> ConvertedHistory (see plan contract).
  function convertMessageHistory(payload) {
    var messages = (payload && Array.isArray(payload.message_history)) ? payload.message_history : [];
    var conversationId = null;
    var entries = [];

    // Flatten to (message, part) entries; sort by part timestamp, falling
    // back to the message timestamp, then to original order.
    for (var i = 0; i < messages.length; i++) {
      var msg = messages[i] || {};
      if (!conversationId && msg.conversation_id) conversationId = msg.conversation_id;
      var parts = Array.isArray(msg.parts) ? msg.parts : [];
      for (var j = 0; j < parts.length; j++) {
        var part = parts[j] || {};
        entries.push({
          time: Date.parse(part.timestamp) || Date.parse(msg.timestamp) || 0,
          seq: entries.length,
          msg: msg,
          part: part,
        });
      }
    }
    entries.sort(function (a, b) { return (a.time - b.time) || (a.seq - b.seq); });

    var groups = [];
    var toolByCallId = {};
    var metaEvents = [];
    var textSeq = 0;
    var toolSeq = 0;
    var returnSeq = 0;

    for (var k = 0; k < entries.length; k++) {
      var e = entries[k];
      var p = e.part;

      // AG-UI events embedded in part metadata (e.g. STATE_SNAPSHOT).
      if (Array.isArray(p.metadata)) {
        for (var m = 0; m < p.metadata.length; m++) {
          var ev = p.metadata[m];
          if (ev && typeof ev === 'object' && typeof ev.type === 'string') metaEvents.push(ev);
        }
      }

      if (p.part_kind === 'user-prompt' || p.part_kind === 'text') {
        var isUser = p.part_kind === 'user-prompt';
        var text = isUser
          ? userPromptText(p)
          : (typeof p.content === 'string' ? p.content : JSON.stringify(p.content));
        groups.push({
          type: 'text',
          title: 'Text Message',
          id: 'hist-' + (e.msg.run_id || 'norun') + '-' + (textSeq++),
          role: isUser ? 'user' : 'assistant',
          result: text,
          resultType: 'text',
          deltaCount: 0,
          completed: true,
          events: [],
          source: 'history',
          timestamp: e.time,
        });
      } else if (p.part_kind === 'tool-call') {
        var argsResult = parseArgs(p.args);
        var toolGroup = {
          type: 'tool',
          title: 'Tool Call: ' + (p.tool_name || '?'),
          id: p.tool_call_id || ('hist-tool-' + (toolSeq++)),
          result: argsResult,
          resultType: (argsResult && typeof argsResult === 'object') ? 'json' : 'text',
          toolResult: null,
          toolOutcome: null,
          deltaCount: 0,
          completed: true,
          events: [],
          source: 'history',
          timestamp: e.time,
        };
        groups.push(toolGroup);
        if (p.tool_call_id) toolByCallId[p.tool_call_id] = toolGroup;
      } else if (p.part_kind === 'tool-return') {
        var target = p.tool_call_id ? toolByCallId[p.tool_call_id] : null;
        if (target) {
          target.toolResult = p.content !== undefined ? p.content : null;
          target.toolOutcome = p.outcome || null;
        } else {
          // Orphan return (call not in this payload / arrived earlier):
          // keep it as a standalone result-only group; never drop data.
          groups.push({
            type: 'tool',
            title: 'Tool Result (unmatched): ' + (p.tool_name || '?'),
            id: p.tool_call_id || ('hist-return-' + (returnSeq++)),
            result: null,
            resultType: 'json',
            toolResult: p.content !== undefined ? p.content : null,
            toolOutcome: p.outcome || null,
            deltaCount: 0,
            completed: true,
            events: [],
            source: 'history',
            timestamp: e.time,
          });
        }
      }
      // Unknown part_kind values are ignored by design.
    }

    // Task 3 fills these in; shape is complete already.
    return {
      conversationId: conversationId,
      sessionName: payload.session_name || null,
      agentName: payload.agent_name || null,
      groups: groups,
      latestStateSnapshot: null,
      events: [],
      _metaEvents: metaEvents,
    };
  }
```

Note: `_metaEvents` is a temporary internal field so Task 3's diff stays small; Task 3 removes it from the returned object.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test`
Expected: PASS — 7 tests.

- [ ] **Step 5: Commit**

```bash
git add devtools/history.js tests/history.test.mjs
git commit -m "feat: convert pydantic-ai history into aggregated groups"
```

---

### Task 3: `convertMessageHistory` — state snapshots, `event_history`, meta fields

**Files:**
- Modify: `devtools/history.js`
- Test: `tests/history.test.mjs`

**Interfaces:**
- Consumes: `convertMessageHistory` (Task 2).
- Produces: final `ConvertedHistory` contract — `latestStateSnapshot` (raw metadata event object, not just the snapshot), `events`, `conversationId`/`sessionName`/`agentName`; `_metaEvents` removed.

- [ ] **Step 1: Append failing tests to `tests/history.test.mjs`**

```js
test('extracts the latest STATE_SNAPSHOT from part metadata', () => {
  const { latestStateSnapshot } = AGUIHistory.convertMessageHistory(fixture);
  assert.equal(latestStateSnapshot.type, 'STATE_SNAPSHOT');
  assert.equal(latestStateSnapshot.timestamp, 1786091159174); // later of the two
  assert.equal(latestStateSnapshot.snapshot.artifact_seq, 3);
});

test('returns empty events when event_history is null', () => {
  const { events } = AGUIHistory.convertMessageHistory(fixture);
  assert.deepEqual(events, []);
});

test('passes through a populated event_history as events', () => {
  const payload = {
    message_history: fixture.message_history,
    event_history: [
      { type: 'RUN_STARTED', threadId: 'conv-1', runId: 'run-1', timestamp: 1786090441000 },
      { type: 'RUN_FINISHED', threadId: 'conv-1', runId: 'run-1', timestamp: 1786091159000 },
    ],
  };
  const { events } = AGUIHistory.convertMessageHistory(payload);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'RUN_STARTED');
});

test('extracts conversation metadata', () => {
  const converted = AGUIHistory.convertMessageHistory(fixture);
  assert.equal(converted.conversationId, 'conv-1');
  assert.equal(converted.sessionName, '夏季连衣裙东南亚素材策略');
  assert.equal(converted.agentName, 'creative-agent');
  assert.equal(converted._metaEvents, undefined); // internal field must not leak
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test`
Expected: FAIL — `latestStateSnapshot` is null, `_metaEvents` is defined.

- [ ] **Step 3: Implement in `devtools/history.js`**

Replace the return block of `convertMessageHistory` (the `// Task 3 fills these in…` section) with:

```js
    var latestStateSnapshot = null;
    for (var s = 0; s < metaEvents.length; s++) {
      var sev = metaEvents[s];
      if (sev.type === 'STATE_SNAPSHOT' &&
          (!latestStateSnapshot || (sev.timestamp || 0) > (latestStateSnapshot.timestamp || 0))) {
        latestStateSnapshot = sev;
      }
    }

    var events = detectHistoryPayload(payload && payload.event_history) === 'event-list'
      ? payload.event_history
      : [];

    return {
      conversationId: conversationId,
      sessionName: payload.session_name || null,
      agentName: payload.agent_name || null,
      groups: groups,
      latestStateSnapshot: latestStateSnapshot,
      events: events,
    };
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test`
Expected: PASS — 11 tests.

- [ ] **Step 5: Commit**

```bash
git add devtools/history.js tests/history.test.mjs
git commit -m "feat: extract state snapshots and event_history from history payloads"
```

---

### Task 4: `injected.js` — history capture branch

**Files:**
- Modify: `injected.js`
- Create: `tests/manual/history-demo.html`

**Interfaces:**
- Consumes: the detector contract from Task 1 (verbatim copy).
- Produces: queue items `{ msgType: 'history', connId, url, method, format, payload, timestamp }` consumed by Task 5's `ingestHistory`; global flag `window.__AGUI_HISTORY_ENABLED__` (default on when unset) toggled by Task 7.

- [ ] **Step 1: Add the page-side detector copy to `injected.js`**

Insert after the `isStreamContentType` function (after line 58):

```js
  // Keep in sync with the panel-side copy in devtools/history.js.
  var KNOWN_EVENT_TYPES = [
    'RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR', 'STEP_STARTED', 'STEP_FINISHED',
    'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'TEXT_MESSAGE_CHUNK',
    'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'TOOL_CALL_CHUNK',
    'STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT',
    'REASONING_START', 'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT',
    'REASONING_MESSAGE_END', 'REASONING_MESSAGE_CHUNK', 'REASONING_END',
    'REASONING_ENCRYPTED_VALUE',
    'ACTIVITY_SNAPSHOT', 'ACTIVITY_DELTA', 'RAW', 'CUSTOM',
  ];

  function isKnownEventType(t) {
    return KNOWN_EVENT_TYPES.indexOf(t) !== -1;
  }

  // Returns 'message-history' | 'event-list' | null.
  // Keep in sync with the panel-side copy in devtools/history.js.
  function detectHistoryPayload(json) {
    if (!json || typeof json !== 'object') return null;

    if (Array.isArray(json)) {
      if (json.length === 0) return null;
      var evSample = json.slice(0, 5);
      var allEvents = evSample.every(function (e) {
        return e && typeof e === 'object' && typeof e.type === 'string' && isKnownEventType(e.type);
      });
      return allEvents ? 'event-list' : null;
    }

    if (Array.isArray(json.message_history) && json.message_history.length > 0) {
      var msgSample = json.message_history.slice(0, 5);
      var allMessages = msgSample.every(function (m) {
        return m && typeof m === 'object' &&
          (m.kind === 'request' || m.kind === 'response') &&
          Array.isArray(m.parts);
      });
      return allMessages ? 'message-history' : null;
    }

    return null;
  }

  var MAX_HISTORY_BYTES = 5 * 1024 * 1024;

  // Reads a plain-JSON response body and enqueues it when it looks like
  // conversation history. Runs off the page's code path via response.clone().
  function captureHistoryCandidate(clonedResponse, method, url) {
    var len = parseInt(clonedResponse.headers.get('content-length') || '0', 10);
    if (len > MAX_HISTORY_BYTES) return;
    clonedResponse.text().then(function (text) {
      try {
        if (text.length > MAX_HISTORY_BYTES) return;
        var json = JSON.parse(text);
        var format = detectHistoryPayload(json);
        if (!format) return;
        pushToQueue({
          msgType: 'history',
          connId: method + ' ' + url,
          url: url,
          method: method,
          format: format,
          payload: json,
          timestamp: Date.now(),
        });
      } catch (e) {
        console.debug('[AG-UI] history candidate skipped:', e);
      }
    }).catch(function () {});
  }
```

- [ ] **Step 2: Wire the branch into the fetch hook**

In `injected.js`, the response handler (currently lines 118–136) becomes:

```js
      return originalFetch.apply(ctx, args).then(function (response) {
        try {
          var ct = response.headers.get('content-type') || '';
          // Accept either signal — sometimes proxies don't set the response
          // content-type correctly (e.g. AG-UI returning `*/*`).
          var isStream = isStreamContentType(ct) || (requestedStream && !!response.body);
          if (isStream) {
            captureSSEStream(response.clone(), method, url);
          } else if (window.__AGUI_HISTORY_ENABLED__ !== false &&
                     ct.indexOf('application/json') !== -1) {
            captureHistoryCandidate(response.clone(), method, url);
          }
        } catch (e) {
          pushToQueue({
            msgType: 'error',
            connId: 'fetch-hook',
            error: String(e),
            timestamp: Date.now(),
          });
        }
        return response;
      });
```

- [ ] **Step 3: Create the manual demo page**

Create `tests/manual/history-demo.html`:

```html
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>AG-UI history demo</title></head>
<body>
<p>AG-UI history capture demo — check window.__AGUI_SSE_QUEUE__ in the console.</p>
<script>
  fetch('/tests/fixtures/message-history.sample.json');
</script>
</body>
</html>
```

- [ ] **Step 4: Manual verification (no automated test — Chrome-API bound)**

1. Reload the extension at `chrome://extensions`.
2. From the repo root: `python3 -m http.server 8791`
3. Open `http://localhost:8791/tests/manual/history-demo.html`.
4. In the page console run:
   `window.__AGUI_SSE_QUEUE__.filter(i => i.msgType === 'history').length`
   Expected: `1`, and the item has `format: 'message-history'`, `payload.message_history.length === 4`.
5. In the page console run `fetch('/manifest.json')` (a non-history JSON) and confirm no new queue item is added — the detector rejects it.

- [ ] **Step 5: Commit**

```bash
git add injected.js tests/manual/history-demo.html
git commit -m "feat: sniff conversation-history JSON responses in the page hook"
```

---

### Task 5: `panel.js` — ingest histories + `HISTORY_LOADED` marker event

**Files:**
- Modify: `devtools/panel.html` (script tag)
- Modify: `devtools/panel.js`

**Interfaces:**
- Consumes: `AGUIHistory.convertMessageHistory` / `detectHistoryPayload` (Tasks 1–3); queue items from Task 4.
- Produces: `ingestHistory(msg)` (also used by Task 7's import); `state.histories` entries `{ connId, url, timestamp, conversationId, groups, latestStateSnapshot, events, raw }`; `HISTORY_LOADED` event type in Events view.

- [ ] **Step 1: Load `history.js` in `panel.html`**

In `devtools/panel.html` line 96, change:

```html
  <script src="history.js"></script>
  <script src="panel.js"></script>
```

- [ ] **Step 2: Add state + type classification in `panel.js`**

In the `state` object (line 6–14), add a field:

```js
  histories: [],        // Captured/ imported conversation histories (see ingestHistory)
```

In `TYPE_CATEGORIES` (around line 31, next to `RAW: 'other'` entries), add:

```js
  HISTORY_LOADED: 'other',
```

In `getEventSummary` (before the `default:` case, around line 57), add:

```js
    case 'HISTORY_LOADED': return `msgs:${data.messageCount} conv:${shorten(data.conversationId)}`;
```

- [ ] **Step 3: Add `ingestHistory` to `panel.js`**

Insert after `setupNetworkListener()` (after line 201):

```js
// --- History ingestion ---
// msg: { connId, url, method, format, payload, timestamp } — from the page
// hook (Task 4) or the Import button (Task 7).
function ingestHistory(msg) {
  const converted = msg.format === 'message-history'
    ? AGUIHistory.convertMessageHistory(msg.payload)
    : {
        conversationId: null,
        sessionName: null,
        agentName: null,
        groups: [],
        latestStateSnapshot: null,
        events: Array.isArray(msg.payload) ? msg.payload : [],
      };

  const entry = {
    connId: msg.connId,
    url: msg.url,
    timestamp: msg.timestamp || Date.now(),
    conversationId: converted.conversationId,
    groups: converted.groups,
    latestStateSnapshot: converted.latestStateSnapshot,
    events: converted.events,
    raw: msg.payload,
  };
  state.histories.push(entry);

  if (!state.connections.includes(msg.connId)) {
    state.connections.push(msg.connId);
    updateConnectionFilter();
  }

  // Real events carried by a populated event_history join the Events view.
  for (const ev of entry.events) {
    state.events.push({
      index: state.events.length,
      data: ev,
      connection: msg.connId,
      timestamp: ev.timestamp || entry.timestamp,
    });
  }

  // Exactly one marker event per history — history never fabricates
  // per-message events.
  state.events.push({
    index: state.events.length,
    data: {
      type: 'HISTORY_LOADED',
      url: msg.url,
      messageCount: converted.groups.length,
      conversationId: converted.conversationId,
      payload: msg.payload,
    },
    connection: msg.connId,
    timestamp: entry.timestamp,
  });
}
```

- [ ] **Step 4: Handle `msgType: 'history'` in the poll loop**

In `setupNetworkListener`'s item loop (after the `msg.msgType === 'disconnect'` branch, around line 179), add:

```js
              } else if (msg.msgType === 'history') {
                try {
                  ingestHistory(msg);
                  changed = true;
                } catch (e) {
                  console.warn('[AG-UI] History ingest error:', e);
                }
              }
```

- [ ] **Step 5: Clear resets histories**

In the `clearBtn` handler (around line 864), add one line after `state.connections = [];`:

```js
    state.histories = [];
```

- [ ] **Step 6: Manual verification**

1. Reload the extension; serve the repo (`python3 -m http.server 8791`); open `http://localhost:8791/tests/manual/history-demo.html`.
2. Open DevTools → **AG-UI SSE** panel → Events tab.
3. Expected: one `HISTORY_LOADED` event (badge `OTHER`-colored), summary `msgs:5 conv:conv-1`; clicking it shows the raw payload JSON tree in the detail pane; status bar shows `1 connections` with the fixture URL in the connection filter.
4. Also open the demo page with `window.__AGUI_HISTORY_ENABLED__ = false` set beforehand (console, then reload via a second fetch call) — expected: no new `HISTORY_LOADED`. (Toggle wiring is Task 7; this checks the flag itself.)

- [ ] **Step 7: Commit**

```bash
git add devtools/panel.html devtools/panel.js
git commit -m "feat: ingest captured histories and surface HISTORY_LOADED marker"
```

---

### Task 6: `panel.js` — Aggregated merge (history groups, dedup, state baseline)

**Files:**
- Modify: `devtools/panel.js` (`computeAggregated`, `renderAggregated`)

**Interfaces:**
- Consumes: `state.histories` from Task 5 (group contract in Global Constraints).
- Produces: merged Aggregated view; history groups carry optional `mergedWithLive: true`.

- [ ] **Step 1: State baseline fallback in `computeAggregated`**

Change `const groups = [];` (line 361) to:

```js
  let groups = [];
```

Immediately before the `// State` block (`if (stateSnapshot !== null || stateDeltas.length > 0) {`, around line 574), insert:

```js
  // State baseline: when the live stream sent no STATE_SNAPSHOT (e.g. a
  // continued thread), seed from the most recent history snapshot, then let
  // live STATE_DELTAs apply on top. A live snapshot replaces this baseline.
  if (stateSnapshot === null) {
    let best = null;
    for (const h of state.histories) {
      const snap = h.latestStateSnapshot;
      if (snap && snap.snapshot !== undefined &&
          (best === null || (snap.timestamp || 0) > (best.timestamp || 0))) {
        best = snap;
      }
    }
    if (best) stateSnapshot = best.snapshot;
  }
```

- [ ] **Step 2: Merge history groups at the end of `computeAggregated`**

Replace the final `return groups;` (line 610) with:

```js
  // --- History merge ---
  // History groups (complete messages) come first, sorted by their real
  // timestamps; live groups follow. A live group with the same type+id
  // (toolCallId / messageId) folds into its history group instead of
  // duplicating. History groups ignore the connection filter: their connId
  // is the history endpoint URL, which never correlates with stream URLs.
  const historyGroups = [];
  for (const h of state.histories) {
    for (const g of h.groups) historyGroups.push(g);
  }
  historyGroups.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

  if (historyGroups.length > 0) {
    const liveIndexByKey = new Map();
    groups.forEach((g, i) => liveIndexByKey.set(g.type + '|' + g.id, i));
    const consumed = new Set();
    const mergedHistory = [];
    for (const hg of historyGroups) {
      const li = liveIndexByKey.get(hg.type + '|' + hg.id);
      if (li === undefined) {
        mergedHistory.push(hg);
        continue;
      }
      const live = groups[li];
      // Fold into a COPY — computeAggregated re-runs on every render, so
      // mutating the persisted state.histories entries would re-concat the
      // same live events on every pass.
      mergedHistory.push({
        ...hg,
        events: hg.events.concat(live.events),
        result: live.result || hg.result,
        toolResult: live.toolResult !== null && live.toolResult !== undefined ? live.toolResult : hg.toolResult,
        mergedWithLive: true,
      });
      consumed.add(li);
    }
    groups = mergedHistory.concat(groups.filter((_, i) => !consumed.has(i)));
  }

  return groups;
```

(Amended 2026-08-07: the original version of this block mutated the persisted
`state.histories` group objects in place; because `computeAggregated` re-runs
on every render, the same live group would be folded in repeatedly. The merge
now produces copies. Semantics are otherwise unchanged.)

- [ ] **Step 3: HISTORY badge in `renderAggregated`**

In `renderAggregated` (around line 771), change the card-title block from:

```js
          <span class="event-type-badge type-${cat}">${g.type.toUpperCase()}</span>
```

to:

```js
          <span class="event-type-badge type-${cat}">${g.type.toUpperCase()}</span>
          ${g.source === 'history' ? `<span class="agg-history-badge">${g.mergedWithLive ? 'HISTORY+LIVE' : 'HISTORY'}</span>` : ''}
```

(The `.agg-history-badge` CSS lands in Task 7 with the other UI styles; the badge renders unstyled-but-functional in this task's verification.)

- [ ] **Step 4: Manual verification**

1. Reload extension; open the demo page from Task 5.
2. Aggregated tab. Expected, in order: `TEXT (user)` with the prompt → `TEXT`「正在梳理商品信息...」→ `Tool Call: read_media_file` (args as JSON tree, Tool Result "result A") → `Tool Call: ask_user` (args object, Tool Result `{submitted: true}`) → `TEXT` final summary → `Aggregated State` card with `artifact_seq: 3` (from history metadata snapshot, no live events needed).
3. Every card shows the `HISTORY` badge; delta count shows `0 deltas` with a ✓.
4. In the user’s real AG-UI app: open an existing conversation (history loads), then send a new message (live stream starts). Expected: history groups stay on top, new live groups append below, and state deltas apply onto the history baseline when the live stream sends no snapshot.

- [ ] **Step 5: Commit**

```bash
git add devtools/panel.js
git commit -m "feat: merge history groups and state baseline into aggregated view"
```

---

### Task 7: Toolbar — History toggle, Import button, badge styles

**Files:**
- Modify: `devtools/panel.html`
- Modify: `devtools/panel.js` (`setupEventHandlers`)
- Modify: `devtools/panel.css`

**Interfaces:**
- Consumes: `ingestHistory` (Task 5), `window.__AGUI_HISTORY_ENABLED__` (Task 4).

- [ ] **Step 1: Toolbar markup in `panel.html`**

In `.toolbar-left`, after the Clear button (line 13), add:

```html
      <label class="history-toggle" title="Capture conversation-history JSON responses">
        <input type="checkbox" id="historyToggle" checked> History
      </label>
      <button class="btn" id="importBtn" title="Import a history JSON file">Import</button>
      <input type="file" id="importFile" accept=".json,application/json" style="display:none">
```

- [ ] **Step 2: Handlers in `setupEventHandlers` (`panel.js`)**

Append inside `setupEventHandlers()` (before its closing brace, around line 899):

```js
  document.getElementById('historyToggle').addEventListener('change', (e) => {
    chrome.devtools.inspectedWindow.eval(
      'window.__AGUI_HISTORY_ENABLED__ = ' + (e.target.checked ? 'true' : 'false') + '; void 0;'
    );
  });

  const importFile = document.getElementById('importFile');
  document.getElementById('importBtn').addEventListener('click', () => importFile.click());
  importFile.addEventListener('change', () => {
    const file = importFile.files[0];
    importFile.value = ''; // allow re-importing the same file
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const json = JSON.parse(String(reader.result));
        const format = AGUIHistory.detectHistoryPayload(json);
        if (!format) {
          document.getElementById('eventCount').textContent = 'Import failed: unrecognized format';
          return;
        }
        ingestHistory({
          connId: 'IMPORT ' + file.name,
          url: file.name,
          method: 'IMPORT',
          format,
          payload: json,
          timestamp: Date.now(),
        });
        renderEventList();
        renderAggregated();
        updateStatusbar();
      } catch (err) {
        document.getElementById('eventCount').textContent = 'Import failed: ' + err.message;
      }
    };
    reader.readAsText(file);
  });
```

- [ ] **Step 3: Styles in `panel.css`**

Append at the end of `panel.css`:

```css
/* History capture UI */
.history-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  color: #969696;
  cursor: pointer;
  font-size: 11px;
  user-select: none;
  white-space: nowrap;
}

.history-toggle:hover {
  color: #d4d4d4;
}

.agg-history-badge {
  padding: 1px 6px;
  border-radius: 3px;
  font-size: 9px;
  font-weight: bold;
  letter-spacing: 0.5px;
  background: #2a2a2a;
  color: #969696;
  border: 1px solid #3c3c3c;
  white-space: nowrap;
}
```

- [ ] **Step 4: Manual verification**

1. Reload extension; open the demo page.
2. Toggle **History** off, run `fetch('/tests/fixtures/message-history.sample.json')` in the page console → no new `HISTORY_LOADED`. Toggle on, fetch again → one new `HISTORY_LOADED`.
3. Click **Import**, choose `tests/fixtures/message-history.sample.json` → a `HISTORY_LOADED` from connection `IMPORT message-history.sample.json` appears; Aggregated shows the groups.
4. Import an arbitrary non-history JSON (e.g. `manifest.json`) → status bar briefly shows `Import failed: unrecognized format`, nothing ingested.

- [ ] **Step 5: Commit**

```bash
git add devtools/panel.html devtools/panel.js devtools/panel.css
git commit -m "feat: add history capture toggle and JSON import to the panel"
```

---

### Task 8: README + full regression pass

**Files:**
- Modify: `README.md`

**Interfaces:** none (docs + verification only).

- [ ] **Step 1: README feature section**

In `README.md`, after the `**Robust hooking**` block (line 35–38), add:

```markdown
**History capture**
- Detects conversation-history JSON responses (pydantic-ai `message_history` shape, or raw AG-UI event arrays) alongside live streams.
- History is reconstructed directly in the **Aggregated** view — messages, tool calls with results, and the latest state snapshot — marked with a `HISTORY` badge; no synthetic events are fabricated.
- The latest history `STATE_SNAPSHOT` seeds state aggregation when a live stream continues a thread without sending its own snapshot.
- Toolbar **History** toggle turns sniffing off per page; **Import** loads a history JSON file by hand.
```

In the Development file tree (lines 107–113), update to:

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

- [ ] **Step 2: Run the full unit test suite**

Run: `node --test`
Expected: PASS — 11 tests.

- [ ] **Step 3: Full manual regression**

1. Reload the extension.
2. Demo page (`tests/manual/history-demo.html`): history capture → Events marker + Aggregated groups + state card ✓ (Tasks 5–7 flows).
3. Live-stream regression: against the user's real AG-UI app, run an agent and confirm live SSE capture, Events list, filtering, search, and aggregation behave exactly as before (history toggle on; no history endpoint involved on that page).
4. Merge scenario: in the real app, open an existing conversation, then send a follow-up message → history groups on top, live groups appended, state baseline from history when the stream sends no snapshot.

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: document history capture and merge"
```

---

## Self-Review Notes (already applied)

- **Spec coverage:** capture branch ✓ (T4), detector both sides ✓ (T1/T4), converter ✓ (T2–3), ingest + marker + connections ✓ (T5), merge/dedup/state baseline ✓ (T6), toggle + import + badge ✓ (T7), tests ✓ (T1–3, T8), README ✓ (T8). Non-goals untouched.
- **Spec deviation (deliberate):** spec said tool-return attaches `{ content, outcome }` as `toolResult`; the plan stores raw `content` in `toolResult` and `outcome` in `toolOutcome`, because the existing `renderAggregated` Tool-Result path expects raw content. Update the spec file if strict conformance is desired — behavior and pairing are identical.
- **Type consistency:** `ConvertedHistory`/`Group` shapes match between Tasks 2/3 (producer), Task 5 (consumer in `ingestHistory`), and Task 6 (merge). `hist-<run_id>-<seq>` ids asserted in Task 2 tests. `HISTORY_LOADED` registered in `TYPE_CATEGORIES` + `getEventSummary` in Task 5 before use in Task 6 verification.
- **No automated tests for `injected.js`/`panel.js`** (Chrome-API/DOM bound) — consistent with the project's zero-test-infrastructure stance; each such task has explicit manual verification steps instead.
