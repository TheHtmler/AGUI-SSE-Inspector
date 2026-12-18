// ============================================================
// AG-UI SSE Inspector - Panel Logic
// ============================================================

// --- State ---
/** @type {typeof import('./history.js')} */
const AGUIHistory = globalThis.AGUIHistory;
let historyTransfer = null;

const state = {
  events: [],           // All captured SSE events
  dropped: 0,
  connections: [],      // SSE connection URLs
  selectedEvent: null,  // Currently selected event index
  selectedAggKey: null,  // Currently selected aggregated card ("type|id")
  activeTab: 'events',
  filterType: '',
  filterGroup: '',
  filterConnection: '',
  searchQuery: '',
  visibleEvents: 0,
  visibleCards: 0,
  totalCards: 0,
  histories: [],        // Captured/ imported conversation histories (see ingestHistory)
};

// --- Event Type Classification ---
const TYPE_CATEGORIES = {
  RUN_STARTED: 'lifecycle', RUN_FINISHED: 'lifecycle', RUN_ERROR: 'lifecycle',
  STEP_STARTED: 'lifecycle', STEP_FINISHED: 'lifecycle',
  TEXT_MESSAGE_START: 'text', TEXT_MESSAGE_CONTENT: 'text', TEXT_MESSAGE_END: 'text',
  TEXT_MESSAGE_CHUNK: 'text',
  TOOL_CALL_START: 'tool', TOOL_CALL_ARGS: 'tool', TOOL_CALL_END: 'tool',
  TOOL_CALL_RESULT: 'tool', TOOL_CALL_CHUNK: 'tool',
  STATE_SNAPSHOT: 'state', STATE_DELTA: 'state', MESSAGES_SNAPSHOT: 'state',
  REASONING_START: 'reasoning', REASONING_MESSAGE_START: 'reasoning',
  REASONING_MESSAGE_CONTENT: 'reasoning', REASONING_MESSAGE_END: 'reasoning',
  REASONING_MESSAGE_CHUNK: 'reasoning', REASONING_END: 'reasoning',
  REASONING_ENCRYPTED_VALUE: 'reasoning',
  THINKING_START: 'reasoning', THINKING_END: 'reasoning',
  THINKING_TEXT_MESSAGE_START: 'reasoning', THINKING_TEXT_MESSAGE_CONTENT: 'reasoning',
  THINKING_TEXT_MESSAGE_END: 'reasoning',
  ACTIVITY_SNAPSHOT: 'other', ACTIVITY_DELTA: 'other',
  RAW: 'other', CUSTOM: 'other',
  HISTORY_LOADED: 'other', HISTORY_CAPTURE_FAILED: 'other',
  STREAM_ERROR: 'lifecycle', STREAM_DISCONNECT: 'lifecycle',
  PAGE_NAVIGATED: 'lifecycle',
};

function getTypeCategory(type) {
  return Object.hasOwn(TYPE_CATEGORIES, type) ? TYPE_CATEGORIES[type] : 'other';
}

function getEventSummary(event) {
  const data = event.data;
  switch (data.type) {
    case 'RUN_STARTED': return `thread:${shorten(data.threadId)} run:${shorten(data.runId)}`;
    case 'RUN_FINISHED': return `run:${shorten(data.runId)}`;
    case 'RUN_ERROR': return data.message || data.code || '';
    case 'TEXT_MESSAGE_START': return `msg:${shorten(data.messageId)} role:${data.role || '?'}`;
    case 'TEXT_MESSAGE_CHUNK':
    case 'TEXT_MESSAGE_CONTENT': return truncate(data.delta, 40);
    case 'TEXT_MESSAGE_END': return `msg:${shorten(data.messageId)}`;
    case 'TOOL_CALL_START': return `${data.toolCallName || '?'} id:${shorten(data.toolCallId)}`;
    case 'TOOL_CALL_CHUNK':
    case 'TOOL_CALL_ARGS': return truncate(typeof data.delta === 'string' ? data.delta : JSON.stringify(data.delta), 40);
    case 'TOOL_CALL_END': return `id:${shorten(data.toolCallId)}`;
    case 'TOOL_CALL_RESULT': return truncate(typeof data.content === 'string' ? data.content : JSON.stringify(data.content), 40);
    case 'STATE_SNAPSHOT': return `keys:${Object.keys(data.snapshot || {}).length}`;
    case 'STATE_DELTA': return `ops:${(data.delta || []).length}`;
    case 'MESSAGES_SNAPSHOT': return `msgs:${(data.messages || []).length}`;
    case 'THINKING_TEXT_MESSAGE_CONTENT':
    case 'REASONING_MESSAGE_CHUNK':
    case 'REASONING_MESSAGE_CONTENT': return truncate(data.delta, 40);
    case 'ACTIVITY_SNAPSHOT': return `${data.activityType || ''} msg:${shorten(data.messageId)}`;
    case 'ACTIVITY_DELTA': return `ops:${(data.patch || []).length}`;
    case 'CUSTOM': {
      const sub = AGUIHistory.readSubAgent(data);
      if (sub?.sessionIds) return 'SubAgent → ' + sub.sessionIds.join(', ');
      if (sub) return [sub.type, sub.agentDisplayName || sub.agentName, '#' + sub.sessionId,
        sub.toolCall?.toolCallName || sub.task || sub.status].filter(Boolean).join(' · ');
      return [data.name, data.value?.code, data.value?.message].filter(Boolean).join(' · ');
    }
    case 'STREAM_ERROR': return data.error || '';
    case 'RAW': return truncate(typeof data.raw === 'string' ? data.raw : JSON.stringify(data.raw), 60);
    case 'STREAM_DISCONNECT': return `reason:${data.reason || '?'}`;
    case 'HISTORY_LOADED': return `msgs:${data.messageCount}${data.totalCaptured != null ? ' total:' + data.totalCaptured : ''} session:${data.conversationId ?? '?'}`;
    case 'HISTORY_CAPTURE_FAILED': return data.reason;
    case 'PAGE_NAVIGATED': return truncate(data.url || '', 60);
    default: return '';
  }
}

function shorten(s) {
  if (s == null || s === '') return '?';
  s = String(s);
  return s.length > 8 ? s.slice(0, 8) + '..' : s;
}

function truncate(s, max) {
  if (!s) return '';
  s = String(s);
  return s.length > max ? s.slice(0, max) + '...' : s;
}


// Hook health is owned by devtools.js; the panel only observes it.
const HEALTH_CHECK_CODE = `(function(){
  return JSON.stringify({
    fetchHooked: !!(window.fetch && window.fetch.__AGUI_HOOKED__),
    esHooked: !!(window.EventSource && window.EventSource.__AGUI_HOOKED__),
    queueExists: !!window.__AGUI_SSE_QUEUE__
  });
})()`;

function setHookStatus(healthy) {
  const dot = document.getElementById('hookStatus');
  if (dot) {
    dot.className = 'hook-status ' + (healthy ? 'hook-ok' : 'hook-lost');
    dot.title = healthy ? 'Hook active' : 'Hook lost — devtools.js will re-inject';
  }
}

// --- Capture reset ---
// Drops everything the panel has captured. `drainPageQueue` also empties the
// page-side queue — right for the Clear button, wrong for a page load: that
// queue died with the old document, and the new one may already hold events
// from the fresh load that we still want.
function resetCapture(opts) {
  const drainPageQueue = !!(opts && opts.drainPageQueue);

  state.events = [];
  historyTransfer = null;
  cachedAggregation = null;
  state.dropped = 0;
  state.connections = [];
  state.histories = [];
  state.selectedEvent = null;
  state.selectedAggKey = null;
  // The connections it pointed at are gone; leaving it set would filter the
  // new page's events out of both views.
  state.filterConnection = '';
  const connSelect = document.getElementById('connectionFilter');
  if (connSelect) connSelect.value = '';

  clearEventDetail();

  updateConnectionFilter();
  renderEventList();
  renderAggregated();
  updateStatusbar();

  if (drainPageQueue) {
    chrome.devtools.inspectedWindow.eval(
      'if (window.__AGUI_SSE_QUEUE__) { window.__AGUI_SSE_QUEUE__.length = 0; window.__AGUI_SSE_QUEUE__.__overflow = 0; window.__AGUI_SSE_QUEUE__.__historyChars = 0; } void 0;'
    );
  }
}

