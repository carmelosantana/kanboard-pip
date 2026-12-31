<?php
declare(strict_types=1);
namespace Kanboard\Plugin\Pip\Model;

use Kanboard\Core\Base;

/** Fail-closed optional-plugin reads. Every method degrades without mutating anything. */
class EcosystemAdapter extends Base
{
    private function svc(string $key): mixed {
        try { return isset($this->container[$key]) ? $this->container[$key] : null; }
        catch (\Throwable) { return null; }
    }
    private function has(string $key): bool {
        try { return isset($this->container[$key]); } catch (\Throwable) { return false; }
    }

    /** @return array{active: bool|null, hidden_project_ids: int[]} */
    public function veilStatus(int $userId): array {
        $loaded = false;
        try {
            $loader = $this->svc('pluginLoader');
            if (is_object($loader) && method_exists($loader, 'getPlugins')) {
                $loaded = isset($loader->getPlugins()['Veil']);
            }
        } catch (\Throwable) {
            $loaded = false;
        }
        $installed = $loaded || $this->has('veilState') || class_exists('Kanboard\\Plugin\\Veil\\Plugin', false);
        if (!$installed) {
            return ['active' => false, 'hidden_project_ids' => []];
        }
        $s = $this->svc('veilState');
        if ($s === null || !is_object($s) || !method_exists($s, 'active') || !method_exists($s, 'hiddenIds')) {
            // Veil is detected/installed, but its state service cannot be read: fail closed.
            return ['active' => null, 'hidden_project_ids' => []];
        }
        try {
            $active = $s->active();
            $hidden = $active ? array_map('intval', (array) $s->hiddenIds()) : [];
            return ['active' => (bool) $active, 'hidden_project_ids' => array_values($hidden)];
        } catch (\Throwable) {
            return ['active' => null, 'hidden_project_ids' => []];
        }
    }

    /** @return array{enabled:bool, healthy:bool, has_draft_ready:bool, open_findings:int, oldest_overdue_days:float, findings:list<array{finding_id:int, watch_id:int, task_id:int, due:int}>} */
    public function bosunSummary(int $userId, int $now, ?array $visibleProjectIds = null, bool $veilUnknown = false): array {
        $empty = ['enabled' => false, 'healthy' => false, 'has_draft_ready' => false, 'open_findings' => 0, 'oldest_overdue_days' => 0.0, 'findings' => []];
        if ($veilUnknown) {
            return $empty;
        }
        $b = $this->svc('bosun');
        if ($b === null || !is_object($b) || !method_exists($b, 'inbox')) return $empty;
        try {
            $in = $b->inbox($userId);
            if (!is_array($in) || (int)($in['agent_id'] ?? 0) <= 0 || empty($in['healthy'])) return $empty;
            $findings = []; $draft = false; $oldest = 0.0;
            foreach ((array)($in['watches'] ?? []) as $w) {
                if (!is_array($w) || !empty($w['paused'])) continue;
                if ($visibleProjectIds !== null) {
                    $watchPid = (int) ($w['project_id'] ?? 0);
                    if ($watchPid <= 0 || !in_array($watchPid, $visibleProjectIds, true)) {
                        continue;
                    }
                }
                foreach ((array)($w['items'] ?? []) as $it) {
                    if (!is_array($it)) continue;
                    $due = (int)($it['due'] ?? 0);
                    if ($due <= 0 || $due >= $now) continue;
                    if (!empty($it['draft'])) $draft = true;
                    $oldest = max($oldest, ($now - $due) / 86400);
                    $findings[] = ['finding_id' => (int)($it['id'] ?? 0), 'watch_id' => (int)($w['id'] ?? 0), 'task_id' => (int)($it['task_id'] ?? 0), 'due' => $due];
                }
            }
            usort($findings, fn($a, $b2) => $a['due'] <=> $b2['due']);
            return ['enabled' => true, 'healthy' => true, 'has_draft_ready' => $draft, 'open_findings' => count($findings), 'oldest_overdue_days' => round($oldest, 6), 'findings' => $findings];
        } catch (\Throwable) { return $empty; }
    }

