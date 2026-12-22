// Copy and thought-pack contract for Pip.
// Run from the plugin root: node --test 'Test/js/copy.test.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PACK_PATH = 'Assets/rules/packs/thoughts.json';
const COPY_PATH = 'Assets/js/pip-copy.js';
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const rules = JSON.parse(read('Assets/rules/rules-v1.json'));
const require = createRequire(import.meta.url);

const OPS = rules.logic_operators;
const ARITY = { var: 1, '!': 1, '===': 2, '!==': 2, '>': 2, '>=': 2, '<': 2 };

// Structural check's predicate walker: one operator per object, known operators and arity.
function validateAst(node, label) {
  if (node === null || typeof node !== 'object') return;
  assert.equal(Object.keys(node).length, 1, `${label}: one operator per object`);
  const [[op, args]] = Object.entries(node);
  assert.ok(OPS.includes(op), `${label}: known operator ${op}`);
  if (op === 'var') {
    // A literal var lookup names its key; it is the only operator that takes a string.
    assert.equal(typeof args, 'string', `${label}: var takes a literal key`);
    assert.ok(Object.hasOwn(rules.parameters, args), `${label}: known parameter ${args}`);
    const tier = rules.parameters[args].tier;
    assert.ok(!['admin', 'render'].includes(tier), `${label}: ${args} is ${tier}`);
    return;
  }
  assert.ok(Array.isArray(args), `${label}: ${op} takes an array`);
  if (op === 'and' || op === 'or') assert.ok(args.length >= 2, `${label}: ${op} arity`);
  else assert.equal(args.length, ARITY[op], `${label}: ${op} arity`);
  args.forEach((child) => validateAst(child, label));
}

// Minimal reader used to prove a thought fires on its facts. Null never compares numerically.
function evaluate(node, facts) {
  if (node === null || typeof node !== 'object') return node;
  const [[op, args]] = Object.entries(node);
  const value = (x) => evaluate(x, facts);
  switch (op) {
    case 'var': return Object.hasOwn(facts, args) ? facts[args] : null;
    case '!': { const x = value(args[0]); return x === null ? true : !x; }
    case 'and': return args.every((x) => value(x) === true);
    case 'or': return args.some((x) => value(x) === true);
    default: {
      const [a, b] = args.map(value);
      if (op === '===') return a === b;
      if (op === '!==') return a !== b;
      if (typeof a !== 'number' || typeof b !== 'number') return false;
      if (op === '>') return a > b;
      if (op === '>=') return a >= b;
      return a < b;
    }
  }
}
const fires = (entry, facts) => evaluate(entry.when, facts);

function loadPack() {
  return JSON.parse(read(PACK_PATH));
}

function loadCopy() {
  return require(path.join(ROOT, COPY_PATH));
}

const BOSUN_OVERDUE = { 'bosun.enabled': true, 'bosun.healthy': true, 'bosun.open_findings': 2, 'bosun.oldest_overdue_days': 1.5 };

test('thoughts pack satisfies its expansion slot in rules-v1.json', () => {
  const slot = rules.expansion_slots.find((s) => s.id === 'thoughts');
  assert.ok(slot, 'rules declare a thoughts slot');
  // The slot path is relative to docs/, where TREE-SPEC.md lives.
  assert.equal(path.posix.join('Assets/rules', slot.file), PACK_PATH);
  const pack = loadPack();
  assert.deepEqual(Object.keys(pack), ['schema_version', 'id', 'entries']);
  assert.equal(pack.schema_version, rules.schema_version);
  assert.equal(pack.id, slot.id);
  assert.ok(Array.isArray(pack.entries));
  assert.ok(pack.entries.length > 0, 'pack is not empty');
  assert.ok(pack.entries.length <= slot.max_entries, `at most ${slot.max_entries} entries`);
});

