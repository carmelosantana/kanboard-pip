// node --test 'Test/js/engine.test.mjs'
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const enginePath = join(root, 'Assets/js/pip-engine.js');
const Pip = require(enginePath);
const read = (path) => readFileSync(join(root, path), 'utf8');
const load = (path) => JSON.parse(read(path));

const base = load('Assets/rules/rules-v1.json');
const ghost = load('Assets/rules/packs/ghost.json');
const pip = load('Assets/characters/pip.json');
const rules = Pip.validateAndAssembleRules(base, { ghost });

const copy = (x) => JSON.parse(JSON.stringify(x));
const tick = (state, values = {}, dt = 0, events = [], seed = state ? state.next_seed : 1) =>
  Pip.decide(rules, state, { values, events }, dt, seed);
const code = (fn) => {
  try { fn(); } catch (error) { return error.code ?? `threw ${error.message}`; }
  return null;
};
const NUDGE_OK = {
  'veil.active': false, 'pet.state.nudges_enabled': true, 'pet.state.away': false,
  'client.visibility': 'visible', 'client.focused': true, 'time.quiet_hours': false,
  'time.is_weekend': false, 'board.global.idle_hours': 1,
};
const STALE = { 'board.current.oldest_wip_days': 3, 'board.current.has_stale_target': true };
const BOSUN = { 'bosun.enabled': true, 'bosun.healthy': true, 'bosun.open_findings': 2, 'bosun.oldest_overdue_days': 4 };
const brainKeys = Object.keys(base.parameters).filter((key) => !['admin', 'render'].includes(base.parameters[key].tier));

/** The TREE-SPEC provider: sorted keys, one draw for omission, one for the value. */
function randomValues(seed) {
  const values = {};
  for (const key of [...brainKeys].sort()) {
    const p = base.parameters[key];
    seed = Pip.xorshift32(seed);
    if (seed / 4294967296 < 0.2) continue;
    seed = Pip.xorshift32(seed);
    const u = seed / 4294967296;
    values[key] = p.type === 'bool' || p.type === 'enum' ? p.range[Math.floor(u * p.range.length)]
      : p.type === 'int' ? p.range[0] + Math.floor(u * (p.range[1] - p.range[0] + 1))
        : p.range[0] + u * (p.range[1] - p.range[0]);
  }
  return values;
}

describe('Xorshift32', () => {
  test('seed 1 gives 270369 then 67634689', () => {
    assert.equal(Pip.xorshift32(1), 270369);
    assert.equal(Pip.xorshift32(270369), 67634689);
    const rng = new Pip.Xorshift32(1);
    assert.deepEqual([rng.next(), rng.next()], [270369, 67634689]);
    assert.equal(Pip.Xorshift32.step(1), 270369);
  });

  test('a zero seed maps to 1 and the top seed stays unsigned', () => {
    assert.equal(Pip.xorshift32(0), 270369);
    assert.equal(Pip.xorshift32(4294967295), 253983);
    assert.equal(Pip.xorshift32(-1), 253983);
  });

  test('every step is a non-zero uint32', () => {
    const rng = new Pip.Xorshift32(123456789);
    for (let i = 0; i < 20000; i++) {
      const x = rng.next();
      assert.ok(Number.isInteger(x) && x > 0 && x <= 0xffffffff);
    }
  });

  test('the weighted draw is floor(draw * sum / 2^32) with no float drift', () => {
    const sums = [1, 2, 3, 1e9, 4321987654, 2 ** 40 + 12345, Number.MAX_SAFE_INTEGER];
    const draws = [0, 1, 2 ** 31 - 1, 2 ** 31, 0xaaaaaaab, 0xfffffffe, 0xffffffff];
    for (const sum of sums) {
      for (const draw of draws) {
        assert.equal(Pip.weightedDraw(draw, sum), Number((BigInt(draw) * BigInt(sum)) / 4294967296n));
      }
    }
    assert.equal(Pip.weightedDraw(0xffffffff, Number.MAX_SAFE_INTEGER), 2 ** 53 - 1 - 2 ** 21);
    // The same products in doubles are not exact, which is why the draw is integer-only.
    const drift = sums.flatMap((sum) => draws.filter((draw) => Math.floor(draw * sum / 4294967296) !== Pip.weightedDraw(draw, sum)));
    assert.ok(drift.length > 0);
  });

  test('the pick is the first cumulative weight strictly above the scaled draw', () => {
    assert.equal(Pip.weightedIndex([1, 1], 0), 0);
    assert.equal(Pip.weightedIndex([1, 1], 2 ** 31 - 1), 0);
    assert.equal(Pip.weightedIndex([1, 1], 2 ** 31), 1);
    assert.equal(Pip.weightedIndex([1, 1], 0xffffffff), 1);
    assert.equal(Pip.weightedIndex([0, 5, 0], 123456), 1);
    assert.equal(Pip.weightedIndex([3e9, 3e9, 3e9], 0x55555555), 0);
    assert.equal(Pip.weightedIndex([3e9, 3e9, 3e9], 0x55555556), 1);
  });
});

describe('rules loader', () => {
  test('the core rules assemble, freeze and leave their input untouched', () => {
    const before = JSON.stringify(base);
    const assembled = Pip.validateAndAssembleRules(base, { ghost });
    assert.equal(JSON.stringify(base), before);
    assert.ok(Object.isFrozen(assembled) && Object.isFrozen(assembled.modes[0].enter));
    assert.equal(assembled.modes.length, 16);
    assert.equal(assembled.actions.length, 39);
    assert.equal(Object.keys(assembled.parameters).length, 243);
  });

  test('packs merge in slot order, sorted by id, and adversarial is never loaded', () => {
    const packs = {
      adversarial: { schema_version: '1.0.0', id: 'adversarial', entries: [
        { id: 'adversarial.b', invalid: { xor: [true, false] }, reason: 'operator' },
        { id: 'adversarial.a', input: { state: null, facts: { values: {}, events: [] }, dt: 0, seed: 1 }, expected: {} },
      ] },
      drones: { schema_version: '1.0.0', id: 'drones', entries: [
        { id: 'drones.z', when: true, pose: 'spin' },
        { id: 'drones.a', when: { '>': [{ var: 'agents.online_count' }, 2] }, pose: 'flock' },
      ] },
      thoughts: { schema_version: '1.0.0', id: 'thoughts', entries: [
        { id: 'thoughts.fog', trigger: 'rise', when: { '===': [{ var: 'weather.condition' }, 'fog'] }, mood: 1, duration_s: 600, stack_limit: 1, multiplier: 0.5, stimulus: { curiosity: 0.03 } },
      ] },
      scenarios: { schema_version: '1.0.0', id: 'scenarios', entries: [{ id: 'scenarios.quiet', mode: 'idle', facts: {} }] },
      ghost,
    };
    const assembled = Pip.validateAndAssembleRules(base, packs);
    assert.deepEqual(assembled.overlays.map((entry) => entry.id), ['drones.a', 'drones.z']);
    assert.equal(assembled.thoughts['thoughts.fog'].trigger, 'rise');
    assert.equal(assembled.scenarios.at(-1).id, 'scenarios.quiet');
    assert.equal(assembled.scenarios.length, base.scenarios.length + 1);
    assert.equal(assembled.paths.length, ghost.entries.length);
    assert.ok(!/adversarial\.[ab]/.test(JSON.stringify(assembled)));
    // A list of packs is accepted as well as a map.
    assert.equal(Pip.validateAndAssembleRules(base, [ghost]).paths.length, ghost.entries.length);
    // The merged pack thought fires, and the overlay only dresses a hovering drone.
    const foggy = Pip.decide(assembled, null, { values: { 'weather.condition': 'fog', 'agents.online_count': 3 }, events: [] }, 0, 1);
    assert.equal(foggy.state.stacks['thoughts.fog'].length, 1);
    assert.equal(foggy.decision.drone, 'flock');
    const blocked = Pip.decide(assembled, null, { values: { 'agents.online_count': 3, 'agents.flag_blocked': 1 }, events: [] }, 0, 1);
    assert.equal(blocked.decision.drone, 'barrier');
  });

  test('a predicate outside the closed language is rejected with its reason', () => {
    const reject = (node) => code(() => Pip.validatePredicate(base, node));
    assert.equal(reject({ xor: [true, false] }), 'operator');
    assert.equal(reject({ eval: ['true'] }), 'operator');
    assert.equal(reject({ '==': [1, true] }), 'operator');
    assert.equal(reject({ '===': ['<script>alert(1)</script>', true] }), 'unsafe_string');
    assert.equal(reject({ '===': ['{{task.title}}', true] }), 'unsafe_string');
    assert.equal(reject({ var: 'board.global.title' }), 'unknown_parameter');
    assert.equal(reject({ var: 'agents.budget_warn95' }), 'forbidden_tier');
    assert.equal(reject({ '>': [{ var: 'host.load_per_core' }, 1] }), 'forbidden_tier');
    assert.equal(reject({ '===': [{ var: 'client.surface' }, 'paper'] }), 'forbidden_tier');
    assert.equal(reject({ var: { var: 'weather.condition' } }), 'literal_path');
    assert.equal(reject({ var: ['pet.chem.calm', 0] }), 'literal_path');
    assert.equal(reject({ var: 'time.is_night', '!': [false] }), 'single_key');
    assert.equal(reject({}), 'single_key');
    assert.equal(reject([true]), 'single_key');
    assert.equal(reject({ '!': [] }), 'arity');
    assert.equal(reject({ and: [true] }), 'arity');
    assert.equal(reject({ '<': [1, 2, 3] }), 'arity');
    assert.equal(reject({ '!': true }), 'arity');
    assert.equal(reject({ var: 'time.hour' }), 'predicate');
    assert.equal(reject(7), 'predicate');
    assert.equal(reject({ and: [{ '===': [{ var: 'time.is_night' }, true] }, { '>=': [{ var: 'time.hour' }, 22] }] }), null);
  });

  test('strict decoding rejects duplicate keys, escaped duplicates and broken JSON', () => {
    assert.equal(code(() => Pip.decode('{"var":"time.hour","var":"time.weekday"}')), 'duplicate_key');
    assert.equal(code(() => Pip.decode('{"a":{"var":1,"v\\u0061r":2}}')), 'duplicate_key');
    assert.equal(code(() => Pip.decode('{"var":')), 'malformed_json');
    assert.equal(code(() => Pip.decode('[1]')), 'malformed_json');
    assert.deepEqual(Pip.decode('{"a":{"b":"{x}"},"c":{"b":1}}'), { a: { b: '{x}' }, c: { b: 1 } });
  });

  test('mutated core rules are rejected before loading', () => {
    const mutate = (change) => { const bad = copy(base); change(bad); return code(() => Pip.validateAndAssembleRules(bad, {})); };
    assert.equal(mutate((r) => { r.modes[0].enter = { eval: ['1+1'] }; }), 'operator');
    assert.equal(mutate((r) => { r.modes[0].enter = { '!': [true, false] }; }), 'arity');
    assert.equal(mutate((r) => { r.modes[0].enter = { '===': [{ var: 'board.global.nonexistent' }, true] }; }), 'unknown_parameter');
    assert.equal(mutate((r) => { r.modes[0].enter = { '===': [{ var: 'agents.budget_warn95' }, true] }; }), 'forbidden_tier');
    assert.equal(mutate((r) => { r.modes[0].enter = { '===': [{ var: 'client.surface' }, 'paper'] }; }), 'forbidden_tier');
    assert.equal(mutate((r) => { r.actions[0].mode = 'ghost_mode'; }), 'mode');
    assert.equal(mutate((r) => { r.logic_operators.push('=='); }), 'schema');
    assert.equal(mutate((r) => { r.schema_version = '2.0.0'; }), 'schema');
    assert.equal(mutate((r) => { r.policy.safe_copy = false; }), 'schema');
    assert.equal(mutate((r) => { r.modes[1].priority = 999; }), 'priority');
    assert.equal(mutate((r) => { r.actions = r.actions.filter((a) => a.id !== 'squint'); }), 'ambient');
    assert.equal(mutate((r) => { r.actions[0].considerations[0].curve = { type: 'spline' }; }), 'curve');
    assert.equal(mutate((r) => { r.actions[0].template_key = 'constructor'; }), 'unsafe_string');
    assert.equal(mutate((r) => { r.thoughts.praise.stimulus.xp = 1; }), 'chemical');
    assert.equal(mutate((r) => { r.extra = {}; }), 'unknown_key');
  });
});

