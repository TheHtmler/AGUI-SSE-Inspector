import { test } from 'node:test';
import assert from 'node:assert/strict';

import AGUIHistory from '../devtools/history.js';

function textMessage({ kind, runId, conversationId, timestamp, text }) {
  return {
    kind,
    parts: [{
      content: text,
      part_kind: kind === 'request' ? 'user-prompt' : 'text',
      timestamp,
    }],
    run_id: runId,
    conversation_id: conversationId,
    timestamp,
  };
}

test('通过消息结构识别任意顶层数组，而不依赖业务字段名', () => {
  const payload = {
    arbitrary_collection: [textMessage({
      kind: 'request',
      runId: 'run-1',
      conversationId: 'conversation-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      text: '通用问题',
    })],
    arbitrary_metadata: { hasMore: false },
  };

  assert.equal(AGUIHistory.detectHistoryPayload(payload), 'message-history');
  assert.deepEqual(AGUIHistory.extractMessageHistory(payload), payload.arbitrary_collection);
});

test('存在多个消息数组时拒绝猜测，避免误捕获普通 JSON', () => {
  const message = textMessage({
    kind: 'request',
    runId: 'run-1',
    conversationId: 'conversation-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    text: '通用问题',
  });

  assert.equal(AGUIHistory.detectHistoryPayload({ first: [message], second: [message] }), null);
});

test('分页合并按消息身份去重并恢复时间顺序', () => {
  const olderRequest = textMessage({
    kind: 'request',
    runId: 'run-older',
    conversationId: 'conversation-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    text: '较早问题',
  });
  const olderResponse = textMessage({
    kind: 'response',
    runId: 'run-older',
    conversationId: 'conversation-1',
    timestamp: '2026-01-01T00:00:01.000Z',
    text: '较早回答',
  });
  const newerRequest = textMessage({
    kind: 'request',
    runId: 'run-newer',
    conversationId: 'conversation-1',
    timestamp: '2026-01-01T00:01:00.000Z',
    text: '较新问题',
  });

  const merged = AGUIHistory.mergeMessageHistoryPayloads(
    { first_page: [newerRequest], retained_metadata: '保留' },
    { second_page: [olderRequest, olderResponse, newerRequest], latest_metadata: '更新' },
  );
  const converted = AGUIHistory.convertMessageHistory(merged);

  assert.equal(merged.retained_metadata, '保留');
  assert.equal(merged.latest_metadata, '更新');
  assert.deepEqual(
    converted.groups.filter((group) => group.type === 'text').map((group) => group.result),
    ['较早问题', '较早回答', '较新问题'],
  );
});

test('工具调用和返回分处不同分页时仍能配对', () => {
  const callMessage = {
    kind: 'response',
    parts: [{
      args: { value: '参数' },
      part_kind: 'tool-call',
      timestamp: '2026-01-01T00:00:00.000Z',
      tool_name: 'generic_tool',
      tool_call_id: 'call-1',
    }],
    run_id: 'run-1',
    conversation_id: 'conversation-1',
    timestamp: '2026-01-01T00:00:00.000Z',
  };
  const returnMessage = {
    kind: 'request',
    parts: [{
      content: { ok: true },
      outcome: 'success',
      part_kind: 'tool-return',
      timestamp: '2026-01-01T00:00:01.000Z',
      tool_name: 'generic_tool',
      tool_call_id: 'call-1',
    }],
    run_id: 'run-1',
    conversation_id: 'conversation-1',
    timestamp: '2026-01-01T00:00:01.000Z',
  };

  const merged = AGUIHistory.mergeMessageHistoryPayloads(
    { newer_page: [returnMessage] },
    { older_page: [callMessage] },
  );
  const tools = AGUIHistory.convertMessageHistory(merged).groups.filter((group) => group.type === 'tool');

  assert.equal(tools.length, 1);
  assert.deepEqual(tools[0].result, { value: '参数' });
  assert.deepEqual(tools[0].toolResult, { ok: true });
});
