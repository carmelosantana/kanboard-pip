<?php
declare(strict_types=1);

namespace Kanboard\Core {
    if (!class_exists(Base::class, false)) {
        class Base {
            protected $container;
            public function __construct($container = null) { $this->container = $container ?? new \ArrayObject([]); }
            public function __get($name) { try { return isset($this->container[$name]) ? $this->container[$name] : null; } catch (\Throwable) { return null; } }
            public function __isset($name) { try { return isset($this->container[$name]); } catch (\Throwable) { return false; } }
        }
    }
}

namespace Kanboard\Plugin\Pip\Test {
    use PHPUnit\Framework\TestCase;
    use Kanboard\Plugin\Pip\Model\EcosystemAdapter;
    use Kanboard\Plugin\Pip\Model\SnapshotBuilder;
    use Kanboard\Plugin\Pip\Api\PipProcedure;

    require_once __DIR__ . '/../Model/LedgerMath.php';
    require_once __DIR__ . '/../Model/EcosystemAdapter.php';
    require_once __DIR__ . '/../Model/SnapshotBuilder.php';
    require_once __DIR__ . '/../Api/PipProcedure.php';

    final class FakePerm {
        public function __construct(private array $map) {}
        public function getActiveProjectIds($u) { return $this->map[(int)$u] ?? []; }
    }
    final class FakeUserModel {
        public function __construct(private array $admins) {}
        public function isAdmin($u) { return in_array((int)$u, $this->admins, true); }
    }
    final class FakeSession {
        public function __construct(private int $id) {}
        public function getId() { return $this->id; }
        public function isLogged() { return $this->id > 0; }
    }
    final class FakeVeil {
        public function __construct(private $active, private array $hidden = [], private bool $throw = false) {}
        public function active(): bool { if ($this->throw) throw new \RuntimeException('veil down'); return (bool)$this->active; }
        public function hiddenIds(): array { if ($this->throw) throw new \RuntimeException('veil down'); return $this->hidden; }
    }
    final class FakeBosun {
        public function __construct(private array $inbox) {}
        public function inbox(int $owner): array { return $this->inbox; }
    }
    final class TestBuilder extends SnapshotBuilder {
        public array $tasks = [];
        public array $profile = [];
        protected function fetchTasks(array $projectIds, int $now): array {
            return array_values(array_filter($this->tasks, fn($t) => in_array((int)$t['project_id'], $projectIds, true)));
        }
        protected function loadProfile(int $userId): array { return $this->profile; }
    }