describe('ghost.json', () => {
  const behaviors = base.surfaces.ghost_behaviors;
  const slot = base.expansion_slots.find((item) => item.id === 'ghost');
  const withEntry = (patch) => ({ ...ghost, entries: [{ id: 'ghost.probe', behavior: 'stay', when: true, waypoints: [[0.5, 0]], ...patch }] });
  const reject = (pack) => code(() => Pip.validateAndAssembleRules(base, { ghost: pack }));

  test('satisfies the ghost expansion slot contract', () => {
    assert.deepEqual(Object.keys(ghost), ['schema_version', 'id', 'entries']);
    assert.equal(ghost.schema_version, '1.0.0');
    assert.equal(ghost.id, slot.id);
    assert.equal(slot.file, 'packs/ghost.json');
    assert.ok(ghost.entries.length > 0 && ghost.entries.length <= slot.max_entries);
    const ids = ghost.entries.map((entry) => entry.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const entry of ghost.entries) {
      assert.deepEqual(Object.keys(entry), ['id', 'behavior', 'when', 'waypoints']);
      assert.ok(entry.id.startsWith(slot.prefix) && /^[a-z][a-z0-9_.]*$/.test(entry.id), entry.id);
      assert.ok(behaviors.includes(entry.behavior), entry.id);
      assert.ok(entry.id.startsWith(`ghost.${entry.behavior}.`), `${entry.id} is filed under its behavior`);
      assert.ok(entry.waypoints.length >= 1, entry.id);
      for (const point of entry.waypoints) {
        assert.ok(Array.isArray(point) && point.length === 2, entry.id);
        for (const n of point) assert.ok(Number.isFinite(n) && n >= 0 && n <= 1, `${entry.id} waypoint ${point}`);
      }
    }
  });

  test('every predicate uses only declared operators and brain-visible parameters', () => {
    const seen = new Set();
    const walk = (node) => {
      if (node === null || typeof node !== 'object') return;
      const keys = Object.keys(node);
      assert.equal(keys.length, 1);
      const [op] = keys;
      assert.ok(base.logic_operators.includes(op), op);
      if (op === 'var') {
        assert.ok(Object.hasOwn(base.parameters, node.var), node.var);
        assert.ok(['self', 'member'].includes(base.parameters[node.var].tier), node.var);
        seen.add(node.var);
        return;
      }
      assert.ok(Array.isArray(node[op]));
      node[op].forEach(walk);
    };
    for (const entry of ghost.entries) {
      assert.ok(entry.when === true || (typeof entry.when === 'object' && entry.when !== null), entry.id);
      walk(entry.when);
      assert.equal(code(() => Pip.validatePredicate(base, entry.when)), null, entry.id);
    }
    assert.ok(seen.size >= 20, `the paths read ${seen.size} distinct facts`);
  });

  test('every declared behavior has conditional paths and exactly one fallback', () => {
    for (const behavior of behaviors) {
      const paths = ghost.entries.filter((entry) => entry.behavior === behavior);
      assert.equal(paths.filter((entry) => entry.when === true).length, 1, behavior);
      assert.ok(paths.filter((entry) => entry.when !== true).length >= 3, behavior);
    }
    for (const action of base.actions) {
      assert.ok(Pip.ghostPaths(rules, {}, action.ghost).length >= 1, action.id);
    }
  });

  test('the paths follow the board: stale cards, WIP headers, blockers, parcels, rest and the lantern', () => {
    const pick = (values, behavior) => Pip.ghostPaths(rules, Pip.snapshot(rules, null, { values }), behavior).map((entry) => entry.id);
    assert.deepEqual(pick({}, 'perch_card'), ['ghost.perch_card.default']);
    assert.deepEqual(pick({ ...STALE }, 'perch_card'), ['ghost.perch_card.knock_stale']);
    assert.ok(pick({ 'board.current.oldest_wip_days': 9, 'board.current.has_stale_target': true }, 'perch_card').includes('ghost.perch_card.pace_ancient'));
    assert.deepEqual(pick({ 'board.current.wip_limit_ratio': 1.2 }, 'patrol_column'), ['ghost.patrol_column.wip_over_limit']);
    assert.deepEqual(pick({ 'board.global.pressure': 0.7 }, 'patrol_column'), ['ghost.patrol_column.pressure_pace']);
    assert.deepEqual(pick({ 'board.current.has_blocked_target': true }, 'inspect_blocked'), ['ghost.inspect_blocked.peer_over']);
    assert.ok(pick({ 'board.current.has_blocked_target': true, 'deps.blocker_chains': 3 }, 'inspect_blocked').includes('ghost.inspect_blocked.trace_chain'));
    assert.deepEqual(pick({ 'board.current.has_ship_target': true, 'momentum.verified_ship_recent': true }, 'carry_parcel'), ['ghost.carry_parcel.deliver_shipped']);
    assert.deepEqual(pick({ 'board.current.has_ship_target': true, 'agents.parcel_recent': true }, 'carry_parcel'), ['ghost.carry_parcel.agent_handoff']);
    assert.deepEqual(pick({ 'board.current.open_tasks': 0 }, 'stay'), ['ghost.stay.curl_empty_board']);
    assert.deepEqual(pick({ ...BOSUN }, 'stay'), ['ghost.stay.lantern_peer_out']);
    assert.deepEqual(pick({ ...BOSUN, 'bosun.healthy': false }, 'stay'), ['ghost.stay.default']);
    assert.deepEqual(pick({ 'board.global.idle_hours': 30 }, 'stay'), ['ghost.stay.curl_long_rest']);
    // An explicit unknown Veil withholds the project facts, so no targeted path can match.
    assert.deepEqual(pick({ 'veil.active': null, ...STALE }, 'perch_card'), ['ghost.perch_card.default']);
  });

  test('a pack that breaks the slot contract is rejected with its reason', () => {
    assert.equal(reject({ ...ghost, id: 'drones' }), 'slot');
    assert.equal(reject({ ...ghost, schema_version: '1.0.1' }), 'pack');
    assert.equal(reject({ ...ghost, notes: 'x' }), 'unknown_key');
    assert.equal(reject({ ...ghost, entries: 'none' }), 'pack');
    assert.equal(reject(withEntry({ id: 'spirit.probe' })), 'foreign_id');
    assert.equal(reject(withEntry({ id: 'drones.probe' })), 'foreign_id');
    assert.equal(reject(withEntry({ id: 'ghost.' })), 'foreign_id');
    assert.equal(reject({ ...ghost, entries: [ghost.entries[0], ghost.entries[0]] }), 'duplicate_id');
    assert.equal(reject(withEntry({ behavior: 'teleport' })), 'path');
    assert.equal(reject(withEntry({ waypoints: [] })), 'path');
    assert.equal(reject(withEntry({ waypoints: [[0.5]] })), 'path');
    assert.equal(reject(withEntry({ waypoints: [[0, 1.01]] })), 'bounds');
    assert.equal(reject(withEntry({ waypoints: [[-0.01, 0]] })), 'bounds');
    assert.equal(reject(withEntry({ tier: 'admin' })), 'unknown_key');
    assert.equal(reject(withEntry({ when: { xor: [true, false] } })), 'operator');
    assert.equal(reject(withEntry({ when: { '===': [{ var: 'agents.budget_warn95' }, true] } })), 'forbidden_tier');
    assert.equal(reject(withEntry({ when: { '===': [{ var: 'client.reduced_motion' }, true] } })), 'forbidden_tier');
    assert.equal(reject(withEntry({ when: { '===': [{ var: 'momentum.bonus' }, 1] } })), 'unknown_parameter');
    assert.equal(reject(withEntry({ when: { '===': [{ var: 'weather.condition' }, 'thoughts.fog'] } })), 'foreign_id');
    const many = Array.from({ length: 33 }, (_, i) => ({ id: `ghost.n${i}`, behavior: 'stay', when: true, waypoints: [[0.5, 0]] }));
    assert.equal(reject({ ...ghost, entries: many }), 'entries');
    assert.equal(code(() => Pip.validateAndAssembleRules(base, { spirits: ghost })), 'slot');
  });

  test('other slots enforce their own contracts and a bad pack can be dropped instead', () => {
    const pack = (id, entry) => ({ schema_version: '1.0.0', id, entries: [entry] });
    const thought = { id: 'thoughts.a', trigger: 'rise', when: true, mood: 1, duration_s: 30, stack_limit: 1, multiplier: 1, stimulus: {} };
    const reject = (id, entry) => code(() => Pip.validateAndAssembleRules(base, { [id]: pack(id, entry) }));
    assert.equal(reject('thoughts', thought), null);
    assert.equal(reject('thoughts', { ...thought, trigger: 'event' }), 'trigger');
    assert.equal(reject('thoughts', { ...thought, stimulus: { xp: 1 } }), 'chemical');
    assert.equal(reject('scenarios', { id: 'empty', mode: 'idle', facts: {} }), 'replacement_id');
    assert.equal(reject('scenarios', { id: 'scenarios.a', mode: 'bonus', facts: {} }), 'mode');
    assert.equal(reject('scenarios', { id: 'scenarios.a', mode: 'idle', facts: { 'momentum.bonus': 99 } }), 'unknown_parameter');
    assert.equal(reject('scenarios', { id: 'scenarios.a', mode: 'idle', facts: { 'time.hour': 'noon' } }), 'fact_type');
    assert.equal(reject('drones', { id: 'drones.a', pose: 'wave', when: true, tier: 'admin' }), 'unknown_key');
    const dropped = [];
    const assembled = Pip.validateAndAssembleRules(base, { ghost: { ...ghost, id: 'ghost', entries: [{ id: 'nope' }] } },
      { onReject: (id, error) => dropped.push([id, error.code]) });
    assert.deepEqual(dropped, [['ghost', 'foreign_id']]);
    assert.equal(assembled.paths, undefined);
  });
});

