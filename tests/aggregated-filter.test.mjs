// Tests for connection-filter behavior in the Aggregated view (panel.js).
// The DOM/chrome shim lives in helpers/panel-harness.mjs.
// Run: node --test tests/aggregated-filter.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadPanel } from './helpers/panel-harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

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

test('interleaved text/tool cards render in chronological order, not bucketed by type (regression)', () => {
  const CONN_D = 'POST http://localhost:8000/agent?thread=D';
  const { state } = panel;
  // Real event order: text m1 starts, tool t1 runs entirely inside m1's
  // lifetime, then text m2 starts after t1 finishes.
  const seq = [
    { data: { type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' }, ts: 100 },
    { data: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'hi' }, ts: 110 },
    { data: { type: 'TEXT_MESSAGE_END', messageId: 'm1' }, ts: 120 },
    { data: { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'search' }, ts: 200 },
    { data: { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{}' }, ts: 210 },
    { data: { type: 'TOOL_CALL_END', toolCallId: 't1' }, ts: 220 },
    { data: { type: 'TEXT_MESSAGE_START', messageId: 'm2', role: 'assistant' }, ts: 300 },
    { data: { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm2', delta: 'bye' }, ts: 310 },
    { data: { type: 'TEXT_MESSAGE_END', messageId: 'm2' }, ts: 320 },
  ];
  for (const { data, ts } of seq) {
    state.events.push({ index: state.events.length, data, connection: CONN_D, timestamp: ts });
  }
  panel.state.filterConnection = CONN_D;
  const groups = panel.computeAggregated();
  const order = groups.map((g) => `${g.type}:${g.id}`);
  // Bucketed-by-type would produce ['text:m1', 'text:m2', 'tool:t1'] — wrong.
  assert.deepEqual(order, ['text:m1', 'tool:t1', 'text:m2']);
  // Each card carries the timestamp of its first constituent event.
  assert.deepEqual(groups.map((g) => g.timestamp), [100, 200, 300]);
});

test('selecting an aggregated item shows its detail and survives a live re-render (regression)', () => {
  panel.state.filterConnection = CONN_A;
  const groups = panel.computeAggregated();
  const target = groups.find((g) => g.type === 'text' && g.id === 'mA');
  assert.ok(target, 'expected the live text card for connection A');

  panel.selectAggregatedItem(panel.aggCardKey(target), groups);
  assert.equal(panel.state.selectedAggKey, 'text|mA');
  assert.equal(panel.elements.aggDetailContent.style.display, 'block');
  assert.equal(panel.elements.aggDetailPlaceholder.style.display, 'none');
  assert.ok(panel.elements.aggDetailContent.innerHTML.includes('live text A'));

  // A new live event arrives and the list re-renders — the open detail
  // pane must not be dropped or blanked out by the rebuild.
  panel.state.events.push({
    index: panel.state.events.length,
    data: { type: 'RUN_FINISHED', threadId: 'conv-A' },
    connection: CONN_A,
    timestamp: 9999,
  });
  panel.renderAggregated();
  assert.equal(panel.state.selectedAggKey, 'text|mA');
  assert.equal(panel.elements.aggDetailContent.style.display, 'block');
  assert.ok(panel.elements.aggDetailContent.innerHTML.includes('live text A'));
});

test('the aggregated detail pane starts collapsed in the static markup (regression)', () => {
  const html = readFileSync(join(__dirname, '..', 'devtools', 'panel.html'), 'utf8');
  const match = html.match(/<div class="([^"]*)" id="aggregatedSplitPane">/);
  assert.ok(match, 'expected #aggregatedSplitPane in panel.html');
  assert.ok(
    match[1].split(/\s+/).includes('agg-detail-collapsed'),
    'the split pane should start collapsed so no card preview is open by default'
  );
});

test('the detail pane can be closed, via the close button or by re-clicking the open card', () => {
  panel.state.filterConnection = CONN_A;
  const groups = panel.computeAggregated();
  const target = groups.find((g) => g.type === 'text' && g.id === 'mA');

  panel.selectAggregatedItem(panel.aggCardKey(target), groups);
  assert.equal(panel.state.selectedAggKey, 'text|mA');
  assert.equal(panel.elements.aggDetailClose.style.display, 'flex');
  assert.ok(!panel.elements.aggregatedSplitPane.classList.contains('agg-detail-collapsed'));

  // The close (✕) button clears the selection and hides the pane.
  panel.closeAggDetail();
  assert.equal(panel.state.selectedAggKey, null);
  assert.equal(panel.elements.aggDetailContent.style.display, 'none');
  assert.equal(panel.elements.aggDetailContent.innerHTML, '');
  assert.equal(panel.elements.aggDetailPlaceholder.style.display, '');
  assert.equal(panel.elements.aggDetailClose.style.display, 'none');
  assert.ok(panel.elements.aggregatedSplitPane.classList.contains('agg-detail-collapsed'));

  // Re-selecting then clicking the same card again is an equivalent close.
  panel.selectAggregatedItem(panel.aggCardKey(target), groups);
  assert.equal(panel.state.selectedAggKey, 'text|mA');
  panel.selectAggregatedItem(panel.aggCardKey(target), groups);
  assert.equal(panel.state.selectedAggKey, null);
  assert.equal(panel.elements.aggDetailContent.style.display, 'none');
  assert.ok(panel.elements.aggregatedSplitPane.classList.contains('agg-detail-collapsed'));

  // Staying closed across a live re-render — it must not silently reopen.
  panel.renderAggregated();
  assert.equal(panel.state.selectedAggKey, null);
  assert.equal(panel.elements.aggDetailContent.style.display, 'none');
  assert.ok(panel.elements.aggregatedSplitPane.classList.contains('agg-detail-collapsed'));
});

test('an incomplete aggregated item renders a pending status, not "done" (regression)', () => {
  const CONN_E = 'POST http://localhost:8000/agent?thread=E';
  const { state } = panel;
  state.events.push(
    { index: state.events.length, data: { type: 'TOOL_CALL_START', toolCallId: 'tE', toolCallName: 'search' }, connection: CONN_E, timestamp: 5000 },
  );
  panel.state.filterConnection = CONN_E;
  const groups = panel.computeAggregated();
  const tool = groups.find((g) => g.type === 'tool' && g.id === 'tE');
  assert.equal(tool.completed, false);

  panel.selectAggregatedItem(panel.aggCardKey(tool), groups);
  assert.ok(panel.elements.aggDetailContent.innerHTML.includes('agg-status-icon pending'));
  assert.ok(!panel.elements.aggDetailContent.innerHTML.includes('agg-status-icon done'));
});

test('the tool name is highlighted separately from the "Tool Call:" prefix (regression)', () => {
  const CONN_F = 'POST http://localhost:8000/agent?thread=F';
  const { state } = panel;
  state.events.push(
    { index: state.events.length, data: { type: 'TOOL_CALL_START', toolCallId: 'tF', toolCallName: 'run_shell' }, connection: CONN_F, timestamp: 6000 },
  );
  panel.state.filterConnection = CONN_F;
  const groups = panel.computeAggregated();
  const liveTool = groups.find((g) => g.type === 'tool' && g.id === 'tF');
  assert.equal(liveTool.toolName, 'run_shell');

  panel.selectAggregatedItem(panel.aggCardKey(liveTool), groups);
  assert.ok(panel.elements.aggDetailContent.innerHTML.includes('Tool Call: <span class="agg-tool-name">run_shell</span>'));
});
