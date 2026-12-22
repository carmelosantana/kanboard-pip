<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Test;

use InvalidArgumentException;
use Kanboard\Plugin\Pip\Model\DecisionEngine;
use Kanboard\Plugin\Pip\Model\RuleLoader;
use Kanboard\Plugin\Pip\Model\Xorshift32;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/../Model/Xorshift32.php';
require_once __DIR__ . '/../Model/RuleLoader.php';
require_once __DIR__ . '/../Model/DecisionEngine.php';

final class DecisionEngineTest extends TestCase
{
    public function testUnsignedSequenceAndWideProduct(): void
    {
        self::assertSame(270369, Xorshift32::next(0));
        self::assertSame(67634689, Xorshift32::next(Xorshift32::next(1)));
        self::assertSame(4294967294, Xorshift32::weightedDraw(0xffffffff, 0xffffffff));
        self::assertSame(9223372034707292159, Xorshift32::weightedDraw(0xffffffff, PHP_INT_MAX));
        self::assertSame(3000000000, Xorshift32::weightedDraw(0x80000000, 6000000001));
    }

    public function testCoreAndPackValidation(): void
    {
        $rules = RuleLoader::load(packs: false);
        self::assertCount(243, $rules['parameters']);
        self::assertCount(16, $rules['modes']);
        self::assertCount(39, $rules['actions']);
        self::assertCount(21, $rules['thoughts']);
        self::assertArrayNotHasKey('adversarial', RuleLoader::load());
        $pack = ['schema_version' => '1.0.0', 'id' => 'scenarios', 'entries' => [
            ['id' => 'scenarios.z', 'mode' => 'idle', 'facts' => []],
            ['id' => 'scenarios.a', 'mode' => 'idle', 'facts' => []],
        ]];
        $merged = RuleLoader::mergePack($rules, $pack);
        self::assertSame(['scenarios.a', 'scenarios.z'], array_column(array_slice($merged['scenarios'], -2), 'id'));
        $this->expectException(InvalidArgumentException::class);
        RuleLoader::mergePack($merged, $pack);
    }


    private function probes(): array
    {
        $pack = RuleLoader::decode(file_get_contents(__DIR__ . '/../Assets/rules/packs/adversarial.json'));
        self::assertSame('1.0.0', $pack['schema_version']);
        self::assertSame('adversarial', $pack['id']);
        $ids = array_column($pack['entries'], 'id');
        self::assertSame($ids, array_values(array_unique($ids)));
        self::assertGreaterThanOrEqual(60, count($ids));
        self::assertLessThanOrEqual(1024, count($ids));
        foreach ($ids as $id) {
            self::assertStringStartsWith('adversarial.', $id);
        }
        return $pack['entries'];
    }

    public function testRejectsMalformedRulesAndPacks(): void
    {
        $rules = RuleLoader::load(packs: false);
        $rejected = [];
        foreach ($this->probes() as $case) {
            if (!isset($case['invalid'])) {
                continue;
            }
            $bad = $case['invalid'];
            try {
                if (is_string($bad)) {
                    RuleLoader::decode($bad);
                } elseif (isset($bad['entries'])) {
                    RuleLoader::mergePack($rules, $bad);
                } else {
                    $copy = $rules;
                    $copy['modes'][0]['enter'] = $bad;
                    RuleLoader::validate($copy);
                }
                self::fail($case['id'] . ' accepted');
            } catch (InvalidArgumentException $error) {
                $rejected[] = $case['id'];
            }
        }
        self::assertGreaterThanOrEqual(20, count($rejected));
    }


