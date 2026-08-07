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
  if (!window.__AGUI_SSE_QUEUE__) {
    window.__AGUI_SSE_QUEUE__ = [];
  }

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
    if (q.length > MAX_QUEUE_SIZE) {
      var dropped = q.length - MAX_QUEUE_SIZE;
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

  // Keep in sync with the panel-side copy in devtools/history.js.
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
  // Keep in sync with the panel-side copy in devtools/history.js.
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

  var MAX_HISTORY_BYTES = 5 * 1024 * 1024;

  // Reads a plain-JSON response body and enqueues it when it looks like
  // conversation history. Runs off the page's code path via response.clone().
  function captureHistoryCandidate(clonedResponse, method, url) {
    var len = parseInt(clonedResponse.headers.get('content-length') || '0', 10);
    if (len > MAX_HISTORY_BYTES) return;
    clonedResponse.text().then(function (text) {
      try {
        if (text.length > MAX_HISTORY_BYTES) return;
        var json = JSON.parse(text);
        var format = detectHistoryPayload(json);
        if (!format) return;
        pushToQueue({
          msgType: 'history',
          connId: method + ' ' + url,
          url: url,
          method: method,
          format: format,
          payload: json,
          timestamp: Date.now(),
        });
      } catch (e) {
        console.debug('[AG-UI] history candidate skipped:', e);
      }
    }).catch(function () {});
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
        url = first.url || '';
        if (first.method) method = first.method;
      }
      if (init && init.method) method = init.method;
      var accept = getRequestAccept(first, init);
      var requestedStream = isStreamContentType(accept);
      return originalFetch.apply(ctx, args).then(function (response) {
        try {
          var ct = response.headers.get('content-type') || '';
          // Accept either signal — sometimes proxies don't set the response
          // content-type correctly (e.g. AG-UI returning `*/*`).
          var isStream = isStreamContentType(ct) || (requestedStream && !!response.body);
          if (isStream) {
            captureSSEStream(response.clone(), method, url);
          } else if (window.__AGUI_HISTORY_ENABLED__ !== false &&
                     ct.indexOf('application/json') !== -1) {
            captureHistoryCandidate(response.clone(), method, url);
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

    pushToQueue({
      msgType: 'connection',
      connId: connId,
      url: url,
      method: method,
      source: 'fetch',
      timestamp: Date.now(),
    });

    function flushBuffer() {
      var parts = buffer.split('\n\n');
      buffer = parts.pop() || '';
      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (!part.trim()) continue;
        var lines = part.split('\n');
        var data = '';
        for (var j = 0; j < lines.length; j++) {
          var line = lines[j];
          if (line.indexOf('data: ') === 0) data += line.slice(6);
          else if (line.indexOf('data:') === 0) data += line.slice(5);
        }
        if (!data) continue;
        emitEvent(data);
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
          event: { type: 'RAW', raw: data },
          index: eventIndex++,
          timestamp: Date.now(),
        });
      }
    }

    // Detect framing by sniffing the first non-empty line. SSE lines start
    // with `data:` / `event:` / `id:` / `retry:` / `:`; NDJSON lines start
    // with `{` or `[`. We fall back to SSE after 8KB of unidentifiable bytes.
    var framingDecided = false;
    var useNDJSON = false;

    function decideFraming() {
      var trimmed = buffer.replace(/^[\s﻿]+/, '');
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
          if (!framingDecided) {
            // Stream ended with very little data — best-effort
            framingDecided = decideFraming() || true;
          }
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
