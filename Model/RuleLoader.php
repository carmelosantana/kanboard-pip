<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Model;

use InvalidArgumentException;
use JsonException;

final class RuleLoader
{
    private const CORE = __DIR__ . '/../Assets/rules/rules-v1.json';
    private const OPERATORS = ['var', 'and', 'or', '!', '===', '!==', '>', '>=', '<'];
    private const SLOTS = ['scenarios' => 256, 'thoughts' => 32, 'drones' => 32, 'ghost' => 32, 'adversarial' => 1024];

    public static function load(?string $path = null, bool $packs = true): array
    {
        $path ??= self::CORE;
        $rules = $path === self::CORE ? self::base() : self::read($path);
        self::validate($rules);
        if ($packs) {
            foreach ($rules['expansion_slots'] as $slot) {
                $file = dirname($path) . '/' . $slot['file'];
                if ($slot['id'] !== 'adversarial' && is_file($file)) {
                    $pack = self::read($file);
                    self::check(($pack['id'] ?? null) === $slot['id'], 'Wrong slot');
                    $rules = self::mergePack($rules, $pack);
                }
            }
        }
        return $rules;
    }

    private static function check(bool $valid, string $message): void
    {
        if (!$valid) {
            throw new InvalidArgumentException($message);
        }
    }

    private static function base(): array
    {
        static $base;
        return $base ??= self::read(self::CORE);
    }

    private static function read(string $path): array
    {
        $raw = @file_get_contents($path);
        self::check($raw !== false, 'Cannot read rules');
        return self::decode($raw);
    }

    public static function decode(string $json): array
    {
        try {
            $value = json_decode($json, true, 64, JSON_THROW_ON_ERROR);
        } catch (JsonException $error) {
            throw new InvalidArgumentException('Malformed rules JSON', 0, $error);
        }
        self::check(is_array($value) && !array_is_list($value), 'Expected object');
        // json_decode keeps only the last occurrence. Scan the already valid JSON
        // for object keys, decoding escapes so "var" and "v\u0061r" collide.
        preg_match_all('~"(?:[^"\\\\]++|\\\\.)*+"\\s*:?|[{}]~s', $json, $tokens);
        $objects = [];
        foreach ($tokens[0] as $token) {
            if ($token === '{') {
                $objects[] = [];
            } elseif ($token === '}') {
                array_pop($objects);
            } elseif (str_ends_with($token, ':')) {
                $key = json_decode(substr($token, 0, -1), true, 64, JSON_THROW_ON_ERROR);
                $i = count($objects) - 1;
                self::check(!isset($objects[$i][$key]) && !is_numeric($key), 'Duplicate or numeric key');
                $objects[$i][$key] = true;
            }
        }
        return $value;
    }

    private static function sameDefinition(mixed $a, mixed $b): bool
    {
        if ($a === $b) {
            return true;
        }
        if (!is_array($a) || !is_array($b) || count($a) !== count($b)) {
            return false;
        }
        return array_all($a, static fn ($value, $key) => array_key_exists($key, $b)
            && self::sameDefinition($value, $b[$key]));
    }