    /** Crew + collaboration signals. Emails are never copied; Purser fields are admin-only. */
    public function agentsAndCrew(int $userId, array $projectIds, int $now): array {
        $out = ['enrolled' => null, 'online_count' => null, 'running_count' => null, 'inbox_unacked' => null,
            'leases_live' => null, 'wip_flags_count' => null, 'moves_1h' => null, 'closes_today' => null,
            'recent_shipped_parcels' => null, 'ci_failures_today' => null, 'mcp_calls_15m' => null,
            'pet_sit_remaining' => null, 'mcp_error_rate_1h' => null, 'parcel_recent' => null,
            'forward_recent' => null, 'sparring' => null, 'token_activity_band' => null, 'budget_warn95' => null];
        foreach (['stale','blocked','donesubs','merged','unverified','noowner','timemiss','ended','offboard','mismatch'] as $f) $out['flag_' . $f] = null;

        // Agents WIP flags: skip completely when no projects are authorized/visible (never widen [] to null).
        try {
            if ($projectIds !== [] && (class_exists('Kanboard\\Plugin\\Agents\\Model\\WipView', false) || $this->has('wipView'))) {
                $view = $this->svc('wipView');
                if ($view === null && class_exists('Kanboard\\Plugin\\Agents\\Model\\WipView')) $view = new \Kanboard\Plugin\Agents\Model\WipView($this->container);
                if (is_object($view) && method_exists($view, 'flags')) {
                    $env = $view->flags($userId, 'all', $projectIds, false, null, $now);
                    $sum = is_array($env['summary'] ?? null) ? $env['summary'] : [];
                    $total = 0;
                    foreach (['stale','blocked','donesubs','merged','unverified','noowner','timemiss','ended','offboard','mismatch'] as $f) {
                        $v = $sum[$f] ?? null; $out['flag_' . $f] = $v === null ? null : (int) $v;
                        if ($v !== null) $total += (int) $v;
                    }
                    $out['wip_flags_count'] = isset($sum['flagged']) ? (int) $sum['flagged'] : $total;
                    if (isset($sum['in_progress'])) $out['running_count'] = (int) $sum['in_progress'];
                }
            }
        } catch (\Throwable) { /* keep nulls */ }

        // Optional direct aggregates (Agents/AgentChat/McpServer test seams or services).
        $agg = $this->svc('pipCrewAggregates');
        if (is_array($agg)) {
            foreach (['enrolled','online_count','running_count','inbox_unacked','leases_live','moves_1h','closes_today','recent_shipped_parcels','ci_failures_today','mcp_calls_15m','pet_sit_remaining','mcp_error_rate_1h','parcel_recent','forward_recent','sparring'] as $k) {
                if (array_key_exists($k, $agg)) $out[$k] = $agg[$k];
            }
        }
        // Presence: count online only, stripping every other field (notably email).
        try {
            $pm = $this->svc('presenceModel');
            if ($pm === null && class_exists('Kanboard\\Plugin\\Presence\\Model\\PresenceModel', false)) $pm = new \Kanboard\Plugin\Presence\Model\PresenceModel($this->container);
            if (is_object($pm) && method_exists($pm, 'lineup') && $projectIds !== []) {
                $seen = []; $online = 0;
                foreach ($this->projectsCoveringMembers($projectIds) as $pid) {
                    foreach ((array) $pm->lineup((int) $pid, $userId, $now) as $m) {
                        if (!is_array($m) || isset($seen[(int)($m['user_id'] ?? 0)])) continue;
                        $seen[(int)($m['user_id'] ?? 0)] = true;
                        if (($m['state'] ?? '') === 'online') $online++;
                    }
                }
                $out['online_count'] = $online;
            }
        } catch (\Throwable) { /* keep null */ }
        // Pet-sit: at most 7200s online company per UTC day (plus durable MCP gesture count).
        $sit = $this->svc('pipPetSitSeconds');
        if (is_numeric($sit)) {
            $out['pet_sit_remaining'] = LedgerMath::clampUnit(1 - max(0.0, (float) $sit) / 7200);
        } else {
            try {
                $pipStore = $this->svc('pipStore');
                if (is_object($pipStore) && method_exists($pipStore, 'agentInteractionsToday')) {
                    $utcDayStart = intdiv($now, 86400) * 86400;
                    $todayCalls = $pipStore->agentInteractionsToday($userId, $utcDayStart);
                    if ($todayCalls > 0) {
                        $out['pet_sit_remaining'] = LedgerMath::clampUnit(1 - min(7200.0, $todayCalls * 300.0) / 7200);
                        $out['mcp_calls_15m'] ??= $todayCalls;
                    }
                }
            } catch (\Throwable) { /* ignore */ }
        }

        // Purser: strictly admin-gated.
        try {
            $isAdmin = false;
            try { $isAdmin = $this->userModel !== null && (bool) $this->userModel->isAdmin($userId); } catch (\Throwable) { $isAdmin = false; }
            if ($isAdmin) {
                $bm = $this->svc('purserBudgetModel');
                if (is_object($bm)) {
                    $s = method_exists($bm, 'summary') ? $bm->summary() : (method_exists($bm, 'getSummary') ? $bm->getSummary() : null);
                    if (is_array($s)) {
                        $out['budget_warn95'] = isset($s['budget_warn95']) ? (bool) $s['budget_warn95'] : null;
                        $out['token_activity_band'] = in_array($s['token_activity_band'] ?? null, ['quiet','steady','busy'], true) ? $s['token_activity_band'] : null;
                    }
                }
            }
        } catch (\Throwable) { $out['budget_warn95'] = null; $out['token_activity_band'] = null; }
        return $out;
    }

