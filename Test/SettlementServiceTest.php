<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Test;

use Kanboard\Event\CommentEvent;
use Kanboard\Event\SubtaskEvent;
use Kanboard\Event\TaskEvent;
use Kanboard\Model\CommentModel;
use Kanboard\Model\SubtaskModel;
use Kanboard\Model\TaskModel;
use Kanboard\Plugin\Pip\Model\PetStore;
use Kanboard\Plugin\Pip\Model\SettlementService;
use Kanboard\Plugin\Pip\Schema;
use Kanboard\Plugin\Pip\Subscriber\BoardEventSubscriber;
use PDO;
use PHPUnit\Framework\TestCase;
use PicoDb\Database;
use Pimple\Container;
use Symfony\Component\EventDispatcher\EventDispatcher;

if (!class_exists(Container::class)) {
    require_once __DIR__.'/../../testing/kanboard-src/vendor/autoload.php';
}
require_once __DIR__.'/../Schema/Sqlite.php';
require_once __DIR__.'/../Model/EvidenceEvaluator.php';
require_once __DIR__.'/../Model/LedgerMath.php';
require_once __DIR__.'/../Model/RuleLoader.php';

final class SettlementServiceTest extends TestCase
{
    private Container $container;
    private PDO $pdo;
    private PetStore $store;
    private SettlementService $service;

    protected function setUp(): void
    {
        require_once __DIR__.'/../Model/PetStore.php';
        require_once __DIR__.'/../Model/SettlementService.php';
        require_once __DIR__.'/../Subscriber/BoardEventSubscriber.php';
        $this->container = new Container();
        $this->store = new PetStore($this->container);
        $this->service = new SettlementService($this->container);
        $this->container['db'] = new Database(['driver' => 'sqlite', 'filename' => ':memory:']);
        $this->pdo = $this->container['db']->getConnection();
        Schema\version_1($this->pdo);
    }

    public function testFreshSchema(): void
    {
        self::assertSame(1, Schema\VERSION);
        self::assertSame([
            'pip_agent_interactions', 'pip_daily_ledger', 'pip_events',
            'pip_profiles', 'pip_rule_overrides', 'pip_task_awards',
        ], $this->pdo->query("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'pip_%' ORDER BY name")->fetchAll(PDO::FETCH_COLUMN));
        self::assertSame(3, $this->pdo->query("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name LIKE 'pip_%'")->fetchColumn());
    }

    public function testProfileAndOverrideIsolation(): void
    {
        $store = $this->store;
        $profile = $store->getOrCreateProfile(7);
        self::assertSame('pip', $profile['character_id']);
        self::assertSame(62, $profile['work_days_mask']);
        self::assertSame(1, $profile['revision']);
        self::assertSame(2, $store->saveProfile(7, ['brain_json' => '{"seq":42}']));
        self::assertSame('{"seq":42}', $store->getOrCreateProfile(7)['brain_json']);
        self::assertSame(1, $store->getOrCreateProfile(8)['revision']);
        $store->saveRuleOverride(7, ['v' => 1]);
        $store->saveRuleOverride(7, ['v' => 2]);
        self::assertSame(['v' => 2], $store->getRuleOverride(7));
        self::assertNull($store->getRuleOverride(8));
        $store->clearRuleOverride(7);
        self::assertNull($store->getRuleOverride(7));
        $this->expectException(\InvalidArgumentException::class);
        $store->saveProfile(7, ['revision' => 3]);
    }

