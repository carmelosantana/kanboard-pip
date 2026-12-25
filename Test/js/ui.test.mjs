// Renderer, Ghost card-walker and stylesheet contract for Pip.
// Run from the plugin root: node --test 'Test/js/ui.test.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RENDERER_PATH = 'Assets/js/pip-renderer.js';
const GHOST_PATH = 'Assets/js/pip-ghost.js';
const CSS_PATH = 'Assets/css/pip.css';
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const json = (rel) => JSON.parse(read(rel));
const require = createRequire(import.meta.url);

const PAPER = '#ECE6D8';
const INK = '#1B1A17';
const rules = json('Assets/rules/rules-v1.json');
const pip = json('Assets/characters/pip.json');
const ghostPack = json('Assets/rules/packs/ghost.json');
const E = require(path.join(ROOT, 'Assets/js/pip-engine.js'));
const Copy = require(path.join(ROOT, 'Assets/js/pip-copy.js'));
const R = require(path.join(ROOT, RENDERER_PATH));
const G = require(path.join(ROOT, GHOST_PATH));

const STAGES = Object.keys(pip.stages);
const POSES = Object.keys(pip.poses);
const ACCESSORIES = pip.accessories.map((item) => item.id);

// ------------------------------------------------------------ canvas double

// Records every call. Text and image calls are recorded so a test can prove none happened.
function mockCtx(width = 0, height = 0) {
  const calls = [];
  let fill = '#000000';
  const ctx = {
    canvas: { width, height, style: {} },
    calls,
    imageSmoothingEnabled: true,
    get fillStyle() { return fill; },
    set fillStyle(value) { fill = value; calls.push(['fillStyle', value]); },
    fillRect(x, y, w, h) { calls.push(['fillRect', fill, x, y, w, h]); },
    clearRect(x, y, w, h) { calls.push(['clearRect', null, x, y, w, h]); },
    save() {}, restore() {}, setTransform() {}, scale() {}, translate() {}, beginPath() {}
  };
  for (const name of ['fillText', 'strokeText', 'drawImage', 'putImageData', 'stroke', 'fill', 'strokeRect', 'createLinearGradient', 'createRadialGradient', 'createPattern']) {
    ctx[name] = (...args) => { calls.push([name, ...args]); };
  }
  return ctx;
}

const fills = (ctx) => ctx.calls.filter((call) => call[0] === 'fillRect');
const colors = (ctx) => [...new Set(ctx.calls.filter((call) => call[0] === 'fillStyle' || call[0] === 'fillRect').map((call) => call[1]))].sort();
const forbidden = (ctx) => ctx.calls.filter((call) => !['fillStyle', 'fillRect', 'clearRect'].includes(call[0]));

// Replays the recorded rectangles onto a grid: null is transparent.
function raster(ctx) {
  const { width, height } = ctx.canvas;
  const grid = Array.from({ length: height }, () => new Array(width).fill(null));
  for (const [kind, color, x, y, w, h] of ctx.calls) {
    if (kind !== 'fillRect' && kind !== 'clearRect') continue;
    assert.ok([x, y, w, h].every(Number.isInteger), `${kind} uses whole pixels: ${[x, y, w, h]}`);
    assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height, `${kind} stays on the canvas: ${[x, y, w, h]} in ${width}x${height}`);
    for (let row = y; row < y + h; row++) {
      for (let column = x; column < x + w; column++) grid[row][column] = kind === 'clearRect' ? null : color;
    }
  }
  return grid;
}

const count = (grid, color) => grid.reduce((sum, row) => sum + row.filter((pixel) => pixel === color).length, 0);
const key = (grid) => grid.map((row) => row.map((pixel) => (pixel === INK ? '#' : pixel === PAPER ? 'o' : '.')).join('')).join('\n');

function scene(values = {}, decision = {}, extra = {}) {
  const ctx = mockCtx();
  const state = { decision: { pose: 'groom', accessories: [], drone: 'dock', tier: 'ambient', ...decision }, values, frame: 0, tick: 0, ...extra };
  const result = R.renderFrame(ctx, pip, state);
  return { ctx, result, grid: raster(ctx) };
}

// ----------------------------------------------------------------- loading

test('both modules load as Node UMD and as browser globals', () => {
  for (const name of ['renderFrame', 'renderGhostFrame', 'renderVideoPipFrame', 'renderMiniIcon', 'renderMarker', 'sceneModel', 'statusTicker', 'createTicker', 'poseFrame']) {
    assert.equal(typeof R[name], 'function', `PipRenderer.${name}`);
  }
  for (const name of ['create', 'scanPerches', 'chooseTarget', 'resolvePoint', 'behaviorOf', 'pickPath']) {
    assert.equal(typeof G[name], 'function', `PipGhost.${name}`);
  }
  assert.equal(R.PAPER, PAPER);
  assert.equal(R.INK, INK);

  const window = {};
  window.window = window;
  const context = vm.createContext({ window, globalThis: window });
  vm.runInContext(read('Assets/js/pip-engine.js'), context);
  vm.runInContext(read('Assets/js/pip-copy.js'), context);
  vm.runInContext(read(RENDERER_PATH), context);
  vm.runInContext(read(GHOST_PATH), context);
  assert.equal(typeof window.PipRenderer.renderFrame, 'function');
  assert.equal(typeof window.PipGhost.create, 'function');
  const ctx = mockCtx();
  window.PipRenderer.renderGhostFrame(ctx, pip, { stage: 'sprout', pose: 'walk', frame: 1 });
  assert.deepEqual(colors(ctx), [INK, PAPER].sort(), 'the browser build finds window.PipEngine by itself');
});

