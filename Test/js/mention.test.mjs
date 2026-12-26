// A card Pip names is a link to that card, and a button with nowhere to go is not drawn.
// Run from the plugin root: node --test 'Test/js/mention.test.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const Copy = require(path.join(ROOT, 'Assets/js/pip-copy.js'));
const Overlay = require(path.join(ROOT, 'Assets/js/pip-overlay.js'));

const doc = {
  createElement(tag) {
    return { tag, attrs: {}, kids: [], setAttribute(k, v) { this.attrs[k] = v; }, append(...n) { this.kids.push(...n); } };
  },
  createTextNode: (text) => ({ text })
};
const flat = (node) => (node.text !== undefined ? node.text : node.kids.map((k) => (typeof k === 'string' ? k : flat(k))).join(''));
const links = (nodes) => nodes.filter((n) => n.tag === 'a');
const mention = { label: 'Fix login', url: '/?controller=TaskViewController&action=show&task_id=9', days: 4 };

test('renderParts joins back into the same line renderCopy gives', () => {
  const vars = { title: 'Fix <b>login</b>', days: 4, count: 2 };
  for (const key of Object.keys(Copy.TEMPLATES)) {
    for (const safe of [true, false]) {
      assert.equal(Copy.renderParts(key, safe, vars).map((p) => p.text).join(''), Copy.renderCopy(key, safe, vars), key);
    }
  }
});

test('the named card is a link to that card and the rest stays text', () => {
  for (const key of ['pet.knock', 'pet.finish_one', 'pet.wait_here']) {
    const nodes = Overlay.speechNodes(doc, Copy.renderParts(key, false, { title: mention.label, days: 4 }), mention, false);
    const [a, ...more] = links(nodes);
    assert.equal(more.length, 0);
    assert.equal(a.attrs.href, mention.url);
    assert.equal(flat(a), 'Fix login');
    assert.equal(a.attrs.target, undefined);
  }
});

test('outside the page the link opens a normal tab', () => {
  const [a] = links(Overlay.speechNodes(doc, Copy.renderParts('pet.knock', false, { title: 'x' }), mention, true));
  assert.equal(a.attrs.target, '_blank');
  assert.equal(a.attrs.rel, 'noopener');
});

test('safe copy, no mention, and foreign or script urls make no link', () => {
  const parts = Copy.renderParts('pet.knock', false, { title: 'x' });
  assert.equal(links(Overlay.speechNodes(doc, Copy.renderParts('pet.knock', true, { title: 'x' }), mention, false)).length, 0);
  assert.equal(links(Overlay.speechNodes(doc, parts, null, false)).length, 0);
  for (const url of ['javascript:alert(1)', '//evil.example/', 'https://evil.example/', '', null, '/\\evil.example']) {
    assert.equal(links(Overlay.speechNodes(doc, parts, { ...mention, url }, false)).length, 0, String(url));
  }
});

test('a button is offered only when it does something', () => {
  const targets = { open_oldest: '/?task_id=9' };
  assert.deepEqual(Overlay.usableCtas(['open_oldest', 'suggest_split', 'snooze'], targets, ''), ['open_oldest', 'snooze']);
  assert.deepEqual(Overlay.usableCtas(['view_blockers', 'snooze'], {}, ''), ['snooze']);
  assert.deepEqual(Overlay.usableCtas(['feed', 'dismiss', 'praise'], {}, ''), ['feed', 'dismiss', 'praise']);
  assert.deepEqual(Overlay.usableCtas(['review_finding'], {}, '/inbox'), ['review_finding']);
  assert.deepEqual(Overlay.usableCtas(['review_finding'], {}, ''), []);
});

test('the project and card in one line open their respective destinations', () => {
  const parts = Copy.renderParts('pet.knock', false, {title:'Fix login'})
  const project = {label:'Northwind', url:'/?controller=BoardViewController&action=show&project_id=4'}
  const nodes = Overlay.speechNodes(doc, parts, {...mention, project}, true)
  assert.deepEqual(links(nodes).map(a => [flat(a), a.attrs.href]), [['Northwind', project.url], ['Fix login', mention.url]])
  assert.equal(links(Overlay.speechNodes(doc, Copy.renderParts('pet.knock', true, {}), {...mention, project}, true)).length, 0)
})
