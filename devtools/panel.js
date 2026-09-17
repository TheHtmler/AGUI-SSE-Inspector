// ============================================================
// AG-UI SSE Inspector - Panel Logic
// ============================================================

// --- State ---
const state = {
  events: [],           // All captured SSE events
  connections: [],      // SSE connection URLs
  selectedEvent: null,  // Currently selected event index
  selectedAggKey: null,  // Currently selected aggregated card ("type|id")
  activeTab: 'events',
  filterType: '',
  filterConnection: '',
  searchQuery: '',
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
  ACTIVITY_SNAPSHOT: 'other', ACTIVITY_DELTA: 'other',
  RAW: 'other', CUSTOM: 'other',
  HISTORY_LOADED: 'other',
  STREAM_ERROR: 'lifecycle', STREAM_DISCONNECT: 'lifecycle',
  PAGE_NAVIGATED: 'lifecycle',
};

function getTypeCategory(type) {
  return TYPE_CATEGORIES[type] || 'other';
}

function getEventSummary(event) {
  const data = event.data;
  switch (data.type) {
    case 'RUN_STARTED': return `thread:${shorten(data.threadId)} run:${shorten(data.runId)}`;
    case 'RUN_FINISHED': return `run:${shorten(data.runId)}`;
    case 'RUN_ERROR': return data.message || data.code || '';
    case 'TEXT_MESSAGE_START': return `msg:${shorten(data.messageId)} role:${data.role || '?'}`;
    case 'TEXT_MESSAGE_CONTENT': return truncate(data.delta, 40);
    case 'TEXT_MESSAGE_END': return `msg:${shorten(data.messageId)}`;
    case 'TOOL_CALL_START': return `${data.toolCallName || '?'} id:${shorten(data.toolCallId)}`;
    case 'TOOL_CALL_ARGS': return truncate(typeof data.delta === 'string' ? data.delta : JSON.stringify(data.delta), 40);
    case 'TOOL_CALL_END': return `id:${shorten(data.toolCallId)}`;
    case 'TOOL_CALL_RESULT': return truncate(typeof data.content === 'string' ? data.content : JSON.stringify(data.content), 40);
    case 'STATE_SNAPSHOT': return `keys:${Object.keys(data.snapshot || {}).length}`;
    case 'STATE_DELTA': return `ops:${(data.delta || []).length}`;
    case 'MESSAGES_SNAPSHOT': return `msgs:${(data.messages || []).length}`;
    case 'REASONING_MESSAGE_CONTENT': return truncate(data.delta, 40);
    case 'ACTIVITY_SNAPSHOT': return `${data.activityType || ''} msg:${shorten(data.messageId)}`;
    case 'ACTIVITY_DELTA': return `ops:${(data.patch || []).length}`;
    case 'CUSTOM': return data.name || '';
    case 'STREAM_ERROR': return data.error || '';
    case 'STREAM_DISCONNECT': return `reason:${data.reason || '?'}`;
    case 'HISTORY_LOADED': return `msgs:${data.messageCount} conv:${shorten(data.conversationId)}`;
    case 'PAGE_NAVIGATED': return truncate(data.url || '', 60);
    default: return '';
  }
}

function shorten(s) {
  if (!s) return '?';
  return s.length > 8 ? s.slice(0, 8) + '..' : s;
}

