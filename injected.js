// AG-UI SSE Inspector — page-context hook.
// Intercepts fetch() and EventSource so SSE / NDJSON streams can be inspected.
// This file is the single source of truth; devtools.js fetches it as text and
// runs it via chrome.devtools.inspectedWindow.eval.
(function () {
  'use strict';

  var SSE_CONTENT_TYPES = [
    'text/event-stream',
    'application/x-ndjson',
    'text/x-ndjson',
    'application/stream+json',
    'application/jsonl',
  ];

  var MAX_QUEUE_SIZE = 5000;
  var MAX_QUEUED_HISTORY_CHARS = 96 * 1024 * 1024;

  // Pin the truly-original fetch / EventSource on the window the first time
  // we run, so subsequent re-injections never wrap an already-wrapped fetch.
  if (!window.__AGUI_ORIGINAL_FETCH__ && typeof window.fetch === 'function') {
    window.__AGUI_ORIGINAL_FETCH__ = window.fetch;
  }
  if (!window.__AGUI_ORIGINAL_ES__ && typeof window.EventSource === 'function') {
    window.__AGUI_ORIGINAL_ES__ = window.EventSource;
  }

  // The captured event queue is preserved across re-injections so we don't
  // lose backlog when the hook is reinstalled.
  var queue = window.__AGUI_SSE_QUEUE__ || (window.__AGUI_SSE_QUEUE__ = []);

  // Bail out if our hook is already in place. The marker is on the function
  // itself (not just a boolean global), so if another extension swaps fetch
  // out from under us this check will correctly return false and we re-hook.
  var fetchAlreadyHooked = window.fetch && window.fetch.__AGUI_HOOKED__ === true;
  var esAlreadyHooked = window.EventSource && window.EventSource.__AGUI_HOOKED__ === true;
  if (fetchAlreadyHooked && esAlreadyHooked) {
    return;
  }

  function pushToQueue(item) {
    var q = window.__AGUI_SSE_QUEUE__;
    q.push(item);
    var pendingChars = (q.__historyChars || 0) + (item.msgType === 'history-fragment' ? item.text.length : 0);
    var dropped = 0;
    // 大页的分片也受总量限制，避免关闭面板时积累过多历史。
    while (q.length - dropped > MAX_QUEUE_SIZE || pendingChars > MAX_QUEUED_HISTORY_CHARS) {
      var evicted = q[dropped++];
      if (evicted.msgType === 'history-fragment') pendingChars -= evicted.text.length;
    }
    q.__historyChars = pendingChars;
    if (dropped) {
      q.splice(0, dropped);
      q.__overflow = (q.__overflow || 0) + dropped;
    }
  }

  function isStreamContentType(ct) {
    if (!ct) return false;
    for (var i = 0; i < SSE_CONTENT_TYPES.length; i++) {
      if (ct.indexOf(SSE_CONTENT_TYPES[i]) !== -1) return true;
    }
    return false;
  }

  // Event-like payloads: any object with a non-empty string `type`. Custom
  // extension events (AG-UI CUSTOM or vendor-specific types) are accepted
  // structurally — there is no fixed type whitelist.
  // Keep in sync with the panel-side copy in devtools/history.js.
  function isEventLike(e) {
    return !!e && typeof e === 'object' && typeof e.type === 'string' && e.type.length > 0;
  }

  // 返回 'message-history' | 'event-list' | null。
  // 与 devtools/history.js 中面板侧的结构检测保持同步。
  function detectHistoryPayload(json) {
    if (!json || typeof json !== 'object') return null;

    if (Array.isArray(json)) {
      if (json.length === 0) return null;
      var evSample = json.slice(0, 5);
      var allEvents = evSample.every(isEventLike);
      if (allEvents) return 'event-list';
    }

    var candidates = [];
    var arrays = Array.isArray(json)
      ? [json]
      : Object.keys(json).map(function (key) { return json[key]; });
    for (var i = 0; i < arrays.length; i++) {
      var value = arrays[i];
      if (!Array.isArray(value) || value.length === 0) continue;
      var msgSample = value.slice(0, 5);
      var allMessages = msgSample.every(function (m) {
        return m && typeof m === 'object' &&
          (m.kind === 'request' || m.kind === 'response') &&
          Array.isArray(m.parts);
      });
      if (allMessages) candidates.push(value);
    }

    return candidates.length === 1 ? 'message-history' : null;
  }

  var MAX_HISTORY_BYTES = 5 * 1024 * 1024;
  var MAX_SESSION_HISTORY_BYTES = 64 * 1024 * 1024;
  var HISTORY_FRAGMENT_LENGTH = 256 * 1024;

  function isSessionMessagesUrl(url) {
    return /\/api\/(?:v1\/agents\/[^/?#]+\/)?sessions\/[^/?#]+\/messages\/?(?:[?#]|$)/.test(url);
  }

  // 按解压后的字节数限流。发现过大时取消观察分支，不影响页面读取原响应。
  async function readHistoryBody(response, maxBytes) {
    var clone = response.clone();
    if (!clone.body) {
      var text = await clone.text();
      return new TextEncoder().encode(text).byteLength <= maxBytes ? text : null;
    }
    var reader = clone.body.getReader();
    var decoder = new TextDecoder();
    var bytes = 0;
    var parts = [];
    try {
      for (;;) {
        var result = await reader.read();
        if (result.done) {
          parts.push(decoder.decode());
          return parts.join('');
        }
        bytes += result.value.byteLength;
        if (bytes > maxBytes) {
          // 克隆分支的 cancel 可能要等原分支读完，不能等待它才报告超限。
          void reader.cancel().catch(function () {});
          return null;
        }
        parts.push(decoder.decode(result.value, { stream: true }));
      }
    } finally {
      reader.releaseLock();
    }
  }

  async function captureHistoryCandidate(response, method, url, sessionMessages) {
    var maxBytes = sessionMessages ? MAX_SESSION_HISTORY_BYTES : MAX_HISTORY_BYTES;
    var capture = { connId: method + ' ' + url, method: method, url: url, timestamp: Date.now() };
    function report(reason) {
      if (sessionMessages) pushToQueue({ ...capture, msgType: 'history-error', reason: reason });
    }

    if (sessionMessages && response.ok === false) {
      report('HTTP ' + response.status);
      return;
    }
    try {
      var declaredLength = Number(response.headers.get('content-length'));
      if (declaredLength > maxBytes && !response.headers.get('content-encoding')) {
        report('History response exceeds 64 MiB');
        return;
      }
      var text = await readHistoryBody(response, maxBytes);
      if (text === null) {
        report('History response exceeds 64 MiB');
        return;
      }
      var json = JSON.parse(text);
      var format = sessionMessages && Array.isArray(json?.messages) ? 'message-history' : detectHistoryPayload(json);
      if (!format) {
        report('Unrecognized history response');
        return;
      }
      capture.format = format;
      if (text.length <= HISTORY_FRAGMENT_LENGTH) {
        pushToQueue({ ...capture, msgType: 'history', payload: json });
        return;
      }
      // 单个大响应分批跨越 DevTools 边界，面板组装完成后再写入历史。
      var captureId = queue.__historyCaptureId = (queue.__historyCaptureId || 0) + 1;
      var fragmentCount = Math.ceil(text.length / HISTORY_FRAGMENT_LENGTH);
      for (var i = 0; i < fragmentCount; i++) {
        pushToQueue({
          ...capture, msgType: 'history-fragment', captureId: captureId,
          fragmentIndex: i, fragmentCount: fragmentCount,
          text: text.slice(i * HISTORY_FRAGMENT_LENGTH, (i + 1) * HISTORY_FRAGMENT_LENGTH),
        });
      }
    } catch (_) {
      report('History response could not be read or parsed as JSON');
    }
  }

  // Extract Accept header from a fetch() request. Some upstream proxies don't
  // forward / set the response Content-Type correctly (e.g. the AG-UI proxy
  // returns `*/*` when the agent server doesn't set one), so we also look at
  // what the *client* asked for. AG-UI's HttpAgent always sends
  // `Accept: text/event-stream`.
  function getRequestAccept(first, init) {
    function pluck(h) {
      if (!h) return '';
      if (typeof Headers !== 'undefined' && h instanceof Headers) {
        return h.get('accept') || h.get('Accept') || '';
      }
      if (Array.isArray(h)) {
        for (var i = 0; i < h.length; i++) {
          if (h[i] && typeof h[i][0] === 'string' && h[i][0].toLowerCase() === 'accept') {
            return h[i][1] || '';
          }
        }
        return '';
      }
      if (typeof h === 'object') {
        for (var k in h) {
          if (Object.prototype.hasOwnProperty.call(h, k) && k.toLowerCase() === 'accept') {
            return h[k] || '';
          }
        }
      }
      return '';
    }
    var fromInit = init && pluck(init.headers);
    if (fromInit) return fromInit;
    if (first && typeof first === 'object') {
      var fromReq = pluck(first.headers);
      if (fromReq) return fromReq;
    }
    return '';
  }

  // ===================== fetch hook =====================

  if (!fetchAlreadyHooked && window.__AGUI_ORIGINAL_FETCH__) {
    var originalFetch = window.__AGUI_ORIGINAL_FETCH__;

    var hookedFetch = function () {
      var args = arguments;
      var ctx = this;
      var first = args[0];
      var init = args[1];
      var url = '';
      var method = 'GET';
      if (typeof first === 'string') {
        url = first;
      } else if (first && typeof first === 'object') {
        url = first.url || first.href || '';
        if (first.method) method = first.method;
      }
      if (init && init.method) method = init.method;
      var accept = getRequestAccept(first, init);
      var requestedStream = isStreamContentType(accept);
      return originalFetch.apply(ctx, args).then(function (response) {
        try {
          // 相对路径和绝对路径统一到请求所在站点，避免跨站同名会话串联。
          if (url && window.location) url = new URL(url, window.location.href).href;
          var ct = (response.headers.get('content-type') || '').toLowerCase();
          // Accept either signal — sometimes proxies don't set the response
          // content-type correctly (e.g. AG-UI returning `*/*`).
          var sessionMessages = String(method).toUpperCase() === 'GET' && isSessionMessagesUrl(url);
          var captureHistory = window.__AGUI_HISTORY_ENABLED__ !== false;
          var isStream = isStreamContentType(ct) || (requestedStream && !!response.body);
          if (sessionMessages && captureHistory) {
            void captureHistoryCandidate(response, method, url, true);
          } else if (isStream) {
            captureSSEStream(response.clone(), method, url);
          } else if (captureHistory && /(?:^|\/)json\b|\+json\b/.test(ct)) {
            void captureHistoryCandidate(response, method, url, false);
          }
        } catch (e) {
          pushToQueue({
            msgType: 'error',
            connId: 'fetch-hook',
            error: String(e),
            timestamp: Date.now(),
          });
        }
        return response;
      });
    };

    hookedFetch.__AGUI_HOOKED__ = true;

    // Pin our hook with a getter so other instrumentation (Next.js dev mode,
    // FetchInterceptor in user code, etc.) can't replace it after the fact.
    // The setter is a no-op so subsequent assignments to window.fetch are
    // silently dropped — our hook stays in place.
    try {
      Object.defineProperty(window, 'fetch', {
        get: function () { return hookedFetch; },
        set: function () {},
        configurable: true,
        enumerable: true,
      });
    } catch (e) {
      window.fetch = hookedFetch;
    }
  }

  function captureSSEStream(clonedResponse, method, url) {
    var body = clonedResponse.body;
    if (!body) return;

    var reader = body.getReader();
    var decoder = new TextDecoder('utf-8');
    var buffer = '';
    var eventIndex = 0;
    var connId = method + ' ' + url;
    // 同一会话的重连沿用 URL。单独标识物理流，防止旧流收尾干扰新流。
    var streamId = queue.__streamId = (queue.__streamId || 0) + 1;

    pushToQueue({
      msgType: 'connection',
      connId: connId,
      url: url,
      method: method,
      source: 'fetch',
      timestamp: Date.now(),
    });

    function flushBuffer() {
      var parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() || '';
      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (!part.trim()) continue;
        var lines = part.split(/\r?\n/);
        var data = [];
        for (var j = 0; j < lines.length; j++) {
          var line = lines[j];
          if (line.indexOf('data:') === 0) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (data.length) emitEvent(data.join('\n'));
      }
    }

    // NDJSON / JSONL: one JSON object per line.
    function flushNDJSON() {
      var lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (line) emitEvent(line);
      }
    }

    function emitEvent(data) {
      var parsed;
      try {
        parsed = JSON.parse(data);
      } catch (_) {
        parsed = { type: 'RAW', raw: data };
      }
      pushToQueue({
        msgType: 'event',
        connId: connId,
        streamId: streamId,
        event: parsed,
        index: eventIndex++,
        timestamp: (parsed && parsed.timestamp) || Date.now(),
      });
    }

    // Detect framing by sniffing the first non-empty line. SSE lines start
    // with `data:` / `event:` / `id:` / `retry:` / `:`; NDJSON lines start
    // with `{` or `[`. We fall back to SSE after 8KB of unidentifiable bytes.
    var framingDecided = false;
    var useNDJSON = false;

    function decideFraming() {
      var trimmed = buffer.trimStart();
      if (!trimmed) return false;
      var first = trimmed.charAt(0);
      if (first === ':') { useNDJSON = false; return true; }
      if (first === '{' || first === '[') { useNDJSON = true; return true; }
      // Look at the first complete word of the first line
      var nl = trimmed.indexOf('\n');
      var firstLine = nl === -1 ? trimmed : trimmed.slice(0, nl);
      if (/^(data|event|id|retry)\s*:/i.test(firstLine)) {
        useNDJSON = false;
        return true;
      }
      if (buffer.length > 8192) {
        useNDJSON = false; // default to SSE on ambiguous streams
        return true;
      }
      return false;
    }

    (function read() {
      reader.read().then(function (result) {
        if (result.done) {
          buffer += decoder.decode();
          if (!framingDecided) decideFraming();
          // 部分代理在最后一行后直接关流，仍按 SSE 字段解析末帧。
          if (!useNDJSON && buffer.trim()) buffer += '\n\n';
          if (useNDJSON) flushNDJSON(); else flushBuffer();
          if (buffer.trim()) emitEvent(buffer.trim());
          buffer = '';
          pushToQueue({
            msgType: 'disconnect',
            connId: connId,
            reason: 'done',
            timestamp: Date.now(),
          });
          return;
        }
        buffer += decoder.decode(result.value, { stream: true });
        if (!framingDecided && buffer.length > 0) {
          framingDecided = decideFraming();
        }
        if (framingDecided) {
          if (useNDJSON) flushNDJSON(); else flushBuffer();
        }
        read();
      }).catch(function (e) {
        try {
          if (framingDecided) {
            if (useNDJSON) flushNDJSON(); else flushBuffer();
          }
        } catch (_) {}
        pushToQueue({
          msgType: 'error',
          connId: connId,
          error: String(e),
          timestamp: Date.now(),
        });
        pushToQueue({
          msgType: 'disconnect',
          connId: connId,
          reason: 'error',
          timestamp: Date.now(),
        });
      });
    })();
  }

  // ===================== EventSource hook =====================

  if (!esAlreadyHooked && window.__AGUI_ORIGINAL_ES__) {
    var OriginalES = window.__AGUI_ORIGINAL_ES__;

    // Use class syntax so `new HookedEventSource()` returns an instance whose
    // prototype chain is correct (instanceof OriginalES holds, and so do
    // properties like withCredentials).
    function HookedEventSource(url, options) {
      var es = Reflect.construct(OriginalES, [url, options], HookedEventSource);
      var connId = 'ES ' + url;
      var eventIndex = 0;

      pushToQueue({
        msgType: 'connection',
        connId: connId,
        url: url,
        method: 'ES',
        source: 'eventsource',
        timestamp: Date.now(),
      });

      function handleData(eventName, data) {
        if (!data) return;
        try {
          var parsed = JSON.parse(data);
          pushToQueue({
            msgType: 'event',
            connId: connId,
            event: parsed,
            index: eventIndex++,
            timestamp: parsed.timestamp || Date.now(),
          });
        } catch (_) {
          pushToQueue({
            msgType: 'event',
            connId: connId,
            event: { type: 'RAW', raw: data, eventName: eventName },
            index: eventIndex++,
            timestamp: Date.now(),
          });
        }
      }

      es.addEventListener('message', function (e) {
        handleData('message', e.data);
      });

      // SSE supports custom event types via "event: foo" lines. Hook the
      // generic listener path so any custom type is captured too.
      var origAdd = es.addEventListener.bind(es);
      es.addEventListener = function (type, listener, opts) {
        if (type !== 'message' && type !== 'open' && type !== 'error') {
          // Mirror custom-typed events into our queue.
          origAdd(type, function (e) {
            handleData(type, e.data);
          });
        }
        return origAdd(type, listener, opts);
      };

      es.addEventListener('open', function () {
        pushToQueue({
          msgType: 'connection',
          connId: connId,
          url: url,
          method: 'ES',
          source: 'eventsource',
          timestamp: Date.now(),
        });
      });

      es.addEventListener('error', function () {
        pushToQueue({
          msgType: 'error',
          connId: connId,
          error: 'EventSource error (readyState=' + es.readyState + ')',
          timestamp: Date.now(),
        });
        if (es.readyState === OriginalES.CLOSED) {
          pushToQueue({
            msgType: 'disconnect',
            connId: connId,
            reason: 'closed',
            timestamp: Date.now(),
          });
        }
      });

      return es;
    }

    HookedEventSource.prototype = OriginalES.prototype;
    HookedEventSource.CONNECTING = OriginalES.CONNECTING;
    HookedEventSource.OPEN = OriginalES.OPEN;
    HookedEventSource.CLOSED = OriginalES.CLOSED;
    HookedEventSource.__AGUI_HOOKED__ = true;

    window.EventSource = HookedEventSource;
  }
})();