    public static function validate(array $rules): void
    {
        self::safe($rules);
        self::keys($rules, 'schema_version logic_operators parameters chemicals policy modes actions thoughts memory learning verification momentum streaks evolution drones surfaces expansion_slots scenarios');
        foreach (array_diff_key($rules, ['schema_version' => true]) as $section) {
            self::check(is_array($section), 'Invalid rules section');
        }
        self::check(($rules['schema_version'] ?? null) === '1.0.0'
            && ($rules['logic_operators'] ?? null) === self::OPERATORS, 'Invalid rules version or operators');
        // An alternate file cannot promote a forbidden tier, add a ledger
        // input, change the settlement contract or redirect an expansion slot.
        $base = self::base();
        foreach (['parameters', 'verification', 'momentum', 'surfaces', 'expansion_slots'] as $section) {
            self::check(self::sameDefinition($rules[$section], $base[$section]), 'Incompatible v1 registry');
        }
        self::check(($rules['policy']['safe_copy'] ?? null) === ['!==' => [['var' => 'veil.active'], false]], 'Invalid privacy policy');
        self::check(array_column($rules['expansion_slots'], 'id') === array_keys(self::SLOTS), 'Invalid slots');
        foreach ($rules['expansion_slots'] as $slot) {
            self::keys($slot, 'id file prefix collection max_entries');
            $id = $slot['id'];
            self::check($slot['file'] === "packs/$id.json" && $slot['prefix'] === "$id."
                && $slot['max_entries'] === self::SLOTS[$id], 'Invalid slot');
        }
        self::registry($rules);
        $priority = PHP_INT_MAX;
        $modes = [];
        foreach ($rules['modes'] as $mode) {
            self::keys($mode, 'id priority min_dwell_s cooldown_s enter exit');
            self::timing($mode);
            self::check(is_int($mode['priority']) && $mode['priority'] >= 0 && $mode['priority'] < $priority, 'Invalid priority');
            $priority = $mode['priority'];
            $modes[$mode['id']] = false;
            self::ast($mode['enter'], $rules);
            self::ast($mode['exit'], $rules);
        }
        self::check($priority === 0 && $mode['enter'] === true, 'Missing fallback mode');
        foreach ($rules['actions'] as $action) {
            self::action($action, $rules);
            self::check(is_string($action['mode']) && isset($modes[$action['mode']]), 'Unknown mode');
            if ($action['tier'] === 'ambient' && $action['when'] === true && !$action['cooldown_s']) {
                $modes[$action['mode']] = true;
            }
        }
        self::check(!in_array(false, $modes, true), 'Missing ambient action');
    }

    public static function mergePack(array $rules, array $pack): array
    {
        self::keys($pack, 'schema_version id entries');
        self::safe($pack);
        $id = $pack['id'] ?? null;
        self::check(($pack['schema_version'] ?? null) === '1.0.0' && is_string($id)
            && isset(self::SLOTS[$id]) && $id !== 'adversarial' && is_array($pack['entries'] ?? null)
            && array_is_list($pack['entries']) && count($pack['entries']) <= self::SLOTS[$id], 'Invalid pack');
        $entries = $pack['entries'];
        $dest = match ($id) {
            'drones' => 'overlays',
            'ghost' => 'paths',
            default => $id,
        };
        $seen = array_fill_keys($id === 'thoughts' ? array_keys($rules['thoughts']) : array_column($rules[$dest] ?? [], 'id'), true);
        foreach ($entries as $entry) {
            $key = $entry['id'] ?? null;
            self::check(is_string($key) && str_starts_with($key, "$id.") && strlen($key) > strlen($id) + 1
                && !isset($seen[$key]), 'Duplicate or foreign entry');
            self::entry($rules, $id, $entry);
            $seen[$key] = true;
        }
        usort($entries, static fn ($a, $b) => strcmp($a['id'], $b['id']));
        foreach ($entries as $entry) {
            if ($id === 'thoughts') {
                $key = $entry['id'];
                unset($entry['id']);
                $rules['thoughts'][$key] = $entry;
            } else {
                $rules[$dest][] = $entry;
            }
        }
        return $rules;
    }

    private static function keys(mixed $value, string $keys, array $optional = []): void
    {
        $required = explode(' ', $keys);
        self::check(is_array($value) && !array_diff($required, array_keys($value))
            && !array_diff(array_keys($value), $required, $optional), 'Unknown or missing rule key');
    }

    private static function safe(mixed $value): void
    {
        if (is_array($value)) {
            foreach ($value as $key => $child) {
                self::safe($key);
                self::safe($child);
            }
        } elseif (is_string($value)) {
            self::check((bool) preg_match('~^(?:[a-z][a-z0-9_.]*|packs/[a-z]+\.json|1\.0\.0|!|===|!==|>|>=|<)$~D', $value)
                && !in_array($value, ['eval', 'script', 'constructor', 'prototype'], true), 'Unsafe rule string');
        } else {
            self::check(is_null($value) || is_bool($value) || self::number($value), 'Invalid rule literal');
        }
    }

