<?php
declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Test;

use Kanboard\Core\Security\Role;
use Kanboard\Plugin\Pip\Model\EcosystemAdapter;
use Kanboard\Plugin\Pip\Model\SnapshotBuilder;
use KanboardTests\units\Base;
use PHPUnit\Framework\Attributes\PreserveGlobalState;
use PHPUnit\Framework\Attributes\RunTestsInSeparateProcesses;

require_once 'tests/units/Base.php';

/** Presence as Pip sees it: a board's active members, each online or not. Remembers which boards it was asked about. */
final class CountingPresence
{
    /** @var list<int> */
    public array $asked = [];

    /** @param list<int> $online */
    public function __construct(private $container, private array $online) {}

    public function lineup(int $projectId, int $viewerId, ?int $now = null): array
    {
        $this->asked[] = $projectId;
        $members = array_keys($this->container['projectUserRoleModel']->getAllUsers($projectId));
        $active = $members === [] ? [] : $this->container['db']->table('users')->in('id', $members)->eq('is_active', 1)->findAllByColumn('id');

        return array_map(fn ($id): array => [
            'user_id' => (int) $id,
            'state' => in_array((int) $id, $this->online, true) ? 'online' : 'offline',
        ], $active);
    }
}

/** What Pip reads from the database, on real tables: the numbers stay the same, the number of questions does not grow. */
// The other tests put a stand-in for Kanboard's own Base class in its place, so these need a process of their own.
#[RunTestsInSeparateProcesses]
#[PreserveGlobalState(false)]
final class SnapshotQueriesTest extends Base
{
    private int $now;

    protected function setUp(): void
    {
        parent::setUp();
        $this->now = time();
    }

    private function user(string $name, bool $active = true): int
    {
        $id = (int) $this->container['userModel']->create(['username' => $name, 'password' => 'secret123', 'name' => $name]);
        if (!$active) {
            $this->container['userModel']->disable($id);
        }

        return $id;
    }

    /** @param list<int> $members */
    private function project(string $name, array $members = []): int
    {
        $id = (int) $this->container['projectModel']->create(['name' => $name]);
        foreach ($members as $member) {
            $this->container['projectUserRoleModel']->addUser($id, $member, Role::PROJECT_MEMBER);
        }

        return $id;
    }

    /** @param array<string, int|string> $values */
    private function task(int $projectId, string $title, array $values = []): int
    {
        $id = (int) $this->container['taskCreationModel']->create(['project_id' => $projectId, 'title' => $title]);
        if ($values !== []) {
            $this->container['db']->table('tasks')->eq('id', $id)->update($values);
        }

        return $id;
    }

    private function blocked(int $taskId, int $blockerId): void
    {
        $this->container['taskLinkModel']->create($taskId, $blockerId, $this->container['linkModel']->getByLabel('is blocked by')['id']);
    }

    private function queriesOf(callable $work): int
    {
        $before = $this->container['db']->getStatementHandler()->getNbQueries();
        $work();

        return $this->container['db']->getStatementHandler()->getNbQueries() - $before;
    }

    public function testEveryMemberIsCountedOnceAndOnlyTheBoardsNeededAreAskedAbout(): void
    {
        [$ann, $ben, $cas, $dee] = [$this->user('ann'), $this->user('ben'), $this->user('cas'), $this->user('dee')];
        $gone = $this->user('gone', false);
        $group = (int) $this->container['groupModel']->create('Crew');
        $this->container['groupMemberModel']->addUser($group, $dee);

        $projects = [
            $this->project('One', [$ann]),
            $this->project('Most', [$ann, $ben, $cas]),
            $this->project('Two', [$ben, $cas]),
            $this->project('Former', [$gone]),
            $this->project('Empty'),
            $this->project('By group'),
        ];
        $this->container['projectGroupRoleModel']->addGroup($projects[5], $group, Role::PROJECT_MEMBER);
        $elsewhere = $this->user('elsewhere');
        $this->project('Not visible', [$elsewhere, $ann]);

        $presence = new CountingPresence($this->container, [$ann, $cas, $dee, $gone, $elsewhere]);
        $this->container['presenceModel'] = $presence;
        $crew = (new EcosystemAdapter($this->container))->agentsAndCrew(1, $projects, $this->now);

        $this->assertSame(3, $crew['online_count'], 'ann, cas and dee; the disabled user and the other board stay out');
        $this->assertSame([$projects[1], $projects[5]], $presence->asked);
    }

