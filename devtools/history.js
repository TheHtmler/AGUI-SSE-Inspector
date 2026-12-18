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
  function extractMessageHistory(json, field) {
    if (!json || typeof json !== 'object') return null;
    if (field && Array.isArray(json[field])) return json[field];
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

  // 嵌套审批和事件使用毫秒时间戳，消息及普通 part 使用 ISO 时间。
  function eventTime(value) {
    if (Number.isFinite(value)) return value;
    return typeof value === 'string' ? Date.parse(value) || 0 : 0;
  }

  function messageTime(message) {
    var messageTimestamp = eventTime(message && message.timestamp);
    if (messageTimestamp) return messageTimestamp;
    var parts = message && Array.isArray(message.parts) ? message.parts : [];
    for (var i = 0; i < parts.length; i++) {
      var partTimestamp = eventTime(parts[i] && parts[i].timestamp);
      if (partTimestamp) return partTimestamp;
    }
    return 0;
  }

  function messageIdentity(message) {
    const queuedId = message?.metadata?.session_message_id;
    if (queuedId) return JSON.stringify(['queued', queuedId, message.kind]);
    // 没有任何时间或消息标识时，不能把同轮中形状相同的多条正文相互覆盖。
    if (!messageTime(message) && !message?.id) return JSON.stringify(message);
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
      message && message.id,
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
      if (key !== '__proto__' && !isMessageArray(source[key])) target[key] = source[key];
    });
  }

  // 合并已捕获的消息页：后到的数据覆盖同身份消息，最终按时间升序排列。
  function mergeMessageHistoryPayloads(previousPayload, incomingPayload, prepend = false, field) {
    var previous = extractMessageHistory(previousPayload, 'message_history') || [];
    var incoming = extractMessageHistory(incomingPayload, field) || [];
    var byIdentity = new Map();
    // 同页重复项按出现次数配对，只消除跨页重叠。缺失时间时遵循翻页方向。
    function addPage(messages, offset) {
      const counts = new Map();
      messages.forEach((message, index) => {
        // 单条历史结构异常时仍保留同页的有效消息，原响应可在 Events 查看。
        if (!isMessageLike(message)) return;
        const key = messageIdentity(message);
        const count = counts.get(key) || 0;
        counts.set(key, count + 1);
        const id = count + ':' + key;
        const sequence = byIdentity.get(id)?.sequence ?? (offset + index);
        byIdentity.set(id, { message, sequence, time: messageTime(message) });
      });
    }
    addPage(previous, 0);
    addPage(incoming, prepend ? -incoming.length : previous.length);

    var mergedMessages = Array.from(byIdentity.values());
    mergedMessages.sort(function (a, b) {
      return (a.time - b.time) || (a.sequence - b.sequence);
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
        .map(c => typeof c === 'string' ? c : (typeof c?.text === 'string' ? c.text : ''))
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

  const approvalTools = new Set(['ask_user', 'confirmAction', 'confirm_product_info', 'exit_plan_mode']);

  // 审批结果可能在下一轮才返回。优先匹配原轮次，只有唯一候选时才跨轮配对。
  function createToolIndex() {
    const calls = new Map();
    return {
      add(group) {
        if (!group.id) return;
        if (!calls.has(group.id)) calls.set(group.id, new Map());
        calls.get(group.id).set(group.runId, group);
      },
      find(id, runId) {
        const runs = calls.get(id);
        if (!runs) return null;
        return runs.get(runId) || (runs.size === 1 ? runs.values().next().value : null);
      },
    };
  }

  // 实时 CUSTOM、历史 metadata 和编排工具的返回值共用子会话标识。
  function readSubAgent(data) {
    const value = data.type === 'CUSTOM' && (data.name ?? data.event_name) === 'SubAgent'
      ? parseArgs(data.value ?? data.event_value) : data;
    if (!value || typeof value !== 'object') return null;
    const dispatchToolCallId = value.dispatchToolCallId || value.toolCallId || value.tool_call_id;
    if (!value.type && dispatchToolCallId) {
      const ids = value.subSessionIds ?? value.sub_session_ids ?? value.subSessionId ?? value.sub_session_id;
      const sessionIds = [ids].flat().filter(id => id != null && id !== '').map(String);
      return sessionIds.length ? { dispatchToolCallId, sessionIds } : null;
    }
    if (!['SubAgentStart', 'SubAgentToolCall', 'SubAgentEnd'].includes(value.type)) return null;
    const sessionId = value.sessionId ?? value.session_id;
    if (sessionId == null || sessionId === '') return null;
    const tool = value.toolCall ?? value.tool_call;
    const toolName = tool?.toolCallName || tool?.tool_call_name;
    return {
      type: value.type,
      sessionId: String(sessionId),
      parentSessionId: value.parentSessionId ?? value.parent_session_id,
      agentName: value.agentName || value.agent_name,
      agentDisplayName: value.agentDisplayName || value.agent_display_name,
      task: value.task || value.taskName || value.task_name,
      dispatchToolCallId,
      status: value.type === 'SubAgentEnd' ? (value.status || 'unknown')
        : approvalTools.has(toolName) ? 'waiting approval' : 'running',
      toolCall: toolName ? {
        toolCallId: tool.toolCallId || tool.tool_call_id,
        toolCallName: toolName,
        args: parseArgs(tool.args),
      } : undefined,
    };
  }

  // 一条派发事件可指向多个子会话，且可能先于或晚于启动事件到达。
  function recordSubAgent(bySession, info, timestamp, runId, event) {
    for (const id of info.sessionIds || [info.sessionId]) {
      let group = bySession.get(id);
      if (!group) {
        group = {
          type: 'subagent', id, runId, timestamp, resultType: 'json',
          result: { sessionId: id, toolCalls: [] }, events: [], deltaCount: 0,
          completed: false, status: 'dispatched',
        };
        bySession.set(id, group);
      }
      const result = group.result;
      for (const key of ['parentSessionId', 'agentName', 'agentDisplayName', 'task', 'dispatchToolCallId']) {
        if (info[key] != null) result[key] = info[key];
      }
      if (info.toolCall) result.toolCalls.push(info.toolCall);
      if (info.status) {
        group.status = info.status;
        group.completed = info.type === 'SubAgentEnd';
      }
      result.status = group.status;
      group.title = 'SubAgent: ' + (result.agentDisplayName || result.agentName || id);
      if (event) group.events.push(event);
      else group.source = 'history';
    }
  }

  function terminalGroup(data, runId, timestamp, event) {
    const name = data.name ?? data.event_name;
    if (data.type !== 'CUSTOM' || (name !== 'run_error' && name !== 'run_stopped')) return null;
    const value = parseArgs(data.value ?? data.event_value);
    const id = value?.run_id || value?.runId || runId;
    return {
      type: 'custom', title: 'Custom: ' + name, id: name + '#' + (id || timestamp),
      runId: id, timestamp, status: name === 'run_error' ? 'error' : 'stopped',
      result: value, resultType: 'json', events: event ? [event] : [],
      deltaCount: 0, completed: true, source: event ? 'live' : 'history',
    };
  }

  // 历史只生成聚合卡片，保留原始消息与 event_history 的边界。
  function convertMessageHistory(payload, sessionId) {
    const messages = extractMessageHistory(payload) || [];
    const conversationId = messages.find(msg => msg?.conversation_id)?.conversation_id ?? null;
    const entries = [];
    const subAgents = new Map();
    const terminals = new Map();
    let latestStateSnapshot = null;

    function inspectMetadata(metadata, timestamp, runId, part) {
      if (!Array.isArray(metadata)) return;
      for (const item of metadata) {
        if (!item || typeof item !== 'object') continue;
        const time = eventTime(item.timestamp) || timestamp;
        if (item.type === 'STATE_SNAPSHOT' && item.snapshot !== undefined) {
          // 同一毫秒内或缺少时间戳时，按文档顺序取最后一份快照。
          if (!latestStateSnapshot || !item.timestamp ||
              eventTime(item.timestamp) >= eventTime(latestStateSnapshot.timestamp)) {
            latestStateSnapshot = item;
          }
          continue;
        }
        const terminal = terminalGroup(item, runId, time);
        if (terminal) {
          terminals.set(terminal.id, terminal);
          continue;
        }
        if (part?.part_kind === 'tool-call' && approvalTools.has(item.tool_name) &&
            (item.part_kind === 'tool-call' || item.part_kind === 'tool-return')) {
          entries.push({ part: item, time, runId, parentToolCallId: part.tool_call_id });
          continue;
        }
        let sub = readSubAgent(item);
        if (!sub && part?.part_kind === 'tool-return' &&
            ['run_subagents_parallel', 'run_subagent'].includes(part.tool_name) &&
            (item.agentName || item.agent_name)) {
          sub = readSubAgent({
            ...item, type: 'SubAgentEnd', dispatchToolCallId: part.tool_call_id,
            parentSessionId: sessionId ?? payload.session_id ?? payload.id ?? conversationId,
          });
        }
        if (sub) recordSubAgent(subAgents, sub, time, runId);
      }
    }

    for (const msg of messages) {
      if (!isMessageLike(msg)) continue;
      const runId = msg.run_id;
      const timestamp = messageTime(msg);
      inspectMetadata(msg.metadata, timestamp, runId);
      for (const part of msg.parts) {
        if (!part || typeof part !== 'object') continue;
        const time = eventTime(part.timestamp) || timestamp;
        entries.push({ part, time, runId, parentToolCallId: part.parent_tool_call_id });
        inspectMetadata(part.metadata, time, runId, part);
      }
    }
    entries.sort((a, b) => a.time - b.time);

    const groups = [];
    const tools = createToolIndex();
    const returns = [];
    let textSeq = 0;
    let thinkingSeq = 0;
    for (const { part, time, runId, parentToolCallId } of entries) {
      const base = {
        runId, timestamp: time, source: 'history', completed: true, events: [], deltaCount: 0,
      };
      const kind = part.part_kind;
      if (kind === 'user-prompt' || kind === 'text' || kind === 'thinking') {
        const user = kind === 'user-prompt';
        const thinking = kind === 'thinking';
        const content = user ? userPromptText(part) : part.content;
        if (thinking && (typeof content !== 'string' || !content.trim())) continue;
        const id = thinking ? 'thinking-' + thinkingSeq++ : textSeq++;
        groups.push({
          ...base, type: thinking ? 'reasoning' : 'text',
          title: thinking ? 'Thinking' : 'Text Message',
          id: 'hist-' + (runId || 'norun') + '-' + id,
          role: thinking ? undefined : user ? 'user' : 'assistant',
          result: typeof content === 'string' ? content : JSON.stringify(content ?? ''),
          resultType: 'text',
        });
      } else if (kind === 'tool-call') {
        const args = parseArgs(part.args);
        const toolName = part.tool_name || '?';
        const group = {
          ...base, type: 'tool', toolName, title: 'Tool Call: ' + toolName,
          id: part.tool_call_id || 'hist-tool-' + groups.length, parentToolCallId,
          result: args, resultType: args && typeof args === 'object' ? 'json' : 'text',
          toolResult: null, toolOutcome: null,
          completed: false, status: approvalTools.has(toolName) ? 'waiting approval' : 'no result',
        };
        groups.push(group);
        if (part.tool_call_id) tools.add(group);
      } else if (kind === 'tool-return' || kind === 'retry-prompt') {
        returns.push({ part, base });
      }
    }

    // 返回和调用可能分散在不同页，且返回时间不一定晚于调用的落库时间。
    for (const { part, base } of returns) {
      const toolName = part.tool_name || '?';
      let group = tools.find(part.tool_call_id, base.runId);
      if (!group) {
        group = {
          ...base, type: 'tool', toolName, title: 'Tool Result (unmatched): ' + toolName,
          id: part.tool_call_id || 'hist-return-' + groups.length, result: null, resultType: 'json',
        };
        groups.push(group);
      }
      group.toolResult = part.content ?? null;
      group.toolOutcome = part.part_kind === 'retry-prompt' ? 'retry' : part.outcome;
      group.completed = true;
      group.status = group.toolOutcome && group.toolOutcome !== 'success' ? group.toolOutcome : 'done';
    }

    groups.push(...subAgents.values(), ...terminals.values());
    groups.sort((a, b) => a.timestamp - b.timestamp);
    return {
      conversationId, sessionName: payload.session_name || null, agentName: payload.agent_name || null,
      groups, latestStateSnapshot,
      events: detectHistoryPayload(payload.event_history) === 'event-list' ? payload.event_history : [],
    };
  }

  var api = {
    eventTime,
    createToolIndex,
    readSubAgent,
    recordSubAgent,
    terminalGroup,
    detectHistoryPayload: detectHistoryPayload,
    extractMessageHistory: extractMessageHistory,
    mergeMessageHistoryPayloads: mergeMessageHistoryPayloads,
    convertMessageHistory: convertMessageHistory,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.AGUIHistory = api;
})(typeof self !== 'undefined' ? self : globalThis);