    public function testEveryRuleCollectionIsClosed(): void
    {
        $base = RuleLoader::load(packs: false);
        foreach ([
            ['actions', 0, 'trait', 'client.surface'],
            ['actions', 1, 'when', ['foo' => []]],
            ['actions', 0, 'veil_key', 'pet.unsafe'],
            ['actions', 0, 'id', 'wander'],
            ['actions', 0, 'weight', -2],
            ['modes', 0, 'priority', 0],
            ['parameters', 'pet.chem.fuel', 'extra', 1],
            ['thoughts', 'play', 'when', ['var' => 'unknown']],
            ['policy', 'safe_copy', 'var', 'agents.budget_warn95'],
            ['policy', 'allow_nudge', 'and', []],
            ['evolution', 'stages', 0, ['id' => 'sprout', 'when' => ['bad' => []]]],
            ['drones', 'flags', 'unknown', 'barrier'],
            ['streaks', 'counters', 0, []],
            ['memory', 'short_slots', 0, 1],
        ] as [$section, $id, $key, $value]) {
            $rules = $base;
            if ($section === 'memory') {
                $rules[$section][$id] = [$key => $value];
            } else {
                $rules[$section][$id][$key] = $value;
            }
            try {
                RuleLoader::validate($rules);
                self::fail("Accepted invalid $section.$id.$key");
            } catch (InvalidArgumentException $error) {
                self::assertNotEmpty($error->getMessage());
            }
        }
    }


    private static function facts(array $values = [], array $events = []): array
    {
        return compact('values', 'events');
    }

    public function testAllColdScenarios(): void
    {
        $rules = RuleLoader::load(packs: false);
        $engine = new DecisionEngine($rules);
        foreach ($rules['scenarios'] as $scenario) {
            $result = $engine->decide(null, self::facts($scenario['facts']), 0, 1);
            self::assertSame($scenario['mode'], $result['decision']['mode'], $scenario['id']);
            self::assertSame('initial', $result['trace']['gate']);
            self::assertCount(16, $result['trace']['modes']);
        }
    }

    public function testPressureHysteresisAndChatter(): void
    {
        $engine = new DecisionEngine();
        $state = null;
        $changes = [];
        foreach ([...range(0, 1000), ...range(999, 0)] as $p) {
            $old = $state['mode'] ?? null;
            $state = $engine->decide($state, self::facts(['board.global.pressure' => $p / 1000, 'veil.active' => false]), 60, 1)['state'];
            if ($old !== null && $state['mode'] !== $old) {
                $changes[] = $p;
            }
        }
        self::assertSame([650, 499], $changes);
        $state = null;
        $changes = 0;
        for ($i = 0; $i < 10000; ++$i) {
            $old = $state['mode'] ?? null;
            $state = $engine->decide($state, self::facts(['board.global.pressure' => $i % 2 ? 0.67 : 0.63, 'veil.active' => false]), 60, 1)['state'];
            $changes += (int) ($old !== null && $old !== $state['mode']);
        }
        self::assertSame(1, $changes);
    }


    public function testAdversarialReplay(): void
    {
        $engine = new DecisionEngine();
        foreach ($this->probes() as $probe) {
            if (!isset($probe['input'])) {
                continue;
            }
            $result = $engine->decide(...$probe['input']);
            foreach ($probe['expected'] as $section => $fields) {
                foreach ($fields as $key => $value) {
                    self::assertSame($value, $result[$section][$key] ?? null, $probe['id'] . '.' . $key);
                }
            }
        }
    }

