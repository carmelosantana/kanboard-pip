/*!
 * Pip engine, rules 1.0.0.
 *
 * A pure port of Model/DecisionEngine.php and Model/RuleLoader.php: the same
 * transition replayed in the browser and in Node. It reads no clock, network,
 * DOM or platform randomness, and it interprets rule data without eval or
 * the Function constructor, so it runs under a strict Content Security Policy.
 *
 *   PipEngine.decide(rules, state, facts, dt, seed)      rules first
 *   PipEngine.decide(state, facts, dt, seed[, rules])    TREE-SPEC order
 *
 * Both orders return {state, decision, trace}. Without a rules argument the
 * rules last returned by validateAndAssembleRules are used.
 *
 * Loader rejections throw PipError with one of these codes:
 *   malformed_json duplicate_key schema unknown_key unsafe_string literal
 *   operator single_key arity literal_path unknown_parameter forbidden_tier
 *   predicate parameter fact_type priority fallback_mode mode ambient action
 *   consideration curve thought trigger chemical duplicate_id replacement_id
 *   foreign_id bounds path pose pack slot entries list
 * Tick rejections use: tick event incumbent state rules seed.
 * Character pack rejections use: character clipped.
 *
 * Ghost waypoints are [x, y] in the authorized perch: x runs from its left
 * edge (0) to its right edge (1), y from its top edge (0), where the pet
 * stands, to its bottom edge (1). A path is walked in order and loops.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module !== null && typeof module.exports === 'object') {
    module.exports = api;
  } else {
    root.PipEngine = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var SCHEMA = '1.0.0';
  var OPERATORS = ['var', 'and', 'or', '!', '===', '!==', '>', '>=', '<'];
  var SLOTS = { scenarios: 256, thoughts: 32, drones: 32, ghost: 32, adversarial: 1024 };
  var SAFE_STRING = /^(?:[a-z][a-z0-9_.]*|packs\/[a-z]+\.json|1\.0\.0|!|===|!==|>|>=|<)$/;
  var UNSAFE_WORDS = ['eval', 'script', 'constructor', 'prototype'];
  var PERSISTENT = /^pet\.(?:chem\.|thoughts\.|memory\.|affinity\.|state\.(?:bond|stage|playful|diligent|sociable|curious|calm|brave|nudge_wait_s|snooze_remaining_s)$)/;
  var COUNTDOWNS = ['pet.state.nudge_wait_s', 'pet.state.snooze_remaining_s'];
  var HUMAN_CARE = ['praise', 'meal', 'play', 'return'];
  var GATES = ['initial', 'dwell', 'budget', 'hold', 'preempt', 'exit'];
  // Event thought => [recent flag, seconds the flag lasts after the event].
  var FLAGS = [
    ['verified_ship', 'momentum.verified_ship_recent', 6],
    ['spoof_eye_roll', 'momentum.spoof_recent', 6],
    ['praise', 'pet.state.praised_recent', 6],
    ['meal', 'pet.state.fed_recent', 6],
    ['play', 'pet.state.played_recent', 6],
    ['return', 'pet.state.returned_recent', 6],
    ['parcel', 'agents.parcel_recent', 120],
    ['drone_move', 'agents.forward_recent', 120],
    ['streak_lost_sigh', 'streak.lost_recent', 600],
    ['streak_milestone', 'streak.milestone', 600]
  ];
  var STATE_KEYS = ['now_s', 'seq', 'values', 'mode', 'action', 'mode_since', 'action_since', 'mode_ready',
    'action_ready', 'switches', 'stacks', 'short', 'long', 'weights', 'previous', 'daily', 'next_seed'];

  var hasOwn = function (object, key) { return Object.prototype.hasOwnProperty.call(object, key); };

  function PipError(code, detail) {
    var error = new Error(detail ? code + ': ' + detail : code);
    error.name = 'PipError';
    error.code = code;
    error.detail = detail === undefined ? '' : String(detail);
    Object.setPrototypeOf(error, PipError.prototype);
    return error;
  }
  PipError.prototype = Object.create(Error.prototype, { constructor: { value: PipError } });

  function fail(code, detail) { throw new PipError(code, detail); }
  function check(valid, code, detail) { if (!valid) { fail(code, detail); } }
  function isMap(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function isNumber(x) { return typeof x === 'number' && isFinite(x); }
  function isInt(x) { return typeof x === 'number' && Number.isInteger(x); }
  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }
  function unit(x) { return clamp(x, 0, 1); }

  function clone(x) {
    var out, key, i;
    if (x === null || typeof x !== 'object') { return x; }
    if (Array.isArray(x)) {
      out = new Array(x.length);
      for (i = 0; i < x.length; i++) { out[i] = clone(x[i]); }
      return out;
    }
    out = {};
    for (key in x) { if (hasOwn(x, key)) { out[key] = clone(x[key]); } }
    return out;
  }

  function deepFreeze(x) {
    var key;
    if (x !== null && typeof x === 'object' && !Object.isFrozen(x)) {
      Object.freeze(x);
      for (key in x) { if (hasOwn(x, key)) { deepFreeze(x[key]); } }
    }
    return x;
  }

  /** PHP 8.4 round(): half away from zero, tested against the unscaled value. */
  function roundTo(value, places) {
    var exponent, integral, edge, result;
    if (!isFinite(value) || value === 0) { return 0; }
    exponent = Math.pow(10, places);
    integral = Math.trunc(value * exponent);
    edge = (Math.abs(integral) + 0.5) / exponent;
    if (Math.abs(value) >= edge) { integral += value < 0 ? -1 : 1; }
    result = integral / exponent;
    return result === 0 ? 0 : result;
  }

  function relax(initial, rest, dt, halfLife) {
    return dt === 0 ? initial : rest + (initial - rest) * Math.pow(2, -dt / halfLife);
  }

  // ---------------------------------------------------------------- xorshift

  function xorshift32(seed) {
    var x = seed >>> 0;
    if (x === 0) { x = 1; }
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    return (x ^ (x << 5)) >>> 0;
  }

  /** floor(draw * sum / 2^32) exactly, for any non-negative safe integer sum. */
  function weightedDraw(draw, sum) {
    check(isInt(draw) && draw >= 0 && draw <= 0xffffffff && Number.isSafeInteger(sum) && sum >= 0, 'seed', 'draw or sum');
    return Number((BigInt(draw) * BigInt(sum)) >> 32n);
  }

  /** Index of the first cumulative weight strictly above the scaled draw. */
  function weightedIndex(weights, draw) {
    var sum = 0, i, offset;
    for (i = 0; i < weights.length; i++) {
      check(Number.isSafeInteger(weights[i]) && weights[i] >= 0, 'seed', 'weight');
      sum += weights[i];
    }
    offset = weightedDraw(draw, sum);
    for (i = 0; i < weights.length; i++) {
      if (offset < weights[i]) { return i; }
      offset -= weights[i];
    }
    return -1;
  }

  function Xorshift32(seed) {
    if (!(this instanceof Xorshift32)) { return xorshift32(seed); }
    this.state = (seed === undefined ? 1 : seed) >>> 0;
  }
  Xorshift32.prototype.next = function () {
    this.state = xorshift32(this.state);
    return this.state;
  };
  Xorshift32.prototype.pick = function (weights) { return weightedIndex(weights, this.next()); };
  Xorshift32.step = xorshift32;
  Xorshift32.weightedDraw = weightedDraw;
  Xorshift32.weightedIndex = weightedIndex;

  // ------------------------------------------------------------------ loader

  /** Strict JSON object decode that also rejects duplicate and numeric keys. */
  function decode(json) {
    var value, tokens, objects = [], i, token, key, top;
    check(typeof json === 'string', 'malformed_json');
    try {
      value = JSON.parse(json);
    } catch (error) {
      fail('malformed_json');
    }
    check(isMap(value), 'malformed_json', 'expected object');
    tokens = json.match(/"(?:[^"\\]|\\[\s\S])*"\s*:?|[{}]/g) || [];
    for (i = 0; i < tokens.length; i++) {
      token = tokens[i];
      if (token === '{') {
        objects.push({});
      } else if (token === '}') {
        objects.pop();
      } else if (token.charAt(token.length - 1) === ':') {
        key = JSON.parse(token.slice(0, -1));
        top = objects[objects.length - 1];
        check(top !== undefined && !hasOwn(top, key) && !(key.trim() !== '' && isFinite(Number(key))), 'duplicate_key', key);
        top[key] = true;
      }
    }
    return value;
  }

  function keys(value, required, optional, where) {
    var names, i;
    check(isMap(value), 'unknown_key', where);
    names = Object.keys(value);
    for (i = 0; i < required.length; i++) { check(hasOwn(value, required[i]), 'unknown_key', where + ' lacks ' + required[i]); }
    for (i = 0; i < names.length; i++) {
      check(required.indexOf(names[i]) >= 0 || (optional || []).indexOf(names[i]) >= 0, 'unknown_key', where + ' has ' + names[i]);
    }
  }

  function words(text) { return text.split(' '); }

  function safeString(value) {
    check(SAFE_STRING.test(value) && UNSAFE_WORDS.indexOf(value) < 0, 'unsafe_string', value);
  }

  function safe(value) {
    var key, i;
    if (Array.isArray(value)) {
      for (i = 0; i < value.length; i++) { safe(value[i]); }
    } else if (isMap(value)) {
      for (key in value) { if (hasOwn(value, key)) { safeString(key); safe(value[key]); } }
    } else if (typeof value === 'string') {
      safeString(value);
    } else {
      check(value === null || typeof value === 'boolean' || isNumber(value), 'literal');
    }
  }

  function ref(name, rules) {
    var parameter;
    check(typeof name === 'string', 'literal_path');
    check(isMap(rules.parameters) && hasOwn(rules.parameters, name), 'unknown_parameter', name);
    parameter = rules.parameters[name];
    check(parameter.tier === 'member' || parameter.tier === 'self', 'forbidden_tier', name);
    return parameter;
  }

  function ast(node, rules, predicate) {
    var names, op, args, many, i;
    if (node === null || typeof node !== 'object') {
      if (typeof node === 'string') { safeString(node); }
      check(node === null || typeof node !== 'number' || isFinite(node), 'literal');
      check(!predicate || typeof node === 'boolean', 'predicate');
      return;
    }
    names = Array.isArray(node) ? [] : Object.keys(node);
    check(names.length === 1, 'single_key');
    op = names[0];
    args = node[op];
    check(OPERATORS.indexOf(op) >= 0, 'operator', op);
    if (op === 'var') {
      check(typeof args === 'string', 'literal_path');
      check(!predicate || ref(args, rules).type === 'bool', 'predicate', args);
      ref(args, rules);
      return;
    }
    many = op === 'and' || op === 'or';
    check(Array.isArray(args) && (many ? args.length >= 2 : args.length === (op === '!' ? 1 : 2)), 'arity', op);
    for (i = 0; i < args.length; i++) { ast(args[i], rules, many || op === '!'); }
  }

  function normalize(parameter, value) {
    var range = parameter.range, valid;
    if (value === null || value === undefined) { return parameter.default; }
    switch (parameter.type) {
      case 'bool': valid = typeof value === 'boolean'; break;
      case 'enum': valid = range.indexOf(value) >= 0; break;
      case 'int': valid = isInt(value); break;
      case 'number': case 'unit': valid = isNumber(value); break;
      default: valid = false;
    }
    check(valid, 'fact_type', parameter.type);
    return typeof value === 'number' ? clamp(value, range[0], range[1]) : value;
  }

  function timing(row, where) {
    check(isInt(row.min_dwell_s) && row.min_dwell_s >= 0 && isInt(row.cooldown_s) && row.cooldown_s >= 0, 'action', where);
  }

  function thoughtShape(thought, rules, where) {
    var chemical;
    check(isInt(thought.duration_s) && thought.duration_s > 0 && isInt(thought.stack_limit) && thought.stack_limit > 0
      && isNumber(thought.multiplier) && thought.multiplier >= 0 && thought.multiplier <= 1
      && isNumber(thought.mood) && isMap(thought.stimulus), 'thought', where);
    for (chemical in thought.stimulus) {
      if (hasOwn(thought.stimulus, chemical)) {
        check(hasOwn(rules.chemicals, chemical) && isNumber(thought.stimulus[chemical]), 'chemical', chemical);
      }
    }
  }

  function scenarioShape(rules, entry, modes) {
    var key;
    check(isMap(entry.facts), 'pack', 'facts');
    check(typeof entry.mode === 'string' && hasOwn(modes, entry.mode), 'mode', String(entry.mode));
    for (key in entry.facts) {
      if (hasOwn(entry.facts, key)) { normalize(ref(key, rules), entry.facts[key]); }
    }
  }

  var ENTRY_KEYS = {
    scenarios: 'id mode facts',
    thoughts: 'id trigger when mood duration_s stack_limit multiplier stimulus',
    ghost: 'id behavior when waypoints',
    drones: 'id when pose'
  };

  function entryShape(rules, slot, entry, modes) {
    var i, point;
    keys(entry, words(ENTRY_KEYS[slot]), [], slot + ' entry');
    if (slot === 'scenarios') { scenarioShape(rules, entry, modes); return; }
    ast(entry.when, rules, true);
    if (slot === 'drones') {
      check(typeof entry.pose === 'string', 'pose');
    } else if (slot === 'ghost') {
      check(rules.surfaces.ghost_behaviors.indexOf(entry.behavior) >= 0, 'path', String(entry.behavior));
      check(Array.isArray(entry.waypoints) && entry.waypoints.length > 0, 'path', 'waypoints');
      for (i = 0; i < entry.waypoints.length; i++) {
        point = entry.waypoints[i];
        check(Array.isArray(point) && point.length === 2 && isNumber(point[0]) && isNumber(point[1]), 'path', 'waypoint');
        check(Math.min(point[0], point[1]) >= 0 && Math.max(point[0], point[1]) <= 1, 'bounds', entry.id);
      }
    } else {
      check(entry.trigger === 'rise' || entry.trigger === 'fall', 'trigger', String(entry.trigger));
      thoughtShape(entry, rules, entry.id);
    }
  }

  var SECTIONS = {
    chemicals: 'fuel energy curiosity calm social pride tension',
    memory: 'short_slots long_slots promote_after_s promote_top mood_base mood_rate_per_hour short_stress_half_life_s long_stress_half_life_s',
    learning: 'genome short_bounds long_radius trait_radius trait_daily_step short_half_life_s long_half_life_s eta human_bond_gain human_bond_cap_per_day',
    policy: 'mode_switch_limit mode_window_s action_commit_bonus utility_cut utility_scale nudge_gap_s snooze_s allow_nudge safe_copy',
    verification: 'settle_minute_utc creation_floor_s start_floor_s forward_hold_s subtask_lead_s burst_window_s burst_tasks burst_age_s solo_weight independent_weight unique_by artifact_order',
    momentum: 'initial scale baseline_floor baseline_alpha clip baseline_precision momentum_alpha stale_days stale_divisor rho_floor flow_window_days pressure_weights inflow_week_range wip_offset age_days_range stale_wip_days',
    streaks: 'utc_weekdays risk_lead_s reset_cue_s milestones counters',
    evolution: 'stages accessories',
    drones: 'max_visible presence_ttl_s pet_sit_budget_s flags poses',
    surfaces: 'supported default ghost_behaviors fallback ghost_floor perch_min_width_px jump_frames'
  };
  var CURVE_KEYS = { linear: 'type m b', power: 'type k', logistic: 'type s c', logit: 'type epsilon', piecewise: 'type points' };
  var CORE_SECTIONS = words('schema_version logic_operators parameters chemicals policy modes actions thoughts memory learning verification momentum streaks evolution drones surfaces expansion_slots scenarios');
  var MERGED_SECTIONS = ['overlays', 'paths'];

  function registry(r, modes) {
    var section, name, p, key, n, lists, i, j, ids, row, id;
    for (section in SECTIONS) { keys(r[section], words(SECTIONS[section]), [], section); }
    keys(r.momentum.pressure_weights, ['inflow', 'wip', 'age'], [], 'pressure_weights');
    for (name in r.parameters) {
      if (!hasOwn(r.parameters, name)) { continue; }
      p = r.parameters[name];
      keys(p, words('type range default unknown tier'), [], name);
      check(['member', 'self', 'admin', 'render'].indexOf(p.tier) >= 0 && ['int', 'number', 'unit', 'bool', 'enum'].indexOf(p.type) >= 0
        && (p.unknown === 'null' || p.unknown === 'default') && Array.isArray(p.range) && p.range.length >= 2, 'parameter', name);
      if (p.type === 'int' || p.type === 'number' || p.type === 'unit') {
        check(p.range.length === 2 && isNumber(p.range[0]) && isNumber(p.range[1]) && p.range[0] <= p.range[1], 'parameter', name);
      }
      check(normalize(p, p.default) === p.default, 'parameter', name);
    }
    for (key in r.chemicals) {
      if (!hasOwn(r.chemicals, key)) { continue; }
      keys(r.chemicals[key], ['half_life_s', 'rest', 'bounds'], [], key);
      ref('pet.chem.' + key, r);
      n = r.chemicals[key];
      check(isInt(n.half_life_s) && n.half_life_s > 0 && isNumber(n.rest) && Array.isArray(n.bounds)
        && n.bounds.length === 2 && n.bounds[0] === 0 && n.bounds[1] === 1, 'chemical', key);
    }
    lists = ['memory', 'learning', 'policy'];
    for (i = 0; i < lists.length; i++) {
      for (key in r[lists[i]]) {
        n = r[lists[i]][key];
        if (key === 'safe_copy' || key === 'allow_nudge') {
          ast(n, r, true);
        } else if (key === 'short_bounds') {
          check(Array.isArray(n) && n.length === 2 && n[0] === 0.5 && n[1] === 1.5, 'schema', key);
        } else {
          check(isNumber(n) && n > 0, 'schema', key);
        }
      }
    }
    lists = [r.modes, r.actions, r.scenarios, r.evolution.stages, r.evolution.accessories, r.drones.poses];
    for (i = 0; i < lists.length; i++) {
      check(Array.isArray(lists[i]), 'list');
      ids = {};
      for (j = 0; j < lists[i].length; j++) {
        row = lists[i][j];
        id = isMap(row) ? row.id : null;
        check(typeof id === 'string' && !hasOwn(ids, id), 'duplicate_id', String(id));
        ids[id] = true;
        if (i >= 3) {
          keys(row, ['id', 'when'], [], id);
          ast(row.when, r, true);
        }
      }
    }
    for (id in r.thoughts) {
      if (!hasOwn(r.thoughts, id)) { continue; }
      row = r.thoughts[id];
      keys(row, words('trigger when mood duration_s stack_limit multiplier stimulus'), ['daily_cap'], id);
      check(['event', 'rise', 'fall'].indexOf(row.trigger) >= 0, 'trigger', id);
      check(row.daily_cap === undefined || (isNumber(row.daily_cap) && row.daily_cap > 0), 'thought', id);
      ast(row.when, r, true);
      thoughtShape(row, r, id);
    }
    check(Array.isArray(r.streaks.counters) && isMap(r.drones.flags) && Array.isArray(r.surfaces.ghost_behaviors), 'list');
    for (i = 0; i < r.streaks.counters.length; i++) {
      keys(r.streaks.counters[i], ['counter', 'qualifies', 'on_miss'], [], 'counter');
      ref(r.streaks.counters[i].counter, r);
      ast(r.streaks.counters[i].qualifies, r, true);
    }
    for (name in r.drones.flags) {
      if (hasOwn(r.drones.flags, name)) { ref(name, r); check(typeof r.drones.flags[name] === 'string', 'pose'); }
    }
    for (i = 0; i < r.scenarios.length; i++) {
      keys(r.scenarios[i], ['id', 'mode', 'facts'], [], 'scenario');
      scenarioShape(r, r.scenarios[i], modes);
    }
  }

  function actionShape(a, r) {
    var i, j, c, curve, key, n, previous;
    keys(a, words('id mode when pose ghost tier template_key veil_key cta min_dwell_s cooldown_s weight trait drive advertised_gain considerations'), [], 'action');
    timing(a, a.id);
    ast(a.when, r, true);
    ref(a.drive, r);
    check(ref(a.trait, r).type === 'unit' && a.trait.indexOf('pet.state.') === 0 && a.trait !== 'pet.state.bond'
      && a.drive.indexOf('pet.chem.') === 0, 'action', a.id);
    ref('pet.affinity.' + a.id, r);
    check(typeof a.pose === 'string' && r.surfaces.ghost_behaviors.indexOf(a.ghost) >= 0
      && ['ambient', 'glance', 'nudge'].indexOf(a.tier) >= 0
      && a.template_key === 'pet.' + a.id && a.veil_key === 'pet.safe.' + a.id
      && Array.isArray(a.cta) && a.cta.every(function (cta) { return typeof cta === 'string'; })
      && isNumber(a.advertised_gain) && isNumber(a.weight) && a.weight > 0
      && Array.isArray(a.considerations) && a.considerations.length > 0, 'action', a.id);
    for (i = 0; i < a.considerations.length; i++) {
      c = a.considerations[i];
      keys(c, ['input', 'scale', 'invert', 'curve'], [], a.id);
      check(['int', 'number', 'unit'].indexOf(ref(c.input, r).type) >= 0 && isNumber(c.scale) && c.scale > 0
        && typeof c.invert === 'boolean', 'consideration', a.id);
      curve = c.curve;
      check(isMap(curve) && hasOwn(CURVE_KEYS, curve.type), 'curve', a.id);
      keys(curve, words(CURVE_KEYS[curve.type]), [], a.id);
      for (key in curve) {
        n = curve[key];
        if (key === 'points') {
          check(Array.isArray(n) && n.length >= 2, 'curve', a.id);
          previous = -1;
          for (j = 0; j < n.length; j++) {
            check(Array.isArray(n[j]) && n[j].length === 2 && isNumber(n[j][0]) && isNumber(n[j][1]) && n[j][0] > previous, 'curve', a.id);
            previous = n[j][0];
          }
          check(n[0][0] === 0 && previous === 1, 'curve', a.id);
        } else if (key !== 'type') {
          check(isNumber(n) && (key === 'epsilon' ? n > 0 && n < 0.5 : key === 'k' || key === 's' ? n > 0 : true), 'curve', a.id);
        }
      }
    }
  }

  /** Mirrors RuleLoader::validate for one rules object, with or without merged packs. */
  function validateRules(rules) {
    var i, key, slot, id, priority = Infinity, modes = {}, mode, action, names;
    check(isMap(rules), 'schema', 'rules');
    for (i = 0; i < CORE_SECTIONS.length; i++) {
      check(hasOwn(rules, CORE_SECTIONS[i]), 'unknown_key', 'rules lack ' + CORE_SECTIONS[i]);
    }
    for (key in rules) {
      if (!hasOwn(rules, key)) { continue; }
      check(CORE_SECTIONS.indexOf(key) >= 0 || MERGED_SECTIONS.indexOf(key) >= 0, 'unknown_key', 'rules have ' + key);
      check(key === 'schema_version' || (rules[key] !== null && typeof rules[key] === 'object'), 'schema', key);
    }
    check(rules.schema_version === SCHEMA && Array.isArray(rules.logic_operators)
      && rules.logic_operators.length === OPERATORS.length
      && rules.logic_operators.every(function (op, index) { return op === OPERATORS[index]; }), 'schema', 'version or operators');
    // Keys that are operators or literals are judged by the AST walk, which
    // names the precise fault. Everything else must be a safe identifier.
    safe(withoutPredicates(rules));
    names = Object.keys(SLOTS);
    check(Array.isArray(rules.expansion_slots) && rules.expansion_slots.length === names.length, 'slot');
    for (i = 0; i < names.length; i++) {
      slot = rules.expansion_slots[i];
      keys(slot, ['id', 'file', 'prefix', 'collection', 'max_entries'], [], 'slot');
      id = names[i];
      check(slot.id === id && slot.file === 'packs/' + id + '.json' && slot.prefix === id + '.' && slot.max_entries === SLOTS[id], 'slot', id);
    }
    check(Array.isArray(rules.modes) && rules.modes.length > 0 && Array.isArray(rules.actions), 'list');
    for (i = 0; i < rules.modes.length; i++) {
      check(isMap(rules.modes[i]) && typeof rules.modes[i].id === 'string', 'duplicate_id', 'mode');
      modes[rules.modes[i].id] = false;
    }
    registry(rules, modes);
    check(isMap(rules.policy.safe_copy) && Array.isArray(rules.policy.safe_copy['!=='])
      && isMap(rules.policy.safe_copy['!=='][0]) && rules.policy.safe_copy['!=='][0].var === 'veil.active'
      && rules.policy.safe_copy['!=='][1] === false, 'schema', 'safe_copy');
    for (i = 0; i < rules.modes.length; i++) {
      mode = rules.modes[i];
      keys(mode, ['id', 'priority', 'min_dwell_s', 'cooldown_s', 'enter', 'exit'], [], 'mode');
      timing(mode, mode.id);
      check(isInt(mode.priority) && mode.priority >= 0 && mode.priority < priority, 'priority', mode.id);
      priority = mode.priority;
      ast(mode.enter, rules, true);
      ast(mode.exit, rules, true);
    }
    check(priority === 0 && mode.enter === true, 'fallback_mode');
    for (i = 0; i < rules.actions.length; i++) {
      action = rules.actions[i];
      actionShape(action, rules);
      check(typeof action.mode === 'string' && hasOwn(modes, action.mode), 'mode', String(action.mode));
      if (action.tier === 'ambient' && action.when === true && !action.cooldown_s) { modes[action.mode] = true; }
    }
    for (key in modes) { check(modes[key] === true, 'ambient', key); }
    for (i = 0; i < MERGED_SECTIONS.length; i++) {
      key = MERGED_SECTIONS[i];
      if (hasOwn(rules, key)) {
        check(Array.isArray(rules[key]), 'list', key);
        rules[key].forEach(function (entry) { entryShape(rules, key === 'paths' ? 'ghost' : 'drones', entry, modes); });
      }
    }
  }

  /** A copy in which every predicate is replaced by true, for the identifier walk. */
  function withoutPredicates(x) {
    var out, key, i;
    if (x === null || typeof x !== 'object') { return x; }
    if (Array.isArray(x)) {
      out = [];
      for (i = 0; i < x.length; i++) { out.push(withoutPredicates(x[i])); }
      return out;
    }
    out = {};
    for (key in x) {
      if (hasOwn(x, key)) {
        out[key] = ['enter', 'exit', 'when', 'qualifies', 'allow_nudge', 'safe_copy'].indexOf(key) >= 0 ? true : withoutPredicates(x[key]);
      }
    }
    return out;
  }

  function coreIds(rules, slot) {
    var seen = {}, list, i, key;
    if (slot === 'thoughts') {
      for (key in rules.thoughts) { if (hasOwn(rules.thoughts, key)) { seen[key] = true; } }
      return seen;
    }
    list = slot === 'drones' ? rules.overlays : slot === 'ghost' ? rules.paths : slot === 'scenarios' ? rules.scenarios : [];
    for (i = 0; list && i < list.length; i++) { seen[list[i].id] = true; }
    return seen;
  }

  /** Validates one pack against its slot and returns its entries sorted by id. */
  function validatePack(rules, pack) {
    var id, entries, seen, own = {}, modes = {}, i, entry, key, other;
    keys(pack, ['schema_version', 'id', 'entries'], [], 'pack');
    id = pack.id;
    check(pack.schema_version === SCHEMA && typeof id === 'string' && hasOwn(SLOTS, id), 'pack', String(id));
    check(Array.isArray(pack.entries), 'pack', 'entries');
    check(pack.entries.length <= SLOTS[id], 'entries', id);
    entries = pack.entries;
    seen = coreIds(rules, id);
    for (i = 0; i < rules.modes.length; i++) { modes[rules.modes[i].id] = true; }
    for (i = 0; i < entries.length; i++) {
      entry = entries[i];
      check(isMap(entry), 'pack', 'entry');
      key = entry.id;
      check(typeof key === 'string', 'foreign_id');
      check(!hasOwn(seen, key), 'replacement_id', key);
      check(key.indexOf(id + '.') === 0 && key.length > id.length + 1, 'foreign_id', key);
      check(!hasOwn(own, key), 'duplicate_id', key);
      own[key] = true;
      if (id === 'adversarial') {
        safeString(key);
        check(hasOwn(entry, 'invalid')
          ? Object.keys(entry).length === 3 && typeof entry.reason === 'string'
          : Object.keys(entry).length === 3 && isMap(entry.input) && isMap(entry.expected), 'pack', key);
        continue;
      }
      // An entry may name nothing that belongs to another pack.
      safe(withoutPredicates(entry));
      for (other in SLOTS) {
        check(other === id || !mentions(entry, other + '.', key), 'foreign_id', key);
      }
      entryShape(rules, id, entry, modes);
    }
    return clone(entries).sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
  }

  function mentions(value, prefix, self) {
    var key;
    if (typeof value === 'string') { return value !== self && value.indexOf(prefix) === 0; }
    if (value === null || typeof value !== 'object') { return false; }
    for (key in value) {
      if (hasOwn(value, key) && ((!Array.isArray(value) && key.indexOf(prefix) === 0) || mentions(value[key], prefix, self))) { return true; }
    }
    return false;
  }

  var compiled = new WeakMap();
  var current = null;

  /**
   * Validates the core rules and every supplied pack, then merges the packs in
   * slot order exactly as RuleLoader::load does: scenarios join the cold cases,
   * thoughts join the thought map, drone entries become overlays, ghost entries
   * become paths. The adversarial pack is checked and never merged.
   *
   * packs is a map of slot id to pack, or a list of packs. Pass
   * options.onReject(slotId, error) to drop a bad pack instead of throwing.
   */
  function validateAndAssembleRules(baseRules, packs, options) {
    var rules, map = {}, i, slot, pack, entries, j, entry, key, id;
    validateRules(baseRules);
    rules = clone(baseRules);
    if (Array.isArray(packs)) {
      for (i = 0; i < packs.length; i++) {
        check(isMap(packs[i]) && typeof packs[i].id === 'string' && !hasOwn(map, packs[i].id), 'pack', 'list');
        map[packs[i].id] = packs[i];
      }
    } else if (packs !== undefined && packs !== null) {
      check(isMap(packs), 'pack', 'packs');
      map = packs;
    }
    for (key in map) { check(!hasOwn(map, key) || hasOwn(SLOTS, key), 'slot', key); }
    for (i = 0; i < rules.expansion_slots.length; i++) {
      slot = rules.expansion_slots[i];
      id = slot.id;
      pack = map[id];
      if (pack === undefined || pack === null) { continue; }
      try {
        check(isMap(pack) && pack.id === id, 'slot', id);
        entries = validatePack(rules, pack);
      } catch (error) {
        if (options && typeof options.onReject === 'function') { options.onReject(id, error); continue; }
        throw error;
      }
      if (id === 'adversarial') { continue; }
      for (j = 0; j < entries.length; j++) {
        entry = entries[j];
        if (id === 'thoughts') {
          key = entry.id;
          delete entry.id;
          rules.thoughts[key] = entry;
        } else if (id === 'drones') {
          (rules.overlays = rules.overlays || []).push(entry);
        } else if (id === 'ghost') {
          (rules.paths = rules.paths || []).push(entry);
        } else {
          rules.scenarios.push(entry);
        }
      }
    }
    deepFreeze(rules);
    compiled.set(rules, compile(rules));
    current = rules;
    return rules;
  }

  function compile(rules) {
    var c = { rules: rules, defaults: {}, persistent: {}, modes: {}, actions: {}, byMode: {}, thoughtIds: [], chems: [] };
    var key, i, action;
    for (key in rules.parameters) {
      if (hasOwn(rules.parameters, key)) {
        c.defaults[key] = rules.parameters[key].default;
        if (PERSISTENT.test(key)) { c.persistent[key] = rules.parameters[key].default; }
      }
    }
    for (i = 0; i < rules.modes.length; i++) {
      c.modes[rules.modes[i].id] = rules.modes[i];
      c.byMode[rules.modes[i].id] = [];
    }
    for (i = 0; i < rules.actions.length; i++) {
      action = rules.actions[i];
      c.actions[action.id] = action;
      c.byMode[action.mode].push(action);
    }
    c.thoughtIds = Object.keys(rules.thoughts).sort();
    for (key in rules.chemicals) {
      if (hasOwn(rules.chemicals, key)) { c.chems.push(['pet.chem.' + key, rules.chemicals[key].rest, rules.chemicals[key].half_life_s]); }
    }
    c.stageIds = rules.evolution.stages.map(function (stage) { return stage.id; });
    return c;
  }

  function prepare(rules) {
    var c;
    check(isMap(rules), 'rules', 'no rules loaded');
    c = compiled.get(rules);
    if (!c) {
      validateRules(rules);
      c = compile(rules);
      compiled.set(rules, c);
    }
    return c;
  }

  function isRules(x) {
    return isMap(x) && typeof x.schema_version === 'string' && isMap(x.parameters) && Array.isArray(x.modes);
  }

  // --------------------------------------------------------------- evaluator

  function evaluate(node, v) {
    var op, args, i, a, b, numbers, match;
    if (node === null || typeof node !== 'object') { return node; }
    for (op in node) { if (hasOwn(node, op)) { break; } }
    args = node[op];
    if (op === 'var') {
      a = v[args];
      return a === undefined ? null : a;
    }
    if (op === 'and' || op === 'or') {
      match = op === 'or';
      for (i = 0; i < args.length; i++) {
        if ((evaluate(args[i], v) === true) === match) { return match; }
      }
      return !match;
    }
    a = evaluate(args[0], v);
    if (op === '!') { return a !== true; }
    b = evaluate(args[1], v);
    numbers = typeof a === 'number' && typeof b === 'number';
    switch (op) {
      case '===': return a === b;
      case '!==': return a !== b;
      case '>': return numbers && a > b;
      case '>=': return numbers && a >= b;
      case '<': return numbers && a < b;
    }
    return fail('operator', op);
  }

  /** Evaluates one predicate over a flat map of facts. A missing key is unknown. */
  function evalLogic(expr, values, rules) {
    if (isRules(rules)) { ast(expr, rules, false); }
    return evaluate(expr, values || {});
  }

  function evaluateCurve(curve, x) {
    var l, epsilon, t, points, i, left, a, right, b;
    x = unit(x);
    switch (curve.type) {
      case 'linear':
        return unit(curve.m * x + curve.b);
      case 'power':
        return unit(Math.pow(x, curve.k));
      case 'logistic':
        l = function (at) { return 1 / (1 + Math.exp(-curve.s * (at - curve.c))); };
        return unit((l(x) - l(0)) / (l(1) - l(0)));
      case 'logit':
        epsilon = curve.epsilon;
        t = clamp(x, epsilon, 1 - epsilon);
        return unit(0.5 + Math.log(t / (1 - t)) / (2 * Math.log((1 - epsilon) / epsilon)));
      case 'piecewise':
        points = curve.points;
        left = points[0][0];
        a = points[0][1];
        for (i = 1; i < points.length; i++) {
          right = points[i][0];
          b = points[i][1];
          if (x <= right) { return unit(a + (b - a) * (x - left) / (right - left)); }
          left = right;
          a = b;
        }
    }
    return fail('curve', String(curve.type));
  }

  // ------------------------------------------------------------------ decide

  function mapOf(value, where) {
    if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) { return {}; }
    check(isMap(value), 'state', where);
    return value;
  }

  function loadState(state) {
    var s, source = state === null || state === undefined ? {} : state, list, i;
    check(isMap(source), 'state', 'state');
    s = {
      now_s: source.now_s === undefined ? 0 : source.now_s,
      seq: source.seq === undefined ? 0 : source.seq,
      values: clone(mapOf(source.values, 'values')),
      mode: source.mode === undefined ? null : source.mode,
      action: source.action === undefined ? null : source.action,
      mode_since: source.mode_since === undefined ? 0 : source.mode_since,
      action_since: source.action_since === undefined ? 0 : source.action_since,
      mode_ready: clone(mapOf(source.mode_ready, 'mode_ready')),
      action_ready: clone(mapOf(source.action_ready, 'action_ready')),
      switches: source.switches === undefined ? [] : clone(source.switches),
      stacks: clone(mapOf(source.stacks, 'stacks')),
      short: source.short === undefined ? [] : clone(source.short),
      long: source.long === undefined ? [] : clone(source.long),
      weights: clone(mapOf(source.weights, 'weights')),
      previous: clone(mapOf(source.previous, 'previous')),
      daily: clone(mapOf(source.daily, 'daily')),
      next_seed: source.next_seed === undefined ? 0 : source.next_seed
    };
    list = ['now_s', 'seq', 'mode_since', 'action_since'];
    for (i = 0; i < list.length; i++) { check(Number.isSafeInteger(s[list[i]]), 'state', list[i]); }
    check(Array.isArray(s.switches) && Array.isArray(s.short) && Array.isArray(s.long), 'state', 'lists');
    return s;
  }

  function remember(slots, item, limit) {
    var weakest = 0, i, slot, min;
    for (i = 0; i < slots.length; i++) {
      slot = slots[i];
      if (slot.group === item.group) {
        if (Math.abs(slot.strength) < Math.abs(item.strength)) { slots[i] = item; }
        return;
      }
      min = slots[weakest];
      if (weaker(slot, min)) { weakest = i; }
    }
    if (slots.length < limit) {
      slots.push(item);
    } else if (slots.length > 0 && Math.abs(slots[weakest].strength) < Math.abs(item.strength)) {
      slots[weakest] = item;
    }
  }

  function weaker(a, b) {
    var x = Math.abs(a.strength), y = Math.abs(b.strength);
    if (x !== y) { return x < y; }
    if (a.at !== b.at) { return a.at < b.at; }
    return a.group < b.group;
  }

  function sourcesKnown(node, known) {
    var key;
    if (node === null || typeof node !== 'object') { return true; }
    if (!Array.isArray(node) && hasOwn(node, 'var') && node.var !== null) { return known[node.var] === true; }
    for (key in node) {
      if (hasOwn(node, key) && !sourcesKnown(node[key], known)) { return false; }
    }
    return true;
  }

  function push(c, s, v, id) {
    var thought = c.rules.thoughts[id], stack = s.stacks[id] || [], factor, chemical, delta, used, room;
    if (stack.length >= thought.stack_limit) { stack.shift(); }
    factor = Math.pow(thought.multiplier, stack.length);
    stack.push({ until: s.now_s + thought.duration_s, factor: factor });
    s.stacks[id] = stack;
    for (chemical in thought.stimulus) {
      if (!hasOwn(thought.stimulus, chemical)) { continue; }
      delta = thought.stimulus[chemical] * factor;
      if (thought.daily_cap !== undefined && thought.daily_cap !== null) {
        if (!isMap(s.daily.stimulus)) { s.daily.stimulus = {}; }
        used = s.daily.stimulus[id] || 0;
        room = Math.max(0, thought.daily_cap - used);
        delta = clamp(delta, -room, room);
        s.daily.stimulus[id] = used + Math.abs(delta);
      }
      v['pet.chem.' + chemical] += delta;
    }
    remember(s.short, { group: id, strength: thought.mood * factor / 100, at: s.now_s }, c.rules.memory.short_slots);
  }

  function stimulate(c, s, v, events, known, dt) {
    var now = s.now_s, thoughts = c.rules.thoughts, id, stack, i, event, observed = [], flag, last;
    var thought, previous, currentValue, rise, confirmed, branches, hasOr, key, prior;
    for (id in s.stacks) {
      if (!hasOwn(s.stacks, id)) { continue; }
      stack = s.stacks[id].filter(function (item) { return item.until > now; });
      if (stack.length > 0 && hasOwn(thoughts, id)) { s.stacks[id] = stack; } else { delete s.stacks[id]; }
    }
    for (i = 0; i < c.chems.length; i++) {
      v[c.chems[i][0]] = relax(v[c.chems[i][0]], c.chems[i][1], dt, c.chems[i][2]);
    }
    for (i = 0; i < events.length; i++) {
      event = events[i];
      check(isMap(event) && Object.keys(event).length === 2 && isInt(event.seq) && typeof event.thought === 'string'
        && hasOwn(thoughts, event.thought) && thoughts[event.thought].trigger === 'event', 'event');
    }
    for (i = 0; i < events.length; i++) {
      event = events[i];
      if (event.seq <= s.seq) { continue; }
      s.seq = event.seq;
      observed.push(event.thought);
      push(c, s, v, event.thought);
    }
    // An event flag expires on its own clock, long before its mood stack does.
    for (i = 0; i < FLAGS.length; i++) {
      flag = FLAGS[i];
      stack = s.stacks[flag[0]];
      if (stack && stack.length > 0 && hasOwn(thoughts, flag[0])) {
        last = stack[stack.length - 1];
        if (last.until - thoughts[flag[0]].duration_s + flag[2] > now) {
          v[flag[1]] = true;
          known[flag[1]] = true;
        }
      }
    }
    for (i = 0; i < c.thoughtIds.length; i++) {
      id = c.thoughtIds[i];
      thought = thoughts[id];
      if (thought.trigger === 'event') { continue; }
      previous = s.previous[id] === undefined || s.previous[id] === null ? false : s.previous[id];
      currentValue = evaluate(thought.when, v) === true;
      rise = thought.trigger === 'rise';
      // A fall needs evidence for the branch that held last tick. A zero from
      // another adapter, or a source that went missing, cannot clear it.
      confirmed = true;
      if (!rise) {
        hasOr = isMap(thought.when) && Array.isArray(thought.when.or);
        branches = hasOr ? thought.when.or : [thought.when];
        for (key = 0; key < branches.length; key++) {
          prior = s.previous[id + '.' + key];
          if (prior === undefined || prior === null) { prior = previous; }
          if (prior && !sourcesKnown(branches[key], known)) { confirmed = false; }
          if (hasOr) { s.previous[id + '.' + key] = evaluate(branches[key], v) === true; }
        }
      }
      if (currentValue !== previous && currentValue === rise && confirmed) { push(c, s, v, id); }
      s.previous[id] = currentValue;
    }
    for (i = 0; i < c.chems.length; i++) { v[c.chems[i][0]] = unit(v[c.chems[i][0]]); }
    return observed;
  }

  function summarize(c, s, v, dt) {
    var memory = c.rules.memory, offset = 0, count = 0, id, stack, sum, i, target, step, short, eligible, strengths, max, min;
    for (id in s.stacks) {
      if (!hasOwn(s.stacks, id)) { continue; }
      stack = s.stacks[id];
      sum = 0;
      for (i = 0; i < stack.length; i++) { sum += stack[i].factor; }
      offset += sum * c.rules.thoughts[id].mood;
      count += stack.length;
    }
    v['pet.thoughts.active_count'] = Math.min(256, count);
    target = v['pet.thoughts.target'] = unit(memory.mood_base + offset / 100);
    step = memory.mood_rate_per_hour * dt / 3600;
    v['pet.thoughts.mood'] += clamp(target - v['pet.thoughts.mood'], -step, step);
    short = v['pet.thoughts.stress_short'] = relax(v['pet.thoughts.stress_short'], v['pet.chem.tension'], dt, memory.short_stress_half_life_s);
    v['pet.thoughts.stress_long'] = relax(v['pet.thoughts.stress_long'], short, dt, memory.long_stress_half_life_s);

    eligible = [];
    for (i = 0; i < s.short.length; i++) {
      if (s.now_s - s.short[i].at >= memory.promote_after_s) { eligible.push(i); }
    }
    eligible.sort(function (x, y) {
      var a = s.short[x], b = s.short[y], p = -Math.abs(a.strength), q = -Math.abs(b.strength);
      if (p !== q) { return p < q ? -1 : 1; }
      if (a.at !== b.at) { return a.at < b.at ? -1 : 1; }
      return a.group < b.group ? -1 : a.group > b.group ? 1 : 0;
    });
    eligible = eligible.slice(0, memory.promote_top);
    for (i = 0; i < eligible.length; i++) { remember(s.long, s.short[eligible[i]], memory.long_slots); }
    s.short = s.short.filter(function (item, index) { return eligible.indexOf(index) < 0; });
    v['pet.memory.short_count'] = s.short.length;
    v['pet.memory.long_count'] = s.long.length;
    strengths = s.short.concat(s.long);
    max = 0;
    min = 0;
    for (i = 0; i < strengths.length; i++) {
      max = Math.max(max, strengths[i].strength);
      min = Math.min(min, strengths[i].strength);
    }
    v['pet.memory.strongest_positive'] = max;
    v['pet.memory.strongest_negative'] = Math.abs(min);
  }

  function learn(c, s, v, before, observed, dt) {
    var config = c.rules.learning, genome = config.genome, radius = config.long_radius, actions = c.rules.actions;
    var i, id, key, long, stages = c.rules.evolution.stages, floor, care = 0, used, gain, a, reward, step, trait, budget, delta, next, total;
    for (i = 0; i < actions.length; i++) {
      id = actions[i].id;
      long = relax(s.weights[id] === undefined || s.weights[id] === null ? genome : s.weights[id], genome, dt, config.long_half_life_s);
      s.weights[id] = clamp(long, genome - radius, genome + radius);
      key = 'pet.affinity.' + id;
      v[key] = relax(v[key], s.weights[id], dt, config.short_half_life_s);
    }
    floor = c.stageIds.indexOf(v['pet.state.stage']);
    for (i = 0; i < stages.length; i++) {
      if (i > floor && evaluate(stages[i].when, v) === true) { v['pet.state.stage'] = stages[i].id; }
    }
    for (i = 0; i < observed.length; i++) { if (HUMAN_CARE.indexOf(observed[i]) >= 0) { care++; } }
    if (care) {
      used = s.daily.bond || 0;
      gain = Math.min(care * config.human_bond_gain, config.human_bond_cap_per_day - used);
      s.daily.bond = used + gain;
      v['pet.state.bond'] = unit(v['pet.state.bond'] + gain);
    }
    id = s.action;
    if (id === null || (!care && observed.indexOf('verified_ship') < 0)) { return; }
    a = c.actions[id];
    if (s.now_s - s.action_since < a.min_dwell_s) { return; }
    reward = clamp(v[a.drive] - before[a.drive] - a.advertised_gain, -1, 1);
    step = config.eta * reward;
    key = 'pet.affinity.' + id;
    v[key] = clamp(v[key] + step, config.short_bounds[0], config.short_bounds[1]);
    s.weights[id] = clamp(s.weights[id] + 0.2 * step, genome - radius, genome + radius);
    trait = a.trait;
    radius = config.trait_radius;
    if (!isMap(s.daily.traits)) { s.daily.traits = {}; }
    total = 0;
    for (key in s.daily.traits) { if (hasOwn(s.daily.traits, key)) { total += s.daily.traits[key]; } }
    budget = Math.max(0, config.trait_daily_step - total);
    delta = clamp(0.01 * reward, -budget, budget);
    next = clamp(v[trait] + delta, 0.5 - radius, 0.5 + radius);
    s.daily.traits[trait] = (s.daily.traits[trait] || 0) + Math.abs(next - v[trait]);
    v[trait] = next;
  }

  function selectMode(c, s, v, trace) {
    var now = s.now_s, policy = c.rules.policy, cutoff = now - policy.mode_window_s, prior = s.mode;
    var candidate = null, leaving = false, modes = c.rules.modes, i, mode, enter, exit, ready, old;
    s.switches = s.switches.filter(function (at) { return at > cutoff && at <= now; });
    for (i = 0; i < modes.length; i++) {
      mode = modes[i];
      enter = evaluate(mode.enter, v) === true;
      exit = evaluate(mode.exit, v) === true;
      ready = (s.mode_ready[mode.id] || 0) <= now;
      trace.modes.push({ id: mode.id, enter: enter, exit: exit, ready: ready });
      if (ready && enter && candidate === null) { candidate = mode.id; }
      if (mode.id === prior) { leaving = exit; }
    }
    check(candidate !== null, 'state', 'no mode is ready');
    if (prior !== null) {
      old = c.modes[prior];
      trace.gate = now - s.mode_since < old.min_dwell_s ? 'dwell'
        : s.switches.length >= policy.mode_switch_limit ? 'budget'
          : c.modes[candidate].priority > old.priority ? 'preempt'
            : leaving ? 'exit' : 'hold';
      if (trace.gate !== 'exit' && trace.gate !== 'preempt') { return; }
      s.switches.push(now);
      s.mode_ready[prior] = now + old.cooldown_s;
    }
    s.mode_since = now;
    s.mode = candidate;
  }

  function nudgeBlock(c, v, id, safeCopy) {
    if (safeCopy) { return 'safe_copy'; }
    if (v['pet.state.snooze_remaining_s'] > 0) { return 'snooze'; }
    if (v['pet.state.nudge_wait_s'] > 0) { return 'nudge_spacing'; }
    if (!evaluate(c.rules.policy.allow_nudge, v)) { return 'nudge_policy'; }
    if (v['client.surface'] === 'collapsed' || v['client.surface'] === 'video_pip') { return 'surface'; }
    if (id === 'free_drone' && !v['board.current.has_blocked_target']) { return 'no_target'; }
    if (id === 'knock' && !v['board.current.has_stale_target']) { return 'no_target'; }
    if (id === 'finish_one' && !(v['board.current.in_progress'] > 0 || v['board.global.in_progress'] > 0)) { return 'no_target'; }
    return null;
  }

  function score(c, a, v, incumbent, curves) {
    var product = 1, i, consideration, input, x, value, policy = c.rules.policy, result;
    for (i = 0; i < a.considerations.length; i++) {
      consideration = a.considerations[i];
      input = v[consideration.input];
      if (input === null || input === undefined) { return 0; }
      x = unit(input / consideration.scale);
      value = evaluateCurve(consideration.curve, consideration.invert ? 1 - x : x);
      curves.push(value);
      product *= value;
    }
    result = Math.pow(product, 1 / curves.length) * a.weight * (0.5 + v[a.trait])
      * v['pet.affinity.' + a.id] * (incumbent ? 1 + policy.action_commit_bonus : 1);
    return roundTo(result * policy.utility_scale, 0);
  }

  function drone(c, v) {
    var flags = c.rules.drones.flags, poses = c.rules.drones.poses, overlays = c.rules.overlays || [], key, i, j;
    for (key in flags) {
      if (hasOwn(flags, key) && v[key] > 0) { return flags[key]; }
    }
    for (i = 0; i < poses.length; i++) {
      if (evaluate(poses[i].when, v) === true) {
        if (poses[i].id === 'hover') {
          for (j = 0; j < overlays.length; j++) {
            if (evaluate(overlays[j].when, v) === true) { return overlays[j].pose; }
          }
        }
        return poses[i].id;
      }
    }
    return 'dock';
  }

  function selectAction(c, s, v, trace, modeChanged) {
    var policy = c.rules.policy, now = s.now_s, mode = s.mode, old = s.action, list = c.byMode[mode];
    var safeCopy = v['veil.active'] !== false || evaluate(policy.safe_copy, v) === true;
    var pool = [], hold = false, best = 0, i, a, eligible, why, curves, utility, cut, sum, offset, action, changed, shown, cta, accessories, items;
    for (i = 0; i < list.length; i++) {
      a = list[i];
      eligible = evaluate(a.when, v) === true && now >= (s.action_ready[a.id] || 0);
      if (eligible && a.tier === 'nudge') {
        why = nudgeBlock(c, v, a.id, safeCopy);
        if (why) {
          trace.suppressed.push(why);
          eligible = false;
        }
      }
      curves = [];
      utility = eligible ? score(c, a, v, old === a.id, curves) : 0;
      eligible = utility > 0;
      if (eligible) {
        pool.push([a.id, utility]);
        best = Math.max(best, utility);
        if (!modeChanged && a.id === old && now - s.action_since < a.min_dwell_s) { hold = true; }
      }
      trace.actions.push({ id: a.id, eligible: eligible, curves: curves, utility: utility, retained: false });
    }
    check(pool.length > 0, 'state', 'no action is eligible');
    cut = best * policy.utility_cut;
    pool = pool.filter(function (item) { return item[1] >= cut; });
    pool.sort(function (x, y) { return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0; });
    for (i = 0; i < trace.actions.length; i++) {
      trace.actions[i].retained = pool.some(function (item) { return item[0] === trace.actions[i].id; });
    }
    action = old;
    if (!hold) {
      sum = 0;
      for (i = 0; i < pool.length; i++) { sum += pool[i][1]; }
      offset = weightedDraw(trace.draw, sum);
      for (i = 0; i < pool.length; i++) {
        if (offset < pool[i][1]) { action = pool[i][0]; break; }
        offset -= pool[i][1];
      }
    }
    changed = modeChanged || action !== old;
    if (changed) {
      if (old !== null) { s.action_ready[old] = now + c.actions[old].cooldown_s; }
      s.action_since = now;
      s.action = action;
    }
    shown = c.actions[action];
    // A held mode may have lost its supporting facts during dwell or a budget lockout.
    if (evaluate(c.modes[mode].exit, v) === true) {
      shown = c.actions.idle_groom || shown;
      trace.suppressed.push('stale');
    }
    cta = changed && !safeCopy ? shown.cta.slice() : [];
    if (shown.tier === 'nudge' && cta.length > 0) { v['pet.state.nudge_wait_s'] = policy.nudge_gap_s; }
    accessories = [];
    items = c.rules.evolution.accessories;
    for (i = 0; i < items.length; i++) {
      if (evaluate(items[i].when, v) === true) { accessories.push(items[i].id); }
    }
    return {
      mode: mode,
      action: action,
      pose: shown.pose,
      ghost: safeCopy ? 'stay' : shown.ghost,
      tier: shown.tier,
      template_key: safeCopy ? shown.veil_key : shown.template_key,
      cta: cta,
      accessories: accessories,
      drone: drone(c, v),
      changed: changed
    };
  }

  function rounded(value) {
    var key, i;
    if (typeof value === 'number') { return Number.isInteger(value) ? (value === 0 ? 0 : value) : roundTo(value, 6); }
    if (value === null || typeof value !== 'object') { return value; }
    if (Array.isArray(value)) {
      for (i = 0; i < value.length; i++) { value[i] = rounded(value[i]); }
      return value;
    }
    for (key in value) { if (hasOwn(value, key)) { value[key] = rounded(value[key]); } }
    return value;
  }

  /**
   * Builds the working snapshot for one tick: saved brain values over registry
   * defaults, then the external facts. An explicit null Veil status withholds
   * every project-derived fact. A Bosun binding that is off or unhealthy clears
   * its counts, draft and glow.
   */
  function snapshotOf(c, s, input, cold, dt) {
    var v = {}, known = {}, key, value, parameter, normalized, unknown, i;
    for (key in c.defaults) { v[key] = c.defaults[key]; }
    for (key in c.persistent) {
      known[key] = c.persistent[key] !== null;
      if (hasOwn(s.values, key)) { v[key] = s.values[key]; }
    }
    for (i = 0; i < COUNTDOWNS.length; i++) { v[COUNTDOWNS[i]] = Math.max(0, v[COUNTDOWNS[i]] - dt); }
    unknown = hasOwn(input, 'veil.active') && input['veil.active'] === null;
    for (key in input) {
      if (!hasOwn(input, key)) { continue; }
      value = input[key];
      parameter = c.rules.parameters[key];
      normalized = normalize(parameter, value);
      if (value === null || value === undefined || (unknown && (parameter.tier === 'member' || key.indexOf('bosun.') === 0))) { continue; }
      if (COUNTDOWNS.indexOf(key) >= 0) {
        v[key] = Math.max(v[key], normalized);
      } else if (cold || !hasOwn(c.persistent, key)) {
        v[key] = normalized;
      }
      known[key] = true;
    }
    if (!v['bosun.enabled'] || !v['bosun.healthy']) {
      v['bosun.open_findings'] = v['bosun.oldest_overdue_days'] = 0;
      v['bosun.has_draft_ready'] = false;
      delete known['bosun.open_findings'];
      delete known['bosun.oldest_overdue_days'];
      delete known['bosun.has_draft_ready'];
    }
    return { v: v, known: known };
  }

  function readFacts(c, facts) {
    var input, events, key;
    check(isMap(facts), 'tick', 'facts');
    for (key in facts) { check(!hasOwn(facts, key) || key === 'values' || key === 'events', 'tick', key); }
    input = facts.values === undefined ? {} : Array.isArray(facts.values) && facts.values.length === 0 ? {} : facts.values;
    events = facts.events === undefined ? [] : facts.events;
    check(isMap(input) && Array.isArray(events), 'tick', 'values or events');
    for (key in input) { check(!hasOwn(input, key) || hasOwn(c.defaults, key), 'tick', key); }
    return { input: input, events: events };
  }

  function tick(c, state, facts, dt, seed) {
    var read = readFacts(c, facts), s, now, built, v, known, before, observed, priorMode, trace, decision, key;
    check(isInt(dt) && dt >= 0, 'tick', 'dt');
    check(isInt(seed), 'seed');
    s = loadState(state);
    check((s.mode === null || hasOwn(c.modes, s.mode)) && (s.action === null || hasOwn(c.actions, s.action)), 'incumbent');
    now = s.now_s + dt;
    check(Number.isSafeInteger(now), 'tick', 'dt');
    if (Math.floor(now / 86400) !== Math.floor(s.now_s / 86400)) { s.daily = {}; }
    s.now_s = now;
    built = snapshotOf(c, s, read.input, state === null || state === undefined, dt);
    v = built.v;
    known = built.known;
    before = {};
    for (key in v) { before[key] = v[key]; }
    observed = stimulate(c, s, v, read.events, known, dt);
    summarize(c, s, v, dt);
    learn(c, s, v, before, observed, dt);
    priorMode = s.mode;
    trace = { modes: [], gate: 'initial', actions: [], draw: xorshift32(seed), suppressed: [] };
    s.next_seed = trace.draw;
    selectMode(c, s, v, trace);
    decision = selectAction(c, s, v, trace, priorMode !== s.mode);
    s.values = {};
    for (key in c.persistent) { s.values[key] = v[key]; }
    return { state: rounded(s), decision: decision, trace: trace };
  }

  function decide(a, b, d, e, f) {
    if (isRules(a)) { return tick(prepare(a), b, d, e, f); }
    return tick(prepare(f === undefined || f === null ? current : f), a, b, d, e);
  }

  /** The working snapshot a renderer may read: every fact the brain saw this tick. */
  function snapshot(rules, state, facts) {
    var c = prepare(rules), s = loadState(state), read = readFacts(c, facts || {});
    return snapshotOf(c, s, read.input, state === null || state === undefined, 0).v;
  }

  /**
   * Ghost paths for one behavior. Conditional paths that match come first, in
   * id order. Unconditional paths are the fallback and are returned only when
   * no conditional path matches.
   */
  function ghostPaths(rules, values, behavior) {
    var paths = (rules && rules.paths) || [], matched = [], fallback = [], i;
    for (i = 0; i < paths.length; i++) {
      if (paths[i].behavior !== behavior) { continue; }
      if (paths[i].when === true) {
        fallback.push(paths[i]);
      } else if (evaluate(paths[i].when, values || {}) === true) {
        matched.push(paths[i]);
      }
    }
    return matched.length > 0 ? matched : fallback;
  }

  // ---------------------------------------------------------- canonical JSON

  function canonicalJson(value) {
    var names, parts, i;
    if (value === null || value === undefined) { return 'null'; }
    if (typeof value === 'number') {
      check(isFinite(value), 'literal', 'nonfinite');
      return value === 0 ? '0' : JSON.stringify(value);
    }
    if (typeof value === 'boolean') { return value ? 'true' : 'false'; }
    if (typeof value === 'string') { return JSON.stringify(value); }
    parts = [];
    if (Array.isArray(value)) {
      for (i = 0; i < value.length; i++) { parts.push(canonicalJson(value[i])); }
      return '[' + parts.join(',') + ']';
    }
    names = Object.keys(value).sort();
    for (i = 0; i < names.length; i++) {
      if (value[names[i]] !== undefined) { parts.push(JSON.stringify(names[i]) + ':' + canonicalJson(value[names[i]])); }
    }
    return '{' + parts.join(',') + '}';
  }

  // ---------------------------------------------------------- character packs

  var CHARACTER_SCHEMA = '1.0.0';
  var PIXELS = '.#o';

  function rectangle(rows, where) {
    var i, j;
    check(Array.isArray(rows) && rows.length > 0 && typeof rows[0] === 'string' && rows[0].length > 0, 'character', where);
    for (i = 0; i < rows.length; i++) {
      check(typeof rows[i] === 'string' && rows[i].length === rows[0].length, 'character', where + ' is not rectangular');
      for (j = 0; j < rows[i].length; j++) { check(PIXELS.indexOf(rows[i].charAt(j)) >= 0, 'character', where + ' has an invalid pixel'); }
    }
  }

  function accessoryIds(character, wanted) {
    var out = {}, aliases = character.aliases || {}, i, id;
    for (i = 0; wanted && i < wanted.length; i++) {
      id = hasOwn(aliases, wanted[i]) ? aliases[wanted[i]] : wanted[i];
      out[id] = true;
    }
    return out;
  }

  /**
   * Composes one frame of one pose at one growth stage into rows of pixels:
   * '.' clear, '#' ink, 'o' paper. Order: rig layers, stage charms, face,
   * accessories in pack order, then the frame's props.
   *
   * options: {stage, pose, frame, accessories: [ids], strict}. With strict, a
   * pixel that would fall outside the grid throws instead of being clipped.
   */
  function composeFrame(character, options) {
    var width = character.grid.width, height = character.grid.height, strict = options.strict === true;
    var stage = character.stages[options.stage], pose = character.poses[options.pose];
    var cells = [], positions = { grid: [0, 0] }, lifts = {}, active, frames, index, frame, rig, offset, i, j, layer, name, nudge, accessory, face, key;
    check(isMap(stage), 'character', 'unknown stage ' + options.stage);
    check(isMap(pose), 'character', 'unknown pose ' + options.pose);
    frames = pose.frames;
    index = (((options.frame | 0) % frames.length) + frames.length) % frames.length;
    frame = frames[index];
    rig = stage.rigs[frame.rig];
    check(isMap(rig), 'character', 'unknown rig ' + frame.rig);
    for (i = 0; i < height; i++) {
      cells.push([]);
      for (j = 0; j < width; j++) { cells[i].push('.'); }
    }

    function sprite(id) {
      if (stage.sprites && hasOwn(stage.sprites, id)) { return stage.sprites[id]; }
      check(hasOwn(character.sprites, id), 'character', 'unknown sprite ' + id);
      return character.sprites[id];
    }
    function blit(id, x, y) {
      var rows = sprite(id), row, column, pixel;
      for (row = 0; row < rows.length; row++) {
        for (column = 0; column < rows[row].length; column++) {
          pixel = rows[row].charAt(column);
          if (pixel === '.') { continue; }
          if (x + column < 0 || y + row < 0 || x + column >= width || y + row >= height) {
            check(!strict, 'clipped', id + ' on ' + options.stage + '/' + options.pose + '#' + index);
            continue;
          }
          cells[y + row][x + column] = pixel;
        }
      }
    }
    function anchor(id) {
      var a = rig.anchors && hasOwn(rig.anchors, id) ? rig.anchors[id] : stage.anchors[id], base, moved, lifted;
      check(a !== undefined, 'character', 'unknown anchor ' + id);
      if (a === null) { return null; }
      base = positions[a[0]];
      check(base !== undefined, 'character', 'unknown slot ' + a[0]);
      moved = (frame.anchor_nudge && frame.anchor_nudge[id]) || [0, 0];
      lifted = lifts[id] || [0, 0];
      return [base[0] + a[1] + moved[0] + lifted[0], base[1] + a[2] + moved[1] + lifted[1]];
    }
    function place(layers) {
      var n, at;
      for (n = 0; layers && n < layers.length; n++) {
        at = anchor(layers[n][1]);
        if (at !== null && layers[n][0] !== null) { blit(layers[n][0], at[0] + (layers[n][2] || 0), at[1] + (layers[n][3] || 0)); }
      }
    }

    offset = frame.offset || [0, 0];
    for (i = 0; i < rig.layers.length; i++) {
      layer = rig.layers[i];
      name = frame.swap && hasOwn(frame.swap, layer[0]) ? frame.swap[layer[0]] : layer[1];
      nudge = (frame.nudge && frame.nudge[layer[0]]) || [0, 0];
      positions[layer[0]] = [layer[2] + offset[0] + nudge[0], layer[3] + offset[1] + nudge[1]];
      if (name !== null) { blit(name, positions[layer[0]][0], positions[layer[0]][1]); }
    }
    active = accessoryIds(character, options.accessories);
    for (i = 0; i < character.accessories.length; i++) {
      accessory = character.accessories[i];
      if (active[accessory.id] && accessory.lifts) {
        for (key in accessory.lifts) {
          if (hasOwn(accessory.lifts, key)) {
            lifts[key] = [(lifts[key] ? lifts[key][0] : 0) + accessory.lifts[key][0], (lifts[key] ? lifts[key][1] : 0) + accessory.lifts[key][1]];
          }
        }
      }
    }
    place(stage.charms);
    if (frame.face) {
      face = character.faces[frame.face];
      check(isMap(face), 'character', 'unknown face ' + frame.face);
      place([[face.eye_l, 'eye_l'], [face.eye_r, 'eye_r'], [face.mouth, 'mouth']]);
    }
    for (i = 0; i < character.accessories.length; i++) {
      accessory = character.accessories[i];
      if (active[accessory.id]) {
        place(accessory.frames ? accessory.frames[index % accessory.frames.length] : accessory.layers);
      }
    }
    place(frame.props);
    return cells.map(function (row) { return row.join(''); });
  }

  /**
   * The Ghost contrast halo: pads the bitmap by one pixel on every side and
   * turns each clear pixel that touches ink, diagonals included, into paper.
   */
  function halo(rows) {
    var height = rows.length, width = rows[0].length, out = [], y, x, dy, dx, line, pixel, touches;
    function at(px, py) { return px < 0 || py < 0 || px >= width || py >= height ? '.' : rows[py].charAt(px); }
    for (y = -1; y <= height; y++) {
      line = '';
      for (x = -1; x <= width; x++) {
        pixel = at(x, y);
        if (pixel === '.') {
          touches = false;
          for (dy = -1; dy <= 1 && !touches; dy++) {
            for (dx = -1; dx <= 1; dx++) {
              if (at(x + dx, y + dy) === '#') { touches = true; break; }
            }
          }
          pixel = touches ? 'o' : '.';
        }
        line += pixel;
      }
      out.push(line);
    }
    return out;
  }

  /**
   * Checks that a character pack can stand in for the core character: every
   * stage, pose and accessory the rules name is drawable, on a grid that never
   * clips. Returns {stages, poses, accessories, frames}.
   */
  function validateCharacter(character, rules) {
    var stages, poses = [], accessories, i, j, k, id, pose, frames = 0, all, seen;
    check(isMap(character) && character.character_schema === CHARACTER_SCHEMA, 'character', 'character_schema');
    check(typeof character.id === 'string' && /^[a-z][a-z0-9_]*$/.test(character.id) && typeof character.name === 'string'
      && typeof character.species === 'string', 'character', 'identity');
    check(isMap(character.grid) && isInt(character.grid.width) && isInt(character.grid.height)
      && character.grid.width > 0 && character.grid.height > 0, 'character', 'grid');
    check(isMap(character.palette) && /^#[0-9A-F]{6}$/.test(character.palette.paper) && /^#[0-9A-F]{6}$/.test(character.palette.ink), 'character', 'palette');
    check(isMap(character.halo) && character.halo.width === 1 && character.halo.color === 'paper', 'character', 'halo');
    check(isMap(character.sprites) && isMap(character.faces) && isMap(character.stages) && isMap(character.poses)
      && Array.isArray(character.accessories), 'character', 'sections');
    for (id in character.sprites) { if (hasOwn(character.sprites, id)) { rectangle(character.sprites[id], 'sprite ' + id); } }
    stages = rules.evolution.stages.map(function (stage) { return stage.id; });
    for (i = 0; i < stages.length; i++) {
      check(isMap(character.stages[stages[i]]), 'character', 'missing stage ' + stages[i]);
      for (id in character.stages[stages[i]].sprites || {}) { rectangle(character.stages[stages[i]].sprites[id], stages[i] + ' sprite ' + id); }
    }
    for (i = 0; i < rules.actions.length; i++) {
      if (poses.indexOf(rules.actions[i].pose) < 0) { poses.push(rules.actions[i].pose); }
    }
    accessories = rules.evolution.accessories.map(function (item) { return item.id; });
    all = character.accessories.map(function (item) { return item.id; });
    for (i = 0; i < accessories.length; i++) { check(all.indexOf(accessories[i]) >= 0, 'character', 'missing accessory ' + accessories[i]); }
    for (id in character.aliases || {}) { check(all.indexOf(character.aliases[id]) >= 0, 'character', 'alias ' + id); }
    for (i = 0; i < poses.length; i++) {
      pose = character.poses[poses[i]];
      check(isMap(pose) && Array.isArray(pose.frames) && pose.frames.length >= 2 && pose.frames.length <= 4, 'character', 'pose ' + poses[i]);
      for (j = 0; j < stages.length; j++) {
        seen = {};
        for (k = 0; k < pose.frames.length; k++) {
          seen[composeFrame(character, { stage: stages[j], pose: poses[i], frame: k, strict: true }).join('\n')] = true;
          composeFrame(character, { stage: stages[j], pose: poses[i], frame: k, accessories: all, strict: true });
          frames++;
        }
        check(Object.keys(seen).length >= 2, 'character', 'pose ' + poses[i] + ' does not move at ' + stages[j]);
      }
    }
    check(isMap(character.mini_icon) && isMap(character.mini_icon.grid) && isMap(character.mini_icon.states)
      && [16, 20].indexOf(character.mini_icon.grid.width) >= 0 && character.mini_icon.grid.height === character.mini_icon.grid.width, 'character', 'mini_icon');
    for (id in character.mini_icon.states) {
      rectangle(character.mini_icon.states[id], 'mini icon ' + id);
      check(character.mini_icon.states[id].length === character.mini_icon.grid.height
        && character.mini_icon.states[id][0].length === character.mini_icon.grid.width, 'character', 'mini icon ' + id);
    }
    check(hasOwn(character.mini_icon.states, character.mini_icon.default), 'character', 'mini icon default');
    return { stages: stages, poses: poses, accessories: accessories, frames: frames };
  }

  return {
    VERSION: SCHEMA,
    GATES: GATES,
    STATE_KEYS: STATE_KEYS,
    PipError: PipError,
    Xorshift32: Xorshift32,
    xorshift32: xorshift32,
    weightedDraw: weightedDraw,
    weightedIndex: weightedIndex,
    decode: decode,
    validateRules: validateRules,
    validatePredicate: function (rules, node) { ast(node, rules, true); return true; },
    validatePack: validatePack,
    validateAndAssembleRules: validateAndAssembleRules,
    decide: decide,
    evalLogic: evalLogic,
    evaluateCurve: evaluateCurve,
    canonicalJson: canonicalJson,
    roundTo: roundTo,
    snapshot: snapshot,
    ghostPaths: ghostPaths,
    composeFrame: composeFrame,
    halo: halo,
    validateCharacter: validateCharacter
  };
}));
