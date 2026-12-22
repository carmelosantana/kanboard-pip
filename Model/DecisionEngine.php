<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Model;

use InvalidArgumentException;

/** Only immutable rule indexes are shared across calls. Simulation time is supplied by the caller. */
final class DecisionEngine
{
    private array $rules;
    private array $defaults = [];
    private array $persistent = [];
    private array $modes;
    private array $actions;
    private array $byMode = [];

    public function __construct(?array $rules = null)
    {
        $this->rules = $rules ?? RuleLoader::load();
        ksort($this->rules['thoughts'], SORT_STRING);
        $this->modes = array_column($this->rules['modes'], null, 'id');
        $this->actions = array_column($this->rules['actions'], null, 'id');
        foreach ($this->actions as $id => $action) {
            $this->byMode[$action['mode']][$id] = $action;
        }
        foreach ($this->rules['parameters'] as $key => $parameter) {
            $this->defaults[$key] = $parameter['default'];
            if (preg_match('/^pet\.(?:chem\.|thoughts\.|memory\.|affinity\.|state\.(?:bond|stage|playful|diligent|sociable|curious|calm|brave|nudge_wait_s|snooze_remaining_s)$)/', $key)) {
                $this->persistent[$key] = $parameter['default'];
            }
        }
    }

    public function decide(?array $state, array $facts, int $dt, int $seed): array
    {
        $facts += ['values' => [], 'events' => []];
        $input = $facts['values'];
        $events = $facts['events'];
        if ($dt < 0 || count($facts) !== 2 || !is_array($input)
            || !is_array($events) || !array_is_list($events) || array_diff_key($input, $this->defaults)) {
            throw new InvalidArgumentException('Invalid tick');
        }
        $s = ($state ?? []) + [
            'now_s' => 0, 'seq' => 0, 'values' => [], 'mode' => null, 'action' => null,
            'mode_since' => 0, 'action_since' => 0, 'mode_ready' => [], 'action_ready' => [],
            'switches' => [], 'stacks' => [], 'short' => [], 'long' => [], 'weights' => [],
            'previous' => [], 'daily' => [], 'next_seed' => 0,
        ];
        if (($s['mode'] !== null && !isset($this->modes[$s['mode']]))
            || ($s['action'] !== null && !isset($this->actions[$s['action']]))) {
            throw new InvalidArgumentException('Invalid incumbent');
        }
        $now = $s['now_s'] + $dt;
        if (intdiv($now, 86400) !== intdiv($s['now_s'], 86400)) {
            $s['daily'] = [];
        }
        $s['now_s'] = $now;
        $v = array_intersect_key($s['values'], $this->persistent) + $this->defaults;
        foreach (['pet.state.nudge_wait_s', 'pet.state.snooze_remaining_s'] as $key) {
            $v[$key] = max(0, $v[$key] - $dt);
        }
        // A declared null explicitly revokes scope. Cold fixtures may omit the
        // adapter entirely and supply already scoped aggregates. Both use safe copy.
        $unknown = array_key_exists('veil.active', $input) && $input['veil.active'] === null;
        $known = $this->persistent;
        foreach ($input as $key => $value) {
            $parameter = $this->rules['parameters'][$key];
            $normalized = RuleLoader::normalize($parameter, $value);
            if ($value === null || ($unknown && ($parameter['tier'] === 'member' || str_starts_with($key, 'bosun.')))) {
                continue;
            }
            if ($key === 'pet.state.nudge_wait_s' || $key === 'pet.state.snooze_remaining_s') {
                $v[$key] = max($v[$key], $normalized);
            } elseif ($state === null || !isset($this->persistent[$key])) {
                $v[$key] = $normalized;
            }
            $known[$key] = true;
        }
        if (!$v['bosun.enabled'] || !$v['bosun.healthy']) {
            $v['bosun.open_findings'] = $v['bosun.oldest_overdue_days'] = 0;
            $v['bosun.has_draft_ready'] = false;
            unset($known['bosun.open_findings'], $known['bosun.oldest_overdue_days'], $known['bosun.has_draft_ready']);
        }
        $before = $v;
        $observed = $this->stimulate($s, $v, $events, $known, $dt);
        $this->summarize($s, $v, $dt);
        $this->learn($s, $v, $before, $observed, $dt);
        $priorMode = $s['mode'];
        $trace = ['modes' => [], 'gate' => 'initial', 'actions' => [], 'draw' => Xorshift32::next($seed), 'suppressed' => []];
        $s['next_seed'] = $trace['draw'];
        $this->selectMode($s, $v, $trace);
        $decision = $this->selectAction($s, $v, $trace, $priorMode !== $s['mode']);
        $s['values'] = array_intersect_key($v, $this->persistent);
        return ['state' => self::rounded($s), 'decision' => $decision, 'trace' => $trace];
    }