describe('decide: cold scenarios', () => {
  test('the TREE-SPEC example selects rest / curl_up', () => {
    const input = { state: null, facts: { values: { 'board.global.idle_hours': 24 }, events: [] }, dt: 0, seed: 1 };
    const { state, decision, trace } = Pip.decide(rules, input.state, input.facts, input.dt, input.seed);
    assert.equal(decision.mode, 'rest');
    assert.equal(decision.action, 'curl_up');
    assert.equal(decision.pose, 'sleep');
    assert.equal(decision.changed, true);
    assert.equal(trace.gate, 'initial');
    assert.equal(trace.draw, 270369);
    assert.equal(state.next_seed, 270369);
    assert.equal(state.now_s, 0);
  });

  test('both argument orders are accepted', () => {
    const facts = { values: { 'board.global.idle_hours': 24 }, events: [] };
    const first = Pip.decide(rules, null, facts, 0, 1);
    assert.deepEqual(Pip.decide(null, facts, 0, 1, rules), first);
    Pip.validateAndAssembleRules(base, { ghost });
    assert.deepEqual(Pip.decide(null, facts, 0, 1), first);
  });

  test('every core scenario reaches its mode with one eligible result and a full trace', () => {
    const modes = new Set();
    for (const scenario of base.scenarios) {
      const { state, decision, trace } = tick(null, scenario.facts);
      assert.equal(decision.mode, scenario.mode, scenario.id);
      modes.add(decision.mode);
      const action = base.actions.find((item) => item.id === decision.action);
      assert.equal(action.mode, decision.mode, scenario.id);
      assert.deepEqual(Object.keys(decision), ['mode', 'action', 'pose', 'ghost', 'tier', 'template_key', 'cta', 'accessories', 'drone', 'changed']);
      assert.deepEqual(Object.keys(trace), ['modes', 'gate', 'actions', 'draw', 'suppressed']);
      assert.deepEqual(Object.keys(state), Pip.STATE_KEYS);
      assert.equal(trace.modes.length, 16);
      assert.deepEqual(Object.keys(trace.modes[0]), ['id', 'enter', 'exit', 'ready']);
      const chosen = trace.actions.find((item) => item.id === decision.action);
      assert.ok(chosen.eligible && chosen.retained && Number.isInteger(chosen.utility) && chosen.utility > 0, scenario.id);
      assert.deepEqual(Object.keys(chosen), ['id', 'eligible', 'curves', 'utility', 'retained']);
    }
    assert.equal(modes.size, 16);
  });

  test('boundaries sit exactly on the declared thresholds', () => {
    const mode = (values) => tick(null, values).decision.mode;
    assert.equal(mode({ 'board.global.pressure': 0.649999 }), 'idle');
    assert.equal(mode({ 'board.global.pressure': 0.65 }), 'pressure');
    assert.equal(mode({ 'board.current.pressure': 0.65 }), 'pressure');
    assert.equal(mode({ 'board.global.net_inflow': 3 }), 'pressure');
    assert.equal(mode({ 'board.current.oldest_wip_days': 2.999999 }), 'idle');
    assert.equal(mode({ 'board.global.oldest_wip_days': 3, 'agents.online_count': 1 }), 'poke');
    assert.equal(mode({ 'board.global.oldest_wip_days': 3, 'pet.state.snooze_remaining_s': 1 }), 'idle');
    assert.equal(mode({ 'pet.chem.fuel': 0.35 }), 'idle');
    assert.equal(mode({ 'pet.chem.fuel': 0.349999 }), 'care');
    assert.equal(mode({ 'momentum.verified_ship_recent': true, 'momentum.spoof_recent': true }), 'celebrate');
    assert.equal(mode({ 'time.is_weekend': true, 'board.global.idle_hours': 12, 'board.global.pressure': 0.9 }), 'rest');
    assert.equal(mode({ 'agents.online_count': 1, 'agents.pet_sit_remaining': 0, 'pet.state.away': true }), 'crew');
  });

  test('rejects malformed ticks', () => {
    assert.equal(code(() => tick(null, { 'board.global.title': 1 })), 'tick');
    assert.equal(code(() => tick(null, { 'time.hour': 1.5 })), 'fact_type');
    assert.equal(code(() => tick(null, { 'weather.condition': 'hail' })), 'fact_type');
    assert.equal(code(() => tick(null, { 'board.global.pressure': Infinity })), 'fact_type');
    assert.equal(code(() => Pip.decide(rules, null, { values: {}, events: [] }, -1, 1)), 'tick');
    assert.equal(code(() => Pip.decide(rules, null, { values: {}, events: [] }, 1.5, 1)), 'tick');
    assert.equal(code(() => Pip.decide(rules, null, { values: {}, events: [], extra: 1 }, 0, 1)), 'tick');
    assert.equal(code(() => Pip.decide(rules, { mode: 'nope' }, { values: {}, events: [] }, 0, 1)), 'incumbent');
    assert.equal(code(() => tick(null, {}, 0, [{ seq: 1, thought: 'blocked' }])), 'event');
    assert.equal(code(() => tick(null, {}, 0, [{ seq: 1, thought: 'praise', extra: true }])), 'event');
    assert.equal(tick(null, { 'board.global.pressure': 7 }).decision.mode, 'pressure', 'a measurement is clamped to its range');
  });
});

describe('decide: mode tree', () => {
  test('pressure hysteresis: 0 to 1 to 0 changes mode exactly twice and exits strictly below 0.50', () => {
    let state = null;
    const changes = [];
    let previous = null;
    const steps = [...Array.from({ length: 1001 }, (_, i) => i), ...Array.from({ length: 1000 }, (_, i) => 999 - i)];
    for (const [index, step] of steps.entries()) {
      const pressure = step / 1000;
      const result = tick(state, { 'board.global.pressure': pressure }, index === 0 ? 0 : 60);
      state = result.state;
      if (previous !== null && result.decision.mode !== previous) changes.push([previous, result.decision.mode, pressure]);
      previous = result.decision.mode;
    }
    assert.deepEqual(changes, [['idle', 'pressure', 0.65], ['pressure', 'idle', 0.499]]);
  });

  test('minimum dwell holds a mode and neutralizes it once its facts are gone', () => {
    const start = tick(null, { 'pet.state.praised_recent': true });
    assert.equal(start.decision.mode, 'celebrate');
    assert.equal(start.decision.action, 'lean_in');
    assert.equal(start.decision.pose, 'love');
    const held = tick(start.state, {}, 3);
    assert.equal(held.trace.gate, 'dwell');
    assert.equal(held.decision.mode, 'celebrate');
    assert.equal(held.decision.action, 'happy_hop');
    assert.equal(held.decision.pose, 'groom', 'the stale pose and copy are neutralized');
    assert.equal(held.decision.template_key, 'pet.safe.idle_groom');
    assert.ok(held.trace.suppressed.includes('stale'));
    const left = tick(held.state, {}, 1);
    assert.equal(left.trace.gate, 'exit');
    assert.equal(left.decision.mode, 'idle');
    assert.equal(left.state.mode_ready.celebrate, 14, 'cooldown starts on departure');
    assert.deepEqual(left.state.switches, [4]);
  });

  test('cooldown blocks re-entry until it has elapsed', () => {
    let state = tick(tick(tick(null, { 'pet.state.praised_recent': true }).state, {}, 3).state, {}, 1).state;
    const early = tick(state, { 'pet.state.praised_recent': true }, 9);
    assert.equal(early.state.now_s, 13);
    assert.equal(early.decision.mode, 'idle');
    assert.equal(early.trace.modes[0].ready, false);
    assert.equal(early.trace.gate, 'hold');
    const ready = tick(early.state, { 'pet.state.praised_recent': true }, 1);
    assert.equal(ready.decision.mode, 'celebrate');
    assert.equal(ready.trace.gate, 'preempt');
    state = ready.state;
    assert.deepEqual(state.switches, [4, 14]);
  });

  test('a higher priority preempts only after dwell, and idle always yields', () => {
    const pressure = tick(null, { 'board.global.pressure': 0.9 });
    const early = tick(pressure.state, { 'board.global.pressure': 0.9, 'timeblock.in_focus': true }, 599);
    assert.equal(early.trace.gate, 'dwell');
    assert.equal(early.decision.mode, 'pressure');
    assert.deepEqual(early.decision.accessories, ['headphones'], 'status cues apply while the mode is held');
    const late = tick(early.state, { 'board.global.pressure': 0.9, 'timeblock.in_focus': true }, 1);
    assert.equal(late.trace.gate, 'preempt');
    assert.equal(late.decision.mode, 'focus');
    const idle = tick(null, {});
    assert.equal(tick(idle.state, { 'timeblock.in_focus': true }, 0).decision.mode, 'focus');
  });

  test('at most six mode changes land in any rolling hour', () => {
    let state = tick(null, {}).state;
    const changes = [];
    const gates = new Set();
    let mode = 'idle';
    for (let i = 1; i <= 200; i++) {
      const result = tick(state, { 'timeblock.in_focus': i % 2 === 1 }, 61);
      state = result.state;
      gates.add(result.trace.gate);
      if (result.decision.mode !== mode) changes.push(state.now_s);
      mode = result.decision.mode;
      assert.ok(state.switches.length <= 6);
    }
    assert.ok(changes.length >= 12, 'the budget refills as the hour rolls');
    for (const at of changes) {
      assert.ok(changes.filter((other) => other > at - 3600 && other <= at).length <= 6, `too many changes by ${at}`);
    }
    assert.ok(gates.has('budget') && gates.has('preempt') && gates.has('exit'));
    const capped = Pip.decide(rules, { mode: 'idle', now_s: 6, switches: [1, 2, 3, 4, 5, 6] }, { values: { 'timeblock.in_focus': true }, events: [] }, 3594, 1);
    assert.equal(capped.trace.gate, 'budget');
    assert.equal(capped.decision.mode, 'idle');
    const freed = Pip.decide(rules, { mode: 'idle', now_s: 6, switches: [1, 2, 3, 4, 5, 6] }, { values: { 'timeblock.in_focus': true }, events: [] }, 3595, 1);
    assert.equal(freed.decision.mode, 'focus');
  });

  test('a noisy threshold cannot chatter', () => {
    let state = null;
    let seed = 99;
    let switches = 0;
    let mode = null;
    for (let i = 0; i < 4000; i++) {
      seed = Pip.xorshift32(seed);
      const pressure = 0.65 + ((seed / 4294967296) * 0.04 - 0.02);
      const result = tick(state, { 'board.global.pressure': pressure }, i === 0 ? 0 : 60);
      state = result.state;
      if (mode !== null && result.decision.mode !== mode) switches++;
      mode = result.decision.mode;
    }
    assert.ok(switches <= 1, `${switches} switches`);
  });
});