    private static function number(mixed $n): bool
    {
        return is_int($n) || (is_float($n) && is_finite($n));
    }

    private static function ref(mixed $name, array $rules): array
    {
        self::check(is_string($name) && isset($rules['parameters'][$name])
            && in_array($rules['parameters'][$name]['tier'] ?? null, ['member', 'self'], true), 'Invalid parameter reference');
        return $rules['parameters'][$name];
    }

    private static function ast(mixed $node, array $rules, bool $predicate = true): void
    {
        if (!is_array($node)) {
            self::check(!$predicate || is_bool($node), 'Expected predicate');
            return;
        }
        self::check(count($node) === 1 && !array_is_list($node), 'Expected single operator');
        $op = array_key_first($node);
        $args = $node[$op];
        self::check(in_array($op, self::OPERATORS, true), 'Unknown operator');
        if ($op === 'var') {
            $type = self::ref($args, $rules)['type'];
            self::check(!$predicate || $type === 'bool', 'Expected Boolean variable');
            return;
        }
        $many = $op === 'and' || $op === 'or';
        self::check(is_array($args) && array_is_list($args)
            && ($many ? count($args) >= 2 : count($args) === ($op === '!' ? 1 : 2)), 'Wrong operator arity');
        foreach ($args as $arg) {
            self::ast($arg, $rules, $many || $op === '!');
        }
    }

    public static function normalize(array $parameter, mixed $value): mixed
    {
        if ($value === null) {
            return $parameter['default'];
        }
        $range = $parameter['range'];
        $valid = match ($parameter['type']) {
            'bool' => is_bool($value),
            'enum' => in_array($value, $range, true),
            'int' => is_int($value),
            'number', 'unit' => self::number($value),
            default => false,
        };
        self::check($valid, 'Invalid fact type');
        return self::number($value) ? max($range[0], min($range[1], $value)) : $value;
    }

    private static function entry(array $rules, string $slot, mixed $entry): void
    {
        self::keys($entry, match ($slot) {
            'scenarios' => 'id mode facts',
            'thoughts' => 'id trigger when mood duration_s stack_limit multiplier stimulus',
            'ghost' => 'id behavior when waypoints',
            'drones' => 'id when pose',
        });
        if ($slot === 'scenarios') {
            self::check(is_array($entry['facts']) && in_array($entry['mode'], array_column($rules['modes'], 'id'), true), 'Invalid scenario');
            foreach ($entry['facts'] as $key => $value) {
                self::normalize(self::ref($key, $rules), $value);
            }
            return;
        }
        self::ast($entry['when'], $rules);
        if ($slot === 'drones') {
            self::check(is_string($entry['pose']), 'Invalid pose');
        } elseif ($slot === 'ghost') {
            self::check(in_array($entry['behavior'], $rules['surfaces']['ghost_behaviors'], true)
                && is_array($entry['waypoints']) && array_is_list($entry['waypoints']) && $entry['waypoints'], 'Invalid path');
            foreach ($entry['waypoints'] as $point) {
                self::check(is_array($point) && array_is_list($point) && count($point) === 2
                    && self::number($point[0]) && self::number($point[1]) && min($point) >= 0 && max($point) <= 1, 'Invalid waypoint');
            }
        } else {
            self::check(in_array($entry['trigger'], ['rise', 'fall'], true), 'Invalid trigger');
            self::thought($entry, $rules);
        }
    }

    private static function thought(array $thought, array $rules): void
    {
        self::check(is_int($thought['duration_s']) && $thought['duration_s'] > 0
            && is_int($thought['stack_limit']) && $thought['stack_limit'] > 0
            && self::number($thought['multiplier']) && $thought['multiplier'] >= 0 && $thought['multiplier'] <= 1
            && self::number($thought['mood']) && is_array($thought['stimulus']), 'Invalid thought');
        foreach ($thought['stimulus'] as $chemical => $amount) {
            self::check(isset($rules['chemicals'][$chemical]) && self::number($amount), 'Invalid stimulus');
        }
    }

