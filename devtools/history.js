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
