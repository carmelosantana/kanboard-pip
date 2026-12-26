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
  const rootEl = { setAttribute: (k, v) => attributes.set(k, v), removeAttribute: (k) => attributes.delete(k), ownerDocument: { visibilityState: visible ? 'visible' : 'hidden' } };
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
