#!/usr/bin/env php
<?php

declare(strict_types=1);

use Kanboard\Plugin\Pip\Model\DecisionEngine;
use Kanboard\Plugin\Pip\Model\RuleLoader;
use Kanboard\Plugin\Pip\Model\Xorshift32;

require_once __DIR__ . '/../Model/Xorshift32.php';
require_once __DIR__ . '/../Model/RuleLoader.php';
require_once __DIR__ . '/../Model/DecisionEngine.php';

if (PHP_SAPI !== 'cli') {
    exit(1);
}

function sampleValues(array $parameters, int $seed): array
{
    $values = [];
    foreach ($parameters as $key => $p) {
        if ($p['tier'] === 'admin' || $p['tier'] === 'render') {
            continue;
        }
        $seed = Xorshift32::next($seed);
        if ($seed / 4294967296 < 0.2) {
            continue;
        }
        $seed = Xorshift32::next($seed);
        $u = $seed / 4294967296;
        $range = $p['range'];
        $values[$key] = match ($p['type']) {
            'bool', 'enum' => $range[(int) floor($u * count($range))],
            'int' => $range[0] + (int) floor($u * ($range[1] - $range[0] + 1)),
            'number', 'unit' => $range[0] + $u * ($range[1] - $range[0]),
        };
    }
    return $values;
}

$options = getopt('', ['count:']);
$count = filter_var($options['count'] ?? 5000, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
if ($count === false || ($argc > 1 && !isset($options['count']))) {
    fwrite(STDERR, "Usage: php tools/php-golden.php [--count N]\n");
    exit(2);
}

$rules = RuleLoader::load();
$engine = new DecisionEngine($rules);
$parameters = $rules['parameters'];
ksort($parameters, SORT_STRING);
$cases = $rules['scenarios'];
$trajectory = [
    [0, ['board.global.pressure' => 0.65], []],
    [599, ['board.global.pressure' => 0.49], []],
    [1, ['board.global.pressure' => 0.49], []],
    [60, ['momentum.verified_ship_recent' => true], [['seq' => 1, 'thought' => 'verified_ship']]],
    [6, ['streak.lost_recent' => true], [['seq' => 2, 'thought' => 'streak_lost_sigh']]],
];

// Each block contains 40 independent snapshots, five correlated fixtures
// and a five-tick walk. Truncating the stream never changes an earlier input.
for ($i = 0; $i < $count; ++$i) {
    $position = $i % 50;
    $state = null;
    $seed = $i + 1;
    $dt = 0;
    $events = [];
    if ($position < 40) {
        $case_id = "random.$i";
        $values = sampleValues($parameters, $seed);
    } elseif ($position < 45) {
        $scenario = $cases[(intdiv($i, 50) * 5 + $position - 40) % count($cases)];
        $case_id = $scenario['id'] . ".$i";
        $values = $scenario['facts'];
    } else {
        $tick = $position - 45;
        $case_id = 'trajectory.' . intdiv($i, 50) . ".$tick";
        [$dt, $values, $events] = $trajectory[$tick];
        $values['veil.active'] = false;
        if ($tick > 0) {
            $state = $expected['state'];
            $seed = $state['next_seed'];
        }
    }
    $facts = compact('values', 'events');
    $input = compact('state', 'facts', 'dt', 'seed');
    $expected = $engine->decide(...$input);
    echo DecisionEngine::canonicalJson(['schema_version' => $rules['schema_version']] + compact('case_id', 'input', 'expected')), "\n";
}
