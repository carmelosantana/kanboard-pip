<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Model;

use InvalidArgumentException;
use Kanboard\Core\Base;
use PDO;
use PDOException;
use PDOStatement;

final class PetStore extends Base
{
    private const PROFILE_FIELDS = [
        'character_id', 'brain_json', 'baseline_millionths', 'lifetime_xp', 'level',
        'momentum', 'streak_days', 'tidy_streak', 'best_streak', 'work_days_mask',
        'streak_cue_json', 'verified_ships', 'positive_days', 'independent_ships',
        'tidy_days', 'settings_json', 'last_settled_day', 'updated_at',
    ];

    private function query(string $sql, array $params): PDOStatement
    {
        $statement = $this->db->getConnection()->prepare($sql);
        foreach (array_values($params) as $i => $value) {
            $type = match (true) {
                is_int($value), is_bool($value) => PDO::PARAM_INT,
                $value === null => PDO::PARAM_NULL,
                default => PDO::PARAM_STR,
            };
            // PDO has no float type. Preserve the full momentum for the next day.
            $statement->bindValue($i + 1, is_float($value) ? json_encode($value, JSON_THROW_ON_ERROR) : $value, $type);
        }
        $statement->execute();
        return $statement;
    }

    /** Only internal column lists enter SQL. A concurrent duplicate is a no-op. */
    private function insert(string $table, array $columns, array $values): bool
    {
        $row = array_intersect_key($values, array_flip($columns));
        $names = implode(', ', array_keys($row));
        $slots = implode(', ', array_fill(0, count($row), '?'));
        $pdo = $this->db->getConnection();
        // PostgreSQL aborts the surrounding transaction on a constraint violation.
        $guard = $pdo->inTransaction() && $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'pgsql';
        if ($guard) {
            $pdo->exec('SAVEPOINT pip_insert');
        }
        try {
            $this->query("INSERT INTO $table ($names) VALUES ($slots)", $row);
            return true;
        } catch (PDOException $e) {
            if ($guard) {
                $pdo->exec('ROLLBACK TO SAVEPOINT pip_insert');
            }
            if ($e->getCode() === '23505' || ($e->errorInfo[1] ?? null) === 1062
                || str_contains($e->getMessage(), 'UNIQUE constraint failed')) {
                return false;
            }
            throw $e;
        } finally {
            if ($guard) {
                $pdo->exec('RELEASE SAVEPOINT pip_insert');
            }
        }
    }

    public function findProfile(int $userId): array
    {
        $sql = 'SELECT * FROM pip_profiles WHERE user_id = ?';
        $profile = $this->query($sql, [$userId])->fetch(PDO::FETCH_ASSOC);
        if (is_array($profile)) {
            return $profile;
        }
        return [
            'user_id' => $userId,
            'character_id' => 'pip',
            'brain_json' => '{}',
            'revision' => 0,
            'baseline_millionths' => 0,
            'lifetime_xp' => 0,
            'level' => 1,
            'momentum' => 50.0,
            'streak_days' => 0,
            'tidy_streak' => 0,
            'best_streak' => 0,
            'work_days_mask' => 62,
            'streak_cue_json' => '{}',
            'verified_ships' => 0,
            'positive_days' => 0,
            'independent_ships' => 0,
            'tidy_days' => 0,
            'settings_json' => '{}',
            'last_settled_day' => '',
            'updated_at' => 0,
        ];
    }

    public function getOrCreateProfile(int $userId): array
    {
        $sql = 'SELECT * FROM pip_profiles WHERE user_id = ?';
        $profile = $this->query($sql, [$userId])->fetch(PDO::FETCH_ASSOC);
        if (!$profile) {
            $this->insert('pip_profiles', ['user_id', ...self::PROFILE_FIELDS], [
                'user_id' => $userId, 'brain_json' => '{}', 'streak_cue_json' => '{}',
                'settings_json' => '{}', 'updated_at' => time(),
            ]);
            $profile = $this->query($sql, [$userId])->fetch(PDO::FETCH_ASSOC);
        }
        return $profile;
    }