    public function testBosunVeilAndImmediateRevocation(): void
    {
        $engine = new DecisionEngine();
        $values = [
            'veil.active' => false, 'bosun.enabled' => true, 'bosun.healthy' => true,
            'bosun.open_findings' => 2, 'bosun.oldest_overdue_days' => 3,
            'client.visibility' => 'visible', 'client.focused' => true, 'client.surface' => 'paper',
            'pet.state.nudges_enabled' => true, 'time.is_weekend' => false, 'time.quiet_hours' => false,
        ];
        $shown = $engine->decide(null, self::facts($values), 0, 1);
        self::assertSame('lift_lantern', $shown['decision']['action']);
        self::assertSame(['review_finding', 'snooze'], $shown['decision']['cta']);
        self::assertSame(14400, $shown['state']['values']['pet.state.nudge_wait_s']);
        foreach (['bosun.enabled' => false, 'bosun.healthy' => false, 'bosun.open_findings' => 0,
            'bosun.oldest_overdue_days' => 0, 'veil.active' => null] as $key => $lost) {
            $held = $engine->decide($shown['state'], self::facts([$key => $lost] + $values), 1, 2);
            self::assertSame('dwell', $held['trace']['gate']);
            self::assertNotContains('lantern_glow', $held['decision']['accessories']);
            self::assertSame([], $held['decision']['cta']);
            self::assertSame('groom', $held['decision']['pose']);
        }
        foreach ([true, null] as $veil) {
            $r = $engine->decide(null, self::facts(['veil.active' => $veil] + $values), 0, 2);
            self::assertStringStartsWith('pet.safe.', $r['decision']['template_key']);
            self::assertSame([], $r['decision']['cta']);
        }
        foreach (['timeblock.in_focus' => true, 'client.focused' => false, 'client.surface' => 'video_pip',
            'time.is_weekend' => true, 'pet.state.snooze_remaining_s' => 1] as $key => $v) {
            self::assertSame([], $engine->decide(null, self::facts([$key => $v] + $values), 0, 1)['decision']['cta']);
        }
    }

    public function testUtilityRetentionAndActionDwell(): void
    {
        $e = new DecisionEngine();
        $r = $e->decide(null, self::facts(['board.global.idle_hours' => 24]), 0, 1);
        self::assertSame('curl_up', $r['decision']['action']);
        self::assertSame(707500000, $r['trace']['actions'][0]['utility']);
        $rain = self::facts(['board.global.idle_hours' => 24, 'weather.condition' => 'rain']);
        $held = $e->decide($r['state'], $rain, 29, 270369);
        self::assertSame('curl_up', $held['decision']['action']);
        self::assertFalse($held['decision']['changed']);
        self::assertSame(67634689, $held['state']['next_seed']);
        self::assertTrue($held['trace']['actions'][0]['retained']);
        $after = $e->decide($held['state'], $rain, 1, 12345);
        self::assertSame('listen_rain', $after['decision']['action']);
    }


    public function testEventWatermarkDiminishingStacksCapsAndDecay(): void
    {
        $e = new DecisionEngine(RuleLoader::load(packs: false));
        $events = array_map(static fn ($seq) => ['seq' => $seq, 'thought' => 'parcel'], range(1, 500));
        $r = $e->decide(null, self::facts([], $events), 0, 1);
        $s = $r['state'];
        self::assertSame(500, $s['seq']);
        self::assertSame(0.7, $s['values']['pet.chem.social']);
        self::assertEquals(0, $s['values']['pet.state.bond']);
        self::assertCount(4, $s['stacks']['parcel']);
        self::assertSame(0.216, $s['stacks']['parcel'][3]['factor']);
        self::assertSame('crew', $s['mode']);
        self::assertSame($s['stacks'], $e->decide($s, self::facts([], $events), 0, 1)['state']['stacks']);
        $after = $e->decide($s, self::facts(), 43200, 1)['state'];
        self::assertSame([], $after['stacks']);
        self::assertSame(0.575, $after['values']['pet.chem.social']);
        self::assertSame('idle', $after['mode']);
        $fresh = $e->decide($after, self::facts([], [['seq' => 501, 'thought' => 'parcel']]), 43200, 1);
        self::assertSame(0.5625, $fresh['state']['values']['pet.chem.social']);
    }

