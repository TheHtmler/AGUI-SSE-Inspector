// AG-UI SSE Inspector — history payload detection & conversion.
// Pure functions, no DOM access. Dual-loaded:
//   - panel.html as a classic script  -> window.AGUIHistory
//   - tests via Node                  -> module.exports
(function (root) {
  'use strict';

  // Event-like payloads: any object with a non-empty string `type`. Custom
  // extension events (AG-UI CUSTOM or vendor-specific types) are accepted
  // structurally — there is no fixed type whitelist.
  // Keep in sync with the page-side copy in injected.js.
  function isEventLike(e) {
    return !!e && typeof e === 'object' && typeof e.type === 'string' && e.type.length > 0;
  }

  function isMessageLike(message) {
    return !!message && typeof message === 'object' &&
      (message.kind === 'request' || message.kind === 'response') &&
      Array.isArray(message.parts);
  }

  function isMessageArray(value) {
    if (!Array.isArray(value) || value.length === 0) return false;
    return value.slice(0, 5).every(isMessageLike);
  }

  // 从任意 JSON 包装中提取唯一的消息数组，不依赖接口路径或业务字段名。
  function extractMessageHistory(json) {
    if (!json || typeof json !== 'object') return null;
    if (Array.isArray(json)) return isMessageArray(json) ? json : null;

    var candidates = [];
    Object.keys(json).forEach(function (key) {
      if (isMessageArray(json[key])) candidates.push(json[key]);
    });
    return candidates.length === 1 ? candidates[0] : null;
  }

  // 返回 'message-history' | 'event-list' | null。
  // 与 injected.js 中页面侧的结构检测保持同步。
  function detectHistoryPayload(json) {
    if (!json || typeof json !== 'object') return null;

    if (Array.isArray(json)) {
      if (json.length === 0) return null;
      var evSample = json.slice(0, 5);
      var allEvents = evSample.every(isEventLike);
      if (allEvents) return 'event-list';
    }

    return extractMessageHistory(json) ? 'message-history' : null;
  }

  function messageTime(message) {
    var messageTimestamp = Date.parse(message && message.timestamp) || 0;
    if (messageTimestamp) return messageTimestamp;
    var parts = message && Array.isArray(message.parts) ? message.parts : [];
    for (var i = 0; i < parts.length; i++) {
      var partTimestamp = Date.parse(parts[i] && parts[i].timestamp) || 0;
      if (partTimestamp) return partTimestamp;
    }
    return 0;
  }

  function messageIdentity(message) {
    var parts = message && Array.isArray(message.parts) ? message.parts : [];
    var partIdentity = parts.map(function (part) {
      return [
        part && part.part_kind || '',
        part && part.timestamp || '',
        part && part.tool_call_id || '',
        part && part.id || '',
      ];
    });
    return JSON.stringify([
      message && message.conversation_id || '',
      message && message.run_id || '',
      message && message.kind || '',
      message && message.timestamp || '',
      partIdentity,
    ]);
  }

  function copyEnvelopeMetadata(source, target) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return;
    Object.keys(source).forEach(function (key) {
      if (!isMessageArray(source[key])) target[key] = source[key];
    });
  }

  // 合并已捕获的消息页：后到的数据覆盖同身份消息，最终按时间升序排列。
  function mergeMessageHistoryPayloads(previousPayload, incomingPayload) {
    var previous = extractMessageHistory(previousPayload) || [];
    var incoming = extractMessageHistory(incomingPayload) || [];
    var byIdentity = new Map();
    var sequence = 0;

    previous.concat(incoming).forEach(function (message) {
      byIdentity.set(messageIdentity(message), { message: message, sequence: sequence++ });
    });

    var mergedMessages = Array.from(byIdentity.values());
    mergedMessages.sort(function (a, b) {
      return (messageTime(a.message) - messageTime(b.message)) || (a.sequence - b.sequence);
    });

    var mergedPayload = {};
    copyEnvelopeMetadata(previousPayload, mergedPayload);
    copyEnvelopeMetadata(incomingPayload, mergedPayload);
    mergedPayload.message_history = mergedMessages.map(function (entry) { return entry.message; });
    return mergedPayload;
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
    var messages = extractMessageHistory(payload) || [];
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
        var toolName = p.tool_name || '?';
        var toolGroup = {
          type: 'tool',
          title: 'Tool Call: ' + toolName,
          toolName: toolName,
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
            toolName: p.tool_name || '?',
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
    detectHistoryPayload: detectHistoryPayload,
    extractMessageHistory: extractMessageHistory,
    mergeMessageHistoryPayloads: mergeMessageHistoryPayloads,
    convertMessageHistory: convertMessageHistory,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.AGUIHistory = api;
})(typeof self !== 'undefined' ? self : globalThis);
