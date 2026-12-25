// Pip's room: what moves, how little it moves, and what it notices.
// Run from the plugin root: node --test Test/js/room.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../Assets/js/pip-renderer.js');
const Room = require('../../Assets/js/pip-room.js');
const Overlay = require('../../Assets/js/pip-overlay.js');
const pip = JSON.parse(readFileSync(new URL('../../Assets/characters/pip.json', import.meta.url), 'utf8'));
const W = 160, H = 96;

// One byte per logical pixel: 1 is ink.
function shot({ values = {}, room = {}, ...state } = {}) {
  const d = new Uint8Array(W * H);
  const ctx = {
    canvas: { width: W * 2, height: H * 2 }, fillStyle: '', clearRect() {},
    fillRect(x, y, w, h) {
      const v = this.fillStyle === R.INK ? 1 : 0;
      for (let j = y >> 1; j < (y + h) >> 1; j++) d.fill(v, j * W + (x >> 1), j * W + ((x + w) >> 1));
    }
  };
  R.renderFrame(ctx, pip, {
    decision: { pose: 'groom', accessories: [], tier: 'ambient' }, frame: state.tick || 0, tick: 0, safeCopy: false,
    values: { 'board.current.open_tasks': 3, 'weather.condition': 'clear', 'weather.is_night': false, ...values },
    room: { project_id: 9, ...room }, ...state
  });
  return d;
}
const diff = (a, b, x0 = 0, x1 = W, y0 = 0, y1 = H) => {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (a[y * W + x] !== b[y * W + x]) n++;
  return n;
};
const same = (a, b) => diff(a, b) === 0;
const boards = new Map();
for (let id = 1; boards.size < 14; id++) {
  const room = Room.identityFor(id);
  if (!boards.has(room.keepsake)) boards.set(room.keepsake, { id, west: room.layout.startsWith('west') });
}
const ticks = (n, state) => Array.from({ length: n }, (_, tick) => shot({ ...state, tick }));

test('every keepsake has a small life of its own', () => {
  for (const [name, { id, west }] of boards) {
    const x0 = west ? W - 46 : 0, frames = ticks(84, { room: { project_id: id } });
    let moved = 0;
    for (let i = 1; i < frames.length; i++) {
      const n = diff(frames[i - 1], frames[i], x0, x0 + 46, 27, 80);
      if (n) moved++;
      assert.ok(n <= 90, `${name} moves ${n} pixels at tick ${i}`);
    }
    assert.ok(moved >= 2, `${name} moved in ${moved} of 84 ticks`);
  }
});

test('no tick repaints more than a small part of any room', () => {
  for (const condition of ['clear', 'cloudy', 'rain', 'snow', 'storm', 'fog', 'other', null]) {
    for (const night of [false, true]) {
      const frames = ticks(170, { values: { 'weather.condition': condition, 'weather.is_night': night }, room: { visitors: 2, away: 1, status: 'recovered' } });
      for (let i = 1; i < frames.length; i++) {
        const share = diff(frames[i - 1], frames[i]) / (W * H);
        assert.ok(share < 0.1, `${condition} ${night ? 'night' : 'day'} tick ${i} moved ${share}`);
      }
    }
  }
});

test('reduced motion holds one frame and ignores every passing cue', () => {
  const rest = { reducedMotion: true, room: { visitors: 1, status: 'recovered' } };
  const still = shot(rest);
  for (const cue of [{ tick: 31 }, { arrived: 2 }, { back: 2 }, { idle: true }]) assert.ok(same(still, shot({ ...rest, ...cue })), JSON.stringify(cue));
  const glass = { ...rest, atGlass: true };
  for (const cue of [{ tick: 31 }, { glassAge: 0 }, { glassLeft: 1 }, { gaze: { x: 1, y: 1 } }]) assert.ok(same(shot(glass), shot({ ...glass, ...cue })), JSON.stringify(cue));
});

test('Pip sleeps behind the curtain at a sleeping pace', () => {
  const frames = ticks(12, { safeCopy: true });
  assert.ok(same(frames[0], frames[1]), 'one breath lasts longer than one tick');
  assert.ok(frames.some((f) => !same(f, frames[0])), 'but Pip does breathe');
  assert.ok(same(shot({ safeCopy: true, reducedMotion: true, tick: 7 }), frames[0]));
  assert.ok(same(shot({ safeCopy: true, tick: 4, arrived: 1, idle: true, minute: 3, values: { 'weather.temp_band': 'cold', 'time.hour': 4 } }), frames[4]), 'nothing leaks through');
});

test('without a forecast the sky claims no weather', () => {
  const sky = (d) => { let n = 0; for (let y = 14; y < 28; y++) for (let x = 60; x < 100; x++) n += d[y * W + x]; return n; };
  const none = shot({ values: { 'weather.condition': null } }), clear = shot();
  assert.ok(sky(none) < sky(clear) / 2, `${sky(none)} against ${sky(clear)}`);
  assert.ok(!same(none, shot({ values: { 'weather.condition': null, 'weather.is_night': true } })), 'day and night still differ');
});

test('an empty street, an unwatched one and a crowd look different', () => {
  const street = (visitors) => shot({ room: { visitors } }), house = (away) => shot({ room: { away } });
  assert.ok(!same(street(null), street(0)));
  assert.ok(!same(house(null), house(0)));
  assert.ok(!same(house(0), house(1)));
  assert.ok(!same(street(3), street(4)), 'more than three is marked');
  assert.ok(same(street(4), street(40)));
});

