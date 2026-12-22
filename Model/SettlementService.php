<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Model;

use Kanboard\Core\Base;
use RuntimeException;
use Throwable;

final class SettlementService extends Base
{
    private const DAY = 86400;
    private const GRACE = 900;

    /** Return only the ledger rows committed by this invocation, oldest first. */
    public function settleOwner(int $userId, ?int $now = null): array
    {
        return $this->catchUp($userId, $now ?? time(), PHP_INT_MAX);
    }

    public function sweep(int $deadline, string $trigger = 'manual'): array
    {
        $store = new PetStore($this->container);
        $now = time();
        if ($now >= $deadline) {
            return ['status' => 'more', 'summary' => 'No time left for settlement'];
        }
        $end = intdiv($now - self::GRACE, self::DAY) * self::DAY;
        $settled = $synced = 0;
        $more = false;
        foreach ($store->dueOwners($end) as $owner) {
            $settled += count($this->catchUp((int) $owner, $now, $deadline));
            if (time() >= $deadline) {
                $more = true;
                break;
            }
        }
        // LAN Party owns its own transaction. Never send a run before the daily commit.
        if (isset($this->container['lanpartyScores'])) {
            foreach ($store->pendingLanPartyRuns(51) as $row) {
                if (time() >= $deadline || $synced >= 50) {
                    $more = true;
                    break;
                }
                try {
                    $this->container['lanpartyScores']->record('pip', (int) $row['owner_id'], (int) $row['ranked_xp'], [
                        'mode' => 'daily', 'season' => 'pet-1', 'run_ref' => $row['lanparty_run_ref'],
                        'finished_at' => strtotime($row['utc_day'].' 23:59:59 UTC'), 'bots' => (bool) $row['assisted'],
                    ]);
                } catch (\InvalidArgumentException $e) {
                    // Permanent validation rejection: park row so newer runs are never starved.
                    $store->markLanPartySynced((int) $row['id']);
                    continue;
                } catch (Throwable $e) {
                    if (str_contains(get_class($e), 'ScoreRejected')) {
                        $store->markLanPartySynced((int) $row['id']);
                        continue;
                    }
                    $more = true;
                    continue;
                }
                $store->markLanPartySynced((int) $row['id']);
                ++$synced;
            }
        }
        return ['status' => $more ? 'more' : 'done', 'summary' => "$settled days settled, $synced scores mirrored"];
    }