function truncate(s, max) {
  if (!s) return '';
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
  state.connections = [];
  state.histories = [];
  state.selectedEvent = null;
  state.selectedAggKey = null;
  // The connections it pointed at are gone; leaving it set would filter the
  // new page's events out of both views.
  state.filterConnection = '';
  const connSelect = document.getElementById('connectionFilter');
  if (connSelect) connSelect.value = '';

  document.getElementById('detailPlaceholder').style.display = '';
  document.getElementById('detailContent').style.display = 'none';
  document.getElementById('detailContent').innerHTML = '';

  updateConnectionFilter();
  renderEventList();
  renderAggregated();
  updateStatusbar();

  if (drainPageQueue) {
    chrome.devtools.inspectedWindow.eval(
      'if (window.__AGUI_SSE_QUEUE__) { window.__AGUI_SSE_QUEUE__.length = 0; window.__AGUI_SSE_QUEUE__.__overflow = 0; } void 0;'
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
  if (isPreserveLogEnabled()) {
    state.events.push({
      index: state.events.length,
      data: { type: 'PAGE_NAVIGATED', url: url || '' },
      connection: '',
      timestamp: Date.now(),
    });
    renderEventList();
    updateStatusbar();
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
  const POLL_FAST = 100;
  const POLL_SLOW = 500;
  const BATCH_SIZE = 200;
  let pollTimer = null;

  function poll() {
    chrome.devtools.inspectedWindow.eval(
      `(function() {
        var q = window.__AGUI_SSE_QUEUE__;
        if (!q || q.length === 0) return null;
        var batch = q.splice(0, ${BATCH_SIZE});
        var overflow = q.__overflow || 0;
        if (overflow) { q.__overflow = 0; }
        return JSON.stringify({ items: batch, overflow: overflow, remaining: q.length });
      })()`,
      (result, err) => {
        let nextInterval = POLL_SLOW;

        if (err) {
          console.warn('[AG-UI] Poll error:', err);
          pollTimer = setTimeout(poll, POLL_SLOW);
          return;
        }

        if (result) {
          try {
            const data = JSON.parse(result);
            let changed = false;

            if (data.overflow > 0) {
              console.warn(`[AG-UI] Queue overflow: ${data.overflow} events dropped`);
            }

            for (const msg of data.items) {
              if (msg.msgType === 'connection') {
                if (!state.connections.includes(msg.connId)) {
                  state.connections.push(msg.connId);
                  updateConnectionFilter();
                }
              } else if (msg.msgType === 'event') {
                state.events.push({
                  index: state.events.length,
                  data: msg.event,
                  connection: msg.connId,
                  timestamp: msg.timestamp || Date.now(),
                });
                changed = true;
              } else if (msg.msgType === 'error') {
                console.warn(`[AG-UI] Stream error [${msg.connId}]:`, msg.error);
                state.events.push({
                  index: state.events.length,
                  data: { type: 'STREAM_ERROR', error: msg.error, connId: msg.connId },
                  connection: msg.connId,
                  timestamp: msg.timestamp || Date.now(),
                });
                changed = true;
              } else if (msg.msgType === 'disconnect') {
                state.events.push({
                  index: state.events.length,
                  data: { type: 'STREAM_DISCONNECT', reason: msg.reason, connId: msg.connId },
                  connection: msg.connId,
                  timestamp: msg.timestamp || Date.now(),
                });
                changed = true;
              } else if (msg.msgType === 'history') {
                try {
                  ingestHistory(msg);
                  changed = true;
                } catch (e) {
                  console.warn('[AG-UI] History ingest error:', e);
                }
              }
            }

            if (changed) {
              renderEventList();
              renderAggregated();
            }
            updateStatusbar();

            // Fast poll if there are remaining items in queue
            nextInterval = data.remaining > 0 ? POLL_FAST : POLL_SLOW;
          } catch (e) {
            console.warn('[AG-UI] Poll parse error:', e);
          }
        }

        pollTimer = setTimeout(poll, nextInterval);
      }
    );
  }

  poll();
}

// --- History ingestion ---
// msg: { connId, url, method, format, payload, timestamp } — from the page
// hook (Task 4) or the Import button (Task 7).
function ingestHistory(msg) {
  let existingHistory = null;
  let mergedPayload = msg.payload;
  let incomingConverted = null;

  if (msg.format === 'message-history') {
    incomingConverted = AGUIHistory.convertMessageHistory(msg.payload);
    existingHistory = state.histories.find(h =>
      incomingConverted.conversationId
        ? h.conversationId === incomingConverted.conversationId
        : h.connId === msg.connId
    ) || null;
    mergedPayload = AGUIHistory.mergeMessageHistoryPayloads(
      existingHistory && existingHistory.raw,
      msg.payload
    );
  }

  const converted = msg.format === 'message-history'
    ? AGUIHistory.convertMessageHistory(mergedPayload)
    : {
        conversationId: null,
        sessionName: null,
        agentName: null,
        groups: [],
        latestStateSnapshot: null,
        events: Array.isArray(msg.payload) ? msg.payload : [],
      };

  const entry = {
    // 同一会话的分页地址可能不同，统一沿用首次捕获的连接标识。
    connId: existingHistory ? existingHistory.connId : msg.connId,
    url: existingHistory ? existingHistory.url : msg.url,
    timestamp: msg.timestamp || Date.now(),
    conversationId: converted.conversationId,
    groups: converted.groups,
    latestStateSnapshot: converted.latestStateSnapshot,
    events: converted.events,
    raw: mergedPayload,
  };
  // Replace any previous capture of the same history (page reloads and
  // per-turn refetches re-capture it) so persisted groups don't stack.
  state.histories = state.histories.filter(h =>
    entry.conversationId
      ? h.conversationId !== entry.conversationId
      : h.connId !== entry.connId
  );
  state.histories.push(entry);

  if (!state.connections.includes(entry.connId)) {
    state.connections.push(entry.connId);
    updateConnectionFilter();
  }

  // 只追加当前响应携带的真实事件，避免分页重算时重复加入旧事件。
  const eventsToAppend = incomingConverted ? incomingConverted.events : entry.events;
  for (const ev of eventsToAppend) {
    state.events.push({
      index: state.events.length,
      data: ev,
      connection: entry.connId,
      timestamp: ev.timestamp || entry.timestamp,
    });
  }

  // 每次捕获只记录一个加载标记，不为历史消息伪造逐条流事件。
  state.events.push({
    index: state.events.length,
    data: {
      type: 'HISTORY_LOADED',
      url: msg.url,
      messageCount: converted.groups.length,
      conversationId: converted.conversationId,
      payload: mergedPayload,
    },
    connection: entry.connId,
    timestamp: entry.timestamp,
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
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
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
  return g.completed
    ? `<span class="agg-status-icon done">&#10003; done</span>`
    : `<span class="agg-status-icon pending"><span class="agg-pulse-dot"></span>running</span>`;
}

// --- Event List Rendering ---
function getFilteredEvents() {
  return state.events.filter(evt => {
    if (state.filterType && evt.data.type !== state.filterType) return false;
    if (state.filterConnection && evt.connection !== state.filterConnection) return false;
    if (state.searchQuery) {
      const json = JSON.stringify(evt.data).toLowerCase();
      if (!json.includes(state.searchQuery.toLowerCase())) return false;
    }
    return true;
  });
}

function renderEventList() {
  const list = document.getElementById('eventList');
  const filtered = getFilteredEvents();

  list.innerHTML = filtered.map(evt => {
    const cat = getTypeCategory(evt.data.type);
    const selected = state.selectedEvent === evt.index ? ' selected' : '';
    const summary = getEventSummary(evt);
    const time = formatTime(evt.timestamp);

    return `<div class="event-item${selected}" data-index="${evt.index}">
      <span class="event-index">#${evt.index + 1}</span>
      <span class="event-type-badge type-${cat}">${evt.data.type}</span>
      <span class="event-summary">${escapeHTML(summary)}</span>
      <span class="event-time">${time}</span>
    </div>`;
  }).join('');

  // Re-attach click handlers
  list.querySelectorAll('.event-item').forEach(el => {
    el.addEventListener('click', () => {
      const index = parseInt(el.dataset.index);
      selectEvent(index);
    });
  });

  document.getElementById('eventCount').textContent = `${state.events.length} events`;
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
function computeAggregated() {
  const groups = [];
  const textMessages = {};   // messageId -> { start, deltas, end, events }
  const toolCalls = {};      // toolCallId -> { start, deltas, end, result, events }
  const reasoning = {};      // messageId -> { start, deltas, end, events }
  let stateSnapshot = null;
  const stateDeltas = [];
  let stateFirstTs = null;    // earliest STATE_SNAPSHOT/STATE_DELTA timestamp, for ordering the card
  let activitySnapshots = {}; // messageId -> snapshot
  const activityDeltas = {};  // messageId -> [deltas]
  const activityFirstTs = {}; // messageId -> earliest timestamp seen
  const customEvents = [];    // CUSTOM + structurally-matched extension events

  // Apply connection filter to avoid merging duplicates from multiple connections
  const events = state.filterConnection
    ? state.events.filter(e => e.connection === state.filterConnection)
    : state.events;

  // Correlate connections to AG-UI threads (RUN_STARTED & co. carry a
  // threadId) so a filtered view can fold in history from the same session.
  const connThreads = new Map(); // connId -> Set<threadId>
  for (const evt of state.events) {
    const tid = evt.data && evt.data.threadId;
    if (typeof tid === 'string' && tid) {
      let set = connThreads.get(evt.connection);
      if (!set) connThreads.set(evt.connection, (set = new Set()));
      set.add(tid);
    }
  }

  // Which captured histories participate in this view:
  //   - no filter: all of them fold in
  //   - a history entry selected (its own connId, 'IMPORT …' or the history
  //     endpoint URL): that history alone
  //   - a stream connection selected: only histories whose conversationId
  //     matches one of the connection's threadIds (same session); when
  //     nothing matches, the view stays strictly limited to live data
  let includedHistories;
  if (!state.filterConnection) {
    includedHistories = state.histories;
  } else if (state.histories.some(h => h.connId === state.filterConnection)) {
    includedHistories = state.histories.filter(h => h.connId === state.filterConnection);
  } else {
    const threads = connThreads.get(state.filterConnection);
    includedHistories = threads
      ? state.histories.filter(h => h.conversationId && threads.has(h.conversationId))
      : [];
  }

  // Deduplicate: skip events with same type + id + delta from different connections
  const seen = new Set();
  for (const evt of events) {
    const d = evt.data;
    // Deduplicate events from multiple connections with same content
    const dedupKey = d.type + '|' + (d.messageId || d.toolCallId || d.name || '') + '|' + evt.timestamp;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    // Use connection-scoped keys to isolate data from different SSE connections
    const conn = evt.connection || '';
    switch (d.type) {
      case 'TEXT_MESSAGE_START':
        textMessages[conn + '|' + d.messageId] = { start: d, deltas: [], end: null, events: [evt] };
        break;
      case 'TEXT_MESSAGE_CONTENT': {
        const k = conn + '|' + d.messageId;
        if (textMessages[k]) {
          textMessages[k].deltas.push(d.delta);
          textMessages[k].events.push(evt);
        }
        break;
      }
      case 'TEXT_MESSAGE_END': {
        const k = conn + '|' + d.messageId;
        if (textMessages[k]) {
          textMessages[k].end = d;
          textMessages[k].events.push(evt);
        }
        break;
      }
      case 'TOOL_CALL_START':
        toolCalls[conn + '|' + d.toolCallId] = { start: d, deltas: [], end: null, result: null, events: [evt] };
        break;
      case 'TOOL_CALL_ARGS': {
        const k = conn + '|' + d.toolCallId;
        if (toolCalls[k]) {
          toolCalls[k].deltas.push(d.delta);
          toolCalls[k].events.push(evt);
        }
        break;
      }
      case 'TOOL_CALL_END': {
        const k = conn + '|' + d.toolCallId;
        if (toolCalls[k]) {
          toolCalls[k].end = d;
          toolCalls[k].events.push(evt);
        }
        break;
      }
      case 'TOOL_CALL_RESULT': {
        const k = conn + '|' + d.toolCallId;
        if (toolCalls[k]) {
          toolCalls[k].result = d;
          toolCalls[k].events.push(evt);
        }
        break;
      }
      case 'REASONING_MESSAGE_START':
        reasoning[conn + '|' + d.messageId] = { start: d, deltas: [], end: null, events: [evt] };
        break;
      case 'REASONING_MESSAGE_CONTENT': {
        const k = conn + '|' + d.messageId;
        if (reasoning[k]) {
          reasoning[k].deltas.push(d.delta);
          reasoning[k].events.push(evt);
        }
        break;
      }
      case 'REASONING_MESSAGE_END': {
        const k = conn + '|' + d.messageId;
        if (reasoning[k]) {
          reasoning[k].end = d;
          reasoning[k].events.push(evt);
        }
        break;
      }
      case 'STATE_SNAPSHOT':
        stateSnapshot = d.snapshot;
        if (stateFirstTs === null || evt.timestamp < stateFirstTs) stateFirstTs = evt.timestamp;
        break;
      case 'STATE_DELTA':
        stateDeltas.push(d.delta);
        if (stateFirstTs === null || evt.timestamp < stateFirstTs) stateFirstTs = evt.timestamp;
        break;
      case 'ACTIVITY_SNAPSHOT':
        activitySnapshots[d.messageId] = { ...d };
        activityDeltas[d.messageId] = activityDeltas[d.messageId] || [];
        if (activityFirstTs[d.messageId] === undefined || evt.timestamp < activityFirstTs[d.messageId]) activityFirstTs[d.messageId] = evt.timestamp;
        break;
      case 'ACTIVITY_DELTA':
        activityDeltas[d.messageId] = activityDeltas[d.messageId] || [];
        activityDeltas[d.messageId].push(d.patch);
        if (activityFirstTs[d.messageId] === undefined || evt.timestamp < activityFirstTs[d.messageId]) activityFirstTs[d.messageId] = evt.timestamp;
        break;
      case 'CUSTOM':
        customEvents.push(evt);
        break;
      default:
        // Vendor-specific extension events (unknown type, but structurally
        // event-like): surface them as custom cards instead of dropping them.
        if (typeof d.type === 'string' && !(d.type in TYPE_CATEGORIES)) {
          customEvents.push(evt);
        }
        break;
    }
  }

  // Build aggregated results
  // Extract original id from connection-scoped key "conn|id"
  const originalId = (key) => key.includes('|') ? key.split('|').slice(1).join('|') : key;

  // Text messages
  for (const [id, msg] of Object.entries(textMessages)) {
    const fullText = msg.deltas.join('');
    const completed = !!msg.end;
    groups.push({
      type: 'text',
      title: `Text Message`,
      id: originalId(id),
      role: msg.start.role || 'assistant',
      result: fullText,
      resultType: 'text',
      deltaCount: msg.deltas.length,
      completed,
      events: msg.events,
      timestamp: msg.events[0].timestamp,
    });
  }

  // Tool calls
  for (const [id, tc] of Object.entries(toolCalls)) {
    let argsParsed = null;
    if (tc.deltas.length === 0) {
      argsParsed = '';
    } else {
      const strDeltas = tc.deltas.filter(d => typeof d === 'string');
      const objDeltas = tc.deltas.filter(d => typeof d === 'object' && d !== null);

      // Strategy 1: if any delta is already an object, use the last one
      if (objDeltas.length > 0) {
        argsParsed = objDeltas[objDeltas.length - 1];
      }

      // Strategy 2: standard incremental join
      if (argsParsed === null && strDeltas.length > 0) {
        const joined = strDeltas.join('');
        try { argsParsed = JSON.parse(joined); } catch {}
      }

      // Strategy 3: detect accumulated pattern
      // If multiple string deltas share the same opening prefix,
      // they are accumulated (each is the full text so far), not incremental.
      // Use only the longest one (the most complete state).
      if (argsParsed === null && strDeltas.length > 1) {
        const prefix = strDeltas[0].substring(0, Math.min(8, strDeltas[0].length));
        const isAccumulated = strDeltas.length > 2 &&
          strDeltas.filter(d => d.startsWith(prefix)).length > strDeltas.length * 0.3;
        if (isAccumulated) {
          // Use the longest delta (most complete accumulated value)
          let longest = strDeltas[0];
          for (const d of strDeltas) {
            if (d.length > longest.length) longest = d;
          }
          try { argsParsed = JSON.parse(longest.trim()); } catch {}
        }
      }

      // Strategy 4: try each individual delta for valid JSON
      if (argsParsed === null) {
        for (let i = tc.deltas.length - 1; i >= 0; i--) {
          const d = tc.deltas[i];
          if (typeof d === 'string' && d.length > 2) {
            try { argsParsed = JSON.parse(d); break; } catch {}
          }
        }
      }

      // Strategy 5: raw fallback
      if (argsParsed === null) {
        argsParsed = strDeltas.join('');
      }
    }
    const completed = !!tc.end;
    const toolName = tc.start.toolCallName || '?';
    groups.push({
      type: 'tool',
      title: `Tool Call: ${toolName}`,
      toolName,
      id: originalId(id),
      result: argsParsed,
      resultType: typeof argsParsed === 'object' ? 'json' : 'text',
      toolResult: tc.result ? tc.result.content : null,
      deltaCount: tc.deltas.length,
      completed,
      events: tc.events,
      timestamp: tc.events[0].timestamp,
    });
  }

  // Reasoning
  for (const [id, r] of Object.entries(reasoning)) {
    const fullText = r.deltas.join('');
    const completed = !!r.end;
    groups.push({
      type: 'reasoning',
      title: `Reasoning`,
      id: originalId(id),
      result: fullText,
      resultType: 'text',
      deltaCount: r.deltas.length,
      completed,
      events: r.events,
      timestamp: r.events[0].timestamp,
    });
  }

  // State baseline: when the live stream sent no STATE_SNAPSHOT (e.g. a
  // continued thread), seed from the most recent history snapshot, then let
  // live STATE_DELTAs apply on top. A live snapshot replaces this baseline.
  if (stateSnapshot === null) {
    let best = null;
    for (const h of includedHistories) {
      const snap = h.latestStateSnapshot;
      if (snap && snap.snapshot !== undefined &&
          (best === null || (snap.timestamp || 0) > (best.timestamp || 0))) {
        best = snap;
      }
    }
    if (best) stateSnapshot = best.snapshot;
  }

  // State
  if (stateSnapshot !== null || stateDeltas.length > 0) {
    let currentState = stateSnapshot ? JSON.parse(JSON.stringify(stateSnapshot)) : {};
    for (const ops of stateDeltas) {
      currentState = applyJsonPatch(currentState, ops);
    }
    groups.push({
      type: 'state',
      title: 'Aggregated State',
      id: 'state',
      result: currentState,
      resultType: 'json',
      deltaCount: stateDeltas.length,
      completed: true,
      events: [],
      // 0 when the state came only from a history baseline (no live
      // STATE_SNAPSHOT/STATE_DELTA event) — sorts first and hides the time
      // badge, since there's no real "occurred at" moment to show.
      timestamp: stateFirstTs !== null ? stateFirstTs : 0,
    });
  }

  // Activity
  for (const [id, snap] of Object.entries(activitySnapshots)) {
    let content = snap.content ? JSON.parse(JSON.stringify(snap.content)) : {};
    const deltas = activityDeltas[id] || [];
    for (const ops of deltas) {
      content = applyJsonPatch(content, ops);
    }
    groups.push({
      type: 'other',
      title: `Activity: ${snap.activityType || '?'}`,
      id: id,
      result: content,
      resultType: 'json',
      deltaCount: deltas.length,
      completed: true,
      events: [],
      timestamp: activityFirstTs[id] !== undefined ? activityFirstTs[id] : 0,
    });
  }

  // Custom extension events: AG-UI CUSTOM events and vendor-specific types
  // matched structurally. One card per event; the value (or the whole
  // payload when there is no `value` key) is rendered as a JSON tree.
  for (const evt of customEvents) {
    const d = evt.data;
    const label = d.type === 'CUSTOM' ? (d.name || '?') : d.type;
    groups.push({
      type: 'custom',
      title: `Custom: ${label}`,
      id: (d.name || d.type || 'custom') + '#' + (evt.index + 1),
      result: d.value !== undefined ? d.value : d,
      resultType: 'json',
      deltaCount: 0,
      completed: true,
      events: [evt],
      timestamp: evt.timestamp,
    });
  }

  // --- History merge ---
  // A live group with the same type+id (toolCallId / messageId) folds into
  // its history group instead of duplicating. Which histories participate
  // depends on the connection filter (see includedHistories above): all of
  // them when unfiltered, the selected entry alone for history connections,
  // or just the same-session histories for a stream connection.
  const historyGroups = [];
  for (const h of includedHistories) {
    for (const g of h.groups) historyGroups.push(g);
  }

  const liveIndexByKey = new Map();
  groups.forEach((g, i) => liveIndexByKey.set(g.type + '|' + g.id, i));
  const consumed = new Set();
  const merged = [];
  for (const hg of historyGroups) {
    const li = liveIndexByKey.get(hg.type + '|' + hg.id);
    if (li === undefined) {
      merged.push(hg);
      continue;
    }
    const live = groups[li];
    // Fold into a COPY — computeAggregated re-runs on every render, so
    // mutating the persisted state.histories entries would re-concat the
    // same live events on every pass.
    merged.push({
      ...hg,
      events: hg.events.concat(live.events),
      result: live.result || hg.result,
      toolResult: live.toolResult !== null && live.toolResult !== undefined ? live.toolResult : hg.toolResult,
      deltaCount: hg.deltaCount + live.deltaCount,
      mergedWithLive: true,
    });
    consumed.add(li);
  }
  merged.push(...groups.filter((_, i) => !consumed.has(i)));

  // Every group now carries a real `timestamp` (its first constituent
  // event's time, or the history part's time). Sort once, across history
  // and live groups together, so interleaved text/tool/reasoning/custom
  // cards render in the order they actually happened instead of being
  // bucketed by type. Array#sort is stable, so exact ties keep their
  // insertion order.
  merged.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

  return merged;
}

// --- JSON Patch (RFC 6902) minimal implementation ---
function applyJsonPatch(doc, ops) {
  if (!Array.isArray(ops)) return doc;
  let result = JSON.parse(JSON.stringify(doc));
  for (const op of ops) {
    const path = op.path.split('/').filter(Boolean).map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    switch (op.op) {
      case 'add':
      case 'replace':
        setPath(result, path, op.value);
        break;
      case 'remove':
        removePath(result, path);
        break;
    }
  }
  return result;
}

function setPath(obj, path, value) {
  if (path.length === 0) return;
  let current = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const key = Array.isArray(current) ? parseInt(path[i]) : path[i];
    if (current[key] === undefined) current[key] = {};
    current = current[key];
  }
  const lastKey = Array.isArray(current) ? parseInt(path[path.length - 1]) : path[path.length - 1];
  if (Array.isArray(current) && lastKey === '-') {
    current.push(value);
  } else {
    current[lastKey] = value;
  }
}

function removePath(obj, path) {
  if (path.length === 0) return;
  let current = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const key = Array.isArray(current) ? parseInt(path[i]) : path[i];
    current = current[key];
    if (current === undefined) return;
  }
  const lastKey = path[path.length - 1];
  if (Array.isArray(current)) {
    current.splice(parseInt(lastKey), 1);
  } else {
    delete current[lastKey];
  }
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
  html = html.replace(/^[\-\*] (.+)$/gm, '<div class="md-li">$1</div>');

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
  return g.type + '|' + g.id;
}

function buildAggDetailHTML(g) {
  const cat = getTypeCategory(
    g.type === 'text' ? 'TEXT_MESSAGE_START' :
    g.type === 'tool' ? 'TOOL_CALL_START' :
    g.type === 'reasoning' ? 'REASONING_MESSAGE_START' :
    g.type === 'state' ? 'STATE_SNAPSHOT' : 'RAW'
  );
  const roleLabel = g.role ? ` (${g.role})` : '';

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
        ${g.events.map(e => `<div class="agg-delta-item">#${e.index + 1} ${e.data.type}${e.data.delta ? ': ' + escapeHTML(truncate(typeof e.data.delta === 'string' ? e.data.delta : JSON.stringify(e.data.delta), 60)) : ''}</div>`).join('')}
      </div>
    </div>` : '';

  return `
    <div class="agg-detail-header">
      <span class="event-type-badge type-${cat}">${g.type.toUpperCase()}</span>
      ${g.source === 'history' ? `<span class="agg-history-badge">${g.mergedWithLive ? 'HISTORY+LIVE' : 'HISTORY'}</span>` : ''}
      <span>${highlightToolName(g.title, g.toolName)}${roleLabel}</span>
    </div>
    <div class="agg-detail-meta">
      id:${shorten(g.id)}${g.timestamp ? ` &middot; ${formatTime(g.timestamp)}` : ''} &middot; ${renderStatusBadge(g)} ${g.deltaCount} deltas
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

function renderAggregated() {
  const container = document.getElementById('aggregatedList');
  const groups = computeAggregated();

  if (groups.length === 0) {
    container.innerHTML = '<div class="detail-placeholder">No aggregated data yet</div>';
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
    const roleLabel = g.role ? ` (${g.role})` : '';
    const selected = state.selectedAggKey === key ? ' selected' : '';

    return `<div class="agg-card${selected}" data-card-key="${escapeHTML(key)}">
      <div class="agg-card-title">
        <span class="event-type-badge type-${cat}">${g.type.toUpperCase()}</span>
        ${g.source === 'history' ? `<span class="agg-history-badge">${g.mergedWithLive ? 'HISTORY+LIVE' : 'HISTORY'}</span>` : ''}
        <span class="agg-card-title-text">${highlightToolName(g.title, g.toolName)}${roleLabel}</span>
      </div>
      <div class="agg-card-meta">
        <span>id:${shorten(g.id)}</span>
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
    showAggDetail(groups.find(g => aggCardKey(g) === state.selectedAggKey) || null);
  }
}

// --- Connection Filter ---
function updateConnectionFilter() {
  const select = document.getElementById('connectionFilter');
  const current = select.value;
  select.innerHTML = '<option value="">All Connections</option>' +
    state.connections.map(c => `<option value="${escapeHTML(c)}">${escapeHTML(c)}</option>`).join('');
  select.value = current;
  document.getElementById('connectionCount').textContent = `${state.connections.length} connections`;
}

function updateStatusbar() {
  document.getElementById('eventCount').textContent = `${state.events.length} events`;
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

// --- Tab Switching ---
function setupTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      state.activeTab = tab;
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.toggle('active', c.dataset.tab === tab));
    });
  });
}

// --- Event Handlers ---
function setupEventHandlers() {
  document.getElementById('clearBtn').addEventListener('click', () => {
    resetCapture({ drainPageQueue: true });
  });

  document.getElementById('aggDetailClose').addEventListener('click', closeAggDetail);

  document.getElementById('typeFilter').addEventListener('change', (e) => {
    state.filterType = e.target.value;
    renderEventList();
  });

  document.getElementById('connectionFilter').addEventListener('change', (e) => {
    state.filterConnection = e.target.value;
    renderEventList();
    renderAggregated();
  });

  let searchTimeout;
  document.getElementById('searchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => {
      state.searchQuery = e.target.value;
      renderEventList();
    }, 200);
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
        renderEventList();
        renderAggregated();
        updateStatusbar();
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