    private static function evaluate(mixed $node, array $v): mixed
    {
        if (!is_array($node)) {
            return $node;
        }
        $op = array_key_first($node);
        $args = $node[$op];
        if ($op === 'var') {
            return $v[$args];
        }
        if ($op === 'and' || $op === 'or') {
            $match = $op === 'or';
            foreach ($args as $arg) {
                if ((self::evaluate($arg, $v) === true) === $match) {
                    return $match;
                }
            }
            return !$match;
        }
        $a = self::evaluate($args[0], $v);
        if ($op === '!') {
            return $a !== true;
        }
        $b = self::evaluate($args[1], $v);
        $numbers = (is_int($a) || is_float($a)) && (is_int($b) || is_float($b));
        return match ($op) {
            '===' => $numbers ? $a == $b : $a === $b,
            '!==' => $numbers ? $a != $b : $a !== $b,
            '>' => $numbers && $a > $b,
            '>=' => $numbers && $a >= $b,
            '<' => $numbers && $a < $b,
        };
    }

    private function selectMode(array &$s, array $v, array &$trace): void
    {
        $now = $s['now_s'];
        $policy = $this->rules['policy'];
        $cutoff = $now - $policy['mode_window_s'];
        $s['switches'] = array_values(array_filter($s['switches'], static fn ($at) => $at > $cutoff && $at <= $now));
        $prior = $s['mode'];
        $candidate = null;
        foreach ($this->modes as $id => $mode) {
            $enter = self::evaluate($mode['enter'], $v) === true;
            $exit = self::evaluate($mode['exit'], $v) === true;
            $ready = ($s['mode_ready'][$id] ?? 0) <= $now;
            $trace['modes'][] = compact('id', 'enter', 'exit', 'ready');
            if ($ready && $enter && $candidate === null) {
                $candidate = $id;
            }
            if ($id === $prior) {
                $leaving = $exit;
            }
        }
        if ($prior !== null) {
            $old = $this->modes[$prior];
            $trace['gate'] = match (true) {
                $now - $s['mode_since'] < $old['min_dwell_s'] => 'dwell',
                count($s['switches']) >= $policy['mode_switch_limit'] => 'budget',
                $this->modes[$candidate]['priority'] > $old['priority'] => 'preempt',
                $leaving => 'exit',
                default => 'hold',
            };
            if (!in_array($trace['gate'], ['exit', 'preempt'], true)) {
                return;
            }
            $s['switches'][] = $now;
            $s['mode_ready'][$prior] = $now + $old['cooldown_s'];
        }
        $s['mode_since'] = $now;
        $s['mode'] = $candidate;
    }

    private static function clamp(float $value, float $lo = 0, float $hi = 1): float
    {
        return max($lo, min($hi, $value));
    }

    public static function curve(array $curve, float $x): float
    {
        $x = self::clamp($x);
        switch ($curve['type']) {
            case 'linear':
                return self::clamp($curve['m'] * $x + $curve['b']);
            case 'power':
                return self::clamp($x ** $curve['k']);
            case 'logistic':
                $l = static fn (float $t) => 1 / (1 + exp(-$curve['s'] * ($t - $curve['c'])));
                return self::clamp(($l($x) - $l(0)) / ($l(1) - $l(0)));
            case 'logit':
                $epsilon = $curve['epsilon'];
                $t = self::clamp($x, $epsilon, 1 - $epsilon);
                return self::clamp(0.5 + log($t / (1 - $t)) / (2 * log((1 - $epsilon) / $epsilon)));
            case 'piecewise':
                [$left, $a] = $curve['points'][0];
                foreach (array_slice($curve['points'], 1) as [$right, $b]) {
                    if ($x <= $right) {
                        return self::clamp($a + ($b - $a) * ($x - $left) / ($right - $left));
                    }
                    [$left, $a] = [$right, $b];
                }
        }
        throw new InvalidArgumentException('Invalid curve');
    }

