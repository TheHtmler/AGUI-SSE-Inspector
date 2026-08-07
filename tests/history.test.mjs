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