describe('decide: Veil safe copy fails closed', () => {
  test('a confirmed absent Veil shows the full nudge and starts the four-hour spacing', () => {
    const { state, decision } = tick(null, { ...NUDGE_OK, ...STALE });
    assert.equal(decision.mode, 'poke');
    assert.equal(decision.action, 'knock');
    assert.equal(decision.tier, 'nudge');
    assert.equal(decision.template_key, 'pet.knock');
    assert.deepEqual(decision.cta, ['open_oldest', 'suggest_split', 'snooze']);
    assert.equal(decision.ghost, 'perch_card');
    assert.equal(state.values['pet.state.nudge_wait_s'], base.policy.nudge_gap_s);
  });

  for (const [name, veil] of [['active', { 'veil.active': true }], ['absent', {}], ['unknown', { 'veil.active': null }]]) {
    test(`Veil ${name}: safe template, no targeted control, no targeted path, no nudge`, () => {
      const values = { ...NUDGE_OK, ...STALE, ...BOSUN, 'momentum.verified_ship_recent': true, 'board.current.has_ship_target': true };
      delete values['veil.active'];
      const { decision, trace } = tick(null, { ...values, ...veil });
      const action = base.actions.find((item) => item.id === decision.action);
      assert.equal(decision.template_key, action.veil_key);
      assert.ok(decision.template_key.startsWith('pet.safe.'));
      assert.deepEqual(decision.cta, []);
      assert.equal(decision.ghost, 'stay');
      assert.notEqual(decision.tier, 'nudge');
      for (const item of trace.actions) {
        const candidate = base.actions.find((a) => a.id === item.id);
        if (candidate.tier === 'nudge') assert.equal(item.eligible, false, item.id);
      }
    });
  }

  test('an unknown Veil withholds project-derived facts and Bosun findings', () => {
    const { decision, trace } = tick(null, { 'veil.active': null, 'board.current.pressure': 1, 'board.current.has_stale_target': true, 'deps.blocked_count': 2, ...BOSUN });
    assert.equal(decision.mode, 'idle');
    assert.deepEqual(decision.accessories, []);
    assert.deepEqual(decision.cta, []);
    assert.equal(trace.modes.find((mode) => mode.id === 'pressure').enter, false);
  });

  test('the nudge is refused under safe copy, snooze, spacing, policy, surface or a missing target', () => {
    const blocked = (extra) => {
      const { decision, trace } = tick(null, { ...NUDGE_OK, ...STALE, ...extra });
      assert.notEqual(decision.action, 'knock');
      return trace.suppressed;
    };
    assert.deepEqual(blocked({ 'veil.active': true }), ['safe_copy']);
    assert.deepEqual(blocked({ 'pet.state.nudge_wait_s': 60 }), ['nudge_spacing']);
    assert.deepEqual(blocked({ 'pet.state.nudges_enabled': false }), ['nudge_policy']);
    assert.deepEqual(blocked({ 'timeblock.in_focus': true }).slice(0, 1), []);
    assert.deepEqual(blocked({ 'time.quiet_hours': true }), ['nudge_policy']);
    assert.deepEqual(blocked({ 'client.surface': 'video_pip' }), ['surface']);
    assert.deepEqual(blocked({ 'client.surface': 'collapsed' }), ['surface']);
    assert.deepEqual(blocked({ 'board.current.has_stale_target': false }), ['no_target']);
  });

  test('controls are emitted once, on the action change, and spacing then retires the nudge', () => {
    const first = tick(null, { ...NUDGE_OK, ...STALE });
    assert.deepEqual(first.decision.cta, ['open_oldest', 'suggest_split', 'snooze']);
    const second = tick(first.state, { ...NUDGE_OK, ...STALE }, 5);
    assert.equal(second.state.values['pet.state.nudge_wait_s'], base.policy.nudge_gap_s - 5);
    assert.equal(second.decision.action, 'wait_here');
    assert.deepEqual(second.decision.cta, []);
    assert.deepEqual(second.trace.suppressed, ['nudge_spacing']);
    assert.equal(second.state.action_ready.knock, 5 + 14400);
    const snoozed = tick(first.state, { ...NUDGE_OK, ...STALE, 'pet.state.snooze_remaining_s': 14400 }, 5);
    assert.deepEqual(snoozed.decision.cta, []);
    assert.equal(snoozed.state.values['pet.state.snooze_remaining_s'], 14400);
    assert.equal(tick(snoozed.state, { ...NUDGE_OK, ...STALE }, 400).state.values['pet.state.snooze_remaining_s'], 14000);
  });

  test('evalLogic evaluates the safe copy predicate without coercion', () => {
    assert.equal(Pip.evalLogic(base.policy.safe_copy, {}), true);
    assert.equal(Pip.evalLogic(base.policy.safe_copy, { 'veil.active': null }), true);
    assert.equal(Pip.evalLogic(base.policy.safe_copy, { 'veil.active': true }), true);
    assert.equal(Pip.evalLogic(base.policy.safe_copy, { 'veil.active': false }), false);
    assert.equal(Pip.evalLogic({ '>': [{ var: 'time.hour' }, 3] }, {}), false, 'null never compares numerically');
    assert.equal(Pip.evalLogic({ '===': [{ var: 'time.hour' }, '3'] }, { 'time.hour': 3 }), false);
    assert.equal(Pip.evalLogic({ '!': [{ var: 'time.is_night' }] }, { 'time.is_night': 1 }), true);
    assert.equal(code(() => Pip.evalLogic({ xor: [true, true] }, {}, base)), 'operator');
  });
});

describe('decide: Bosun findings', () => {
  test('an overdue finding lights the lantern and offers a review', () => {
    const { state, decision } = tick(null, { ...NUDGE_OK, ...BOSUN });
    assert.equal(decision.mode, 'watch');
    assert.equal(decision.action, 'lift_lantern');
    assert.equal(decision.pose, 'lantern');
    assert.equal(decision.tier, 'nudge');
    assert.deepEqual(decision.cta, ['review_finding', 'snooze']);
    assert.deepEqual(decision.accessories, ['bosun_cap', 'lantern', 'lantern_glow']);
    assert.equal(state.stacks.bosun_overdue.length, 1);
    assert.equal(state.values['pet.chem.tension'], 0.025);
  });

  test('a failed health check clears counts, draft and glow at once, even inside dwell', () => {
    const lit = tick(null, { ...NUDGE_OK, ...BOSUN, 'bosun.has_draft_ready': true });
    const failed = tick(lit.state, { ...NUDGE_OK, ...BOSUN, 'bosun.has_draft_ready': true, 'bosun.healthy': false }, 10);
    assert.equal(failed.trace.gate, 'dwell');
    assert.equal(failed.decision.mode, 'watch');
    assert.deepEqual(failed.decision.accessories, ['bosun_cap', 'lantern']);
    assert.deepEqual(failed.decision.cta, []);
    assert.notEqual(failed.decision.pose, 'lantern');
    assert.ok(failed.trace.suppressed.includes('stale'));
    assert.equal(failed.trace.actions.find((item) => item.id === 'draft_ready').eligible, false);
    const cold = tick(null, { 'bosun.enabled': true, 'bosun.open_findings': 1, 'bosun.oldest_overdue_days': 1 });
    assert.equal(cold.decision.mode, 'idle');
    assert.deepEqual(cold.decision.accessories, ['bosun_cap', 'lantern']);
  });

  test('no binding means no cap, lantern or watch; only an overdue finding counts', () => {
    const none = tick(null, { 'bosun.open_findings': 3, 'bosun.oldest_overdue_days': 2 });
    assert.equal(none.decision.mode, 'idle');
    assert.deepEqual(none.decision.accessories, []);
    assert.equal(tick(null, { ...BOSUN, 'bosun.oldest_overdue_days': 0 }).decision.mode, 'idle');
    const just = tick(null, { ...BOSUN, 'bosun.oldest_overdue_days': 0.000001 });
    assert.equal(just.decision.mode, 'watch');
    assert.ok(just.decision.accessories.includes('lantern_glow'));
  });

  test('a ready draft is a passive glance when the nudge is unavailable', () => {
    const { decision } = tick(null, { ...NUDGE_OK, ...BOSUN, 'bosun.has_draft_ready': true, 'pet.state.nudges_enabled': false });
    assert.equal(decision.action, 'draft_ready');
    assert.equal(decision.tier, 'glance');
    assert.equal(decision.pose, 'letter');
    assert.deepEqual(decision.cta, []);
  });
});

describe('decide: streak cues', () => {
  test('a loss removes that badge, shows a new bud and sighs once for both', () => {
    assert.deepEqual(tick(null, { 'streak.lost_recent': true, 'pet.tidy_streak': 3 }).decision.accessories, ['tidy_star', 'new_bud']);
    assert.deepEqual(tick(null, { 'streak.tidy_lost_recent': true, 'pet.streak_days': 3 }).decision.accessories, ['work_ribbon', 'new_bud']);
    const both = tick(null, { 'streak.lost_recent': true, 'streak.tidy_lost_recent': true }, 0, [{ seq: 1, thought: 'streak_lost_sigh' }]);
    assert.equal(both.decision.mode, 'reset');
    assert.deepEqual(both.decision.accessories, ['new_bud']);
    assert.equal(both.state.stacks.streak_lost_sigh.length, 1);
    assert.equal(both.state.values['pet.thoughts.target'], 0.47);
    assert.ok(['sigh', 'stretch'].includes(both.decision.pose));
  });

  test('the cue lasts 600 s from the event, is never replayed and leaves progress intact', () => {
    const lost = tick(null, { 'pet.lifetime_xp': 400, 'pet.level': 3, 'pet.verified_ships': 6, 'pet.verified_days': 4 }, 0, [{ seq: 7, thought: 'streak_lost_sigh' }]);
    assert.equal(lost.decision.mode, 'reset', 'the event alone raises the cue');
    assert.deepEqual(lost.decision.accessories, ['new_bud']);
    assert.equal(lost.state.values['pet.state.stage'], 'builder');
    assert.equal(lost.state.seq, 7);
    const replayed = tick(lost.state, {}, 300, [{ seq: 7, thought: 'streak_lost_sigh' }, { seq: 3, thought: 'streak_lost_sigh' }]);
    assert.equal(replayed.state.stacks.streak_lost_sigh.length, 1);
    assert.equal(replayed.state.stacks.streak_lost_sigh[0].until, 600);
    assert.equal(replayed.decision.mode, 'reset');
    const still = tick(replayed.state, {}, 299);
    assert.deepEqual(still.decision.accessories, ['new_bud']);
    const over = tick(still.state, {}, 1);
    assert.deepEqual(over.decision.accessories, []);
    assert.equal(over.decision.mode, 'idle');
    const later = tick(over.state, { 'pet.lifetime_xp': 0, 'pet.verified_ships': 0, 'pet.verified_days': 0 }, 86400);
    assert.equal(later.state.values['pet.state.stage'], 'builder', 'a stage never regresses');
  });

  test('an at-risk counter frays once, keeps its badge and survives a held mode', () => {
    const risk = tick(null, { 'streak.at_risk': true, 'pet.streak_days': 4 });
    assert.equal(risk.decision.mode, 'checkin');
    assert.deepEqual(risk.decision.accessories, ['work_ribbon', 'loose_thread']);
    assert.equal(risk.state.stacks.fraying_ribbon.length, 1);
    const again = tick(risk.state, { 'streak.at_risk': true, 'pet.streak_days': 4 }, 30);
    assert.equal(again.state.stacks.fraying_ribbon.length, 1);
    assert.equal(again.state.stacks.fraying_ribbon[0].until, 900);
    const resting = Pip.decide(rules, { mode: 'rest' }, { values: { 'streak.lost_recent': true, 'board.global.idle_hours': 24 }, events: [] }, 1, 1);
    assert.equal(resting.decision.mode, 'rest');
    assert.deepEqual(resting.decision.accessories, ['new_bud']);
  });

  test('a milestone sparks for its window', () => {
    const hit = tick(null, { 'pet.streak_days': 7 }, 0, [{ seq: 1, thought: 'streak_milestone' }]);
    assert.deepEqual(hit.decision.accessories, ['work_ribbon', 'milestone_spark']);
    assert.equal(hit.state.values['pet.chem.pride'], 0.22);
    assert.deepEqual(tick(hit.state, { 'pet.streak_days': 7 }, 600).decision.accessories, ['work_ribbon']);
  });
});

