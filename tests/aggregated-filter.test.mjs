// Tests for connection-filter behavior in the Aggregated view (panel.js).
// panel.js is DOM-coupled at load time (init() runs immediately), so we load
// it with a minimal DOM shim and reach into its internals via `new Function`.
// Run: node --test tests/aggregated-filter.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
globalThis.AGUIHistory = createRequire(import.meta.url)('../devtools/history.js');

function makeEl(id = '') {
  return {
    id,
    children: [],
    style: {},
    dataset: {},
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      toggle(c, force) {
        if (force === undefined) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); }
        else if (force) this._s.add(c); else this._s.delete(c);
      },
      contains(c) { return this._s.has(c); },
    },
    innerHTML: '',
    textContent: '',
    value: '',
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll() { return []; },
    querySelector() { return null; },
    click() {},
    closest() { return null; },
    getAttribute() { return null; },
    appendChild(c) { this.children.push(c); return c; },
  };
}

const IDS = [
  'hookStatus', 'eventList', 'eventCount', 'connectionCount', 'detailPlaceholder',
  'detailContent', 'aggregatedList', 'connectionFilter', 'clearBtn', 'typeFilter',
  'searchInput', 'historyToggle', 'importFile', 'importBtn', 'resizer',
];

function loadPanel() {
  const registry = Object.fromEntries(IDS.map((id) => [id, makeEl(id)]));
  globalThis.document = {
    getElementById: (id) => registry[id] || null,
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
    createElement: () => makeEl(),
  };
  // The panel's network polling / health probes are irrelevant here and would
  // otherwise keep the test process alive: never invoke eval callbacks, and
  // neutralize the 2s health-check interval.
  globalThis.chrome = {
    devtools: { inspectedWindow: { eval: () => {} } },
  };
  globalThis.setInterval = () => 0;
  const src = readFileSync(join(__dirname, '..', 'devtools', 'panel.js'), 'utf8');
  return new Function(src + `
    return { state, computeAggregated, ingestHistory, getFilteredEvents };
  `)();
}

// --- Fixtures ---------------------------------------------------------------
const CONN_A = 'POST http://localhost:8000/agent?thread=A';
const CONN_B = 'POST http://localhost:8000/agent?thread=B';
const CONN_C = 'POST http://localhost:8000/agent?thread=C'; // no history
const HIST_A = 'GET http://localhost:8000/history?conversation=conv-A';
const HIST_B = 'GET http://localhost:8000/history?conversation=conv-B';

function pushStream(panel, conn, threadId, msgId, text, baseTs) {
  const { state } = panel;
  const events = [
    { type: 'RUN_STARTED', threadId, runId: 'run-' + threadId },
    { type: 'TEXT_MESSAGE_START', messageId: msgId, role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: msgId, delta: text },
    { type: 'TEXT_MESSAGE_END', messageId: msgId },
  ];
  events.forEach((data, i) => {
    state.events.push({ index: state.events.length, data, connection: conn, timestamp: baseTs + i });
  });
  if (!state.connections.includes(conn)) state.connections.push(conn);
}

function pushHistory(panel, connId, conversationId, userText, theme, ts) {
  panel.ingestHistory({
    connId,
    url: connId,
    method: 'GET',
    format: 'message-history',
    payload: {
      message_history: [
        {
          kind: 'request',
          conversation_id: conversationId,
          timestamp: new Date(ts).toISOString(),
          parts: [{ part_kind: 'user-prompt', content: userText, timestamp: new Date(ts).toISOString() }],
        },
        {
          kind: 'response',
          conversation_id: conversationId,
          timestamp: new Date(ts + 1).toISOString(),
          parts: [{
            part_kind: 'text',
            content: 'reply for ' + userText,
            timestamp: new Date(ts + 1).toISOString(),
            metadata: [{ type: 'STATE_SNAPSHOT', snapshot: { theme }, timestamp: ts + 1 }],
          }],
        },
      ],
    },
    timestamp: ts,
  });
}