// --- Page navigation ---
// The panel document outlives the inspected page, so without this a reload
// leaves the previous load's events and aggregated cards on screen forever.
// Reset on navigation by default (DevTools' own Network panel convention);
// "Preserve log" keeps the old capture and just marks the boundary.
function isPreserveLogEnabled() {
  const el = document.getElementById('preserveLog');
  return !!(el && el.checked);
}

function handleNavigated(url) {
  historyTransfer = null;
  if (isPreserveLogEnabled()) {
    state.events.push({
      index: state.events.length,
      data: { type: 'PAGE_NAVIGATED', url: url || '' },
      connection: '',
      timestamp: Date.now(),
    });
    renderActiveView();
  } else {
    resetCapture();
  }

  // __AGUI_HISTORY_ENABLED__ lived on the document we just left, so the new
  // one starts at the default (enabled). Re-apply the toggle, and once more
  // shortly after in case this eval still landed on the outgoing document.
  applyHistoryToggle();
  setTimeout(applyHistoryToggle, 300);
}

function setupNavigationListener() {
  if (!chrome.devtools.network || !chrome.devtools.network.onNavigated) return;
  chrome.devtools.network.onNavigated.addListener(handleNavigated);
}

// --- Queue polling ---
// devtools.js installs and maintains the page-side hook; this panel only
// drains the queue while it's open and reflects hook health in the statusbar.
function setupNetworkListener() {
  function checkHookHealth() {
    chrome.devtools.inspectedWindow.eval(HEALTH_CHECK_CODE, (result, err) => {
      if (err) {
        setHookStatus(false);
        return;
      }
      try {
        const health = JSON.parse(result);
        setHookStatus(!!(health.fetchHooked && health.queueExists));
      } catch (_) {
        setHookStatus(false);
      }
    });
  }

  // Initial + periodic health probe (display only — devtools.js handles recovery).
  checkHookHealth();
  setInterval(checkHookHealth, 2000);

  // Poll the page's event queue with adaptive interval
  const POLL_FAST = 25;
  const POLL_SLOW = 500;
  const BATCH_SIZE = 200;

  function poll() {
    chrome.devtools.inspectedWindow.eval(
      `(function() {
        var q = window.__AGUI_SSE_QUEUE__;
        if (!q || q.length === 0) return null;
        var limit = Math.min(q.length, ${BATCH_SIZE});
        var fragments = 0;
        for (var i = 0; i < limit; i++) {
          if (q[i].msgType === 'history-fragment' && ++fragments === 4) {
            limit = i + 1;
            break;
          }
        }
        var batch = q.splice(0, limit);
        for (var item of batch) {
          if (item.msgType === 'history-fragment') q.__historyChars -= item.text.length;
        }
        var overflow = q.__overflow || 0;
        if (overflow) { q.__overflow = 0; }
        return JSON.stringify({ items: batch, overflow: overflow, remaining: q.length });
      })()`,
      (result, err) => {
        let nextInterval = POLL_SLOW;

        if (err) {
          console.warn('[AG-UI] Poll error:', err);
          setTimeout(poll, POLL_SLOW);
          return;
        }

        if (result) {
          try {
            const data = JSON.parse(result);
            const startIndex = state.events.length;

            if (data.overflow > 0) {
              state.dropped += data.overflow;
              console.warn(`[AG-UI] Queue overflow: ${data.overflow} events dropped`);
            }

            for (const msg of data.items) {
              // 溢出时连接起始记录可能已经丢失，后续帧仍应可按连接筛选。
              if ((msg.msgType === 'connection' || msg.msgType === 'event') &&
                  !state.connections.includes(msg.connId)) {
                state.connections.push(msg.connId);
                updateConnectionFilter();
              }
              if (msg.msgType === 'event') {
                const event = typeof msg.event?.type === 'string' ? msg.event : { type: 'RAW', raw: msg.event };
                state.events.push({
                  index: state.events.length,
                  data: event,
                  connection: msg.connId,
                  streamId: msg.streamId,
                  timestamp: AGUIHistory.eventTime(msg.timestamp) || Date.now(),
                });
              } else if (msg.msgType === 'error') {
                console.warn(`[AG-UI] Stream error [${msg.connId}]:`, msg.error);
                state.events.push({
                  index: state.events.length,
                  data: { type: 'STREAM_ERROR', error: msg.error, connId: msg.connId },
                  connection: msg.connId,
                  timestamp: msg.timestamp || Date.now(),
                });
              } else if (msg.msgType === 'disconnect') {
                state.events.push({
                  index: state.events.length,
                  data: { type: 'STREAM_DISCONNECT', reason: msg.reason, connId: msg.connId },
                  connection: msg.connId,
                  timestamp: msg.timestamp || Date.now(),
                });
              } else if (msg.msgType === 'history-error') {
                reportHistoryFailure(msg, msg.reason);
              } else if (msg.msgType === 'history' || msg.msgType === 'history-fragment') {
                try {
                  if (msg.msgType === 'history') ingestHistory(msg);
                  else receiveHistoryFragment(msg);
                } catch (e) {
                  reportHistoryFailure(msg, String(e));
                }
              }
            }

            if (state.events.length > startIndex) {
              // 重连回放可一次涌入数千帧，只更新可见页签，原始列表仅追加本批。
              renderActiveView(startIndex);
            }
            updateStatusbar();

            // Fast poll if there are remaining items in queue
            nextInterval = data.remaining > 0 ? POLL_FAST : POLL_SLOW;
          } catch (e) {
            console.warn('[AG-UI] Poll parse error:', e);
          }
        }

        setTimeout(poll, nextInterval);
      }
    );
  }

  poll();
}

// --- History ingestion ---
// msg: { connId, url, method, format, payload, timestamp } — from the page
// hook (Task 4) or the Import button (Task 7).
// Marvy 前端的流与历史使用不同路由，服务端直连则共享 sessions 路径。
// 会话编号始终保留为字符串，避免与 SDK 自行生成的 threadId 混用。
function sessionRoute(connection) {
  if (!connection || connection.startsWith('IMPORT ')) return null;
  try {
    const url = new URL(connection.replace(/^[A-Z]+ /, ''), 'https://relative.invalid');
    const match = url.pathname.match(/\/api\/agui\/[^/]+\/([^/]+)\/?$/) ||
      url.pathname.match(/\/sessions\/([^/]+)(?:\/(?:messages|agui|segments\/.+))?\/?$/);
    if (!match) return null;
    const id = decodeURIComponent(match[1]);
    return {
      id, key: 'session:' + JSON.stringify([url.origin, id]),
      prepend: url.searchParams.has('before_id'),
      full: url.searchParams.get('full') === '1',
      historyField: url.pathname.endsWith('/messages') || url.pathname.endsWith('/messages/') ? 'messages' : undefined,
    };
  } catch {
    return null;
  }
}

function reportHistoryFailure(msg, reason) {
  if (!state.connections.includes(msg.connId)) {
    state.connections.push(msg.connId);
    updateConnectionFilter();
  }
  state.events.push({
    index: state.events.length, connection: msg.connId, timestamp: msg.timestamp || Date.now(),
    data: { type: 'HISTORY_CAPTURE_FAILED', url: msg.url, reason },
  });
}

function receiveHistoryFragment(msg) {
  const { captureId, fragmentIndex, fragmentCount } = msg;
  if (fragmentIndex === 0) historyTransfer = { captureId, parts: [] };
  if (historyTransfer?.captureId === captureId && fragmentIndex === historyTransfer.parts.length) {
    historyTransfer.parts.push(msg.text);
  }
  if (fragmentIndex !== fragmentCount - 1) return;
  const transfer = historyTransfer;
  historyTransfer = null;
  if (transfer?.captureId !== captureId || transfer.parts.length !== fragmentCount) {
    reportHistoryFailure(msg, 'Part of the history response was lost from the capture queue');
    return;
  }
  ingestHistory({ ...msg, payload: JSON.parse(transfer.parts.join('')) });
}

