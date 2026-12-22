<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Subscriber;

use Kanboard\Core\Base;
use Kanboard\Event\GenericEvent;
use Kanboard\Model\CommentModel;
use Kanboard\Model\SubtaskModel;
use Kanboard\Model\TaskModel;
use Kanboard\Plugin\Agents\Model\AgentTable;
use Kanboard\Plugin\Pip\Model\PetStore;
use Symfony\Component\EventDispatcher\EventSubscriberInterface;

final class BoardEventSubscriber extends Base implements EventSubscriberInterface
{
    private const TYPES = [
        TaskModel::EVENT_CREATE => 'created',
        TaskModel::EVENT_MOVE_COLUMN => 'moved',
        TaskModel::EVENT_CLOSE => 'closed',
        TaskModel::EVENT_OPEN => 'reopened',
        SubtaskModel::EVENT_UPDATE => 'subtask',
        CommentModel::EVENT_CREATE => 'commented',
    ];

    public static function getSubscribedEvents(): array
    {
        return array_fill_keys(array_keys(self::TYPES), 'capture');
    }

    public function capture(GenericEvent $event, string $name): void
    {
        $now = time();
        $data = $event->getAll();
        $task = $data['task'] ?? [];
        $taskId = (int) $event->getTaskId();
        $project = (int) $event->getProjectId();
        $actor = (int) $this->userSession->getId();
        if ($taskId <= 0 || $project <= 0) {
            return;
        }
        $type = self::TYPES[$name];
        $store = new PetStore($this->container);
        $roster = $this->container['pipAgentTable'] ?? (class_exists(AgentTable::class) ? new AgentTable($this->container) : null);
        $agent = null;
        if ($actor && $roster !== null) {
            try {
                $agent = $roster->getByAgent($actor);
            } catch (\Throwable) {
                $agent = null;
            }
        }
        $participant = (int) ($agent['owner_user_id'] ?? $actor);
        $assignee = (int) ($task['owner_id'] ?? 0);
        $assigneeAgent = null;
        if ($assignee && $assignee !== $actor && $roster !== null) {
            try {
                $assigneeAgent = $roster->getByAgent($assignee);
            } catch (\Throwable) {
                $assigneeAgent = null;
            }
        }
        $owner = $assignee && $assignee !== $actor
            ? (int) ($assigneeAgent['owner_user_id'] ?? $assignee) : $participant;
        $meta = ['assignee_id' => $assignee, 'agent' => $agent !== null, 'participant_id' => $participant];
        $subId = (int) ($data['subtask']['id'] ?? 0);
        $prior = null;
        $closed = $frozen = false;
        // Core update events carry the current subtask, often with an empty changes array.
        // Use the last observed transition, never infer a completion from a title edit.
        foreach ($store->eventsForTask($taskId) as $row) {
            $old = json_decode($row['meta_json'], true, 512, JSON_THROW_ON_ERROR);
            if (!empty($old['freeze_owner'])) {
                $owner = (int) $row['owner_id'];
                $frozen = true;
            }
            $kind = $row['event_type'];
            if ($kind === 'closed' || $kind === 'reopened') {
                $closed = $kind === 'closed';
            }
            if (($type === 'subtask' && ($old['subtask_id'] ?? null) === $subId)
                || ($type === 'moved' && $kind === 'moved')
                || (in_array($type, ['closed', 'reopened'], true) && in_array($kind, ['closed', 'reopened'], true))) {
                $prior = $row + ['meta' => $old];
            }
        }
        if ($owner <= 0) {
            return;
        }
        $identity = $prior['id'] ?? 0;
        if ($type === 'subtask') {
            $sub = $data['subtask'] ?? [];
            if (!$subId || $closed || (int) ($task['is_active'] ?? 0) !== TaskModel::STATUS_OPEN
                || !empty($data['auto']) || !empty($sub['auto'])
                || in_array($data['source'] ?? $sub['source'] ?? '', ['parent_close', 'auto'], true)) {
                return;
            }
            $status = (int) ($sub['status'] ?? -1);
            $previous = $prior['meta']['status'] ?? $data['old_status'] ?? $data['changes']['status'] ?? null;
            if ($previous !== null && (int) $previous === $status) {
                return;
            }
            $type = match ($status) {
                SubtaskModel::STATUS_INPROGRESS => 'subtask_started',
                SubtaskModel::STATUS_DONE => in_array($previous, [0, 1, '0', '1'], true) ? 'subtask_done' : null,
                SubtaskModel::STATUS_TODO => 'subtask_reopened',
                default => null,
            };
            if (!$type) {
                return;
            }
            $meta += ['subtask_id' => $subId, 'status' => $status, 'explicit' => true];
            if ($type === 'subtask_done') {
                $meta['from'] = 'unfinished';
            }
            $identity = "$subId-$identity";
        } elseif ($type === 'created' || $type === 'moved') {
            $meta += $this->stages($project, $data);
            if ($type === 'moved' && ($prior['meta']['stage_to'] ?? null) === ($meta['stage_to'] ?? null)) {
                return;
            }
        } elseif ($type === 'commented') {
            $identity = (int) ($data['comment']['id'] ?? 0);
            if (!$identity) {
                return;
            }
        } elseif (($prior['event_type'] ?? null) === $type) {
            return;
        }

        if (!$frozen && (!empty($meta['active']) || $type === 'subtask_started')) {
            $meta['freeze_owner'] = true;
        }
        $channel = isset($this->container['mcpServerTokenScope']) ? 'mcp'
            : (basename($_SERVER['SCRIPT_NAME'] ?? '') === 'jsonrpc.php' ? 'api' : 'web');
        $store->recordEvent([
            'owner_id' => $owner, 'actor_id' => $actor, 'project_id' => $project, 'task_id' => $taskId,
            'event_type' => $type, 'channel' => $channel, 'occurred_at' => $now,
            'source_ref' => "$type-$taskId-$identity", 'meta' => $meta,
        ]);
    }

    /** Snapshot board order at the event. The default WIP column immediately precedes Done. */
    private function stages(int $project, array $data): array
    {
        $columns = array_map('intval', array_column($this->columnModel->getAll($project), 'id'));
        $to = array_search((int) ($data['dst_column_id'] ?? $data['task']['column_id'] ?? 0), $columns, true);
        $from = array_search((int) ($data['src_column_id'] ?? 0), $columns, true);
        if ($to === false) {
            return [];
        }
        $meta = ['active' => $to > 0 && $to === count($columns) - 2, 'rank' => $to];
        return $from === false ? $meta + ['stage' => "column-$to"] : $meta + [
            'stage_from' => "column-$from", 'stage_to' => "column-$to", 'from_rank' => $from,
        ];
    }
}