    public function testIdempotentEventsAwardsAndDailyRuns(): void
    {
        $store = $this->store;
        $event = ['owner_id' => 7, 'task_id' => 2, 'project_id' => 1, 'event_type' => 'created',
            'source_ref' => 'create-2', 'occurred_at' => 100];
        self::assertTrue($store->recordEvent($event));
        self::assertFalse($store->recordEvent($event));
        self::assertTrue($store->recordEvent(['source_ref' => 'close-2', 'event_type' => 'closed', 'occurred_at' => 101] + $event));
        self::assertSame(['created'], array_column($store->eventsForOwner(7, 100, 101), 'event_type'));
        self::assertSame(['created', 'closed'], array_column($store->eventsForTask(2), 'event_type'));
        $award = ['task_id' => 2, 'owner_id' => 7, 'settled_day' => '2026-01-01', 'weight_millionths' => 1000000,
            'artifact_ref' => 'merge-1', 'created_at' => 123];
        self::assertTrue($store->recordTaskAward($award));
        self::assertTrue($store->isTaskAwarded(2));
        self::assertTrue($store->isArtifactUsed('merge-1'));
        self::assertFalse($store->recordTaskAward(['owner_id' => 8, 'artifact_ref' => null] + $award));
        self::assertFalse($store->recordTaskAward(['task_id' => 3] + $award));
        $row = ['owner_id' => 7, 'utc_day' => '2026-01-01', 'ranked_xp' => 50, 'lanparty_run_ref' => 'run'];
        self::assertTrue($store->recordDailyLedger($row));
        self::assertFalse($store->recordDailyLedger($row));
        self::assertTrue($store->recordDailyLedger(['owner_id' => 7, 'utc_day' => '2026-01-02']));
        self::assertSame(['2026-01-02'], array_column($store->dailyHistory(7, 1), 'utc_day'));
        $pending = $store->pendingLanPartyRuns();
        self::assertSame(['run'], array_column($pending, 'lanparty_run_ref'));
        $store->markLanPartySynced($pending[0]['id']);
        self::assertSame([], $store->pendingLanPartyRuns());
    }

    public function testInteractionCountsRespectAgentOwnerAndUtcBounds(): void
    {
        $store = $this->store;
        foreach ([[7, 2, 99], [7, 2, 100], [7, 3, 101], [8, 2, 102], [7, 2, 86500]] as [$owner, $agent, $time]) {
            self::assertTrue($store->recordAgentInteraction($owner, $agent, 'play', $time));
        }
        self::assertSame(2, $store->agentInteractionCountSince(7, 2, 100));
        self::assertSame(2, $store->agentInteractionsToday(7, 100));
    }

    public function testBoardTransitionsAreDeduplicatedAndTimestampedByServer(): void
    {
        $store = $this->store;
        $this->container['userSession'] = new class {
            public function getId(): int { return 7; }
        };
        $this->container['columnModel'] = new class {
            public function getAll(int $project): array
            {
                return [['id' => 11], ['id' => 17], ['id' => 14]];
            }
        };
        $dispatcher = new EventDispatcher();
        $dispatcher->addSubscriber(new BoardEventSubscriber($this->container));
        $start = time();
        $task = ['id' => 5, 'owner_id' => 7, 'is_active' => 1, 'column_id' => 11, 'project_id' => 8, 'date_creation' => 1];
        $create = new TaskEvent(['task' => $task, 'actor_id' => 98, 'occurred_at' => 1]);
        $dispatcher->dispatch($create, TaskModel::EVENT_CREATE);
        $dispatcher->dispatch($create, TaskModel::EVENT_CREATE);
        $task['column_id'] = 17;
        $dispatcher->dispatch(new TaskEvent(['task' => $task, 'src_column_id' => 11, 'dst_column_id' => 17]), TaskModel::EVENT_MOVE_COLUMN);
        $subtask = function (int $id, int $status, array $extra = []) use ($dispatcher, &$task): void {
            $dispatcher->dispatch(new SubtaskEvent($extra + ['task' => $task, 'subtask' => compact('id', 'status')]), SubtaskModel::EVENT_UPDATE);
        };
        $subtask(9, 1);
        $subtask(9, 2);
        $subtask(9, 2);
        $subtask(10, 1);
        $subtask(10, 2, ['source' => 'parent_close']);
        $task['is_active'] = 0;
        $subtask(10, 2);
        $task['owner_id'] = 99;
        $dispatcher->dispatch(new TaskEvent(['task' => $task]), TaskModel::EVENT_CLOSE);
        $task['is_active'] = 1;
        $dispatcher->dispatch(new TaskEvent(['task' => $task]), TaskModel::EVENT_OPEN);
        $this->container['mcpServerTokenScope'] = 'write';
        $comment = new CommentEvent(['task' => $task, 'comment' => ['id' => 32, 'comment' => 'private text']]);
        $dispatcher->dispatch($comment, CommentModel::EVENT_CREATE);
        $dispatcher->dispatch($comment, CommentModel::EVENT_CREATE);
        $events = $store->eventsForTask(5);
        self::assertSame(['created', 'moved', 'subtask_started', 'subtask_done', 'subtask_started', 'closed', 'reopened', 'commented'],
            array_column($events, 'event_type'));
        self::assertSame([7], array_unique(array_column($events, 'actor_id')));
        self::assertSame([7], array_unique(array_column($events, 'owner_id')));
        self::assertSame([8], array_unique(array_column($events, 'project_id')));
        self::assertGreaterThanOrEqual($start, min(array_column($events, 'occurred_at')));
        self::assertSame('web', $events[0]['channel']);
        self::assertSame('mcp', $events[7]['channel']);
        self::assertTrue(json_decode($events[3]['meta_json'], true)['explicit']);
        self::assertStringNotContainsString('private text', $events[7]['meta_json']);
    }