function ingestHistory(msg) {
  const isHistory = msg.format === 'message-history';
  const route = msg.method === 'IMPORT' ? null : sessionRoute(msg.url || msg.connId);
  const messages = isHistory ? AGUIHistory.extractMessageHistory(msg.payload, route?.historyField) : null;
  const id = route?.id ?? msg.payload.session_id ??
    messages?.find(m => m?.conversation_id != null)?.conversation_id ?? msg.payload.conversation_id ??
    (msg.payload.agent_name ? msg.payload.id : null);
  const conversationId = id == null ? null : String(id);
  const scope = route?.key || (conversationId ? 'thread:' + conversationId : 'conn:' + msg.connId);
  const existing = state.histories.find(h => h.scope === scope && h.format === msg.format);
  const payload = isHistory
    ? AGUIHistory.mergeMessageHistoryPayloads(route?.full ? null : existing?.raw, msg.payload, route?.prepend, route?.historyField)
    : msg.payload;
  const converted = isHistory ? AGUIHistory.convertMessageHistory(payload, conversationId) : null;
  const entry = {
    connId: existing?.connId || msg.connId, url: existing?.url || msg.url, format: msg.format,
    timestamp: msg.timestamp || Date.now(), scope, conversationId,
    groups: converted?.groups || [], latestStateSnapshot: converted?.latestStateSnapshot,
    raw: payload,
  };
  if (existing) state.histories[state.histories.indexOf(existing)] = entry;
  else state.histories.push(entry);

  if (!state.connections.includes(entry.connId)) {
    state.connections.push(entry.connId);
    updateConnectionFilter();
  }

  // 只保留本页原始响应，避免每次翻页都在事件中重复持有整份合并历史。
  const events = isHistory ? msg.payload.event_history : msg.payload;
  if (AGUIHistory.detectHistoryPayload(events) === 'event-list') {
    for (const ev of events) {
      if (!ev || typeof ev.type !== 'string') continue;
      state.events.push({
        index: state.events.length, data: ev, connection: entry.connId,
        timestamp: AGUIHistory.eventTime(ev.timestamp) || entry.timestamp,
      });
    }
  }
  state.events.push({
    index: state.events.length,
    data: {
      type: 'HISTORY_LOADED', url: msg.url, conversationId,
      messageCount: messages?.length ?? events?.length ?? 0,
      totalCaptured: isHistory ? payload.message_history.length : undefined,
      payload: msg.payload,
    },
    connection: entry.connId, timestamp: entry.timestamp,
  });
}

// Best-effort pretty-format for malformed/incomplete JSON strings
function prettyFormatRawJSON(str) {
  let result = '';
  let indent = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escape) { result += ch; escape = false; continue; }
    if (ch === '\\' && inString) { result += ch; escape = true; continue; }
    if (ch === '"') { inString = !inString; result += ch; continue; }
    if (inString) { result += ch; continue; }
    if (ch === '{' || ch === '[') {
      indent++;
      result += ch + '\n' + '  '.repeat(indent);
    } else if (ch === '}' || ch === ']') {
      indent = Math.max(0, indent - 1);
      result += '\n' + '  '.repeat(indent) + ch;
    } else if (ch === ',') {
      result += ch + '\n' + '  '.repeat(indent);
    } else if (ch === ':') {
      result += ': ';
    } else if (ch !== ' ' && ch !== '\n' && ch !== '\r' && ch !== '\t') {
      result += ch;
    } else if (result.length > 0 && result[result.length - 1] !== ' ') {
      result += ch;
    }
  }
  return result;
}

// --- JSON Syntax Highlighting ---
function renderJSON(obj, depth = 0, maxDepth = 20) {
  if (depth > maxDepth) return '<span class="json-string">[depth limit]</span>';

  if (obj === null) return '<span class="json-null">null</span>';
  if (obj === undefined) return '<span class="json-null">undefined</span>';

  const type = typeof obj;
  if (type === 'string') {
    // Auto-detect and expand JSON-encoded strings
    const trimmed = obj.trim();
    if (trimmed.length > 1 && (trimmed[0] === '{' || trimmed[0] === '[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'object' && parsed !== null) {
          return renderJSON(parsed, depth, maxDepth);
        }
      } catch {
        // JSON parse failed (malformed/incomplete), pretty-format the string
        return `<pre class="json-raw-pre">${escapeHTML(prettyFormatRawJSON(trimmed))}</pre>`;
      }
    }
    return `<span class="json-string">"${escapeHTML(obj)}"</span>`;
  }
  if (type === 'number') return `<span class="json-number">${obj}</span>`;
  if (type === 'boolean') return `<span class="json-boolean">${obj}</span>`;

  if (Array.isArray(obj)) {
    if (obj.length === 0) return '<span class="json-bracket">[]</span>';
    const id = 'j' + Math.random().toString(36).slice(2, 8);
    const items = obj.map((v, i) => {
      const comma = i < obj.length - 1 ? '<span class="json-comma">,</span>' : '';
      return `<div>${renderJSON(v, depth + 1, maxDepth)}${comma}</div>`;
    }).join('');
    const preview = `[${obj.length} items]`;
    return `<span class="json-toggle" data-json-toggle></span><span class="json-bracket">[</span><span class="json-collapsed-preview">${preview}</span><div class="json-collapsible" id="${id}">${items}</div><span class="json-bracket">]</span>`;
  }

  if (type === 'object') {
    const keys = Object.keys(obj);
    if (keys.length === 0) return '<span class="json-bracket">{}</span>';
    const id = 'j' + Math.random().toString(36).slice(2, 8);
    const items = keys.map((k, i) => {
      const comma = i < keys.length - 1 ? '<span class="json-comma">,</span>' : '';
      return `<div><span class="json-key">"${escapeHTML(k)}"</span>: ${renderJSON(obj[k], depth + 1, maxDepth)}${comma}</div>`;
    }).join('');
    const preview = `{${keys.length} keys}`;
    return `<span class="json-toggle" data-json-toggle></span><span class="json-bracket">{</span><span class="json-collapsed-preview">${preview}</span><div class="json-collapsible" id="${id}">${items}</div><span class="json-bracket">}</span>`;
  }

  return escapeHTML(String(obj));
}

// Event delegation for JSON tree toggle (CSP-safe, no inline onclick)
document.addEventListener('click', function(e) {
  const el = e.target.closest('[data-json-toggle]');
  if (!el) return;
  el.classList.toggle('collapsed');
  const collapsible = el.parentElement.querySelector('.json-collapsible');
  if (collapsible) collapsible.classList.toggle('hidden');
});