test('the sun crosses the window with the hour, from left to right in every room', () => {
  const middle = (d, base) => { let sum = 0, n = 0; for (let y = 12; y < 34; y++) for (let x = 0; x < W; x++) if (d[y * W + x] !== base[y * W + x]) { sum += x; n++; } return sum / n; };
  for (const { id } of boards.values()) {
    const at = (hour) => shot({ room: { project_id: id }, values: { 'time.hour': hour } });
    const noon = at(13), morning = at(7), evening = at(19);
    assert.ok(middle(morning, noon) < middle(evening, noon), `board ${id}`);
  }
});

test('the pendulum clock tells the viewer’s time', () => {
  const { id } = boards.get('cuckoo');
  const at = (hour, minute) => shot({ room: { project_id: id }, minute, values: { 'time.hour': hour, 'weather.condition': 'other' } });
  assert.ok(!same(at(3, 10), at(9, 10)));
  assert.ok(!same(at(3, 10), at(3, 40)));
  assert.ok(same(at(3, 10), at(15, 10)));
});

test('frost edges the glass only when it is freezing', () => {
  const band = (b) => shot({ values: { 'weather.temp_band': b } });
  assert.ok(!same(band('cold'), band('cool')));
  assert.ok(same(band('hot'), band(null)));
});

test('a site that came back rings out and is not the same as up', () => {
  const sign = (status) => shot({ room: { status } });
  assert.ok(!same(sign('recovered'), sign('up')));
  assert.equal(ticks(84, { room: { status: 'down' } }).every((f, i, all) => diff(f, all[0], 118, 156, 0, 27) === 0 || diff(f, all[0], 4, 27, 9, 26) === 0), true, 'trouble hangs still');
});

test('Pip turns to a new visitor, waves when you come back and naps while you are gone', () => {
  const rest = shot({ tick: 70 });
  const pose = (cue) => shot({ tick: 70, ...cue });
  assert.ok(!same(pose({ idle: true }), rest), 'naps');
  assert.ok(!same(pose({ back: 7 }), rest), 'waves');
  assert.ok(!same(pose({ arrived: 3 }), rest), 'looks out');
  assert.ok(same(pose({ arrived: 60 }), rest) && same(pose({ back: 60 }), rest), 'then settles');
  const busy = { decision: { pose: 'ship', accessories: [], tier: 'important' } };
  assert.ok(same(shot({ tick: 70, ...busy }), shot({ tick: 70, idle: true, arrived: 3, ...busy })), 'the decision keeps the floor');
});

test('Pip comes up to the glass and ducks away again', () => {
  const close = (cue) => shot({ atGlass: true, tick: 40, ...cue });
  const here = close({}), ink = (d) => { let n = 0; for (let y = 30; y < 50; y++) for (let x = 40; x < 120; x++) n += d[y * W + x]; return n; };
  assert.ok(ink(close({ glassAge: 0 })) < ink(here), 'starts low');
  assert.ok(!same(close({ glassAge: 1 }), close({ glassAge: 0 })));
  assert.ok(same(close({ glassAge: 9, glassLeft: 9 }), here));
  assert.ok(!same(close({ glassAge: 20, glassLeft: 1 }), here));
});

test('at the glass Pip’s eyes follow you, inside the whites', () => {
  const eyes = (x, y) => shot({ atGlass: true, tick: 0, gaze: { x, y } });
  const ahead = eyes(0, 0);
  assert.ok(same(ahead, shot({ atGlass: true, tick: 0 })));
  for (const [x, y] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
    const n = diff(ahead, eyes(x, y));
    assert.ok(n > 40 && n < 400, `${x},${y} moved ${n}`);
    assert.equal(diff(ahead, eyes(x, y), 0, W, 56, H), 0, 'only the eyes move');
  }
  assert.ok(same(eyes(5, 0), eyes(1, 0)), 'clamped');
  assert.ok(same(eyes(NaN, undefined), ahead));
});

test('the overlay turns clocks into cues and never sends them anywhere', () => {
  const base = { tick: 100, now: 1e6, lastInputAt: 1e6, view: 'paper' };
  assert.deepEqual(Overlay.roomCues(base), { idle: false, arrived: null, back: null, glassAge: null, glassLeft: null });
  assert.equal(Overlay.roomCues({ ...base, lastInputAt: 1e6 - 300000 }).idle, true);
  assert.equal(Overlay.roomCues({ ...base, lastInputAt: 1e6 - 300000, view: 'popout' }).idle, false, 'a popout cannot see you work');
  assert.equal(Overlay.roomCues({ ...base, arrivedTick: 97, backTick: 95 }).arrived, 3);
  assert.equal(Overlay.roomCues({ ...base, backTick: 95 }).back, 5);
  const glass = Overlay.roomCues({ ...base, glassFrom: 1e6 - 440, glassUntil: 1e6 + 300 });
  assert.deepEqual([glass.glassAge, glass.glassLeft], [2, 2]);
});

test('only a rise on the same board counts as an arrival', () => {
  const rose = Overlay.visitorsRose;
  assert.equal(rose({ project_id: 1, visitors: 0 }, { project_id: 1, visitors: 1 }), true);
  assert.equal(rose({ project_id: 1, visitors: 2 }, { project_id: 1, visitors: 1 }), false);
  assert.equal(rose({ project_id: 1, visitors: null }, { project_id: 1, visitors: 1 }), false);
  assert.equal(rose({ project_id: 2, visitors: 0 }, { project_id: 1, visitors: 1 }), false);
  assert.equal(rose(null, { project_id: 1, visitors: 1 }), false);
});