    /** @return array{blocked_count: int|null, blocker_chains: int|null, blocked_task_ids: int[]} */
    public function dependencies(array $projectIds): array {
        $none = ['blocked_count' => null, 'blocker_chains' => null, 'blocked_task_ids' => []];
        if ($projectIds === []) return ['blocked_count' => 0, 'blocker_chains' => 0, 'blocked_task_ids' => []];
        $dm = $this->svc('dependencyModel');
        try {
            if ($dm !== null && is_object($dm) && method_exists($dm, 'getProjectBlockedMap')) {
                $ids = $this->blockedTaskIds($projectIds);
                return ['blocked_count' => count($ids), 'blocker_chains' => count($ids), 'blocked_task_ids' => $ids];
            }
        } catch (\Throwable) { return $none; }
        // Core fallback: task_has_links "is blocked by" rows scoped to projects, if a seam supplies them.
        $links = $this->svc('pipBlockedTaskIds');
        if (is_array($links)) { $ids = array_values(array_map('intval', $links)); return ['blocked_count' => count($ids), 'blocker_chains' => count($ids), 'blocked_task_ids' => $ids]; }
        return $none;
    }

    /**
     * The same cards DependencyPlugin's map of each board calls blocked, in one question instead of several per board:
     * any card with an "is blocked by" link to a card that is still open.
     * @return int[]
     */
    private function blockedTaskIds(array $projectIds): array {
        $blockedBy = $this->linkModel->getByLabel('is blocked by');
        // DependencyPlugin reads both labels and an admin can rename either. Without them it finds nothing.
        if (empty($blockedBy) || empty($this->linkModel->getByLabel('blocks'))) return [];
        $marks = implode(', ', array_fill(0, count($projectIds), '?'));
        $rows = $this->db->getConnection()->prepare(
            'SELECT DISTINCT l.task_id FROM task_has_links l JOIN tasks t ON t.id = l.task_id JOIN tasks o ON o.id = l.opposite_task_id'
            . " WHERE l.link_id = ? AND t.project_id IN ($marks) AND o.is_active = ?"
        );
        $rows->execute([(int) $blockedBy['id'], ...array_values($projectIds), 1]);
        return array_map('intval', $rows->fetchAll(\PDO::FETCH_COLUMN));
    }

    /**
     * As few of the boards as hold every active member between them. Presence answers for one board at a time, and the
     * same people are on most of them.
     * @return int[]
     */
    private function projectsCoveringMembers(array $projectIds): array {
        $active = array_flip($this->db->table('users')->eq('is_active', 1)->findAllByColumn('id'));
        $members = [];
        foreach ([
            $this->db->table('project_has_users')->columns('project_id', 'user_id')->in('project_id', $projectIds)->findAll(),
            $this->db->table('project_has_groups')->columns('project_has_groups.project_id', 'group_has_users.user_id')
                ->join('group_has_users', 'group_id', 'group_id')->in('project_has_groups.project_id', $projectIds)->findAll(),
        ] as $rows) {
            foreach ($rows as $row) {
                // An empty group joins to nobody.
                if (isset($active[$row['user_id'] ?? 0])) $members[(int) $row['project_id']][(int) $row['user_id']] = true;
            }
        }
        $chosen = [];
        while ($members !== []) {
            uasort($members, static fn (array $a, array $b): int => count($b) <=> count($a));
            $pid = array_key_first($members);
            $chosen[] = $pid;
            $seen = $members[$pid];
            $members = array_filter(array_map(static fn (array $ids): array => array_diff_key($ids, $seen), $members));
        }
        return $chosen;
    }