    private function catchUp(int $userId, int $now, int $deadline): array
    {
        $store = new PetStore($this->container);
        $pdo = $this->db->getConnection();
        $profile = $store->getOrCreateProfile($userId);
        $start = $profile['last_settled_day'] === ''
            ? intdiv($store->firstEventTime($userId) ?? (int) $profile['updated_at'], self::DAY) * self::DAY
            : strtotime($profile['last_settled_day'].' UTC') + self::DAY;
        $rows = [];
        for (; $start + self::DAY + self::GRACE <= $now && time() < $deadline; $start += self::DAY) {
            $day = gmdate('Y-m-d', $start);
            $pdo->beginTransaction();
            try {
                $profile = $store->lockProfile($userId);
                if ($profile['last_settled_day'] >= $day) {
                    $pdo->rollBack();
                    continue;
                }
                $row = $this->settleDay($store, $profile, $start, $now);
                if (!$store->recordDailyLedger($row)) {
                    throw new RuntimeException('Daily ledger and profile cursor disagree');
                }
                $pdo->commit();
                $rows[] = $row;
            } catch (Throwable $e) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $e;
            }
        }
        return $rows;
    }

    private function settleDay(PetStore $store, array $profile, int $start, int $now): array
    {
        $owner = (int) $profile['user_id'];
        $day = gmdate('Y-m-d', $start);
        $end = $start + self::DAY;
        $arrivals = [];
        foreach ($store->eventsForOwner($owner, $start, $end) as $row) {
            if ($row['event_type'] === 'created') {
                $meta = json_decode($row['meta_json'], true, 512, JSON_THROW_ON_ERROR);
                if ($this->participated($row, $meta, $owner)) {
                    $arrivals[$row['task_id']] = true;
                }
            }
        }
        $arrivals = count($arrivals);
        $tasks = $this->evaluate($store, $owner, $start, $end);
        $weight = $ranked = $verified = $independent = 0;
        $assisted = false;
        foreach ($tasks as $taskId => $task) {
            if ($task['owner'] !== $owner || $task['close_time'] < $start || $task['close_time'] >= $end || !$task['w']) {
                continue;
            }
            $units = LedgerMath::toMillionths($task['w']);
            $rank = LedgerMath::toMillionths($task['ranked']);
            if (!$store->recordTaskAward([
                'task_id' => $taskId, 'owner_id' => $owner, 'settled_day' => $day,
                'weight_millionths' => $units, 'ranked_weight_millionths' => $rank,
                'assisted' => (int) $task['bots'], 'artifact_ref' => $rank ? $task['artifact'] : null,
                'created_at' => $now,
            ])) {
                continue;
            }
            $weight += $units;
            $ranked += $rank;
            ++$verified;
            $independent += $task['D'];
            $assisted = $assisted || $task['bots'];
        }
        $profile['baseline_millionths'] = (int) $profile['baseline_millionths'] ?: null;
        $profile['verified_days'] = (int) $profile['positive_days'];
        $scheduled = (bool) ((int) $profile['work_days_mask'] & (1 << (int) gmdate('w', $start)));
        $aged = [];
        foreach ($store->openStarts($owner, $end - 7 * self::DAY, $end) as $row) {
            $meta = json_decode($row['meta_json'], true, 512, JSON_THROW_ON_ERROR);
            if ($row['event_type'] === 'subtask_started' || !empty($meta['active'])
                || in_array($meta['stage_to'] ?? $meta['stage'] ?? null, ['doing', 'in_progress'], true)) {
                $aged[$row['task_id']] = true;
            }
        }
        $result = LedgerMath::settleDay($profile, [
            'Z' => count($aged),
            'X' => LedgerMath::fromMillionths($weight), 'V' => $verified, 'A' => $arrivals,
            'scheduled' => $scheduled, 'independent_ships' => $independent,
        ]);
        $state = $result['state'];
        // Divide integer millionths before flooring to avoid losing XP at exact boundaries.
        $baseline = $profile['baseline_millionths'] ?? $weight;
        $xp = $weight > 0 ? intdiv(100 * $weight, $weight + $baseline) : 0;
        $lifetime = (int) $profile['lifetime_xp'] + $xp;
        $progress = [
            'momentum' => $state['momentum'], 'baseline_millionths' => $state['baseline_millionths'] ?? 0,
            'streak_days' => $state['streak_days'], 'tidy_streak' => $state['tidy_streak'],
        ];
        $cue = json_decode($profile['streak_cue_json'], true, 512, JSON_THROW_ON_ERROR);
        static $streaks;
        $streaks ??= RuleLoader::load(null, false)['streaks'];
        $cueBase = ['utc_day' => $day, 'revision' => (int) $profile['revision'] + 1, 'duration_s' => $streaks['reset_cue_s']];
        if ($result['loss_coalesced']) {
            $cue = [
                'thought' => 'streak_lost_sigh',
                'streak_lost' => $result['streak_lost'] || !empty($cue['streak_lost']),
                'tidy_lost' => $result['tidy_lost'] || !empty($cue['tidy_lost']),
            ] + $cueBase;
        } elseif ($scheduled && ($cue['thought'] ?? null) !== 'streak_lost_sigh'
            && array_intersect([$state['streak_days'], $state['tidy_streak']], $streaks['milestones'])) {
            $cue = ['thought' => 'streak_milestone'] + $cueBase;
        }
        $store->saveProfile($owner, $progress + [
            'streak_cue_json' => json_encode((object) $cue, JSON_THROW_ON_ERROR),
            'last_settled_day' => $day, 'updated_at' => $now, 'level' => LedgerMath::levelFor($lifetime),
            'lifetime_xp' => $lifetime, 'best_streak' => max($state['streak_days'], (int) $profile['best_streak']),
            'verified_ships' => $state['verified_ships'], 'positive_days' => $state['verified_days'],
            'independent_ships' => $state['independent_ships'], 'tidy_days' => $state['tidy_days'],
        ]);
        // Calibration uses prior positive days. Keep private F*S credit off the ranked board.
        $rankedXp = $profile['positive_days'] >= 7 && $ranked > 0
            ? intdiv(100 * $ranked, $ranked + $baseline) : 0;
        return $progress + [
            'ranked_xp' => $rankedXp,
            'lanparty_run_ref' => $rankedXp ? LedgerMath::generateRunRef('pip', $owner, $day, 'daily', 'pet-1') : '',
            'owner_id' => $owner, 'utc_day' => $day, 'arrivals' => $arrivals, 'verified_count' => $verified,
            'weight_millionths' => $weight, 'ranked_weight_millionths' => $ranked, 'xp_awarded' => $xp,
            'assisted' => (int) $assisted, 'settled_at' => $now,
        ];
    }

    private function participated(array $row, array $meta, int $owner): bool
    {
        $actor = (int) $row['actor_id'];
        return $actor > 0 && ($actor === $owner || (!empty($meta['agent']) && (int) ($meta['participant_id'] ?? $row['owner_id']) === $owner));
    }

    private function evaluate(PetStore $store, int $owner, int $start, int $end): array
    {
        $cutoff = $end + self::GRACE;
        $events = [];
        $consumed = [];
        $rank = ['backlog' => 0, 'ready' => 1, 'doing' => 2, 'done' => 3];
        $active = ['doing', 'in_progress'];
        foreach ($store->closingHistories($owner, $start, $end, $cutoff) as $id => $rows) {
            $timeline = [];
            $project = null;
            $participated = $eligible = false;
            foreach ($rows as $row) {
                $meta = json_decode($row['meta_json'], true, 512, JSON_THROW_ON_ERROR);
                $kind = $row['event_type'];
                if (in_array($kind, ['created', 'moved', 'subtask_started', 'subtask_done', 'closed'], true)) {
                    $participated = $participated || $this->participated($row, $meta, $owner);
                }
                if ($kind === 'closed') {
                    $project = (int) $row['project_id'];
                    $eligible = $participated && $row['occurred_at'] < $end && (int) $row['owner_id'] === $owner;
                } elseif ($kind === 'reopened') {
                    // A later event ID cancels a close even in the same second.
                    $eligible = false;
                }
                if (!empty($meta['artifact_id']) && $store->isArtifactUsed($meta['artifact_id'])) {
                    $consumed[] = $meta['artifact_id'];
                }
                // A board can be reordered. Use each event's captured rank and active flag.
                $destination = $kind === 'moved' ? 'stage_to' : 'stage';
                if (isset($meta['rank'], $meta[$destination])) {
                    $meta[$destination] = 'to-'.$row['id'];
                    $rank[$meta[$destination]] = (int) $meta['rank'];
                    if (!empty($meta['active'])) {
                        $active[] = $meta[$destination];
                    }
                }
                if (isset($meta['from_rank'], $meta['stage_from'])) {
                    $meta['stage_from'] = 'from-'.$row['id'];
                    $rank[$meta['stage_from']] = (int) $meta['from_rank'];
                }
                $timeline[] = [
                    'id' => sprintf('%020d', $row['id']), 'type' => $row['event_type'], 'ts' => (int) $row['occurred_at'],
                    'project_id' => (int) $row['project_id'],
                    'task_id' => $id, 'owner_id' => (int) $row['owner_id'], 'actor_id' => (int) $row['actor_id'],
                    'channel' => $row['channel'] === 'api' ? 'jsonrpc' : $row['channel'],
                ] + $meta;
            }
            if ($eligible) {
                foreach ($timeline as $event) {
                    if ($event['project_id'] === $project || !in_array($event['type'], ['pr_merged_verified', 'human_signoff'], true)) {
                        $events[] = $event;
                    }
                }
            }
        }
        return EvidenceEvaluator::evaluate($events, [
            'consumed_artifacts' => $consumed,
            'stage_rank' => $rank, 'active_stages' => $active, 'settlement_time' => $cutoff,
        ])['tasks'];
    }
}