    public function testPredicateEdgesNoFalseReliefAndStress(): void
    {
        $e = new DecisionEngine(RuleLoader::load(packs: false));
        $blocked = self::facts(['deps.blocked_count' => 2, 'veil.active' => false]);
        $s = $e->decide(null, $blocked, 60, 1)['state'];
        self::assertSame(0.498667, $s['values']['pet.thoughts.mood']);
        self::assertSame(0.47, $s['values']['pet.thoughts.target']);
        self::assertGreaterThan(0, $s['values']['pet.thoughts.stress_short']);
        self::assertSame($s['stacks'], $e->decide($s, $blocked, 60, 1)['state']['stacks']);
        self::assertArrayNotHasKey('relief', $e->decide($s, self::facts(), 60, 1)['state']['stacks']);
        $clear = $e->decide($s, self::facts(['deps.blocked_count' => 0, 'veil.active' => false]), 60, 1);
        self::assertArrayHasKey('relief', $clear['state']['stacks']);
        self::assertSame(0.03, $clear['state']['values']['pet.memory.strongest_negative']);
    }

    public function testMemoryPromotionAndStreakEventExpiry(): void
    {
        $e = new DecisionEngine(RuleLoader::load(packs: false));
        $ids = ['verified_ship', 'streak_milestone', 'return', 'meal', 'play', 'praise', 'parcel', 'drone_move', 'streak_lost_sigh'];
        $events = [];
        foreach ($ids as $i => $id) {
            $events[] = ['seq' => $i + 1, 'thought' => $id];
        }
        $r = $e->decide(null, self::facts([], $events), 0, 1);
        self::assertCount(8, $r['state']['short']);
        self::assertSame('celebrate', $r['decision']['mode']);
        $r = $e->decide($r['state'], self::facts(), 6, 1);
        self::assertSame('reset', $r['decision']['mode']);
        self::assertContains('new_bud', $r['decision']['accessories']);
        $r = $e->decide($r['state'], self::facts(), 594, 1);
        self::assertNotContains('new_bud', $r['decision']['accessories']);
        $s = $e->decide($r['state'], self::facts(), 2592000 - 600, 1)['state'];
        self::assertCount(5, $s['short']);
        self::assertSame(['verified_ship', 'streak_milestone', 'return'], array_column($s['long'], 'group'));
    }


    public function testLearningRequiresFreshCareAndStageIsPermanent(): void
    {
        $engine = new DecisionEngine(RuleLoader::load(packs: false));
        $facts = self::facts(['pet.chem.fuel' => 0.1, 'pet.lifetime_xp' => 500, 'pet.verified_ships' => 20,
            'pet.verified_days' => 10, 'pet.tidy_days' => 5]);
        $s = $engine->decide(null, $facts, 0, 1)['state'];
        self::assertSame('steward', $s['values']['pet.state.stage']);
        self::assertSame('snack', $s['action']);
        self::assertCount(39, $s['weights']);
        $events = [['seq' => 1, 'thought' => 'meal']];
        $s = $engine->decide($s, self::facts([], $events), 30, 1)['state'];
        self::assertSame('steward', $s['values']['pet.state.stage']);
        self::assertSame(0.01, $s['values']['pet.state.bond']);
        self::assertGreaterThan(1, $s['weights']['snack']);
        self::assertGreaterThan($s['weights']['snack'], $s['values']['pet.affinity.snack']);
        self::assertGreaterThan(0.5, $s['values']['pet.state.playful']);
        $after = $engine->decide($s, self::facts([], $events), 5184000, 1)['state'];
        self::assertEqualsWithDelta(1 + ($s['weights']['snack'] - 1) / 2, $after['weights']['snack'], 0.000001);
        self::assertSame(0.01, $after['values']['pet.state.bond']);
        $events = array_map(static fn ($seq) => ['seq' => $seq, 'thought' => 'praise'], range(2, 25));
        $s = $engine->decide($s, self::facts([], $events), 30, 1)['state'];
        self::assertSame(0.05, $s['values']['pet.state.bond']);
        self::assertLessThanOrEqual(0.01, array_sum($s['daily']['traits']));
    }