    public function timeBlockFocus(int $userId, int $now): bool {
        try {
            $m = $this->svc('timeBlockModel');
            if ($m === null) return false;
            if (is_object($m) && method_exists($m, 'blocksForCalendar')) {
                foreach ((array) $m->blocksForCalendar($userId, [], $now - 86400, $now + 86400) as $b) {
                    if (is_array($b) && (int)($b['start'] ?? PHP_INT_MAX) <= $now && $now < (int)($b['end'] ?? 0)) return true;
                    if (is_array($b) && isset($b['start_ts'])) { /* calendar rows carry task ids; get() check below covers focus */ }
                }
            }
            $seam = $this->svc('pipFocusBlocks');
            if (is_array($seam)) {
                foreach ($seam as $b) { if (is_array($b) && (int)($b['start'] ?? PHP_INT_MAX) <= $now && $now < (int)($b['end'] ?? 0)) return true; }
            }
            return false;
        } catch (\Throwable) { return false; }
    }

    /** @return array{due_checkins: int|null, completed_today: int|null} */
    public function cadenceStatus(int $userId, int $now): array {
        $none = ['due_checkins' => null, 'completed_today' => null];
        try {
            $r = $this->svc('cadenceRoutines');
            if ($r === null && class_exists('Kanboard\\Plugin\\Cadence\\Model\\Routines', false)) $r = new \Kanboard\Plugin\Cadence\Model\Routines($this->container);
            if (!is_object($r) || !method_exists($r, 'all')) return $none;
            $today = method_exists($r, 'today') ? $r->today(new \DateTimeImmutable('@' . $now)) : gmdate('Y-m-d', $now);
            $due = 0; $done = 0;
            foreach ((array) $r->all(is_string($today) ? $today : null) as $row) {
                if (!is_array($row) || !empty($row['archived'])) continue;
                if (!empty($row['done'])) $done++; else $due++;
            }
            return ['due_checkins' => $due, 'completed_today' => $done];
        } catch (\Throwable) { return $none; }
    }

    /** @return array{condition: string|null, is_night: bool|null, temp_band: string|null} coarse only — never lat/lon/city. */
    public function windowsillWeather(int $userId): array {
        $none = ['condition' => null, 'is_night' => null, 'temp_band' => null];
        try {
            $s = $this->svc('windowsillService');
            if (!is_object($s) || !method_exists($s, 'cached')) return $none;
            $v = $s->cached($userId);
            // Windowsill keeps a forecast in the view only while it is under a day old, whatever the state is called.
            if (!is_array($v) || !in_array($v['state'] ?? '', ['fresh', 'stale', 'pending'], true) || !is_array($v['forecast']['current'] ?? null)) return $none;
            $cur = $v['forecast']['current'];
            $code = $cur['code'] ?? null; if (!is_numeric($code)) return $none;
            $code = (int) $code; $isDay = ($cur['is_day'] ?? true) !== false;
            $cond = match (true) {
                $code === 0 => $isDay ? 'sun' : 'clear_night',
                $code === 1, $code === 2, $code === 3 => 'cloud',
                $code === 45, $code === 48 => 'fog',
                $code === 95, $code === 96, $code === 99 => 'storm',
                $code === 71, $code === 73, $code === 75, $code === 77, $code === 85, $code === 86 => 'snow',
                $code >= 51 && $code <= 67, $code >= 80 && $code <= 82 => 'rain',
                default => 'other',
            };
            $temp = $cur['temp'] ?? null;
            if (is_numeric($temp) && ($v['location']['units'] ?? 'metric') === 'us') $temp = ($temp - 32) * 5 / 9;
            $band = is_numeric($temp) ? ($temp < 0 ? 'cold' : ($temp < 10 ? 'cool' : ($temp < 20 ? 'mild' : ($temp < 28 ? 'warm' : 'hot')))) : null;
            return ['condition' => $cond, 'is_night' => !$isDay, 'temp_band' => $band];
        } catch (\Throwable) { return $none; }
    }