describe('decide: chemistry, thoughts and memory', () => {
  test('each chemical halves its distance to rest per half-life', () => {
    const start = tick(null, { 'pet.chem.fuel': 1, 'pet.chem.tension': 0.8, 'pet.chem.pride': 0.9 });
    const { state } = tick(start.state, {}, 43200);
    assert.equal(state.values['pet.chem.fuel'], 0.775);
    assert.equal(state.values['pet.chem.tension'], 0.05);
    assert.equal(state.values['pet.chem.pride'], Pip.roundTo(0.1 + 0.8 * 2 ** -0.5, 6));
    assert.equal(tick(start.state, {}, 0).state.values['pet.chem.fuel'], 1, 'no time, no relaxation');
  });

  test('events apply once in order and diminish along the stack', () => {
    let state = null;
    const factors = [];
    for (let seq = 1; seq <= 5; seq++) {
      state = tick(state, {}, seq === 1 ? 0 : 10, [{ seq, thought: 'verified_ship' }]).state;
      factors.push(state.stacks.verified_ship.at(-1).factor);
    }
    assert.deepEqual(factors, [1, 0.6, 0.36, 0.216, 0.216]);
    assert.equal(state.stacks.verified_ship.length, 4, 'the oldest is dropped at capacity');
    assert.deepEqual(state.stacks.verified_ship.map((item) => item.until), [21610, 21620, 21630, 21640]);
    const batch = tick(null, {}, 0, [{ seq: 2, thought: 'praise' }, { seq: 2, thought: 'praise' }, { seq: 1, thought: 'meal' }, { seq: 3, thought: 'praise' }]);
    assert.equal(batch.state.seq, 3);
    assert.equal(batch.state.stacks.praise.length, 2);
    assert.equal(batch.state.stacks.meal, undefined);
    assert.equal(tick(batch.state, {}, 21600 * 10).state.stacks.praise, undefined, 'expired stacks are purged');
  });

  test('a recent flag follows its event for exactly its window', () => {
    const praised = tick(null, {}, 0, [{ seq: 1, thought: 'praise' }]);
    assert.equal(praised.decision.mode, 'celebrate');
    assert.equal(tick(praised.state, {}, 5).trace.modes[0].enter, true);
    assert.equal(tick(praised.state, {}, 6).trace.modes[0].enter, false);
    const parcel = tick(null, {}, 0, [{ seq: 1, thought: 'parcel' }]);
    assert.equal(parcel.decision.mode, 'crew');
    assert.equal(tick(parcel.state, {}, 119).trace.modes.find((mode) => mode.id === 'crew').enter, true);
    assert.equal(tick(parcel.state, {}, 120).trace.modes.find((mode) => mode.id === 'crew').enter, false);
  });

  test('a predicate thought fires once per edge, and relief needs evidence', () => {
    const blocked = tick(null, { 'deps.blocked_count': 2 });
    assert.equal(blocked.state.stacks.blocked.length, 1);
    assert.equal(blocked.state.values['pet.chem.tension'], 0.03);
    const same = tick(blocked.state, { 'deps.blocked_count': 2 }, 60);
    assert.equal(same.state.stacks.blocked.length, 1);
    const missing = tick(same.state, {}, 60);
    assert.equal(missing.state.stacks.relief, undefined, 'a missing source cannot imply relief');
    const elsewhere = tick(same.state, { 'agents.flag_blocked': 0, 'agents.flag_stale': 0 }, 60);
    assert.equal(elsewhere.state.stacks.relief, undefined, 'a zero from another adapter cannot clear it');
    const cleared = tick(same.state, { 'deps.blocked_count': 0 }, 60);
    assert.equal(cleared.state.stacks.relief.length, 1);
    assert.equal(cleared.state.values['pet.chem.calm'] > same.state.values['pet.chem.calm'], true);
  });

  test('stimulus from a capped source stops at its daily cap and resets at UTC midnight', () => {
    let state = null;
    for (let seq = 1; seq <= 40; seq++) {
      state = tick(state, {}, seq === 1 ? 0 : 1000, [{ seq, thought: 'parcel' }]).state;
    }
    assert.ok(state.daily.stimulus.parcel <= 0.25 + 1e-9);
    assert.ok(state.daily.stimulus.parcel > 0.24);
    assert.equal(state.now_s, 39000);
    const tomorrow = tick(state, {}, 86400 - 39000, [{ seq: 99, thought: 'parcel' }]).state;
    assert.equal(tomorrow.now_s, 86400);
    assert.ok(tomorrow.daily.stimulus.parcel <= 0.05 + 1e-9, 'the cap refills');
    assert.equal(tomorrow.values['pet.state.bond'], 0, 'agent stimuli never raise bond');
  });

  test('mood approaches its target by at most 0.08 per hour', () => {
    const shipped = tick(null, {}, 0, [{ seq: 1, thought: 'verified_ship' }]);
    assert.equal(shipped.state.values['pet.thoughts.target'], 0.59);
    assert.equal(shipped.state.values['pet.thoughts.mood'], 0.5);
    assert.equal(tick(shipped.state, {}, 1800).state.values['pet.thoughts.mood'], 0.54);
    assert.equal(tick(shipped.state, {}, 3600).state.values['pet.thoughts.mood'], 0.58);
    assert.equal(tick(shipped.state, {}, 7200).state.values['pet.thoughts.mood'], 0.59);
    const gone = tick(tick(shipped.state, {}, 7200).state, {}, 21600);
    assert.equal(gone.state.values['pet.thoughts.target'], 0.5);
    assert.equal(gone.state.values['pet.thoughts.mood'], 0.5);
  });

  test('short stress tracks tension over 6 h and long stress tracks short over 14 d', () => {
    const tense = tick(null, { 'pet.chem.tension': 0.8 });
    const { state } = tick(tense.state, {}, 21600);
    assert.equal(state.values['pet.chem.tension'], 0.2);
    assert.equal(state.values['pet.thoughts.stress_short'], 0.1);
    assert.equal(state.values['pet.thoughts.stress_long'], Pip.roundTo(0.1 * (1 - 2 ** (-21600 / 1209600)), 6));
    const strained = tick(null, { 'pet.thoughts.stress_short': 0.85, 'pet.thoughts.stress_long': 0.7 });
    assert.equal(strained.decision.mode, 'recover');
  });

  test('memory keeps eight short and eight long slots and promotes the top three after 30 days', () => {
    const ids = ['verified_ship', 'streak_milestone', 'meal', 'play', 'return', 'praise', 'parcel', 'drone_move', 'spoof_eye_roll', 'streak_lost_sigh'];
    let state = null;
    ids.forEach((thought, index) => { state = tick(state, {}, index === 0 ? 0 : 10, [{ seq: index + 1, thought }]).state; });
    assert.equal(state.short.length, 8);
    assert.equal(state.values['pet.memory.short_count'], 8);
    assert.ok(!state.short.some((slot) => slot.group === 'drone_move'), 'the weakest memory is displaced');
    assert.ok(state.short.some((slot) => slot.group === 'streak_lost_sigh'));
    assert.equal(state.values['pet.memory.strongest_positive'], 0.09);
    assert.equal(state.values['pet.memory.strongest_negative'], 0.03);
    const weaker = tick(state, {}, 10, [{ seq: 50, thought: 'verified_ship' }]).state;
    assert.equal(weaker.short.find((slot) => slot.group === 'verified_ship').strength, 0.09, 'only a weaker same-group slot is replaced');
    let aged = tick(state, {}, 2592000).state;
    assert.deepEqual(aged.long.map((slot) => slot.group), ['verified_ship', 'streak_milestone', 'return']);
    assert.equal(aged.short.length, 5);
    for (let i = 0; i < 4; i++) aged = tick(aged, {}, 60).state;
    assert.equal(aged.long.length, 8);
    assert.equal(aged.short.length, 0);
    assert.equal(aged.values['pet.memory.long_count'], 8);
  });
});

describe('decide: learning', () => {
  test('only human care adds bond, capped at 0.05 a day', () => {
    let state = null;
    let seq = 0;
    for (let i = 0; i < 12; i++) {
      state = tick(state, {}, i === 0 ? 0 : 600, [{ seq: ++seq, thought: ['praise', 'meal', 'play', 'return'][i % 4] }]).state;
    }
    assert.equal(state.values['pet.state.bond'], 0.05);
    assert.equal(state.daily.bond, 0.05);
    state = tick(state, {}, 86400, [{ seq: ++seq, thought: 'praise' }, { seq: ++seq, thought: 'parcel' }, { seq: ++seq, thought: 'verified_ship' }]).state;
    assert.equal(state.values['pet.state.bond'], 0.06);
  });

  test('reinforcement needs a completed action and observed care, and never fires on a passive tick', () => {
    const start = tick(null, {});
    const early = tick(start.state, {}, 5, [{ seq: 1, thought: 'meal' }]);
    assert.equal(early.state.values[`pet.affinity.${start.decision.action}`], 1, 'the action has not completed its dwell');
    const passive = tick(start.state, {}, 40);
    assert.equal(passive.state.values[`pet.affinity.${start.decision.action}`], 1);
    assert.deepEqual(passive.state.daily, {});
    const fed = tick(start.state, {}, 40, [{ seq: 1, thought: 'meal' }]);
    const action = base.actions.find((item) => item.id === start.decision.action);
    const affinity = fed.state.values[`pet.affinity.${action.id}`];
    assert.notEqual(affinity, 1);
    assert.ok(affinity >= 0.5 && affinity <= 1.5);
    assert.ok(Math.abs(fed.state.weights[action.id] - 1) > 0 && Math.abs(fed.state.weights[action.id] - 1) <= 0.2);
    assert.ok(Math.abs(fed.state.values[action.trait] - 0.5) > 0);
    assert.ok(fed.state.daily.traits[action.trait] <= 0.01);
  });

  test('a year of care keeps traits, affinities and weights inside their bounds and they relax when idle', () => {
    let state = null;
    let seq = 0;
    const traits = [...new Set(base.actions.map((action) => action.trait))];
    for (let day = 0; day < 365; day++) {
      for (const thought of ['meal', 'praise', 'play', 'verified_ship']) {
        const before = state ? traits.map((key) => state.values[key]) : null;
        state = tick(state, { 'pet.verified_ships': day, 'momentum.score': 60 }, state ? 21600 : 0, [{ seq: ++seq, thought }]).state;
        if (before) {
          const moved = traits.reduce((sum, key, index) => sum + Math.abs(state.values[key] - before[index]), 0);
          assert.ok(moved <= 0.01 + 1e-9, `trait moved ${moved} in one tick`);
        }
      }
      const total = Object.values(state.daily.traits ?? {}).reduce((sum, n) => sum + n, 0);
      assert.ok(total <= 0.01 + 1e-9, `day ${day} moved traits by ${total}`);
    }
    for (const key of traits) assert.ok(state.values[key] >= 0.35 - 1e-9 && state.values[key] <= 0.65 + 1e-9, key);
    for (const action of base.actions) {
      assert.ok(state.values[`pet.affinity.${action.id}`] >= 0.5 && state.values[`pet.affinity.${action.id}`] <= 1.5, action.id);
      assert.ok(state.weights[action.id] >= 0.8 - 1e-9 && state.weights[action.id] <= 1.2 + 1e-9, action.id);
    }
    assert.ok(state.short.length <= 8 && state.long.length <= 8);
    const bond = state.values['pet.state.bond'];
    assert.equal(bond, 1, 'bond saturates and stays human-earned');
    const drifted = base.actions.filter((action) => state.values[`pet.affinity.${action.id}`] !== 1).map((action) => action.id);
    assert.ok(drifted.length > 0);
    let idle = state;
    for (let day = 0; day < 90; day++) idle = tick(idle, {}, 86400).state;
    for (const id of drifted) {
      assert.ok(Math.abs(idle.values[`pet.affinity.${id}`] - idle.weights[id]) < 0.01, `${id} short affinity follows its long weight`);
      assert.ok(Math.abs(idle.values[`pet.affinity.${id}`] - 1) <= Math.abs(state.values[`pet.affinity.${id}`] - 1) + 1e-6, `${id} short affinity relaxed`);
      assert.ok(Math.abs(idle.weights[id] - 1) <= Math.abs(state.weights[id] - 1), `${id} long weight relaxed toward the genome`);
    }
    for (const [key, chemical] of Object.entries(base.chemicals)) {
      assert.ok(Math.abs(idle.values[`pet.chem.${key}`] - chemical.rest) < 1e-5, key);
    }
    assert.equal(idle.values['pet.state.bond'], bond, 'bond does not decay');
    assert.deepEqual(idle.stacks, {});
  });
});