    public function testCanonicalReplayAndFactBoundary(): void
    {
        $e = new DecisionEngine();
        self::assertSame('{"a":0,"z":{"b":true,"c":5}}', DecisionEngine::canonicalJson(['z' => ['c' => 5, 'b' => true], 'a' => -0.0]));
        $facts = self::facts(['pet.chem.calm' => 2, 'board.global.pressure' => 0.7, 'veil.active' => false],
            [['seq' => 1, 'thought' => 'parcel'], ['seq' => 2, 'thought' => 'play']]);
        $s = $e->decide(null, $facts, 0, 1)['state'];
        self::assertEquals(1, $s['values']['pet.chem.calm']);
        $resumed = json_decode(DecisionEngine::canonicalJson($s), true, 64, JSON_THROW_ON_ERROR);
        for ($i = 0; $i < 20; ++$i) {
            $a = $e->decide($s, $facts, 120, $s['next_seed']);
            $b = $e->decide($resumed, $facts, 120, $resumed['next_seed']);
            self::assertSame(DecisionEngine::canonicalJson($a), DecisionEngine::canonicalJson($b));
            $s = $a['state'];
            $resumed = $b['state'];
        }
        foreach ([['unknown' => true], ['pet.chem.calm' => INF], ['pet.level' => 1.2], ['veil.active' => 1],
            ['client.visibility' => 'secret'], ['time.hour' => '10']] as $bad) {
            try {
                $e->decide(null, self::facts($bad), 0, 1);
                self::fail('Invalid snapshot accepted');
            } catch (InvalidArgumentException $error) {
                self::assertNotEmpty($error->getMessage());
            }
        }
    }


    public function testGoldenStream(): void
    {
        $script = __DIR__ . '/../tools/php-golden.php';
        self::assertTrue(is_executable($script));
        exec(escapeshellarg(PHP_BINARY) . ' ' . escapeshellarg($script) . ' --count 50', $lines, $status);
        self::assertSame(0, $status);
        self::assertCount(50, $lines);
        $engine = new DecisionEngine();
        $seen = [];
        $trajectories = 0;
        foreach ($lines as $i => $line) {
            $row = json_decode($line, true, 64, JSON_THROW_ON_ERROR);
            self::assertSame('1.0.0', $row['schema_version']);
            self::assertArrayNotHasKey($row['case_id'], $seen);
            $seen[$row['case_id']] = true;
            $input = $row['input'];
            if ($i === 0) {
                self::assertCount(185, $input['facts']['values']);
                self::assertSame(71618, $input['facts']['values']['agents.enrolled']);
            }
            if ($input['state'] === null) {
                self::assertSame($i + 1, $input['seed']);
            } else {
                ++$trajectories;
                self::assertSame($previous['next_seed'], $input['seed']);
                self::assertSame($previous, $input['state']);
            }
            $previous = $row['expected']['state'];
            self::assertSame(DecisionEngine::canonicalJson($row['expected']), DecisionEngine::canonicalJson($engine->decide(...$input)));
        }
        self::assertGreaterThan(1, $trajectories);
    }


    public function testUnknownSourceAndTimerCannotBeReplacedByDefaults(): void
    {
        $e = new DecisionEngine();
        $s = $e->decide(null, self::facts(['veil.active' => false, 'deps.blocked_count' => 1,
            'agents.flag_blocked' => 0, 'pet.state.nudge_wait_s' => 14400]), 0, 1)['state'];
        $r = $e->decide($s, self::facts(['veil.active' => false, 'agents.flag_blocked' => 0,
            'pet.state.nudge_wait_s' => 0]), 1, 1);
        self::assertArrayNotHasKey('relief', $r['state']['stacks']);
        self::assertSame(14399, $r['state']['values']['pet.state.nudge_wait_s']);
        $bosun = ['veil.active' => false, 'bosun.enabled' => true, 'bosun.healthy' => true,
            'bosun.open_findings' => 1, 'bosun.oldest_overdue_days' => 1];
        $s = $e->decide(null, self::facts($bosun), 0, 1)['state'];
        $s = $e->decide($s, self::facts(['bosun.healthy' => false] + $bosun), 1, 1)['state'];
        self::assertArrayNotHasKey('thoughts.lantern_cleared', $s['stacks']);
    }


