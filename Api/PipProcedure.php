<?php
declare(strict_types=1);
namespace Kanboard\Plugin\Pip\Api;

use Kanboard\Core\Base;
use Kanboard\Plugin\Pip\Model\EcosystemAdapter;
use Kanboard\Plugin\Pip\Model\LedgerMath;

/** JSON-RPC / MCP pet endpoints. Closed-enum interaction; never mints XP or bond. */
class PipProcedure extends Base
{
    public const ACTIONS = ['pat', 'play', 'bring_parcel', 'tuck_in'];
    public const MAX_PER_HOUR = 6;
    public const MAX_PER_DAY = 24;

    private function authUserId(): int {
        try { $id = (int) $this->userSession->getId(); } catch (\Throwable) { return 0; }
        return $id;
    }

    private function profile(int $ownerId): array {
        try {
            $s = $this->container['pipProfileStore'] ?? null;
            if (is_array($s) || $s instanceof \ArrayObject) return (array) $s;
            if (is_object($s) && method_exists($s, 'get')) { $r = $s->get($ownerId); return is_array($r) ? $r : []; }
            $pipStore = $this->container['pipStore'] ?? null;
            if (is_object($pipStore) && method_exists($pipStore, 'getOrCreateProfile')) {
                return $pipStore->getOrCreateProfile($ownerId);
            }
            return [];
        } catch (\Throwable) { return []; }
    }

    /** Agent accounts may only touch their owner's pet. Returns resolved owner user ID, or 0 if unauthorized. */
    private function resolveOwner(int $userId): int {
        if ($userId <= 0) return 0;
        $at = null;
        try {
            $at = $this->container['pipAgentTable'] ?? null;
            if ($at === null && isset($this->container['db']) && class_exists('Kanboard\\Plugin\\Agents\\Model\\AgentTable', false)) {
                $at = new \Kanboard\Plugin\Agents\Model\AgentTable($this->container);
            }
        } catch (\Throwable) {
            $at = null;
        }
        if (is_object($at) && method_exists($at, 'isAgent')) {
            try {
                if ($at->isAgent($userId)) {
                    $row = method_exists($at, 'getByAgent') ? $at->getByAgent($userId) : null;
                    $owner = is_array($row) ? (int) ($row['owner_user_id'] ?? 0) : 0;
                    return $owner > 0 ? $owner : 0;
                }
            } catch (\Throwable) {
                // Agents plugin table not installed on this database; treat as standard human user.
            }
        }
        return $userId;
    }

    public function petStatus(): array {
        $uid = $this->authUserId();
        $ownerId = $this->resolveOwner($uid);
        if ($ownerId <= 0) return ['ok' => false, 'error' => 'unauthorized'];
        $p = $this->profile($ownerId);
        $veil = (new EcosystemAdapter($this->container))->veilStatus($ownerId);
        $safe = $veil['active'] !== false;
        $xp = (int)($p['lifetime_xp'] ?? 0);
        return ['ok' => true, 'stage' => in_array($p['stage'] ?? 'sprout', ['sprout','courier','builder','steward'], true) ? $p['stage'] : 'sprout',
            'level' => max(1, (int)($p['level'] ?? LedgerMath::levelFor($xp))), 'lifetime_xp' => $xp,
            'streak_days' => (int)($p['streak_days'] ?? 0), 'tidy_streak' => (int)($p['tidy_streak'] ?? 0),
            'mood' => isset($p['mood']) && is_numeric($p['mood']) ? LedgerMath::clampUnit((float)$p['mood']) : 0.5,
            'safe_copy' => $safe, 'needs' => ['xp_today' => (int)($p['xp_today'] ?? 0), 'verified_ships' => (int)($p['verified_ships'] ?? 0)]];
    }

    public function petInteract(string $gesture): array {
        // Strict allowlist: any free text / unknown verb is rejected before auth side effects.
        if (!in_array($gesture, self::ACTIONS, true)) return ['ok' => false, 'error' => 'unknown_action'];
        $uid = $this->authUserId();
        $ownerId = $this->resolveOwner($uid);
        if ($ownerId <= 0) return ['ok' => false, 'error' => 'unauthorized'];
        $now = time();
        try {
            $store = $this->container['pipInteractStore'] ?? null;
        } catch (\Throwable) { $store = null; }
        if ($store instanceof \ArrayObject || is_array($store)) {
            $log = is_array($store[$uid] ?? null) ? $store[$uid] : [];
            $log = array_values(array_filter(array_map('intval', $log), fn(int $t) => $t > $now - 86400));
            $hour = count(array_filter($log, fn(int $t) => $t > $now - 3600));
            if ($hour >= self::MAX_PER_HOUR || count($log) >= self::MAX_PER_DAY) return ['ok' => false, 'error' => 'rate_limited'];
            $log[] = $now;
            if ($store instanceof \ArrayObject) $store[$uid] = $log; else $this->container['pipInteractStore'] = [$uid => $log];
            // Deliberately no XP/bond/profile mutation.
            return ['ok' => true, 'action' => $gesture, 'xp_delta' => 0];
        }
        try {
            $pipStore = $this->container['pipStore'] ?? null;
            if (is_object($pipStore) && method_exists($pipStore, 'agentInteractionCountSince') && method_exists($pipStore, 'recordAgentInteraction')) {
                $pdo = isset($this->container['db']) ? $this->container['db']->getConnection() : null;
                $ownTx = $pdo instanceof \PDO && !$pdo->inTransaction();
                if ($ownTx) {
                    $pdo->beginTransaction();
                }
                try {
                    if (method_exists($pipStore, 'lockProfile')) {
                        $pipStore->lockProfile($ownerId);
                    }
                    $hour = $pipStore->agentInteractionCountSince($ownerId, $uid, $now - 3600);
                    $day = $pipStore->agentInteractionCountSince($ownerId, $uid, $now - 86400);
                    if ($hour >= self::MAX_PER_HOUR || $day >= self::MAX_PER_DAY) {
                        if ($ownTx) {
                            $pdo->rollBack();
                        }
                        return ['ok' => false, 'error' => 'rate_limited'];
                    }
                    $pipStore->recordAgentInteraction($ownerId, $uid, $gesture, $now);
                    if ($ownTx) {
                        $pdo->commit();
                    }
                    return ['ok' => true, 'action' => $gesture, 'xp_delta' => 0];
                } catch (\Throwable $e) {
                    if ($ownTx && $pdo->inTransaction()) {
                        $pdo->rollBack();
                    }
                    throw $e;
                }
            }
        } catch (\Throwable) {
            return ['ok' => false, 'error' => 'rate_limited'];
        }
        // Without a durable store, fail closed on rate limiting rather than allowing unbounded calls.
        return ['ok' => false, 'error' => 'rate_limited'];
    }

    /** MCP handler map for McpServer::getMcpHandlers() wiring. */
    public static function mcpHandlers(object $procedure): array {
        return ['pet_status' => $procedure->petStatus(...), 'pet_interact' => $procedure->petInteract(...)];
    }
}
