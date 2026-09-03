// Tests for the page-navigation reset in panel.js.
//
// The DevTools panel document outlives the inspected page, so a reload must
// explicitly drop the previous load's capture — otherwise the Events and
// Aggregated views keep showing records from a document that no longer exists.
// Run: node --test tests/navigation-reset.test.mjs
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadPanel } from './helpers/panel-harness.mjs';

const CONN = 'POST http://localhost:8000/agent?thread=A';
const HIST = 'GET http://localhost:8000/history?conversation=conv-A';

function seed(panel) {
  const { state } = panel;
  [
    { type: 'RUN_STARTED', threadId: 'conv-A', runId: 'run-1' },
    { type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'hello from the old page' },
    { type: 'TEXT_MESSAGE_END', messageId: 'm1' },
  ].forEach((data, i) => {
    state.events.push({ index: state.events.length, data, connection: CONN, timestamp: 1000 + i });
  });
  state.connections.push(CONN);
  panel.ingestHistory({
    connId: HIST,
    url: HIST,
    method: 'GET',
    format: 'message-history',
    payload: {
      message_history: [{
        kind: 'request',
        conversation_id: 'conv-A',
        timestamp: new Date(500).toISOString(),
        parts: [{ part_kind: 'user-prompt', content: 'question A', timestamp: new Date(500).toISOString() }],
      }],
    },
    timestamp: 500,
  });
  state.selectedEvent = 1;
}

let panel;
beforeEach(() => {
  panel = loadPanel();
  seed(panel);
});

test('the panel registers a navigation listener', () => {
  assert.equal(panel.navListeners.length, 1);
});

test('navigating clears events, connections and histories by default', () => {
  assert.ok(panel.state.events.length > 0);
  assert.ok(panel.computeAggregated().length > 0);

  panel.navListeners[0]('http://localhost:3000/');

  assert.deepEqual(panel.state.events, []);
  assert.deepEqual(panel.state.connections, []);
  assert.deepEqual(panel.state.histories, []);
  assert.equal(panel.state.selectedEvent, null);
  assert.deepEqual(panel.computeAggregated(), []);
});

test('navigating resets a stale connection filter so the new page is visible', () => {
  panel.state.filterConnection = CONN;
  panel.elements.connectionFilter.value = CONN;

  panel.navListeners[0]('http://localhost:3000/');

  assert.equal(panel.state.filterConnection, '');
  assert.equal(panel.elements.connectionFilter.value, '');

  // Events captured after the reload are not filtered out.
  panel.state.events.push({
    index: 0,
    data: { type: 'TEXT_MESSAGE_START', messageId: 'm2', role: 'assistant' },
    connection: 'POST http://localhost:8000/agent?thread=B',
    timestamp: 5000,
  });
  assert.equal(panel.getFilteredEvents().length, 1);
});

test('navigating does not drain the new page queue', () => {
  const before = panel.evalCalls.length;
  panel.navListeners[0]('http://localhost:3000/');
  const during = panel.evalCalls.slice(before);
  assert.ok(
    !during.some((e) => e.includes('__AGUI_SSE_QUEUE__.length = 0')),
    'the fresh document may already hold events; its queue must be left alone'
  );
});

test('Clear does drain the page queue', () => {
  panel.resetCapture({ drainPageQueue: true });
  assert.ok(panel.evalCalls.some((e) => e.includes('__AGUI_SSE_QUEUE__.length = 0')));
});

test('Preserve log keeps the capture and marks the boundary', () => {
  panel.elements.preserveLog.checked = true;
  const before = panel.state.events.length;

  panel.navListeners[0]('http://localhost:3000/next');

  assert.equal(panel.state.events.length, before + 1);
  const marker = panel.state.events[panel.state.events.length - 1];
  assert.equal(marker.data.type, 'PAGE_NAVIGATED');
  assert.equal(marker.data.url, 'http://localhost:3000/next');
  assert.equal(panel.state.histories.length, 1);
});

test('the navigation marker does not become an aggregated card', () => {
  panel.elements.preserveLog.checked = true;
  const before = panel.computeAggregated().length;
  panel.navListeners[0]('http://localhost:3000/next');
  assert.equal(panel.computeAggregated().length, before);
});

test('the History flag is re-applied to the new document', () => {
  panel.elements.historyToggle.checked = false;
  panel.navListeners[0]('http://localhost:3000/');

  const applied = panel.evalCalls.filter((e) => e.includes('__AGUI_HISTORY_ENABLED__'));
  assert.equal(applied.length, 1);
  assert.ok(applied[0].includes('= false'));

  // Plus a follow-up in case the first eval landed on the outgoing document.
  const retry = panel.timers.find((t) => t.ms === 300);
  assert.ok(retry, 'expected a delayed re-apply');
  retry.fn();
  assert.equal(panel.evalCalls.filter((e) => e.includes('__AGUI_HISTORY_ENABLED__')).length, 2);
});
