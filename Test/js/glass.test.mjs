// Pip pressed up against our side of the glass, painted over a finished room.
// Run from the plugin root: node --test Test/js/glass.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(new URL('../../Assets/js/pip-glass.js', import.meta.url));
const Glass = existsSync(file) ? createRequire(import.meta.url)(file) : {};
const DARK = 1, LIGHT = 2, ROOM = 7, W = 160, H = 96;

// The same shape as PipRenderer's private Bitmap. ROOM marks what was not painted over.
const room = () => ({ w: W, h: H, d: new Uint8Array(W * H).fill(ROOM) });
const paint = (tick = 0, still = false, model = {}) => {
  const b = room();
  Glass.draw(b, model, tick, still);
  return b;
};
const at = (b, x, y) => b.d[y * W + x];
const count = (b, value, x0, y0, x1, y1) => {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (at(b, x, y) === value) n++;
  return n;
};
const changed = (a, b) => a.d.reduce((n, v, i) => n + (v !== b.d[i] ? 1 : 0), 0);

test('draw fills the pane with Pip and leaves the room showing around it', () => {
  assert.equal(typeof Glass.draw, 'function');
  const b = paint(), share = 1 - count(b, ROOM, 0, 0, W, H) / (W * H);
  assert.ok(share > 0.45 && share < 0.8, `painted ${share}`);
  assert.equal(count(b, ROOM, 0, 0, 24, 10), 240, 'left corner');
  assert.equal(count(b, ROOM, 136, 0, 160, 10), 240, 'right corner');
});

const EYES = [[58, 40], [102, 40]];
const PAWS = [[20, 66], [140, 66]];

test('two wide eyes look straight at us above a pale nose', () => {
  const b = paint();
  for (const [x, y] of EYES) {
    assert.equal(at(b, x, y + 2), DARK, 'pupil');
    for (const side of [-11, 11]) assert.equal(at(b, x + side, y), LIGHT, 'white of the eye');
  }
  assert.equal(at(b, 80, 57), LIGHT, 'nose');
});

test('both paws press a big pad and four toe beans to the pane', () => {
  const b = paint();
  for (const [x, y] of PAWS) {
    assert.equal(at(b, x, y + 6), LIGHT, 'pad');
    for (const [dx, dy] of [[-11, -3], [-4, -9], [4, -9], [11, -3]]) assert.equal(at(b, x + dx, y + dy), LIGHT, `bean ${dx}`);
    assert.equal(at(b, x, y - 3), DARK, 'fur between the pad and the beans');
  }
});

const eyeLight = (b) => EYES.reduce((n, [x, y]) => n + count(b, LIGHT, x - 14, y - 14, x + 15, y + 15), 0);
const crop = (b, x0, y0, x1, y1) => {
  let out = '';
  for (let y = y0; y < y1; y++) out += b.d.slice(y * W + x0, y * W + x1).join('') + '\n';
  return out;
};
const kinds = (frames, ...box) => new Set(frames.map((b) => crop(b, ...box))).size;

test('Pip blinks briefly, breathes on the pane and kneads both paws', () => {
  const frames = Array.from({ length: 48 }, (_, tick) => paint(tick));
  const open = eyeLight(frames[0]);
  const shut = frames.filter((b) => eyeLight(b) < open / 2).length;
  assert.ok(shut >= 2 && shut <= 6, `${shut} shut frames of 48`);
  assert.ok(count(frames[0], LIGHT, 60, 74, 101, 92) > 60, 'breath under the chin');
  assert.ok(kinds(frames, 60, 74, 101, 92) >= 3, 'breath grows and fades');
  assert.ok(kinds(frames, 2, 48, 34, 90) >= 2, 'left paw');
  assert.ok(kinds(frames, 126, 48, 158, 90) >= 2, 'right paw');
});

test('no tick repaints more than a sliver of the pane', () => {
  for (let tick = 0; tick < 96; tick++) {
    const share = changed(paint(tick), paint(tick + 1)) / (W * H);
    assert.ok(share < 0.12, `tick ${tick} moved ${share}`);
  }
});

test('reduced motion holds one open-eyed frame whatever the clock says', () => {
  const rest = paint(0, true);
  for (let tick = 1; tick < 96; tick++) assert.equal(changed(rest, paint(tick, true)), 0, `tick ${tick}`);
  assert.equal(eyeLight(rest), eyeLight(paint(0)));
});

test('pupils widen in a dark room', () => {
  const day = paint(0, true, { weather: { night: false } }), night = paint(0, true, { weather: { night: true } });
  assert.ok(eyeLight(night) < eyeLight(day) - 60, `${eyeLight(day)} then ${eyeLight(night)}`);
});

test('glints on both sides say there is a pane between us', () => {
  const b = paint();
  for (const box of [[0, 12, 24, 46], [136, 12, 160, 46]]) {
    assert.ok(count(b, LIGHT, ...box) > 8 && count(b, DARK, ...box) > 8);
    assert.ok(count(b, ROOM, ...box) > 600, 'the room still shows');
  }
});

test('a missing model or an odd clock still paints Pip', () => {
  for (const [model, tick] of [[undefined, undefined], [null, NaN], [{}, -3.5], [{ weather: null }, Infinity]]) {
    const b = room();
    Glass.draw(b, model, tick, false);
    assert.ok(count(b, ROOM, 0, 0, W, H) < W * H * 0.55);
  }
});

test('a plain script tag gets window.PipGlass', () => {
  const window = {};
  vm.runInNewContext(readFileSync(file, 'utf8'), { window });
  assert.deepEqual(Object.keys(window), ['PipGlass']);
  assert.equal(typeof window.PipGlass.draw, 'function');
});