    private function event(int $task, string $type, int $ts, array $meta = [], string $channel = 'web', int $actor = 7): void
    {
        $this->store->recordEvent([
            'owner_id' => 7, 'project_id' => 1, 'task_id' => $task, 'actor_id' => $actor, 'channel' => $channel,
            'event_type' => $type, 'occurred_at' => $ts, 'source_ref' => "$task-$type-$ts", 'meta' => $meta,
        ]);
    }

    private function ship(int $task, int $ts, ?string $artifact = null, string $channel = 'web'): void
    {
        $this->event($task, 'created', $ts, ['stage' => 'backlog'], $channel);
        $this->event($task, 'moved', $ts + 120, ['stage_from' => 'backlog', 'stage_to' => 'doing']);
        if ($artifact !== null) {
            $this->event($task, 'pr_merged_verified', $ts + 240, ['artifact_id' => $artifact, 'revision' => 'abc'], 'web', 8);
        } else {
            $this->event($task, 'subtask_done', $ts + 240, ['subtask_id' => 1, 'explicit' => true]);
        }
        $this->event($task, 'closed', $ts + 300);
    }

    public function testSoloFirstPositiveDaySettlesOnceAtQuarterPastMidnight(): void
    {
        $store = $this->store;
        $service = $this->service;
        $day = strtotime('2026-01-02 UTC');
        foreach ([1, 2, 3] as $task) {
            $this->ship($task, $day);
        }
        $service->settleOwner(7, $day + 86400 + 899);
        self::assertSame([], $store->dailyHistory(7));
        $service->settleOwner(7, $day + 86400 + 900);
        $service->settleOwner(7, $day + 86400 + 901);
        $history = $store->dailyHistory(7);
        self::assertCount(1, $history);
        self::assertSame(2250000, $history[0]['weight_millionths']);
        self::assertSame(0, $history[0]['ranked_xp']);
        self::assertSame(50, $history[0]['xp_awarded']);
        self::assertTrue($store->isTaskAwarded(3));
        $p = $store->getOrCreateProfile(7);
        self::assertSame([2250000, 50, 1, 1, 1, 1, 3, 1, 0, 1], array_map(fn ($key) => $p[$key], [
            'baseline_millionths', 'lifetime_xp', 'level', 'streak_days', 'tidy_streak', 'best_streak',
            'verified_ships', 'positive_days', 'independent_ships', 'tidy_days',
        ]));
        self::assertEquals(50, $p['momentum']);
        self::assertSame(2, $p['revision']);
    }