    final class SnapshotBuilderTest extends TestCase {
        private int $now = 1800000000; // fixed
        private function container(array $extra = []): \ArrayObject {
            $base = [
                'projectPermissionModel' => new FakePerm([7 => [1, 2], 8 => [2]]),
                'userModel' => new FakeUserModel([1]),
                'userSession' => new FakeSession(7),
            ];
            return new \ArrayObject($base + $extra);
        }
        /** @return iterable<string, array{string, string, float, int, ?string, ?string}> */
        public static function windowsillViews(): iterable {
            yield 'fresh metric' => ['fresh', 'metric', 10.0, 61, 'rain', 'mild'];
            yield 'fresh fahrenheit is converted' => ['fresh', 'us', 50.0, 61, 'rain', 'mild'];
            yield 'freezing fahrenheit is cold' => ['fresh', 'us', 31.0, 71, 'snow', 'cold'];
            yield 'stale but still held by Windowsill' => ['stale', 'metric', 30.0, 0, 'sun', 'hot'];
            yield 'pending with a cached forecast' => ['pending', 'metric', 5.0, 45, 'fog', 'cool'];
            yield 'unavailable' => ['unavailable', 'metric', 5.0, 45, null, null];
            yield 'unset' => ['unset', 'metric', 5.0, 45, null, null];
        }
        #[\PHPUnit\Framework\Attributes\DataProvider('windowsillViews')]
        public function testReadsTheViewWindowsillReallyReturns(string $state, string $units, float $temp, int $code, ?string $condition, ?string $band): void {
            $holds = $condition !== null;
            $service = new class($state, $units, $temp, $code, $holds) {
                public function __construct(private string $state, private string $units, private float $temp, private int $code, private bool $holds) {}
                public function cached(int $userId): array {
                    return ['state' => $this->state, 'location' => $this->state === 'unset' ? null : ['units' => $this->units],
                        'forecast' => $this->holds ? ['current' => ['temp' => $this->temp, 'code' => $this->code, 'is_day' => true]] : null];
                }
            };
            $weather = (new EcosystemAdapter($this->container(['windowsillService' => $service])))->windowsillWeather(7);
            self::assertSame($condition, $weather['condition']);
            self::assertSame($band, $weather['temp_band']);
        }
        public function testNetInflowIsPerDay(): void {
            $b = new TestBuilder($this->container());
            $b->tasks = array_map(fn($id) => $this->task($id, 1), range(1, 7));
            self::assertSame(1.0, $b->build(7, 1, [], $this->now)['values']['board.current.net_inflow'], 'seven arrivals in a week is one a day');
        }
        public function testNightAndWeekendFollowTheViewersTimezone(): void {
            $before = date_default_timezone_get();
            try {
                date_default_timezone_set('America/New_York');
                $v = (new TestBuilder($this->container()))->build(7, null, [], gmmktime(2, 0, 0, 12, 21, 2026))['values'];
            } finally { date_default_timezone_set($before); }
            self::assertSame([21, 7, true, false], [$v['time.hour'], $v['time.weekday'], $v['time.is_weekend'], $v['time.is_night']]);
        }
        public function testAnUnknownWeatherCodeIsNotCalledRain(): void {
            $service = new class { public function cached(int $u): array { return ['state' => 'fresh', 'location' => ['units' => 'metric'], 'forecast' => ['current' => ['temp' => 9.0, 'code' => 42, 'is_day' => true]]]; } };
            self::assertSame('other', (new EcosystemAdapter($this->container(['windowsillService' => $service])))->windowsillWeather(7)['condition']);
        }
        public function testTheStaleTargetIsAStartedCardAndFallsBackToOtherBoards(): void {
            $b = new TestBuilder($this->container());
            $day = 86400;
            $b->tasks = [
                $this->task(1, 1, ['date_creation' => $this->now - 90 * $day]), // old, never started
                $this->task(2, 2, ['date_started' => $this->now - 5 * $day]),
            ];
            $target = $b->build(7, 1, [], $this->now)['ui_context']['stale_target'];
            self::assertSame(2, $target['task_id'], 'nothing on this board is stale, so the other board\'s card is named');
            self::assertSame(5.0, $target['days_in_progress']);
        }
        private function task(int $id, int $pid, array $o = []): array {
            return $o + ['id' => $id, 'project_id' => $pid, 'title' => 'T' . $id, 'is_active' => 1,
                'date_due' => 0, 'date_started' => 0, 'date_creation' => $this->now - 1000, 'date_moved' => $this->now - 1000,
                'date_completed' => 0, 'priority' => 0, 'owner_id' => 7, 'column_id' => 1];
        }

