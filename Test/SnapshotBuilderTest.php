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
        protected function fetchTasks(array $projectIds): array {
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
        private function task(int $id, int $pid, array $o = []): array {
            return $o + ['id' => $id, 'project_id' => $pid, 'title' => 'T' . $id, 'is_active' => 1,
                'date_due' => 0, 'date_started' => 0, 'date_creation' => $this->now - 1000, 'date_moved' => $this->now - 1000,
                'date_completed' => 0, 'priority' => 0, 'owner_id' => 7, 'column_id' => 1];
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