    public function testWeekendPreservesStreakAndMissedWeekdaysCoalesceOneLoss(): void
    {
        $store = $this->store;
        $service = $this->service;
        $friday = strtotime('2026-01-02 UTC');
        $this->ship(1, $friday);
        $service->settleOwner(7, $friday + 5 * 86400 + 900);
        $rows = array_reverse($store->dailyHistory(7));
        self::assertSame([1, 1, 1, 0, 0], array_column($rows, 'streak_days'));
        self::assertSame([1, 1, 1, 0, 0], array_column($rows, 'tidy_streak'));
        $profile = $store->getOrCreateProfile(7);
        self::assertSame(1, $profile['best_streak']);
        self::assertSame(50, $profile['lifetime_xp']);
        self::assertSame(750000, $profile['baseline_millionths']);
        $cue = json_decode($profile['streak_cue_json'], true);
        self::assertSame('streak_lost_sigh', $cue['thought'] ?? null);
        self::assertSame('2026-01-05', $cue['utc_day']);
        self::assertSame(5, $cue['revision']);
        self::assertTrue($cue['streak_lost'] && $cue['tidy_lost']);
        self::assertSame(600, $cue['duration_s']);
    }

    public function testBloatAgesOnlyUnfinishedStartsAndSpamEarnsNothing(): void
    {
        $store = $this->store;
        $day = strtotime('2026-01-05 UTC');
        $store->saveProfile(7, ['last_settled_day' => '2026-01-04', 'baseline_millionths' => 2250000]);
        for ($i = 1; $i <= 4; ++$i) {
            $this->event(100 + $i, 'created', $day - 7 * 86400, ['stage' => 'doing']);
        }
        $this->event(104, 'closed', $day - 1);
        for ($i = 1; $i <= 30; ++$i) {
            if ($i <= 3) {
                $this->ship($i, $day);
            } else {
                $this->event($i, 'created', $day, ['stage' => 'backlog']);
            }
        }
        for ($i = 31; $i <= 90; ++$i) {
            $this->event($i, 'created', $day + 86400, ['stage' => 'doing']);
            $this->event($i, 'closed', $day + 86401);
        }
        $this->service->settleOwner(7, $day + 2 * 86400 + 900);
        [$spam, $bloat] = $store->dailyHistory(7);
        self::assertSame(30, $bloat['arrivals']);
        self::assertSame(50, $bloat['xp_awarded']);
        self::assertEqualsWithDelta(38.4375, $bloat['momentum'], 1e-9);
        self::assertSame(0, $bloat['tidy_streak']);
        self::assertSame(60, $spam['arrivals']);
        self::assertSame(0, $spam['xp_awarded']);
        self::assertEqualsWithDelta(28.828125, $spam['momentum'], 1e-9);
        self::assertSame(3, $store->getOrCreateProfile(7)['verified_ships']);
    }

    public function testSwarmSweepCommitsBeforeOptionalMirrorAndRetriesSameRun(): void
    {
        $store = $this->store;
        $service = $this->service;
        $day = intdiv(time() - 900, 86400) * 86400 - 86400;
        $store->saveProfile(7, ['positive_days' => 7, 'baseline_millionths' => 60000000]);
        for ($i = 1; $i <= 60; ++$i) {
            $this->ship($i, $day, "merge-$i", 'api');
        }
        self::assertSame('more', $service->sweep(time() - 1)['status']);
        self::assertSame([], $store->dailyHistory(7));
        self::assertSame('done', $service->sweep(time() + 30, 'worker')['status']);
        $profile = $store->getOrCreateProfile(7);
        self::assertSame(60, $profile['verified_ships']);
        self::assertSame(60, $profile['independent_ships']);
        self::assertSame(8, $profile['positive_days']);
        self::assertSame(50, $profile['lifetime_xp']);
        self::assertEquals(50, $profile['momentum']);
        $pending = $store->pendingLanPartyRuns();
        self::assertCount(1, $pending);
        self::assertSame(50, $pending[0]['ranked_xp']);
        self::assertMatchesRegularExpression('/^pip_[0-9a-f]{40}$/', $pending[0]['lanparty_run_ref']);
        $mirror = new class($this->pdo) {
            public array $calls = [];
            public function __construct(private PDO $pdo) {}
            public function record(string $game, int $owner, int $xp, array $options): array
            {
                $this->calls[] = [$game, $owner, $xp, $options, $this->pdo->inTransaction()];
                if (count($this->calls) === 1) {
                    throw new \RuntimeException('Unavailable');
                }
                return ['rank' => 1];
            }
        };
        $this->container['lanpartyScores'] = $mirror;
        self::assertSame('more', $service->sweep(time() + 30)['status']);
        self::assertCount(1, $store->pendingLanPartyRuns());
        self::assertSame('done', $service->sweep(time() + 30)['status']);
        self::assertSame([], $store->pendingLanPartyRuns());
        $service->sweep(time() + 30);
        self::assertCount(2, $mirror->calls);
        self::assertSame($mirror->calls[0], $mirror->calls[1]);
        [$game, $owner, $xp, $options, $inside] = $mirror->calls[1];
        self::assertSame(['pip', 7, 50, false], [$game, $owner, $xp, $inside]);
        self::assertSame(['pet-1', 'daily', true, $pending[0]['lanparty_run_ref']],
            [$options['season'], $options['mode'], $options['bots'], $options['run_ref']]);
    }

