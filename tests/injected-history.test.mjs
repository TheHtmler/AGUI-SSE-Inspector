import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const injectedSource = readFileSync(join(__dirname, '..', 'injected.js'), 'utf8');

test('页面钩子按消息结构捕获通用 JSON 包装', async () => {
  const payload = {
    arbitrary_collection: [{
      kind: 'request',
      parts: [{
        content: '通用问题',
        part_kind: 'user-prompt',
        timestamp: '2026-01-01T00:00:00.000Z',
      }],
      run_id: 'run-1',
      conversation_id: 'conversation-1',
      timestamp: '2026-01-01T00:00:00.000Z',
    }],
  };
  const body = JSON.stringify(payload);
  const headers = {
    get(name) {
      if (name === 'content-type') return 'application/json';
      if (name === 'content-length') return String(body.length);
      return null;
    },
  };
  const response = {
    body: null,
    headers,
    clone() {
      return { headers, text: async () => body };
    },
  };
  const pageWindow = { fetch: async () => response };
  const quietConsole = { debug() {}, warn() {}, error() {} };

  new Function('window', 'console', 'TextDecoder', injectedSource)(pageWindow, quietConsole, TextDecoder);
  await pageWindow.fetch('https://example.test/history');
  await new Promise((resolve) => setImmediate(resolve));

  const captured = pageWindow.__AGUI_SSE_QUEUE__.filter((item) => item.msgType === 'history');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].format, 'message-history');
  assert.deepEqual(captured[0].payload, payload);
});
