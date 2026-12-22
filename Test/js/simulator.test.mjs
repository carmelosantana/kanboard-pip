import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXPECTED_ENGINE_CONTRACT,
  xorshift32Step,
  canonicalJsonRef,
  evaluateCurveRef,
  loadRulesAndPacks,
  validateScenariosPack,
  loadEngine,
  runSuite1Curves,
  runSuite2Properties,
  runSuite3Boundaries,
  runSuite4Coverage,
  runSuite5DeadBranches,
  runSuite6Thrash,
  runSuite7Hysteresis,
  runSuite8Chatter,
  runSuite9Homeostasis,
  runSuite10AntiGaming,
  runSuite11Replay,
  runSuite12Golden,
  runSuite13Flavor,
} from '../../tools/sim.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const ENGINE_PATH = path.join(PLUGIN_ROOT, 'Assets', 'js', 'pip-engine.js');
const PHP_GOLDEN_PATH = path.join(PLUGIN_ROOT, 'tools', 'php-golden.php');

const { rules, packs } = loadRulesAndPacks();
const engine = loadEngine(ENGINE_PATH, rules, packs);
const phpGoldenExists = fs.existsSync(PHP_GOLDEN_PATH);

test('packs/scenarios.json strictly satisfies rules-v1.json and expansion_slots', () => {
  assert.ok(packs.scenarios, 'Assets/rules/packs/scenarios.json must exist');
  const report = validateScenariosPack(rules, packs.scenarios);
  assert.deepEqual(report.errors, [], `Validation errors: ${report.errors.join('; ')}`);
  assert.equal(report.valid, true);
  assert.ok(report.stats.count >= 80, `Expected at least 80 scenarios, got ${report.stats.count}`);
  assert.ok(report.stats.count <= 256, `Expected at most 256 scenarios, got ${report.stats.count}`);
  assert.deepEqual(
    report.stats.uncoveredModes,
    [],
    `All 16 modes must be covered by scenarios.json; missing: ${report.stats.uncoveredModes.join(', ')}`
  );
});

test('PRNG xorshift32 and canonical JSON reference primitives match TREE-SPEC', () => {
  const s1 = xorshift32Step(1);
  const s2 = xorshift32Step(s1);
  assert.equal(s1, 270369, 'Seed 1 must produce 270369');
  assert.equal(s2, 67634689, 'Second step from seed 1 must produce 67634689');
  assert.equal(xorshift32Step(0), 270369, 'Seed 0 must map to 1 and produce 270369');
  assert.equal(canonicalJsonRef({ b: -0, a: [1, -0, true, null] }), '{"a":[1,0,true,null],"b":0}');
  assert.equal(evaluateCurveRef({ type: 'logistic', s: 8, c: 0.45 }, 0), 0);
  assert.equal(evaluateCurveRef({ type: 'logistic', s: 8, c: 0.45 }, 1), 1);
  assert.equal(evaluateCurveRef({ type: 'logit', epsilon: 0.01 }, 0.5), 0.5);
});

test('Engine export contract check (when Assets/js/pip-engine.js is present)', (t) => {
  if (!fs.existsSync(ENGINE_PATH)) {
    t.skip(`Assets/js/pip-engine.js not yet on disk; expected exports: { ${EXPECTED_ENGINE_CONTRACT.join(', ')} }`);
    return;
  }
  assert.equal(engine.available, true, engine.reason);
  assert.equal(engine.stepRng(1), 270369, 'Engine Xorshift32(1) must return 270369');
  assert.equal(engine.stepRng(270369), 67634689, 'Engine Xorshift32(270369) must return 67634689');
});

test('Suite #1: Curves (endpoints, inversion, monotonicity, 1,000 samples)', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = runSuite1Curves(rules, engine);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #2: 10,000 Properties (absent plugins, hidden scopes, all surfaces)', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = runSuite2Properties(rules, engine, 10000);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #3: Pairwise Boundaries (min, theta±eps, max, unknown, settlement, streaks)', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = runSuite3Boundaries(rules, engine);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #4: Full Coverage (core + pack scenarios, all 16 modes, all 39 actions, all gates)', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = runSuite4Coverage(rules, packs, engine);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #5: Dead-Branch & AST Prover (interval/enum intersection + loader rejections)', () => {
  const res = runSuite5DeadBranches(rules, engine.available ? engine : null);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
  assert.equal(res.metrics.modesProvedReachable, 16);
  assert.equal(res.metrics.actionsProvedReachable, 39);
});

test('Suite #6: 1,000 x 2,880-tick Thrash Walks (<=6 switches/hr, no early return)', async (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = await runSuite6Thrash(rules, engine, { seed: 1, thrashWalks: 1000, thrashTicks: 2880 });
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #7: Pressure Hysteresis 0->1->0 Sweep (exactly 2 changes, exit < 0.50)', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = runSuite7Hysteresis(rules, engine, 1);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #8: 10,000-tick Chatter Noise (±0.02 at each isolated continuous threshold)', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = runSuite8Chatter(rules, engine, 1);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #9: 365d+90d Homeostasis & Streak Reset (relaxation, 8+8 bounds, human-only bond)', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = runSuite9Homeostasis(rules, engine, 1);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #10: Anti-Gaming & XP/Momentum Fixtures (G/F/S/D ±1s, receipts, bursts, 500 parcels)', () => {
  const res = runSuite10AntiGaming(rules, engine.available ? engine : null, 1);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #11: Save/Resume Replay Byte-Identity (midpoint, simultaneous tabs, missed days)', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = runSuite11Replay(rules, engine, 1);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #12: 5,000-Row PHP<->Node Golden Parity', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  if (!phpGoldenExists) {
    t.skip(`tools/php-golden.php not yet on disk (${PHP_GOLDEN_PATH})`);
    return;
  }
  const res = runSuite12Golden(rules, engine, PHP_GOLDEN_PATH, 5000);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});

test('Suite #13: Flavor Isolation & Veil Guard (off, timeout, hostile stub, Veil safe copy)', (t) => {
  if (!engine.available) {
    t.skip(engine.reason);
    return;
  }
  const res = runSuite13Flavor(rules, engine, 1);
  assert.equal(res.passed, true, JSON.stringify(res.failure));
});
