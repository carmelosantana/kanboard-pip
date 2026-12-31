<?php
declare(strict_types=1);
namespace Kanboard\Plugin\Pip\Model;

use Kanboard\Core\Base;

/** Builds the flat rules-v1 fact map + ui_context, scoped fail-closed by permissions and Veil. */
class SnapshotBuilder extends Base
{
    protected EcosystemAdapter $adapter;
    public function __construct($container = null, ?EcosystemAdapter $adapter = null) {
        parent::__construct($container);
        $this->adapter = $adapter ?? new EcosystemAdapter($container);
    }

    /** What aggregate() and staleTarget() read of a card. Descriptions are the bulk of a board and stay out. */
    private const TASK_COLUMNS = ['id', 'project_id', 'title', 'is_active', 'date_due', 'priority', 'date_started', 'owner_id', 'date_moved', 'date_creation', 'column_id', 'date_completed'];

    /** Open cards, and those made or finished in the last week: closed cards count for nothing else. */
    protected function fetchTasks(array $projectIds, int $now): array {
        if ($projectIds === []) return [];
        try {
            if (isset($this->container['pipTasks']) && is_array($this->container['pipTasks'])) {
                return array_values(array_filter($this->container['pipTasks'], fn($t) => is_array($t) && in_array((int)($t['project_id'] ?? 0), $projectIds, true)));
            }
            $since = $now - 7 * 86400;
            $rows = $this->db->table('tasks')->columns(...self::TASK_COLUMNS)->in('project_id', $projectIds)
                ->beginOr()->eq('is_active', 1)->gte('date_completed', $since)->gte('date_creation', $since)->closeOr()
                ->findAll();
            return is_array($rows) ? $rows : [];
        } catch (\Throwable) { return []; }
    }

    protected function loadProfile(int $userId): array {
        try {
            $s = $this->container['pipProfileStore'] ?? null;
            if (is_array($s) || $s instanceof \ArrayObject) return (array) $s;
            if (is_object($s) && method_exists($s, 'get')) { $r = $s->get($userId); return is_array($r) ? $r : []; }
            $pipStore = $this->container['pipStore'] ?? null;
            if (is_object($pipStore) && (method_exists($pipStore, 'findProfile') || method_exists($pipStore, 'getOrCreateProfile'))) {
                $row = method_exists($pipStore, 'findProfile')
                    ? $pipStore->findProfile($userId)
                    : $pipStore->getOrCreateProfile($userId);
                if (is_array($row)) {
                    $row['momentum_score'] = $row['momentum'] ?? 50.0;
                    $row['verified_days'] = $row['positive_days'] ?? 0;
                    if (!isset($row['stage'])) {
                        $xp = (int) ($row['lifetime_xp'] ?? 0);
                        $ships = (int) ($row['verified_ships'] ?? 0);
                        $days = (int) ($row['positive_days'] ?? 0);
                        $row['stage'] = ($xp >= 2500 && $ships >= 60 && $days >= 30) ? 'steward'
                            : (($xp >= 900 && $ships >= 20 && $days >= 10) ? 'builder'
                            : (($xp >= 200 && $ships >= 5 && $days >= 3) ? 'courier' : 'sprout'));
                    }
                    $settings = [];
                    if (is_string($row['settings_json'] ?? null)) {
                        try { $settings = json_decode($row['settings_json'], true, 8, JSON_THROW_ON_ERROR); } catch (\Throwable) { $settings = []; }
                    }
                    $row['state_nudges_enabled'] = is_array($settings) && array_key_exists('nudges_enabled', $settings)
                        ? (bool) $settings['nudges_enabled']
                        : true;
                    return $row;
                }
            }
            return [];
        } catch (\Throwable) { return []; }
    }

    protected function isAdminUser(int $userId): bool {
        try { return $this->userModel !== null && (bool) $this->userModel->isAdmin($userId); } catch (\Throwable) { return false; }
    }