let panel;
beforeEach(() => {
  panel = loadPanel();
  pushStream(panel, CONN_A, 'conv-A', 'mA', 'live text A', 1000);
  pushStream(panel, CONN_B, 'conv-B', 'mB', 'live text B', 2000);
  pushStream(panel, CONN_C, 'conv-C', 'mC', 'live text C', 3000);
  pushHistory(panel, HIST_A, 'conv-A', 'question A', 'theme-A', 500);
  pushHistory(panel, HIST_B, 'conv-B', 'question B', 'theme-B', 600);
});

function aggTextIds(groups) {
  return groups.filter((g) => g.type === 'text').map((g) => `${g.source === 'history' ? 'hist' : 'live'}:${g.id}`);
}

test('no filter folds in every history and every stream', () => {
  panel.state.filterConnection = '';
  const groups = panel.computeAggregated();
  const texts = aggTextIds(groups);
  assert.deepEqual(texts.filter((t) => t.startsWith('live:')), ['live:mA', 'live:mB', 'live:mC']);
  assert.equal(texts.filter((t) => t.startsWith('hist:')).length, 4); // 2 per history
});

test('selecting a stream connection folds in only the same-session history', () => {
  panel.state.filterConnection = CONN_A;
  const groups = panel.computeAggregated();
  const texts = aggTextIds(groups);
  // live: only connection A
  assert.deepEqual(texts.filter((t) => t.startsWith('live:')), ['live:mA']);
  // history: only conv-A groups (user prompt + assistant text), not conv-B
  const hist = texts.filter((t) => t.startsWith('hist:'));
  assert.equal(hist.length, 2);
  const histResults = groups.filter((g) => g.source === 'history').map((g) => g.result);
  assert.ok(histResults.some((r) => String(r).includes('question A')));
  assert.ok(!histResults.some((r) => String(r).includes('question B')));
});

test('state baseline comes from the same-session history only', () => {
  panel.state.filterConnection = CONN_B;
  const groups = panel.computeAggregated();
  const stateGroup = groups.find((g) => g.type === 'state');
  assert.ok(stateGroup, 'expected a state group seeded from conv-B history');
  assert.deepEqual(stateGroup.result, { theme: 'theme-B' });
});

test('stream connection without matching history stays strictly live-only', () => {
  panel.state.filterConnection = CONN_C;
  const groups = panel.computeAggregated();
  assert.deepEqual(aggTextIds(groups), ['live:mC']);
  assert.ok(!groups.some((g) => g.source === 'history'));
});

test('selecting a history entry isolates that history (regression)', () => {
  panel.state.filterConnection = HIST_A;
  const groups = panel.computeAggregated();
  const hist = groups.filter((g) => g.source === 'history');
  assert.equal(hist.length, 2);
  assert.ok(hist.every((g) => String(g.result).includes('A')));
  // No live groups from any stream connection
  assert.ok(!groups.some((g) => g.type === 'text' && g.source !== 'history'));
});

test('events view filtering is strict by connection (regression)', () => {
  panel.state.filterConnection = CONN_A;
  const filtered = panel.getFilteredEvents();
  assert.equal(filtered.length, 4);
  assert.ok(filtered.every((e) => e.connection === CONN_A));
});

test('CUSTOM and vendor-specific extension events produce custom cards', () => {
  const customs = [
    {
      type: 'CUSTOM', timestamp: 4000, name: 'SubAgent',
      value: { type: 'SubAgentToolCall', toolCall: { toolCallId: 'tc-1', toolCallName: 'ask_user' } },
    },
    { type: 'VENDOR_SPECIFIC_TYPE', timestamp: 4001, payload: { x: 1 } },
  ];
  for (const data of customs) {
    panel.state.events.push({
      index: panel.state.events.length, data, connection: CONN_A, timestamp: data.timestamp,
    });
  }
  const groups = panel.computeAggregated();
  const cards = groups.filter((g) => g.type === 'custom');
  assert.equal(cards.length, 2);

  assert.equal(cards[0].title, 'Custom: SubAgent');
  assert.deepEqual(cards[0].result, customs[0].value); // value rendered, not the wrapper
  assert.equal(cards[0].events.length, 1);

  // Unknown types fall back to the type name and render the whole payload.
  assert.equal(cards[1].title, 'Custom: VENDOR_SPECIFIC_TYPE');
  assert.deepEqual(cards[1].result, customs[1]);
});
