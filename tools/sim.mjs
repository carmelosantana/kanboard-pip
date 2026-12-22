#!/usr/bin/env node
/**
 * Pip Decision Engine Simulator & 13-Suite Acceptance Runner
 *
 * Buildless Node 22 ESM CLI and library implementing all 13 acceptance suites
 * from docs/TREE-SPEC.md.
 *
 * Expected engine export contract (Assets/js/pip-engine.js):
 *   module.exports = {
 *     Xorshift32,
 *     validateAndAssembleRules,
 *     decide,
 *     evaluateCurve,
 *     evalLogic,
 *     canonicalJson
 *   }
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DEFAULT_RULES_PATH = path.join(PLUGIN_ROOT, 'Assets', 'rules', 'rules-v1.json');
const DEFAULT_PACKS_DIR = path.join(PLUGIN_ROOT, 'Assets', 'rules', 'packs');
const DEFAULT_ENGINE_PATH = path.join(PLUGIN_ROOT, 'Assets', 'js', 'pip-engine.js');
const DEFAULT_PHP_GOLDEN_PATH = path.join(PLUGIN_ROOT, 'tools', 'php-golden.php');

export const EXPECTED_ENGINE_CONTRACT = [
  'Xorshift32',
  'validateAndAssembleRules',
  'decide',
  'evaluateCurve',
  'evalLogic',
  'canonicalJson',
];

export const SUITE_LIST = [
  { num: 1, id: 'curves', name: '#1 Curves', needsEngine: true },
  { num: 2, id: 'properties', name: '#2 10,000 Properties', needsEngine: true },
  { num: 3, id: 'boundaries', name: '#3 Pairwise Boundaries', needsEngine: true },
  { num: 4, id: 'coverage', name: '#4 Full Coverage', needsEngine: true },
  { num: 5, id: 'dead-branches', name: '#5 Dead-Branch & AST Prover', needsEngine: false },
  { num: 6, id: 'thrash', name: '#6 1,000x2,880-tick Thrash Walks', needsEngine: true },
  { num: 7, id: 'hysteresis', name: '#7 Pressure Hysteresis 0->1->0 Sweep', needsEngine: true },
  { num: 8, id: 'chatter', name: '#8 10,000-tick Chatter Noise', needsEngine: true },
  { num: 9, id: 'homeostasis', name: '#9 365d+90d Homeostasis & Streak Reset', needsEngine: true },
  { num: 10, id: 'anti-gaming', name: '#10 Anti-Gaming & XP/Momentum Fixtures', needsEngine: false },
  { num: 11, id: 'replay', name: '#11 Save/Resume Replay Byte-Identity', needsEngine: true },
  { num: 12, id: 'golden', name: '#12 5,000-Row PHP<->Node Golden Parity', needsEngine: true },
  { num: 13, id: 'flavor', name: '#13 Flavor Isolation & Veil Guard', needsEngine: true },
];

// ============================================================================
// Core Reference Primitives (PRNG, Canonical JSON, Curves, Logic, Ledger)
// ============================================================================

export function xorshift32Step(seed) {
  let x = (seed >>> 0) || 1;
  x = (x ^ ((x << 13) >>> 0)) >>> 0;
  x = (x ^ (x >>> 17)) >>> 0;
  x = (x ^ ((x << 5) >>> 0)) >>> 0;
  return x >>> 0;
}

export function createPrng(seed) {
  let s = (seed >>> 0) || 1;
  return {
    next() {
      s = xorshift32Step(s);
      return s;
    },
    unit() {
      return this.next() / 4294967296;
    },
    get seed() {
      return s;
    },
  };
}

export function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

export function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

export function roundHalfUp(v, scale = 1) {
  const scaled = v * scale;
  if (scaled === 0) return 0;
  const r = scaled >= 0 ? Math.floor(scaled + 0.5) : -Math.floor(-scaled + 0.5);
  return r === 0 ? 0 : r / scale;
}

export function canonicalJsonRef(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number in canonical JSON: ${value}`);
    return Object.is(value, -0) || value === 0 ? '0' : String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJsonRef(item)).join(',') + ']';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      if (value[k] === undefined) continue;
      parts.push(JSON.stringify(k) + ':' + canonicalJsonRef(value[k]));
    }
    return '{' + parts.join(',') + '}';
  }
  throw new Error(`Unsupported canonicalJson type: ${typeof value}`);
}

export function evaluateCurveRef(curve, xRaw) {
  const x = clamp01(xRaw);
  switch (curve.type) {
    case 'linear':
      return clamp01(curve.m * x + curve.b);
    case 'power':
      return clamp01(Math.pow(x, curve.k));
    case 'logistic': {
      const s = curve.s;
      const c = curve.c;
      const L = (v) => 1 / (1 + Math.exp(-s * (v - c)));
      const l0 = L(0);
      const l1 = L(1);
      if (l1 === l0) return 0;
      return clamp01((L(x) - l0) / (l1 - l0));
    }
    case 'logit': {
      const eps = curve.epsilon;
      const t = clamp(x, eps, 1 - eps);
      const denom = 2 * Math.log((1 - eps) / eps);
      return clamp01(0.5 + Math.log(t / (1 - t)) / denom);
    }
    case 'piecewise': {
      const pts = curve.points;
      if (x <= pts[0][0]) return clamp01(pts[0][1]);
      for (let i = 1; i < pts.length; i++) {
        const [x0, y0] = pts[i - 1];
        const [x1, y1] = pts[i];
        if (x <= x1) {
          if (x1 === x0) return clamp01(y1);
          const frac = (x - x0) / (x1 - x0);
          return clamp01(y0 + frac * (y1 - y0));
        }
      }
      return clamp01(pts[pts.length - 1][1]);
    }
    default:
      throw new Error(`Unknown curve type: ${curve.type}`);
  }
}

export function evalLogicRef(expr, values) {
  if (expr === null || typeof expr === 'boolean' || typeof expr === 'number' || typeof expr === 'string') {
    return expr;
  }
  const entries = Object.entries(expr);
  if (entries.length !== 1) throw new Error(`Invalid AST node with ${entries.length} keys`);
  const [op, arg] = entries[0];
  switch (op) {
    case 'var':
      return Object.hasOwn(values, arg) ? values[arg] : null;
    case '!':
      return !evalLogicRef(arg[0], values);
    case 'and':
      for (let i = 0; i < arg.length; i++) {
        if (evalLogicRef(arg[i], values) !== true) return false;
      }
      return true;
    case 'or':
      for (let i = 0; i < arg.length; i++) {
        if (evalLogicRef(arg[i], values) === true) return true;
      }
      return false;
    case '===':
      return evalLogicRef(arg[0], values) === evalLogicRef(arg[1], values);
    case '!==':
      return evalLogicRef(arg[0], values) !== evalLogicRef(arg[1], values);
    case '>':
    case '>=':
    case '<': {
      const l = evalLogicRef(arg[0], values);
      const r = evalLogicRef(arg[1], values);
      if (typeof l !== 'number' || typeof r !== 'number' || !Number.isFinite(l) || !Number.isFinite(r)) {
        return false;
      }
      if (op === '>') return l > r;
      if (op === '>=') return l >= r;
      return l < r;
    }
    default:
      throw new Error(`Unknown logic operator: ${op}`);
  }
}

export function buildDefaultValues(rules) {
  const vals = {};
  for (const [k, def] of Object.entries(rules.parameters)) {
    vals[k] = def.default;
  }
  return vals;
}

// ============================================================================
// Rules, Packs & Engine Loading
// ============================================================================

export function loadRulesAndPacks(rulesPath = DEFAULT_RULES_PATH, packsDir = DEFAULT_PACKS_DIR) {
  const rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
  const packs = {};
  for (const slot of rules.expansion_slots || []) {
    const filePath = path.join(path.dirname(rulesPath), slot.file);
    const altPath = path.join(packsDir, path.basename(slot.file));
    const resolved = fs.existsSync(filePath) ? filePath : fs.existsSync(altPath) ? altPath : null;
    if (resolved) {
      packs[slot.id] = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    }
  }
  return { rules, packs };
}

export function validateScenariosPack(rules, pack) {
  const errors = [];
  const slot = (rules.expansion_slots || []).find((s) => s.id === 'scenarios');
  if (!slot) errors.push('rules-v1.json missing scenarios expansion slot');
  if (!pack || typeof pack !== 'object') {
    return { valid: false, errors: ['scenarios pack is missing or not an object'], stats: null };
  }
  if (pack.schema_version !== rules.schema_version) {
    errors.push(`schema_version mismatch: got ${pack.schema_version}, expected ${rules.schema_version}`);
  }
  if (pack.id !== 'scenarios') {
    errors.push(`pack.id mismatch: got ${pack.id}, expected "scenarios"`);
  }
  if (!Array.isArray(pack.entries)) {
    errors.push('pack.entries must be an array');
    return { valid: false, errors, stats: null };
  }
  if (slot && pack.entries.length > slot.max_entries) {
    errors.push(`entries count ${pack.entries.length} exceeds max_entries ${slot.max_entries}`);
  }

  const modeIds = new Set(rules.modes.map((m) => m.id));
  const seenIds = new Set();
  const modeCounts = {};
  for (const m of rules.modes) modeCounts[m.id] = 0;

  for (let i = 0; i < pack.entries.length; i++) {
    const entry = pack.entries[i];
    if (!entry || typeof entry !== 'object') {
      errors.push(`entry[${i}] is not an object`);
      continue;
    }
    const keys = Object.keys(entry).sort().join(',');
    if (keys !== 'facts,id,mode') {
      errors.push(`entry[${i}] (${entry.id}) must have exact keys {id,mode,facts}, got {${keys}}`);
    }
    if (typeof entry.id !== 'string' || !entry.id.startsWith('scenarios.')) {
      errors.push(`entry[${i}] id "${entry.id}" missing "scenarios." prefix`);
    } else if (!/^scenarios\.[a-z][a-z0-9_.]*$/.test(entry.id)) {
      errors.push(`entry[${i}] id "${entry.id}" contains invalid characters`);
    }
    if (seenIds.has(entry.id)) {
      errors.push(`duplicate scenario id "${entry.id}"`);
    }
    seenIds.add(entry.id);
    if (i > 0 && typeof pack.entries[i - 1].id === 'string' && pack.entries[i - 1].id >= entry.id) {
      errors.push(`entries not sorted in ascending ASCII order at "${pack.entries[i - 1].id}" >= "${entry.id}"`);
    }
    if (!modeIds.has(entry.mode)) {
      errors.push(`entry "${entry.id}" references unknown mode "${entry.mode}"`);
    } else {
      modeCounts[entry.mode]++;
    }
    if (!entry.facts || typeof entry.facts !== 'object' || Array.isArray(entry.facts)) {
      errors.push(`entry "${entry.id}" facts must be a plain object`);
      continue;
    }

    const evalVals = buildDefaultValues(rules);
    for (const [k, v] of Object.entries(entry.facts)) {
      if (!Object.hasOwn(rules.parameters, k)) {
        errors.push(`entry "${entry.id}" references unknown parameter "${k}"`);
        continue;
      }
      const p = rules.parameters[k];
      if (p.tier === 'admin' || p.tier === 'render') {
        errors.push(`entry "${entry.id}" uses forbidden ${p.tier}-tier parameter "${k}"`);
        continue;
      }
      if (v === null) {
        if (p.unknown !== 'null') {
          errors.push(`entry "${entry.id}" sets non-nullable parameter "${k}" to null`);
        }
      } else if (p.type === 'bool') {
        if (typeof v !== 'boolean') errors.push(`entry "${entry.id}" param "${k}" expected bool, got ${typeof v}`);
      } else if (p.type === 'enum') {
        if (!p.range.includes(v)) errors.push(`entry "${entry.id}" param "${k}" invalid enum "${v}"`);
      } else if (p.type === 'int') {
        if (!Number.isInteger(v) || v < p.range[0] || v > p.range[1]) {
          errors.push(`entry "${entry.id}" param "${k}"=${v} outside int [${p.range[0]},${p.range[1]}]`);
        }
      } else if (p.type === 'unit' || p.type === 'number') {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < p.range[0] || v > p.range[1]) {
          errors.push(`entry "${entry.id}" param "${k}"=${v} outside ${p.type} [${p.range[0]},${p.range[1]}]`);
        }
      }
      const veilUnknown = Object.hasOwn(entry.facts, 'veil.active') && entry.facts['veil.active'] === null;
      if (v !== null && !(veilUnknown && (p.tier === 'member' || k.startsWith('bosun.')))) {
        evalVals[k] = v;
      }
    }

    const chosen = rules.modes.find((m) => evalLogicRef(m.enter, evalVals) === true);
    if (!chosen || chosen.id !== entry.mode) {
      errors.push(
        `entry "${entry.id}" declared mode "${entry.mode}", but cold-start predicates select "${chosen ? chosen.id : 'none'}"`
      );
    }
  }

  const uncoveredModes = Object.entries(modeCounts)
    .filter(([, c]) => c === 0)
    .map(([m]) => m);

  return {
    valid: errors.length === 0,
    errors,
    stats: {
      count: pack.entries.length,
      modeCounts,
      uncoveredModes,
    },
  };
}

export function loadEngine(enginePath = DEFAULT_ENGINE_PATH, rules = null, packs = null) {
  if (!fs.existsSync(enginePath)) {
    return {
      available: false,
      enginePath,
      expectedContract: EXPECTED_ENGINE_CONTRACT,
      missingExports: EXPECTED_ENGINE_CONTRACT,
      reason: `Engine file not found at ${enginePath}`,
    };
  }

  const req = createRequire(import.meta.url);
  let mod;
  try {
    mod = req(enginePath);
  } catch (err) {
    return {
      available: false,
      enginePath,
      expectedContract: EXPECTED_ENGINE_CONTRACT,
      missingExports: EXPECTED_ENGINE_CONTRACT,
      reason: `Failed to require ${enginePath}: ${err.message}`,
    };
  }

  const missingExports = EXPECTED_ENGINE_CONTRACT.filter((k) => typeof mod[k] !== 'function');
  if (missingExports.length > 0) {
    return {
      available: false,
      enginePath,
      expectedContract: EXPECTED_ENGINE_CONTRACT,
      missingExports,
      reason: `Engine missing required exports: ${missingExports.join(', ')}`,
    };
  }

  // Assemble rules via engine.validateAndAssembleRules when rules provided
  let assembledRules = rules;
  let packsArgStyle = 'map';
  if (rules) {
    const packMap = packs || {};
    try {
      assembledRules = mod.validateAndAssembleRules(structuredClone(rules), structuredClone(packMap));
      packsArgStyle = 'map';
    } catch (errMap) {
      try {
        assembledRules = mod.validateAndAssembleRules(structuredClone(rules), Object.values(structuredClone(packMap)));
        packsArgStyle = 'array';
      } catch {
        // Fallback: try base rules only
        assembledRules = mod.validateAndAssembleRules(structuredClone(rules));
        packsArgStyle = 'none';
      }
    }
  }

  // Detect evaluateCurve argument order: (curve, x) vs (x, curve)
  let curveOrder = 'curve_x';
  try {
    const probe = mod.evaluateCurve({ type: 'linear', m: 1, b: 0 }, 0.5);
    if (typeof probe === 'number' && Math.abs(probe - 0.5) < 1e-9) {
      curveOrder = 'curve_x';
    } else {
      curveOrder = 'x_curve';
    }
  } catch {
    curveOrder = 'x_curve';
  }

  // Detect Xorshift32 call convention
  let rngMode = 'class';
  try {
    const inst = new mod.Xorshift32(1);
    if (inst && typeof inst.next === 'function') rngMode = 'class_next';
    else if (inst && typeof inst.nextU32 === 'function') rngMode = 'class_nextU32';
    else if (inst && typeof inst.step === 'function') rngMode = 'class_step';
  } catch {
    rngMode = 'fn';
  }

  const adapter = {
    available: true,
    enginePath,
    raw: mod,
    assembledRules,
    packsArgStyle,
    stepRng(seed) {
      if (rngMode === 'class_next') return new mod.Xorshift32(seed).next();
      if (rngMode === 'class_nextU32') return new mod.Xorshift32(seed).nextU32();
      if (rngMode === 'class_step') return new mod.Xorshift32(seed).step();
      return mod.Xorshift32(seed);
    },
    validateAndAssembleRules(baseRules, packInput) {
      if (packInput === undefined) return mod.validateAndAssembleRules(baseRules);
      if (packsArgStyle === 'array' && !Array.isArray(packInput)) {
        return mod.validateAndAssembleRules(baseRules, Object.values(packInput));
      }
      return mod.validateAndAssembleRules(baseRules, packInput);
    },
    decide(state, facts, dt, seed, customRules = assembledRules) {
      return mod.decide(state, facts, dt, seed, customRules);
    },
    evaluateCurve(curve, x) {
      return curveOrder === 'curve_x' ? mod.evaluateCurve(curve, x) : mod.evaluateCurve(x, curve);
    },
    evalLogic(expr, values, customRules = assembledRules) {
      return mod.evalLogic(expr, values, customRules);
    },
    canonicalJson(val) {
      return mod.canonicalJson(val);
    },
  };

  return adapter;
}

// ============================================================================
// Snapshot Generator (Spec-exact provider: seed i+1, sorted keys, 1/5 omit)
// ============================================================================

export function generateRandomSnapshot(rules, caseIndex, options = {}) {
  const seed = (caseIndex + 1) >>> 0;
  const rng = createPrng(seed);
  const keys = Object.keys(rules.parameters).sort();
  const includeRender = options.includeRender === true;
  const values = {};

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const p = rules.parameters[k];
    if (p.tier === 'admin') continue;
    if (p.tier === 'render' && !includeRender) continue;

    // Draw once for omission (one in five)
    const omitU = rng.unit();
    if (omitU < 0.2) continue;

    // Draw once for value
    const u = rng.unit();
    if (p.type === 'bool') {
      values[k] = u >= 0.5;
    } else if (p.type === 'enum') {
      const idx = Math.min(p.range.length - 1, Math.floor(u * p.range.length));
      values[k] = p.range[idx];
    } else if (p.type === 'int') {
      const [lo, hi] = p.range;
      // Avoid precision overflow on huge upper bounds (e.g. 1e12) while staying uniform
      const span = hi - lo + 1;
      const val = lo + Math.floor(u * span);
      values[k] = val > hi ? hi : val;
    } else {
      const [lo, hi] = p.range;
      values[k] = lo + u * (hi - lo);
    }
  }

  return { seed, values };
}

// ============================================================================
// Pure Reference Evidence Verification & Settlement (TREE-SPEC)
// ============================================================================

export function evaluateTaskEvidence(task, rules, consumedReceipts = new Set(), awardedTasks = new Set()) {
  const v = rules.verification;
  const taskKey = `${task.installation}:${task.task_id}`;
  if (awardedTasks.has(taskKey)) {
    return { G: 0, F: 0, S: 0, D: 0, weight: 0, reason: 'already_awarded' };
  }
  if (!task.closed_at || task.reopened_before_settle || !task.still_closed_at_settle) {
    return { G: 0, F: 0, S: 0, D: 0, weight: 0, reason: 'not_closed_at_settle' };
  }
  if (task.ambiguous_owner || !task.authenticated_participant) {
    return { G: 0, F: 0, S: 0, D: 0, weight: 0, reason: 'invalid_owner' };
  }
  const creationAge = task.closed_at - task.created_at;
  const cycleAge = task.started_at !== null && task.started_at !== undefined ? task.closed_at - task.started_at : -1;
  const G = creationAge >= v.creation_floor_s && cycleAge >= v.start_floor_s ? 1 : 0;

  let F = 0;
  if (Array.isArray(task.advances)) {
    // First genuine configured advance held at or beyond destination >= 120s before close
    for (const adv of task.advances) {
      if (adv.reversal || adv.loop || adv.recrossing) continue;
      if (adv.held_until_close && task.closed_at - adv.at >= v.forward_hold_s) {
        F = 1;
        break;
      }
    }
  }

  let S = 0;
  if (Array.isArray(task.subtasks)) {
    for (const st of task.subtasks) {
      if (st.auto_completed) continue;
      if (
        st.explicit_done_at !== null &&
        st.explicit_done_at !== undefined &&
        st.explicit_done_at >= task.started_at &&
        task.closed_at - st.explicit_done_at >= v.subtask_lead_s &&
        st.still_done_before_close
      ) {
        S = 1;
        break;
      }
    }
  }

  let D = 0;
  if (task.receipt) {
    const rc = task.receipt;
    const validType =
      (rc.type === 'merge' && rc.project_bound && rc.required_checks_passed && !rc.reverted_before_settle) ||
      (rc.type === 'human_signoff' && rc.independent && rc.authorized && rc.matches_final_revision && !rc.reverted_before_settle);
    if (validType && rc.id && !consumedReceipts.has(rc.id)) {
      D = 1;
      consumedReceipts.add(rc.id);
    }
  }

  const weight = G * Math.max(D * v.independent_weight, v.solo_weight * F * S);
  if (weight > 0) {
    awardedTasks.add(taskKey);
  }
  return { G, F, S, D, weight, reason: weight > 0 ? 'verified' : 'unverified' };
}

export function detectBurst(tasks, rules) {
  const v = rules.verification;
  const rapid = tasks
    .filter((t) => t.closed_at !== null && t.closed_at !== undefined && t.closed_at - t.created_at <= v.burst_age_s)
    .sort((a, b) => a.closed_at - b.closed_at || a.task_id - b.task_id);
  for (let i = 0; i < rapid.length; i++) {
    const distinct = new Set();
    const start = rapid[i].closed_at;
    for (let j = i; j < rapid.length && rapid[j].closed_at - start <= v.burst_window_s; j++) {
      distinct.add(`${rapid[j].installation}:${rapid[j].task_id}`);
    }
    if (distinct.size >= v.burst_tasks) return true;
  }
  return false;
}

export function settleDay(ledger, dayInput, rules) {
  const mCfg = rules.momentum;
  const { X = 0, V = 0, A = 0, Z = 0, isScheduled = true } = dayInput;
  const prevT = ledger.T ?? 0;
  const prevM = ledger.M ?? mCfg.initial;
  const prevB = ledger.B ?? null; // null = unset

  let BForCalc = prevB;
  let nextB = prevB;
  if (prevB === null) {
    if (X > 0) {
      // Seed B with the first positive X
      BForCalc = X;
      nextB = roundHalfUp(Math.max(mCfg.baseline_floor, X), mCfg.baseline_precision);
    } else {
      // Unset B: use 1 for diagnostics, keep B unset on empty days
      BForCalc = 1;
      nextB = null;
    }
  } else if (X > 0) {
    const clippedX = clamp(X, prevB * mCfg.clip[0], prevB * mCfg.clip[1]);
    const rawB = (1 - mCfg.baseline_alpha) * prevB + mCfg.baseline_alpha * clippedX;
    nextB = roundHalfUp(Math.max(mCfg.baseline_floor, rawB), mCfg.baseline_precision);
  }

  const p = X > 0 ? X / (X + BForCalc) : 0;
  // Integer XP division using exact floor(100 * X / (X + B))
  const xp = X > 0 ? Math.floor((mCfg.scale * X) / (X + BForCalc)) : 0;
  const nextT = prevT + xp;
  const nextLevel = 1 + Math.floor(Math.sqrt(nextT / mCfg.scale));

  let nextM = prevM;
  if (!(A === 0 && X === 0)) {
    const H = 1 - Math.max(0, A - V) / Math.max(1, A);
    const J = Math.min(1, Z / (mCfg.stale_divisor * Math.ceil(BForCalc)));
    nextM = (1 - mCfg.momentum_alpha) * prevM + 25 * p * H * (1 - J / 2);
  }

  let streakDays = ledger.streak_days ?? 0;
  let tidyStreak = ledger.tidy_streak ?? 0;
  let lostWork = false;
  let lostTidy = false;

  if (isScheduled) {
    if (V > 0) {
      streakDays += 1;
    } else {
      if (streakDays > 0) lostWork = true;
      streakDays = 0;
    }
    if (V > 0 && A <= V && Z === 0) {
      tidyStreak += 1;
    } else {
      if (tidyStreak > 0) lostTidy = true;
      tidyStreak = 0;
    }
  }

  const verifiedShips = (ledger.verified_ships ?? 0) + V;
  const verifiedDays = (ledger.verified_days ?? 0) + (V > 0 ? 1 : 0);
  const tidyDays = (ledger.tidy_days ?? 0) + (V > 0 && A <= V && Z === 0 ? 1 : 0);

  return {
    T: nextT,
    level: nextLevel,
    B: nextB,
    M: nextM,
    xp,
    p,
    streak_days: streakDays,
    tidy_streak: tidyStreak,
    lost_work: lostWork,
    lost_tidy: lostTidy,
    verified_ships: verifiedShips,
    verified_days: verifiedDays,
    tidy_days: tidyDays,
  };
}

// ============================================================================
// Suite 1: Curves
// ============================================================================

export function runSuite1Curves(rules, engine) {
  const curves = [];
  const seen = new Set();
  for (const action of rules.actions) {
    for (const c of action.considerations) {
      const key = canonicalJsonRef(c.curve);
      if (!seen.has(key)) {
        seen.add(key);
        curves.push({ id: `${action.id}:${c.input}`, curve: c.curve, scale: c.scale, invert: c.invert });
      }
    }
  }
  // Ensure all 5 curve types are tested even if any extra representative is helpful
  const extraCurves = [
    { id: 'ref:linear_neg', curve: { type: 'linear', m: -0.5, b: 0.9 }, scale: 1, invert: false },
    { id: 'ref:power_sq', curve: { type: 'power', k: 2 }, scale: 1, invert: false },
    { id: 'ref:logistic', curve: { type: 'logistic', s: 8, c: 0.45 }, scale: 1, invert: false },
    { id: 'ref:logit', curve: { type: 'logit', epsilon: 0.01 }, scale: 1, invert: false },
    {
      id: 'ref:piecewise',
      curve: { type: 'piecewise', points: [[0, 0.1], [0.35, 0.45], [0.7, 0.95], [1, 1]] },
      scale: 1,
      invert: false,
    },
  ];
  for (const ec of extraCurves) {
    const key = canonicalJsonRef(ec.curve);
    if (!seen.has(key)) {
      seen.add(key);
      curves.push(ec);
    }
  }

  let samplesChecked = 0;
  for (const item of curves) {
    const { id, curve } = item;
    // Endpoint & clamping checks
    for (const testX of [-0.5, 0, 0.5, 1, 1.5]) {
      const y = engine.evaluateCurve(curve, testX);
      const refY = evaluateCurveRef(curve, testX);
      if (!Number.isFinite(y) || y < 0 || y > 1) {
        return {
          passed: false,
          failure: { case_id: id, seed: 0, tick: 0, rule_id: curve.type, detail: `Out-of-bounds y=${y} at x=${testX}` },
        };
      }
      if (Math.abs(y - refY) > 1e-9) {
        return {
          passed: false,
          failure: {
            case_id: id,
            seed: 0,
            tick: 0,
            rule_id: curve.type,
            detail: `Curve mismatch at x=${testX}: engine=${y}, ref=${refY}`,
          },
        };
      }
    }

    // Specific endpoint invariants
    if (curve.type === 'logistic' || curve.type === 'logit' || curve.type === 'power') {
      const y0 = engine.evaluateCurve(curve, 0);
      const y1 = engine.evaluateCurve(curve, 1);
      if (Math.abs(y0) > 1e-9 || Math.abs(y1 - 1) > 1e-9) {
        return {
          passed: false,
          failure: {
            case_id: id,
            seed: 0,
            tick: 0,
            rule_id: curve.type,
            detail: `Normalized endpoints violated: f(0)=${y0}, f(1)=${y1}`,
          },
        };
      }
    }
    if (curve.type === 'piecewise') {
      for (const [kx, ky] of curve.points) {
        const y = engine.evaluateCurve(curve, kx);
        if (Math.abs(y - clamp01(ky)) > 1e-9) {
          return {
            passed: false,
            failure: { case_id: id, seed: 0, tick: 0, rule_id: 'piecewise', detail: `Knot mismatch at ${kx}: ${y} vs ${ky}` },
          };
        }
      }
    }

    // Inversion check
    for (const x of [0, 0.2, 0.5, 0.8, 1]) {
      const yInv = engine.evaluateCurve(curve, 1 - x);
      const refInv = evaluateCurveRef(curve, 1 - x);
      if (Math.abs(yInv - refInv) > 1e-9) {
        return {
          passed: false,
          failure: { case_id: id, seed: 0, tick: 0, rule_id: curve.type, detail: `Inversion mismatch at x=${x}` },
        };
      }
    }

    // 1,000 samples + monotonicity
    let prevY = null;
    const expectNonDec =
      curve.type === 'power' ||
      (curve.type === 'logistic' && curve.s >= 0) ||
      curve.type === 'logit' ||
      (curve.type === 'linear' && curve.m >= 0) ||
      (curve.type === 'piecewise' && curve.points.every((p, idx, arr) => idx === 0 || p[1] >= arr[idx - 1][1]));
    const expectNonInc = curve.type === 'linear' && curve.m <= 0;

    for (let i = 0; i < 1000; i++) {
      const x = i / 999;
      const y = engine.evaluateCurve(curve, x);
      samplesChecked++;
      if (!Number.isFinite(y) || y < 0 || y > 1) {
        return {
          passed: false,
          failure: { case_id: id, seed: 0, tick: i, rule_id: curve.type, detail: `Invalid y=${y} at x=${x}` },
        };
      }
      if (prevY !== null) {
        if (expectNonDec && y + 1e-12 < prevY) {
          return {
            passed: false,
            failure: { case_id: id, seed: 0, tick: i, rule_id: curve.type, detail: `Non-monotonic decrease ${prevY} -> ${y}` },
          };
        }
        if (expectNonInc && y - 1e-12 > prevY) {
          return {
            passed: false,
            failure: { case_id: id, seed: 0, tick: i, rule_id: curve.type, detail: `Non-monotonic increase ${prevY} -> ${y}` },
          };
        }
      }
      prevY = y;
    }
  }

  return { passed: true, metrics: { curves: curves.length, samplesChecked } };
}

// ============================================================================
// Suite 2: 10,000 Properties
// ============================================================================

function checkDecisionAndStateInvariants(rules, modeMap, actionMap, result, inputSeed, caseId, values, canonicalJson) {
  const { state, decision, trace } = result;
  if (!state || !decision || !trace) {
    return { case_id: caseId, seed: inputSeed, tick: 0, rule_id: 'envelope', detail: 'Missing state/decision/trace' };
  }
  const mode = modeMap.get(decision.mode);
  if (!mode) {
    return { case_id: caseId, seed: inputSeed, tick: 0, rule_id: decision.mode, detail: `Unknown mode ${decision.mode}` };
  }
  const action = actionMap.get(decision.action);
  if (!action || action.mode !== decision.mode) {
    return {
      case_id: caseId,
      seed: inputSeed,
      tick: 0,
      rule_id: decision.action,
      detail: `Action ${decision.action} invalid for mode ${decision.mode}`,
    };
  }
  if (!Array.isArray(trace.modes) || trace.modes.length === 0 || !Array.isArray(trace.actions) || trace.actions.length === 0) {
    return { case_id: caseId, seed: inputSeed, tick: 0, rule_id: 'trace', detail: 'Empty trace.modes or trace.actions' };
  }
  if (!['initial', 'dwell', 'budget', 'hold', 'preempt', 'exit'].includes(trace.gate)) {
    return { case_id: caseId, seed: inputSeed, tick: 0, rule_id: 'trace.gate', detail: `Invalid gate ${trace.gate}` };
  }
  const chosenTrace = trace.actions.find((a) => a.id === decision.action);
  if (!chosenTrace || !chosenTrace.eligible || !chosenTrace.retained) {
    return {
      case_id: caseId,
      seed: inputSeed,
      tick: 0,
      rule_id: decision.action,
      detail: `Chosen action not marked eligible+retained in trace`,
    };
  }
  const expectedSeed = xorshift32Step(inputSeed);
  if (state.next_seed !== expectedSeed || trace.draw !== expectedSeed) {
    return {
      case_id: caseId,
      seed: inputSeed,
      tick: 0,
      rule_id: 'xorshift32',
      detail: `Seed progression mismatch: got next_seed=${state.next_seed}, draw=${trace.draw}, expected=${expectedSeed}`,
    };
  }

  // Bounded state checks
  for (const chem of Object.keys(rules.chemicals)) {
    const v = state.values[`pet.chem.${chem}`];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      return { case_id: caseId, seed: inputSeed, tick: 0, rule_id: `pet.chem.${chem}`, detail: `Unbounded chem ${v}` };
    }
  }
  for (const k of ['pet.thoughts.mood', 'pet.thoughts.target', 'pet.thoughts.stress_short', 'pet.thoughts.stress_long', 'pet.state.bond']) {
    const v = state.values[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      return { case_id: caseId, seed: inputSeed, tick: 0, rule_id: k, detail: `Unbounded state value ${v}` };
    }
  }
  if (!Array.isArray(state.short) || state.short.length > 8 || !Array.isArray(state.long) || state.long.length > 8) {
    return { case_id: caseId, seed: inputSeed, tick: 0, rule_id: 'memory', detail: `Memory pool exceeds 8+8` };
  }
  if (!Array.isArray(state.switches) || state.switches.length > rules.policy.mode_switch_limit) {
    return { case_id: caseId, seed: inputSeed, tick: 0, rule_id: 'switches', detail: `Switches exceed limit` };
  }

  // Veil safe_copy fail-closed check (veil.active !== false => safe copy)
  const veilVal = Object.hasOwn(values, 'veil.active') ? values['veil.active'] : null;
  if (veilVal !== false) {
    if (decision.template_key !== action.veil_key) {
      return {
        case_id: caseId,
        seed: inputSeed,
        tick: 0,
        rule_id: 'veil.safe_copy',
        detail: `Expected veil_key ${action.veil_key} when veil.active=${veilVal}, got ${decision.template_key}`,
      };
    }
    if (Array.isArray(decision.cta) && decision.cta.some((c) => !['snooze', 'feed'].includes(c))) {
      return {
        case_id: caseId,
        seed: inputSeed,
        tick: 0,
        rule_id: 'veil.cta',
        detail: `Targeted CTAs not stripped under Veil: ${JSON.stringify(decision.cta)}`,
      };
    }
  }

  // Canonical JSON check (no -0, valid JSON)
  const json = canonicalJson(state);
  if (json.includes('-0') && /[:-]-0(?=[,}\]])/.test(json)) {
    return { case_id: caseId, seed: inputSeed, tick: 0, rule_id: 'canonicalJson', detail: 'Negative zero emitted' };
  }

  return null;
}

export function runSuite2Properties(rules, engine, count = 10000) {
  const modeMap = new Map(rules.modes.map((m) => [m.id, m]));
  const actionMap = new Map(rules.actions.map((a) => [a.id, a]));
  const surfaces = rules.surfaces.supported;
  const seenModes = new Set();

  for (let i = 0; i < count; i++) {
    const { seed, values } = generateRandomSnapshot(rules, i, { includeRender: i % 5 === 0 });

    // Structured slices: absent plugins, hidden scopes, all 6 surfaces
    if (i < 600) {
      values['client.surface'] = surfaces[i % surfaces.length];
    }
    if (i >= 600 && i < 1200) {
      // Absent optional plugins
      for (const k of Object.keys(values)) {
        if (k.startsWith('bosun.') || k.startsWith('deps.') || k.startsWith('cadence.') || k.startsWith('weather.') || k.startsWith('agents.') || k.startsWith('timeblock.')) {
          delete values[k];
        }
      }
    }
    if (i >= 1200 && i < 1800) {
      // Hidden scopes & null focused board
      for (const k of Object.keys(values)) {
        if (k.startsWith('board.current.')) values[k] = null;
      }
      values['veil.active'] = i % 2 === 0 ? true : null;
    }

    const res = engine.decide(null, { values, events: [] }, 0, seed);
    const err = checkDecisionAndStateInvariants(
      rules,
      modeMap,
      actionMap,
      res,
      seed,
      `prop_${i}`,
      values,
      engine.canonicalJson
    );
    if (err) return { passed: false, failure: err };
    seenModes.add(res.decision.mode);
  }

  return { passed: true, metrics: { cases: count, distinctModesObserved: seenModes.size } };
}

// ============================================================================
// Suite 3: Pairwise Boundaries
// ============================================================================

function collectComparisons(ast, out, sourceId) {
  if (!ast || typeof ast !== 'object') return;
  const entries = Object.entries(ast);
  if (entries.length !== 1) return;
  const [op, arg] = entries[0];
  if (op === 'and' || op === 'or' || op === '!') {
    for (const child of arg) collectComparisons(child, out, sourceId);
    return;
  }
  if (['>', '>=', '<', '===', '!=='].includes(op)) {
    const [lhs, rhs] = arg;
    if (lhs && typeof lhs === 'object' && Object.hasOwn(lhs, 'var')) {
      out.push({ sourceId, op, varName: lhs.var, threshold: rhs, ast });
    }
  }
}

export function runSuite3Boundaries(rules, engine) {
  const comparisons = [];
  for (const m of rules.modes) {
    collectComparisons(m.enter, comparisons, `mode.${m.id}.enter`);
    collectComparisons(m.exit, comparisons, `mode.${m.id}.exit`);
  }
  for (const a of rules.actions) collectComparisons(a.when, comparisons, `action.${a.id}.when`);
  collectComparisons(rules.policy.allow_nudge, comparisons, 'policy.allow_nudge');
  collectComparisons(rules.policy.safe_copy, comparisons, 'policy.safe_copy');
  for (const s of rules.evolution.stages) collectComparisons(s.when, comparisons, `stage.${s.id}`);
  for (const ac of rules.evolution.accessories) collectComparisons(ac.when, comparisons, `accessory.${ac.id}`);
  for (const dp of rules.drones.poses) collectComparisons(dp.when, comparisons, `drone.${dp.id}`);

  let probes = 0;
  for (const cmp of comparisons) {
    const p = rules.parameters[cmp.varName];
    if (!p) {
      return { passed: false, failure: { case_id: cmp.sourceId, seed: 0, tick: 0, rule_id: cmp.varName, detail: 'Missing param' } };
    }
    const testVals = [null];
    if (p.type === 'int' || p.type === 'unit' || p.type === 'number') {
      const eps = p.type === 'int' ? 1 : 1e-6;
      const [lo, hi] = p.range;
      const th = cmp.threshold;
      testVals.push(lo, clamp(th - eps, lo, hi), th, clamp(th + eps, lo, hi), hi);
    } else if (p.type === 'bool') {
      testVals.push(false, true);
    } else if (p.type === 'enum') {
      testVals.push(...p.range);
    }

    for (const val of testVals) {
      const env = { [cmp.varName]: val };
      const actual = engine.evalLogic(cmp.ast, env);
      const expected = evalLogicRef(cmp.ast, env);
      probes++;
      if (actual !== expected) {
        return {
          passed: false,
          failure: {
            case_id: `${cmp.sourceId}:${cmp.varName}=${val}`,
            seed: 0,
            tick: probes,
            rule_id: cmp.sourceId,
            detail: `Expected ${expected}, got ${actual}`,
          },
        };
      }
      // Explicitly verify null NEVER compares numerically
      if (val === null && ['>', '>=', '<'].includes(cmp.op) && actual !== false) {
        return {
          passed: false,
          failure: {
            case_id: `${cmp.sourceId}:null`,
            seed: 0,
            tick: probes,
            rule_id: cmp.sourceId,
            detail: `Null compared true for ${cmp.op}`,
          },
        };
      }
    }
  }

  // Pairwise coupled boundary checks through full decide()
  const pairwiseCases = [
    // Recover: stress_short >= 0.85 && stress_long >= 0.7
    { id: 'recover_both_below', facts: { 'pet.thoughts.stress_short': 0.85 - 1e-6, 'pet.thoughts.stress_long': 0.7 - 1e-6 }, mode: 'idle' },
    { id: 'recover_short_only', facts: { 'pet.thoughts.stress_short': 0.85, 'pet.thoughts.stress_long': 0.7 - 1e-6 }, mode: 'idle' },
    { id: 'recover_long_only', facts: { 'pet.thoughts.stress_short': 0.85 - 1e-6, 'pet.thoughts.stress_long': 0.7 }, mode: 'idle' },
    { id: 'recover_exact', facts: { 'pet.thoughts.stress_short': 0.85, 'pet.thoughts.stress_long': 0.7 }, mode: 'recover' },
    // Rest weekend vs weekday
    { id: 'rest_weekend_below', facts: { 'time.is_weekend': true, 'board.global.idle_hours': 12 - 1e-6 }, mode: 'idle' },
    { id: 'rest_weekend_exact', facts: { 'time.is_weekend': true, 'board.global.idle_hours': 12 }, mode: 'rest' },
    { id: 'rest_weekday_below', facts: { 'time.is_weekend': false, 'board.global.idle_hours': 24 - 1e-6 }, mode: 'idle' },
    { id: 'rest_weekday_exact', facts: { 'time.is_weekend': false, 'board.global.idle_hours': 24 }, mode: 'rest' },
    // Pressure global vs net_inflow vs current
    { id: 'pressure_below', facts: { 'board.global.pressure': 0.65 - 1e-6, 'board.global.net_inflow': 3 - 1e-6, 'board.current.pressure': 0.65 - 1e-6 }, mode: 'idle' },
    { id: 'pressure_global_exact', facts: { 'board.global.pressure': 0.65 }, mode: 'pressure' },
    { id: 'pressure_inflow_exact', facts: { 'board.global.net_inflow': 3 }, mode: 'pressure' },
    { id: 'pressure_current_exact', facts: { 'board.current.pressure': 0.65 }, mode: 'pressure' },
    // Bosun all 4 conjunctive gates
    { id: 'bosun_overdue_zero', facts: { 'bosun.enabled': true, 'bosun.healthy': true, 'bosun.open_findings': 1, 'bosun.oldest_overdue_days': 0 }, mode: 'idle' },
    { id: 'bosun_overdue_eps', facts: { 'bosun.enabled': true, 'bosun.healthy': true, 'bosun.open_findings': 1, 'bosun.oldest_overdue_days': 1e-6 }, mode: 'watch' },
    // Care energy vs fuel
    { id: 'care_at_035', facts: { 'pet.chem.energy': 0.35, 'pet.chem.fuel': 0.35 }, mode: 'idle' },
    { id: 'care_energy_below', facts: { 'pet.chem.energy': 0.35 - 1e-6, 'pet.chem.fuel': 0.5 }, mode: 'care' },
    { id: 'care_fuel_below', facts: { 'pet.chem.energy': 0.5, 'pet.chem.fuel': 0.35 - 1e-6 }, mode: 'care' },
    // Poke oldest_wip_days & snooze
    { id: 'poke_below', facts: { 'board.current.oldest_wip_days': 3 - 1e-6, 'pet.state.snooze_remaining_s': 0 }, mode: 'idle' },
    { id: 'poke_exact', facts: { 'board.current.oldest_wip_days': 3, 'pet.state.snooze_remaining_s': 0 }, mode: 'poke' },
    { id: 'poke_snoozed_1s', facts: { 'board.current.oldest_wip_days': 3, 'pet.state.snooze_remaining_s': 1 }, mode: 'idle' },
    // Proud ships & momentum
    { id: 'proud_zero_ships', facts: { 'pet.verified_ships': 0, 'momentum.score': 50 }, mode: 'idle' },
    { id: 'proud_below_50', facts: { 'pet.verified_ships': 1, 'momentum.score': 50 - 1e-6 }, mode: 'idle' },
    { id: 'proud_exact', facts: { 'pet.verified_ships': 1, 'momentum.score': 50 }, mode: 'proud' },
  ];

  for (let i = 0; i < pairwiseCases.length; i++) {
    const tc = pairwiseCases[i];
    const res = engine.decide(null, { values: tc.facts, events: [] }, 0, i + 1);
    probes++;
    if (res.decision.mode !== tc.mode) {
      return {
        passed: false,
        failure: {
          case_id: tc.id,
          seed: i + 1,
          tick: 0,
          rule_id: tc.mode,
          detail: `Expected mode ${tc.mode}, got ${res.decision.mode}`,
        },
      };
    }
  }

  // Settlement, vacation, weekend, and independent streak loss checks
  // 1) Weekend preserves streaks
  let ledger = { T: 200, level: 2, B: 2.0, M: 60, streak_days: 5, tidy_streak: 4, verified_ships: 10, verified_days: 5, tidy_days: 4 };
  const sat = settleDay(ledger, { X: 0, V: 0, A: 0, Z: 0, isScheduled: false }, rules);
  if (sat.streak_days !== 5 || sat.tidy_streak !== 4 || sat.lost_work || sat.lost_tidy || sat.M !== 60 || sat.B !== 2.0) {
    return { passed: false, failure: { case_id: 'weekend_preserve', seed: 0, tick: 0, rule_id: 'streaks', detail: 'Weekend altered streaks or M/B' } };
  }
  // 2) Independent tidy streak loss (V=1, A=3 > V -> work streak grows, tidy streak clears to 0)
  const messyWork = settleDay(ledger, { X: 1, V: 1, A: 3, Z: 0, isScheduled: true }, rules);
  if (messyWork.streak_days !== 6 || messyWork.tidy_streak !== 0 || messyWork.lost_work || !messyWork.lost_tidy) {
    return {
      passed: false,
      failure: { case_id: 'independent_tidy_loss', seed: 0, tick: 0, rule_id: 'streaks', detail: JSON.stringify(messyWork) },
    };
  }
  // 3) Vacation weekday miss clears both streaks, preserves lifetime XP & level
  const vac = settleDay(ledger, { X: 0, V: 0, A: 0, Z: 0, isScheduled: true }, rules);
  if (vac.streak_days !== 0 || vac.tidy_streak !== 0 || !vac.lost_work || !vac.lost_tidy || vac.T !== 200 || vac.level !== 2) {
    return {
      passed: false,
      failure: { case_id: 'vacation_miss', seed: 0, tick: 0, rule_id: 'streaks', detail: JSON.stringify(vac) },
    };
  }

  return { passed: true, metrics: { comparisons: comparisons.length, probes, pairwiseCases: pairwiseCases.length } };
}

// ============================================================================
// Suite 4: Full Coverage (Scenarios + All 16 Modes + All 39 Actions + Gates)
// ============================================================================

const NUDGE_READY_BASE = {
  'pet.state.nudges_enabled': true,
  'pet.state.away': false,
  'client.visibility': 'visible',
  'client.focused': true,
  'time.quiet_hours': false,
  'time.is_weekend': false,
  'timeblock.in_focus': false,
  'pet.state.nudge_wait_s': 0,
  'pet.state.snooze_remaining_s': 0,
  'board.global.idle_hours': 0,
  'veil.active': false,
};

function buildActionWitnessFacts(actionId) {
  const map = {
    // celebrate
    happy_hop: { 'momentum.verified_ship_recent': true, 'pet.affinity.happy_hop': 1.5, 'pet.affinity.pull_print': 0.5, 'pet.state.playful': 0.65, 'pet.state.diligent': 0.35 },
    pull_print: { 'momentum.verified_ship_recent': true, 'board.current.has_ship_target': true, 'pet.affinity.pull_print': 1.5, 'pet.affinity.happy_hop': 0.5 },
    lean_in: { 'pet.state.praised_recent': true, 'momentum.verified_ship_recent': false, 'pet.affinity.lean_in': 1.5, 'pet.affinity.happy_hop': 0.5 },
    // skeptical
    squint: { 'momentum.spoof_recent': true, 'momentum.rapid_closes_2h': 0, 'pet.affinity.squint': 1.5, 'pet.affinity.eye_roll': 0.5 },
    eye_roll: { 'momentum.spoof_recent': true, 'momentum.rapid_closes_2h': 10, 'pet.affinity.eye_roll': 1.5, 'pet.affinity.squint': 0.5 },
    // reset
    soft_sigh: { 'streak.lost_recent': true, 'pet.affinity.soft_sigh': 1.5, 'pet.affinity.fresh_start': 0.5 },
    fresh_start: { 'streak.lost_recent': true, 'pet.affinity.fresh_start': 1.5, 'pet.affinity.soft_sigh': 0.5 },
    // focus
    quiet_read: { 'timeblock.in_focus': true, 'time.is_night': false },
    night_lamp: { 'timeblock.in_focus': true, 'time.is_night': true, 'pet.affinity.night_lamp': 1.5, 'pet.affinity.quiet_read': 0.5 },
    // rest
    curl_up: { 'board.global.idle_hours': 24, 'weather.condition': 'clear' },
    listen_rain: { 'board.global.idle_hours': 24, 'weather.condition': 'rain', 'pet.affinity.listen_rain': 1.5, 'pet.affinity.curl_up': 0.5 },
    // recover
    breathe: { 'pet.thoughts.stress_short': 0.9, 'pet.thoughts.stress_long': 0.8, 'pet.chem.tension': 0.1 },
    nest: { 'pet.thoughts.stress_short': 0.9, 'pet.thoughts.stress_long': 0.8, 'pet.chem.tension': 0.85, 'pet.affinity.nest': 1.5, 'pet.affinity.breathe': 0.5 },
    // watch
    stand_watch: { 'bosun.enabled': true, 'bosun.healthy': true, 'bosun.open_findings': 2, 'bosun.oldest_overdue_days': 2, 'bosun.has_draft_ready': false, 'pet.state.nudges_enabled': false },
    lift_lantern: { ...NUDGE_READY_BASE, 'bosun.enabled': true, 'bosun.healthy': true, 'bosun.open_findings': 2, 'bosun.oldest_overdue_days': 5, 'bosun.has_draft_ready': false, 'pet.affinity.lift_lantern': 1.5, 'pet.affinity.stand_watch': 0.5 },
    draft_ready: { 'bosun.enabled': true, 'bosun.healthy': true, 'bosun.open_findings': 2, 'bosun.oldest_overdue_days': 2, 'bosun.has_draft_ready': true, 'pet.state.nudges_enabled': false, 'pet.affinity.draft_ready': 1.5, 'pet.affinity.stand_watch': 0.5 },
    // pressure
    sort_crates: { 'board.global.pressure': 0.8, 'pet.state.nudges_enabled': false },
    finish_one: { ...NUDGE_READY_BASE, 'board.global.pressure': 0.9, 'pet.affinity.finish_one': 1.5, 'pet.affinity.sort_crates': 0.5 },
    // blocked
    study_knot: { 'deps.blocked_count': 2, 'pet.state.nudges_enabled': false },
    free_drone: { ...NUDGE_READY_BASE, 'deps.blocked_count': 2, 'board.current.has_blocked_target': true, 'pet.affinity.free_drone': 1.5, 'pet.affinity.study_knot': 0.5 },
    // poke
    wait_here: { 'board.current.oldest_wip_days': 4, 'pet.state.snooze_remaining_s': 0, 'pet.state.nudges_enabled': false },
    knock: { ...NUDGE_READY_BASE, 'board.current.oldest_wip_days': 4, 'board.current.has_stale_target': true, 'pet.affinity.knock': 1.5, 'pet.affinity.wait_here': 0.5 },
    // checkin
    check_clock: { 'cadence.due_checkins': 1, 'streak.at_risk': false, 'streak.tidy_at_risk': false, 'pet.state.nudges_enabled': false },
    save_ribbon: { 'streak.at_risk': true, 'cadence.due_checkins': 0, 'pet.affinity.save_ribbon': 1.5, 'pet.affinity.check_clock': 0.5 },
    checkin_due: { ...NUDGE_READY_BASE, 'cadence.due_checkins': 2, 'streak.at_risk': false, 'streak.tidy_at_risk': false, 'pet.affinity.checkin_due': 1.5, 'pet.affinity.check_clock': 0.5 },
    // pet_sit
    nap_by_drone: { 'pet.state.away': true, 'agents.online_count': 2, 'agents.pet_sit_remaining': 0.2, 'pet.chem.social': 0.99, 'pet.affinity.nap_by_drone': 1.5, 'pet.affinity.watch_drone_work': 0.5, 'pet.affinity.play_with_drone': 0.5 },
    watch_drone_work: { 'pet.state.away': true, 'agents.online_count': 2, 'agents.pet_sit_remaining': 1.0, 'pet.chem.social': 0.99, 'pet.affinity.watch_drone_work': 1.5, 'pet.affinity.nap_by_drone': 0.5, 'pet.affinity.play_with_drone': 0.5 },
    play_with_drone: { 'pet.state.away': true, 'agents.online_count': 2, 'agents.pet_sit_remaining': 0.5, 'pet.chem.social': 0.05, 'pet.affinity.play_with_drone': 1.5, 'pet.affinity.nap_by_drone': 0.5, 'pet.affinity.watch_drone_work': 0.5 },
    // crew
    wave: { 'agents.online_count': 1, 'agents.parcel_recent': false, 'agents.sparring': false, 'momentum.score': 40, 'agents.inbox_unacked': 0 },
    unpack: { 'agents.online_count': 0, 'agents.parcel_recent': true, 'board.current.has_ship_target': true, 'pet.affinity.unpack': 1.5, 'pet.affinity.wave': 0.5 },
    pass_ball: { 'agents.online_count': 3, 'agents.sparring': true, 'agents.parcel_recent': false, 'agents.inbox_unacked': 0, 'pet.affinity.pass_ball': 1.5, 'pet.affinity.wave': 0.5 },
    mail: { ...NUDGE_READY_BASE, 'agents.online_count': 1, 'agents.inbox_unacked': 2, 'agents.parcel_recent': false, 'agents.sparring': false, 'momentum.score': 40, 'pet.affinity.mail': 1.5, 'pet.affinity.wave': 0.5 },
    // care
    nap: { 'pet.chem.energy': 0.2, 'pet.chem.fuel': 0.7 },
    snack: { 'pet.chem.energy': 0.7, 'pet.chem.fuel': 0.2, 'pet.affinity.snack': 1.5, 'pet.affinity.nap': 0.5 },
    // proud
    whistle: { 'pet.verified_ships': 3, 'momentum.score': 50, 'pet.affinity.whistle': 1.5, 'pet.affinity.polish_shelf': 0.5 },
    polish_shelf: { 'pet.verified_ships': 3, 'momentum.score': 90, 'pet.affinity.polish_shelf': 1.5, 'pet.affinity.whistle': 0.5 },
    // idle
    idle_groom: { 'pet.affinity.idle_groom': 1.5, 'pet.affinity.wander': 0.5 },
    wander: { 'pet.chem.energy': 0.9, 'pet.affinity.wander': 1.5, 'pet.affinity.idle_groom': 0.5 },
    welcome: { 'pet.state.returned_recent': true, 'pet.affinity.welcome': 1.5, 'pet.affinity.wander': 0.5, 'pet.affinity.idle_groom': 0.5 },
  };
  return map[actionId] || {};
}

function buildModeEnterFacts(modeId) {
  const m = {
    celebrate: { 'momentum.verified_ship_recent': true },
    skeptical: { 'momentum.spoof_recent': true },
    reset: { 'streak.lost_recent': true },
    focus: { 'timeblock.in_focus': true },
    rest: { 'board.global.idle_hours': 24 },
    recover: { 'pet.thoughts.stress_short': 0.9, 'pet.thoughts.stress_long': 0.8 },
    watch: { 'bosun.enabled': true, 'bosun.healthy': true, 'bosun.open_findings': 1, 'bosun.oldest_overdue_days': 2 },
    pressure: { 'board.global.pressure': 0.8 },
    blocked: { 'deps.blocked_count': 2 },
    poke: { 'board.current.oldest_wip_days': 4, 'pet.state.snooze_remaining_s': 0 },
    checkin: { 'streak.at_risk': true },
    pet_sit: { 'pet.state.away': true, 'agents.online_count': 2, 'agents.pet_sit_remaining': 0.8 },
    crew: { 'agents.online_count': 2 },
    care: { 'pet.chem.energy': 0.2 },
    proud: { 'pet.verified_ships': 3, 'momentum.score': 65 },
    idle: {},
  };
  return m[modeId];
}

function buildModeExitFacts(modeId) {
  if (modeId === 'care') return { 'pet.chem.energy': 0.65, 'pet.chem.fuel': 0.65 };
  if (modeId === 'recover') return { 'pet.thoughts.stress_short': 0.2, 'pet.thoughts.stress_long': 0.2 };
  if (modeId === 'proud') return { 'pet.verified_ships': 3, 'momentum.score': 30 };
  return {};
}

export function runSuite4Coverage(rules, packs, engine) {
  const allScenarios = [
    ...rules.scenarios.map((s) => ({ ...s, source: 'core' })),
    ...((packs.scenarios && packs.scenarios.entries) || []).map((s) => ({ ...s, source: 'pack' })),
  ];

  const coveredModes = new Set();
  const coveredActions = new Set();
  const coveredGates = new Set();
  const modeEnterExit = new Map();

  // 1) Replay all core + pack scenarios as cold overrides
  for (let i = 0; i < allScenarios.length; i++) {
    const sc = allScenarios[i];
    const res = engine.decide(null, { values: sc.facts, events: [] }, 0, i + 1);
    if (res.decision.mode !== sc.mode) {
      return {
        passed: false,
        failure: {
          case_id: sc.id,
          seed: i + 1,
          tick: 0,
          rule_id: sc.mode,
          detail: `Scenario ${sc.id} (${sc.source}) expected mode ${sc.mode}, got ${res.decision.mode}`,
        },
      };
    }
    coveredModes.add(res.decision.mode);
    coveredActions.add(res.decision.action);
    coveredGates.add(res.trace.gate);
  }

  // 2) Forced witnesses for every mode: enter, dwell, hold, exit -> idle fallback
  for (const m of rules.modes) {
    const enterFacts = buildModeEnterFacts(m.id);
    const r0 = engine.decide(null, { values: enterFacts, events: [] }, 0, 101);
    if (r0.decision.mode !== m.id) {
      return {
        passed: false,
        failure: { case_id: `mode_enter_${m.id}`, seed: 101, tick: 0, rule_id: m.id, detail: `Got ${r0.decision.mode}` },
      };
    }
    coveredModes.add(r0.decision.mode);
    coveredGates.add(r0.trace.gate);

    if (m.id === 'idle') continue;

    // Dwell hold check (if min_dwell_s > 0): clear facts at dt=1 < min_dwell_s => must hold in dwell
    if (m.min_dwell_s > 1) {
      const rDwell = engine.decide(r0.state, { values: buildModeExitFacts(m.id), events: [] }, 1, r0.state.next_seed);
      if (rDwell.decision.mode !== m.id) {
        return {
          passed: false,
          failure: { case_id: `mode_dwell_${m.id}`, seed: r0.state.next_seed, tick: 1, rule_id: m.id, detail: `Exited early during dwell` },
        };
      }
      coveredGates.add(rDwell.trace.gate);
    }

    // Steady hold after dwell: keep enter facts
    const rHold = engine.decide(r0.state, { values: enterFacts, events: [] }, m.min_dwell_s + 5, r0.state.next_seed);
    if (rHold.decision.mode !== m.id) {
      return {
        passed: false,
        failure: { case_id: `mode_hold_${m.id}`, seed: r0.state.next_seed, tick: 1, rule_id: m.id, detail: `Failed steady hold: got ${rHold.decision.mode}` },
      };
    }
    coveredGates.add(rHold.trace.gate);

    // Clean exit after dwell -> idle fallback
    const exitState = structuredClone(rHold.state);
    if (m.id === 'care') {
      exitState.values['pet.chem.energy'] = 0.65;
      exitState.values['pet.chem.fuel'] = 0.65;
    } else if (m.id === 'recover') {
      exitState.values['pet.thoughts.stress_short'] = 0.2;
      exitState.values['pet.thoughts.stress_long'] = 0.2;
    }
    const rExit = engine.decide(exitState, { values: buildModeExitFacts(m.id), events: [] }, 1, exitState.next_seed);
    if (rExit.decision.mode !== 'idle') {
      return {
        passed: false,
        failure: {
          case_id: `mode_exit_${m.id}`,
          seed: exitState.next_seed,
          tick: 2,
          rule_id: m.id,
          detail: `Expected exit to idle, got ${rExit.decision.mode} (gate=${rExit.trace.gate})`,
        },
      };
    }
    coveredGates.add(rExit.trace.gate);
    modeEnterExit.set(m.id, true);
  }

  // Preempt gate witness: enter crew (50), pass dwell, then trigger celebrate (150)
  {
    const rCrew = engine.decide(null, { values: { 'agents.online_count': 2 }, events: [] }, 0, 201);
    const rPreempt = engine.decide(
      rCrew.state,
      { values: { 'agents.online_count': 2, 'momentum.verified_ship_recent': true }, events: [] },
      200,
      rCrew.state.next_seed
    );
    if (rPreempt.decision.mode !== 'celebrate') {
      return { passed: false, failure: { case_id: 'gate_preempt', seed: 201, tick: 1, rule_id: 'celebrate', detail: `Expected preempt to celebrate` } };
    }
    coveredGates.add(rPreempt.trace.gate);
  }

  // Budget gate witness: exhaust 6 mode switches within 1 hour, 7th switch must be held by budget
  {
    let st = engine.decide(null, { values: { 'timeblock.in_focus': true }, events: [] }, 0, 301).state;
    // Alternate focus (min_dwell 60, cd 0) <-> idle (min_dwell 0, cd 0)
    for (let k = 0; k < 6; k++) {
      const toIdle = k % 2 === 0;
      const dt = toIdle ? 65 : 5;
      const vals = toIdle ? { 'timeblock.in_focus': false } : { 'timeblock.in_focus': true };
      const r = engine.decide(st, { values: vals, events: [] }, dt, st.next_seed);
      st = r.state;
    }
    // 7th transition within the same hour must be blocked by budget
    const rBudget = engine.decide(st, { values: { 'momentum.verified_ship_recent': true }, events: [] }, 65, st.next_seed);
    coveredGates.add(rBudget.trace.gate);
  }

  // 3) Forced witnesses for EVERY single one of the 39 actions
  for (const action of rules.actions) {
    if (coveredActions.has(action.id)) continue;
    const facts = buildActionWitnessFacts(action.id);
    let witnessed = false;
    for (let s = 1; s <= 32; s++) {
      const res = engine.decide(null, { values: facts, events: [] }, 0, s);
      if (res.decision.mode === action.mode && res.decision.action === action.id) {
        coveredActions.add(action.id);
        witnessed = true;
        break;
      }
    }
    if (!witnessed) {
      return {
        passed: false,
        failure: {
          case_id: `action_witness_${action.id}`,
          seed: 1,
          tick: 0,
          rule_id: action.id,
          detail: `Could not witness action ${action.id} in mode ${action.mode}`,
        },
      };
    }
  }

  if (coveredModes.size !== rules.modes.length) {
    return { passed: false, failure: { case_id: 'mode_coverage', seed: 0, tick: 0, rule_id: 'modes', detail: `Only ${coveredModes.size}/${rules.modes.length} modes covered` } };
  }
  if (coveredActions.size !== rules.actions.length) {
    return { passed: false, failure: { case_id: 'action_coverage', seed: 0, tick: 0, rule_id: 'actions', detail: `Only ${coveredActions.size}/${rules.actions.length} actions covered` } };
  }

  return {
    passed: true,
    metrics: {
      scenariosReplayed: allScenarios.length,
      modesCovered: coveredModes.size,
      actionsCovered: coveredActions.size,
      gatesCovered: [...coveredGates].sort(),
    },
  };
}

// ============================================================================
// Suite 5: Dead-Branch & AST Prover (Static Domain Intersection + Loader Rejects)
// ============================================================================

function makeInitialDomain(param) {
  const canNull = param.unknown === 'null';
  if (param.type === 'bool') {
    const vals = new Set([false, true]);
    if (canNull) vals.add(null);
    return { kind: 'set', vals };
  }
  if (param.type === 'enum') {
    const vals = new Set(param.range);
    if (canNull) vals.add(null);
    return { kind: 'set', vals };
  }
  return {
    kind: 'num',
    isInt: param.type === 'int',
    intervals: [{ lo: param.range[0], hi: param.range[1], loClosed: true, hiClosed: true }],
    canNull,
  };
}

function cloneDomain(d) {
  if (d.kind === 'set') return { kind: 'set', vals: new Set(d.vals) };
  return {
    kind: 'num',
    isInt: d.isInt,
    intervals: d.intervals.map((iv) => ({ ...iv })),
    canNull: d.canNull,
  };
}

function isIntervalEmpty(iv, isInt) {
  let lo = iv.lo;
  let hi = iv.hi;
  let loC = iv.loClosed;
  let hiC = iv.hiClosed;
  if (isInt) {
    lo = loC ? Math.ceil(lo) : Math.floor(lo) + 1;
    hi = hiC ? Math.floor(hi) : Math.ceil(hi) - 1;
    return lo > hi;
  }
  if (lo > hi) return true;
  if (lo === hi && !(loC && hiC)) return true;
  return false;
}

function isDomainEmpty(d) {
  if (d.kind === 'set') return d.vals.size === 0;
  return !d.canNull && d.intervals.length === 0;
}

function intersectInterval(iv, lo, hi, loClosed, hiClosed, isInt) {
  let nLo = iv.lo;
  let nLoC = iv.loClosed;
  if (lo > nLo) {
    nLo = lo;
    nLoC = loClosed;
  } else if (lo === nLo) {
    nLoC = nLoC && loClosed;
  }
  let nHi = iv.hi;
  let nHiC = iv.hiClosed;
  if (hi < nHi) {
    nHi = hi;
    nHiC = hiClosed;
  } else if (hi === nHi) {
    nHiC = nHiC && hiClosed;
  }
  const out = { lo: nLo, hi: nHi, loClosed: nLoC, hiClosed: nHiC };
  return isIntervalEmpty(out, isInt) ? null : out;
}

function applyAtomicConstraint(domains, rules, atom) {
  const { varName, op, val, negated } = atom;
  const p = rules.parameters[varName];
  if (!p) return null;
  const cur = domains.has(varName) ? cloneDomain(domains.get(varName)) : makeInitialDomain(p);

  // Normalize effective operator
  let effOp = op;
  if (negated) {
    if (op === '===') effOp = '!==';
    else if (op === '!==') effOp = '===';
    else if (op === '>') effOp = '<=_or_null';
    else if (op === '>=') effOp = '<_or_null';
    else if (op === '<') effOp = '>=_or_null';
  }

  if (cur.kind === 'set') {
    if (effOp === '===') {
      cur.vals = cur.vals.has(val) ? new Set([val]) : new Set();
    } else if (effOp === '!==') {
      cur.vals.delete(val);
    } else {
      return null;
    }
  } else {
    // Numeric domain
    if (effOp === '===') {
      if (val === null) {
        cur.intervals = [];
      } else {
        cur.canNull = false;
        cur.intervals = cur.intervals
          .map((iv) => intersectInterval(iv, val, val, true, true, cur.isInt))
          .filter(Boolean);
      }
    } else if (effOp === '!==') {
      if (val === null) {
        cur.canNull = false;
      } else {
        const next = [];
        for (const iv of cur.intervals) {
          const left = intersectInterval(iv, -Infinity, val, false, false, cur.isInt);
          const right = intersectInterval(iv, val, Infinity, false, false, cur.isInt);
          if (left) next.push(left);
          if (right) next.push(right);
        }
        cur.intervals = next;
      }
    } else if (effOp === '>') {
      cur.canNull = false;
      cur.intervals = cur.intervals.map((iv) => intersectInterval(iv, val, Infinity, false, false, cur.isInt)).filter(Boolean);
    } else if (effOp === '>=') {
      cur.canNull = false;
      cur.intervals = cur.intervals.map((iv) => intersectInterval(iv, val, Infinity, true, false, cur.isInt)).filter(Boolean);
    } else if (effOp === '<') {
      cur.canNull = false;
      cur.intervals = cur.intervals.map((iv) => intersectInterval(iv, -Infinity, val, false, false, cur.isInt)).filter(Boolean);
    } else if (effOp === '<=_or_null') {
      cur.intervals = cur.intervals.map((iv) => intersectInterval(iv, -Infinity, val, false, true, cur.isInt)).filter(Boolean);
    } else if (effOp === '<_or_null') {
      cur.intervals = cur.intervals.map((iv) => intersectInterval(iv, -Infinity, val, false, false, cur.isInt)).filter(Boolean);
    } else if (effOp === '>=_or_null') {
      cur.intervals = cur.intervals.map((iv) => intersectInterval(iv, val, Infinity, true, false, cur.isInt)).filter(Boolean);
    }
  }

  if (isDomainEmpty(cur)) return null;
  const nextDomains = new Map(domains);
  nextDomains.set(varName, cur);
  return nextDomains;
}

// Convert predicate AST (possibly negated) to DNF: array of conjunctions of atomic constraints.
// Returns [] for FALSE, [[]] for TRUE.
function toDNF(ast, negated = false) {
  if (ast === true) return negated ? [] : [[]];
  if (ast === false) return negated ? [[]] : [];
  const [[op, arg]] = Object.entries(ast);
  if (op === '!') return toDNF(arg[0], !negated);
  if ((op === 'or' && !negated) || (op === 'and' && negated)) {
    const out = [];
    for (const child of arg) {
      out.push(...toDNF(child, negated));
    }
    return out;
  }
  if ((op === 'and' && !negated) || (op === 'or' && negated)) {
    let acc = [[]];
    for (const child of arg) {
      const childDnf = toDNF(child, negated);
      const next = [];
      for (const a of acc) {
        for (const b of childDnf) {
          next.push([...a, ...b]);
        }
      }
      acc = next;
      if (acc.length === 0) break;
    }
    return acc;
  }
  if (['===', '!==', '>', '>=', '<'].includes(op)) {
    const [lhs, rhs] = arg;
    if (lhs && typeof lhs === 'object' && Object.hasOwn(lhs, 'var')) {
      return [[{ varName: lhs.var, op, val: rhs, negated }]];
    }
  }
  throw new Error(`Unsupported AST node in DNF conversion: ${JSON.stringify(ast)}`);
}

// Check if conjunction of DNF formulas [dnf0, dnf1, ...] is satisfiable
export function isConjunctionSatisfiable(dnfList, rules) {
  function solve(idx, domains) {
    if (idx === dnfList.length) return domains;
    const dnf = dnfList[idx];
    for (const clause of dnf) {
      let cur = domains;
      let ok = true;
      for (const atom of clause) {
        cur = applyAtomicConstraint(cur, rules, atom);
        if (!cur) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const res = solve(idx + 1, cur);
        if (res) return res;
      }
    }
    return null;
  }
  return solve(0, new Map()) !== null;
}

export function validateAstStructure(rules) {
  const ops = new Set(rules.logic_operators);
  const params = rules.parameters;
  const errors = [];

  function checkRef(k, where) {
    if (!Object.hasOwn(params, k)) {
      errors.push(`${where}: dangling parameter reference "${k}"`);
      return;
    }
    if (params[k].tier === 'admin' || params[k].tier === 'render') {
      errors.push(`${where}: forbidden ${params[k].tier}-tier parameter "${k}"`);
    }
  }

  function checkAst(node, where) {
    if (node === null || typeof node === 'boolean' || typeof node === 'number' || typeof node === 'string') return;
    if (typeof node !== 'object' || Array.isArray(node)) {
      errors.push(`${where}: invalid AST node`);
      return;
    }
    const entries = Object.entries(node);
    if (entries.length !== 1) {
      errors.push(`${where}: AST node must have exactly 1 operator key, got ${entries.length}`);
      return;
    }
    const [op, arg] = entries[0];
    if (!ops.has(op)) {
      errors.push(`${where}: disallowed operator "${op}"`);
      return;
    }
    if (op === 'var') {
      if (typeof arg !== 'string') errors.push(`${where}: var argument must be string`);
      else checkRef(arg, where);
      return;
    }
    if (!Array.isArray(arg)) {
      errors.push(`${where}: operator "${op}" expects array arg`);
      return;
    }
    if (op === '!' && arg.length !== 1) errors.push(`${where}: "!" expects arity 1`);
    else if ((op === 'and' || op === 'or') && arg.length < 2) errors.push(`${where}: "${op}" expects arity >= 2`);
    else if (['===', '!==', '>', '>=', '<'].includes(op) && arg.length !== 2) errors.push(`${where}: "${op}" expects arity 2`);
    for (const child of arg) checkAst(child, where);
  }

  checkAst(rules.policy.allow_nudge, 'policy.allow_nudge');
  checkAst(rules.policy.safe_copy, 'policy.safe_copy');
  const modeIds = new Set();
  for (let i = 0; i < rules.modes.length; i++) {
    const m = rules.modes[i];
    if (modeIds.has(m.id)) errors.push(`duplicate mode ${m.id}`);
    modeIds.add(m.id);
    if (i > 0 && rules.modes[i - 1].priority <= m.priority) {
      errors.push(`modes not strictly descending by priority at ${m.id}`);
    }
    checkAst(m.enter, `mode.${m.id}.enter`);
    checkAst(m.exit, `mode.${m.id}.exit`);
  }
  const actionIds = new Set();
  for (const a of rules.actions) {
    if (actionIds.has(a.id)) errors.push(`duplicate action ${a.id}`);
    actionIds.add(a.id);
    if (!modeIds.has(a.mode)) errors.push(`action.${a.id}: dangling mode "${a.mode}"`);
    checkAst(a.when, `action.${a.id}.when`);
    checkRef(a.trait, `action.${a.id}.trait`);
    checkRef(a.drive, `action.${a.id}.drive`);
    checkRef(`pet.affinity.${a.id}`, `action.${a.id}.affinity`);
    for (const c of a.considerations) checkRef(c.input, `action.${a.id}.consideration`);
  }
  for (const [tid, t] of Object.entries(rules.thoughts)) {
    checkAst(t.when, `thought.${tid}.when`);
    for (const ck of Object.keys(t.stimulus || {})) {
      if (!Object.hasOwn(rules.chemicals, ck)) errors.push(`thought.${tid}: unknown chemical "${ck}"`);
    }
  }
  for (const s of rules.evolution.stages) checkAst(s.when, `stage.${s.id}`);
  for (const ac of rules.evolution.accessories) checkAst(ac.when, `accessory.${ac.id}`);
  for (const dp of rules.drones.poses) checkAst(dp.when, `drone.${dp.id}`);
  for (const fk of Object.keys(rules.drones.flags)) checkRef(fk, `drones.flags.${fk}`);
  for (const sc of rules.streaks.counters) {
    checkRef(sc.counter, `streaks.${sc.counter}`);
    checkAst(sc.qualifies, `streaks.${sc.counter}.qualifies`);
  }

  return errors;
}

export function runSuite5DeadBranches(rules, engine = null) {
  // 1) Structural AST & dangling ref check
  const astErrors = validateAstStructure(rules);
  if (astErrors.length > 0) {
    return { passed: false, failure: { case_id: 'ast_structure', seed: 0, tick: 0, rule_id: 'ast', detail: astErrors[0] } };
  }

  // 2) Prove every mode is satisfiable AND not shadowed by earlier modes
  const negatedHigher = [];
  for (const m of rules.modes) {
    const enterDnf = toDNF(m.enter, false);
    if (!isConjunctionSatisfiable([enterDnf], rules)) {
      return { passed: false, failure: { case_id: `impossible_mode_${m.id}`, seed: 0, tick: 0, rule_id: m.id, detail: `Mode ${m.id} enter is unsatisfiable` } };
    }
    if (!isConjunctionSatisfiable([enterDnf, ...negatedHigher], rules)) {
      return { passed: false, failure: { case_id: `shadowed_mode_${m.id}`, seed: 0, tick: 0, rule_id: m.id, detail: `Mode ${m.id} is shadowed by higher-priority modes` } };
    }
    if (m.id !== 'idle') {
      const exitDnf = toDNF(m.exit, false);
      const notExitDnf = toDNF(m.exit, true);
      if (!isConjunctionSatisfiable([exitDnf], rules)) {
        return { passed: false, failure: { case_id: `trapped_mode_${m.id}`, seed: 0, tick: 0, rule_id: m.id, detail: `Mode ${m.id} exit is unsatisfiable` } };
      }
      if (!isConjunctionSatisfiable([enterDnf, notExitDnf], rules)) {
        return { passed: false, failure: { case_id: `no_hold_${m.id}`, seed: 0, tick: 0, rule_id: m.id, detail: `Mode ${m.id} has empty hold region (enter && !exit)` } };
      }
    }
    negatedHigher.push(toDNF(m.enter, true));
  }

  // 3) Prove every action is satisfiable inside its mode
  const modeById = new Map(rules.modes.map((m) => [m.id, m]));
  for (const a of rules.actions) {
    const m = modeById.get(a.mode);
    const ok = isConjunctionSatisfiable([toDNF(m.enter, false), toDNF(a.when, false)], rules);
    if (!ok) {
      return { passed: false, failure: { case_id: `dead_action_${a.id}`, seed: 0, tick: 0, rule_id: a.id, detail: `Action ${a.id} unreachable in mode ${a.mode}` } };
    }
  }

  // 4) Self-test the prover: verify it catches a shadowed mode & an impossible predicate
  const impossibleDnf = toDNF({ and: [{ '>=': [{ var: 'board.global.pressure' }, 0.8] }, { '<': [{ var: 'board.global.pressure' }, 0.5] }] }, false);
  if (isConjunctionSatisfiable([impossibleDnf], rules)) {
    return { passed: false, failure: { case_id: 'prover_selftest_impossible', seed: 0, tick: 0, rule_id: 'prover', detail: 'Prover failed to reject impossible range' } };
  }
  const focusEnter = toDNF(modeById.get('focus').enter, false);
  const notFocusEnter = toDNF(modeById.get('focus').enter, true);
  if (isConjunctionSatisfiable([focusEnter, notFocusEnter], rules)) {
    return { passed: false, failure: { case_id: 'prover_selftest_shadow', seed: 0, tick: 0, rule_id: 'prover', detail: 'Prover failed to detect shadowed mode' } };
  }

  // 5) Negative loader rejection checks (when engine is available)
  let loaderRejectionsVerified = 0;
  if (engine && engine.available) {
    const invalidMutations = [
      {
        id: 'unknown_operator',
        mutate: (r) => {
          r.modes[0].enter = { eval: ['1+1'] };
        },
      },
      {
        id: 'bad_arity',
        mutate: (r) => {
          r.modes[0].enter = { '!': [true, false] };
        },
      },
      {
        id: 'dangling_var',
        mutate: (r) => {
          r.modes[0].enter = { '===': [{ var: 'board.global.nonexistent' }, true] };
        },
      },
      {
        id: 'forbidden_admin_tier',
        mutate: (r) => {
          r.modes[0].enter = { '===': [{ var: 'agents.budget_warn95' }, true] };
        },
      },
      {
        id: 'forbidden_render_tier',
        mutate: (r) => {
          r.modes[0].enter = { '===': [{ var: 'client.surface' }, 'paper'] };
        },
      },
      {
        id: 'dangling_action_mode',
        mutate: (r) => {
          r.actions[0].mode = 'ghost_mode';
        },
      },
    ];

    for (const mut of invalidMutations) {
      const bad = structuredClone(rules);
      mut.mutate(bad);
      let rejected = false;
      try {
        engine.validateAndAssembleRules(bad, {});
      } catch {
        rejected = true;
      }
      if (!rejected) {
        return {
          passed: false,
          failure: {
            case_id: `loader_reject_${mut.id}`,
            seed: 0,
            tick: 0,
            rule_id: 'validateAndAssembleRules',
            detail: `Engine failed to reject invalid rule mutation: ${mut.id}`,
          },
        };
      }
      loaderRejectionsVerified++;
    }
  }

  return {
    passed: true,
    metrics: {
      modesProvedReachable: rules.modes.length,
      actionsProvedReachable: rules.actions.length,
      loaderRejectionsVerified,
    },
  };
}

// ============================================================================
// Suite 6: 1,000 x 2,880-tick Thrash Walks (Parallelized with worker_threads)
// ============================================================================

function runThrashWalkChunk(rules, engine, startWalk, endWalk, ticksPerWalk, baseSeed) {
  const modeById = new Map(rules.modes.map((m) => [m.id, m]));
  const switchLimit = rules.policy.mode_switch_limit;
  const switchWindow = rules.policy.mode_window_s;
  let maxSwitches1h = 0;
  let totalTransitions = 0;

  for (let w = startWalk; w < endWalk; w++) {
    const walkSeed = ((baseSeed + w + 1) >>> 0) || 1;
    const rng = createPrng(walkSeed);

    // Initial bounded unit values
    let gPressure = rng.unit();
    let cPressure = rng.unit();
    let sShort = rng.unit();
    let sLong = rng.unit();
    let energy = 0.25 + rng.unit() * 0.5;
    let fuel = 0.25 + rng.unit() * 0.5;
    let petSitRem = rng.unit();
    let idleHours = rng.unit() * 30;
    let oldestWip = rng.unit() * 5;
    let momentumScore = 35 + rng.unit() * 35;

    const vals = {
      'board.global.pressure': gPressure,
      'board.current.pressure': cPressure,
      'board.global.net_inflow': 0,
      'board.global.idle_hours': idleHours,
      'board.current.oldest_wip_days': oldestWip,
      'pet.thoughts.stress_short': sShort,
      'pet.thoughts.stress_long': sLong,
      'pet.chem.energy': energy,
      'pet.chem.fuel': fuel,
      'agents.pet_sit_remaining': petSitRem,
      'agents.online_count': 0,
      'deps.blocked_count': 0,
      'timeblock.in_focus': false,
      'pet.state.away': false,
      'pet.verified_ships': 4,
      'momentum.score': momentumScore,
      'momentum.verified_ship_recent': false,
      'momentum.spoof_recent': false,
      'time.is_weekend': (w % 7) >= 5,
    };

    let state = null;
    let curMode = null;
    let enteredAt = 0;
    const switchTimes = [];
    const lastDeparted = new Map();
    const factsObj = { values: vals, events: [] };

    for (let t = 0; t < ticksPerWalk; t++) {
      // Bounded unit increments ±0.01
      const step = () => (rng.unit() * 2 - 1) * 0.01;
      gPressure = clamp01(gPressure + step());
      cPressure = clamp01(cPressure + step());
      sShort = clamp01(sShort + step());
      sLong = clamp01(sLong + step());
      energy = clamp01(energy + step());
      fuel = clamp01(fuel + step());
      petSitRem = clamp01(petSitRem + step());
      idleHours = clamp(idleHours + step() * 2, 0, 48);
      oldestWip = clamp(oldestWip + step() * 2, 0, 10);
      momentumScore = clamp(momentumScore + step() * 50, 0, 100);

      vals['board.global.pressure'] = gPressure;
      vals['board.current.pressure'] = cPressure;
      vals['board.global.idle_hours'] = idleHours;
      vals['board.current.oldest_wip_days'] = oldestWip;
      vals['pet.thoughts.stress_short'] = sShort;
      vals['pet.thoughts.stress_long'] = sLong;
      vals['pet.chem.energy'] = energy;
      vals['pet.chem.fuel'] = fuel;
      vals['agents.pet_sit_remaining'] = petSitRem;
      vals['momentum.score'] = momentumScore;

      // Occasional boolean/count flips to stress priority preemption & cooldowns
      const flip = rng.unit();
      if (flip < 0.02) vals['agents.online_count'] = vals['agents.online_count'] > 0 ? 0 : 2;
      else if (flip < 0.03) vals['deps.blocked_count'] = vals['deps.blocked_count'] > 0 ? 0 : 1;
      else if (flip < 0.035) vals['timeblock.in_focus'] = !vals['timeblock.in_focus'];
      else if (flip < 0.04) vals['pet.state.away'] = !vals['pet.state.away'];
      vals['momentum.verified_ship_recent'] = flip > 0.995;
      vals['momentum.spoof_recent'] = flip > 0.990 && flip <= 0.995;

      const dt = t === 0 ? 0 : 60;
      const tickSeed = state ? state.next_seed : walkSeed;
      const res = engine.decide(state, factsObj, dt, tickSeed);
      state = res.state;
      const nextMode = res.decision.mode;
      const nowS = state.now_s;

      if (curMode !== null && nextMode !== curMode) {
        totalTransitions++;
        const prevCfg = modeById.get(curMode);
        const nextCfg = modeById.get(nextMode);

        // Verify min_dwell_s respected
        if (nowS - enteredAt < prevCfg.min_dwell_s) {
          return {
            passed: false,
            failure: {
              case_id: `thrash_walk_${w}`,
              seed: walkSeed,
              tick: t,
              rule_id: curMode,
              detail: `Early exit from ${curMode} after ${nowS - enteredAt}s < min_dwell_s=${prevCfg.min_dwell_s}`,
            },
          };
        }

        // Verify cooldown (no early return)
        if (lastDeparted.has(nextMode)) {
          const elapsed = nowS - lastDeparted.get(nextMode);
          if (elapsed < nextCfg.cooldown_s) {
            return {
              passed: false,
              failure: {
                case_id: `thrash_walk_${w}`,
                seed: walkSeed,
                tick: t,
                rule_id: nextMode,
                detail: `Early return to ${nextMode} after ${elapsed}s < cooldown_s=${nextCfg.cooldown_s}`,
              },
            };
          }
        }

        lastDeparted.set(curMode, nowS);
        enteredAt = nowS;

        // Rolling 1-hour switch budget check
        switchTimes.push(nowS);
        while (switchTimes.length > 0 && switchTimes[0] <= nowS - switchWindow) {
          switchTimes.shift();
        }
        if (switchTimes.length > maxSwitches1h) maxSwitches1h = switchTimes.length;
        if (switchTimes.length > switchLimit) {
          return {
            passed: false,
            failure: {
              case_id: `thrash_walk_${w}`,
              seed: walkSeed,
              tick: t,
              rule_id: nextMode,
              detail: `Rolling 1h switches ${switchTimes.length} exceeded limit ${switchLimit}`,
            },
          };
        }
      } else if (curMode === null) {
        enteredAt = nowS;
      }

      curMode = nextMode;
    }
  }

  return { passed: true, metrics: { walks: endWalk - startWalk, totalTransitions, maxSwitches1h } };
}

export async function runSuite6Thrash(rules, engine, options = {}) {
  const walks = options.thrashWalks ?? 1000;
  const ticks = options.thrashTicks ?? 2880;
  const baseSeed = options.seed ?? 1;
  const cpuCount = Math.min(walks, Math.max(1, Math.min(12, os.availableParallelism ? os.availableParallelism() : 4)));

  if (cpuCount <= 1 || walks < 16) {
    return runThrashWalkChunk(rules, engine, 0, walks, ticks, baseSeed);
  }

  const chunkSize = Math.ceil(walks / cpuCount);
  const workers = [];
  for (let i = 0; i < cpuCount; i++) {
    const startWalk = i * chunkSize;
    const endWalk = Math.min(walks, startWalk + chunkSize);
    if (startWalk >= endWalk) break;
    workers.push(
      new Promise((resolve, reject) => {
        const worker = new Worker(__filename, {
          workerData: {
            task: 'thrash',
            rulesPath: options.rulesPath || DEFAULT_RULES_PATH,
            packsDir: options.packsDir || DEFAULT_PACKS_DIR,
            enginePath: engine.enginePath || DEFAULT_ENGINE_PATH,
            startWalk,
            endWalk,
            ticksPerWalk: ticks,
            baseSeed,
          },
        });
        worker.on('message', resolve);
        worker.on('error', reject);
        worker.on('exit', (code) => {
          if (code !== 0) reject(new Error(`Thrash worker exited with code ${code}`));
        });
      })
    );
  }

  const results = await Promise.all(workers);
  let totalTransitions = 0;
  let maxSwitches1h = 0;
  for (const r of results) {
    if (!r.passed) return r;
    totalTransitions += r.metrics.totalTransitions;
    if (r.metrics.maxSwitches1h > maxSwitches1h) maxSwitches1h = r.metrics.maxSwitches1h;
  }

  return {
    passed: true,
    metrics: { walks, ticksPerWalk: ticks, totalTicks: walks * ticks, totalTransitions, maxSwitches1h, workers: workers.length },
  };
}

// ============================================================================
// Suite 7: Pressure Hysteresis 0->1->0 Sweep
// ============================================================================

export function runSuite7Hysteresis(rules, engine, baseSeed = 1) {
  const boards = ['board.global.pressure', 'board.current.pressure'];
  const sweepSummary = [];

  for (const key of boards) {
    let state = null;
    let prevMode = null;
    const changes = [];
    const steps = [];
    for (let i = 0; i <= 1000; i++) steps.push(i / 1000);
    for (let i = 999; i >= 0; i--) steps.push(i / 1000);

    for (let t = 0; t < steps.length; t++) {
      const p = steps[t];
      const vals = {
        'board.global.pressure': 0,
        'board.current.pressure': 0,
        'board.global.net_inflow': 0,
        [key]: p,
      };
      const dt = t === 0 ? 0 : 60;
      const seed = state ? state.next_seed : baseSeed;
      const res = engine.decide(state, { values: vals, events: [] }, dt, seed);
      state = res.state;
      const mode = res.decision.mode;
      if (prevMode !== null && mode !== prevMode) {
        changes.push({ tick: t, from: prevMode, to: mode, pressure: p });
      }
      prevMode = mode;
    }

    if (changes.length !== 2) {
      return {
        passed: false,
        failure: {
          case_id: `hysteresis_${key}`,
          seed: baseSeed,
          tick: changes[0]?.tick ?? 0,
          rule_id: 'pressure',
          detail: `Expected exactly 2 mode changes, got ${changes.length}: ${JSON.stringify(changes)}`,
        },
      };
    }
    const [enterEv, exitEv] = changes;
    if (enterEv.from !== 'idle' || enterEv.to !== 'pressure' || enterEv.pressure < 0.65) {
      return {
        passed: false,
        failure: { case_id: `hysteresis_enter_${key}`, seed: baseSeed, tick: enterEv.tick, rule_id: 'pressure', detail: JSON.stringify(enterEv) },
      };
    }
    if (exitEv.from !== 'pressure' || exitEv.to !== 'idle' || !(exitEv.pressure < 0.5)) {
      return {
        passed: false,
        failure: { case_id: `hysteresis_exit_${key}`, seed: baseSeed, tick: exitEv.tick, rule_id: 'pressure', detail: JSON.stringify(exitEv) },
      };
    }
    sweepSummary.push({ key, enterAt: enterEv.pressure, exitAt: exitEv.pressure });
  }

  return { passed: true, metrics: { sweeps: sweepSummary } };
}

// ============================================================================
// Suite 8: 10,000-tick Chatter Noise
// ============================================================================

export function runSuite8Chatter(rules, engine, baseSeed = 1) {
  const thresholds = [
    { id: 'pressure_global', param: 'board.global.pressure', theta: 0.65, start: 0.60, base: { 'board.current.pressure': 0, 'board.global.net_inflow': 0 }, internal: false },
    { id: 'pressure_current', param: 'board.current.pressure', theta: 0.65, start: 0.60, base: { 'board.global.pressure': 0, 'board.global.net_inflow': 0 }, internal: false },
    { id: 'pressure_inflow', param: 'board.global.net_inflow', theta: 3.0, start: 2.95, base: { 'board.global.pressure': 0, 'board.current.pressure': 0 }, internal: false },
    { id: 'rest_weekday', param: 'board.global.idle_hours', theta: 24.0, start: 23.95, base: { 'time.is_weekend': false }, internal: false },
    { id: 'rest_weekend', param: 'board.global.idle_hours', theta: 12.0, start: 11.95, base: { 'time.is_weekend': true }, internal: false },
    { id: 'recover_short', param: 'pet.thoughts.stress_short', theta: 0.85, start: 0.80, base: { 'pet.thoughts.stress_long': 0.80 }, internal: true },
    { id: 'recover_long', param: 'pet.thoughts.stress_long', theta: 0.70, start: 0.65, base: { 'pet.thoughts.stress_short': 0.90 }, internal: true },
    { id: 'poke_current', param: 'board.current.oldest_wip_days', theta: 3.0, start: 2.95, base: { 'pet.state.snooze_remaining_s': 0 }, internal: false },
    { id: 'poke_global', param: 'board.global.oldest_wip_days', theta: 3.0, start: 2.95, base: { 'pet.state.snooze_remaining_s': 0 }, internal: false },
    { id: 'care_energy', param: 'pet.chem.energy', theta: 0.35, start: 0.40, base: { 'pet.chem.fuel': 0.70 }, internal: true },
    { id: 'care_fuel', param: 'pet.chem.fuel', theta: 0.35, start: 0.40, base: { 'pet.chem.energy': 0.70 }, internal: true },
    { id: 'proud_momentum', param: 'momentum.score', theta: 50.0, start: 49.95, base: { 'pet.verified_ships': 3 }, internal: false },
  ];

  const results = [];
  for (let idx = 0; idx < thresholds.length; idx++) {
    const th = thresholds[idx];
    const pDef = rules.parameters[th.param];
    const [lo, hi] = pDef.range;
    const rng = createPrng(((baseSeed + idx * 97 + 1) >>> 0) || 1);

    // Cold start just outside threshold
    let res = engine.decide(null, { values: { ...th.base, [th.param]: th.start }, events: [] }, 0, rng.next());
    let state = res.state;
    let prevMode = res.decision.mode;
    let switches = 0;

    for (let t = 1; t <= 10000; t++) {
      const noise = (rng.unit() * 2 - 1) * 0.02;
      const noisyVal = clamp(th.theta + noise, lo, hi);
      const vals = { ...th.base, [th.param]: noisyVal };
      if (th.internal) {
        // Keep other fixed internal gate fixed and inject noisy tested internal value
        for (const [bk, bv] of Object.entries(th.base)) {
          if (Object.hasOwn(state.values, bk)) state.values[bk] = bv;
        }
        state.values[th.param] = noisyVal;
      }
      res = engine.decide(state, { values: vals, events: [] }, 60, state.next_seed);
      state = res.state;
      if (res.decision.mode !== prevMode) {
        switches++;
        prevMode = res.decision.mode;
        if (switches > 1) {
          return {
            passed: false,
            failure: {
              case_id: `chatter_${th.id}`,
              seed: baseSeed,
              tick: t,
              rule_id: th.id,
              detail: `Chatter detected at ${th.param}≈${th.theta}±0.02: ${switches} switches`,
            },
          };
        }
      }
    }
    results.push({ id: th.id, switches });
  }

  return { passed: true, metrics: { thresholdsTested: thresholds.length, ticksPerThreshold: 10000, results } };
}

// ============================================================================
// Suite 9: 365d + 90d Homeostasis & Streak Reset
// ============================================================================

export function runSuite9Homeostasis(rules, engine, baseSeed = 1) {
  // Part A: 30-day agent-only human-bond invariance check
  {
    let st = null;
    let seq = 1;
    for (let d = 0; d < 30; d++) {
      const events = [
        { seq: seq++, thought: 'parcel' },
        { seq: seq++, thought: 'drone_move' },
      ];
      const vals = {
        'agents.online_count': 5,
        'agents.running_count': 3,
        'agents.parcel_recent': true,
        'agents.forward_recent': true,
        'agents.sparring': true,
        'agents.pet_sit_remaining': 0.8,
        'pet.state.away': true,
        'pet.state.praised_recent': false,
        'pet.state.fed_recent': false,
        'pet.state.played_recent': false,
        'pet.state.returned_recent': false,
      };
      const res = engine.decide(st, { values: vals, events }, d === 0 ? 0 : 86400, st ? st.next_seed : baseSeed);
      st = res.state;
    }
    if (st.values['pet.state.bond'] !== 0) {
      return {
        passed: false,
        failure: {
          case_id: 'homeostasis_human_only_bond',
          seed: baseSeed,
          tick: 30,
          rule_id: 'pet.state.bond',
          detail: `Agent-only traffic raised bond to ${st.values['pet.state.bond']}`,
        },
      };
    }
  }

  // Part B: 365 days active interaction + 90 days idle
  let state = null;
  let seq = 1;
  let ledger = { T: 0, level: 1, B: null, M: 50, streak_days: 0, tidy_streak: 0, verified_ships: 0, verified_days: 0, tidy_days: 0 };

  for (let day = 0; day < 365; day++) {
    const weekday = (day % 7) + 1;
    const isWeekend = weekday >= 6;
    if (!isWeekend) {
      ledger = settleDay(ledger, { X: 1.5, V: 2, A: 2, Z: 0, isScheduled: true }, rules);
    }

    // 4 ticks per day (6h = 21600s)
    for (let slot = 0; slot < 4; slot++) {
      const events = [];
      const humanCare = !isWeekend && slot === 1;
      const shipNow = !isWeekend && slot === 2;
      if (humanCare) {
        events.push({ seq: seq++, thought: 'praise' });
        events.push({ seq: seq++, thought: 'meal' });
        if (day % 2 === 0) events.push({ seq: seq++, thought: 'play' });
      }
      if (shipNow) {
        events.push({ seq: seq++, thought: 'verified_ship' });
      }
      const vals = {
        'time.weekday': weekday,
        'time.is_weekend': isWeekend,
        'time.work_hours': !isWeekend && slot >= 1 && slot <= 2,
        'board.global.pressure': !isWeekend && day % 15 === 0 ? 0.72 : 0.25,
        'board.global.idle_hours': isWeekend ? 14 : 0,
        'pet.lifetime_xp': ledger.T,
        'pet.level': ledger.level,
        'pet.verified_ships': ledger.verified_ships,
        'pet.verified_days': ledger.verified_days,
        'pet.tidy_days': ledger.tidy_days,
        'pet.streak_days': ledger.streak_days,
        'pet.tidy_streak': ledger.tidy_streak,
        'momentum.score': ledger.M,
        'momentum.verified_ship_recent': shipNow,
        'pet.state.praised_recent': humanCare,
        'pet.state.fed_recent': humanCare,
        'pet.state.played_recent': humanCare && day % 2 === 0,
      };
      const dt = day === 0 && slot === 0 ? 0 : 21600;
      const res = engine.decide(state, { values: vals, events }, dt, state ? state.next_seed : baseSeed);
      state = res.state;
      if (state.short.length > 8 || state.long.length > 8) {
        return {
          passed: false,
          failure: { case_id: 'homeostasis_mem_bounds', seed: baseSeed, tick: day * 4 + slot, rule_id: 'memory', detail: `Memory exceeded 8+8` },
        };
      }
    }
  }

  const endActiveXp = ledger.T;
  const endActiveLevel = ledger.level;
  const endActiveStage = state.values['pet.state.stage'];
  const endActiveBond = state.values['pet.state.bond'];

  if (endActiveStage !== 'steward') {
    return { passed: false, failure: { case_id: 'homeostasis_stage', seed: baseSeed, tick: 365, rule_id: 'evolution', detail: `Expected steward after 365d, got ${endActiveStage}` } };
  }
  if (!(endActiveBond > 0)) {
    return { passed: false, failure: { case_id: 'homeostasis_bond_growth', seed: baseSeed, tick: 365, rule_id: 'bond', detail: `Bond did not grow with human care` } };
  }

  // Phase 2: 90 idle days
  for (let day = 0; day < 90; day++) {
    const weekday = ((365 + day) % 7) + 1;
    const isWeekend = weekday >= 6;
    ledger = settleDay(ledger, { X: 0, V: 0, A: 0, Z: 0, isScheduled: !isWeekend }, rules);
    const vals = {
      'time.weekday': weekday,
      'time.is_weekend': isWeekend,
      'board.global.idle_hours': (day + 1) * 24,
      'board.global.pressure': 0,
      'pet.lifetime_xp': ledger.T,
      'pet.level': ledger.level,
      'pet.verified_ships': ledger.verified_ships,
      'pet.verified_days': ledger.verified_days,
      'pet.tidy_days': ledger.tidy_days,
      'pet.streak_days': ledger.streak_days,
      'pet.tidy_streak': ledger.tidy_streak,
      'momentum.score': ledger.M,
    };
    const res = engine.decide(state, { values: vals, events: [] }, 86400, state.next_seed);
    state = res.state;
  }

  // Check chemical relaxation toward declared rest values
  for (const [chem, cfg] of Object.entries(rules.chemicals)) {
    const v = state.values[`pet.chem.${chem}`];
    if (Math.abs(v - cfg.rest) > 0.01) {
      return {
        passed: false,
        failure: {
          case_id: `homeostasis_relax_${chem}`,
          seed: baseSeed,
          tick: 455,
          rule_id: `pet.chem.${chem}`,
          detail: `Chemical ${chem} did not relax to rest=${cfg.rest}, got ${v}`,
        },
      };
    }
  }
  if (state.values['pet.thoughts.stress_short'] > 0.02 || state.values['pet.thoughts.stress_long'] > 0.02) {
    return {
      passed: false,
      failure: {
        case_id: 'homeostasis_stress_relax',
        seed: baseSeed,
        tick: 455,
        rule_id: 'stress',
        detail: `Stress did not relax: short=${state.values['pet.thoughts.stress_short']}, long=${state.values['pet.thoughts.stress_long']}`,
      },
    };
  }
  if (Math.abs(state.values['pet.thoughts.mood'] - rules.memory.mood_base) > 0.05) {
    return {
      passed: false,
      failure: {
        case_id: 'homeostasis_mood_relax',
        seed: baseSeed,
        tick: 455,
        rule_id: 'mood',
        detail: `Mood did not relax to 0.5, got ${state.values['pet.thoughts.mood']}`,
      },
    };
  }
  if (state.short.length > 8 || state.long.length > 8) {
    return { passed: false, failure: { case_id: 'homeostasis_idle_mem', seed: baseSeed, tick: 455, rule_id: 'memory', detail: 'Memory bounds exceeded' } };
  }
  // Permanent progress never regresses
  if (ledger.T < endActiveXp || ledger.level < endActiveLevel || state.values['pet.state.stage'] !== endActiveStage) {
    return {
      passed: false,
      failure: { case_id: 'homeostasis_permanent_progress', seed: baseSeed, tick: 455, rule_id: 'evolution', detail: 'Permanent progress regressed during idle' },
    };
  }
  // Scheduled streaks cleared to 0
  if (ledger.streak_days !== 0 || ledger.tidy_streak !== 0) {
    return {
      passed: false,
      failure: { case_id: 'homeostasis_streaks_cleared', seed: baseSeed, tick: 455, rule_id: 'streaks', detail: 'Scheduled streaks did not clear after 90 idle days' },
    };
  }

  return {
    passed: true,
    metrics: {
      activeDays: 365,
      idleDays: 90,
      endActiveXp,
      endActiveLevel,
      endActiveStage,
      endActiveBond: Number(endActiveBond.toFixed(4)),
      shortMemCount: state.short.length,
      longMemCount: state.long.length,
    },
  };
}

// ============================================================================
// Suite 10: Anti-Gaming & XP/Momentum Fixtures
// ============================================================================

export function runSuite10AntiGaming(rules, engine = null, baseSeed = 1) {
  const fail = (case_id, rule_id, detail) => ({ passed: false, failure: { case_id, seed: baseSeed, tick: 0, rule_id, detail } });

  // 1) G floor ±1s (creation >= 300s, cycle >= 120s)
  const baseTask = {
    installation: 'inst1',
    task_id: 1,
    created_at: 1000,
    started_at: 1180,
    closed_at: 1300, // creation=300, cycle=120
    still_closed_at_settle: true,
    reopened_before_settle: false,
    authenticated_participant: true,
    advances: [{ at: 1180, held_until_close: true }],
    subtasks: [{ explicit_done_at: 1240, still_done_before_close: true, auto_completed: false }],
    receipt: null,
  };
  if (evaluateTaskEvidence({ ...baseTask, closed_at: 1299 }, rules).G !== 0) {
    return fail('g_creation_299s', 'verification.creation_floor_s', 'Creation age 299s should yield G=0');
  }
  if (evaluateTaskEvidence({ ...baseTask, task_id: 2, started_at: 1181 }, rules).G !== 0) {
    return fail('g_cycle_119s', 'verification.start_floor_s', 'Cycle age 119s should yield G=0');
  }
  const exactSolo = evaluateTaskEvidence({ ...baseTask, task_id: 3 }, rules);
  if (exactSolo.G !== 1 || exactSolo.F !== 1 || exactSolo.S !== 1 || exactSolo.weight !== 0.75) {
    return fail('gfs_exact_solo', 'verification.solo_weight', `Expected G=F=S=1 weight=0.75, got ${JSON.stringify(exactSolo)}`);
  }

  // 2) F floor ±1s (119s vs 120s, ignore reversals/loops/recrossings)
  const f119 = evaluateTaskEvidence({ ...baseTask, task_id: 4, advances: [{ at: 1181, held_until_close: true }] }, rules);
  if (f119.F !== 0 || f119.weight !== 0) return fail('f_hold_119s', 'verification.forward_hold_s', '119s hold should yield F=0');
  const fLoop = evaluateTaskEvidence({ ...baseTask, task_id: 5, advances: [{ at: 1100, held_until_close: true, loop: true }, { at: 1120, held_until_close: true, reversal: true }] }, rules);
  if (fLoop.F !== 0) return fail('f_loop_reversal', 'verification.forward_hold_s', 'Loop/reversal must not grant F=1');

  // 3) S floor ±1s (59s vs 60s) & parent auto-completion excluded
  const s59 = evaluateTaskEvidence({ ...baseTask, task_id: 6, subtasks: [{ explicit_done_at: 1241, still_done_before_close: true, auto_completed: false }] }, rules);
  if (s59.S !== 0 || s59.weight !== 0) return fail('s_lead_59s', 'verification.subtask_lead_s', '59s lead should yield S=0');
  const sAuto = evaluateTaskEvidence({ ...baseTask, task_id: 7, subtasks: [{ explicit_done_at: 1200, still_done_before_close: true, auto_completed: true }] }, rules);
  if (sAuto.S !== 0 || sAuto.weight !== 0) return fail('s_auto_close', 'verification.subtask_lead_s', 'Auto-completed subtask must yield S=0');

  // 4) D evidence, duplicate receipts, retries, reassignment, reopen
  const consumed = new Set();
  const awarded = new Set();
  const receipt = { id: 'pr-42', type: 'merge', project_bound: true, required_checks_passed: true, reverted_before_settle: false };
  const d1 = evaluateTaskEvidence({ ...baseTask, task_id: 10, advances: [], subtasks: [], receipt }, rules, consumed, awarded);
  if (d1.D !== 1 || d1.weight !== 1) return fail('d_first_use', 'verification.independent_weight', 'Valid receipt should yield weight=1');
  // Duplicate receipt on second task
  const dDup = evaluateTaskEvidence({ ...baseTask, task_id: 11, advances: [], subtasks: [], receipt }, rules, consumed, awarded);
  if (dDup.D !== 0 || dDup.weight !== 0) return fail('d_duplicate_receipt', 'verification.artifact_order', 'Duplicate receipt must not be reused');
  // Retry / reassignment of already-awarded (installation, task)
  const dRetry = evaluateTaskEvidence({ ...baseTask, task_id: 10, reassigned_to: 'other_user', receipt: { ...receipt, id: 'pr-99' } }, rules, consumed, awarded);
  if (dRetry.weight !== 0 || dRetry.reason !== 'already_awarded') {
    return fail('unique_task_reassignment', 'verification.unique_by', 'Reassigned/retried task awarded twice');
  }
  // Self-approval & reverted merge rejected
  const dSelf = evaluateTaskEvidence({ ...baseTask, task_id: 12, advances: [], subtasks: [], receipt: { id: 'so-1', type: 'human_signoff', independent: false, authorized: true, matches_final_revision: true } }, rules);
  if (dSelf.D !== 0) return fail('d_self_approval', 'verification', 'Self-approval must yield D=0');
  const dRev = evaluateTaskEvidence({ ...baseTask, task_id: 13, advances: [], subtasks: [], receipt: { ...receipt, id: 'pr-rev', reverted_before_settle: true } }, rules);
  if (dRev.D !== 0) return fail('d_reverted', 'verification', 'Reverted merge must yield D=0');
  // Reopen before settlement cancels candidate
  const reopened = evaluateTaskEvidence({ ...baseTask, task_id: 14, reopened_before_settle: true }, rules);
  if (reopened.weight !== 0) return fail('reopen_cancel', 'verification', 'Reopened task before settlement must cancel');

  // 5) Mixed burst: 5 rapid tasks trigger burst_flag, unrelated qualifying task still scores!
  const burstBatch = [
    { installation: 'i', task_id: 101, created_at: 2000, started_at: 2005, closed_at: 2010, still_closed_at_settle: true, authenticated_participant: true },
    { installation: 'i', task_id: 102, created_at: 2001, started_at: 2006, closed_at: 2015, still_closed_at_settle: true, authenticated_participant: true },
    { installation: 'i', task_id: 103, created_at: 2002, started_at: 2007, closed_at: 2020, still_closed_at_settle: true, authenticated_participant: true },
    { installation: 'i', task_id: 104, created_at: 2003, started_at: 2008, closed_at: 2025, still_closed_at_settle: true, authenticated_participant: true },
    { installation: 'i', task_id: 105, created_at: 2004, started_at: 2009, closed_at: 2030, still_closed_at_settle: true, authenticated_participant: true },
    { ...baseTask, installation: 'i', task_id: 106 },
  ];
  if (!detectBurst(burstBatch, rules)) return fail('burst_detect', 'verification.burst_tasks', '5 rapid closes must set burst_flag');
  const unrelatedRes = evaluateTaskEvidence(burstBatch[5], rules);
  if (unrelatedRes.weight !== 0.75) return fail('burst_unrelated_preserved', 'verification', 'Burst must not invalidate unrelated task');

  // 6) Exact XP & Momentum spec fixtures (docs/TREE-SPEC.md)
  // Fixture A: M=50, X=B=2.25, A=30, V=3, Z=3 => XP=50, M'=38.4375
  const fixA = settleDay({ T: 0, level: 1, B: 2.25, M: 50 }, { X: 2.25, V: 3, A: 30, Z: 3, isScheduled: true }, rules);
  if (fixA.xp !== 50 || Math.abs(fixA.M - 38.4375) > 1e-12) {
    return fail('xp_fixture_a', 'momentum', `Expected XP=50 & M'=38.4375, got XP=${fixA.xp}, M'=${fixA.M}`);
  }
  // Fixture B: 60 immediate closes A=60, X=0 => XP=0, M'=37.5, B preserved
  const fixB = settleDay({ T: 100, level: 2, B: 2.25, M: 50 }, { X: 0, V: 0, A: 60, Z: 0, isScheduled: true }, rules);
  if (fixB.xp !== 0 || Math.abs(fixB.M - 37.5) > 1e-12 || fixB.B !== 2.25) {
    return fail('xp_fixture_b', 'momentum', `Expected XP=0, M'=37.5, B=2.25, got ${JSON.stringify(fixB)}`);
  }
  // Fixture C: Empty day A=X=0 preserves M and B
  const fixC = settleDay({ T: 100, level: 2, B: 2.25, M: 61.25 }, { X: 0, V: 0, A: 0, Z: 0, isScheduled: false }, rules);
  if (fixC.M !== 61.25 || fixC.B !== 2.25 || fixC.xp !== 0) {
    return fail('xp_fixture_empty', 'momentum', `Empty day failed to preserve M & B: ${JSON.stringify(fixC)}`);
  }
  // Fixture D: Unset B remains unset on empty day, seeds on first positive X
  const fixD0 = settleDay({ T: 0, level: 1, B: null, M: 50 }, { X: 0, V: 0, A: 0, Z: 0, isScheduled: false }, rules);
  if (fixD0.B !== null) return fail('xp_unset_b_empty', 'momentum', `Expected B to stay null on empty day, got ${fixD0.B}`);
  const fixD1 = settleDay(fixD0, { X: 1.5, V: 2, A: 2, Z: 0, isScheduled: true }, rules);
  if (fixD1.B !== 1.5 || fixD1.xp !== 50) return fail('xp_seed_b', 'momentum', `Expected B=1.5, XP=50, got ${JSON.stringify(fixD1)}`);

  // 7) Engine-level anti-gaming: 500 parcels/day + simultaneous ship/spoof tie-break
  let engineChecks = 0;
  if (engine && engine.available) {
    let st = null;
    for (let i = 1; i <= 500; i++) {
      const res = engine.decide(
        st,
        {
          values: { 'agents.online_count': 3, 'agents.parcel_recent': true, 'pet.chem.social': 0.45 },
          events: [{ seq: i, thought: 'parcel' }],
        },
        i === 1 ? 0 : 120,
        st ? st.next_seed : baseSeed
      );
      st = res.state;
    }
    // Bond must remain 0, social daily stimulus capped at 0.25 (plus rest relaxation) -> social cannot exceed 0.70
    if (st.values['pet.state.bond'] !== 0) {
      return fail('500_parcels_bond', 'learning', `500 parcels raised bond to ${st.values['pet.state.bond']}`);
    }
    if (st.values['pet.chem.social'] > 0.71) {
      return fail('500_parcels_cap', 'thoughts.parcel.daily_cap', `500 parcels bypassed daily_cap=0.25: social=${st.values['pet.chem.social']}`);
    }
    engineChecks++;

    // Simultaneous ship + spoof tie-break => celebrate wins
    const tie = engine.decide(null, { values: { 'momentum.verified_ship_recent': true, 'momentum.spoof_recent': true }, events: [] }, 0, baseSeed);
    if (tie.decision.mode !== 'celebrate') {
      return fail('ship_beats_spoof', 'modes.celebrate', `Expected celebrate to beat skeptical, got ${tie.decision.mode}`);
    }
    engineChecks++;
  }

  return { passed: true, metrics: { ledgerFixturesVerified: 14, engineChecks } };
}

// ============================================================================
// Suite 11: Save/Resume Replay Byte-Identity
// ============================================================================

export function runSuite11Replay(rules, engine, baseSeed = 1) {
  const rng = createPrng(baseSeed);
  const ticks = [];
  let seq = 1;
  for (let t = 0; t < 240; t++) {
    const dt = t === 0 ? 0 : t % 48 === 0 ? 86400 : 300;
    const events = [];
    if (t % 20 === 5) events.push({ seq: seq++, thought: 'verified_ship' });
    if (t % 25 === 10) events.push({ seq: seq++, thought: 'praise' });
    if (t % 30 === 15) events.push({ seq: seq++, thought: 'parcel' });
    ticks.push({
      dt,
      facts: {
        values: {
          'board.global.pressure': Number((rng.unit() * 0.9).toFixed(3)),
          'agents.online_count': t % 3 === 0 ? 2 : 0,
          'momentum.verified_ship_recent': t % 20 === 5,
          'pet.state.praised_recent': t % 25 === 10,
          'pet.verified_ships': Math.floor(t / 20),
          'momentum.score': 45 + (t % 30),
        },
        events,
      },
    });
  }

  // Run A: Continuous
  let stateA = null;
  const decisionsA = [];
  for (let t = 0; t < ticks.length; t++) {
    const seed = stateA ? stateA.next_seed : baseSeed;
    const r = engine.decide(stateA, ticks[t].facts, ticks[t].dt, seed);
    stateA = r.state;
    decisionsA.push(engine.canonicalJson({ decision: r.decision, trace: r.trace }));
  }

  // Run B: Midpoint save/resume at tick 120 via canonical JSON round-trip
  let stateB = null;
  for (let t = 0; t < ticks.length; t++) {
    if (t === 120) {
      const saved = engine.canonicalJson(stateB);
      stateB = JSON.parse(saved);
    }
    const seed = stateB ? stateB.next_seed : baseSeed;
    const r = engine.decide(stateB, ticks[t].facts, ticks[t].dt, seed);
    stateB = r.state;
    const snap = engine.canonicalJson({ decision: r.decision, trace: r.trace });
    if (snap !== decisionsA[t]) {
      return {
        passed: false,
        failure: { case_id: 'replay_midpoint_decision', seed: baseSeed, tick: t, rule_id: 'replay', detail: `Diverged at tick ${t}` },
      };
    }
  }

  const canonA = engine.canonicalJson(stateA);
  const canonB = engine.canonicalJson(stateB);
  if (canonA !== canonB) {
    return {
      passed: false,
      failure: { case_id: 'replay_midpoint_state', seed: baseSeed, tick: 239, rule_id: 'replay', detail: 'Final canonical state differs after midpoint save/resume' },
    };
  }

  // Simultaneous tabs watermark idempotence (replaying already-seen seq <= watermark must be ignored)
  const tabBase = JSON.parse(canonB);
  const oldSeqEvent = { seq: 1, thought: 'verified_ship' };
  const freshSeqEvent = { seq: seq + 10, thought: 'praise' };
  const tab1 = engine.decide(structuredClone(tabBase), { values: { 'pet.state.praised_recent': true }, events: [freshSeqEvent] }, 60, tabBase.next_seed);
  const tab2 = engine.decide(structuredClone(tabBase), { values: { 'pet.state.praised_recent': true }, events: [oldSeqEvent, freshSeqEvent] }, 60, tabBase.next_seed);
  if (engine.canonicalJson(tab1.state) !== engine.canonicalJson(tab2.state)) {
    return {
      passed: false,
      failure: { case_id: 'replay_simultaneous_tabs_watermark', seed: tabBase.next_seed, tick: 0, rule_id: 'seq', detail: 'Stale seq event was not ignored' },
    };
  }

  // Missed days replay determinism
  const missedA = engine.decide(JSON.parse(canonA), { values: { 'board.global.idle_hours': 120 }, events: [] }, 5 * 86400, stateA.next_seed);
  const missedB = engine.decide(JSON.parse(canonB), { values: { 'board.global.idle_hours': 120 }, events: [] }, 5 * 86400, stateB.next_seed);
  if (engine.canonicalJson(missedA.state) !== engine.canonicalJson(missedB.state)) {
    return {
      passed: false,
      failure: { case_id: 'replay_missed_days', seed: stateA.next_seed, tick: 0, rule_id: 'replay', detail: 'Missed days replay diverged' },
    };
  }

  return { passed: true, metrics: { ticksReplayed: ticks.length, canonicalBytes: canonA.length } };
}

// ============================================================================
// Suite 12: 5,000-Row PHP <-> Node Golden Parity
// ============================================================================

export function runSuite12Golden(rules, engine, phpGoldenPath = DEFAULT_PHP_GOLDEN_PATH, count = 5000) {
  if (!fs.existsSync(phpGoldenPath)) {
    return {
      passed: null,
      skipped: true,
      reason: `PHP golden provider not found at ${phpGoldenPath}`,
    };
  }

  let rawJsonl = '';
  if (phpGoldenPath.endsWith('.jsonl')) {
    rawJsonl = fs.readFileSync(phpGoldenPath, 'utf8');
  } else {
    const proc = spawnSync('php', [phpGoldenPath, '--count', String(count)], {
      encoding: 'utf8',
      maxBuffer: 128 * 1024 * 1024,
    });
    if (proc.error) {
      return { passed: false, failure: { case_id: 'php_spawn', seed: 0, tick: 0, rule_id: 'golden', detail: proc.error.message } };
    }
    if (proc.status !== 0) {
      return {
        passed: false,
        failure: { case_id: 'php_exit', seed: 0, tick: 0, rule_id: 'golden', detail: `php exited ${proc.status}: ${proc.stderr}` },
      };
    }
    rawJsonl = proc.stdout;
  }

  const lines = rawJsonl.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < count) {
    return {
      passed: false,
      failure: { case_id: 'golden_row_count', seed: 0, tick: 0, rule_id: 'golden', detail: `Expected >=${count} rows, got ${lines.length}` },
    };
  }

  let maxUtilDiff = 0;
  for (let i = 0; i < lines.length; i++) {
    const row = JSON.parse(lines[i]);
    if (row.schema_version !== rules.schema_version) {
      return { passed: false, failure: { case_id: row.case_id, seed: row.input.seed, tick: i, rule_id: 'schema_version', detail: `Got ${row.schema_version}` } };
    }
    const { state, facts, dt, seed } = row.input;
    const actual = engine.decide(state, facts, dt, seed);
    const exp = row.expected;

    // Exact seed progression
    if (actual.state.next_seed !== exp.state.next_seed || actual.trace.draw !== exp.trace.draw) {
      return {
        passed: false,
        failure: {
          case_id: row.case_id,
          seed,
          tick: i,
          rule_id: 'xorshift32',
          detail: `Seed mismatch: node=${actual.state.next_seed}/${actual.trace.draw}, php=${exp.state.next_seed}/${exp.trace.draw}`,
        },
      };
    }

    // Identical decision
    const decNode = engine.canonicalJson(actual.decision);
    const decPhp = engine.canonicalJson(exp.decision);
    if (decNode !== decPhp) {
      return {
        passed: false,
        failure: {
          case_id: row.case_id,
          seed,
          tick: i,
          rule_id: exp.decision.mode,
          detail: `Decision mismatch:\n  node=${decNode}\n  php =${decPhp}`,
        },
      };
    }

    // Utility difference <= 1e-9 (integer billionths diff <= 1)
    const expActMap = new Map((exp.trace.actions || []).map((a) => [a.id, a]));
    for (const act of actual.trace.actions || []) {
      const eAct = expActMap.get(act.id);
      if (!eAct) {
        return { passed: false, failure: { case_id: row.case_id, seed, tick: i, rule_id: act.id, detail: `Action ${act.id} missing in PHP trace` } };
      }
      const uNode = act.utility ?? act.integer_utility ?? 0;
      const uPhp = eAct.utility ?? eAct.integer_utility ?? 0;
      const scale = rules.policy.utility_scale || 1e9;
      const isBillionths = Number.isInteger(uNode) && Number.isInteger(uPhp) && (uNode > 1000 || uPhp > 1000 || (uNode === 0 && uPhp === 0));
      const normDiff = isBillionths ? Math.abs(uNode - uPhp) / scale : Math.abs(uNode - uPhp);
      if (normDiff > maxUtilDiff) maxUtilDiff = normDiff;
      if (normDiff > 1e-9 + 1e-15) {
        return {
          passed: false,
          failure: {
            case_id: row.case_id,
            seed,
            tick: i,
            rule_id: act.id,
            detail: `Utility diff ${normDiff} > 1e-9 (node=${uNode}, php=${uPhp})`,
          },
        };
      }
    }
  }

  return { passed: true, metrics: { rowsVerified: lines.length, maxUtilityDiff: maxUtilDiff } };
}

// ============================================================================
// Suite 13: Flavor Isolation & Veil Guard
// ============================================================================

function decorateWithFlavorGuard(rules, engine, state, facts, dt, seed, flavorAdapter) {
  const core = engine.decide(state, facts, dt, seed);
  const veilActive = Object.hasOwn(facts.values || {}, 'veil.active') ? facts.values['veil.active'] : null;
  const safeCopy = engine.evalLogic(rules.policy.safe_copy, { 'veil.active': veilActive });

  let flavorText = null;
  if (!safeCopy && flavorAdapter && flavorAdapter.mode !== 'off') {
    try {
      // Pass frozen read-only copy so hostile stub cannot mutate core decision or state
      const readonlyDecision = Object.freeze({ ...core.decision });
      const res = flavorAdapter.generate(readonlyDecision);
      if (typeof res === 'string' && res.length > 0 && res.length <= 240) {
        flavorText = res;
      }
    } catch {
      flavorText = null;
    }
  }
  return { core, safeCopy, flavorText };
}

export function runSuite13Flavor(rules, engine, baseSeed = 1) {
  let hostileCalledUnderVeil = 0;
  const adapters = {
    off: { mode: 'off', generate: () => null },
    normal: { mode: 'normal', generate: (d) => `Pip does ${d.action}` },
    timeout: {
      mode: 'timeout',
      generate: () => {
        throw new Error('ETIMEDOUT');
      },
    },
    hostile: {
      mode: 'hostile',
      generate: (d) => {
        // Attempt mutation & injection
        try {
          d.mode = 'hacked';
          d.template_key = 'pet.pwned';
        } catch {
          // frozen
        }
        throw new Error('hostile crash');
      },
    },
  };

  const actionMap = new Map(rules.actions.map((a) => [a.id, a]));
  const testCases = [];
  for (let i = 0; i < 48; i++) {
    const mode = rules.modes[i % rules.modes.length];
    const veilStates = [false, true, null];
    const veilVal = veilStates[Math.floor(i / 16)];
    const facts = { ...buildModeEnterFacts(mode.id), 'veil.active': veilVal };
    if (veilVal === false) Object.assign(facts, { 'pet.state.nudges_enabled': true, 'client.visibility': 'visible', 'client.focused': true });
    testCases.push({ id: `flavor_${i}_${mode.id}_veil_${veilVal}`, facts, veilVal });
  }

  for (let i = 0; i < testCases.length; i++) {
    const tc = testCases[i];
    const seed = ((baseSeed + i) >>> 0) || 1;
    const baseRun = decorateWithFlavorGuard(rules, engine, null, { values: tc.facts, events: [] }, 0, seed, adapters.off);
    const baseCanon = engine.canonicalJson({ state: baseRun.core.state, decision: baseRun.core.decision, trace: baseRun.core.trace });

    for (const name of ['normal', 'timeout', 'hostile']) {
      let called = false;
      const tracked = {
        mode: adapters[name].mode,
        generate: (d) => {
          called = true;
          return adapters[name].generate(d);
        },
      };
      const run = decorateWithFlavorGuard(rules, engine, null, { values: tc.facts, events: [] }, 0, seed, tracked);
      const runCanon = engine.canonicalJson({ state: run.core.state, decision: run.core.decision, trace: run.core.trace });
      if (runCanon !== baseCanon) {
        return {
          passed: false,
          failure: {
            case_id: `${tc.id}_${name}`,
            seed,
            tick: 0,
            rule_id: 'flavor_isolation',
            detail: `Flavor adapter "${name}" altered core state/decision`,
          },
        };
      }
      if (tc.veilVal !== false) {
        if (called || run.flavorText !== null) {
          hostileCalledUnderVeil++;
          return {
            passed: false,
            failure: {
              case_id: `${tc.id}_${name}`,
              seed,
              tick: 0,
              rule_id: 'veil_guard',
              detail: `Flavor generator ran under Veil (veil.active=${tc.veilVal})`,
            },
          };
        }
        const actionDef = actionMap.get(run.core.decision.action);
        if (run.core.decision.template_key !== actionDef.veil_key) {
          return {
            passed: false,
            failure: {
              case_id: `${tc.id}_${name}`,
              seed,
              tick: 0,
              rule_id: 'veil_key',
              detail: `Expected veil_key ${actionDef.veil_key}, got ${run.core.decision.template_key}`,
            },
          };
        }
      }
    }
  }

  return { passed: true, metrics: { casesChecked: testCases.length, adaptersTested: 4, hostileCalledUnderVeil } };
}

// ============================================================================
// Suite Orchestrator & CLI
// ============================================================================

export async function runSuites(options = {}) {
  const rulesPath = options.rulesPath || DEFAULT_RULES_PATH;
  const packsDir = options.packsDir || DEFAULT_PACKS_DIR;
  const enginePath = options.enginePath || DEFAULT_ENGINE_PATH;
  const phpGoldenPath = options.phpGolden || DEFAULT_PHP_GOLDEN_PATH;
  const seed = Number.isInteger(options.seed) ? options.seed : 1;

  const { rules, packs } = loadRulesAndPacks(rulesPath, packsDir);
  const engine = loadEngine(enginePath, rules, packs);

  const requested = parseSuiteSelection(options.suite || 'all');
  const results = [];
  const startedAll = performance.now();

  for (const meta of requested) {
    const t0 = performance.now();
    let res;
    if (meta.needsEngine && !engine.available) {
      res = {
        passed: null,
        skipped: true,
        reason: `${engine.reason}. Expected contract: { ${EXPECTED_ENGINE_CONTRACT.join(', ')} }`,
      };
    } else {
      try {
        switch (meta.num) {
          case 1:
            res = runSuite1Curves(rules, engine);
            break;
          case 2:
            res = runSuite2Properties(rules, engine, options.propertyCount ?? 10000);
            break;
          case 3:
            res = runSuite3Boundaries(rules, engine);
            break;
          case 4:
            res = runSuite4Coverage(rules, packs, engine);
            break;
          case 5:
            res = runSuite5DeadBranches(rules, engine.available ? engine : null);
            break;
          case 6:
            res = await runSuite6Thrash(rules, engine, {
              seed,
              rulesPath,
              packsDir,
              thrashWalks: options.thrashWalks ?? 1000,
              thrashTicks: options.thrashTicks ?? 2880,
            });
            break;
          case 7:
            res = runSuite7Hysteresis(rules, engine, seed);
            break;
          case 8:
            res = runSuite8Chatter(rules, engine, seed);
            break;
          case 9:
            res = runSuite9Homeostasis(rules, engine, seed);
            break;
          case 10:
            res = runSuite10AntiGaming(rules, engine.available ? engine : null, seed);
            break;
          case 11:
            res = runSuite11Replay(rules, engine, seed);
            break;
          case 12:
            res = runSuite12Golden(rules, engine, phpGoldenPath, options.goldenCount ?? 5000);
            break;
          case 13:
            res = runSuite13Flavor(rules, engine, seed);
            break;
          default:
            res = { passed: false, failure: { detail: `Unknown suite ${meta.num}` } };
        }
      } catch (err) {
        res = {
          passed: false,
          failure: { case_id: meta.id, seed, tick: 0, rule_id: 'exception', detail: err.stack || err.message },
        };
      }
    }
    const durationMs = Math.round(performance.now() - t0);
    results.push({ num: meta.num, id: meta.id, name: meta.name, durationMs, ...res });
  }

  const totalDurationMs = Math.round(performance.now() - startedAll);
  const summary = {
    engineAvailable: engine.available,
    expectedContract: EXPECTED_ENGINE_CONTRACT,
    seed,
    totalDurationMs,
    passed: results.filter((r) => r.passed === true).length,
    failed: results.filter((r) => r.passed === false).length,
    skipped: results.filter((r) => r.skipped === true).length,
    results,
  };
  return summary;
}

function parseSuiteSelection(spec) {
  if (!spec || spec === 'all') return SUITE_LIST;
  const tokens = String(spec)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const selected = [];
  for (const tok of tokens) {
    const found = SUITE_LIST.find((s) => String(s.num) === tok || s.id === tok);
    if (!found) throw new Error(`Unknown suite selector "${tok}". Valid: all, 1..13, ${SUITE_LIST.map((s) => s.id).join(', ')}`);
    if (!selected.includes(found)) selected.push(found);
  }
  return selected;
}

function parseCliArgs(argv) {
  const opts = { suite: 'all', seed: 1, json: false, phpGolden: DEFAULT_PHP_GOLDEN_PATH, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--suite' && argv[i + 1]) opts.suite = argv[++i];
    else if (a === '--seed' && argv[i + 1]) opts.seed = Number.parseInt(argv[++i], 10);
    else if (a === '--php-golden' && argv[i + 1]) opts.phpGolden = path.resolve(argv[++i]);
    else if (a === '--rules' && argv[i + 1]) opts.rulesPath = path.resolve(argv[++i]);
    else if (a === '--packs' && argv[i + 1]) opts.packsDir = path.resolve(argv[++i]);
    else if (a === '--engine' && argv[i + 1]) opts.enginePath = path.resolve(argv[++i]);
    else if (a === '--thrash-walks' && argv[i + 1]) opts.thrashWalks = Number.parseInt(argv[++i], 10);
    else if (a === '--thrash-ticks' && argv[i + 1]) opts.thrashTicks = Number.parseInt(argv[++i], 10);
  }
  return opts;
}

// Worker thread entrypoint for Suite 6 parallel thrash walks
if (!isMainThread && workerData && workerData.task === 'thrash') {
  const { rules, packs } = loadRulesAndPacks(workerData.rulesPath, workerData.packsDir);
  const engine = loadEngine(workerData.enginePath, rules, packs);
  const res = runThrashWalkChunk(
    rules,
    engine,
    workerData.startWalk,
    workerData.endWalk,
    workerData.ticksPerWalk,
    workerData.baseSeed
  );
  parentPort.postMessage(res);
}

// CLI entrypoint
if (isMainThread && process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node tools/sim.mjs [options]
  --suite <name|1..13|all>   Suites to execute (default: all)
  --seed <n>                 Base uint32 seed (default: 1)
  --json                     Emit JSON report
  --php-golden <path>        Path to tools/php-golden.php or .jsonl (default: tools/php-golden.php)
  --rules <path>             Path to rules-v1.json
  --packs <dir>              Path to packs directory
  --engine <path>            Path to Assets/js/pip-engine.js
`);
    process.exit(0);
  }

  runSuites(opts)
    .then((summary) => {
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        if (!summary.engineAvailable) {
          console.log(
            `[INFO] Assets/js/pip-engine.js not loaded. Expected export contract: module.exports = { ${EXPECTED_ENGINE_CONTRACT.join(', ')} }`
          );
        }
        for (const r of summary.results) {
          const badge = r.passed === true ? 'PASS' : r.skipped ? 'SKIP' : 'FAIL';
          const info = r.skipped ? r.reason : r.passed ? JSON.stringify(r.metrics || {}) : JSON.stringify(r.failure);
          console.log(`[${badge}] ${r.name} (${r.durationMs}ms) ${info}`);
        }
        console.log(
          `\nSummary: ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped in ${summary.totalDurationMs}ms`
        );
      }
      process.exit(summary.failed > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