        public function testRoomUsesOnlyVisibleProjectsAndNeverEntersTheBrain(): void {
            $access = new class {
                public array $asked = [];
                public function userId() { return 7; }
                public function sites($id) {
                    $this->asked[] = $id;
                    return [['id' => $id, 'enabled' => 1], ['id' => 88, 'enabled' => 0]];
                }
                public function may($action, $id) { return $action === 'read' && $id === 1; }
            };
            $services = [
                'footfallAccess' => $access, 'lookoutAccess' => $access,
                'footfallReport' => new class {
                    public function active($id, $now) { return $id + 1; }
                },
                'lookoutOverview' => new class {
                    public bool $stale = false;
                    public function engine($now) { return ['stale' => $this->stale]; }
                    public function stopped($id) { return null; }
                },
                'lookoutMonitors' => new class {
                    public function forProject($id) { return [['state' => 'down', 'name' => 'private']]; }
                    public static function status($monitor, $now, $stopped = false) { return $monitor['state']; }
                },
            ];
            $b = new TestBuilder($this->container($services));
            $r = $b->build(7, 1, [], $this->now);
            self::assertSame(['project_id' => 1, 'visitors' => 2, 'away' => 3, 'status' => 'down', 'away_down' => false], $r['ui_context']['room'] ?? null);
            self::assertSame([1, 2], $access->asked);
            self::assertSame((new TestBuilder($this->container()))->build(7, 1, [], $this->now)['values'], $r['values']);
            $other = $b->build(7, 2, [], $this->now)['ui_context']['room'];
            self::assertNull($other['status']);
            self::assertTrue($other['away_down']);
            $services['lookoutOverview']->stale = true;
            self::assertSame('unknown', $b->build(7, 1, [], $this->now)['ui_context']['room']['status']);
            self::assertNull($b->build(7, 99, [], $this->now)['ui_context']['room']);
            $access->asked = [];
            foreach ([new FakeVeil(true), new FakeVeil(true, [], true)] as $veil) {
                $safe = new TestBuilder($this->container($services + ['veilState' => $veil]));
                self::assertNull($safe->build(7, 1, [], $this->now)['ui_context']['room']);
            }
            self::assertSame([], $access->asked);
        }

        /** @return iterable<string, array{string, ?int, string}> monitor state, seconds since the outage ended, room status */
        public static function recoveries(): iterable {
            yield 'just back' => ['up', 60, 'recovered'];
            yield 'back for a while' => ['up', 601, 'up'];
            yield 'outage still open' => ['up', null, 'up'];
            yield 'down again' => ['down', 60, 'down'];
            yield 'no longer checked' => ['unchecked', 60, 'unknown'];
        }
        #[\PHPUnit\Framework\Attributes\DataProvider('recoveries')]
        public function testASiteThatJustCameBackIsRecoveredForTenMinutes(string $state, ?int $ago, string $expected): void {
            $db = new \PicoDb\Database(['driver' => 'sqlite', 'filename' => ':memory:']);
            $db->getConnection()->exec('CREATE TABLE lookout_incidents (id INTEGER PRIMARY KEY, project_id INTEGER, monitor_id INTEGER, ended_at INTEGER NULL)');
            $db->table('lookout_incidents')->insert(['project_id' => 1, 'monitor_id' => 5, 'ended_at' => $ago === null ? null : $this->now - $ago]);
            $db->table('lookout_incidents')->insert(['project_id' => 2, 'monitor_id' => 6, 'ended_at' => $this->now - 5]);
            $adapter = new EcosystemAdapter($this->container($this->lookout($state) + ['db' => $db]));
            self::assertSame($expected, $adapter->room(7, [1, 2], 1, $this->now)['status']);
        }
        public function testAnUnreadableIncidentLogLeavesAnUpSiteUp(): void {
            $adapter = new EcosystemAdapter($this->container($this->lookout('up') + ['db' => new \PicoDb\Database(['driver' => 'sqlite', 'filename' => ':memory:'])]));
            self::assertSame('up', $adapter->room(7, [1], 1, $this->now)['status']);
        }
        private function lookout(string $state): array {
            return [
                'lookoutAccess' => new class { public function userId() { return 7; } public function may($action, $id) { return true; } },
                'lookoutOverview' => new class { public function engine($now) { return ['stale' => false]; } public function stopped($id) { return null; } },
                'lookoutMonitors' => new class($state) {
                    public function __construct(private string $state) {}
                    public function forProject($id) { return [['id' => 4 + $id, 'state' => $this->state]]; }
                    public static function status($monitor, $now, $stopped = false) { return $monitor['state']; }
                },
            ];
        }