    public function testReopenCutoffArtifactReuseAndAuthenticatedParticipation(): void
    {
        $store = $this->store;
        $day = strtotime('2026-01-05 UTC');
        $this->ship(1, $day, 'merge-one');
        $this->event(1, 'reopened', $day + 86400 + 901);
        $this->event(1, 'closed', $day + 86400 + 990);
        $this->ship(2, $day, 'merge-two');
        $this->event(2, 'reopened', $day + 86400 + 899);
        $this->ship(3, $day + 86400, 'merge-one');
        $this->event(4, 'created', $day, ['stage' => 'doing'], 'web', 8);
        $this->event(4, 'pr_merged_verified', $day + 200, ['artifact_id' => 'merge-4'], 'web', 8);
        $this->event(4, 'closed', $day + 300, [], 'web', 8);
        $this->event(4, 'commented', $day + 301);
        $this->ship(5, $day, 'merge-five');
        $this->event(5, 'reopened', $day + 300);
        $this->service->settleOwner(7, $day + 2 * 86400 + 900);
        self::assertTrue($store->isTaskAwarded(1));
        foreach ([2, 3, 4, 5] as $id) {
            self::assertFalse($store->isTaskAwarded($id), "Unexpected credit for task $id");
        }
        self::assertSame([0, 1], array_column($store->dailyHistory(7), 'verified_count'));
        self::assertSame([1, 3], array_column($store->dailyHistory(7), 'arrivals'));
        self::assertSame([], $store->pendingLanPartyRuns());
    }