    public function testRegistryAndSlotContractsCannotBeRedefined(): void
    {
        $base = RuleLoader::load(packs: false);
        $cases = [];
        $r = $base;
        $r['parameters']['agents.budget_warn95']['tier'] = 'self';
        $r['modes'][0]['enter'] = ['var' => 'agents.budget_warn95'];
        $cases['admin promotion'] = $r;
        $r = $base;
        $r['parameters']['momentum.extra'] = $r['parameters']['momentum.xp_today'];
        $cases['new ledger input'] = $r;
        $r = $base;
        $r['expansion_slots'][0]['collection'] = 'thoughts';
        $cases['redirected slot'] = $r;
        $r = $base;
        $r['actions'][0]['drive'] = 'pet.state.nudges_enabled';
        $cases['non-chemical drive'] = $r;
        $r = $base;
        $r['policy']['safe_copy'] = false;
        $cases['disabled redaction'] = $r;
        $r = $base;
        $r['actions'][0]['considerations'][0]['curve'] = ['type' => 'logit', 'epsilon' => 0];
        $cases['singular logit'] = $r;
        foreach ($cases as $name => $invalid) {
            try {
                RuleLoader::validate($invalid);
                self::fail('Accepted ' . $name);
            } catch (InvalidArgumentException $e) {
                self::assertNotEmpty($e->getMessage());
            }
        }
    }


    public function testInvalidTickShapesAndNonEventThoughtsAreRejected(): void
    {
        $engine = new DecisionEngine();
        foreach ([
            ['values' => null], ['events' => null], ['values' => ['unknown' => null]],
            ['events' => [['seq' => 1, 'thought' => 'blocked']]],
            ['events' => [['seq' => 1, 'thought' => 'praise', 'title' => 'ignored']]],
            ['events' => [['seq' => '1', 'thought' => 'meal']]],
        ] as $bad) {
            try {
                $engine->decide(null, $bad, 0, 1);
                self::fail('Malformed tick accepted');
            } catch (InvalidArgumentException $error) {
                self::assertNotEmpty($error->getMessage());
            }
        }
        $this->expectException(InvalidArgumentException::class);
        $engine->decide(null, self::facts(), -1, 1);
    }


    public function testCurveFamiliesAreBoundedAndMonotone(): void
    {
        $curves = [];
        foreach (RuleLoader::load(packs: false)['actions'] as $action) {
            foreach ($action['considerations'] as $c) {
                $curves[$c['curve']['type']] = $c['curve'];
            }
        }
        self::assertCount(5, $curves);
        foreach ($curves as $type => $curve) {
            $last = DecisionEngine::curve($curve, 0);
            self::assertEqualsWithDelta($curve['b'] ?? $curve['points'][0][1] ?? 0, $last, 1e-12, $type);
            for ($i = 1; $i <= 1000; ++$i) {
                $next = DecisionEngine::curve($curve, $i / 1000);
                self::assertTrue(is_finite($next) && $next >= $last && $next <= 1, $type);
                $last = $next;
            }
            self::assertEqualsWithDelta(1, $last, 1e-12, $type);
        }
    }


    public function testRegistryAcceptsEquivalentMapOrder(): void
    {
        $rules = RuleLoader::load(packs: false);
        $rules['parameters'] = array_reverse($rules['parameters'], true);
        $rules['parameters']['pet.level'] = array_reverse($rules['parameters']['pet.level'], true);
        RuleLoader::validate($rules);
        self::assertSame(1, $rules['parameters']['pet.level']['default']);
    }

}
