// Which tab asks the server, and when. Only a tab somebody can see does.
// Run from the plugin root: node --test 'Test/js/polling.test.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Overlay = require('../../Assets/js/pip-overlay.js');
const LEASE = 20000;

// One browser: a clock, one lock per name handed on in order, one localStorage.
function browser(context, { locks = true } = {}) {
  const kept = {};
  const put = (name, value) => { kept[name] = Object.getOwnPropertyDescriptor(globalThis, name); Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); };
  const b = { now: 1e12, timers: new Map(), store: new Map(), queue: [], held: null, next: 1 };
  const grant = () => {
    if (b.held || !b.queue.length) return;
    const { work, done } = b.queue.shift();
    b.held = Promise.resolve(work()).then((v) => { b.held = null; done(v); grant(); });
  };
  put('navigator', locks ? { locks: { request: (_name, _options, work) => new Promise((done) => { b.queue.push({ work, done }); queueMicrotask(grant); }) } } : {});
  put('localStorage', { getItem: (k) => b.store.get(k) ?? null, setItem: (k, v) => b.store.set(k, v), removeItem: (k) => b.store.delete(k) });
  put('setTimeout', (work, delay) => { const id = b.next++; b.timers.set(id, { work, at: b.now + delay }); return id; });
  put('clearTimeout', (id) => b.timers.delete(id));
  const realNow = Date.now;
  Date.now = () => b.now;
  context.after(() => {
    Date.now = realNow;
    for (const [name, d] of Object.entries(kept)) d ? Object.defineProperty(globalThis, name, d) : delete globalThis[name];
  });
  b.settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  b.pass = async (ms) => {
    const end = b.now + ms;
    for (;;) {
      await b.settle();
      const due = [...b.timers].filter(([, t]) => t.at <= end).sort((x, y) => x[1].at - y[1].at)[0];
      if (!due) break;
      b.timers.delete(due[0]);
      b.now = Math.max(b.now, due[1].at);
      due[1].work();
    }
    b.now = end;
    await b.settle();
  };
  return b;
}

function tab(visible = true) {
  const listeners = {};
  const doc = {
    visibilityState: visible ? 'visible' : 'hidden', querySelectorAll: () => [],
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); }, removeEventListener() {}
  };
  const t = Object.create(Overlay.Controller.prototype);
  Overlay.Controller.call(t, { setAttribute() {}, removeAttribute() {}, ownerDocument: doc }, Overlay.normalizeConfig({ user_id: 4, project_id: 7 }));
  for (const name of ['renderState', 'syncHeaderStatus', 'updateGhost', 'teardownGhost', 'teardownVideoPip', 'broadcast']) t[name] = () => {};
  t.asked = [];
  t.fetchState = (why) => { t.asked.push(why); return Promise.resolve().then(() => t.schedulePoll()); };
  t.polls = () => t.asked.filter((why) => why === 'poll').length;
  t.look = (state) => { doc.visibilityState = state ? 'visible' : 'hidden'; (listeners.visibilitychange || []).forEach((fn) => fn()); };
  t.bindGlobalEvents();
  t.electLeader();
  t.schedulePoll();
  return t;
}

test('a hidden tab asks for nothing, however long it stays hidden', async (context) => {
  const b = browser(context);
  const t = tab();
  await b.pass(t.config.pollIntervalMs * 3);
  const before = t.polls();
  assert.ok(before >= 2, 'a visible tab polls');
  t.look(false);
  await b.pass(3600 * 1000);
  assert.equal(t.polls(), before);
  assert.equal(b.timers.size, 0, 'nothing is left to wake the tab');
});

test('a tab opened in the background waits until it is looked at', async (context) => {
  const b = browser(context);
  const t = tab(false);
  await b.pass(600 * 1000);
  assert.deepEqual(t.asked, []);
  t.look(true);
  assert.deepEqual(t.asked, ['visible'], 'it catches up at once');
  await b.pass(t.config.pollIntervalMs * 2 + 1000);
  assert.ok(t.polls() >= 1, 'and polls again');
});

for (const locks of [true, false]) {
  test(`a hidden tab hands the lead to a visible one (${locks ? 'Web Locks' : 'localStorage'})`, async (context) => {
    const b = browser(context, { locks });
    const first = tab();
    await b.settle();
    const second = tab();
    await b.pass(first.config.pollIntervalMs * 2);
    assert.deepEqual([first.isLeader, second.isLeader], [true, false]);
    assert.equal(second.polls(), 0, 'one tab asks for both');

    first.look(false);
    await b.pass(LEASE + second.config.pollIntervalMs + 1000);
    assert.deepEqual([first.isLeader, second.isLeader], [false, true]);
    assert.ok(second.polls() >= 1);

    const quiet = first.polls();
    first.look(true);
    await b.pass(LEASE * 2);
    assert.equal(first.polls(), quiet, 'back in view it follows the new leader');
    assert.equal(first.asked.at(-1), 'visible');
  });
}

test('a tab that is hidden while it waits for the lead does not take it', async (context) => {
  const b = browser(context);
  const first = tab();
  await b.settle();
  const waiting = tab();
  await b.settle();
  waiting.look(false);
  first.look(false);
  await b.pass(LEASE * 3);
  assert.deepEqual([first.isLeader, waiting.isLeader], [false, false]);
  const third = tab();
  await b.pass(third.config.pollIntervalMs + 1000);
  assert.equal(third.isLeader, true, 'the lock is free for whoever is looked at');
});

test('switching away and back quickly leaves one leader and one timer', async (context) => {
  const b = browser(context);
  const t = tab();
  for (let i = 0; i < 5; i++) { t.look(false); t.look(true); }
  await b.settle();
  assert.equal(t.isLeader, true);
  assert.equal(b.queue.length, 0, 'no request is left waiting behind its own');
  assert.equal(b.timers.size, 1);
});

test('a floating window is still being looked at when its tab is hidden', async (context) => {
  const b = browser(context);
  const t = tab();
  await b.settle();
  t.view = 'document_pip';
  t.look(false);
  await b.pass(t.config.pollIntervalMs * 3);
  assert.ok(t.polls() >= 2);
  t.view = 'paper';
  await b.pass(t.config.pollIntervalMs);
  const closed = t.polls();
  await b.pass(3600 * 1000);
  assert.equal(t.polls(), closed, 'closed again, it goes quiet');
});

test('a signed-out tab stays quiet when it is looked at again', async (context) => {
  const b = browser(context);
  const t = tab();
  await b.settle();
  t.handleLogout();
  t.look(false);
  t.look(true);
  await b.pass(600 * 1000);
  assert.deepEqual(t.asked, []);
});