    public function testRollbackAndExactIntegerXpOnRetry(): void
    {
        $store = $this->store;
        $service = $this->service;
        $day = strtotime('2026-01-05 UTC');
        $store->saveProfile(7, ['baseline_millionths' => 17750000, 'lifetime_xp' => 71]);
        for ($id = 1; $id <= 8; ++$id) {
            $this->ship($id, $day, $id <= 5 ? "pr-$id" : null);
        }
        $this->pdo->exec("CREATE TRIGGER fail_ledger BEFORE INSERT ON pip_daily_ledger
            BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END");
        try {
            $service->settleOwner(7, $day + 87300);
            self::fail('A failed daily insert must abort the transaction');
        } catch (\PDOException $e) {
            self::assertStringContainsString('ledger unavailable', $e->getMessage());
        }
        self::assertFalse($this->pdo->inTransaction());
        self::assertFalse($store->isTaskAwarded(1));
        self::assertSame('', $store->getOrCreateProfile(7)['last_settled_day']);
        self::assertSame(71, $store->getOrCreateProfile(7)['lifetime_xp']);
        $this->pdo->exec('DROP TRIGGER fail_ledger');
        $service->settleOwner(7, $day + 87300);
        // The binary float for 100 * (7.25 / 25) falls just below 29.
        self::assertSame(29, $store->dailyHistory(7)[0]['xp_awarded']);
        self::assertSame(100, $store->getOrCreateProfile(7)['lifetime_xp']);
        self::assertSame(2, $store->getOrCreateProfile(7)['level']);
    }

    public function testMilestoneUsesUtcMaskAndSeventhPositiveDayFinishesCalibration(): void
    {
        $store = $this->store;
        $day = strtotime('2026-01-04 UTC'); // Sunday
        $store->saveProfile(7, ['work_days_mask' => 1, 'streak_days' => 2, 'positive_days' => 6]);
        $this->ship(1, $day, 'pr-1');
        $this->ship(2, $day + 86400, 'pr-2');
        $this->service->settleOwner(7, $day + 2 * 86400 + 900);
        $profile = $store->getOrCreateProfile(7);
        $cue = json_decode($profile['streak_cue_json'], true);
        self::assertSame(3, $profile['streak_days']);
        self::assertSame('streak_milestone', $cue['thought'] ?? null);
        self::assertSame('2026-01-04', $cue['utc_day']);
        self::assertSame([50, 0], array_column($store->dailyHistory(7), 'ranked_xp'));
        self::assertSame(['2026-01-05'], array_column($store->pendingLanPartyRuns(), 'utc_day'));
    }

    public function testStageAndReceiptEvidenceCannotLeakBetweenBoards(): void
    {
        $store = $this->store;
        $day = strtotime('2026-01-05 UTC');
        foreach ([1, 2, 3] as $task) {
            $project = $task === 1 ? 1 : 2;
            foreach ([
                ['created', 0, ['stage' => 'column-1', 'rank' => 1, 'active' => $task !== 2]],
                ['pr_merged_verified', 150, ['artifact_id' => "pr-$task", 'revision' => 'abc']],
                ['closed', 300, []],
            ] as [$kind, $offset, $meta]) {
                $store->recordEvent([
                    'owner_id' => 7, 'actor_id' => 7, 'task_id' => $task, 'event_type' => $kind,
                    'project_id' => $task === 3 && $kind === 'pr_merged_verified' ? 1 : $project,
                    'occurred_at' => $day + $offset, 'source_ref' => "$kind-$task", 'meta' => $meta,
                ]);
            }
        }
        $this->service->settleOwner(7, $day + 87300);
        self::assertTrue($store->isTaskAwarded(1));
        self::assertFalse($store->isTaskAwarded(2));
        self::assertFalse($store->isTaskAwarded(3));
    }

    public function testEnrolledAgentAssigneeFreezesToOwnerAcrossApiAndWeb(): void
    {
        $store = $this->store;
        $this->container['pipAgentTable'] = new class {
            public function getByAgent(int $id): ?array { return $id === 17 ? ['owner_user_id' => 7] : null; }
        };
        $this->container['userSession'] = new class {
            public int $id = 7;
            public function getId(): int { return $this->id; }
        };
        $this->container['columnModel'] = new class {
            public function getAll(int $project): array { return [['id' => 1], ['id' => 2], ['id' => 3]]; }
        };
        $subscriber = new BoardEventSubscriber($this->container);
        $task = ['id' => 5, 'project_id' => 8, 'column_id' => 2, 'owner_id' => 17];
        $subscriber->capture(new TaskEvent(['task' => $task]), TaskModel::EVENT_CREATE);
        $this->container['userSession']->id = 17;
        $script = $_SERVER['SCRIPT_NAME'];
        try {
            $_SERVER['SCRIPT_NAME'] = '/kanboard/jsonrpc.php';
            $subscriber->capture(new TaskEvent(['task' => $task]), TaskModel::EVENT_CLOSE);
        } finally {
            $_SERVER['SCRIPT_NAME'] = $script;
        }
        $events = $store->eventsForTask(5);
        self::assertSame([7, 7], array_column($events, 'owner_id'));
        self::assertSame([7, 17], array_column($events, 'actor_id'));
        self::assertSame(['web', 'api'], array_column($events, 'channel'));
        self::assertTrue(json_decode($events[1]['meta_json'], true)['agent']);
    }

    public function testAtomicAgentInteractionRateLimitAcrossEngines(): void
    {
        $now = strtotime('2026-01-06 12:00:00 UTC');
        for ($i = 0; $i < 6; $i++) {
            self::assertTrue($this->store->tryRecordAgentInteraction(7, 17, 'pat', $now + $i, 6, 24));
        }
        self::assertFalse($this->store->tryRecordAgentInteraction(7, 17, 'pat', $now + 10, 6, 24));
        self::assertSame(6, $this->store->agentInteractionCountSince(7, 17, $now - 3600));
    }
}