describe('decide: utility', () => {
  const curve = Pip.evaluateCurve;

  test('curves hit their endpoints, stay in [0,1] and never decrease', () => {
    const curves = [
      { type: 'linear', m: 0.45, b: 0.55 }, { type: 'power', k: 0.6 }, { type: 'logistic', s: 8, c: 0.45 },
      { type: 'logit', epsilon: 0.01 }, { type: 'piecewise', points: [[0, 0.1], [0.35, 0.45], [0.7, 0.95], [1, 1]] },
    ];
    assert.equal(curve(curves[0], 0), 0.55);
    assert.equal(curve(curves[0], 1), 1);
    assert.equal(curve(curves[1], 0), 0);
    assert.equal(curve(curves[1], 1), 1);
    assert.equal(curve(curves[2], 0), 0);
    assert.equal(curve(curves[2], 1), 1);
    assert.ok(Math.abs(curve(curves[3], 0)) < 1e-12);
    assert.equal(curve(curves[3], 0.5), 0.5);
    assert.ok(Math.abs(curve(curves[3], 1) - 1) < 1e-12);
    assert.equal(curve(curves[4], 0), 0.1);
    assert.ok(Math.abs(curve(curves[4], 0.35) - 0.45) < 1e-12);
    assert.ok(Math.abs(curve(curves[4], 0.525) - 0.7) < 1e-12);
    assert.equal(curve(curves[4], 1), 1);
    for (const item of curves) {
      let last = -1;
      for (let i = 0; i <= 1000; i++) {
        const y = curve(item, i / 1000);
        assert.ok(Number.isFinite(y) && y >= 0 && y <= 1 && y >= last - 1e-12, `${item.type} at ${i / 1000}`);
        last = y;
      }
      assert.equal(curve(item, -5), curve(item, 0));
      assert.equal(curve(item, 5), curve(item, 1));
    }
    assert.equal(code(() => curve({ type: 'spline' }, 0.5)), 'curve');
  });

  test('utility is the geometric mean times weight, trait and affinity, in integer billionths', () => {
    const { decision, trace } = tick(null, {});
    const groom = 0.45 * (1 - 0.65) + 0.55;
    const wander = Math.sqrt((0.45 * (1 - 0.55) + 0.55) * (0.45 + (0.95 - 0.45) * (0.65 - 0.35) / (0.7 - 0.35))) * 1.3;
    const byId = Object.fromEntries(trace.actions.map((item) => [item.id, item]));
    assert.deepEqual(trace.actions.map((item) => item.id), ['idle_groom', 'wander', 'welcome']);
    assert.equal(byId.idle_groom.utility, 707500000);
    assert.ok(Math.abs(byId.wander.utility - wander * 1e9) <= 1);
    assert.ok(Number.isInteger(byId.wander.utility));
    assert.deepEqual(byId.idle_groom.curves, [groom]);
    assert.equal(byId.wander.curves.length, 2);
    assert.equal(byId.welcome.eligible, false);
    assert.equal(byId.welcome.utility, 0);
    assert.equal(byId.idle_groom.retained, false, 'below 80% of the best');
    assert.equal(byId.wander.retained, true);
    assert.equal(decision.action, 'wander');
  });

  test('trait and affinity scale the score, and an unknown input vetoes', () => {
    const utility = (values, id) => tick(null, values).trace.actions.find((item) => item.id === id).utility;
    assert.equal(utility({ 'pet.state.calm': 0.65 }, 'idle_groom'), Pip.roundTo(0.7075 * 1.15 * 1e9, 0));
    assert.equal(utility({ 'pet.affinity.idle_groom': 1.5 }, 'idle_groom'), 1061250000);
    assert.equal(utility({ 'pet.chem.calm': 0 }, 'idle_groom'), 1000000000);
    const sitting = tick(null, { 'agents.online_count': 2, 'pet.state.away': true }).trace.actions;
    assert.deepEqual(sitting.map((item) => item.id), ['wave', 'unpack', 'pass_ball', 'mail']);
    const veto = tick(null, { 'momentum.spoof_recent': true }).trace.actions.find((item) => item.id === 'eye_roll');
    assert.equal(veto.utility, 0, 'rapid_closes_2h is unknown');
    assert.equal(veto.eligible, false);
    assert.equal(tick(null, { 'momentum.spoof_recent': true, 'momentum.rapid_closes_2h': 5 }).decision.action, 'eye_roll');
  });

  test('the incumbent earns a 1.1 bonus, holds through its dwell and cools down on departure', () => {
    const first = tick(null, {});
    const second = tick(first.state, {}, 10);
    const wander1 = first.trace.actions.find((item) => item.id === 'wander');
    const wander2 = second.trace.actions.find((item) => item.id === 'wander');
    assert.equal(second.decision.changed, false);
    assert.equal(second.state.action_since, 0);
    assert.ok(Math.abs(wander2.utility / wander1.utility - 1.1) < 1e-3);
    let rest = null;
    for (let seed = 0x9e3779b9; rest === null || rest.decision.action !== 'listen_rain'; seed = Pip.xorshift32(seed)) {
      rest = tick(null, { 'board.global.idle_hours': 24, 'weather.condition': 'rain' }, 0, [], seed);
    }
    const dry = tick(rest.state, { 'board.global.idle_hours': 24 }, 10);
    assert.equal(dry.decision.action, 'curl_up', 'an ineligible incumbent is not held');
    assert.equal(dry.state.action_ready.listen_rain, 100);
    const wet = tick(dry.state, { 'board.global.idle_hours': 24, 'weather.condition': 'rain' }, 10);
    assert.equal(wet.decision.action, 'curl_up', 'held by dwell, and rain is cooling down');
    assert.equal(wet.trace.actions.find((item) => item.id === 'listen_rain').eligible, false);
  });

  test('the retention pool is drawn in action id order by integer weight', () => {
    const values = { 'board.global.idle_hours': 24, 'weather.condition': 'rain' };
    const picks = new Map();
    let seed = 0x9e3779b9;
    for (let i = 0; i < 400; i++) {
      seed = Pip.xorshift32(seed);
      const { decision, trace } = tick(null, values, 0, [], seed);
      const pool = trace.actions.filter((item) => item.retained).sort((a, b) => (a.id < b.id ? -1 : 1));
      assert.deepEqual(pool.map((item) => item.id), ['curl_up', 'listen_rain']);
      assert.equal(decision.action, pool[Pip.weightedIndex(pool.map((item) => item.utility), trace.draw)].id);
      picks.set(decision.action, (picks.get(decision.action) ?? 0) + 1);
    }
    assert.ok(picks.get('curl_up') > 100 && picks.get('listen_rain') > 150, JSON.stringify([...picks]));
  });

  test('the seed advances once every tick, including holds', () => {
    let state = null;
    let seed = 42;
    for (let i = 0; i < 50; i++) {
      const result = tick(state, {}, i === 0 ? 0 : 7, [], seed);
      seed = Pip.xorshift32(seed);
      assert.equal(result.trace.draw, seed);
      assert.equal(result.state.next_seed, seed);
      state = result.state;
    }
  });
});

