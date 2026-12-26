// What one tab may tell another, and what a tab does after logout.
// Run from the plugin root: node --test 'Test/js/tabs.test.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Overlay = require('../../Assets/js/pip-overlay.js');
const Studio = require('../../Assets/js/pip-studio.js');
const secret = { safe_copy: false, revision: 5, settings: { hidden: false }, ui_context: { room: { project_id: 7, visitors: 3 } }, mention: { label: 'Call Dana' } };

// A controller without a page: drawing is stubbed, messages and requests are recorded.
function tab(config = {}, { visible = true } = {}) {
  const attributes = new Map();
  const t = Object.create(Overlay.Controller.prototype);
  const header = [{ remove() { header.length = 0; } }];
  t.header = header;
  const rootEl = { setAttribute: (k, v) => attributes.set(k, v), removeAttribute: (k) => attributes.delete(k), ownerDocument: { visibilityState: visible ? 'visible' : 'hidden', querySelectorAll: () => [...header] } };
  Overlay.Controller.call(t, rootEl, Overlay.normalizeConfig({ user_id: 4, project_id: 7, ...config }));
  t.sent = [];
  t.fetched = [];
  t.attributes = attributes;
  for (const name of ['renderState', 'syncHeaderStatus', 'schedulePoll', 'updateGhost', 'setView', 'teardownGhost', 'teardownVideoPip']) t[name] = () => {};
  t.broadcast = (msg) => t.sent.push(msg);
  return t;
}
const recordFetches = (t) => { t.fetchState = (why) => { t.fetched.push(why); return Promise.resolve(null); }; return t; };

test('a tab tells the others that something changed, never what', () => {
  const t = tab();
  t.applyServerPayload(secret, true);
  assert.deepEqual(t.sent, [{ type: 'state_revision', revision: 5 }]);
});

test('a snapshot sent by another tab is not used; the tab asks the server itself', () => {
  const t = recordFetches(tab());
  t.handleBusMessage({ type: 'state_revision', senderId: 'other', revision: 5, projectId: 7, safe_copy: false, payload: secret });
  assert.equal(t.payload, null);
  assert.deepEqual(t.fetched, ['sync']);
});

test('an older revision and a tab nobody looks at ask for nothing', () => {
  const t = recordFetches(tab());
  t.revision = 9;
  t.handleBusMessage({ type: 'state_revision', senderId: 'other', revision: 5 });
  const hidden = recordFetches(tab({}, { visible: false }));
  hidden.handleBusMessage({ type: 'state_revision', senderId: 'other', revision: 5 });
  assert.deepEqual([t.fetched, hidden.fetched], [[], []]);
  hidden.view = 'document_pip';
  hidden.handleBusMessage({ type: 'state_revision', senderId: 'other', revision: 5 });
  assert.deepEqual(hidden.fetched, ['sync'], 'a floating window is still being looked at');
});

test('after logout a tab forgets its state and nothing brings it back', () => {
  const t = tab();
  t.applyServerPayload(secret, false);
  t.handleBusMessage({ type: 'logout', senderId: 'other' });
  assert.equal(t.header.length, 0, 'the header badge carries the mood and streak');
  assert.equal(t.payload, null);
  assert.equal(t.attributes.has('hidden'), true);
  t.applyServerPayload(secret, true);
  t.handleBusMessage({ type: 'character_changed', senderId: 'other', character: 'bolt' });
  t.handleBusMessage({ type: 'state_revision', senderId: 'other', revision: 99, safe_copy: false, projectId: 7, payload: secret });
  assert.equal(t.payload, null);
  assert.equal(t.attributes.has('hidden'), true);
  assert.equal(t.config.characterId, 'pip');
  assert.deepEqual(t.sent, []);
});

test('an answer that arrives late does not replace a newer one', async (context) => {
  const answers = [];
  const before = globalThis.fetch;
  globalThis.fetch = () => new Promise((resolve) => answers.push((data) => resolve({ ok: true, status: 200, json: async () => data })));
  context.after(() => { globalThis.fetch = before; });
  const t = tab();
  t.buildStateUrl = () => '/state';
  const veiled = { safe_copy: true, revision: 5 };
  const slow = t.fetchState('poll');
  const quick = t.fetchState('focus');
  answers[1](veiled);
  await quick;
  answers[0](secret);
  await slow;
  assert.equal(t.payload, veiled);

  const posted = t.interact('play');
  const later = t.fetchState('focus');
  answers[3](veiled);
  await later;
  answers[2]({ ...secret, decision: {} });
  await posted;
  assert.equal(t.payload, veiled, 'an action answers late too');

  const last = t.fetchState('poll');
  t.handleLogout();
  answers.at(-1)(secret);
  await last;
  assert.equal(t.payload, null, 'nor does an answer after logout');
});