test('every thought entry follows the slot contract', () => {
  const slot = rules.expansion_slots.find((s) => s.id === 'thoughts');
  const CONTRACT = ['id', 'trigger', 'when', 'mood', 'duration_s', 'stack_limit', 'multiplier', 'stimulus'];
  const ids = loadPack().entries.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, 'entry IDs are unique');
  assert.deepEqual([...ids].sort(), ids, 'entries are sorted by ID');
  for (const e of loadPack().entries) {
    const label = e.id || 'entry';
    assert.deepEqual(Object.keys(e), CONTRACT, `${label}: exact entry contract`);
    assert.ok(e.id.startsWith(slot.prefix), `${label}: prefixed ID`);
    assert.ok(Object.hasOwn(rules.thoughts, e.id) === false, `${label}: replaces no core thought`);
    assert.match(e.id, /^thoughts\.[a-z][a-z0-9_]*$/, `${label}: well-formed ID`);
    assert.ok(['rise', 'fall'].includes(e.trigger), `${label}: rise or fall only`);
    validateAst(e.when, label);
    assert.ok(Number.isInteger(e.mood) && Math.abs(e.mood) >= 1 && Math.abs(e.mood) <= 10, `${label}: mood is a small integer`);
    assert.ok(Number.isInteger(e.duration_s) && e.duration_s > 0, `${label}: positive duration`);
    assert.ok(Number.isInteger(e.stack_limit) && e.stack_limit >= 1, `${label}: stack limit`);
    assert.ok(typeof e.multiplier === 'number' && e.multiplier > 0 && e.multiplier < 1, `${label}: multiplier`);
    assert.ok(e.stimulus && typeof e.stimulus === 'object' && !Array.isArray(e.stimulus), `${label}: stimulus object`);
    for (const [chem, amount] of Object.entries(e.stimulus)) {
      assert.ok(Object.hasOwn(rules.chemicals, chem), `${label}: declared chemical ${chem}`);
      assert.ok(typeof amount === 'number' && Number.isFinite(amount) && amount !== 0 && Math.abs(amount) < 1, `${label}: ${chem} amount`);
    }
  }
});

test('thought predicates only use non-admin, non-render facts the loader may read', () => {
  const refs = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    const [[op, args]] = Object.entries(node);
    if (op === 'var') { refs.push(args); return; }
    args.forEach(walk);
  };
  for (const e of loadPack().entries) walk(e.when);
  assert.ok(refs.length > 0);
  for (const ref of refs) assert.ok(!/^(agents\.token_activity_band|agents\.budget_warn95|host\.|client\.event_loop_lag_ms|client\.hardware_concurrency|client\.device_memory_gb|client\.pressure_state|client\.surface|client\.reduced_motion)/.test(ref), `${ref} is not a brain fact`);
  assert.ok(loadPack().entries.every((e) => Object.keys(e.stimulus).every((c) => Object.hasOwn(rules.chemicals, c))));
});

const TOPICS = [
  ['streak milestone', 'rise', { 'pet.streak_days': 7, 'pet.tidy_streak': 0 }, { 'pet.streak_days': 2, 'pet.tidy_streak': 0 }],
  ['streak-lost soft sigh', 'fall', { 'pet.streak_days': 4 }, { 'pet.streak_days': 0 }],
  ['loose-thread two-hour warning', 'rise', { 'streak.active_window': true, 'streak.remaining_s': 7200, 'streak.work_met': false, 'streak.tidy_met': true }, { 'streak.active_window': true, 'streak.remaining_s': 7201, 'streak.work_met': false, 'streak.tidy_met': true }],
  ['Bosun lantern lit', 'rise', { ...BOSUN_OVERDUE }, { ...BOSUN_OVERDUE, 'bosun.oldest_overdue_days': 0 }],
  ['Bosun lantern cleared', 'fall', { ...BOSUN_OVERDUE }, { ...BOSUN_OVERDUE, 'bosun.open_findings': 0, 'bosun.oldest_overdue_days': 0 }],
  ['TimeBlock deep-focus headphones', 'rise', { 'timeblock.in_focus': true }, { 'timeblock.in_focus': false }],
  ['rainy windowsill', 'rise', { 'weather.condition': 'rain', 'weather.is_night': false }, { 'weather.condition': 'clear', 'weather.is_night': false }],
  ['snowy windowsill', 'rise', { 'weather.condition': 'snow' }, { 'weather.condition': 'clear' }],
  ['sunny windowsill', 'rise', { 'weather.condition': 'clear', 'weather.is_night': false }, { 'weather.condition': 'rain', 'weather.is_night': false }],
  ['night windowsill', 'rise', { 'weather.is_night': true }, { 'weather.is_night': false }],
  ['Cadence routine check-in', 'rise', { 'cadence.due_checkins': 1 }, { 'cadence.due_checkins': 0 }],
  ['DependencyPlugin tangled chains', 'rise', { 'deps.blocker_chains': 2 }, { 'deps.blocker_chains': 1 }],
  ['DependencyPlugin untangled', 'fall', { 'deps.blocker_chains': 2 }, { 'deps.blocker_chains': 0 }],
  ['agent pet-sitting appreciation', 'rise', { 'pet.state.returned_recent': true, 'agents.online_count': 1, 'pet.state.away': false }, { 'pet.state.returned_recent': true, 'agents.online_count': 0, 'pet.state.away': false }],
  ['calm weekend rest', 'rise', { 'time.is_weekend': true }, { 'time.is_weekend': false }],
];