    private static function timing(array $row): void
    {
        foreach (['min_dwell_s', 'cooldown_s'] as $key) {
            self::check(is_int($row[$key]) && $row[$key] >= 0, 'Invalid time gate');
        }
    }

    private static function registry(array $r): void
    {
        foreach ([
            'chemicals' => 'fuel energy curiosity calm social pride tension',
            'memory' => 'short_slots long_slots promote_after_s promote_top mood_base mood_rate_per_hour short_stress_half_life_s long_stress_half_life_s',
            'learning' => 'genome short_bounds long_radius trait_radius trait_daily_step short_half_life_s long_half_life_s eta human_bond_gain human_bond_cap_per_day',
            'policy' => 'mode_switch_limit mode_window_s action_commit_bonus utility_cut utility_scale nudge_gap_s snooze_s allow_nudge safe_copy',
            'verification' => 'settle_minute_utc creation_floor_s start_floor_s forward_hold_s subtask_lead_s burst_window_s burst_tasks burst_age_s solo_weight independent_weight unique_by artifact_order',
            'momentum' => 'initial scale baseline_floor baseline_alpha clip baseline_precision momentum_alpha stale_days stale_divisor rho_floor flow_window_days pressure_weights inflow_week_range wip_offset age_days_range stale_wip_days',
            'streaks' => 'utc_weekdays risk_lead_s reset_cue_s milestones counters',
            'evolution' => 'stages accessories',
            'drones' => 'max_visible presence_ttl_s pet_sit_budget_s flags poses',
            'surfaces' => 'supported default ghost_behaviors fallback ghost_floor perch_min_width_px jump_frames',
        ] as $section => $keys) {
            self::keys($r[$section], $keys);
        }
        self::keys($r['momentum']['pressure_weights'], 'inflow wip age');
        foreach ($r['parameters'] as $name => $p) {
            self::keys($p, 'type range default unknown tier');
            self::check(is_string($name) && in_array($p['tier'], ['member', 'self', 'admin', 'render'], true)
                && in_array($p['type'], ['int', 'number', 'unit', 'bool', 'enum'], true)
                && in_array($p['unknown'], ['null', 'default'], true)
                && is_array($p['range']) && array_is_list($p['range']) && count($p['range']) >= 2, 'Invalid parameter');
            if (in_array($p['type'], ['int', 'number', 'unit'], true)) {
                [$lo, $hi] = $p['range'];
                self::check(count($p['range']) === 2 && self::number($lo) && self::number($hi) && $lo <= $hi, 'Invalid range');
            }
            self::check(self::normalize($p, $p['default']) === $p['default'], 'Invalid default');
        }
        foreach ($r['chemicals'] as $key => $chemical) {
            self::keys($chemical, 'half_life_s rest bounds');
            self::ref('pet.chem.' . $key, $r);
            self::check(is_int($chemical['half_life_s']) && $chemical['half_life_s'] > 0
                && self::number($chemical['rest']) && $chemical['bounds'] === [0, 1], 'Invalid chemical');
        }
        foreach (['memory', 'learning', 'policy'] as $section) {
            foreach ($r[$section] as $k => $n) {
                if (in_array($k, ['safe_copy', 'allow_nudge'], true)) {
                    self::ast($n, $r);
                } elseif ($k === 'short_bounds') {
                    self::check($n === [0.5, 1.5], 'Invalid bounds');
                } else {
                    self::check(self::number($n) && $n > 0, 'Invalid policy value');
                }
            }
        }
        foreach ([$r['modes'], $r['actions'], $r['scenarios'], $r['evolution']['stages'],
            $r['evolution']['accessories'], $r['drones']['poses']] as $i => $rows) {
            self::check(is_array($rows) && array_is_list($rows), 'Expected list');
            $ids = [];
            foreach ($rows as $row) {
                self::check(is_string($row['id'] ?? null) && !isset($ids[$row['id']]), 'Duplicate or missing id');
                $ids[$row['id']] = true;
                if ($i >= 3) {
                    self::keys($row, 'id when');
                    self::ast($row['when'], $r);
                }
            }
        }
        foreach ($r['thoughts'] as $thought) {
            self::keys($thought, 'trigger when mood duration_s stack_limit multiplier stimulus', ['daily_cap']);
            self::check(in_array($thought['trigger'], ['event', 'rise', 'fall'], true)
                && (!isset($thought['daily_cap']) || (self::number($thought['daily_cap']) && $thought['daily_cap'] > 0)), 'Invalid trigger or cap');
            self::ast($thought['when'], $r);
            self::thought($thought, $r);
        }
        self::check(is_array($r['streaks']['counters']) && is_array($r['drones']['flags'])
            && is_array($r['surfaces']['ghost_behaviors']), 'Invalid list');
        foreach ($r['streaks']['counters'] as $counter) {
            self::keys($counter, 'counter qualifies on_miss');
            self::ref($counter['counter'], $r);
            self::ast($counter['qualifies'], $r);
        }
        foreach ($r['drones']['flags'] as $name => $pose) {
            self::ref($name, $r);
            self::check(is_string($pose), 'Invalid flag');
        }
        foreach ($r['scenarios'] as $case) {
            self::entry($r, 'scenarios', $case);
        }
    }