test('channels belong to one installation and one user, and the Studio joins the same one', () => {
  const of = (c) => Overlay.normalizeConfig(c).channel;
  const a = { user_id: 4, asset_base: '/a/plugins/Pip/Assets/', channel: 'pip:bus' };
  assert.notEqual(of(a), of({ ...a, user_id: 5 }));
  assert.notEqual(of(a), of({ ...a, asset_base: '/b/plugins/Pip/Assets/' }));
  assert.equal(Studio.channelFor(a), of(a));
});

// The Studio without a page: its markup is one text the test can look for.
function studio() {
  const attributes = new Map([['data-pip-studio', '{}']]);
  const rootEl = {
    text: 'private counts', removeAttribute: (k) => attributes.delete(k),
    replaceChildren(...nodes) { this.text = nodes.map((n) => n.textContent).join(''); },
    ownerDocument: { createElement: () => ({ textContent: '' }), visibilityState: 'visible', querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
  };
  const s = new Studio.Controller(rootEl, { user_id: 4, asset_base: '/a/', csrf_token: 'x', initial_state: secret, endpoints: { state: '/state', interact: '/interact' } }, []);
  s.sent = [];
  s.closed = 0;
  s.broadcast = (msg) => s.sent.push(msg.type);
  s.bus = { close: () => { s.closed++; } };
  for (const name of ['renderLivePanel', 'renderInspectorTable']) s[name] = () => {};
  return Object.assign(s, { rootEl, attributes });
}
function answering(context, answer) {
  const before = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url) => { calls.push(url); return Promise.resolve(typeof answer === 'function' ? answer() : answer); };
  context.after(() => { globalThis.fetch = before; });
  return calls;
}
const signedOut = (s) => {
  assert.deepEqual([s.livePayload, s.liveFacts, s.liveTrace, s.safeCopy], [{}, {}, null, true]);
  assert.doesNotMatch(s.rootEl.text, /private/);
  assert.match(s.rootEl.text, /signed out/);
  assert.equal(s.attributes.has('data-pip-studio'), false);
  assert.equal(s.closed, 1);
};

test('the Studio clears itself when another tab reports a logout, and stays quiet', async (context) => {
  const calls = answering(context, { ok: true, status: 200, json: async () => secret });
  const s = studio();
  s.handleBusMessage({ type: 'logout' });
  signedOut(s);
  s.handleBusMessage({ type: 'invalidate' });
  await s.refreshLiveState();
  await s.sendInteract('pat');
  assert.deepEqual(calls, []);
  assert.deepEqual(s.livePayload, {});
});

test('the Studio clears itself and tells the others when the server refuses it', async (context) => {
  for (const status of [401, 403]) {
    for (const act of [(s) => s.refreshLiveState(), (s) => s.sendInteract('pat')]) {
      answering(context, { ok: false, status, json: async () => ({}) });
      const s = studio();
      await act(s);
      signedOut(s);
      assert.deepEqual(s.sent, ['logout']);
    }
  }
});

test('an answer on its way when the Studio is signed out is dropped', async (context) => {
  let release;
  answering(context, () => new Promise((resolve) => { release = () => resolve({ ok: true, status: 200, json: async () => secret }); }));
  const s = studio();
  const pending = s.refreshLiveState();
  s.handleBusMessage({ type: 'logout' });
  release();
  await pending;
  signedOut(s);
});

test('the Studio finds out about a logout nobody reported', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const listeners = {};
  const before = [globalThis.addEventListener, globalThis.removeEventListener, globalThis.BroadcastChannel];
  globalThis.addEventListener = (type, fn) => { listeners[type] = fn; };
  globalThis.removeEventListener = (type) => { delete listeners[type]; };
  globalThis.BroadcastChannel = undefined;
  context.after(() => { [globalThis.addEventListener, globalThis.removeEventListener, globalThis.BroadcastChannel] = before; });
  const start = () => {
    const s = studio();
    s.bus = null;
    s.doc.addEventListener = (type, fn) => { listeners[type] = fn; };
    s.initBus();
    s.watchSession();
    s.asked = 0;
    s.refreshLiveState = () => { s.asked++; };
    return s;
  };

  const s = start();
  listeners.focus();
  listeners.pageshow({ persisted: false });
  listeners.pageshow({ persisted: true });
  listeners.visibilitychange();
  assert.equal(s.asked, 3);
  context.mock.timers.tick(15000);
  assert.equal(s.asked, 4);
  s.doc.visibilityState = 'hidden';
  listeners.visibilitychange();
  context.mock.timers.tick(15000);
  assert.equal(s.asked, 4, 'nobody is looking');

  const key = Studio.channelFor(s.config) + ':msg';
  listeners.storage({ key: 'pip:bus:msg', newValue: '{"type":"logout"}' });
  assert.equal(s.loggedOut, false);
  listeners.storage({ key, newValue: '{"type":"logout"}' });
  assert.equal(s.loggedOut, true);
  s.doc.visibilityState = 'visible';
  context.mock.timers.tick(60000);
  assert.equal(s.asked, 4, 'the checks stop with the page');
  assert.equal(listeners.focus, undefined);
});