    /** @return array{values: array<string,mixed>, ui_context: array} */
    public function build(int $userId, ?int $currentProjectId = null, array $clientTelemetry = [], ?int $now = null): array {
        $now ??= time();
        $veil = $this->adapter->veilStatus($userId);
        $veilUnknown = $veil['active'] === null;
        $safeCopy = $veil['active'] !== false;

        $accessible = [];
        if (!$veilUnknown) {
            try { $accessible = array_map('intval', (array) $this->projectPermissionModel->getActiveProjectIds($userId)); } catch (\Throwable) { $accessible = []; }
            $accessible = array_values(array_diff($accessible, $veil['hidden_project_ids']));
        }
        $deps = $veilUnknown ? ['blocked_count' => null, 'blocker_chains' => null, 'blocked_task_ids' => []] : $this->adapter->dependencies($accessible);
        $tasks = $veilUnknown ? [] : $this->fetchTasks($accessible, $now);
        $currentOk = $currentProjectId !== null && in_array($currentProjectId, $accessible, true);
        $global = $this->aggregate($tasks, $now, $deps['blocked_task_ids'] ?? []);
        $currentTasks = $currentOk ? array_values(array_filter($tasks, fn($t) => (int)$t['project_id'] === $currentProjectId)) : [];
        $current = $currentOk ? $this->aggregate($currentTasks, $now, $deps['blocked_task_ids'] ?? []) : null;

        $v = [];
        $putBoard = function (string $prefix, ?array $agg, int $count) use (&$v) {
            foreach (['open_tasks','backlog','ready','in_progress','overdue_count','due_today','due_week','high_priority_open','blocked_count','stale_count','moves_1h','arrivals_7d','departures_7d','starts_7d','wip_exits_7d','finishes_7d','overdue_ratio','blocked_ratio','stale_ratio','unassigned_ratio','column_skew','pressure','wip_limit_ratio','oldest_wip_days','net_inflow','pressure_rho','wip_rho','idle_hours'] as $k) {
                $v["board.$prefix.$k"] = $agg === null ? null : ($agg[$k] ?? null);
            }
            if ($prefix === 'global') $v['board.global.project_count'] = $count;
        };
        // Unknown Veil: withhold project-derived facts entirely (null), per fail-closed rule.
        $putBoard('global', $veilUnknown ? null : $global, count($accessible));
        $putBoard('current', $current, 0);
        foreach (['has_perch','has_blocked_target','has_stale_target','has_ship_target','timer_running'] as $k) $v["board.current.$k"] = $current === null ? null : ($current[$k] ?? null);
        $v['board.current.subtasks_done_ratio'] = $current === null ? null : ($current['subtasks_done_ratio'] ?? null);
        $v['board.current.ci_state'] = $current === null ? null : ($current['ci_state'] ?? null);

        $p = $this->loadProfile($userId);
        $num = fn(string $k, $d) => is_numeric($p[$k] ?? null) ? $p[$k] + 0 : $d;
        $v['momentum.xp_today'] = (int)$num('xp_today', 0); $v['momentum.score'] = (float)$num('momentum_score', $num('score', 50));
        foreach (['xp_baseline','weighted_units','closes_today','verified_today','excluded_today','pending_today','rapid_closes_2h','owner_arrivals_today','aged_7d','forward_moves_today','subtasks_done_today','verified_ratio','relief','aging'] as $k) $v["momentum.$k"] = isset($p[$k]) && is_numeric($p[$k]) ? $p[$k] + 0 : null;
        foreach (['burst_flag','spoof_recent','verified_ship_recent','anomaly'] as $k) $v["momentum.$k"] = (bool)($p[$k] ?? false);
        foreach (['active_window','work_met','tidy_met','at_risk','tidy_at_risk','lost_recent','tidy_lost_recent','milestone'] as $k) $v["streak.$k"] = (bool)($p[$k] ?? false);
        $v['streak.remaining_s'] = isset($p['remaining_s']) && is_numeric($p['remaining_s']) ? (int)$p['remaining_s'] : null;
        $v['streak.missed_windows'] = (int)$num('missed_windows', 0);
        $v['pet.streak_days'] = (int)$num('streak_days', 0); $v['pet.tidy_streak'] = (int)$num('tidy_streak', 0);
        $v['pet.lifetime_xp'] = (int)$num('lifetime_xp', 0);
        foreach (['verified_ships','verified_days','tidy_days','independent_ships'] as $k) $v["pet.$k"] = (int)$num($k, 0);
        $v['pet.level'] = max(1, (int)$num('level', LedgerMath::levelFor((int)$v['pet.lifetime_xp'])));
        foreach (['bond'=>0,'playful'=>.5,'diligent'=>.5,'sociable'=>.5,'curious'=>.5,'calm'=>.5,'brave'=>.5] as $k => $d) $v["pet.state.$k"] = isset($p["state_$k"]) && is_numeric($p["state_$k"]) ? LedgerMath::clampUnit((float)$p["state_$k"]) : $d;
        foreach (['mode_dwell_s','action_dwell_s','snooze_remaining_s','nudge_wait_s','switches_1h'] as $k) $v["pet.state.$k"] = (int)$num("state_$k", 0);
        foreach (['away','praised_recent','returned_recent','fed_recent','played_recent'] as $k) $v["pet.state.$k"] = (bool)($p["state_$k"] ?? false);
        $v['pet.state.nudges_enabled'] = array_key_exists('state_nudges_enabled', $p) ? (bool) $p['state_nudges_enabled'] : true;
        $stage = $p['stage'] ?? 'sprout';
        $v['pet.state.stage'] = in_array($stage, ['sprout','courier','builder','steward'], true) ? $stage : 'sprout';

        $bosun = $this->adapter->bosunSummary($userId, $now, $veilUnknown ? [] : $accessible, $veilUnknown);
        $v['bosun.enabled'] = $bosun['enabled']; $v['bosun.healthy'] = $bosun['healthy'];
        $v['bosun.has_draft_ready'] = $bosun['has_draft_ready']; $v['bosun.open_findings'] = $bosun['open_findings'];
        $v['bosun.oldest_overdue_days'] = $bosun['oldest_overdue_days'];

        $crew = $this->adapter->agentsAndCrew($userId, $accessible, $now);
        foreach (['enrolled','online_count','running_count','inbox_unacked','leases_live','wip_flags_count','moves_1h','closes_today','recent_shipped_parcels','ci_failures_today','mcp_calls_15m'] as $k) $v["agents.$k"] = $crew[$k] ?? null;
        foreach (['pet_sit_remaining','mcp_error_rate_1h'] as $k) $v["agents.$k"] = isset($crew[$k]) && is_numeric($crew[$k]) ? LedgerMath::clampUnit((float)$crew[$k]) : null;
        foreach (['parcel_recent','forward_recent','sparring'] as $k) $v["agents.$k"] = isset($crew[$k]) ? (bool)$crew[$k] : null;
        foreach (['stale','blocked','donesubs','merged','unverified','noowner','timemiss','ended','offboard','mismatch'] as $f) $v["agents.flag_$f"] = $crew["flag_$f"] ?? null;
        $admin = $this->isAdminUser($userId);
        $v['agents.token_activity_band'] = $admin ? ($crew['token_activity_band'] ?? null) : null;
        $v['agents.budget_warn95'] = $admin ? ($crew['budget_warn95'] ?? null) : null;

        $v['deps.blocked_count'] = $deps['blocked_count']; $v['deps.blocker_chains'] = $deps['blocker_chains'];
        $v['veil.active'] = $veil['active'];
        $v['timeblock.in_focus'] = $this->adapter->timeBlockFocus($userId, $now);
        $wx = $this->adapter->windowsillWeather($userId);
        $v['weather.condition'] = match ($wx['condition']) { 'sun', 'clear_night' => 'clear', 'cloud' => 'cloudy', 'rain' => 'rain', 'snow' => 'snow', 'storm' => 'storm', 'fog' => 'fog', null => null, default => 'other' };
        $v['weather.is_night'] = $wx['is_night']; $v['weather.temp_band'] = $wx['temp_band'];
        $cad = $this->adapter->cadenceStatus($userId, $now);
        $v['cadence.due_checkins'] = $cad['due_checkins']; $v['cadence.completed_today'] = $cad['completed_today'];

        $v['client.visibility'] = in_array($clientTelemetry['visibility'] ?? null, ['visible','hidden'], true) ? $clientTelemetry['visibility'] : null;
        foreach (['focused','user_activation','has_been_active','online_hint'] as $k) $v["client.$k"] = is_bool($clientTelemetry[$k] ?? null) ? $clientTelemetry[$k] : null;
        $v['client.input_idle_s'] = isset($clientTelemetry['input_idle_s']) && is_numeric($clientTelemetry['input_idle_s']) && $clientTelemetry['input_idle_s'] >= 0 ? $clientTelemetry['input_idle_s'] + 0 : null;
        $v['client.input_rate_ema'] = isset($clientTelemetry['input_rate_ema']) && is_numeric($clientTelemetry['input_rate_ema']) ? LedgerMath::clampUnit((float)$clientTelemetry['input_rate_ema']) : null;
        $v['client.event_loop_lag_ms'] = isset($clientTelemetry['event_loop_lag_ms']) && is_numeric($clientTelemetry['event_loop_lag_ms']) && $clientTelemetry['event_loop_lag_ms'] >= 0 ? $clientTelemetry['event_loop_lag_ms'] + 0 : null;
        $v['client.hardware_concurrency'] = isset($clientTelemetry['hardware_concurrency']) && is_int($clientTelemetry['hardware_concurrency']) ? $clientTelemetry['hardware_concurrency'] : null;
        $v['client.device_memory_gb'] = isset($clientTelemetry['device_memory_gb']) && is_numeric($clientTelemetry['device_memory_gb']) && $clientTelemetry['device_memory_gb'] >= 0 ? $clientTelemetry['device_memory_gb'] + 0 : null;
        $v['client.pressure_state'] = in_array($clientTelemetry['pressure_state'] ?? null, ['nominal','fair','serious','critical'], true) ? $clientTelemetry['pressure_state'] : null;
        $v['client.surface'] = in_array($clientTelemetry['surface'] ?? null, ['paper','ghost','collapsed','popout','video_pip','document_pip'], true) ? $clientTelemetry['surface'] : 'paper';
        $v['client.reduced_motion'] = is_bool($clientTelemetry['reduced_motion'] ?? null) ? $clientTelemetry['reduced_motion'] : false;

        $v['host.host_load_band'] = $admin && in_array($clientTelemetry['host_load_band'] ?? null, ['calm','busy','strained'], true) ? $clientTelemetry['host_load_band'] : null;
        try { $host = $admin ? ($this->container['pipHostMetrics'] ?? null) : null; } catch (\Throwable) { $host = null; }
        $v['host.load_per_core'] = is_array($host) && is_numeric($host['load_per_core'] ?? null) ? $host['load_per_core'] + 0 : null;
        $v['host.mcp_latency_p95_ms'] = is_array($host) && is_numeric($host['mcp_latency_p95_ms'] ?? null) ? $host['mcp_latency_p95_ms'] + 0 : null;

        // Kanboard sets the viewer's own timezone for the request; only settlement runs on UTC days.
        $hour = (int)date('G', $now); $wd = (int)date('N', $now);
        $v['time.hour'] = $hour; $v['time.weekday'] = $wd; $v['time.is_weekend'] = $wd >= 6;
        $v['time.is_night'] = $hour < 6 || $hour >= 22; $v['time.work_hours'] = $hour >= 9 && $hour < 17 && $wd < 6;
        $v['time.quiet_hours'] = $hour >= 22 || $hour < 7;
        foreach (['since_last_visit_s','since_feed_s','since_play_s'] as $k) $v["time.$k"] = isset($p[$k]) && is_numeric($p[$k]) ? $p[$k] + 0 : null;

        // ui_context: stripped whenever Veil is active or unknown.
        $stale = $this->staleTarget($currentTasks, $now);
        if ($stale['task_id'] === null) $stale = $this->staleTarget($tasks, $now);
        $top = $bosun['findings'][0] ?? null;
        $ui = [
            'stale_target' => $safeCopy ? ['task_id' => null, 'project_id' => null, 'title' => null, 'days_in_progress' => $stale['days'] ?? null]
                : ['task_id' => $stale['task_id'] ?? null, 'project_id' => $stale['project_id'] ?? null, 'title' => $stale['title'] ?? null, 'days_in_progress' => $stale['days'] ?? null],
            'bosun_top_finding' => $safeCopy ? ['finding_id' => null, 'watch_id' => null, 'task_id' => null, 'days_overdue' => $top ? round(($now - $top['due']) / 86400, 6) : null]
                : ['finding_id' => $top['finding_id'] ?? null, 'watch_id' => $top['watch_id'] ?? null, 'task_id' => $top['task_id'] ?? null, 'days_overdue' => $top ? round(($now - $top['due']) / 86400, 6) : null],
            'room' => $safeCopy || ($currentProjectId !== null && !$currentOk)
                ? null : $this->adapter->room($userId, $accessible, $currentProjectId ?? 0, $now),
            'safe_copy' => $safeCopy,
        ];
        return ['values' => $v, 'ui_context' => $ui];
    }