describe('decide: properties, replay and purity', () => {
  const bounded = (state, where) => {
    for (const [key, value] of Object.entries(state.values)) {
      const p = base.parameters[key];
      if (typeof value === 'number') assert.ok(value >= p.range[0] - 1e-9 && value <= p.range[1] + 1e-9, `${where} ${key}=${value}`);
    }
    assert.ok(state.short.length <= 8 && state.long.length <= 8 && state.switches.length <= 6, where);
    for (const [id, stack] of Object.entries(state.stacks)) assert.ok(stack.length <= rules.thoughts[id].stack_limit, `${where} ${id}`);
  };

  test('2,000 random snapshots: one eligible result, bounded state, non-empty trace', () => {
    const seen = new Set();
    for (let i = 0; i < 2000; i++) {
      const values = randomValues(i + 1);
      const { state, decision, trace } = tick(null, values, 0, [], i + 1);
      const action = base.actions.find((item) => item.id === decision.action);
      assert.equal(action.mode, decision.mode, `case ${i}`);
      assert.ok(trace.modes.length === 16 && trace.actions.length > 0, `case ${i}`);
      assert.ok(Pip.GATES.includes(trace.gate));
      const chosen = trace.actions.find((item) => item.id === decision.action);
      assert.ok(chosen.eligible && chosen.retained, `case ${i}`);
      assert.equal(trace.draw, Pip.xorshift32(i + 1));
      bounded(state, `case ${i}`);
      if (values['veil.active'] !== false) {
        assert.ok(decision.template_key.startsWith('pet.safe.'), `case ${i}`);
        assert.deepEqual(decision.cta, [], `case ${i}`);
        assert.equal(decision.ghost, 'stay', `case ${i}`);
      }
      assert.ok(!/-0[,}\]]/.test(Pip.canonicalJson(state).replace(/[0-9.e]-0/g, '')), `case ${i}`);
      seen.add(decision.mode);
    }
    assert.ok(seen.size >= 5, `only ${seen.size} modes seen`);
  });

  test('thrash walks never exceed six switches an hour or leave a mode early', () => {
    const walked = ['board.global.pressure', 'board.current.pressure', 'pet.thoughts.stress_short', 'pet.thoughts.stress_long', 'pet.chem.energy', 'pet.chem.fuel'];
    for (let walk = 0; walk < 24; walk++) {
      let seed = walk + 1;
      const next = () => { seed = Pip.xorshift32(seed); return seed / 4294967296; };
      const values = Object.fromEntries(walked.map((key) => [key, next()]));
      let state = null;
      let mode = null;
      let since = 0;
      const changes = [];
      for (let minute = 0; minute < 720; minute++) {
        for (const key of walked.slice(0, 2)) values[key] = Math.min(1, Math.max(0, values[key] + (next() < 0.5 ? -0.01 : 0.01)));
        const facts = { 'board.global.pressure': values['board.global.pressure'], 'board.current.pressure': values['board.current.pressure'],
          'timeblock.in_focus': next() < 0.1, 'agents.online_count': next() < 0.3 ? 2 : 0, 'momentum.spoof_recent': next() < 0.05,
          'board.global.idle_hours': next() < 0.05 ? 30 : 1, 'deps.blocked_count': next() < 0.2 ? 1 : 0 };
        const result = tick(state, facts, minute === 0 ? 0 : 60, [], seed);
        state = result.state;
        if (mode !== null && result.decision.mode !== mode) {
          const left = base.modes.find((item) => item.id === mode);
          assert.ok(state.now_s - since >= left.min_dwell_s, `walk ${walk} left ${mode} after ${state.now_s - since}s`);
          changes.push(state.now_s);
          since = state.now_s;
        }
        mode = result.decision.mode;
      }
      for (const at of changes) assert.ok(changes.filter((other) => other > at - 3600 && other <= at).length <= 6, `walk ${walk}`);
    }
  });

  test('identical seeds and a midpoint save and resume give byte-identical canonical state', () => {
    const script = [];
    let seed = 7;
    let seq = 0;
    for (let i = 0; i < 300; i++) {
      seed = Pip.xorshift32(seed);
      const values = randomValues(seed);
      for (const key of Object.keys(values)) if (/^pet\.(chem|thoughts|memory|affinity)\./.test(key)) delete values[key];
      const events = [];
      if (i % 7 === 3) events.push({ seq: ++seq, thought: 'verified_ship' });
      if (i % 11 === 5) events.push({ seq: ++seq, thought: 'praise' }, { seq: ++seq, thought: 'meal' });
      if (i % 13 === 6) events.push({ seq: ++seq, thought: 'parcel' });
      script.push({ values, events, dt: i === 0 ? 0 : i % 50 === 0 ? 86400 : (seed % 900) + 1 });
    }
    const run = (resumeAt) => {
      let state = null;
      const out = [];
      script.forEach((step, index) => {
        if (index === resumeAt) state = JSON.parse(Pip.canonicalJson(state));
        const result = Pip.decide(rules, state, { values: step.values, events: step.events }, step.dt, state ? state.next_seed : 5);
        state = result.state;
        out.push(Pip.canonicalJson(result));
      });
      return out;
    };
    const straight = run(-1);
    assert.deepEqual(run(-1), straight);
    assert.deepEqual(run(150), straight);
    assert.deepEqual(run(1), straight);
    assert.equal(new Set(straight).size > 250, true);
  });

  test('two tabs polling the same revision agree, and a missed stretch equals one long tick of facts', () => {
    const start = tick(tick(null, {}, 0, [{ seq: 1, thought: 'meal' }]).state, { 'board.global.pressure': 0.7 }, 120);
    const fresh = { seq: 5, thought: 'praise' };
    const tabA = tick(copy(start.state), {}, 60, [fresh]);
    const tabB = tick(copy(start.state), {}, 60, [{ seq: 1, thought: 'meal' }, fresh]);
    assert.equal(Pip.canonicalJson(tabA), Pip.canonicalJson(tabB));
    assert.equal(tabA.state.stacks.meal.length, 1, 'the transient event is not replayed on polling');
  });

  test('canonical JSON sorts keys, keeps array order, is compact and has no negative zero', () => {
    assert.equal(Pip.canonicalJson({ b: -0, a: [1, -0, true, null], 'a.b': { z: 1, y: 'x' } }), '{"a":[1,0,true,null],"a.b":{"y":"x","z":1},"b":0}');
    assert.equal(Pip.canonicalJson({ n: 0.1 + 0.2, big: 1e21, s: 'é"' }), '{"big":1e+21,"n":0.30000000000000004,"s":"é\\""}');
    assert.equal(code(() => Pip.canonicalJson({ n: NaN })), 'literal');
    const { state } = tick(null, { 'pet.chem.tension': 0 }, 0, [{ seq: 1, thought: 'spoof_eye_roll' }]);
    const text = Pip.canonicalJson(state);
    assert.deepEqual(JSON.parse(text), state);
    assert.ok(!text.includes(' ') && !text.includes('-0,') && !text.includes('-0}'));
    const names = [...text.matchAll(/"(pet\.[a-z_.]+)":/g)].map((match) => match[1]);
    assert.deepEqual(names, [...names].sort());
  });

  test('saved fractions are rounded half up to one millionth', () => {
    assert.equal(Pip.roundTo(0.1234565, 6), 0.123457);
    assert.equal(Pip.roundTo(0.1234564999, 6), 0.123456);
    assert.equal(Pip.roundTo(-0.0000005, 6), -0.000001);
    assert.equal(Pip.roundTo(1.0000005, 6), 1.000001);
    assert.equal(Object.is(Pip.roundTo(-1e-9, 6), 0), true);
    assert.equal(Pip.roundTo(2.5, 0), 3);
    const { state } = tick(tick(null, { 'pet.chem.fuel': 0.9 }).state, {}, 12345);
    for (const value of Object.values(state.values)) {
      if (typeof value === 'number') assert.equal(value, Pip.roundTo(value, 6));
    }
  });

  test('decide is pure: frozen inputs, no wall clock, no platform randomness', () => {
    const freeze = (x) => { if (x && typeof x === 'object') { Object.values(x).forEach(freeze); Object.freeze(x); } return x; };
    const first = tick(null, { ...NUDGE_OK, ...STALE }, 0, [{ seq: 1, thought: 'praise' }]);
    const state = freeze(copy(first.state));
    const facts = freeze({ values: { ...NUDGE_OK, 'board.global.pressure': 0.8 }, events: [{ seq: 2, thought: 'meal' }] });
    const realNow = Date.now;
    const realRandom = Math.random;
    Date.now = () => { throw new Error('wall clock read'); };
    Math.random = () => { throw new Error('platform randomness read'); };
    try {
      const a = Pip.decide(rules, state, facts, 90, state.next_seed);
      const b = Pip.decide(rules, state, facts, 90, state.next_seed);
      assert.equal(Pip.canonicalJson(a), Pip.canonicalJson(b));
    } finally {
      Date.now = realNow;
      Math.random = realRandom;
    }
  });

  test('the module is buildless, CSP-safe and loads as a browser global', () => {
    const source = read('Assets/js/pip-engine.js');
    assert.ok(!/\beval\s*\(/.test(source), 'no eval');
    assert.ok(!/new\s+Function\b|\bFunction\s*\(/.test(source), 'no Function constructor');
    assert.ok(!/\b(?:require|import)\s*\(|^\s*import\s/m.test(source), 'no dependencies');
    assert.ok(!/setTimeout\s*\(\s*['"`]|document\.|window\.|fetch\s*\(|XMLHttpRequest|Date\.now|new Date|Math\.random/.test(source));
    const sandbox = {};
    sandbox.globalThis = sandbox;
    vm.runInNewContext(source, sandbox, { filename: 'pip-engine.js' });
    assert.equal(typeof sandbox.PipEngine.decide, 'function');
    assert.equal(sandbox.PipEngine.xorshift32(1), 270369);
    for (const name of ['Xorshift32', 'validateAndAssembleRules', 'decide', 'evaluateCurve', 'evalLogic', 'canonicalJson']) {
      assert.equal(typeof Pip[name], 'function', name);
    }
  });

  test('matches the PHP engine row for row when PHP is available', (t) => {
    const golden = join(root, 'tools/php-golden.php');
    if (!existsSync(golden) || !existsSync(join(root, 'Model/DecisionEngine.php'))) return t.skip('PHP engine not present');
    const php = spawnSync('php', [golden, '--count', '600'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (php.error || php.status !== 0) return t.skip('php is not runnable here');
    const packs = {};
    for (const slot of base.expansion_slots) {
      if (slot.id !== 'adversarial' && existsSync(join(root, 'Assets/rules', slot.file))) packs[slot.id] = load(`Assets/rules/${slot.file}`);
    }
    const full = Pip.validateAndAssembleRules(base, packs);
    // PHP writes an empty map as []. Compare with that folded away.
    const fold = (x) => (Array.isArray(x) ? (x.length ? x.map(fold) : null)
      : x && typeof x === 'object' ? (Object.keys(x).length ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, fold(x[key])])) : null) : x);
    let rows = 0;
    for (const line of php.stdout.split('\n').filter(Boolean)) {
      const row = JSON.parse(line);
      const got = Pip.decide(full, row.input.state, row.input.facts, row.input.dt, row.input.seed);
      assert.deepEqual(fold(got.decision), fold(row.expected.decision), row.case_id);
      assert.deepEqual(fold(got.state), fold(row.expected.state), row.case_id);
      assert.equal(got.trace.gate, row.expected.trace.gate, row.case_id);
      assert.equal(got.trace.draw, row.expected.trace.draw, row.case_id);
      assert.deepEqual(got.trace.suppressed, row.expected.trace.suppressed, row.case_id);
      assert.deepEqual(got.trace.modes, row.expected.trace.modes, row.case_id);
      assert.deepEqual(got.trace.actions.map(({ id, eligible, utility, retained }) => [id, eligible, utility, retained]),
        row.expected.trace.actions.map(({ id, eligible, utility, retained }) => [id, eligible, utility, retained]), row.case_id);
      rows++;
    }
    assert.equal(rows, 600);
  });
});

describe('pip.json character pack', () => {
  const stages = base.evolution.stages.map((stage) => stage.id);
  const poses = [...new Set(base.actions.map((action) => action.pose))];
  const accessories = base.evolution.accessories.map((item) => item.id);
  const { width, height } = pip.grid;
  const frame = (options) => Pip.composeFrame(pip, { strict: true, ...options });
  const ink = (rows) => rows.join('').split('#').length - 1;
  const box = (rows) => {
    const ys = rows.map((row, y) => (row.includes('#') ? y : -1)).filter((y) => y >= 0);
    const xs = rows.flatMap((row) => [...row].map((pixel, x) => (pixel === '#' ? x : -1)).filter((x) => x >= 0));
    return { top: Math.min(...ys), bottom: Math.max(...ys), left: Math.min(...xs), right: Math.max(...xs) };
  };

  test('declares the multi-character schema, the 1-bit palette and the Ghost halo rule', () => {
    assert.equal(pip.character_schema, '1.0.0');
    assert.equal(pip.id, 'pip');
    assert.equal(pip.name, 'Pip');
    assert.equal(pip.species, 'cat');
    assert.ok(Number.isInteger(width) && Number.isInteger(height));
    assert.deepEqual(pip.grid, { width: 24, height: 20 });
    assert.deepEqual(pip.palette, { paper: '#ECE6D8', ink: '#1B1A17' });
    assert.deepEqual(pip.legend, { '.': 'clear', '#': 'ink', o: 'paper' });
    assert.equal(pip.halo.color, 'paper');
    assert.equal(pip.halo.width, 1);
    assert.equal(pip.halo.neighbors, 8);
    assert.ok(pip.halo.surfaces.includes('ghost') && pip.halo.surfaces.every((surface) => base.surfaces.supported.includes(surface)));
    assert.equal(pip.rules_schema, base.schema_version);
    const summary = Pip.validateCharacter(pip, base);
    assert.deepEqual(summary.stages, stages);
    assert.equal(summary.poses.length, poses.length);
    assert.equal(JSON.stringify(pip).length < 40000, true, 'the pack stays small');
  });

  test('every sprite is a rectangle of valid pixels', () => {
    const check = (rows, where) => {
      assert.ok(Array.isArray(rows) && rows.length > 0, where);
      for (const row of rows) {
        assert.equal(row.length, rows[0].length, `${where} is not rectangular`);
        assert.ok(/^[.#o]+$/.test(row), `${where} has an invalid character in ${row}`);
      }
    };
    for (const [id, rows] of Object.entries(pip.sprites)) check(rows, id);
    for (const stage of stages) for (const [id, rows] of Object.entries(pip.stages[stage].sprites)) check(rows, `${stage}.${id}`);
    for (const face of Object.values(pip.faces)) {
      for (const part of ['eye_l', 'eye_r']) assert.deepEqual([pip.sprites[face[part]].length, pip.sprites[face[part]][0].length], [4, 4]);
      assert.deepEqual([pip.sprites[face.mouth].length, pip.sprites[face.mouth][0].length], [2, 4]);
    }
  });

  test('all four irreversible stages are present, in rules order, and each one grows', () => {
    assert.deepEqual(Object.keys(pip.stages), stages);
    assert.equal(stages.length, 4);
    const idle = stages.map((stage) => frame({ stage, pose: 'watch', frame: 0 }));
    const inks = idle.map(ink);
    const areas = idle.map((rows) => { const b = box(rows); return (b.bottom - b.top + 1) * (b.right - b.left + 1); });
    for (let i = 1; i < stages.length; i++) {
      assert.ok(inks[i] > inks[i - 1], `${stages[i]} has more ink than ${stages[i - 1]}: ${inks}`);
      assert.ok(areas[i] > areas[i - 1], `${stages[i]} has a larger silhouette than ${stages[i - 1]}: ${areas}`);
    }
    assert.equal(new Set(idle.map((rows) => rows.join('\n'))).size, 4);
    for (const rows of idle) assert.equal(box(rows).bottom, height - 1, 'every stage stands on the floor');
    for (const stage of stages) assert.ok(pip.stages[stage].charm.length > 10 && pip.stages[stage].label, stage);
  });

  test('every pose the rules name has 2 to 4 distinct rectangular frames at every stage', () => {
    assert.equal(poses.length, 34);
    assert.deepEqual(Object.keys(pip.poses).sort(), [...poses].sort(), 'no pose is missing and none is orphaned');
    const looks = new Map();
    for (const pose of poses) {
      const frames = pip.poses[pose].frames;
      assert.ok(frames.length >= 2 && frames.length <= 4, `${pose} has ${frames.length} frames`);
      assert.ok(Number.isInteger(pip.poses[pose].ms) && pip.poses[pose].ms >= 100, pose);
      for (const stage of stages) {
        const drawn = frames.map((_, index) => frame({ stage, pose, frame: index }));
        for (const rows of drawn) {
          assert.equal(rows.length, height, `${stage}/${pose}`);
          for (const row of rows) {
            assert.equal(row.length, width, `${stage}/${pose}`);
            assert.ok(/^[.#o]+$/.test(row), `${stage}/${pose} has an invalid character`);
          }
          assert.ok(ink(rows) >= 60, `${stage}/${pose} is drawn`);
          assert.ok(rows.join('').includes('o'), `${stage}/${pose} has a face`);
        }
        assert.ok(new Set(drawn.map((rows) => rows.join('\n'))).size >= 2, `${stage}/${pose} animates`);
        if (stage === 'steward') looks.set(pose, drawn.map((rows) => rows.join('\n')).join('\n\n'));
      }
    }
    assert.equal(new Set(looks.values()).size, poses.length, 'no two poses share an animation');
    assert.deepEqual(frame({ stage: 'sprout', pose: 'hop', frame: 4 }), frame({ stage: 'sprout', pose: 'hop', frame: 1 }), 'frames wrap');
  });

  test('every accessory in the rules is layerable on every stage without clipping', () => {
    const ids = pip.accessories.map((item) => item.id);
    assert.deepEqual(ids, accessories, 'same accessories, in the rules layering order');
    for (const stage of stages) {
      const bare = frame({ stage, pose: 'watch', frame: 0 }).join('\n');
      for (const id of accessories) {
        const worn = frame({ stage, pose: 'watch', frame: 0, accessories: [id] }).join('\n');
        assert.notEqual(worn, bare, `${id} is visible on ${stage}`);
      }
      for (const pose of poses) {
        for (let index = 0; index < pip.poses[pose].frames.length; index++) {
          const rows = frame({ stage, pose, frame: index, accessories });
          assert.equal(rows.length, height);
          for (const id of accessories) frame({ stage, pose, frame: index, accessories: [id] });
        }
      }
    }
    const capOnly = frame({ stage: 'builder', pose: 'watch', frame: 0, accessories: ['bosun_cap'] });
    const both = frame({ stage: 'builder', pose: 'watch', frame: 0, accessories: ['bosun_cap', 'headphones'] });
    assert.notDeepEqual(both, capOnly, 'headphones layer over the cap');
    assert.ok(ink(both) > ink(capOnly) - 14);
  });

  test('the names in the brief resolve, lit and unlit lanterns differ, and animated accessories move', () => {
    for (const name of ['bosun_cap', 'bosun_lantern_lit', 'bosun_lantern_unlit', 'timeblock_headphones', 'streak_loose_thread', 'streak_new_bud', 'streak_badge']) {
      const id = pip.aliases[name] ?? name;
      assert.ok(accessories.includes(id), `${name} resolves to a rules accessory`);
      assert.notDeepEqual(frame({ stage: 'courier', pose: 'watch', frame: 0, accessories: [name] }), frame({ stage: 'courier', pose: 'watch', frame: 0 }), name);
    }
    const unlit = frame({ stage: 'steward', pose: 'watch', frame: 0, accessories: ['bosun_lantern_unlit'] });
    const lit = frame({ stage: 'steward', pose: 'watch', frame: 0, accessories: ['lantern', 'lantern_glow'] });
    assert.notDeepEqual(lit, unlit);
    assert.ok(ink(lit) > ink(unlit), 'the lit lantern throws rays');
    for (const id of ['lantern_glow', 'milestone_spark', 'return_wave']) {
      assert.notDeepEqual(frame({ stage: 'steward', pose: 'watch', frame: 0, accessories: [id] }).join(''),
        frame({ stage: 'steward', pose: 'watch', frame: 1, accessories: [id] }).join('').replace(/x/g, ''), id);
    }
    const lifted = frame({ stage: 'steward', pose: 'lantern', frame: 0, accessories: ['lantern'] });
    const resting = frame({ stage: 'steward', pose: 'watch', frame: 0, accessories: ['lantern'] });
    assert.ok(lifted.findIndex((row) => row.startsWith('.##.')) < resting.findIndex((row) => row.startsWith('.##.')), 'the lantern pose lifts the worn lantern');
  });

  test('the halo wraps every ink pixel in one pixel of paper and nothing else', () => {
    const rows = frame({ stage: 'steward', pose: 'hop', frame: 1, accessories });
    const out = Pip.halo(rows);
    assert.equal(out.length, height + 2);
    assert.ok(out.every((row) => row.length === width + 2));
    const at = (x, y) => (y < 0 || x < 0 || y >= out.length || x >= out[0].length ? '.' : out[y][x]);
    for (let y = 0; y < out.length; y++) {
      for (let x = 0; x < out[0].length; x++) {
        const near = [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => at(x + dx, y + dy)));
        if (at(x, y) === '#') {
          assert.ok(!near.includes('.'), `ink at ${x},${y} touches the page`);
          assert.equal(rows[y - 1][x - 1], '#');
        } else if (at(x, y) === '.') {
          assert.ok(!near.includes('#'));
        } else if (rows[y - 1]?.[x - 1] !== 'o') {
          assert.ok(near.includes('#'), `stray paper at ${x},${y}`);
        }
      }
    }
    assert.deepEqual(Pip.halo(['#']), ['ooo', 'o#o', 'ooo']);
    assert.deepEqual(Pip.halo(['.']), ['...', '...', '...']);
  });

  test('the mini icon is a 16 by 16 status glyph with a state for every tier', () => {
    const icon = pip.mini_icon;
    assert.ok([16, 20].includes(icon.grid.width) && icon.grid.width === icon.grid.height);
    assert.ok(Object.hasOwn(icon.states, icon.default));
    for (const tier of ['ambient', 'glance', 'nudge']) assert.ok(Object.hasOwn(icon.states, icon.tiers[tier]), tier);
    for (const [pose, state] of Object.entries(icon.poses)) assert.ok(poses.includes(pose) && Object.hasOwn(icon.states, state), pose);
    const looks = new Set();
    for (const [id, rows] of Object.entries(icon.states)) {
      assert.equal(rows.length, icon.grid.height, id);
      for (const row of rows) {
        assert.equal(row.length, icon.grid.width, id);
        assert.ok(/^[.#o]+$/.test(row), id);
      }
      assert.ok(ink(rows) > 90 && rows.join('').includes('o'), id);
      assert.ok(!rows[0].includes('#') && !rows.at(-1).includes('#') && rows.every((row) => row[0] === '.' && row.at(-1) === '.'), `${id} leaves room for its halo`);
      looks.add(rows.join('\n'));
    }
    assert.equal(looks.size, Object.keys(icon.states).length);
  });

  test('a pack that cannot stand in for the core character is rejected', () => {
    const broken = (change) => { const bad = copy(pip); change(bad); return code(() => Pip.validateCharacter(bad, base)); };
    assert.equal(broken((c) => { delete c.poses.groom; }), 'character');
    assert.equal(broken((c) => { delete c.stages.steward; }), 'character');
    assert.equal(broken((c) => { c.accessories.pop(); }), 'character');
    assert.equal(broken((c) => { c.sprites.heart[0] = '#.'; }), 'character');
    assert.equal(broken((c) => { c.sprites.heart[0] = '#x#'; }), 'character');
    assert.equal(broken((c) => { c.poses.walk.frames = [c.poses.walk.frames[0]]; }), 'character');
    assert.equal(broken((c) => { c.poses.watch.frames = [c.poses.watch.frames[0], c.poses.watch.frames[0]]; }), 'character');
    assert.equal(broken((c) => { c.stages.steward.rigs.sit.layers[2][3] = -3; }), 'clipped');
    assert.equal(broken((c) => { c.character_schema = '2.0.0'; }), 'character');
    assert.equal(broken((c) => { c.palette.ink = 'black'; }), 'character');
    assert.equal(broken((c) => { c.mini_icon.states.idle.pop(); }), 'character');
    // A second character needs nothing but its own file: same sections, different art.
    const twin = copy(pip);
    twin.id = 'bobbin';
    twin.name = 'Bobbin';
    twin.sprites.eye_open = ['oooo', 'o##o', 'o##o', 'oooo'];
    assert.equal(Pip.validateCharacter(twin, base).poses.length, poses.length);
  });
});
