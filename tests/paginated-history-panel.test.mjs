import { test } from 'node:test';
import assert from 'node:assert/strict';

import AGUIHistory from '../devtools/history.js';
import { loadPanel } from './helpers/panel-harness.mjs';

function payload(fieldName, runId, timestamp, text) {
  return {
    [fieldName]: [{
      kind: 'request',
      parts: [{ content: text, part_kind: 'user-prompt', timestamp }],
      run_id: runId,
      conversation_id: 'conversation-1',
      timestamp,
    }],
  };
}

test('同一会话的分页响应累积到单个历史记录', () => {
  const panel = loadPanel();
  const newer = payload('newer_batch', 'run-newer', '2026-01-01T00:01:00.000Z', '较新问题');
  const older = payload('older_batch', 'run-older', '2026-01-01T00:00:00.000Z', '较早问题');

  panel.ingestHistory({
    connId: 'GET https://example.test/history?cursor=newer',
    url: 'https://example.test/history?cursor=newer',
    format: AGUIHistory.detectHistoryPayload(newer),
    payload: newer,
    timestamp: 2,
  });
  panel.ingestHistory({
    connId: 'GET https://example.test/history?cursor=older',
    url: 'https://example.test/history?cursor=older',
    format: AGUIHistory.detectHistoryPayload(older),
    payload: older,
    timestamp: 1,
  });

  assert.equal(panel.state.histories.length, 1);
  assert.equal(panel.state.histories[0].connId, 'GET https://example.test/history?cursor=newer');
  assert.deepEqual(
    panel.state.histories[0].groups.map((group) => group.result),
    ['较早问题', '较新问题'],
  );
  assert.deepEqual(panel.state.connections, ['GET https://example.test/history?cursor=newer']);
});
