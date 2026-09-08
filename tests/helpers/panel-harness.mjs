// Shared test harness for devtools/panel.js.
//
// panel.js is DOM-coupled at load time (init() runs immediately), so it is
// loaded with a minimal DOM shim already in place and its internals are
// reached via `new Function`. Timers are stubbed so the panel's polling and
// health probes never keep the test process alive.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));

globalThis.AGUIHistory = createRequire(import.meta.url)('../../devtools/history.js');

export function makeEl(id = '') {
  return {
    id,
    children: [],
    style: {},
    dataset: {},
    checked: false,
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      toggle(c, force) {
        if (force === undefined) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); }
        else if (force) this._s.add(c); else this._s.delete(c);
      },
      contains(c) { return this._s.has(c); },
    },
    innerHTML: '',
    textContent: '',
    value: '',
    _listeners: {},
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); },
    removeEventListener() {},
    dispatch(type, evt) { (this._listeners[type] || []).forEach((fn) => fn(evt)); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    click() {},
    closest() { return null; },
    getAttribute() { return null; },
    appendChild(c) { this.children.push(c); return c; },
  };
}

export const PANEL_ELEMENT_IDS = [
  'hookStatus', 'eventList', 'eventCount', 'connectionCount', 'detailPlaceholder',
  'detailContent', 'aggregatedList', 'aggregatedListPane', 'aggregatedSplitPane',
  'aggDetailPlaceholder', 'aggDetailContent', 'aggDetailClose', 'aggResizer',
  'eventListPane', 'connectionFilter', 'clearBtn', 'typeFilter', 'searchInput',
  'historyToggle', 'preserveLog', 'importFile', 'importBtn', 'resizer',
];

// Loads panel.js and returns its internals plus the shim's observation points:
//   elements    — id -> shim element
//   evalCalls   — every chrome.devtools.inspectedWindow.eval expression
//   navListeners— listeners registered on chrome.devtools.network.onNavigated
//   timers      — { fn, ms } for each setTimeout the panel scheduled
export function loadPanel() {
  const elements = Object.fromEntries(PANEL_ELEMENT_IDS.map((id) => [id, makeEl(id)]));
  const evalCalls = [];
  const navListeners = [];
  const timers = [];

  globalThis.document = {
    getElementById: (id) => elements[id] || null,
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
    createElement: () => makeEl(),
  };

  // Never invoke the eval callbacks: the panel's poll loop would otherwise
  // re-arm itself forever.
  globalThis.chrome = {
    devtools: {
      inspectedWindow: { eval: (expr) => { evalCalls.push(expr); } },
      network: { onNavigated: { addListener: (fn) => navListeners.push(fn) } },
    },
  };
  globalThis.setInterval = () => 0;
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  globalThis.clearTimeout = () => {};

  const src = readFileSync(join(__dirname, '..', '..', 'devtools', 'panel.js'), 'utf8');
  const internals = new Function(src + `
    return { state, computeAggregated, ingestHistory, getFilteredEvents,
             resetCapture, handleNavigated, applyHistoryToggle,
             renderEventList, renderAggregated, updateConnectionFilter,
             aggCardKey, selectAggregatedItem, showAggDetail, closeAggDetail };
  `)();

  return { ...internals, elements, evalCalls, navListeners, timers };
}