    public function saveProfile(int $userId, array $fields): int
    {
        if (array_diff(array_keys($fields), self::PROFILE_FIELDS)) {
            throw new InvalidArgumentException('Unknown or read-only profile field');
        }
        $current = $this->getOrCreateProfile($userId);
        $changed = false;
        foreach ($fields as $key => $val) {
            if ($key === 'updated_at') {
                continue;
            }
            if ((string) ($current[$key] ?? '') !== (string) $val) {
                $changed = true;
                break;
            }
        }
        if (!$changed) {
            return (int) $current['revision'];
        }
        $fields += ['updated_at' => time()];
        $set = implode(' = ?, ', array_keys($fields)).' = ?';
        $sql = "UPDATE pip_profiles SET $set, revision = revision + 1 WHERE user_id = ?";
        $params = [...array_values($fields), $userId];
        $this->query($sql, $params);
        return (int) $this->query('SELECT revision FROM pip_profiles WHERE user_id = ?', [$userId])->fetchColumn();
    }

    public function getRuleOverride(int $userId): ?array
    {
        $json = $this->query('SELECT rules_json FROM pip_rule_overrides WHERE user_id = ?', [$userId])->fetchColumn();
        return $json === false ? null : json_decode($json, true, 512, JSON_THROW_ON_ERROR);
    }

    public function saveRuleOverride(int $userId, array $override): void
    {
        $row = ['rules_json' => json_encode($override, JSON_THROW_ON_ERROR), 'updated_at' => time(), 'user_id' => $userId];
        $sql = 'UPDATE pip_rule_overrides SET rules_json = ?, updated_at = ? WHERE user_id = ?';
        if (!$this->query($sql, $row)->rowCount() && !$this->insert('pip_rule_overrides', array_keys($row), $row)) {
            $this->query($sql, $row);
        }
    }

    public function clearRuleOverride(int $userId): void
    {
        $this->query('DELETE FROM pip_rule_overrides WHERE user_id = ?', [$userId]);
    }

    public function recordEvent(array $event): bool
    {
        $event['meta_json'] ??= json_encode($event['meta'] ?? [], JSON_THROW_ON_ERROR);
        return $this->insert('pip_events', [
            'owner_id', 'task_id', 'project_id', 'event_type', 'actor_id', 'channel',
            'source_ref', 'meta_json', 'occurred_at',
        ], $event);
    }