    /** Room decoration only. Never send a site, monitor, URL or visitor identifier to the client. */
    public function room(int $userId, array $visible, int $current, int $now): array {
        $room = ['project_id' => $current, 'visitors' => null, 'away' => null, 'status' => null, 'away_down' => false];
        if (!$visible || $userId <= 0) return $room;

        $footfall = $this->svc('footfallAccess');
        $report = $this->svc('footfallReport');
        try {
            if ($report && $footfall && $footfall->userId() === $userId) {
                foreach ($this->configuredProjects('footfall_sites', $visible) as $id) {
                    $bucket = $id === $current ? 'visitors' : 'away';
                    foreach ($footfall->sites($id) as $site) {
                        if (empty($site['enabled'])) continue;
                        // Footfall's five-minute active window, summed per site.
                        $count = $report->active((int) $site['id'], $now);
                        $room[$bucket] = ($room[$bucket] ?? 0) + $count;
                    }
                }
            }
        } catch (\Throwable) {
            $room['visitors'] = $room['away'] = null;
        }

        $access = $this->svc('lookoutAccess');
        $overview = $this->svc('lookoutOverview');
        $monitors = $this->svc('lookoutMonitors');
        try {
            if ($access && $overview && $monitors && $access->userId() === $userId) {
                $stale = $overview->engine($now)['stale'] ?? true;
                foreach ($this->configuredProjects('lookout_monitors', $visible) as $id) {
                    if (!$access->may('read', $id)) continue;
                    $stopped = $stale || $overview->stopped($id) !== null;
                    foreach ($monitors->forProject($id) as $monitor) {
                        $status = $stopped ? 'unknown' : $monitors::status($monitor, $now);
                        if ($id !== $current) {
                            if ($status === 'down') $room['away_down'] = true;
                        } elseif ($status === 'down') {
                            $room['status'] = 'down';
                            break;
                        } elseif ($status !== 'up') {
                            $room['status'] = 'unknown';
                        } else {
                            $room['status'] ??= 'up';
                        }
                    }
                }
            }
        } catch (\Throwable) {
            $room['status'] = 'unknown';
            $room['away_down'] = false;
        }
        if ($room['status'] === 'up' && $this->justRecovered($current, $now)) $room['status'] = 'recovered';
        return $room;
    }

    /** An outage on this board ended in the last ten minutes, the time Lookout itself takes to trust a recovery. */
    private function justRecovered(int $project, int $now): bool {
        try {
            return $this->db->table('lookout_incidents')->eq('project_id', $project)->gte('ended_at', $now - 600)->exists();
        } catch (\Throwable) { return false; }
    }

    /** Skip per-project service calls for boards without any sites. Access is checked again by each plugin. */
    private function configuredProjects(string $table, array $visible): array {
        if (count($visible) <= 2) return $visible;
        $rows = $this->db->table($table)->columns('project_id')->in('project_id', $visible)->findAll();
        return array_intersect($visible, array_column($rows, 'project_id'));
    }

    /** Post-decision flavor only. Returns null under safe copy or when AiConnector is unavailable. */
    public function optionalFlavor(int $userId, array $decision, bool $safeCopy): ?string {
        if ($safeCopy) return null;
        try {
            if (!$this->has('pipFlavorProvider') && !class_exists('Kanboard\\Plugin\\AiConnector\\Plugin', false)) return null;
            $p = $this->svc('pipFlavorProvider');
            if ($p === null) return null;
            if (is_object($p)) {
                if (method_exists($p, 'available') && !$p->available($userId)) return null;
                if (method_exists($p, 'pipFlavor')) { $r = $p->pipFlavor($userId, $decision); return is_string($r) && $r !== '' ? $r : null; }
                if (method_exists($p, 'flavor')) { $r = $p->flavor($userId, $decision); return is_string($r) && $r !== '' ? $r : null; }
                return null;
            }
            if (is_callable($p)) { $r = $p($userId, $decision); return is_string($r) && $r !== '' ? $r : null; }
            return null;
        } catch (\Throwable) { return null; }
    }

    /** Scrubbed audit via optional Plumb sink; no-op when absent. Context keys/values are allowlist-scrubbed. */
    public function auditEvent(string $event, int $userId, array $context = []): void {
        try {
            $sink = $this->svc('pipAuditSink') ?? $this->svc('plumbAuditSink');
            if ($sink === null) return;
            $clean = [];
            foreach ($context as $k => $v) {
                if (!is_string($k) || preg_match('/^[a-z][a-z0-9_]{0,31}$/D', $k) !== 1) continue;
                $clean[$k] = (is_int($v) || is_bool($v)) ? $v : (is_string($v) && preg_match('/^[a-z0-9_.-]{0,64}$/D', $v) === 1 ? $v : null);
            }
            $payload = ['event' => $event, 'user_id' => $userId, 'context' => $clean, 'at' => time()];
            if (is_object($sink) && method_exists($sink, 'append')) {
                if (class_exists('Kanboard\\Plugin\\Plumb\\Audit\\AuditEvent', false)) return; // real Plumb needs its value object via plugin wiring
                $sink->append($payload);
            } elseif (is_callable($sink)) { $sink($payload); }
        } catch (\Throwable) { /* audit must never break the pet */ }
    }
}