    private function nudgeBlock(array $v, string $id, bool $safe): ?string
    {
        return match (true) {
            $safe => 'safe_copy',
            $v['pet.state.snooze_remaining_s'] > 0 => 'snooze',
            $v['pet.state.nudge_wait_s'] > 0 => 'nudge_spacing',
            !self::evaluate($this->rules['policy']['allow_nudge'], $v) => 'nudge_policy',
            in_array($v['client.surface'], ['collapsed', 'video_pip'], true) => 'surface',
            $id === 'free_drone' && !$v['board.current.has_blocked_target'] => 'no_target',
            $id === 'knock' && !$v['board.current.has_stale_target'] => 'no_target',
            $id === 'finish_one' && !($v['board.current.in_progress'] > 0 || $v['board.global.in_progress'] > 0) => 'no_target',
            default => null,
        };
    }

    private function score(array $a, array $v, bool $incumbent, array &$curves): int
    {
        $product = 1.0;
        foreach ($a['considerations'] as $c) {
            $input = $v[$c['input']];
            if ($input === null) {
                return 0;
            }
            $x = self::clamp($input / $c['scale']);
            $curves[] = $value = self::curve($c['curve'], $c['invert'] ? 1 - $x : $x);
            $product *= $value;
        }
        $policy = $this->rules['policy'];
        $score = $product ** (1 / count($curves)) * $a['weight'] * (0.5 + $v[$a['trait']])
            * $v['pet.affinity.' . $a['id']] * ($incumbent ? 1 + $policy['action_commit_bonus'] : 1);
        return (int) round($score * $policy['utility_scale'], 0, PHP_ROUND_HALF_UP);
    }

    private function selectAction(array &$s, array &$v, array &$trace, bool $modeChanged): array
    {
        $policy = $this->rules['policy'];
        $safe = $v['veil.active'] !== false || self::evaluate($policy['safe_copy'], $v);
        $now = $s['now_s'];
        $mode = $s['mode'];
        $old = $s['action'];
        $pool = [];
        $hold = false;
        foreach ($this->byMode[$mode] as $id => $a) {
            $eligible = self::evaluate($a['when'], $v) === true && $now >= ($s['action_ready'][$id] ?? 0);
            if ($eligible && $a['tier'] === 'nudge' && ($why = $this->nudgeBlock($v, $id, $safe))) {
                $trace['suppressed'][] = $why;
                $eligible = false;
            }
            $curves = [];
            $utility = $eligible ? $this->score($a, $v, $old === $id, $curves) : 0;
            $eligible = $utility > 0;
            if ($eligible) {
                $pool[$id] = $utility;
                if (!$modeChanged && $id === $old && $now - $s['action_since'] < $a['min_dwell_s']) {
                    $hold = true;
                }
            }
            $trace['actions'][] = compact('id', 'eligible', 'curves', 'utility');
        }
        $cut = max($pool) * $policy['utility_cut'];
        $pool = array_filter($pool, static fn ($u) => $u >= $cut);
        ksort($pool, SORT_STRING);
        foreach ($trace['actions'] as $i => $item) {
            $trace['actions'][$i]['retained'] = isset($pool[$item['id']]);
        }
        $action = $old;
        if (!$hold) {
            $offset = Xorshift32::weightedDraw($trace['draw'], array_sum($pool));
            foreach ($pool as $id => $weight) {
                if ($offset < $weight) {
                    $action = $id;
                    break;
                }
                $offset -= $weight;
            }
        }
        $changed = $modeChanged || $action !== $old;
        if ($changed) {
            if ($old !== null) {
                $s['action_ready'][$old] = $now + $this->actions[$old]['cooldown_s'];
            }
            $s['action_since'] = $now;
            $s['action'] = $action;
        }
        $a = $this->actions[$action];
        // A held mode may have lost its supporting facts during dwell or budget lockout.
        if (self::evaluate($this->modes[$mode]['exit'], $v)) {
            $a = $this->actions['idle_groom'];
            $trace['suppressed'][] = 'stale';
        }
        $tier = $a['tier'];
        $pose = $a['pose'];
        $ghost = $safe ? 'stay' : $a['ghost'];
        $template_key = $safe ? $a['veil_key'] : $a['template_key'];
        $cta = $changed && !$safe ? $a['cta'] : [];
        if ($tier === 'nudge' && $cta) {
            $v['pet.state.nudge_wait_s'] = $policy['nudge_gap_s'];
        }
        $accessories = [];
        foreach ($this->rules['evolution']['accessories'] as $item) {
            if (self::evaluate($item['when'], $v)) {
                $accessories[] = $item['id'];
            }
        }
        $drone = $this->drone($v);
        return compact('mode', 'action', 'pose', 'ghost', 'tier', 'template_key', 'cta', 'accessories', 'drone', 'changed');
    }