        public function testUnauthorizedCurrentIsNullAndGlobalScoped(): void {
            $b = new TestBuilder($this->container());
            $b->tasks = [$this->task(1, 1), $this->task(2, 2), $this->task(3, 99)];
            $r = $b->build(7, 99, [], $this->now);
            self::assertNull($r['values']['board.current.open_tasks']);
            self::assertSame(2, $r['values']['board.global.open_tasks']);
            self::assertSame(2, $r['values']['board.global.project_count']);
            // cross-user: user 8 only sees project 2
            $r2 = $b->build(8, 1, [], $this->now);
            self::assertNull($r2['values']['board.current.open_tasks']);
            self::assertSame(1, $r2['values']['board.global.open_tasks']);
        }

        public function testGlobalAggregationWhenNoCurrent(): void {
            $b = new TestBuilder($this->container());
            $b->tasks = [$this->task(1, 1), $this->task(2, 2)];
            $r = $b->build(7, null, [], $this->now);
            self::assertSame(2, $r['values']['board.global.open_tasks']);
            self::assertNull($r['values']['board.current.open_tasks']);
        }

        public function testVeilActiveMasksUiContextAndDropsHidden(): void {
            $c = $this->container(['veilState' => new FakeVeil(true, [2])]);
            $b = new TestBuilder($c);
            $b->tasks = [$this->task(1, 1), $this->task(2, 2)];
            $r = $b->build(7, 1, [], $this->now);
            self::assertSame(true, $r['values']['veil.active']);
            self::assertSame(1, $r['values']['board.global.open_tasks']);
            self::assertNull($r['ui_context']['stale_target']['title']);
            self::assertNull($r['ui_context']['stale_target']['task_id']);
            self::assertNull($r['ui_context']['bosun_top_finding']['finding_id']);
        }

        public function testVeilUnknownWithholdsAllProjectAndBosunFacts(): void {
            $c = $this->container(['veilState' => new FakeVeil(true, [], true), 'bosun' => new FakeBosun(['agent_id' => 5, 'healthy' => true, 'watches' => []])]);
            $a = new EcosystemAdapter($c);
            self::assertNull($a->veilStatus(7)['active']);
            $b = new TestBuilder($c);
            $b->tasks = [$this->task(1, 1)];
            $r = $b->build(7, 1, [], $this->now);
            self::assertNull($r['values']['board.global.open_tasks']);
            self::assertNull($r['values']['board.current.open_tasks']);
            self::assertSame(0, $r['values']['bosun.open_findings']);
            self::assertNull($r['values']['veil.active']);
        }

        public function testVeilAbsentMeansInactive(): void {
            $a = new EcosystemAdapter($this->container());
            self::assertSame(['active' => false, 'hidden_project_ids' => []], $a->veilStatus(7));
        }

        public function testBosunAbsentDegrades(): void {
            $a = new EcosystemAdapter($this->container());
            $s = $a->bosunSummary(7, $this->now);
            self::assertFalse($s['enabled']); self::assertFalse($s['healthy']);
            self::assertSame(0, $s['open_findings']); self::assertSame([], $s['findings']);
        }

        public function testBosunPresentSurfacesAuthorizedFindings(): void {
            $inbox = ['agent_id' => 5, 'healthy' => true, 'watches' => [
                ['id' => 3, 'project_id' => 1, 'paused' => false, 'items' => [
                    ['id' => 11, 'task_id' => 1, 'due' => $this->now - 2 * 86400, 'draft' => 'ready', 'title' => 'Secret'],
                    ['id' => 12, 'task_id' => 2, 'due' => $this->now + 100, 'draft' => null, 'title' => 'Future'],
                ]],
                ['id' => 4, 'project_id' => 1, 'paused' => true, 'items' => [['id' => 13, 'task_id' => 9, 'due' => 1, 'draft' => null]]],
            ]];
            $a = new EcosystemAdapter($this->container(['bosun' => new FakeBosun($inbox)]));
            $s = $a->bosunSummary(7, $this->now);
            self::assertTrue($s['enabled']); self::assertTrue($s['healthy']);
            self::assertSame(1, $s['open_findings']);
            self::assertEqualsWithDelta(2.0, $s['oldest_overdue_days'], 0.01);
            self::assertTrue($s['has_draft_ready']);
            self::assertSame(11, $s['findings'][0]['finding_id']);
            self::assertArrayNotHasKey('title', $s['findings'][0]);
        }