    private static function action(array $a, array $r): void
    {
        self::keys($a, 'id mode when pose ghost tier template_key veil_key cta min_dwell_s cooldown_s weight trait drive advertised_gain considerations');
        self::timing($a);
        self::ast($a['when'], $r);
        self::ref($a['drive'], $r);
        self::check(self::ref($a['trait'], $r)['type'] === 'unit' && str_starts_with($a['trait'], 'pet.state.')
            && $a['trait'] !== 'pet.state.bond' && str_starts_with($a['drive'], 'pet.chem.'), 'Invalid trait or drive');
        self::ref('pet.affinity.' . $a['id'], $r);
        self::check(is_string($a['pose']) && in_array($a['ghost'], $r['surfaces']['ghost_behaviors'], true)
            && in_array($a['tier'], ['ambient', 'glance', 'nudge'], true)
            && $a['template_key'] === 'pet.' . $a['id'] && $a['veil_key'] === 'pet.safe.' . $a['id']
            && is_array($a['cta']) && array_is_list($a['cta']) && array_all($a['cta'], static fn ($cta) => is_string($cta))
            && self::number($a['advertised_gain']) && self::number($a['weight']) && $a['weight'] > 0
            && is_array($a['considerations']) && array_is_list($a['considerations']) && $a['considerations'], 'Invalid action');
        foreach ($a['considerations'] as $c) {
            self::keys($c, 'input scale invert curve');
            self::check(in_array(self::ref($c['input'], $r)['type'], ['int', 'number', 'unit'], true)
                && self::number($c['scale']) && $c['scale'] > 0 && is_bool($c['invert']), 'Invalid consideration');
            $curve = $c['curve'];
            self::keys($curve, match ($curve['type'] ?? null) {
                'linear' => 'type m b',
                'power' => 'type k',
                'logistic' => 'type s c',
                'logit' => 'type epsilon',
                'piecewise' => 'type points',
                default => throw new InvalidArgumentException('Unknown curve'),
            });
            foreach ($curve as $key => $n) {
                if ($key === 'points') {
                    self::check(is_array($n) && array_is_list($n) && count($n) >= 2, 'Invalid points');
                    $prev = -1;
                    foreach ($n as $point) {
                        self::check(is_array($point) && array_is_list($point) && count($point) === 2
                            && self::number($point[0]) && self::number($point[1]) && $point[0] > $prev, 'Invalid point');
                        $prev = $point[0];
                    }
                    self::check($n[0][0] == 0 && $prev == 1, 'Invalid endpoints');
                } elseif ($key !== 'type') {
                    self::check(self::number($n) && match ($key) {
                        'epsilon' => $n > 0 && $n < 0.5,
                        'k', 's' => $n > 0,
                        default => true,
                    }, 'Invalid curve parameter');
                }
            }
        }
    }
}