    private function drone(array $v): string
    {
        foreach ($this->rules['drones']['flags'] as $key => $pose) {
            if ($v[$key] > 0) {
                return $pose;
            }
        }
        foreach ($this->rules['drones']['poses'] as $pose) {
            if (self::evaluate($pose['when'], $v)) {
                if ($pose['id'] === 'hover') {
                    foreach ($this->rules['overlays'] ?? [] as $overlay) {
                        if (self::evaluate($overlay['when'], $v)) {
                            return $overlay['pose'];
                        }
                    }
                }
                return $pose['id'];
            }
        }
        return 'dock';
    }

    private const FLAGS = [
        'verified_ship' => ['momentum.verified_ship_recent', 6],
        'spoof_eye_roll' => ['momentum.spoof_recent', 6],
        'praise' => ['pet.state.praised_recent', 6],
        'meal' => ['pet.state.fed_recent', 6],
        'play' => ['pet.state.played_recent', 6],
        'return' => ['pet.state.returned_recent', 6],
        'parcel' => ['agents.parcel_recent', 120],
        'drone_move' => ['agents.forward_recent', 120],
        'streak_lost_sigh' => ['streak.lost_recent', 600],
        'streak_milestone' => ['streak.milestone', 600],
    ];

    private static function relax(float $initial, float $rest, int $dt, int $halfLife): float
    {
        return $dt === 0 ? $initial : $rest + ($initial - $rest) * (2 ** (-$dt / $halfLife));
    }

    private static function rounded(array $state): array
    {
        foreach ($state as $key => $value) {
            if (is_float($value)) {
                $state[$key] = round($value, 6, PHP_ROUND_HALF_UP) ?: 0.0;
            } elseif (is_array($value)) {
                $state[$key] = self::rounded($value);
            }
        }
        return $state;
    }

    private function stimulate(array &$s, array &$v, array $events, array $known, int $dt): array
    {
        $now = $s['now_s'];
        $thoughts = $this->rules['thoughts'];
        foreach ($s['stacks'] as $id => $stack) {
            $active = array_filter($stack, static fn ($item) => $item['until'] > $now);
            if ($active) {
                $s['stacks'][$id] = array_values($active);
            } else {
                unset($s['stacks'][$id]);
            }
        }
        foreach ($this->rules['chemicals'] as $name => $chemical) {
            $key = 'pet.chem.' . $name;
            $v[$key] = self::relax($v[$key], $chemical['rest'], $dt, $chemical['half_life_s']);
        }
        $observed = [];
        foreach ($events as $event) {
            if (!is_array($event) || count($event) !== 2 || !is_int($event['seq'] ?? null)
                || !is_string($event['thought'] ?? null) || ($thoughts[$event['thought']]['trigger'] ?? null) !== 'event') {
                throw new InvalidArgumentException('Invalid event');
            }
            if ($event['seq'] <= $s['seq']) {
                continue;
            }
            $s['seq'] = $event['seq'];
            $id = $event['thought'];
            $observed[] = $id;
            $this->push($s, $v, $id);
        }
        // Event flags expire independently of the (usually much longer) mood stack.
        foreach (self::FLAGS as $id => [$key, $ttl]) {
            $stack = $s['stacks'][$id] ?? [];
            if ($stack && end($stack)['until'] - $thoughts[$id]['duration_s'] + $ttl > $now) {
                $v[$key] = $known[$key] = true;
            }
        }
        foreach ($thoughts as $id => $thought) {
            if ($thought['trigger'] === 'event') {
                continue;
            }
            $previous = $s['previous'][$id] ?? false;
            $current = self::evaluate($thought['when'], $v) === true;
            $rise = $thought['trigger'] === 'rise';
            // A composite fall needs evidence for the branch that was actually
            // true last tick. A zero from a different adapter cannot clear it.
            $confirmed = true;
            if (!$rise) {
                foreach ($thought['when']['or'] ?? [$thought['when']] as $index => $branch) {
                    $key = $id . '.' . $index;
                    if (($s['previous'][$key] ?? $previous) && !self::sourcesKnown($branch, $known)) {
                        $confirmed = false;
                    }
                    if (isset($thought['when']['or'])) {
                        $s['previous'][$key] = self::evaluate($branch, $v) === true;
                    }
                }
            }
            if ($current !== $previous && $current === $rise && $confirmed) {
                $this->push($s, $v, $id);
            }
            $s['previous'][$id] = $current;
        }
        foreach ($this->rules['chemicals'] as $name => $chemical) {
            $key = 'pet.chem.' . $name;
            $v[$key] = self::clamp($v[$key]);
        }
        return $observed;
    }