        public function testHostAndPurserNullForNonAdmin(): void {
            $b = new TestBuilder($this->container(['purserBudgetModel' => new class {
                public function summary(): array { return ['budget_warn95' => true, 'token_activity_band' => 'busy']; }
            }]));
            $r = $b->build(7, null, [], $this->now);
            self::assertNull($r['values']['host.load_per_core']);
            self::assertNull($r['values']['agents.budget_warn95']);
            self::assertNull($r['values']['agents.token_activity_band']);
            $rAdmin = $b->build(1, null, [], $this->now);
            self::assertSame(true, $rAdmin['values']['agents.budget_warn95']);
        }

        public function testPetInteractAllowlistRateLimitAndNoXp(): void {
            $store = new \ArrayObject([]);
            $profile = new \ArrayObject(['lifetime_xp' => 42, 'level' => 1, 'stage' => 'sprout', 'streak_days' => 3]);
            $c = $this->container(['pipInteractStore' => $store, 'pipProfileStore' => $profile]);
            $p = new PipProcedure($c);
            self::assertSame(['ok' => false, 'error' => 'unknown_action'], $p->petInteract('feed; DROP TABLE'));
            self::assertSame(['ok' => false, 'error' => 'unknown_action'], $p->petInteract('give_xp'));
            for ($i = 0; $i < 6; $i++) { self::assertTrue($p->petInteract('pat')['ok']); }
            self::assertSame(['ok' => false, 'error' => 'rate_limited'], $p->petInteract('pat'));
            self::assertSame(42, $profile['lifetime_xp']);
            $st = $p->petStatus();
            self::assertSame('sprout', $st['stage']); self::assertArrayNotHasKey('title', $st);
        }

        public function testClientTelemetrySanitized(): void {
            $b = new TestBuilder($this->container());
            $r = $b->build(7, null, ['surface' => 'evil', 'focused' => 'yes', 'input_idle_s' => -5, 'title' => 'leak'], $this->now);
            self::assertSame('paper', $r['values']['client.surface']);
            self::assertNull($r['values']['client.focused']);
            self::assertNull($r['values']['client.input_idle_s']);
            self::assertArrayNotHasKey('title', $r['values']);
        }

        public function testEmptyProjectScopeSkipsAgentsWipViewNeverPassesNull(): void {
            $calls = new \ArrayObject([]);
            $wipView = new class ($calls) {
                public function __construct(private \ArrayObject $calls) {}
                public function flags(int $uid, string $scope, ?array $pids, bool $includeClosed, ?string $q, int $now): array {
                    $this->calls[] = $pids;
                    return ['summary' => ['flagged' => 9, 'stale' => 4, 'in_progress' => 3]];
                }
            };
            $c = $this->container([
                'wipView' => $wipView,
                'veilState' => new class {
                    public function active(): bool { throw new \RuntimeException('veil down'); }
                    public function hiddenIds(): array { return []; }
                },
            ]);
            $b = new TestBuilder($c);
            $r = $b->build(7, 1, [], $this->now);
            self::assertCount(0, $calls, 'WipView must never be called when Veil is unknown or visible projects are empty');
            self::assertNull($r['values']['agents.wip_flags_count']);
            self::assertNull($r['values']['agents.flag_stale']);
        }

        public function testVeilDetectedWithoutServiceFailsClosed(): void {
            $c = $this->container([
                'pluginLoader' => new class {
                    public function getPlugins(): array { return ['Veil' => new \stdClass()]; }
                },
            ]);
            $a = new EcosystemAdapter($c);
            $status = $a->veilStatus(7);
            self::assertNull($status['active'], 'Veil detected without veilState must fail closed to null');
            self::assertSame([], $status['hidden_project_ids']);
        }
    }
}
