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
  assert.equal(AGUIHistory.detectHistoryPayload([{ type: 42 }]), null); // non-string type
  assert.equal(AGUIHistory.detectHistoryPayload([{ name: 'no-type' }]), null); // missing type
  assert.equal(AGUIHistory.detectHistoryPayload(['just-a-string']), null); // non-object item
  assert.equal(AGUIHistory.detectHistoryPayload({ message_history: 'nope' }), null);
  assert.equal(
    AGUIHistory.detectHistoryPayload({ message_history: [{ kind: 'weird', parts: [] }] }),
    null
  );
});

test('accepts custom extension events by structure, not a type whitelist', () => {
  assert.equal(
    AGUIHistory.detectHistoryPayload([
      { type: 'CUSTOM', timestamp: 1787625269403, name: 'SubAgent', value: { type: 'SubAgentToolCall' } },
      { type: 'VENDOR_SPECIFIC_TYPE', foo: 1 },
    ]),
    'event-list'
  );
});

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
  assert.equal(call1.toolName, 'read_media_file');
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
  assert.equal(groups[0].toolName, 'mystery_tool');
  assert.equal(groups[0].toolResult, 'orphan result');
  assert.equal(groups[0].result, null);
});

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

test('returns empty events when event_history is not a valid event list', () => {
  assert.deepEqual(
    AGUIHistory.convertMessageHistory({
      message_history: fixture.message_history,
      event_history: [{ type: 42 }],
    }).events,
    []
  );
  assert.deepEqual(
    AGUIHistory.convertMessageHistory({
      message_history: fixture.message_history,
      event_history: 'not-an-array',
    }).events,
    []
  );
});

test('passes CUSTOM event_history entries through conversion', () => {
  const custom = {
    type: 'CUSTOM',
    timestamp: 1787625269403,
    name: 'SubAgent',
    value: { type: 'SubAgentToolCall', toolCall: { toolCallId: 'tc-1' } },
  };
  const { events } = AGUIHistory.convertMessageHistory({
    message_history: fixture.message_history,
    event_history: [{ type: 'RUN_STARTED', threadId: 't', runId: 'r' }, custom],
  });
  assert.equal(events.length, 2);
  assert.equal(events[1].name, 'SubAgent');
  assert.equal(events[1].value.toolCall.toolCallId, 'tc-1');
});

test('extracts conversation metadata', () => {
  const converted = AGUIHistory.convertMessageHistory(fixture);
  assert.equal(converted.conversationId, 'conv-1');
  assert.equal(converted.sessionName, '夏季连衣裙东南亚素材策略');
  assert.equal(converted.agentName, 'creative-agent');
  assert.equal(converted._metaEvents, undefined); // internal field must not leak
});