    private static function sourcesKnown(mixed $node, array $known): bool
    {
        if (!is_array($node)) {
            return true;
        }
        if (isset($node['var'])) {
            return isset($known[$node['var']]);
        }
        return array_all($node, static fn ($child) => self::sourcesKnown($child, $known));
    }

    private function push(array &$s, array &$v, string $id): void
    {
        $thought = $this->rules['thoughts'][$id];
        $stack = $s['stacks'][$id] ?? [];
        if (count($stack) >= $thought['stack_limit']) {
            array_shift($stack);
        }
        $factor = $thought['multiplier'] ** count($stack);
        $stack[] = ['until' => $s['now_s'] + $thought['duration_s'], 'factor' => $factor];
        $s['stacks'][$id] = $stack;
        foreach ($thought['stimulus'] as $chemical => $amount) {
            $delta = $amount * $factor;
            if (isset($thought['daily_cap'])) {
                $used = $s['daily']['stimulus'][$id] ?? 0;
                $room = max(0, $thought['daily_cap'] - $used);
                $delta = self::clamp($delta, -$room, $room);
                $s['daily']['stimulus'][$id] = $used + abs($delta);
            }
            $v['pet.chem.' . $chemical] += $delta;
        }
        self::remember($s['short'], [
            'group' => $id, 'strength' => $thought['mood'] * $factor / 100, 'at' => $s['now_s'],
        ], $this->rules['memory']['short_slots']);
    }

    private static function remember(array &$slots, array $item, int $limit): void
    {
        $weakest = 0;
        foreach ($slots as $i => $slot) {
            if ($slot['group'] === $item['group']) {
                if (abs($slot['strength']) < abs($item['strength'])) {
                    $slots[$i] = $item;
                }
                return;
            }
            $min = $slots[$weakest];
            if ([abs($slot['strength']), $slot['at'], $slot['group']] < [abs($min['strength']), $min['at'], $min['group']]) {
                $weakest = $i;
            }
        }
        if (count($slots) < $limit) {
            $slots[] = $item;
        } elseif (abs($slots[$weakest]['strength']) < abs($item['strength'])) {
            $slots[$weakest] = $item;
        }
    }