test('sources hold no dynamic code and no markup sinks', () => {
  for (const rel of [RENDERER_PATH, GHOST_PATH]) {
    const source = read(rel);
    assert.doesNotMatch(source, /\beval\s*\(/, `${rel}: eval`);
    assert.doesNotMatch(source, /\bnew\s+Function\b|\bFunction\s*\(/, `${rel}: Function constructor`);
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|srcdoc/, `${rel}: markup sink`);
    assert.doesNotMatch(source, /set(?:Timeout|Interval)\s*\(\s*['"`]/, `${rel}: string timer`);
    assert.doesNotMatch(source, /\bimport\s*\(|\bfetch\s*\(|XMLHttpRequest|localStorage|document\.cookie/, `${rel}: network or storage`);
    assert.doesNotMatch(source, /fillText|strokeText/, `${rel}: canvas text, which would bypass the pixel font`);
    assert.doesNotMatch(source, /cssText|setAttribute\(\s*['"]style['"]/, `${rel}: inline style text`);
  }
});

// ---------------------------------------------------------------- renderer

test('the habitat draws every pose, stage and accessory in two colours only', () => {
  const sets = [[], ...ACCESSORIES.map((id) => [id]), ACCESSORIES, Object.keys(pip.aliases)];
  let frames = 0;
  for (const stage of STAGES) {
    for (const pose of POSES) {
      for (let frame = 0; frame < pip.poses[pose].frames.length; frame++) {
        for (const accessories of sets) {
          const ctx = mockCtx();
          const result = R.renderFrame(ctx, pip, { stage, pose, frame, accessories, values: {}, tick: frame });
          const used = colors(ctx);
          assert.deepEqual(used, [INK, PAPER].sort(), `${stage}/${pose}#${frame}`);
          assert.deepEqual(forbidden(ctx), [], `${stage}/${pose}#${frame}: only rectangles`);
          assert.deepEqual([ctx.canvas.width, ctx.canvas.height, result.scale], [320, 192, 2]);
          frames++;
        }
      }
    }
  }
  assert.ok(frames >= STAGES.length * POSES.length * 2 * sets.length);
  const { ctx, grid } = scene();
  assert.equal(count(grid, null), 0, 'Paper is solid');
  assert.equal(ctx.imageSmoothingEnabled, false);
  assert.equal(fills(ctx)[0][1], PAPER);
});

test('Ghost frames are the sprite and its Paper halo on a clear canvas', () => {
  const sets = [[], ...ACCESSORIES.map((id) => [id]), ACCESSORIES];
  for (const stage of STAGES) {
    for (const pose of POSES) {
      for (let frame = 0; frame < pip.poses[pose].frames.length; frame++) {
        for (const accessories of sets) {
          const ctx = mockCtx();
          const result = R.renderGhostFrame(ctx, pip, { stage, pose, frame, accessories });
          assert.deepEqual([ctx.canvas.width, ctx.canvas.height], [52, 44], '24x20 plus a one pixel halo pad, at 2x');
          assert.deepEqual([result.width, result.height, result.scale, result.pad], [26, 22, 2, 1]);
          assert.deepEqual(ctx.calls.find((call) => call[0] !== 'fillStyle'), ['clearRect', null, 0, 0, 52, 44], 'clears first');
          assert.deepEqual(forbidden(ctx), []);
          const grid = raster(ctx);
          assert.deepEqual(colors(ctx), [INK, PAPER].sort());
          assert.ok(count(grid, null) > 0, 'the backdrop stays transparent');
          const expected = E.halo(E.composeFrame(pip, { stage, pose, frame, accessories }));
          const drawn = grid.filter((row, y) => y % 2 === 0).map((row) => row.filter((pixel, x) => x % 2 === 0).map((pixel) => (pixel === INK ? '#' : pixel === PAPER ? 'o' : '.')).join(''));
          assert.deepEqual(drawn, expected, `${stage}/${pose}#${frame} matches PipEngine.halo(composeFrame)`);
        }
      }
    }
  }
});

test('no ink pixel of a Ghost frame touches the transparent backdrop', () => {
  const ctx = mockCtx();
  R.renderGhostFrame(ctx, pip, { stage: 'steward', pose: 'wave', frame: 1, accessories: ACCESSORIES }, { scale: 1 });
  const grid = raster(ctx);
  assert.deepEqual([ctx.canvas.width, ctx.canvas.height], [26, 22]);
  let ink = 0;
  grid.forEach((row, y) => row.forEach((pixel, x) => {
    if (pixel !== INK) return;
    ink++;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const near = grid[y + dy] && grid[y + dy][x + dx];
        assert.notEqual(near, null, `ink at ${x},${y} is ringed`);
        assert.notEqual(near, undefined, `ink at ${x},${y} is inside the pad`);
      }
    }
  }));
  assert.ok(ink > 100);
  const flipped = mockCtx();
  R.renderGhostFrame(flipped, pip, { stage: 'steward', pose: 'wave', frame: 1, accessories: ACCESSORIES, flip: true }, { scale: 1 });
  assert.equal(key(raster(flipped)), key(grid.map((row) => row.slice().reverse())), 'flip mirrors the frame');
});

test('unknown poses, stages and accessories fall back instead of throwing', () => {
  const ctx = mockCtx();
  R.renderGhostFrame(ctx, pip, { stage: 'dragon', pose: '__proto__', frame: -7, accessories: ['constructor', 42, null] });
  assert.ok(count(raster(ctx), INK) > 50);
  assert.doesNotThrow(() => R.renderFrame(mockCtx(), pip, null));
  assert.doesNotThrow(() => R.renderFrame(mockCtx(), pip, { decision: 'nope', values: [1, 2] }));
});

test('any character pack on schema 1.0.0 renders, and its palette cannot recolour the scene', () => {
  const mochi = structuredClone(pip);
  mochi.id = 'mochi';
  mochi.name = 'Mochi';
  mochi.grid = { width: 28, height: 22 };
  mochi.palette = { paper: '#FF0000', ink: '#00FF00' };
  delete mochi.poses.walk;
  const ghost = mockCtx();
  const result = R.renderGhostFrame(ghost, mochi, { stage: 'builder', pose: 'walk', frame: 0 });
  assert.deepEqual([result.width, result.height], [30, 24]);
  assert.deepEqual(colors(ghost), [INK, PAPER].sort());
  const paper = mockCtx();
  R.renderFrame(paper, mochi, { stage: 'builder', pose: 'hop', frame: 1, values: {} });
  assert.deepEqual(colors(paper), [INK, PAPER].sort());
  const video = mockCtx();
  R.renderVideoPipFrame(video, mochi, { stage: 'builder', pose: 'hop', frame: 1, values: {} });
  assert.deepEqual(colors(video), [INK, PAPER].sort());

  assert.throws(() => R.renderGhostFrame(mockCtx(), { ...mochi, character_schema: '2.0.0' }, {}), /character/);
  assert.throws(() => R.renderFrame(mockCtx(), { character_schema: '1.0.0' }, {}), /character/);
  assert.doesNotThrow(() => R.renderFrame(mockCtx(), null, {}), 'Node falls back to the bundled pip.json');
});

test('the sky window follows Windowsill weather', () => {
  const seen = new Map();
  const conditions = ['clear', 'cloudy', 'rain', 'snow', 'storm', 'fog', 'other'];
  for (const night of [false, true]) {
    for (const condition of conditions) {
      const { result, grid } = scene({ 'weather.condition': condition, 'weather.is_night': night });
      assert.deepEqual(result.model.weather, { condition, night });
      seen.set(`${condition}/${night}`, key(grid));
    }
  }
  assert.equal(new Set(seen.values()).size, 14, 'each condition reads differently by day and by night');
  const absent = scene({});
  assert.deepEqual(absent.result.model.weather, { condition: null, night: false });
  assert.deepEqual(scene({ 'time.is_night': true }).result.model.weather, { condition: null, night: true }, 'without Windowsill the clock still brings night');
  assert.deepEqual(scene({ 'weather.condition': 'lava' }).result.model.weather.condition, null, 'an unknown condition is ignored');
  const rain = [0, 1, 2].map((tick) => key(scene({ 'weather.condition': 'rain' }, {}, { tick }).grid));
  assert.ok(new Set(rain).size > 1, 'rain moves');
});

test('plant, shelf, crates and ropes follow momentum, ships, pressure and blockers', () => {
  const model = (values) => R.sceneModel({ values, decision: {} });
  assert.deepEqual([0, 19, 20, 50, 79, 80, 100].map((score) => model({ 'momentum.score': score }).plant), [0, 0, 1, 2, 3, 4, 4]);
  assert.equal(model({}).plant, 2, 'momentum rests at 50');
  assert.deepEqual([0, 1, 3, 6, 20, 1000000].map((ships) => model({ 'pet.verified_ships': ships }).trophies), [0, 1, 2, 3, 5, 7]);
  assert.deepEqual([0, 0.5, 1].map((pressure) => model({ 'board.global.pressure': pressure }).crates), [0, 3, 6]);
  assert.equal(model({ 'board.current.pressure': 1, 'board.global.pressure': 0.1 }).crates, 6, 'the busier board wins');
  assert.equal(model({ 'board.current.wip_limit_ratio': 1.2 }).overflow, true);
  assert.deepEqual([null, 0, 1, 2, 9].map((blocked) => model({ 'deps.blocked_count': blocked }).ropes), [0, 0, 1, 2, 3]);
  assert.equal(model({ 'board.global.pressure': 'high', 'deps.blocked_count': NaN, 'momentum.score': Infinity }).crates, 0, 'junk facts are ignored');

  const ink = (values) => count(scene(values).grid, INK);
  const calm = ink({});
  assert.ok(ink({ 'board.global.pressure': 1 }) > ink({ 'board.global.pressure': 0.5 }), 'crates stack');
  assert.ok(ink({ 'board.global.pressure': 0.5 }) > calm);
  assert.ok(ink({ 'deps.blocked_count': 3 }) > ink({ 'deps.blocked_count': 1 }), 'ropes tangle');
  assert.ok(ink({ 'deps.blocked_count': 1 }) > calm);
  assert.ok(ink({ 'pet.verified_ships': 20 }) > ink({ 'pet.verified_ships': 1 }), 'the shelf fills');
  assert.ok(ink({ 'momentum.score': 100 }) > ink({ 'momentum.score': 0 }), 'the plant grows');
});

test('helper drones: three silhouettes, every rule pose, a +N badge and pet-sitting', () => {
  const wanted = [...new Set([...Object.values(rules.drones.flags), ...rules.drones.poses.map((pose) => pose.id), 'pet_sit'])];
  assert.equal(Object.values(rules.drones.flags).length, 10, 'ten WIP flag poses');
  for (const pose of wanted) assert.ok(R.DRONE_POSES.includes(pose), `drone pose ${pose}`);
  const looks = new Set();
  for (const pose of wanted) {
    for (const variant of [0, 1, 2]) {
      const rows = R.droneRows(pose, variant, 0);
      assert.ok(rows.length > 0 && rows.every((row) => row.length === rows[0].length && /^[.#o]+$/.test(row)), `${pose}/${variant} is a bitmap`);
      looks.add(rows.join('\n'));
    }
  }
  assert.equal(looks.size, wanted.length * 3, 'every pose reads differently on every silhouette');
  assert.notEqual(R.droneRows('hover', 0, 0).join(), R.droneRows('hover', 0, 1).join(), 'drones animate');
  assert.deepEqual(R.droneRows('no_such_pose', 9, 0), R.droneRows('hover', 0, 0), 'unknown poses hover');

  const model = (values, decision = {}, options) => R.sceneModel({ values, decision }, options).drones;
  assert.deepEqual(model({}), { poses: [], extra: 0 }, 'no Agents plugin, no drones');
  assert.deepEqual(model({ 'agents.enrolled': 2, 'agents.online_count': 0 }, { drone: 'dock' }), { poses: ['dock'], extra: 0 });
  assert.deepEqual(model({ 'agents.online_count': 1 }, { drone: 'mail' }), { poses: ['mail'], extra: 0 });
  assert.deepEqual(model({ 'agents.online_count': 3 }, { drone: 'parcel' }).poses.length, 3);
  assert.deepEqual(model({ 'agents.online_count': 9 }, { drone: 'barrier' }), { poses: ['barrier', 'hover', 'hover'], extra: 6 });
  assert.deepEqual(model({ 'agents.online_count': 2, 'pet.state.away': true, 'agents.pet_sit_remaining': 0.4 }, { drone: 'hover' }).poses[0], 'pet_sit');
  assert.deepEqual(model({ 'agents.online_count': 2, 'pet.state.away': true, 'agents.pet_sit_remaining': 0 }, { drone: 'hover' }).poses[0], 'hover', 'the pet-sit budget is spent');
  assert.deepEqual(
    model({ 'agents.online_count': 5, 'agents.flag_stale': 1, 'agents.flag_mismatch': 2, 'agents.inbox_unacked': 4 }, { drone: 'cobweb' }, { rules }),
    { poses: ['cobweb', 'crossed_arrows', 'mail'], extra: 2 },
    'with the rules at hand the other drones show the next matching poses'
  );
  assert.deepEqual(model({ 'agents.online_count': 2 }, { drone: 'hover' }, { rules }).poses, ['hover', 'hover']);
  assert.deepEqual(model({ 'agents.online_count': 3 }, {}, { drones: ['clock', 'bogus', 'sparks'] }).poses, ['clock', 'sparks'], 'an explicit list is filtered');

  const none = count(scene({}).grid, INK);
  const three = count(scene({ 'agents.online_count': 3 }, { drone: 'hover' }).grid, INK);
  const many = count(scene({ 'agents.online_count': 12 }, { drone: 'hover' }).grid, INK);
  assert.ok(three > none && many > three, 'drones and the +N badge are drawn');
});

test('the collapsed badge icon follows tier and pose', () => {
  const icon = (decision) => {
    const ctx = mockCtx();
    const result = R.renderMiniIcon(ctx, pip, { decision });
    assert.deepEqual([ctx.canvas.width, ctx.canvas.height], [16, 16]);
    assert.deepEqual(colors(ctx), [INK, PAPER].sort());
    assert.deepEqual(forbidden(ctx), []);
    return result.state;
  };
  assert.equal(icon({}), 'idle');
  assert.equal(icon({ tier: 'glance', pose: 'hop' }), 'happy');
  assert.equal(icon({ tier: 'nudge', pose: 'poke' }), 'alert');
  assert.equal(icon({ tier: 'ambient', pose: 'sleep' }), 'sleep');
  assert.equal(icon({ tier: '__proto__', pose: 'toString' }), 'idle');
  const ctx = mockCtx();
  R.renderMiniIcon(ctx, pip, { decision: {} }, { scale: 2, halo: true });
  assert.deepEqual([ctx.canvas.width, ctx.canvas.height], [36, 36]);
  assert.ok(count(raster(ctx), null) > 0, 'the haloed header icon keeps a clear backdrop');
});

test('card markers are haloed 1-bit bitmaps', () => {
  const looks = new Set();
  for (const kind of R.MARKERS) {
    const ctx = mockCtx();
    const result = R.renderMarker(ctx, kind);
    assert.deepEqual(colors(ctx), [INK, PAPER].sort());
    assert.deepEqual([ctx.canvas.width, ctx.canvas.height], [result.width * result.scale, result.height * result.scale]);
    const grid = raster(ctx);
    assert.ok(count(grid, null) > 0 && count(grid, INK) > 0);
    looks.add(key(grid));
  }
  assert.deepEqual([...R.MARKERS].sort(), ['crate', 'rope', 'sprout']);
  assert.equal(looks.size, 3);
  assert.throws(() => R.renderMarker(mockCtx(), 'skull'), /marker/);
});

// ------------------------------------------------- overlay call shapes

test('the overlay may pass a canvas and one bundle instead of a context, character and state', () => {
  const canvasOf = (ctx) => ({ getContext: (kind) => (kind === '2d' ? ctx : null) });
  const values = { 'weather.condition': 'rain', 'board.global.pressure': 1, 'agents.online_count': 2 };
  const decision = { pose: 'hop', accessories: ['headphones'], drone: 'mail', tier: 'glance', template_key: 'pet.knock' };

  const direct = mockCtx();
  R.renderFrame(direct, pip, { decision, values, frame: 1 });
  const bundled = mockCtx();
  const result = R.renderHabitat(canvasOf(bundled), { character: pip, facts: values, decision, frame: 1, safeCopy: false, reducedMotion: false });
  assert.equal(key(raster(bundled)), key(raster(direct)), 'renderHabitat(canvas, bundle) is renderFrame(ctx, character, state)');
  assert.equal(result.model.crates, 6, 'facts is read as values');

  const video = mockCtx();
  const shown = R.renderVideoPipFrame(video, { width: 640, height: 360, character: pip, facts: values, decision, frame: 1, safeCopy: false, title: SECRET_TITLE, vars: { title: SECRET_TITLE } });
  assert.deepEqual([video.canvas.width, video.canvas.height], [320, 200], 'a bundle cannot resize the frame');
  assert.equal(shown.ticker, Copy.TEMPLATES['pet.safe.knock']);
  const plain = mockCtx();
  R.renderVideoPipFrame(plain, pip, { decision, values, frame: 1 });
  assert.equal(key(raster(video)), key(raster(plain)));

  const ghost = mockCtx();
  R.renderGhostFrame(canvasOf(ghost), { character: pip, decision, facts: { 'pet.state.stage': 'builder' }, frame: 1 });
  const expected = mockCtx();
  R.renderGhostFrame(expected, pip, { decision, stage: 'builder', frame: 1 });
  assert.equal(key(raster(ghost)), key(raster(expected)));

  for (const name of ['idle', 'happy', 'sleep', 'alert']) {
    assert.equal(R.renderMiniIcon(canvasOf(mockCtx()), pip, name).state, name, `a state name picks the ${name} icon`);
  }
  assert.equal(R.renderMiniIcon(mockCtx(), pip, '__proto__').state, 'idle');
  assert.throws(() => R.renderFrame({ getContext: () => null }, pip, {}), /canvas/);
  assert.throws(() => R.renderFrame(null, pip, {}), /canvas/);
});

// ------------------------------------------------------------- Video PiP

const SECRET_TITLE = 'Acquire Zebra Quux Holdings';
const SECRET_NAME = 'Jordan Vexley';
const sensitive = () => ({
  decision: { pose: 'poke', tier: 'nudge', mode: 'poke', action: 'knock', template_key: 'pet.knock', cta: ['open_oldest'], accessories: [], drone: 'hover' },
  values: { 'board.current.oldest_wip_days': 9, 'agents.online_count': 2, 'veil.active': false },
  safeCopy: false,
  vars: { title: SECRET_TITLE, days: 9, count: 4242 },
  title: SECRET_TITLE,
  task_id: 4242,
  task: { id: 4242, title: SECRET_TITLE, assignee: SECRET_NAME, url: '/task/4242' },
  targets: { stale: [4242], blocked: [777], ship: [31337] },
  copy: `Knock knock. “${SECRET_TITLE}” #4242 has been in progress 9 days.`,
  ticker: `${SECRET_NAME} owns #4242`,
  text: SECRET_TITLE,
  status: SECRET_TITLE,
  frame: 1,
  tick: 3
});

test('Video PiP is an opaque 320x200 Paper frame', () => {
  const ctx = mockCtx();
  const result = R.renderVideoPipFrame(ctx, pip, sensitive());
  assert.deepEqual([ctx.canvas.width, ctx.canvas.height], [320, 200]);
  assert.deepEqual([result.width, result.height], [320, 200]);
  assert.deepEqual(fills(ctx)[0], ['fillRect', PAPER, 0, 0, 320, 200], 'the first fill lays Paper over the whole frame');
  const grid = raster(ctx);
  assert.equal(count(grid, null), 0, 'no transparent pixel');
  assert.deepEqual(colors(ctx), [INK, PAPER].sort());
  assert.equal(ctx.calls.some((call) => call[0] === 'clearRect'), false);
  assert.deepEqual(forbidden(ctx), [], 'no text, image or path call ever reaches a video frame');
});

test('Video PiP never paints titles, names or IDs, whatever state it is handed', () => {
  const safeLines = new Set(Object.keys(Copy.TEMPLATES).filter((id) => id.startsWith('pet.safe.')).map((id) => Copy.TEMPLATES[id]));
  safeLines.add(Copy.renderCopy('no.such.key', true));

  const loud = mockCtx();
  const result = R.renderVideoPipFrame(loud, pip, sensitive());
  assert.equal(result.ticker, Copy.TEMPLATES['pet.safe.knock'], 'pet.knock is swapped for its fixed safe twin');
  assert.ok(safeLines.has(result.ticker));
  for (const leak of [SECRET_TITLE, 'Zebra', 'Quux', SECRET_NAME, 'Vexley', '4242', '777', '31337', '#']) {
    assert.ok(!result.ticker.includes(leak), `ticker leaks ${leak}`);
    assert.ok(!JSON.stringify(result).includes(leak), `result leaks ${leak}`);
  }
  assert.doesNotMatch(result.ticker, /\d/, 'a safe line carries no digit');

  // The pixels cannot depend on anything sensitive: scrub it and the frame is identical.
  const scrubbed = sensitive();
  for (const field of ['vars', 'title', 'task_id', 'task', 'targets', 'copy', 'ticker', 'text', 'status']) delete scrubbed[field];
  scrubbed.safeCopy = true;
  const quiet = mockCtx();
  R.renderVideoPipFrame(quiet, pip, scrubbed);
  assert.equal(key(raster(loud)), key(raster(quiet)));

  for (const template_key of Object.keys(Copy.TEMPLATES)) {
    const state = sensitive();
    state.decision.template_key = template_key;
    assert.ok(safeLines.has(R.renderVideoPipFrame(mockCtx(), pip, state).ticker), template_key);
    assert.ok(safeLines.has(R.statusTicker(state)), template_key);
  }
  for (const hostile of [SECRET_TITLE, '__proto__', 'constructor', 'pet.safe.__proto__', 42, null, { toString: () => 'pet.knock' }, [SECRET_TITLE]]) {
    const state = sensitive();
    state.decision.template_key = hostile;
    assert.equal(R.statusTicker(state), Copy.renderCopy('no.such.key', true), `hostile key ${String(hostile)} gets the neutral line`);
  }
  assert.equal(R.statusTicker(null), Copy.renderCopy('no.such.key', true));
});

test('the pixel font cannot draw a digit or a hash on a video frame', () => {
  const plain = R.tickerLines('Knock knock. A card has been in progress for days. Would a first step help?');
  assert.ok(plain.length >= 2 && plain.length <= 3 && plain.every((line) => line.length <= 38), 'wraps to the ticker band');
  assert.equal(plain.join(' '), 'KNOCK KNOCK. A CARD HAS BEEN IN PROGRESS FOR DAYS. WOULD A FIRST STEP HELP?');
  assert.deepEqual(R.tickerLines('Task #4242 <b>x</b> 9 days'), ['TASK X DAYS'], 'digits, hashes and markup characters are dropped, not drawn');
  assert.ok(R.tickerLines('word '.repeat(80)).length <= 3, 'never more than three lines');
});

// ------------------------------------------------------------------ ticker

function clock() {
  const timers = new Map();
  let next = 1;
  const listeners = {};
  const media = { matches: false, listeners: [], addEventListener(type, fn) { this.listeners.push(fn); }, removeEventListener(type, fn) { this.listeners = this.listeners.filter((item) => item !== fn); } };
  return {
    timers,
    media,
    document: {
      hidden: false,
      listeners,
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((item) => item !== fn); }
    },
    setTimeout(fn, ms) { timers.set(next, { fn, ms }); return next++; },
    clearTimeout(id) { timers.delete(id); },
    matchMedia() { return media; },
    run() { const [[id, timer]] = timers; timers.delete(id); timer.fn(); },
    emit(type) { (listeners[type] || []).forEach((fn) => fn({ type })); }
  };
}

test('the tick helper runs at 4 to 6 FPS and sleeps while the page is hidden', () => {
  const c = clock();
  const ticks = [];
  const ticker = R.createTicker({ ...c, fps: 60, onTick: (info) => ticks.push(info) });
  assert.equal(ticker.fps, 6);
  assert.equal(R.createTicker({ ...clock(), fps: 1 }).fps, 4);
  assert.equal(R.createTicker({ ...clock() }).fps, 5);
  assert.equal(R.createTicker({ ...clock(), fps: 'fast' }).fps, 5);

  ticker.start();
  assert.deepEqual(ticks, [{ tick: 0, elapsed: 0, still: false }], 'the first frame is immediate');
  assert.equal(c.timers.size, 1);
  assert.equal([...c.timers.values()][0].ms, 167);
  c.run();
  c.run();
  assert.deepEqual(ticks.map((info) => info.tick), [0, 1, 2]);
  assert.equal(ticks[2].elapsed, 334);
  assert.equal(c.timers.size, 1, 'one timer at a time');
  ticker.start();
  assert.equal(c.timers.size, 1, 'start is idempotent');

  c.document.hidden = true;
  c.emit('visibilitychange');
  assert.equal(c.timers.size, 0, 'hidden cancels the pending timer');
  c.document.hidden = false;
  c.emit('visibilitychange');
  assert.equal(c.timers.size, 1);
  assert.equal(ticks.length, 4, 'and coming back paints at once');

  ticker.stop();
  assert.equal(c.timers.size, 0);
  assert.deepEqual(c.document.listeners.visibilitychange, []);
  assert.deepEqual(c.media.listeners, []);
  assert.equal(ticker.running, false);
});

test('reduced motion snaps to the resting frame and schedules nothing', () => {
  const c = clock();
  c.media.matches = true;
  const ticks = [];
  const ticker = R.createTicker({ ...c, onTick: (info) => ticks.push(info) });
  ticker.start();
  assert.deepEqual(ticks, [{ tick: 0, elapsed: 0, still: true }]);
  assert.equal(c.timers.size, 0);
  ticker.refresh();
  assert.equal(ticks.length, 2, 'a state change can still repaint the still frame');
  assert.equal(c.timers.size, 0);

  c.media.matches = false;
  c.media.listeners.forEach((fn) => fn({ matches: false }));
  assert.equal(c.timers.size, 1, 'motion resumes when the preference is lifted');
  ticker.stop();

  assert.equal(R.poseFrame(pip, 'hop', 0), 0);
  assert.equal(R.poseFrame(pip, 'hop', 140), 1);
  assert.equal(R.poseFrame(pip, 'hop', 140 * 3), 0, 'frames loop on the pose clock');
  assert.equal(R.poseFrame(pip, 'hop', 99999, true), 0, 'still means the resting frame');
  assert.equal(R.poseFrame(pip, 'no_such_pose', 500), 0);
});

// ------------------------------------------------------------ DOM double

const tokens = (selector) => selector.match(/[#.]?[\w-]+|\[[\w-]+\]/g) || [];

class FakeElement {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.className = '';
    this.id = '';
    this.style = {};
    this.listeners = {};
    this.hidden = false;
    this.textContent = '';
    this.rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'id') this.id = String(value);
  }
  getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; }
  hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
  removeAttribute(name) { delete this.attributes[name]; }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    assert.ok(index >= 0, 'removeChild of a non-child');
    this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  contains(node) {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((item) => item !== fn); }
  emit(type, init = {}) {
    const event = { type, target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...init };
    (this.listeners[type] || []).slice().forEach((fn) => fn(event));
    return event;
  }
  getBoundingClientRect() { return this.rect; }
  matches(selector) {
    return selector.split(',').some((part) => tokens(part.trim()).every((token) => {
      if (token[0] === '#') return this.id === token.slice(1);
      if (token[0] === '.') return this.className.split(/\s+/).includes(token.slice(1));
      if (token[0] === '[') return this.hasAttribute(token.slice(1, -1));
      return this.tagName === token.toUpperCase();
    }));
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => node.children.forEach((child) => { if (child.matches(selector)) out.push(child); walk(child); });
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getContext() { return (this.ctx ||= mockCtx()); }
  setPointerCapture() {}
  releasePointerCapture() {}
  focus() {}
  listenerCount() { return Object.values(this.listeners).reduce((sum, list) => sum + list.length, 0); }
}

function place(element, left, top, width, height) {
  element.rect = { left, top, width, height, right: left + width, bottom: top + height };
  return element;
}

// A Kanboard-shaped page: #board with column headers and task cards.
function page({ cards = [], headers = [], width = 1200, height = 800, board = true } = {}) {
  const doc = { hidden: false, listeners: {} };
  doc.createElement = (tag) => new FakeElement(tag, doc);
  doc.body = new FakeElement('body', doc);
  doc.documentElement = { clientWidth: width, clientHeight: height };
  doc.querySelectorAll = (selector) => doc.body.querySelectorAll(selector);
  doc.querySelector = (selector) => doc.body.querySelector(selector);
  doc.getElementById = (id) => doc.body.querySelector('#' + id);
  doc.addEventListener = (type, fn) => { (doc.listeners[type] ||= []).push(fn); };
  doc.removeEventListener = (type, fn) => { doc.listeners[type] = (doc.listeners[type] || []).filter((item) => item !== fn); };
  const observers = [];
  const frames = [];
  const win = {
    innerWidth: width,
    innerHeight: height,
    listeners: {},
    observers,
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((item) => item !== fn); },
    emit(type) { (this.listeners[type] || []).slice().forEach((fn) => fn({ type })); },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame(fn) { frames.push(fn); return frames.length; },
    cancelAnimationFrame() {},
    flush() { frames.splice(0).forEach((fn) => fn()); },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; this.target = null; observers.push(this); }
      observe(target) { this.target = target; }
      disconnect() { this.target = null; }
    }
  };
  const boardEl = doc.createElement('table');
  if (board) {
    boardEl.setAttribute('id', 'board');
    doc.body.appendChild(boardEl);
  }
  const els = {};
  headers.forEach((header) => {
    const el = place(doc.createElement('th'), header.left, header.top, header.width, header.height ?? 36);
    el.setAttribute('class', `board-column-header board-column-header-${header.id}`);
    el.setAttribute('data-column-id', header.id);
    boardEl.appendChild(el);
    els['header:' + header.id] = el;
  });
  cards.forEach((card, index) => {
    const el = place(doc.createElement('div'), card.left, card.top, card.width, card.height ?? 80);
    el.setAttribute('class', 'task-board draggable-item color-yellow');
    if (card.id !== undefined) el.setAttribute('data-task-id', card.id);
    if (card.column !== undefined) el.setAttribute('data-column-id', card.column);
    boardEl.appendChild(el);
    els['card:' + (card.id ?? index)] = el;
  });
  const listeners = () => Object.values(win.listeners).concat(Object.values(doc.listeners)).reduce((sum, list) => sum + list.length, 0);
  return { doc, win, els, boardEl, listeners };
}

const BOARD = {
  headers: [
    { id: 1, left: 20, top: 100, width: 280 },
    { id: 2, left: 320, top: 100, width: 280 },
    { id: 3, left: 620, top: 100, width: 40 }
  ],
  cards: [
    { id: 11, column: 1, left: 20, top: 160, width: 280 },
    { id: 12, column: 2, left: 320, top: 160, width: 280 },
    { id: 13, column: 2, left: 320, top: 260, width: 280 },
    { id: 14, column: 3, left: 620, top: 160, width: 40 },
    { id: 15, column: 1, left: 20, top: 900, width: 280 },
    { id: 16, column: 2, left: 1180, top: 400, width: 280 }
  ]
};
const ids = (perches) => perches.map((perch) => perch.id);

// ------------------------------------------------------------------ ghost

test('scanPerches keeps visible cards and headers wider than 60 px, plus the floor', () => {
  const { doc, win, els } = page(BOARD);
  const perches = G.scanPerches(doc, win);
  assert.deepEqual(ids(perches), ['header:1', 'header:2', 'card:11', 'card:12', 'card:13', 'floor'], 'narrow, below-the-fold and clipped perches are dropped');
  const card = perches.find((perch) => perch.id === 'card:12');
  assert.deepEqual({ kind: card.kind, taskId: card.taskId, columnId: card.columnId, left: card.left, right: card.right, top: card.top, bottom: card.bottom, width: card.width }, { kind: 'card', taskId: '12', columnId: '2', left: 320, right: 600, top: 160, bottom: 240, width: 280 });
  assert.equal(card.el, els['card:12']);
  assert.deepEqual(perches.at(-1), { kind: 'floor', id: 'floor', taskId: null, columnId: null, left: 0, right: 1200, top: 800, bottom: 800, width: 1200, el: null });

  place(els['card:16'], 1100, 400, 280, 80);
  assert.ok(ids(G.scanPerches(doc, win)).includes('card:16'), 'a card clipped to 100 px still counts');
  place(els['card:16'], 1140, 400, 280, 80);
  assert.ok(!ids(G.scanPerches(doc, win)).includes('card:16'), 'exactly 60 px is not wider than 60 px');
  assert.ok(!ids(G.scanPerches(doc, win, { minWidth: 300 })).includes('card:11'));
});

test('scanPerches falls back to cards without task ids and ignores hostile ids', () => {
  const { doc, win } = page({ cards: [{ left: 10, top: 50, width: 200 }, { left: 300, top: 50, width: 200 }] });
  const perches = G.scanPerches(doc, win);
  assert.deepEqual(ids(perches), ['card@0', 'card@1', 'floor']);
  assert.equal(perches[0].taskId, null);

  const odd = page({ cards: [{ id: '7" onload="x', left: 10, top: 50, width: 200 }, { id: 8, left: 300, top: 50, width: 200 }] });
  const scanned = G.scanPerches(odd.doc, odd.win);
  assert.deepEqual(scanned.map((perch) => perch.taskId), [null, '8', null], 'only a whole-number id is trusted');
});

test('an empty or non-board page yields the floor and never throws', () => {
  const empty = page({ board: false });
  assert.deepEqual(ids(G.scanPerches(empty.doc, empty.win)), ['floor']);
  assert.deepEqual(ids(G.scanPerches({}, {})), ['floor'], 'a document without selectors still has a floor');
  assert.deepEqual(ids(G.scanPerches(null, null)), ['floor']);
  const choice = G.chooseTarget(G.scanPerches(empty.doc, empty.win), 'perch_card', { safeCopy: false, targets: { stale: [1] } });
  assert.equal(choice.perch.id, 'floor');
  assert.equal(choice.targeted, false);
  assert.equal(G.chooseTarget([], 'stay', {}).perch.id, 'floor', 'even an empty perch list resolves');
});

test('chooseTarget perches on the real task card only when copy is not safe', () => {
  const { doc, win } = page(BOARD);
  const perches = G.scanPerches(doc, win);
  const pick = (intent, context) => {
    const choice = G.chooseTarget(perches, intent, context);
    return [choice.perch.id, choice.targeted];
  };
  const targets = { stale: [13], blocked: [12], ship: [11] };
  assert.deepEqual(pick('perch_card', { safeCopy: false, targets }), ['card:13', true]);
  assert.deepEqual(pick('perch_stale', { safeCopy: false, targets }), ['card:13', true], 'alias');
  assert.deepEqual(pick('inspect_blocked', { safeCopy: false, targets }), ['card:12', true]);
  assert.deepEqual(pick('carry_parcel', { safeCopy: false, targets }), ['card:11', true]);
  assert.deepEqual(pick('deliver_parcel', { safeCopy: false, targets }), ['card:11', true], 'alias');
  assert.deepEqual(pick('perch_card', { safeCopy: false, targets: { stale: 12 } }), ['card:12', true], 'a single id works');
  assert.deepEqual(pick('perch_card', { safeCopy: false, targets: { stale: ['13'] } }), ['card:13', true], 'string ids match');
  assert.deepEqual(pick('perch_card', { safeCopy: false, targets: { stale: [15, 12] } }), ['card:12', true], 'the first visible target wins');
  assert.deepEqual(pick('perch_card', { safeCopy: false, targets: { ...targets, perch: [11] } }), ['card:11', true], 'an explicit perch outranks the stale card');
  assert.deepEqual(pick('perch_card', { safeCopy: false, targets: { ship: [11], blocked: [12] } }), ['header:1', false], 'a card intent never borrows another intent\'s target');

  for (const safeCopy of [true, undefined, null, 'false', 0]) {
    for (const intent of ['perch_card', 'inspect_blocked', 'carry_parcel', 'patrol_column', 'stay']) {
      const choice = G.chooseTarget(perches, intent, { safeCopy, targets, current: 'card:13' });
      assert.notEqual(choice.perch.kind, 'card', `${intent} under safeCopy ${String(safeCopy)}`);
      assert.equal(choice.targeted, false);
    }
  }

  assert.deepEqual(pick('perch_card', { safeCopy: false, targets: { stale: [15] } }), ['header:1', false], 'an off-screen target patrols a header');
  assert.deepEqual(pick('inspect_blocked', { safeCopy: false, targets: {} }), ['header:1', false]);
  assert.deepEqual(pick('patrol_column', { safeCopy: false, targets: { column: 2 } }), ['header:2', true]);
  assert.deepEqual(pick('patrol_wip', { safeCopy: false, targets: { column: 3 } }), ['header:1', false], 'a hidden column falls back');
  assert.deepEqual(pick('stay', { safeCopy: false, targets, current: 'card:12' }), ['card:12', false], 'stay keeps a visible perch');
  assert.deepEqual(pick('stay', { safeCopy: false, targets, current: 'card:99' }), ['header:1', false]);
  assert.deepEqual(pick('patrol_column', { safeCopy: true, current: 'header:2' }), ['header:2', false], 'a safe patrol keeps its header');
  assert.deepEqual(pick('moonwalk', { safeCopy: false, targets, current: 'card:12' }), ['card:12', false], 'an unknown intent stays');
  const noHeaders = perches.filter((perch) => perch.kind !== 'header');
  assert.equal(G.chooseTarget(noHeaders, 'perch_card', { safeCopy: true, targets }).perch.id, 'floor', 'no header leaves the viewport floor');

  assert.equal(G.behaviorOf('perch_stale'), 'perch_card');
  assert.equal(G.behaviorOf('patrol_wip'), 'patrol_column');
  assert.equal(G.behaviorOf('deliver_parcel'), 'carry_parcel');
  assert.equal(G.behaviorOf('__proto__'), 'stay');
  for (const behavior of rules.surfaces.ghost_behaviors) assert.equal(G.behaviorOf(behavior), behavior);
});

test('resolvePoint maps waypoints across the perch and drops anything out of bounds to the floor', () => {
  const view = { width: 1200, height: 800 };
  const perch = { kind: 'card', id: 'card:1', left: 100, right: 500, top: 200, bottom: 300, width: 400 };
  assert.deepEqual(G.resolvePoint(perch, [0.5, 0], view), { x: 300, y: 200, floor: false });
  assert.deepEqual(G.resolvePoint(perch, [0.25, 0.3], view), { x: 200, y: 230, floor: false }, 'y runs from the top edge down');
  assert.deepEqual(G.resolvePoint(perch, [0, 0], view, { half: 26 }), { x: 126, y: 200, floor: false }, 'the sprite stays on the perch');
  assert.deepEqual(G.resolvePoint(perch, [1, 1], view, { half: 26 }), { x: 474, y: 300, floor: false });
  assert.deepEqual(G.resolvePoint(perch, [7, -3], view), { x: 500, y: 200, floor: false }, 'waypoints clamp to [0, 1]');
  assert.deepEqual(G.resolvePoint(perch, ['x', NaN], view), { x: 300, y: 200, floor: false }, 'junk waypoints centre');
  assert.deepEqual(G.resolvePoint(perch, null, view), { x: 300, y: 200, floor: false });

  assert.deepEqual(G.resolvePoint({ ...perch, top: 5000, bottom: 5100 }, [0.5, 0], view), { x: 300, y: 800, floor: true });
  assert.deepEqual(G.resolvePoint({ ...perch, top: -400, bottom: -300 }, [0.5, 0], view), { x: 300, y: 800, floor: true });
  assert.deepEqual(G.resolvePoint({ ...perch, left: 9000, right: 9400 }, [0.5, 0], view, { half: 26 }), { x: 1174, y: 800, floor: true }, 'x clamps inside the viewport');
  assert.deepEqual(G.resolvePoint({ ...perch, left: -900, right: -500 }, [0.5, 0], view, { half: 26 }), { x: 26, y: 800, floor: true });
  assert.deepEqual(G.resolvePoint({ left: NaN, right: NaN, top: NaN, bottom: NaN, width: NaN }, [0.5, 0], view, { half: 26 }), { x: 600, y: 800, floor: true });
  assert.deepEqual(G.resolvePoint(null, [0.5, 0], view), { x: 600, y: 800, floor: true });
});

test('pickPath reads the ghost pack: matching conditional paths first, else the default', () => {
  const every = [0, 1].flatMap((axis) => ghostPack.entries.flatMap((entry) => entry.waypoints.map((point) => point[axis])));
  assert.ok(every.every((value) => value >= 0 && value <= 1), 'pack waypoints are normalized');
  const paths = ghostPack.entries;
  assert.deepEqual(G.pickPath(paths, 'perch_card', {}, E, 0), [[0.5, 0]], 'default');
  assert.deepEqual(
    G.pickPath(paths, 'perch_card', { 'board.current.has_stale_target': true, 'board.current.oldest_wip_days': 4 }, E, 0),
    paths.find((entry) => entry.id === 'ghost.perch_card.knock_stale').waypoints
  );
  const both = { 'board.current.has_stale_target': true, 'board.current.oldest_wip_days': 9 };
  assert.notDeepEqual(G.pickPath(paths, 'perch_card', both, E, 0), G.pickPath(paths, 'perch_card', both, E, 1), 'matching paths take turns');
  assert.deepEqual(G.pickPath(paths, 'patrol_column', {}, null, 0), [[0.15, 0], [0.85, 0]], 'without an engine only unconditional paths are used');
  assert.deepEqual(G.pickPath(paths, 'no_such_behavior', {}, E, 0), [[0.5, 0]]);
  assert.deepEqual(G.pickPath(null, 'stay', {}, E, 0), [[0.5, 0]]);
  assert.deepEqual(G.pickPath([{ behavior: 'stay', when: true, waypoints: 'nope' }], 'stay', {}, E, 0), [[0.5, 0]]);
});

function walker(setup, options = {}) {
  const actions = [];
  const w = G.create({ document: setup.doc, window: setup.win, renderer: R, engine: E, character: pip, paths: ghostPack.entries, autoTick: false, reducedMotion: true, onAction: (name) => actions.push(name), ...options });
  return { w, actions };
}
const KNOCK = { decision: { ghost: 'perch_card', pose: 'poke', accessories: ['headphones'], tier: 'nudge' }, values: { 'pet.state.stage': 'courier' }, safeCopy: false, targets: { stale: [13], blocked: [12], ship: [11] } };
const layerOf = (setup) => setup.doc.body.querySelector('.pip-ghost-layer');

test('the walker stands on the stale card, marks cards, and cleans up on leave', () => {
  const setup = page(BOARD);
  const { w } = walker(setup);
  w.update(KNOCK);
  assert.equal(layerOf(setup), null, 'nothing is built before Ghost mode starts');
  w.enter();
  w.step();

  const layer = layerOf(setup);
  assert.ok(layer, 'the layer mounts');
  assert.equal(layer.getAttribute('aria-hidden'), null, 'the layer holds a real control');
  let state = w.state();
  assert.equal(state.active, true);
  assert.equal(state.perch, 'card:13');
  assert.equal(state.y, 260, 'feet on the card top');
  assert.ok(state.x >= 320 + 26 && state.x <= 600 - 26, 'inside the card');

  const sprite = layer.querySelector('.pip-ghost-sprite');
  assert.equal(sprite.tagName, 'BUTTON');
  assert.match(sprite.getAttribute('aria-label'), /Pip/);
  const canvas = sprite.querySelector('canvas');
  assert.deepEqual([canvas.ctx.canvas.width, canvas.ctx.canvas.height], [52, 44]);
  assert.deepEqual(colors(canvas.ctx), [INK, PAPER].sort());
  assert.match(sprite.style.transform, /^translate\(-?\d+px, -?\d+px\)$/);

  const markers = layer.querySelectorAll('.pip-marker');
  assert.deepEqual(markers.map((marker) => marker.className).sort(), ['pip-marker pip-marker--crate', 'pip-marker pip-marker--rope', 'pip-marker pip-marker--sprout']);
  assert.ok(markers.every((marker) => marker.getAttribute('aria-hidden') === 'true' && /^translate\(/.test(marker.style.transform)));
  assert.equal(state.markers, 3);
  const pill = layer.querySelector('.pip-ghost-pill');
  assert.deepEqual(pill.children.map((child) => child.textContent), ['Ghost', 'Pat', 'Frame']);
  assert.equal(setup.boardEl.querySelectorAll('.pip-marker').length, 0, 'Kanboard cards are never mutated');
  assert.equal(setup.win.observers.length, 1);
  assert.equal(setup.win.observers[0].target, setup.boardEl, 'board mutations are watched');
  assert.ok(setup.listeners() >= 2, 'scroll and resize are watched');

  w.leave();
  assert.equal(layerOf(setup), null);
  assert.equal(setup.doc.body.querySelectorAll('.pip-marker').length, 0);
  assert.equal(setup.listeners(), 0, 'every window and document listener is removed');
  assert.equal(setup.win.observers[0].target, null, 'the observer disconnects');
  assert.equal(sprite.listenerCount(), 0);
  assert.equal(w.state().active, false);
  assert.doesNotThrow(() => { w.leave(); w.step(); }, 'leaving twice is harmless');

  w.enter();
  assert.equal(setup.doc.body.querySelectorAll('.pip-ghost-layer').length, 1, 'and Ghost mode can start again');
  w.enter();
  assert.equal(setup.doc.body.querySelectorAll('.pip-ghost-layer').length, 1, 'entering twice mounts once');
  w.leave();
});

test('safe copy takes Pip off the card and clears every card marker', () => {
  const setup = page(BOARD);
  const { w } = walker(setup);
  w.update(KNOCK);
  w.enter();
  w.step();
  assert.equal(w.state().perch, 'card:13');
  for (const safeCopy of [true, undefined]) {
    w.update({ ...KNOCK, safeCopy });
    w.step();
    assert.equal(w.state().perch, 'header:1', `safeCopy ${safeCopy}`);
    assert.equal(w.state().markers, 0);
    assert.equal(layerOf(setup).querySelectorAll('.pip-marker').length, 0);
  }
  w.update(KNOCK);
  w.step();
  assert.equal(w.state().perch, 'card:13', 'and returns once copy is authorized again');
  assert.equal(w.state().markers, 3);
  w.leave();
});

test('the walker follows scroll, resize and board mutations', () => {
  const setup = page(BOARD);
  const { w } = walker(setup);
  w.update(KNOCK);
  w.enter();
  w.step();
  place(setup.els['card:13'], 320, 420, 280, 80);
  setup.win.emit('scroll');
  setup.win.flush();
  assert.equal(w.state().y, 420, 'scroll moves Pip with its card before the next tick');

  place(setup.els['card:13'], 320, 2000, 280, 80);
  setup.win.observers[0].fn([{ target: setup.boardEl }]);
  setup.win.flush();
  w.step();
  assert.equal(w.state().perch, 'header:1', 'a card that left the viewport is abandoned');
  assert.equal(w.state().markers, 2);

  setup.win.innerWidth = 250;
  setup.win.innerHeight = 500;
  setup.win.emit('resize');
  setup.win.flush();
  w.step();
  assert.equal(w.state().perch, 'header:1');
  assert.ok(w.state().x <= 250, 'resize re-measures');
  w.leave();
});

test('jumps take the rule frame count, walk the pack waypoints, and a vanished target lands on the floor', () => {
  const setup = page(BOARD);
  const { w } = walker(setup, { reducedMotion: false, rules });
  w.update({ ...KNOCK, values: { 'board.current.has_stale_target': true, 'board.current.oldest_wip_days': 4 } });
  w.enter();
  w.step();
  assert.equal(w.state().jumping, true);
  assert.equal(w.state().pose, 'hop');
  let steps = 1;
  while (w.state().jumping && steps < 40) { w.step(); steps++; }
  assert.equal(steps, rules.surfaces.jump_frames + 1, 'jump_frames from the rules');
  assert.equal(w.state().perch, 'card:13');
  assert.equal(w.state().y, 260);

  const xs = new Set();
  let walked = false;
  for (let i = 0; i < 120; i++) { w.step(); xs.add(w.state().x); walked = walked || w.state().pose === 'walk'; }
  assert.ok(xs.size > 3 && walked, 'Pip walks its waypoints');
  assert.ok([...xs].every((x) => x >= 320 + 26 && x <= 600 - 26), 'and never leaves the card');

  w.update({ ...KNOCK, targets: { stale: [11] } });
  w.step();
  assert.equal(w.state().jumping, true);
  place(setup.els['card:11'], 20, 160, 0, 0);
  setup.win.emit('scroll');
  setup.win.flush();
  for (let i = 0; i < 20 && w.state().jumping; i++) w.step();
  assert.equal(w.state().perch, 'floor');
  assert.equal(w.state().y, 800, 'the viewport floor');
  w.leave();
});

test('Pip can be picked up, held still, and dropped onto any card', () => {
  const setup = page(BOARD);
  const { w, actions } = walker(setup, { reducedMotion: false });
  w.update(KNOCK);
  w.enter();
  for (let i = 0; i < 12; i++) w.step();
  assert.equal(w.state().perch, 'card:13');
  const sprite = layerOf(setup).querySelector('.pip-ghost-sprite');

  sprite.emit('pointerdown', { pointerId: 1, button: 0, clientX: 400, clientY: 250 });
  sprite.emit('pointermove', { pointerId: 1, clientX: 150, clientY: 150 });
  assert.equal(w.state().held, true);
  assert.equal(w.state().pose, 'worry');
  const before = w.state();
  for (let i = 0; i < 5; i++) w.step();
  assert.deepEqual([w.state().x, w.state().y], [before.x, before.y], 'held means still');
  sprite.emit('pointermove', { pointerId: 1, clientX: 160, clientY: 190 });
  sprite.emit('pointerup', { pointerId: 1, clientX: 160, clientY: 190 });
  sprite.emit('click', {});
  assert.equal(w.state().held, false);
  assert.equal(w.state().perch, 'card:11', 'dropped on the card under the pointer');
  assert.equal(w.state().y, 160);
  assert.equal(w.state().pinned, 'card:11');
  assert.deepEqual(actions, [], 'a drag is not a pat');
  for (let i = 0; i < 6; i++) w.step();
  assert.equal(w.state().perch, 'card:11', 'the drop outranks the stale target while pinned');

  sprite.emit('pointerdown', { pointerId: 2, button: 0, clientX: 160, clientY: 150 });
  sprite.emit('pointerup', { pointerId: 2, clientX: 160, clientY: 150 });
  sprite.emit('click', {});
  assert.deepEqual(actions, ['pat'], 'a press without a drag pats');

  sprite.emit('pointerdown', { pointerId: 3, button: 0, clientX: 160, clientY: 150 });
  sprite.emit('pointermove', { pointerId: 3, clientX: 900, clientY: 500 });
  sprite.emit('pointerup', { pointerId: 3, clientX: 900, clientY: 500 });
  assert.equal(w.state().perch, 'floor', 'dropped over nothing falls to the floor');
  assert.equal(w.state().y, 800);

  sprite.emit('pointerenter', {});
  assert.equal(w.state().paused, true);
  const still = w.state();
  for (let i = 0; i < 6; i++) w.step();
  assert.deepEqual([w.state().x, w.state().y], [still.x, still.y], 'hover pauses the walk');
  sprite.emit('pointerleave', {});
  assert.equal(w.state().paused, false);
  w.leave();
});

test('arrow keys nudge Pip along a perch and hop it between perches', () => {
  const setup = page(BOARD);
  const { w, actions } = walker(setup);
  w.update(KNOCK);
  w.enter();
  w.step();
  const sprite = layerOf(setup).querySelector('.pip-ghost-sprite');
  const press = (keyName) => sprite.emit('keydown', { key: keyName });
  const start = w.state();
  assert.equal(start.perch, 'card:13');

  assert.equal(press('ArrowRight').defaultPrevented, true);
  assert.equal(w.state().x, start.x + 16);
  assert.equal(w.state().pinned, 'card:13', 'a nudge pins Pip where the keyboard put it');
  press('ArrowLeft');
  assert.equal(w.state().x, start.x);
  press('ArrowUp');
  assert.equal(w.state().perch, 'card:12', 'up hops to the perch above');
  press('ArrowUp');
  assert.equal(w.state().perch, 'header:2');
  press('ArrowUp');
  assert.equal(w.state().perch, 'header:2', 'nothing above the header');
  press('ArrowDown');
  press('ArrowDown');
  press('ArrowDown');
  assert.equal(w.state().perch, 'floor', 'down ends on the floor');
  press('ArrowUp');
  assert.equal(w.state().perch, 'card:13');
  for (let i = 0; i < 30; i++) press('ArrowLeft');
  assert.equal(w.state().perch, 'card:11', 'walking off the left edge hops to the next column');
  w.step();
  assert.equal(w.state().perch, 'card:11');

  assert.equal(press('Escape').defaultPrevented, true);
  assert.equal(w.state().pinned, null, 'Escape hands Pip back to the rules');
  w.step();
  assert.equal(w.state().perch, 'card:13');
  assert.equal(press('a').defaultPrevented, false, 'other keys pass through');

  sprite.emit('focus', {});
  assert.equal(w.state().paused, true, 'focus pauses the walk');
  sprite.emit('blur', {});
  const pat = layerOf(setup).querySelector('.pip-ghost-pill').children[1];
  const frame = layerOf(setup).querySelector('.pip-ghost-pill').children[2];
  pat.emit('click', {});
  frame.emit('click', {});
  assert.deepEqual(actions, ['pat', 'frame']);
  w.leave();
});

test('a page with no board, no renderer and no state still hosts a calm ghost', () => {
  const setup = page({ board: false });
  const w = G.create({ document: setup.doc, window: setup.win, autoTick: false });
  assert.doesNotThrow(() => { w.enter(); w.step(); w.update(null); w.step(); w.update({ decision: { ghost: 'carry_parcel' }, safeCopy: false, targets: { ship: ['x', {}, -1] } }); w.step(); });
  assert.equal(w.state().perch, 'floor');
  assert.equal(w.state().y, 800);
  assert.equal(w.state().markers, 0);
  assert.equal(setup.win.observers.length, 0, 'nothing to observe');
  w.leave();
  assert.equal(setup.listeners(), 0);
  assert.equal(layerOf(setup), null);
  assert.doesNotThrow(() => G.create({}).step(), 'no document at all');
});

test('PipGhost.mount, update and unmount drive one shared walker for the overlay', () => {
  const setup = page(BOARD);
  const calls = [];
  const payload = {
    document: setup.doc,
    window: setup.win,
    renderer: R,
    engine: E,
    autoTick: false,
    character: pip,
    paths: ghostPack.entries,
    facts: { 'pet.state.stage': 'courier' },
    decision: KNOCK.decision,
    safeCopy: false,
    reducedMotion: true,
    targets: KNOCK.targets,
    onInteract: (action) => calls.push(['interact', action]),
    onExit: () => calls.push(['exit'])
  };
  assert.equal(G.update(payload), null, 'update before mount is a no-op');
  const w = G.mount(payload);
  assert.equal(setup.doc.body.querySelectorAll('.pip-ghost-layer').length, 1);
  w.step();
  assert.equal(w.state().perch, 'card:13');
  assert.equal(G.mount(payload), w, 'mounting twice keeps the one walker');
  assert.equal(setup.doc.body.querySelectorAll('.pip-ghost-layer').length, 1);

  G.update({ character: pip, facts: payload.facts, decision: KNOCK.decision, safeCopy: true, reducedMotion: true });
  w.step();
  assert.equal(w.state().perch, 'header:1', 'an update without targets or with safe copy leaves the card');
  assert.equal(w.state().markers, 0);

  const pill = layerOf(setup).querySelector('.pip-ghost-pill');
  pill.children[1].emit('click', {});
  pill.children[2].emit('click', {});
  assert.deepEqual(calls, [['interact', 'pat'], ['exit']], 'Pat and Frame reach the overlay callbacks');

  G.unmount();
  assert.equal(layerOf(setup), null);
  assert.equal(setup.listeners(), 0);
  assert.doesNotThrow(() => { G.unmount(); G.update(payload); G.mount(null); G.unmount(); });

  const bare = page(BOARD);
  const quiet = G.mount({ document: bare.doc, window: bare.win, autoTick: false, reducedMotion: true, character: pip, facts: {}, decision: { ghost: 'perch_card' }, safeCopy: false, payload: { stale_target: { task_id: 12, title: 'x' } } });
  quiet.step();
  assert.equal(quiet.state().perch, 'card:12', 'the server payload stale target is honoured when no targets are passed');
  G.update({ decision: { ghost: 'perch_card' }, safeCopy: true, payload: { stale_target: { task_id: 12 } } });
  quiet.step();
  assert.equal(quiet.state().perch, 'header:1');
  G.unmount();
});

// --------------------------------------------------------------------- CSS

test('pip.css is strict 1-bit Beige Factory: two colours, hard edges, CSP-clean', () => {
  const css = read(CSS_PATH).replace(/\/\*[\s\S]*?\*\//g, '');
  const hex = [...new Set(css.match(/#[0-9a-fA-F]{3,8}\b(?![\w-])/g) || [])].filter((value) => /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value) && !/^#pip/.test(value));
  assert.deepEqual(hex.sort(), [INK, PAPER].sort(), 'only Paper and Ink');
  assert.doesNotMatch(css, /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix|color)\s*\(/, 'no computed colours');
  assert.doesNotMatch(css, /gradient\s*\(/, 'no gradients');
  assert.doesNotMatch(css, /\bblur\s*\(|backdrop-filter|text-shadow|\bfilter\s*:|\bopacity\s*:\s*0?\.\d|mix-blend-mode/, 'no soft effects');
  assert.doesNotMatch(css, /url\s*\(|@import|@font-face|expression\s*\(|javascript:|(?<![\w-])behavior\s*:/, 'no external or active content');
  assert.doesNotMatch(css, /border-radius\s*:\s*(?!0\b)\S/, 'square corners');
  assert.doesNotMatch(css, /(?<![\w-])(?:white|black|gray|grey|red|blue|green|beige|ivory|silver)(?![\w-])/, 'no named colours');
  assert.doesNotMatch(css, /prefers-color-scheme|\binvert\b|pip-ink-mode|data-ink/, 'no Ink-inversion, by toggle or by theme');

  for (const [, value] of css.matchAll(/box-shadow\s*:\s*([^;}]+)/g)) {
    for (const shadow of value.split(',')) {
      const lengths = shadow.trim().match(/-?\d*\.?\d+(?:px)?(?=\s|$)|\bvar\(--pip-px\)/g) || [];
      if (shadow.trim() === 'none') continue;
      assert.ok(lengths.length >= 2, `shadow has offsets: ${shadow}`);
      if (lengths.length >= 3) assert.match(lengths[2], /^0(?:px)?$/, `no blur radius: ${shadow}`);
    }
  }

  assert.match(css, /--pip-paper\s*:\s*#ECE6D8/);
  assert.match(css, /--pip-ink\s*:\s*#1B1A17/);
  assert.match(css, /image-rendering\s*:\s*pixelated/);
  assert.match(css, /#pip-root\s*\{[^}]*z-index\s*:\s*950/);
  for (const view of ['paper', 'ghost', 'collapsed']) assert.ok(css.includes(`[data-view="${view}"]`), `data-view ${view}`);
  for (const action of ['paper', 'ghost', 'collapse', 'popout', 'doc-pip', 'video-pip', 'studio']) assert.ok(css.includes(`[data-pip-action="${action}"]`), `titlebar control ${action}`);
  for (const cta of ['open', 'split', 'snooze', 'praise', 'bosun-inbox']) assert.ok(css.includes(`[data-pip-cta="${cta}"]`), `call to action ${cta}`);
  for (const selector of ['.pip-titlebar', '.pip-bubble', '.pip-nudge', '.pip-badge', '.pip-badge__streak', '.pip-header-status', '.pip-studio', '.pip-popout', '.pip-ghost-layer', '.pip-ghost-sprite', '.pip-ghost-pill', '.pip-marker--sprout', '.pip-marker--crate', '.pip-marker--rope', ':focus-visible']) {
    assert.ok(css.includes(selector), selector);
  }

  // The markup the overlay, the Studio page and the header templates really emit.
  // (.pip-window--paper is the base .pip-window look and needs no rule of its own.)
  const live = ['pip-root', 'pip-root--popout', 'pip-window', 'pip-window--popout', 'pip-window--dragging', 'pip-window-body',
    'pip-titlebar-left', 'pip-titlebar-right', 'pip-title-name', 'pip-badge--stage', 'pip-badge--streak', 'pip-badge--veil', 'pip-bosun-lantern', 'pip-bosun-lantern--lit',
    'pip-habitat-wrap', 'pip-habitat-canvas', 'pip-wip-strip', 'pip-bars', 'pip-bar-row', 'pip-bar-label', 'pip-bar-track', 'pip-bar-fill', 'pip-bar-value',
    'pip-speech-wrap', 'pip-speech', 'pip-cta-bar', 'pip-cta-btn', 'pip-notice', 'pip-toolbar', 'pip-tool-btn', 'pip-tool-btn--primary',
    'pip-collapsed-pill', 'pip-mini-icon', 'pip-pill-streak', 'pip-pill-lantern', 'pip-detached-pill', 'pip-ghost-fallback', 'pip-ghost-exit',
    'pip-video-pip-canvas', 'pip-video-pip-el', 'pip-doc-pip-body', 'pip-doc-pip-host', 'pip-popout-body', 'pip-popout-shell',
    'pip-header-status--alert', 'pip-header-status-icon', 'pip-header-status-streak', 'pip-header-status-lantern', 'pip-dropdown-item',
    'pip-studio-header', 'pip-studio-title', 'pip-studio-actions', 'pip-studio-notice', 'pip-studio-grid', 'pip-studio-stage', 'pip-studio-speech', 'pip-studio-trace-line',
    'pip-studio-care', 'pip-studio-collapsible', 'pip-card', 'pip-btn', 'pip-btn--sm', 'pip-btn--xs', 'pip-character-picker', 'pip-metrics-grid', 'pip-table-wrap', 'pip-table',
    'pip-muted', 'pip-mono', 'pip-row-chosen', 'pip-param-changed', 'pip-simulator', 'pip-sim-toolbar', 'pip-sim-events', 'pip-sim-layout', 'pip-sim-preview', 'pip-sim-meta',
    'pip-sim-overrides', 'pip-sim-add-row', 'pip-sim-sliders', 'pip-sim-slider-row', 'pip-sim-val', 'pip-sim-tables', 'pip-inspector', 'pip-inspector-controls',
    'pip-inspector-filters', 'pip-namespace-tabs', 'pip-ns-tab', 'pip-rules-editor', 'pip-code-editor', 'pip-rules-status', 'pip-rules-status--ok', 'pip-rules-status--err'];
  for (const name of live) assert.match(css, new RegExp('\\.' + name + '(?![\\w-])'), `live class .${name}`);
  for (const view of ['paper', 'ghost', 'collapsed']) assert.ok(css.includes(`[data-pip-view="${view}"]`), `live data-pip-view ${view}`);
  for (const tool of ['ghost', 'collapsed', 'popout', 'document_pip', 'video_pip', 'studio', 'pat']) assert.ok(css.includes(`[data-pip-tool="${tool}"]`), `live toolbar button ${tool}`);
  for (const cta of rules.actions.flatMap((action) => action.cta)) assert.ok(css.includes(`[data-pip-cta="${cta}"]`), `engine call to action ${cta}`);
  assert.match(css, /#pip-root\[data-pip-view="ghost"\]\s*\{[^}]*pointer-events\s*:\s*none/, 'the live Ghost root lets clicks through');

  const ghost = css.match(/#pip-root\[data-view="ghost"\]\s*\{([^}]*)\}/);
  assert.ok(ghost, 'ghost root rule');
  assert.match(ghost[1], /pointer-events\s*:\s*none/);
  assert.match(ghost[1], /background\s*:\s*transparent/);
  assert.match(css, /\.pip-ghost-layer\s*\{[^}]*pointer-events\s*:\s*none/);
  assert.match(css, /\.pip-ghost-sprite[^{]*\{[^}]*pointer-events\s*:\s*auto/);

  const reduced = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?\})\s*\}/);
  assert.ok(reduced, 'reduced motion block');
  assert.match(reduced[1], /animation\s*:\s*none\s*!important/);
  assert.match(reduced[1], /transition\s*:\s*none\s*!important/);

  let depth = 0;
  for (const char of css) {
    if (char === '{') depth++;
    if (char === '}') depth--;
    assert.ok(depth >= 0, 'balanced braces');
  }
  assert.equal(depth, 0, 'balanced braces');
});

test('every class the Ghost walker builds is styled, and both scripts keep to the two-colour palette', () => {
  const css = read(CSS_PATH);
  const ghost = read(GHOST_PATH);
  const built = [...new Set(ghost.match(/pip-[a-z]+(?:-[a-z]+)*(?:__[a-z]+|--[a-z]+)?/g) || [])].filter((name) => !['pip-root', 'pip-ghost', 'pip-renderer', 'pip-engine', 'pip-marker--'].includes(name));
  assert.ok(built.length >= 5);
  for (const name of built) assert.ok(css.includes('.' + name) || css.includes(`[data-${name}`), `pip.css styles ${name}`);
  for (const rel of [RENDERER_PATH, GHOST_PATH]) {
    const found = [...new Set(read(rel).match(/#[0-9a-fA-F]{6}\b/g) || [])];
    assert.ok(found.every((value) => value === PAPER || value === INK), `${rel}: ${found}`);
  }
});

test('a board keeps its room as work changes, with a distinct room for the next board', () => {
  const view = (id, facts) => scene(facts, {}, { room: {project_id:id}, safeCopy:false });
  const empty = view(9, {'board.current.open_tasks':0, 'board.global.pressure':1});
  const busy = view(9, {'board.current.open_tasks':9, 'board.current.in_progress':4});
  const other = view(15, {'board.current.open_tasks':0});
  assert.equal(empty.result.model.room?.load, 'empty');
  assert.equal(busy.result.model.room.load, 'busy');
  assert.deepEqual(empty.result.model.room.identity, busy.result.model.room.identity);
  assert.notEqual(key(empty.grid), key(busy.grid));
  assert.notEqual(key(empty.grid), key(other.grid));
  assert.equal(view(9, {}).result.model.room.load, 'unknown');
  for (const [k,n,state] of [['blocked_count',1,'blocked'], ['stale_count',2,'stale'], ['pressure',0.65,'overloaded']]) {
    assert.equal(view(9, {'board.current.open_tasks':8, ['board.current.'+k]:n}).result.model.room.load, state);
  }
});

test('the room shows walkers, distant lights, monitor status, weather and a still close-up', () => {
  const draw = (room, options={}, weather='rain') => key(scene({'weather.condition':weather,'board.current.open_tasks':2}, {},
    {room:{project_id:9,...room},safeCopy:false,...options}).grid);
  const base = draw({});
  for (const data of [{visitors:2},{away:2},{status:'down'},{status:'unknown'},{away_down:true}]) {
    assert.ok(base !== draw(data), JSON.stringify(data));
  }
  assert.ok(base !== draw({}, {}, 'snow'));
  const close = {atGlass:true, reducedMotion:true};
  assert.ok(base !== draw({}, close));
  assert.ok(draw({}, close) === draw({}, {...close,tick:17,frame:17}));
  assert.ok(draw({}, {safeCopy:true}) === draw({project_id:15,status:'down',visitors:2}, {safeCopy:true,atGlass:true}, 'snow'));
});