function escapeHTML(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const timeFormatter = new Intl.DateTimeFormat('en-US', {
  hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function formatTime(ts) {
  return Number.isFinite(ts) && Math.abs(ts) <= 8.64e15 ? timeFormatter.format(ts) : '';
}

// Highlights the tool name inside a card title ("Tool Call: bash" ->
// "Tool Call: " + <span>bash</span>) so it stands out from the fixed
// "Tool Call:" / "Tool Result (unmatched):" prefix.
function highlightToolName(title, toolName) {
  if (!toolName) return escapeHTML(title);
  const idx = title.lastIndexOf(toolName);
  if (idx === -1) return escapeHTML(title);
  const before = title.slice(0, idx);
  const after = title.slice(idx + toolName.length);
  return `${escapeHTML(before)}<span class="agg-tool-name">${escapeHTML(toolName)}</span>${escapeHTML(after)}`;
}

// A still-streaming card (no END/RESULT event yet) gets a pulsing dot
// instead of a static icon, so "in progress" is visible at a glance and
// doesn't read as finished/stalled.
function renderStatusBadge(g) {
  if (g.status && g.status !== 'running' && g.status !== 'done') {
    const kind = ['error', 'failed', 'failure', 'retry'].includes(g.status) ? 'failed' : 'pending';
    return `<span class="agg-status-icon ${kind}">${escapeHTML(g.status)}</span>`;
  }
  return g.completed
    ? `<span class="agg-status-icon done">&#10003; done</span>`
    : `<span class="agg-status-icon pending"><span class="agg-pulse-dot"></span>running</span>`;
}

// 捕获列表只追加或整体清空。改关键词和卡片类型时复用完整的聚合结果。
let cachedAggregation = null;
function currentGroups() {
  const { events, filterConnection } = state;
  if (!cachedAggregation || cachedAggregation.count !== events.length ||
      cachedAggregation.connection !== filterConnection) {
    cachedAggregation = { count: events.length, connection: filterConnection, groups: computeAggregated() };
  }
  return cachedAggregation.groups;
}

// 只高亮纯文本片段。先截取、再转义，避免搜索词或流里的标签进入 HTML。
function matchPreview(value, query, position) {
  if (value == null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const pos = position ?? text.toLowerCase().indexOf(query);
  if (pos < 0) return '';
  const end = pos + query.length;
  const before = (pos > 28 ? '…' : '') + text.slice(Math.max(0, pos - 28), pos);
  const after = text.slice(end, end + 44) + (text.length > end + 44 ? '…' : '');
  return escapeHTML(before) + '<mark>' + escapeHTML(text.slice(pos, end)) + '</mark>' + escapeHTML(after);
}

// 原始搜索和聚合共用流的边界。每次重连重新开始，搜索可保留所有回放帧。
function streamForEvent(streams, event) {
  const { connection, streamId, data } = event;
  if (data.type === 'PAGE_NAVIGATED') {
    streams.clear();
    return null;
  }
  if (state.filterConnection && connection !== state.filterConnection) return null;
  if (!streams.has(connection)) streams.set(connection, new Map());
  const connections = streams.get(connection);
  let stream = connections.get(streamId);
  if (!stream || data.type === 'RUN_STARTED') {
    stream = { threadId: data.threadId ?? stream?.threadId, runId: data.runId, offset: 0 };
    connections.set(streamId, stream);
  }
  return stream;
}

// CHUNK 只需在首帧给出编号。只在同一物理流、同一分片类型内沿用，保留原始数据。
function blockId(stream, event) {
  const { type, messageId, toolCallId } = event.data;
  const id = type.startsWith('TOOL_CALL_') ? toolCallId : messageId;
  if (!type.endsWith('_CHUNK')) return id;
  stream.chunkIds ??= new Map();
  const resolved = id ?? stream.chunkIds.get(type) ?? 'chunk-' + event.index;
  stream.chunkIds.set(type, resolved);
  return resolved;
}

// 不能从去重后的卡片反推原始搜索结果，否则同一轮回放只能命中一次。
function deltaSequences() {
  const streams = new Map();
  const sequences = [];
  for (const evt of state.events) {
    const stream = streamForEvent(streams, evt);
    if (!stream) continue;
    const { type, delta } = evt.data;
    const category = getTypeCategory(type);
    if (!['text', 'reasoning', 'tool'].includes(category)) continue;
    const key = type.startsWith('THINKING_') ? 'thinking' : category + ':' + blockId(stream, evt);
    stream.blocks ??= new Map();
    if (type.endsWith('_START') || type.endsWith('_END')) stream.blocks.delete(key);
    if (typeof delta !== 'string' || !delta) continue;
    if (!stream.blocks.has(key)) {
      const frames = [];
      sequences.push(frames);
      stream.blocks.set(key, frames);
    }
    stream.blocks.get(key).push(evt);
  }
  return sequences;
}

// 只返回和匹配区间相交的帧，不把同一条长消息的其他片段也算作命中。
function matchDeltas(query, matches) {
  if (query.length < 2) return;
  for (const frames of deltaSequences()) {
    if (frames.length < 2) continue;
    const content = frames.map(e => e.data.delta).join('');
    const lower = content.toLowerCase();
    let at = lower.indexOf(query);
    if (at < 0) continue;
    let start = 0;
    let previewAt = -1;
    let preview = '';
    for (const frame of frames) {
      const end = start + frame.data.delta.toLowerCase().length;
      while (at >= 0 && at + query.length <= start) at = lower.indexOf(query, at + 1);
      if (at < 0) break;
      if (at < end) {
        if (previewAt !== at) {
          preview = matchPreview(content, query, at);
          previewAt = at;
        }
        matches.set(frame.index, preview);
      }
      start = end;
    }
  }
}

function getFilteredEvents(events = state.events, matches = new Map()) {
  const query = state.searchQuery.trim().toLowerCase();
  if (query) matchDeltas(query, matches);
  return events.filter(evt => {
    if (state.filterType && evt.data.type !== state.filterType) return false;
    if (state.filterConnection && evt.connection !== state.filterConnection) return false;
    if (query && !matches.has(evt.index)) {
      const preview = matchPreview(evt.data.delta, query) || matchPreview(evt.data.content, query) ||
        matchPreview(evt.data, query) || matchPreview(evt.connection, query) ||
        matchPreview('#' + (evt.index + 1) + ' ' + getEventSummary(evt), query);
      if (!preview) return false;
      matches.set(evt.index, preview);
    }
    return true;
  });
}

function renderEventList(startIndex = 0) {
  const list = document.getElementById('eventList');
  // 新增的增量可能让前一批中的半句话也命中，此时需要重算已显示的行。
  const append = startIndex > 0 && !state.searchQuery && state.visibleEvents > 0;
  const matches = new Map();
  const filtered = getFilteredEvents(append ? state.events.slice(startIndex) : state.events, matches);
  state.visibleEvents = (append ? state.visibleEvents : 0) + filtered.length;
  if (!append && state.selectedEvent != null && !filtered.some(evt => evt.index === state.selectedEvent)) {
    clearEventDetail();
  }

  const html = filtered.map(evt => {
    const cat = getTypeCategory(evt.data.type);
    const selected = state.selectedEvent === evt.index ? ' selected' : '';
    const summary = getEventSummary(evt);
    const time = formatTime(evt.timestamp);

    return `<div class="event-item${selected}" data-index="${evt.index}">
      <span class="event-index">#${evt.index + 1}</span>
      <span class="event-type-badge type-${cat}">${escapeHTML(evt.data.type)}</span>
      <span class="event-summary">${escapeHTML(summary)}</span>
      <span class="event-time">${time}</span>
      ${matches.has(evt.index) ? `<div class="match-preview">${matches.get(evt.index)}</div>` : ''}
    </div>`;
  }).join('');

  if (append) list.insertAdjacentHTML('beforeend', html);
  else list.innerHTML = html || '<div class="detail-placeholder">' +
    (state.events.length ? 'No matching events' : 'No events yet') + '</div>';

  updateStatusbar();
}

function clearEventDetail() {
  state.selectedEvent = null;
  document.getElementById('detailPlaceholder').style.display = '';
  document.getElementById('detailContent').style.display = 'none';
  document.getElementById('detailContent').innerHTML = '';
}

function selectEvent(index) {
  state.selectedEvent = index;
  const evt = state.events[index];

  // Update selection highlight
  document.querySelectorAll('.event-item').forEach(el => {
    el.classList.toggle('selected', parseInt(el.dataset.index) === index);
  });

  // Show detail
  const placeholder = document.getElementById('detailPlaceholder');
  const content = document.getElementById('detailContent');
  placeholder.style.display = 'none';
  content.style.display = 'block';
  content.innerHTML = `<div class="json-tree">${renderJSON(evt.data)}</div>`;
}

// --- Delta Aggregation Engine ---
// 路由中的会话编号优先。通用 AG-UI 连接仍然以 threadId 关联历史。
function computeAggregated() {
  const sessions = new Map();
  const streams = new Map();
  const routes = new Map();
  const aliases = new Map();
  const filter = state.filterConnection;
  function sessionFor(key, id) {
    if (!sessions.has(key)) sessions.set(key, { key, id, events: [], histories: [], runs: new Map() });
    return sessions.get(key);
  }

  for (const evt of state.events) {
    const conn = evt.connection;
    const data = evt.data;
    const stream = streamForEvent(streams, evt);
    if (!stream) continue;
    if (['HISTORY_LOADED', 'HISTORY_CAPTURE_FAILED', 'STREAM_ERROR', 'STREAM_DISCONNECT'].includes(data.type)) continue;
    if (!routes.has(conn)) routes.set(conn, sessionRoute(conn));
    const route = routes.get(conn);
    if (!stream.session) {
      const id = route?.id ?? stream.threadId;
      const key = route?.key || (id != null ? 'thread:' + id : 'conn:' + conn);
      const session = sessionFor(key, id);
      // 手动导入的文件没有地址，仅在标识能唯一定位实时会话时关联。
      if (route) {
        for (const alias of [route.id, data.threadId]) {
          if (alias == null) continue;
          const name = 'thread:' + alias;
          aliases.set(name, !aliases.has(name) || aliases.get(name) === session ? session : null);
        }
      }
      const runId = stream.runId;
      stream.session = session;
      if (data.type === 'RUN_STARTED' && runId) {
        if (!session.runs.has(runId)) session.runs.set(runId, []);
        stream.frames = session.runs.get(runId);
      }
    }

    // resume(0) 从 RUN_STARTED 开始重放。只折叠同轮同位置、内容完全相同的帧。
    // 时间戳精度不足以区分 token；原始事件视图始终保留每次捕获。
    const id = blockId(stream, evt);
    if (stream.frames) {
      const index = stream.offset++;
      const previous = stream.frames[index];
      if (previous && JSON.stringify(previous) === JSON.stringify(data)) continue;
      if (!previous) stream.frames.push(data);
    }
    stream.session.events.push({ ...evt, runId: stream.runId || data.runId, blockId: id });
  }

  const historyOnly = filter && state.histories.some(h => h.connId === filter);
  for (const history of state.histories) {
    if (history.format !== 'message-history') continue;
    if (historyOnly && history.connId !== filter) continue;
    const session = sessions.get(history.scope) || aliases.get(history.scope);
    if (filter && !historyOnly && !session) continue;
    (session || sessionFor(history.scope, history.conversationId)).histories.push(history);
  }

  const groups = [];
  const keys = new Set();
  for (const session of sessions.values()) {
    const projected = aggregateSession(session);
    for (const group of projected) {
      const key = group.type + '|' + group.id;
      group.sessionId = session.id;
      if (keys.has(key) || session.key.startsWith('session:')) {
        group.cardKey = JSON.stringify([session.key, group.runId, key]);
        if (keys.has(group.cardKey)) group.cardKey += '#' + (group.events[0]?.index ?? groups.length);
      }
      keys.add(aggCardKey(group));
      groups.push(group);
    }
  }
  return groups.sort((a, b) => (a.timestamp - b.timestamp) ||
    ((a.events[0]?.index ?? -1) - (b.events[0]?.index ?? -1)));
}

function parseToolArgs(deltas) {
  const objects = deltas.filter(d => d && typeof d === 'object');
  if (objects.length) return objects.at(-1);
  const strings = deltas.filter(d => typeof d === 'string');
  const joined = strings.join('');
  if (!joined) return '';
  try { return JSON.parse(joined); } catch {}
  // 部分提供方每次发送截至当前的完整参数，取最后一个可解析的版本。
  for (let i = strings.length - 1; i >= 0; i--) {
    if (!/^\s*[[{]/.test(strings[i])) continue;
    try { return JSON.parse(strings[i]); } catch {}
  }
  return joined;
}

function aggregateSession(session) {
  const groups = [];
  const blocks = new Map();
  const tools = AGUIHistory.createToolIndex();
  const subAgents = new Map();
  const activities = new Map();
  const terminals = new Map();
  let snapshot;
  let stateTime;
  let statePatches = [];

  for (const h of session.histories) {
    if (h.latestStateSnapshot) snapshot = h.latestStateSnapshot.snapshot;
  }

  // 文本与思考采用相同的增量规则。THINKING 没有 messageId，按轮次和块分开。
  function appendBlock(evt, type, action, id) {
    const data = evt.data;
    const key = JSON.stringify([evt.runId || evt.connection, type, id]);
    let group = blocks.get(key);
    if (!group || (group.completed && action !== 'end')) {
      if (action === 'end') return;
      group = {
        type, title: type === 'text' ? 'Text Message' : id == null ? 'Thinking' : 'Reasoning',
        id: id ?? 'thinking-' + evt.index, runId: evt.runId,
        role: type === 'text' ? data.role || 'assistant' : undefined,
        timestamp: evt.timestamp, resultType: 'text', result: '',
        completed: false, events: [], deltaCount: 0,
      };
      blocks.set(key, group);
      groups.push(group);
    }
    group.events.push(evt);
    if (action === 'end') group.completed = true;
    if (action === 'content' && typeof data.delta === 'string') {
      group.result += data.delta;
      group.deltaCount++;
    }
  }

  for (const evt of session.events) {
    const d = evt.data;
    const runId = evt.runId;
    switch (d.type) {
      case 'TEXT_MESSAGE_START':
      case 'TEXT_MESSAGE_CONTENT':
      case 'TEXT_MESSAGE_CHUNK':
      case 'TEXT_MESSAGE_END':
        appendBlock(evt, 'text', d.type.endsWith('_START') ? 'start' : d.type.endsWith('_END') ? 'end' : 'content', evt.blockId);
        break;
      case 'REASONING_START':
      case 'REASONING_MESSAGE_START':
      case 'REASONING_MESSAGE_CONTENT':
      case 'REASONING_MESSAGE_CHUNK':
      case 'REASONING_MESSAGE_END':
      case 'REASONING_END':
      case 'THINKING_START':
      case 'THINKING_TEXT_MESSAGE_START':
      case 'THINKING_TEXT_MESSAGE_CONTENT':
      case 'THINKING_TEXT_MESSAGE_END':
      case 'THINKING_END': {
        const thinking = d.type.startsWith('THINKING');
        const action = d.type.endsWith('_START') ? 'start' : d.type.endsWith('_END') ? 'end' : 'content';
        appendBlock(evt, 'reasoning', action, thinking ? null : evt.blockId);
        break;
      }
      case 'TOOL_CALL_START':
      case 'TOOL_CALL_ARGS':
      case 'TOOL_CALL_CHUNK':
      case 'TOOL_CALL_RESULT':
      case 'TOOL_CALL_END': {
        const id = evt.blockId;
        let group = tools.find(id, runId);
        if (!group || d.type === 'TOOL_CALL_START') {
          const toolName = d.toolCallName || '?';
          group = {
            type: 'tool', id, runId, title: 'Tool Call: ' + toolName, toolName,
            timestamp: evt.timestamp, events: [], deltas: [], toolResult: null, completed: false,
          };
          tools.add(group);
          groups.push(group);
        }
        group.events.push(evt);
        if (d.delta != null) group.deltas.push(d.delta);
        if (d.type === 'TOOL_CALL_RESULT') group.toolResult = d.content;
        if (d.type === 'TOOL_CALL_END' || d.type === 'TOOL_CALL_RESULT') group.completed = true;
        break;
      }
      case 'STATE_SNAPSHOT':
        snapshot = d.snapshot;
        statePatches = [];
        stateTime = evt.timestamp;
        break;
      case 'STATE_DELTA':
        stateTime ??= evt.timestamp;
        statePatches.push(d.delta);
        break;
      case 'ACTIVITY_SNAPSHOT':
        activities.set(d.messageId, { snapshot: d, timestamp: evt.timestamp, patches: [] });
        break;
      case 'ACTIVITY_DELTA':
        activities.get(d.messageId)?.patches.push(d.patch);
        break;
      case 'RUN_FINISHED':
        if (!terminals.has(runId)) terminals.set(runId, 'done');
        break;
      case 'RUN_ERROR':
        terminals.set(runId, 'error');
        break;
      default: {
        if (d.type !== 'CUSTOM' && Object.hasOwn(TYPE_CATEGORIES, d.type)) break;
        const sub = AGUIHistory.readSubAgent(d);
        if (sub) {
          AGUIHistory.recordSubAgent(subAgents, sub, evt.timestamp, runId, evt);
          break;
        }
        const terminal = AGUIHistory.terminalGroup(d, runId, evt.timestamp, evt);
        if (terminal) terminals.set(terminal.runId, terminal.status);
        const label = d.type === 'CUSTOM' ? d.name || '?' : d.type;
        groups.push(terminal || {
          type: 'custom', title: 'Custom: ' + label, id: label + '#' + (evt.index + 1),
          runId, timestamp: evt.timestamp, events: [evt], deltaCount: 0, completed: true,
          result: d.value !== undefined ? d.value : d, resultType: 'json',
        });
      }
    }
  }

  for (const group of groups) {
    if (group.type === 'tool') {
      group.result = parseToolArgs(group.deltas);
      group.resultType = typeof group.result === 'object' ? 'json' : 'text';
      group.deltaCount = group.deltas.length;
      delete group.deltas;
    }
    if (!group.completed && group.runId && terminals.has(group.runId)) {
      group.status = terminals.get(group.runId);
      group.completed = true;
    }
  }
  groups.push(...subAgents.values());
  if (snapshot !== undefined || statePatches.length) {
    groups.push({
      type: 'state', title: 'Aggregated State', id: 'state', timestamp: stateTime ?? 0,
      result: applyPatches(snapshot ?? {}, statePatches), resultType: 'json',
      deltaCount: statePatches.length, completed: true, events: [],
    });
  }
  for (const [id, activity] of activities) {
    groups.push({
      type: 'other', title: 'Activity: ' + (activity.snapshot.activityType || '?'),
      id, timestamp: activity.timestamp, events: [], completed: true, resultType: 'json',
      result: applyPatches(activity.snapshot.content ?? {}, activity.patches),
      deltaCount: activity.patches.length,
    });
  }
  return mergeHistory(groups, session.histories);
}

// 仅在会话内配对。没有公共 messageId 的历史文本，按同轮、同角色、同正文逐条抵消。
function mergeHistory(live, histories) {
  if (!histories.length) return live;
  const byKey = new Map();
  const tools = AGUIHistory.createToolIndex();
  const used = new Set();
  function identity(group) {
    if (group.type === 'text' || group.type === 'reasoning') {
      if (!group.runId || !group.completed || !group.result) return null;
      return JSON.stringify([group.type, group.runId, group.role, group.result.trim()]);
    }
    return JSON.stringify([group.type, group.id]);
  }
  for (const group of live) {
    if (group.type === 'tool') {
      tools.add(group);
      continue;
    }
    const key = identity(group);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(group);
  }
  const merged = [];
  for (const history of histories) {
    for (const saved of history.groups) {
      const current = saved.type === 'tool'
        ? tools.find(saved.id, saved.runId) : byKey.get(identity(saved))?.shift();
      if (!current || used.has(current)) {
        merged.push({ ...saved });
        continue;
      }
      used.add(current);
      const group = {
        ...saved, mergedWithLive: true, events: current.events, deltaCount: current.deltaCount,
      };
      if (saved.type === 'tool') {
        if (current.result !== '') group.result = current.result;
        if (current.toolResult != null) {
          group.toolResult = current.toolResult;
          group.status = saved.completed ? saved.status : 'done';
          group.completed = true;
        }
        if (saved.toolName === '?') {
          group.title = current.title;
          group.toolName = current.toolName;
        }
      } else if (saved.type === 'subagent') {
        const latest = saved.completed && !current.completed ? saved : current;
        group.status = latest.status;
        group.completed = latest.completed;
        group.result = { ...saved.result, ...current.result, status: latest.status };
        if (!current.result.toolCalls.length) group.result.toolCalls = saved.result.toolCalls;
        group.title = 'SubAgent: ' + (group.result.agentDisplayName || group.result.agentName || saved.id);
      }
      merged.push(group);
    }
  }
  return merged.concat(live.filter(group => !used.has(group)));
}

// 每份快照只复制一次，补丁的值也要复制，避免后续操作改写原始事件。
function applyPatches(snapshot, batches) {
  if (!batches.length) return snapshot;
  let result = structuredClone(snapshot);
  for (const ops of batches) {
    if (!Array.isArray(ops)) continue;
    for (const op of ops) {
      if (!op || !['add', 'replace', 'remove'].includes(op.op)) continue;
      if (op.path === '') {
        result = op.op === 'remove' ? null : structuredClone(op.value);
        continue;
      }
      if (typeof op.path !== 'string' || !op.path.startsWith('/')) continue;
      const path = op.path.slice(1).split('/').map(key => key.replace(/~1/g, '/').replace(/~0/g, '~'));
      const last = path.pop();
      let parent = result;
      // 页面提供的路径只能遍历自有属性，禁止沿原型链写入。
      for (const key of path) {
        if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, key)) {
          parent = null;
          break;
        }
        parent = parent[key];
      }
      if (!parent || typeof parent !== 'object') continue;
      if (Array.isArray(parent)) {
        const index = last === '-' && op.op === 'add' ? parent.length
          : /^(0|[1-9]\d*)$/.test(last) ? Number(last) : -1;
        if (index < 0 || index > parent.length) continue;
        if (op.op === 'add') parent.splice(index, 0, structuredClone(op.value));
        else if (op.op === 'remove') parent.splice(index, 1);
        else if (index < parent.length) parent[index] = structuredClone(op.value);
      } else if (op.op === 'remove') {
        delete parent[last];
      } else if (last !== '__proto__') {
        parent[last] = structuredClone(op.value);
      }
    }
  }
  return result;
}

// --- Lightweight Markdown Rendering ---
function renderMarkdown(text) {
  if (!text) return '';
  // Escape HTML first
  let html = escapeHTML(text);

  // Code blocks: ```lang\n...\n```
  html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const langLabel = lang ? `<span class="md-code-lang">${lang}</span>` : '';
    return `<div class="md-code-block">${langLabel}<pre><code>${code}</code></pre></div>`;
  });

  // Inline code: `...`
  html = html.replace(/`([^`\n]+)`/g, '<code class="md-inline-code">$1</code>');

  // Bold: **...**
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

  // Italic: *...*
  html = html.replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '<em>$1</em>');

  // Headings: # ... (at start of line)
  html = html.replace(/^(#{1,3}) (.+)$/gm, (_, hashes, content) => {
    const level = hashes.length;
    return `<div class="md-h${level}">${content}</div>`;
  });

  // Unordered list items: - ... or * ...
  html = html.replace(/^[-*] (.+)$/gm, '<div class="md-li">$1</div>');

  // Ordered list items: 1. ...
  html = html.replace(/^\d+\. (.+)$/gm, '<div class="md-li md-oli">$1</div>');

  // Line breaks
  html = html.replace(/\n/g, '<br>');

  return html;
}

// --- Aggregated Rendering ---
// The list (left) shows one compact row per card; clicking a row shows its
// full data structure in the detail pane (right) — like the Events tab.
// Keeping detail rendering out of the list means a live event batch that
// rebuilds the list can never blow away an open detail view.
function aggCardKey(g) {
  return g.cardKey || g.type + '|' + g.id;
}

function cardContext(g) {
  const labels = [];
  if (g.sessionId != null) labels.push('session:' + g.sessionId);
  if (g.runId) labels.push('run:' + shorten(g.runId));
  if (g.parentToolCallId) labels.push('parent:' + shorten(g.parentToolCallId));
  return labels.map(label => `<span>${escapeHTML(label)}</span>`).join(' ');
}

function buildAggDetailHTML(g) {
  const cat = getTypeCategory(
    g.type === 'text' ? 'TEXT_MESSAGE_START' :
    g.type === 'tool' ? 'TOOL_CALL_START' :
    g.type === 'reasoning' ? 'REASONING_MESSAGE_START' :
    g.type === 'state' ? 'STATE_SNAPSHOT' : 'RAW'
  );
  const roleLabel = g.role ? ` (${escapeHTML(g.role)})` : '';

  // Render result based on type
  let resultHTML;
  if (g.type === 'text' || g.type === 'reasoning') {
    // Text/reasoning: use markdown renderer
    resultHTML = `<div class="agg-result-text md-content">${renderMarkdown(g.result || '')}</div>`;
  } else {
    // Tool/state/other: always use JSON tree
    // renderJSON auto-detects JSON strings and expands them
    resultHTML = `<div class="json-tree">${renderJSON(g.result)}</div>`;
  }

  let toolResultHTML = '';
  if (g.toolResult !== null && g.toolResult !== undefined) {
    const parsed = typeof g.toolResult === 'string' ? (() => { try { return JSON.parse(g.toolResult); } catch { return g.toolResult; } })() : g.toolResult;
    toolResultHTML = `
      <div class="agg-section">
        <div class="agg-section-title">Tool Result:</div>
        ${typeof parsed === 'object' ? `<div class="json-tree">${renderJSON(parsed)}</div>` : `<div class="agg-result-text md-content">${renderMarkdown(String(parsed))}</div>`}
      </div>`;
  }

  // View Raw: full data structure
  const rawData = { type: g.type, title: g.title, id: g.id };
  if (g.sessionId != null) rawData.sessionId = g.sessionId;
  if (g.runId) rawData.runId = g.runId;
  if (g.status) rawData.status = g.status;
  if (g.parentToolCallId) rawData.parentToolCallId = g.parentToolCallId;
  if (g.toolOutcome) rawData.toolOutcome = g.toolOutcome;
  if (g.role) rawData.role = g.role;
  rawData.completed = g.completed;
  rawData.deltaCount = g.deltaCount;
  rawData.result = g.result;
  if (g.toolResult !== null && g.toolResult !== undefined) rawData.toolResult = g.toolResult;
  const rawId = 'raw' + Math.random().toString(36).slice(2, 8);
  const rawHTML = `
    <div class="agg-section">
      <div class="agg-raw-toggle" data-raw-target="${rawId}">&#123;&#125; View Raw</div>
      <div class="agg-raw-json hidden" id="${rawId}"><div class="json-tree">${renderJSON(rawData)}</div></div>
    </div>`;

  const deltaListHTML = g.events.length > 0 ? `
    <div class="agg-section">
      <div class="agg-section-title">Raw Events (${g.events.length}):</div>
      <div class="agg-delta-list">
        ${g.events.map(e => `<div class="agg-delta-item">#${e.index + 1} ${escapeHTML(e.data.type)} ${escapeHTML(truncate(getEventSummary(e), 90))}</div>`).join('')}
      </div>
    </div>` : '';

  return `
    <div class="agg-detail-header">
      <span class="event-type-badge type-${cat}">${g.type.toUpperCase()}</span>
      ${g.source === 'history' ? `<span class="agg-history-badge">${g.mergedWithLive ? 'HISTORY+LIVE' : 'HISTORY'}</span>` : ''}
      <span>${highlightToolName(g.title, g.toolName)}${roleLabel}</span>
    </div>
    <div class="agg-detail-meta">
      id:${escapeHTML(shorten(g.id))} ${cardContext(g)}${g.timestamp ? ` &middot; ${formatTime(g.timestamp)}` : ''} &middot; ${renderStatusBadge(g)} ${g.deltaCount} deltas
    </div>
    <div class="agg-section">
      <div class="agg-section-title">Aggregated Result:</div>
      ${resultHTML}
    </div>
    ${toolResultHTML}
    ${rawHTML}
    ${deltaListHTML}`;
}

function showAggDetail(g) {
  const placeholder = document.getElementById('aggDetailPlaceholder');
  const content = document.getElementById('aggDetailContent');
  const closeBtn = document.getElementById('aggDetailClose');
  const splitPane = document.getElementById('aggregatedSplitPane');
  if (!g) {
    placeholder.style.display = '';
    content.style.display = 'none';
    content.innerHTML = '';
    closeBtn.style.display = 'none';
    if (splitPane) splitPane.classList.add('agg-detail-collapsed');
    return;
  }
  placeholder.style.display = 'none';
  content.style.display = 'block';
  closeBtn.style.display = 'flex';
  if (splitPane) splitPane.classList.remove('agg-detail-collapsed');
  content.innerHTML = buildAggDetailHTML(g);

  content.querySelectorAll('.agg-raw-toggle').forEach(el => {
    el.addEventListener('click', () => {
      const target = document.getElementById(el.getAttribute('data-raw-target'));
      if (target) target.classList.toggle('hidden');
    });
  });
}

function closeAggDetail() {
  state.selectedAggKey = null;
  document.getElementById('aggregatedList').querySelectorAll('.agg-card').forEach(el => {
    el.classList.remove('selected');
  });
  showAggDetail(null);
}

function selectAggregatedItem(key, groups) {
  // Clicking the already-open card again closes it, same as the ✕ button.
  if (state.selectedAggKey === key) {
    closeAggDetail();
    return;
  }
  state.selectedAggKey = key;
  document.getElementById('aggregatedList').querySelectorAll('.agg-card').forEach(el => {
    el.classList.toggle('selected', el.dataset.cardKey === key);
  });
  showAggDetail(groups.find(g => aggCardKey(g) === key) || null);
}

// 先还原完整结果再筛选，防止过滤掉 START、参数或返回值导致卡片内容残缺。
function cardMatch(group, query) {
  const status = group.status || (group.completed ? 'done' : 'running');
  const source = group.mergedWithLive ? 'history+live' : group.source || 'live';
  const fields = [group.title, group.result, group.toolResult, group.type, group.role,
    'id:' + group.id, group.toolOutcome, status, source];
  if (group.sessionId != null) fields.push('session:' + group.sessionId);
  if (group.runId) fields.push('run:' + group.runId);
  if (group.parentToolCallId) fields.push('parent:' + group.parentToolCallId);
  for (const value of fields) {
    const preview = matchPreview(value, query);
    if (preview) return preview;
  }
  for (const event of group.events) {
    const preview = matchPreview(event.data, query);
    if (preview) return preview;
  }
  return '';
}

function latestHistoryFailure() {
  for (let index = state.events.length - 1; index >= 0; index--) {
    const evt = state.events[index];
    if (state.filterConnection && evt.connection !== state.filterConnection) continue;
    if (evt.data.type === 'HISTORY_LOADED') return null;
    if (evt.data.type === 'HISTORY_CAPTURE_FAILED') return evt.data.reason;
  }
  return null;
}

function renderAggregated() {
  const container = document.getElementById('aggregatedList');
  const all = currentGroups();
  const query = state.searchQuery.trim().toLowerCase();
  const matches = new Map();
  const groups = all.filter(group => {
    if (state.filterGroup && group.type !== state.filterGroup) return false;
    if (!query) return true;
    const preview = cardMatch(group, query);
    if (!preview) return false;
    matches.set(group, preview);
    return true;
  });
  state.visibleCards = groups.length;
  state.totalCards = all.length;
  updateStatusbar();

  if (groups.length === 0) {
    const failure = !all.length && latestHistoryFailure();
    container.innerHTML = '<div class="detail-placeholder">' +
      (all.length ? 'No matching cards' : failure ? escapeHTML(failure) : 'No aggregated data yet') + '</div>';
    state.selectedAggKey = null;
    showAggDetail(null);
    return;
  }

  container.innerHTML = groups.map((g) => {
    const key = aggCardKey(g);
    const cat = getTypeCategory(
      g.type === 'text' ? 'TEXT_MESSAGE_START' :
      g.type === 'tool' ? 'TOOL_CALL_START' :
      g.type === 'reasoning' ? 'REASONING_MESSAGE_START' :
      g.type === 'state' ? 'STATE_SNAPSHOT' : 'RAW'
    );
    const roleLabel = g.role ? ` (${escapeHTML(g.role)})` : '';
    const selected = state.selectedAggKey === key ? ' selected' : '';

    return `<div class="agg-card${selected}" data-card-key="${escapeHTML(key)}">
      <div class="agg-card-title">
        <span class="event-type-badge type-${cat}">${g.type.toUpperCase()}</span>
        ${g.source === 'history' ? `<span class="agg-history-badge">${g.mergedWithLive ? 'HISTORY+LIVE' : 'HISTORY'}</span>` : ''}
        <span class="agg-card-title-text">${highlightToolName(g.title, g.toolName)}${roleLabel}</span>
      </div>
      ${matches.has(g) ? `<div class="match-preview">${matches.get(g)}</div>` : ''}
      <div class="agg-card-meta">
        <span>id:${escapeHTML(shorten(g.id))}</span>
        ${cardContext(g)}
        ${g.timestamp ? `<span class="agg-card-time">${formatTime(g.timestamp)}</span>` : ''}
        ${renderStatusBadge(g)} ${g.deltaCount} deltas
      </div>
    </div>`;
  }).join('');

  container.querySelectorAll('.agg-card').forEach(el => {
    el.addEventListener('click', () => selectAggregatedItem(el.dataset.cardKey, groups));
  });

  // Keep the detail pane in sync with a still-streaming selected item
  // instead of dropping the selection on every live re-render.
  if (state.selectedAggKey) {
    const selected = groups.find(g => aggCardKey(g) === state.selectedAggKey);
    if (!selected) state.selectedAggKey = null;
    showAggDetail(selected);
  }
}

// --- Connection Filter ---
function updateConnectionFilter() {
  const select = document.getElementById('connectionFilter');
  const current = select.value;
  select.innerHTML = '<option value="">All Connections</option>' +
    state.connections.map(c => {
      const route = sessionRoute(c);
      const label = route ? '#' + route.id + ' · ' + c : c;
      return `<option value="${escapeHTML(c)}">${escapeHTML(label)}</option>`;
    }).join('');
  select.value = current;
  document.getElementById('connectionCount').textContent = `${state.connections.length} connections`;
}

function updateStatusbar() {
  const dropped = state.dropped ? ` · ${state.dropped} dropped` : '';
  const aggregated = state.activeTab === 'aggregated';
  const visible = aggregated ? state.visibleCards : state.visibleEvents;
  const total = aggregated ? state.totalCards : state.events.length;
  const filtered = state.searchQuery || (aggregated ? state.filterGroup : state.filterType || state.filterConnection);
  const count = filtered ? `${visible} / ${total}` : total;
  document.getElementById('eventCount').textContent = `${count} ${aggregated ? 'cards' : 'events'}${dropped}`;
  document.getElementById('connectionCount').textContent = `${state.connections.length} connections`;
}

// Mirror the History checkbox into the page context (read by injected.js on
// every JSON response). Must be re-applied after each page load.
function applyHistoryToggle() {
  const el = document.getElementById('historyToggle');
  const enabled = !el || el.checked;
  chrome.devtools.inspectedWindow.eval(
    'window.__AGUI_HISTORY_ENABLED__ = ' + (enabled ? 'true' : 'false') + '; void 0;'
  );
}

// --- Resizer ---
// Both tabs use the same split-pane markup with distinct ids (the Events
// and Aggregated list panes share a CSS class, so a class-based lookup
// here would always resize the first one).
function setupResizer(resizerId, paneId) {
  const resizer = document.getElementById(resizerId);
  const leftPane = document.getElementById(paneId);
  if (!resizer || !leftPane) return;
  let startX, startWidth;

  resizer.addEventListener('mousedown', (e) => {
    startX = e.clientX;
    startWidth = leftPane.offsetWidth;
    resizer.classList.add('active');
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    e.preventDefault();
  });

  function onMouseMove(e) {
    const newWidth = startWidth + (e.clientX - startX);
    if (newWidth >= 200 && newWidth <= 600) {
      leftPane.style.width = newWidth + 'px';
    }
  }

  function onMouseUp() {
    resizer.classList.remove('active');
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
  }
}

function renderActiveView(startIndex = 0) {
  if (state.activeTab === 'aggregated') renderAggregated();
  else renderEventList(startIndex);
}

// 两个页签共享关键词和连接，事件类型与卡片类型各自保留。
function setupTabs() {
  const types = /** @type {HTMLSelectElement} */ (document.getElementById('typeFilter'));
  const input = /** @type {HTMLInputElement} */ (document.getElementById('searchInput'));
  const eventOptions = types.innerHTML;
  const cardOptions = Object.entries({
    '': 'All cards', text: 'Text', tool: 'Tool', reasoning: 'Reasoning',
    subagent: 'SubAgent', state: 'State', custom: 'Custom', other: 'Activity',
  }).map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      state.activeTab = tab;
      const aggregated = tab === 'aggregated';
      types.innerHTML = aggregated ? cardOptions : eventOptions;
      types.value = aggregated ? state.filterGroup : state.filterType;
      input.placeholder = aggregated ? 'Search cards…' : 'Search events…';
      renderActiveView();
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.toggle('active', c.dataset.tab === tab));
    });
  });
}

// --- Event Handlers ---
function setupEventHandlers() {
  document.getElementById('eventList').addEventListener('click', event => {
    if (!(event.target instanceof Element)) return;
    const row = event.target.closest('.event-item');
    if (row) selectEvent(Number(row.getAttribute('data-index')));
  });

  document.getElementById('clearBtn').addEventListener('click', () => {
    resetCapture({ drainPageQueue: true });
  });

  document.getElementById('aggDetailClose').addEventListener('click', closeAggDetail);

  document.getElementById('typeFilter').addEventListener('change', (e) => {
    const value = /** @type {HTMLSelectElement} */ (e.target).value;
    if (state.activeTab === 'aggregated') state.filterGroup = value;
    else state.filterType = value;
    renderActiveView();
  });

  document.getElementById('connectionFilter').addEventListener('change', (e) => {
    state.filterConnection = /** @type {HTMLSelectElement} */ (e.target).value;
    state.selectedAggKey = null;
    showAggDetail(null);
    renderActiveView();
  });

  let searchTimeout;
  const search = /** @type {HTMLInputElement} */ (document.getElementById('searchInput'));
  search.addEventListener('input', () => {
    clearTimeout(searchTimeout);
    const applySearch = () => {
      state.searchQuery = search.value.trim();
      renderActiveView();
    };
    if (search.value.trim()) searchTimeout = setTimeout(applySearch, 120);
    else applySearch();
  });

  document.getElementById('historyToggle').addEventListener('change', applyHistoryToggle);

  const importFile = document.getElementById('importFile');
  document.getElementById('importBtn').addEventListener('click', () => importFile.click());
  importFile.addEventListener('change', () => {
    const file = importFile.files[0];
    importFile.value = ''; // allow re-importing the same file
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const json = JSON.parse(String(reader.result));
        const format = AGUIHistory.detectHistoryPayload(json);
        if (!format) {
          document.getElementById('eventCount').textContent = 'Import failed: unrecognized format';
          return;
        }
        ingestHistory({
          connId: 'IMPORT ' + file.name,
          url: file.name,
          method: 'IMPORT',
          format,
          payload: json,
          timestamp: Date.now(),
        });
        renderActiveView();
      } catch (err) {
        document.getElementById('eventCount').textContent = 'Import failed: ' + err.message;
      }
    };
    reader.readAsText(file);
  });
}

// --- Init ---
function init() {
  setupTabs();
  setupResizer('resizer', 'eventListPane');
  setupResizer('aggResizer', 'aggregatedListPane');
  setupEventHandlers();
  setupNavigationListener();
  setupNetworkListener();
  updateStatusbar();
}

init();