for (const [name, trigger, whenTrue, whenFalse] of TOPICS) {
  test(`pack has a ${name} thought`, () => {
    const hit = loadPack().entries.find((e) => e.trigger === trigger && fires(e, whenTrue) === true && fires(e, whenFalse) === false);
    assert.ok(hit, `no ${trigger} thought separates ${JSON.stringify(whenTrue)} from ${JSON.stringify(whenFalse)}`);
  });
}

test('copy module is a UMD module with templates, CTAs and formatters', () => {
  const source = read(COPY_PATH);
  assert.doesNotMatch(source, /\beval\s*\(|new\s+Function\b|[^.\w]Function\s*\(|innerHTML|outerHTML|document\.write|insertAdjacentHTML|setTimeout\s*\(\s*['"`]/, 'CSP-safe source');
  const sandbox = { window: {} };
  vm.runInNewContext(source, sandbox, { filename: COPY_PATH });
  const api = sandbox.window.PipCopy;
  assert.ok(api && typeof api === 'object', 'window.PipCopy in a browser');
  const mod = loadCopy();
  for (const key of ['TEMPLATES', 'CTAS', 'renderCopy', 'explainTrace']) {
    assert.ok(Object.hasOwn(mod, key), `module exports ${key}`);
    assert.ok(Object.hasOwn(api, key), `window export ${key}`);
  }
  assert.equal(typeof mod.renderCopy, 'function');
  assert.equal(typeof mod.explainTrace, 'function');
});

test('every action template, safe template and CTA in rules-v1.json has copy', () => {
  const { TEMPLATES, CTAS } = loadCopy();
  const ctas = new Set(rules.actions.flatMap((a) => a.cta || []));
  for (const a of rules.actions) {
    assert.ok(typeof a.template_key === 'string' && Object.hasOwn(TEMPLATES, a.template_key), `${a.id}: template ${a.template_key}`);
    const safeKey = a.safe_template_key ?? a.veil_key;
    assert.ok(typeof safeKey === 'string' && Object.hasOwn(TEMPLATES, safeKey), `${a.id}: safe template ${safeKey}`);
    assert.ok(safeKey !== a.template_key, `${a.id}: distinct safe key`);
  }
  assert.ok(ctas.size > 0);
  for (const cta of ctas) assert.ok(typeof CTAS[cta] === 'string' && CTAS[cta].trim().length > 0, `CTA ${cta}`);
});

test('safe templates carry no placeholders, IDs, titles or links', () => {
  const { TEMPLATES } = loadCopy();
  const safeKeys = rules.actions.map((a) => a.safe_template_key ?? a.veil_key);
  for (const key of safeKeys) {
    const text = TEMPLATES[key];
    assert.equal(typeof text, 'string', `${key}: string`);
    assert.doesNotMatch(text, /[{}]/, `${key}: no substitutions`);
    assert.doesNotMatch(text, /\d/, `${key}: no IDs or counts`);
    assert.doesNotMatch(text, /https?:\/\/|www\.|\.com|href|#/i, `${key}: no links`);
    assert.ok(text.trim().length > 0 && text.trim().length <= 140, `${key}: concise`);
  }
});

test('renderCopy ignores vars under safe copy', () => {
  const { TEMPLATES, renderCopy } = loadCopy();
  const secrets = { task_id: 42, id: 42, title: 'Secret', name: 'Secret Person', project: 'Secret Project', label: 'Secret Label', url: 'https://secret.example/x', link: 'secret-link', count: 42, days: 42 };
  for (const key of Object.keys(TEMPLATES)) {
    const out = renderCopy(key, true, secrets);
    assert.equal(typeof out, 'string');
    assert.ok(out.trim().length > 0, `${key}: non-empty`);
    assert.ok(!out.includes('42') && !out.includes('Secret') && !out.includes('secret'), `${key}: leaks ${out}`);
    assert.doesNotMatch(out, /[{}]/, `${key}: unrendered token`);
  }
  assert.equal(renderCopy('pet.knock', true, secrets), renderCopy('pet.knock', true, {}), 'vars do not affect safe copy');
  assert.equal(renderCopy('pet.knock', true, undefined), TEMPLATES['pet.safe.knock']);
});

test('renderCopy fills non-safe templates and never renders HTML', () => {
  const { TEMPLATES, renderCopy } = loadCopy();
  for (const [key, text] of Object.entries(TEMPLATES)) {
    if (key.includes('.safe.')) continue;
    const tokens = [...text.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);
    assert.ok(tokens.length <= 2, `${key}: at most two placeholders`);
    const vars = Object.fromEntries(tokens.map((t) => [t, 'X' + t]));
    const out = renderCopy(key, false, vars);
    assert.ok(!out.includes('{'), `${key}: filled every token`);
    for (const t of tokens) assert.ok(out.includes('X' + t), `${key}: substituted ${t}`);
  }
  const hostile = renderCopy('pet.knock', false, { title: '<b onclick="x">Bold</b>', days: '<script>' });
  assert.ok(!hostile.includes('<'), 'no markup passes through');
  assert.ok(hostile.includes('Knock knock'), 'the line survives hostile values');
  assert.ok(renderCopy('pet.knock', false, { title: 'Fix the <b>login</b> flow', days: 4 }).includes('“Fix the login flow”'), 'tags are dropped, words are kept');
  assert.equal(renderCopy('pet.knock', false, { title: 'Write the spec', days: 4 }), renderCopy('pet.knock', false, { days: 4, title: 'Write the spec' }), 'deterministic');
  assert.ok(renderCopy('pet.knock', false, { title: 'Write the spec', days: 4 }).includes('Write the spec'));
  assert.ok(renderCopy('pet.knock', false, { title: 'Write the spec', days: 4 }).includes('4'));
});

test('renderCopy falls back to a neutral line and never mutates its inputs', () => {
  const { renderCopy, TEMPLATES } = loadCopy();
  const neutral = renderCopy('no.such.key', false, { title: 'Secret', task_id: 42 });
  assert.ok(neutral.trim().length > 0);
  assert.ok(!neutral.includes('Secret') && !neutral.includes('42'), 'unknown keys never substitute');
  assert.ok(!Object.values(TEMPLATES).some((t) => t.includes('Secret')));
  const vars = Object.freeze({ title: Object.freeze('Fixed'), days: 3 });
  assert.doesNotThrow(() => renderCopy('pet.knock', false, vars));
  assert.ok(Object.isFrozen(TEMPLATES), 'templates are frozen');
  assert.throws(() => { TEMPLATES['pet.knock'] = 'x'; }, TypeError);
  assert.equal(renderCopy(undefined, true, {}), neutral);
});

test('a fall thought rests once its condition returns and a rise thought never fires on unknown facts', () => {
  const pack = loadPack();
  const lit = pack.entries.find((e) => e.id.endsWith('.lantern_lit'));
  const cleared = pack.entries.find((e) => e.id.endsWith('.lantern_cleared'));
  assert.deepEqual(lit.when, cleared.when, 'lit and cleared watch the same predicate');
  assert.equal(fires(lit, { 'bosun.enabled': true, 'bosun.healthy': null, 'bosun.open_findings': null }), false, 'unknown facts never light the lantern');
  assert.equal(fires(cleared, { ...BOSUN_OVERDUE }), true, 'the predicate is what falls');
});

test('every thought pairs its mood sign with its tension', () => {
  for (const e of loadPack().entries) {
    if (Object.hasOwn(e.stimulus, 'tension')) assert.equal(Math.sign(e.stimulus.tension), -Math.sign(e.mood), `${e.id}: tension rises on low moods`);
    if (Object.hasOwn(e.stimulus, 'calm')) assert.equal(Math.sign(e.stimulus.calm), Math.sign(e.mood), `${e.id}: calm rises on high moods`);
  }
});

test('explainTrace reads a decision in plain English', () => {
  const { explainTrace } = loadCopy();
  const decision = { mode: 'poke', action: 'knock', pose: 'knock', ghost: 'perch_card', tier: 'nudge', template_key: 'pet.knock', cta: ['open_oldest', 'suggest_split', 'snooze'], accessories: [], drone: null, changed: true };
  const trace = {
    modes: [{ id: 'celebrate', enter: false, exit: true, ready: true }, { id: 'poke', enter: true, exit: false, ready: true }],
    gate: 'preempt',
    actions: [{ id: 'knock', eligible: true, utility: 900000000, retained: true }, { id: 'wait_here', eligible: true, utility: 400000000, retained: false }],
    draw: 270369,
    suppressed: ['nudge_spacing'],
  };
  const line = explainTrace(trace, decision, false);
  assert.equal(typeof line, 'string');
  assert.ok(line.trim().length >= 20, line);
  assert.equal(line, line.trim());
  assert.equal(line.endsWith('.'), true, 'one sentence');
  assert.equal(line.split('.').length, 2, 'one sentence, no abbreviations');
  assert.match(line, /Pip/);
  assert.match(line, /knock/i, 'names the chosen action');
});

test('explainTrace leaks nothing under safe copy', () => {
  const { explainTrace } = loadCopy();
  const secrets = ['Secret', '42', 'Acme', 'http', '#', 'task 9', 'knock'];
  const decision = { mode: 'poke', action: 'knock', template_key: 'pet.knock', cta: ['open_oldest'], title: 'Secret Project: launch', task_id: 42, project: 'Acme' };
  const trace = { modes: [{ id: 'Acme', enter: true }], gate: 'dwell', actions: [{ id: 'Secret 42', eligible: true, utility: 42, title: 'Secret' }], draw: 42, suppressed: ['Secret'] };
  const line = explainTrace(trace, decision, true);
  assert.ok(line.trim().length >= 20, line);
  assert.equal(line.endsWith('.'), true);
  for (const s of secrets) assert.ok(!line.includes(s), `safe trace leaks "${s}": ${line}`);
  assert.doesNotMatch(line, /\d/, 'no numbers under Veil');
  const plain = explainTrace({ ...trace, gate: 'dwell' }, { ...decision, action: 'wait_here', template_key: 'pet.wait_here', cta: [] }, true);
  assert.notEqual(plain, '', 'empty-target decision still explains');
});

test('explainTrace survives missing or hostile input', () => {
  const { explainTrace } = loadCopy();
  for (const safe of [true, false]) {
    for (const [trace, decision] of [[null, null], [undefined, undefined], [{}, {}], [[], { mode: 'constructor' }], [{ gate: 'Secret', modes: 'Secret', actions: {} }, { mode: '__proto__', action: 'toString', template_key: 7 }]]) {
      const line = explainTrace(trace, decision, safe);
      assert.equal(typeof line, 'string');
      assert.ok(line.trim().length >= 10 && line.endsWith('.'), line);
      assert.ok(!line.includes('Secret') && !line.includes('__proto__') && !line.includes('constructor') && !line.includes('toString'), line);
    }
  }
  assert.ok(explainTrace({ modes: [], gate: 'initial', actions: [], draw: 0, suppressed: [] }, { mode: 'idle', action: null }, false).length > 0);
});