    public function testWithNobodyOnTheBoardsNobodyIsOnline(): void
    {
        $presence = new CountingPresence($this->container, [1]);
        $this->container['presenceModel'] = $presence;

        $this->assertSame(0, (new EcosystemAdapter($this->container))->agentsAndCrew(1, [$this->project('Empty')], $this->now)['online_count']);
        $this->assertSame([], $presence->asked);
    }

    public function testBlockedCardsComeFromOneQuestionHoweverManyBoards(): void
    {
        $boards = array_map(fn (int $n): int => $this->project('Board '.$n), range(1, 6));
        $hidden = $this->project('Not visible');
        $openBlocker = $this->task($hidden, 'open');
        $doneBlocker = $this->task($boards[0], 'done', ['is_active' => 0]);

        $first = $this->task($boards[0], 'blocked twice');
        $this->blocked($first, $openBlocker);
        $this->blocked($first, $this->task($boards[1], 'open too'));
        $second = $this->task($boards[5], 'blocked elsewhere');
        $this->blocked($second, $openBlocker);
        $this->blocked($this->task($boards[2], 'free again'), $doneBlocker);
        $this->blocked($this->task($hidden, 'not ours'), $openBlocker);

        // Its presence is what switches the feature on.
        $this->container['dependencyModel'] = new class {
            public function getProjectBlockedMap($projectId): array
            {
                throw new \LogicException('one question per board');
            }
        };
        $adapter = new EcosystemAdapter($this->container);

        $found = $adapter->dependencies($boards);
        sort($found['blocked_task_ids']);
        $this->assertSame(['blocked_count' => 2, 'blocker_chains' => 2, 'blocked_task_ids' => [$first, $second]], $found);
        $this->assertSame(
            $this->queriesOf(fn () => $adapter->dependencies([$boards[0]])),
            $this->queriesOf(fn () => $adapter->dependencies($boards))
        );
    }

    public function testWithRenamedLinkLabelsNothingIsBlocked(): void
    {
        $board = $this->project('Board');
        $this->blocked($this->task($board, 'blocked'), $this->task($board, 'open'));
        $this->container['dependencyModel'] = new class {
            public function getProjectBlockedMap($projectId): array { return []; }
        };
        $label = $this->container['linkModel']->getByLabel('blocks');
        $this->container['db']->table('links')->eq('id', $label['id'])->update(['label' => 'holds up']);

        $this->assertSame(['blocked_count' => 0, 'blocker_chains' => 0, 'blocked_task_ids' => []], (new EcosystemAdapter($this->container))->dependencies([$board]));
    }

    public function testCardsClosedLongAgoStayInTheDatabaseAndTheNumbersDoNotChange(): void
    {
        $day = 86400;
        $board = $this->project('Board', [1]);
        $other = $this->project('Other', [1]);
        $old = ['date_creation' => $this->now - 90 * $day, 'date_moved' => $this->now - 80 * $day];
        $kept = [
            $this->task($board, 'open and old', $old + ['date_started' => $this->now - 60 * $day, 'date_due' => $this->now - $day, 'priority' => 2, 'owner_id' => 1]),
            $this->task($board, 'closed this week', $old + ['is_active' => 0, 'date_completed' => $this->now - 6 * $day]),
            $this->task($other, 'made and closed this week', ['is_active' => 0, 'date_completed' => $this->now - $day]),
            $this->task($other, 'new'),
        ];
        $this->task($board, 'closed long ago', $old + ['is_active' => 0, 'date_completed' => $this->now - 70 * $day]);
        $this->task($board, 'closed without a date', $old + ['is_active' => 0, 'date_completed' => 0]);
        $everything = $this->container['db']->table('tasks')->findAll();
        $this->assertCount(6, $everything);

        $builder = new class($this->container) extends SnapshotBuilder {
            public array $rows = [];
            protected function fetchTasks(array $projectIds, int $now): array
            {
                return $this->rows = parent::fetchTasks($projectIds, $now);
            }
        };
        $short = $builder->build(1, $board, [], $this->now);
        $ids = array_map('intval', array_column($builder->rows, 'id'));
        sort($ids);
        $this->assertSame($kept, $ids);
        $this->assertArrayNotHasKey('description', $builder->rows[0], 'Descriptions are the bulk of a board and Pip never reads them.');

        $this->container['pipTasks'] = $everything;
        $this->assertSame((new SnapshotBuilder($this->container))->build(1, $board, [], $this->now), $short);
        $this->assertSame(1, $short['values']['board.current.finishes_7d']);
        $this->assertSame('open and old', $short['ui_context']['stale_target']['title']);
    }
}
