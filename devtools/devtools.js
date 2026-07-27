// devtools.js — runs as soon as DevTools opens for the inspected page.
//
// Hook installation is now handled by the content script declared in
// manifest.json (`injected.js` injected with run_at: document_start, world:
// MAIN), so the hook is in place before any page module captures fetch. This
// file's only responsibility is creating the panel and providing a safety-net
// reinject for the rare case where the content script didn't run (e.g. iframes
// without a registered URL pattern, or pages opened before the extension was
// loaded).

const HEALTH_CHECK_CODE = `(function(){
  return JSON.stringify({
    fetchHooked: !!(window.fetch && window.fetch.__AGUI_HOOKED__),
    esHooked: !!(window.EventSource && window.EventSource.__AGUI_HOOKED__),
    queueExists: !!window.__AGUI_SSE_QUEUE__,
    queueLength: window.__AGUI_SSE_QUEUE__ ? window.__AGUI_SSE_QUEUE__.length : 0
  });
})()`;

let injectedSource = null;
let fallbackUsed = false;

// Lazy-load injected.js as a string for the eval-based fallback path.
fetch(chrome.runtime.getURL('injected.js'))
  .then((r) => r.text())
  .then((text) => { injectedSource = text; })
  .catch(() => {});

function fallbackInject() {
  if (!injectedSource) return;
  fallbackUsed = true;
  chrome.devtools.inspectedWindow.eval(injectedSource);
}

function checkHookHealth() {
  chrome.devtools.inspectedWindow.eval(HEALTH_CHECK_CODE, (result, err) => {
    if (err) return; // page not ready yet
    try {
      const h = JSON.parse(result);
      if (!h.fetchHooked || !h.queueExists) {
        // The content script should have installed the hook. If we still see
        // it missing, fall back to eval injection.
        fallbackInject();
      }
    } catch (_) {
      // ignore
    }
  });
}

// Run a delayed first health check so the content script has a chance to run.
setTimeout(checkHookHealth, 500);
setInterval(checkHookHealth, 3000);

chrome.devtools.panels.create('AG-UI SSE', null, 'devtools/panel.html');