    /** Half-open UTC interval, stable order even for events in the same second. */
    public function eventsForOwner(int $userId, int $since, int $until): array
    {
        return $this->query('SELECT * FROM pip_events WHERE owner_id = ? AND occurred_at >= ?
            AND occurred_at < ? ORDER BY occurred_at, id', [$userId, $since, $until])->fetchAll(PDO::FETCH_ASSOC);
    }

    public function eventsForTask(int $taskId): array
    {
        return $this->query('SELECT * FROM pip_events WHERE task_id = ? ORDER BY occurred_at, id',
            [$taskId])->fetchAll(PDO::FETCH_ASSOC);
    }

    public function isTaskAwarded(int $taskId): bool
    {
        return (bool) $this->query('SELECT 1 FROM pip_task_awards WHERE task_id = ?', [$taskId])->fetchColumn();
    }

    public function isArtifactUsed(string $artifactRef): bool
    {
        return (bool) $this->query('SELECT 1 FROM pip_task_awards WHERE artifact_ref = ?', [$artifactRef])->fetchColumn();
    }

    public function recordTaskAward(array $award): bool
    {
        return $this->insert('pip_task_awards', [
            'task_id', 'owner_id', 'settled_day', 'weight_millionths', 'ranked_weight_millionths',
            'assisted', 'artifact_ref', 'created_at',
        ], $award);
    }

    public function recordDailyLedger(array $row): bool
    {
        return $this->insert('pip_daily_ledger', [
            'owner_id', 'utc_day', 'arrivals', 'verified_count', 'weight_millionths',
            'ranked_weight_millionths', 'xp_awarded', 'ranked_xp', 'momentum', 'baseline_millionths',
            'assisted', 'streak_days', 'tidy_streak', 'lanparty_run_ref', 'lanparty_synced', 'settled_at',
        ], $row);
    }

    public function dailyHistory(int $userId, int $limit = 30): array
    {
        return $this->query('SELECT * FROM pip_daily_ledger WHERE owner_id = ? ORDER BY utc_day DESC LIMIT ?',
            [$userId, max(0, $limit)])->fetchAll(PDO::FETCH_ASSOC);
    }

    public function pendingLanPartyRuns(int $limit = 50): array
    {
        return $this->query("SELECT * FROM pip_daily_ledger WHERE lanparty_synced = 0
            AND ranked_xp > 0 AND lanparty_run_ref <> '' ORDER BY id LIMIT ?", [max(0, $limit)])->fetchAll(PDO::FETCH_ASSOC);
    }

    public function markLanPartySynced(int $ledgerId): void
    {
        $this->query('UPDATE pip_daily_ledger SET lanparty_synced = 1 WHERE id = ?', [$ledgerId]);
    }

    public function recordAgentInteraction(int $ownerId, int $agentId, string $action, int $now): bool
    {
        return $this->query('INSERT INTO pip_agent_interactions (owner_id, agent_id, action, occurred_at)
            VALUES (?, ?, ?, ?)', [$ownerId, $agentId, $action, $now])->rowCount() === 1;
    }

    public function agentInteractionCountSince(int $ownerId, int $agentId, int $since): int
    {
        return (int) $this->query('SELECT COUNT(*) FROM pip_agent_interactions
            WHERE owner_id = ? AND agent_id = ? AND occurred_at >= ?', [$ownerId, $agentId, $since])->fetchColumn();
    }

    /**
     * Atomically check hourly/daily caps and record one agent gesture.
     * Locks the owner profile first without a prior SELECT and uses FOR UPDATE
     * on MySQL/PostgreSQL so REPEATABLE READ snapshots cannot hide committed inserts.
     */
    public function tryRecordAgentInteraction(
        int $ownerId,
        int $agentId,
        string $action,
        int $now,
        int $maxPerHour,
        int $maxPerDay
    ): bool {
        $pdo = $this->db->getConnection();
        $driver = (string) $pdo->getAttribute(PDO::ATTR_DRIVER_NAME);
        $ownTx = !$pdo->inTransaction();
        if ($ownTx) {
            $pdo->beginTransaction();
        }
        try {
            $this->lockProfile($ownerId);
            $daySince = $now - 86400;
            $hourSince = $now - 3600;
            $lockClause = ($driver === 'mysql' || $driver === 'pgsql') ? ' FOR UPDATE' : '';
            $rows = $this->query(
                'SELECT occurred_at FROM pip_agent_interactions WHERE owner_id = ? AND agent_id = ? AND occurred_at >= ?'.$lockClause,
                [$ownerId, $agentId, $daySince]
            )->fetchAll(PDO::FETCH_COLUMN);
            $dayCount = count($rows);
            $hourCount = 0;
            foreach ($rows as $ts) {
                if ((int) $ts >= $hourSince) {
                    ++$hourCount;
                }
            }
            if ($hourCount >= $maxPerHour || $dayCount >= $maxPerDay) {
                if ($ownTx) {
                    $pdo->rollBack();
                }
                return false;
            }
            $recorded = $this->recordAgentInteraction($ownerId, $agentId, $action, $now);
            if ($ownTx) {
                $pdo->commit();
            }
            return $recorded;
        } catch (\Throwable $e) {
            if ($ownTx && $pdo->inTransaction()) {
                $pdo->rollBack();
            }
            throw $e;
        }
    }

    public function agentInteractionsToday(int $ownerId, int $utcDayStart): int
    {
        return (int) $this->query('SELECT COUNT(*) FROM pip_agent_interactions
            WHERE owner_id = ? AND occurred_at >= ? AND occurred_at < ?',
            [$ownerId, $utcDayStart, $utcDayStart + 86400])->fetchColumn();
    }

    public function firstEventTime(int $userId): ?int
    {
        $value = $this->query('SELECT MIN(occurred_at) FROM pip_events WHERE owner_id = ?', [$userId])->fetchColumn();
        return $value === null ? null : (int) $value;
    }

    /** Serialize day advancement or rate-limit checks before any snapshot-creating SELECT. */
    public function lockProfile(int $userId): array
    {
        $pdo = $this->db->getConnection();
        $driver = (string) $pdo->getAttribute(PDO::ATTR_DRIVER_NAME);
        $updated = $this->query('UPDATE pip_profiles SET revision = revision WHERE user_id = ?', [$userId])->rowCount();
        if ($updated === 0) {
            $this->insert('pip_profiles', ['user_id', ...self::PROFILE_FIELDS], [
                'user_id' => $userId, 'brain_json' => '{}', 'streak_cue_json' => '{}',
                'settings_json' => '{}', 'updated_at' => time(),
            ]);
            $this->query('UPDATE pip_profiles SET revision = revision WHERE user_id = ?', [$userId]);
        }
        $lockClause = ($driver === 'mysql' || $driver === 'pgsql') ? ' FOR UPDATE' : '';
        return $this->query('SELECT * FROM pip_profiles WHERE user_id = ?'.$lockClause, [$userId])->fetch(PDO::FETCH_ASSOC);
    }

    /** Return possible starts still open just before the UTC boundary, including later reopens. */
    public function openStarts(int $owner, int $through, int $end): array
    {
        return $this->query("SELECT e.task_id, e.event_type, e.meta_json FROM pip_events e
            WHERE e.owner_id = ? AND e.occurred_at <= ?
            AND e.event_type IN ('created', 'moved', 'subtask_started')
            AND COALESCE((SELECT s.event_type FROM pip_events s WHERE s.task_id = e.task_id
                AND s.occurred_at < ? AND s.event_type IN ('closed', 'reopened')
                ORDER BY s.occurred_at DESC, s.id DESC LIMIT 1), '') <> 'closed'",
            [$owner, $through, $end])->fetchAll(PDO::FETCH_ASSOC);
    }

    public function dueOwners(int $end): array
    {
        return $this->query("SELECT user_id FROM pip_profiles
            WHERE (last_settled_day <> '' AND last_settled_day < ?)
               OR (last_settled_day = '' AND updated_at > 0 AND updated_at < ?)
            UNION
            SELECT e.owner_id FROM pip_events e LEFT JOIN pip_profiles p ON p.user_id = e.owner_id
            WHERE e.owner_id > 0 AND e.occurred_at < ? AND (p.user_id IS NULL OR p.last_settled_day = '')
            ORDER BY user_id", [gmdate('Y-m-d', $end - 1), $end, $end])->fetchAll(PDO::FETCH_COLUMN);
    }

    /** Fetch complete histories across reassignments for this day's uncredited closes. */
    public function closingHistories(int $owner, int $start, int $end, int $cutoff): array
    {
        $statement = $this->query("SELECT e.* FROM pip_events e
            JOIN (SELECT DISTINCT task_id FROM pip_events
                WHERE owner_id = ? AND event_type = 'closed' AND occurred_at >= ? AND occurred_at < ?
            ) c ON c.task_id = e.task_id
            LEFT JOIN pip_task_awards a ON a.task_id = e.task_id
            WHERE a.task_id IS NULL AND e.occurred_at <= ? AND e.event_type <> 'commented'
            ORDER BY e.occurred_at, e.id", [$owner, $start, $end, $cutoff]);
        $histories = [];
        while ($row = $statement->fetch(PDO::FETCH_ASSOC)) {
            $histories[(int) $row['task_id']][] = $row;
        }
        return $histories;
    }
}