    private function staleTarget(array $tasks, int $now): array {
        $best = null;
        foreach ($tasks as $t) {
            if ((int)($t['is_active'] ?? 0) !== 1) continue;
            $start = (int)($t['date_started'] ?? 0); // a card nobody started is not in progress
            if ($start <= 0 || $now - $start < 3 * 86400) continue;
            $days = ($now - $start) / 86400;
            if ($best === null || $start < $best['start'] || ($start === $best['start'] && (int)$t['id'] < $best['task_id'])) {
                $best = ['task_id' => (int)$t['id'], 'project_id' => (int)$t['project_id'], 'title' => (string)($t['title'] ?? ''), 'days' => round($days, 6), 'start' => $start];
            }
        }
        return $best ?? ['task_id' => null, 'project_id' => null, 'title' => null, 'days' => null];
    }

    private function aggregate(array $tasks, int $now, array $blockedIds): array {
        $open = array_values(array_filter($tasks, fn($t) => (int)($t['is_active'] ?? 0) === 1));
        $n = count($open); $blockedSet = array_flip(array_map('intval', $blockedIds));
        $overdue = 0; $dueToday = 0; $dueWeek = 0; $high = 0; $blocked = 0; $stale = 0; $unassigned = 0; $inProg = 0;
        $dayStart = (int)(floor($now / 86400) * 86400); $oldestWip = null; $lastMove = 0; $cols = [];
        foreach ($open as $t) {
            $due = (int)($t['date_due'] ?? 0);
            if ($due > 0 && $due < $now) $overdue++;
            if ($due >= $dayStart && $due < $dayStart + 86400) $dueToday++;
            if ($due >= $now && $due < $now + 7 * 86400) $dueWeek++;
            if ((int)($t['priority'] ?? 0) >= 2) $high++;
            if (isset($blockedSet[(int)$t['id']])) $blocked++;
            $started = (int)($t['date_started'] ?? 0);
            if ($started > 0) { $inProg++; $age = ($now - $started) / 86400; $oldestWip = $oldestWip === null ? $age : max($oldestWip, $age); if ($now - $started >= 3 * 86400) $stale++; }
            if ((int)($t['owner_id'] ?? 0) <= 0) $unassigned++;
            $lastMove = max($lastMove, (int)($t['date_moved'] ?? 0), $started, (int)($t['date_creation'] ?? 0));
            $cols[(int)($t['column_id'] ?? 0)] = ($cols[(int)($t['column_id'] ?? 0)] ?? 0) + 1;
        }
        $ratio = fn(int $a) => $n === 0 ? null : round($a / $n, 6);
        $finished7 = 0; $arrivals7 = 0;
        foreach ($tasks as $t) {
            if ((int)($t['date_completed'] ?? 0) >= $now - 7 * 86400 && (int)($t['date_completed'] ?? 0) > 0) $finished7++;
            if ((int)($t['date_creation'] ?? 0) >= $now - 7 * 86400 && (int)($t['date_creation'] ?? 0) > 0) $arrivals7++;
        }
        $net = $arrivals7 - $finished7;
        return ['open_tasks' => $n, 'backlog' => $n - $inProg, 'ready' => null, 'in_progress' => $inProg,
            'overdue_count' => $overdue, 'due_today' => $dueToday, 'due_week' => $dueWeek, 'high_priority_open' => $high,
            'blocked_count' => $blocked, 'stale_count' => $stale, 'moves_1h' => null, 'arrivals_7d' => $arrivals7,
            'departures_7d' => $finished7, 'starts_7d' => null, 'wip_exits_7d' => null, 'finishes_7d' => $finished7,
            'overdue_ratio' => $ratio($overdue), 'blocked_ratio' => $ratio($blocked), 'stale_ratio' => $ratio($stale),
            'unassigned_ratio' => $ratio($unassigned), 'column_skew' => $n === 0 ? null : round(max($cols ?: [0]) / $n, 6),
            'pressure' => LedgerMath::pressure($net / 7, null, $oldestWip), 'wip_limit_ratio' => null,
            'oldest_wip_days' => $oldestWip === null ? null : round($oldestWip, 6), 'net_inflow' => round($net / 7, 6), // per day, as the rules' thresholds read it
            'pressure_rho' => LedgerMath::rho($arrivals7 / 7, $finished7 / 7), 'wip_rho' => LedgerMath::rho($arrivals7 / 7, $finished7 / 7),
            'idle_hours' => $lastMove > 0 ? round(($now - $lastMove) / 3600, 6) : null,
            'has_perch' => $stale > 0, 'has_blocked_target' => $blocked > 0, 'has_stale_target' => $stale > 0,
            'has_ship_target' => $finished7 > 0, 'timer_running' => null, 'subtasks_done_ratio' => null, 'ci_state' => null];
    }
}
