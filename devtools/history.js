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
  }

  var api = {
    KNOWN_EVENT_TYPES: KNOWN_EVENT_TYPES,
    detectHistoryPayload: detectHistoryPayload,
    convertMessageHistory: convertMessageHistory,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.AGUIHistory = api;
})(typeof self !== 'undefined' ? self : globalThis);