    private function summarize(array &$s, array &$v, int $dt): void
    {
        $memory = $this->rules['memory'];
        $offset = $count = 0;
        foreach ($s['stacks'] as $id => $stack) {
            $offset += array_sum(array_column($stack, 'factor')) * $this->rules['thoughts'][$id]['mood'];
            $count += count($stack);
        }
        $v['pet.thoughts.active_count'] = min(256, $count);
        $target = $v['pet.thoughts.target'] = self::clamp($memory['mood_base'] + $offset / 100);
        $step = $memory['mood_rate_per_hour'] * $dt / 3600;
        $v['pet.thoughts.mood'] += self::clamp($target - $v['pet.thoughts.mood'], -$step, $step);
        $short = $v['pet.thoughts.stress_short'] = self::relax($v['pet.thoughts.stress_short'],
            $v['pet.chem.tension'], $dt, $memory['short_stress_half_life_s']);
        $v['pet.thoughts.stress_long'] = self::relax($v['pet.thoughts.stress_long'],
            $short, $dt, $memory['long_stress_half_life_s']);

        $eligible = array_filter($s['short'], static fn ($item) => $s['now_s'] - $item['at'] >= $memory['promote_after_s']);
        uasort($eligible, static fn ($a, $b) => [-abs($a['strength']), $a['at'], $a['group']]
            <=> [-abs($b['strength']), $b['at'], $b['group']]);
        foreach (array_slice($eligible, 0, $memory['promote_top'], true) as $i => $item) {
            self::remember($s['long'], $item, $memory['long_slots']);
            unset($s['short'][$i]);
        }
        $s['short'] = array_values($s['short']);
        $v['pet.memory.short_count'] = count($s['short']);
        $v['pet.memory.long_count'] = count($s['long']);
        $strengths = array_column([...$s['short'], ...$s['long']], 'strength');
        $strengths[] = 0;
        $v['pet.memory.strongest_positive'] = max($strengths);
        $v['pet.memory.strongest_negative'] = abs(min($strengths));
    }

    private function learn(array &$s, array &$v, array $before, array $observed, int $dt): void
    {
        $config = $this->rules['learning'];
        $genome = $config['genome'];
        $radius = $config['long_radius'];
        foreach ($this->actions as $id => $a) {
            $long = self::relax($s['weights'][$id] ?? $genome, $genome, $dt, $config['long_half_life_s']);
            $s['weights'][$id] = self::clamp($long, $genome - $radius, $genome + $radius);
            $key = 'pet.affinity.' . $id;
            $v[$key] = self::relax($v[$key], $s['weights'][$id], $dt, $config['short_half_life_s']);
        }
        $stage = 'pet.state.stage';
        $stages = $this->rules['evolution']['stages'];
        $floor = array_search($v[$stage], array_column($stages, 'id'), true);
        foreach ($stages as $i => $candidate) {
            if ($i > $floor && self::evaluate($candidate['when'], $v)) {
                $v[$stage] = $candidate['id'];
            }
        }
        $care = count(array_intersect($observed, ['praise', 'meal', 'play', 'return']));
        if ($care) {
            $used = $s['daily']['bond'] ?? 0;
            $gain = min($care * $config['human_bond_gain'], $config['human_bond_cap_per_day'] - $used);
            $s['daily']['bond'] = $used + $gain;
            $v['pet.state.bond'] = self::clamp($v['pet.state.bond'] + $gain);
        }
        $id = $s['action'];
        if ($id === null || (!$care && !in_array('verified_ship', $observed, true))) {
            return;
        }
        $a = $this->actions[$id];
        if ($s['now_s'] - $s['action_since'] < $a['min_dwell_s']) {
            return;
        }
        $reward = self::clamp($v[$a['drive']] - $before[$a['drive']] - $a['advertised_gain'], -1, 1);
        $step = $config['eta'] * $reward;
        $key = 'pet.affinity.' . $id;
        $v[$key] = self::clamp($v[$key] + $step, ...$config['short_bounds']);
        $s['weights'][$id] = self::clamp($s['weights'][$id] + 0.2 * $step, $genome - $radius, $genome + $radius);
        $trait = $a['trait'];
        $radius = $config['trait_radius'];
        $budget = max(0, $config['trait_daily_step'] - array_sum($s['daily']['traits'] ?? []));
        $delta = self::clamp(0.01 * $reward, -$budget, $budget);
        $next = self::clamp($v[$trait] + $delta, 0.5 - $radius, 0.5 + $radius);
        $s['daily']['traits'][$trait] = ($s['daily']['traits'][$trait] ?? 0) + abs($next - $v[$trait]);
        $v[$trait] = $next;
    }

    public static function canonicalJson(array $value): string
    {
        return json_encode(self::canonical($value), JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    private static function canonical(mixed $value): mixed
    {
        if (is_array($value)) {
            if (!array_is_list($value)) {
                ksort($value, SORT_STRING);
            }
            return array_map(self::canonical(...), $value);
        }
        return is_float($value) && $value == 0 ? 0 : $value;
    }
}
