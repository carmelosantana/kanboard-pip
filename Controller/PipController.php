<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Controller;

use InvalidArgumentException;
use JsonException;
use Kanboard\Controller\BaseController;
use Kanboard\Plugin\Pip\Model\DecisionEngine;
use Kanboard\Plugin\Pip\Model\RuleLoader;
use Throwable;

class PipController extends BaseController
{
    /** Actions a browser may send to interact(). Nothing else runs. */
    public const ACTIONS = ['pat', 'play', 'feed', 'snooze', 'dismiss', 'set_view', 'set_character', 'set_schedule'];

    /** Everything that can change a pet: the browser actions plus the Switchboard intents. */
    public const INTENTS = [...self::ACTIONS, 'toggle', 'toggle_ghost'];

    public const MAX_RULES_BYTES = 65536;
    public const MAX_PAYLOAD_BYTES = 8192;
    public const MAX_PAYLOAD_KEYS = 64;
    public const CARE_COOLDOWN_S = 30;
    public const LEDGER_DAYS = 30;

    /** Actions whose line names the oldest card in progress. */
    private const NAMES_STALE_CARD = ['knock', 'finish_one', 'wait_here'];
    private const THOUGHTS = ['pat' => 'praise', 'play' => 'play', 'feed' => 'meal'];
    private const CARE_AT = ['pat' => 'last_pat', 'play' => 'last_play', 'feed' => 'last_feed'];
    private const SETTINGS = ['view' => 'paper', 'hidden' => false, 'last_pat' => 0, 'last_play' => 0, 'last_feed' => 0];

    /** Rule sections an owner may tune. The schema, operators, parameters and the ledger contract stay stock. */
    private const PATCH_SECTIONS = ['policy', 'chemicals', 'memory', 'learning', 'streaks', 'modes', 'actions', 'thoughts', 'evolution', 'drones'];
    /** The views a pet can be shown in; the same list the rules declare under `surfaces.supported`. */
    private const SURFACES = ['paper', 'ghost', 'collapsed', 'popout', 'video_pip', 'document_pip'];
    /** Only in-page surfaces are persisted as the user's saved default view. */
    private const PERSISTENT_SURFACES = ['paper', 'ghost', 'collapsed'];

    private const TELEMETRY = [
        'surface' => 'enum', 'visibility' => 'enum', 'pressure_state' => 'enum', 'host_load_band' => 'enum',
        'focused' => 'bool', 'user_activation' => 'bool', 'has_been_active' => 'bool', 'online_hint' => 'bool', 'reduced_motion' => 'bool',
        'input_idle_s' => 'number', 'event_loop_lag_ms' => 'number', 'device_memory_gb' => 'number', 'input_rate_ema' => 'number',
        'hardware_concurrency' => 'int',
    ];
    /** @var array<int, array{0: DecisionEngine, 1: array}> Patched rules built during this request */
    private array $patched = [];

    private const JSON_FLAGS = JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT | JSON_UNESCAPED_SLASHES;
    private const CATCH_UP_S = 30 * 86400;

    /** Every action acts for the signed-in viewer's own pet, never for an id taken from the request. */
    public function show(): void
    {
        $userId = (int) $this->userSession->getId();
        if ($userId <= 0) {
            $this->refusePage();
            return;
        }
        try {
            $store = $this->container['pipStore'];
            $state = $this->advance($userId, ['project_id' => $this->projectId()], false);
            $profile = method_exists($store, 'findProfile') ? $store->findProfile($userId) : $store->getOrCreateProfile($userId);
            $bosun = $this->scopedBosunSummary($userId, time());
            if ($bosun['enabled'] && !$state['safe_copy']) {
                $bosun['inbox_url'] = str_replace('&amp;', '&', $this->helper->url->href('InboxController', 'index', ['plugin' => 'AgentChat']));
            }
            $context = [
                'title' => t('Pip Studio'),
                'characters' => self::characters(),
                'facts' => $state['facts']['values'],
                'decision' => $state['decision'],
                'trace' => $state['trace'],
                'brain_state' => $state['state'],
                'ledger' => self::ledger($profile),
                'ledger_days' => self::ledgerDays($store->dailyHistory($userId, self::LEDGER_DAYS)),
                'bosun' => $bosun,
                'lanparty_installed' => isset($this->container['lanpartyScores']),
                'character_id' => $profile['character_id'],
                'safe_copy' => $state['safe_copy'],
                'rules_override' => $store->getRuleOverride($userId),
                'studio_config' => $this->config($userId, 'studio') + ['initial_state' => $this->initialState($state)],
            ];
            $layout = null;
            try {
                $layout = $this->helper->layout;
            } catch (Throwable) {
                $layout = null;
            }
            $html = (is_object($layout) && method_exists($layout, 'app'))
                ? $layout->app('Pip:studio/show', $context)
                : $this->template->render('Pip:studio/show', $context);
            $this->response->html($html);
        } catch (Throwable $error) {
            $this->failPage($error);
        }
    }

    /** A same-origin interactive document: it may be framed by this install only and is never cached. */
    public function popout(): void
    {
        $userId = (int) $this->userSession->getId();
        if ($userId <= 0) {
            $this->refusePage();
            return;
        }
        try {
            $state = $this->advance($userId, ['project_id' => null, 'telemetry' => ['surface' => 'popout']], false);
            $config = $this->config($userId, 'popout');
            $config['character'] = $state['profile']['character_id'];
            $config['character_url'] = $config['asset_base'].'characters/'.$config['character'].'.json';
            $this->response
                ->withHeader('X-Frame-Options', 'SAMEORIGIN')
                ->withHeader('Cache-Control', 'no-store')
                ->html($this->template->render('Pip:studio/popout', [
                    'pip_config' => $config,
                    'character_id' => $state['profile']['character_id'],
                    'initial_state' => $this->initialState($state),
                    'title' => t('Pip'),
                ]));
        } catch (Throwable $error) {
            $this->failPage($error);
        }
    }

    public function state(): void
    {
        $userId = (int) $this->userSession->getId();
        if ($userId <= 0) {
            $this->jsonError(403, 'forbidden');
            return;
        }
        $isPost = $this->request->isPost();
        try {
            $payload = $isPost ? $this->payload() : [];
        } catch (\OverflowException) {
            $this->jsonError(413, 'too_large');
            return;
        } catch (InvalidArgumentException) {
            $this->jsonError(400, 'bad_request');
            return;
        }
        if ($isPost && !$this->csrfValid($payload)) {
            $this->jsonError(403, 'forbidden');
            return;
        }
        try {
            // GET is strictly read-only (no profile write); POST requires CSRF and persists the tick.
            $this->jsonResponse($this->advance($userId, [
                'project_id' => $this->projectId($payload),
                'telemetry' => self::telemetry($payload),
            ], $isPost));
        } catch (InvalidArgumentException $error) {
            $this->jsonError(400, 'bad_request');
        } catch (Throwable $error) {
            $this->failJson($error);
        }
    }

    public function interact(): void
    {
        $userId = (int) $this->userSession->getId();
        if ($userId <= 0) {
            $this->jsonError(403, 'forbidden');
            return;
        }
        if (!$this->request->isPost()) {
            $this->jsonError(405, 'method_not_allowed');
            return;
        }
        try {
            $payload = $this->payload();
        } catch (\OverflowException) {
            $this->jsonError(413, 'too_large');
            return;
        } catch (InvalidArgumentException) {
            $this->jsonError(400, 'bad_request');
            return;
        }
        if (!$this->csrfValid($payload)) {
            $this->jsonError(403, 'forbidden');
            return;
        }
        $action = $payload['action'] ?? null;
        if (!in_array($action, self::ACTIONS, true)) {
            $this->jsonError(400, 'unknown_action');
            return;
        }
        $result = $this->intent($userId, $action, array_diff_key($payload, ['csrf_token' => true, 'action' => true]));
        if ($result['ok'] !== true) {
            $this->jsonError($result['status'], $result['error']['code']);
            return;
        }
        $this->jsonResponse($result);
    }

    public function rules(): void
    {
        $userId = (int) $this->userSession->getId();
        if ($userId <= 0) {
            $this->jsonError(403, 'forbidden');
            return;
        }
        if (!$this->request->isPost()) {
            $this->jsonError(405, 'method_not_allowed');
            return;
        }
        // The size is checked on the raw bytes, before anything is decoded.
        $raw = (string) $this->request->getBody();
        if (strlen($raw) > self::MAX_RULES_BYTES) {
            $this->jsonError(413, 'too_large');
            return;
        }
        $isJson = str_starts_with(ltrim($raw), '{') || str_starts_with(ltrim($raw), '[');
        try {
            $payload = $isJson ? self::decodeBody($raw) : $this->request->getRawFormValues();
        } catch (InvalidArgumentException | JsonException) {
            // A body that cannot be read proves nothing about its sender, unless the header vouches for it.
            $this->jsonError($this->csrfValid([]) ? 400 : 403, $this->csrfValid([]) ? 'invalid_rules' : 'forbidden');
            return;
        }
        if (!$this->csrfValid($payload)) {
            $this->jsonError(403, 'forbidden');
            return;
        }
        try {
            // RuleLoader::decode is stricter than the parser: it refuses duplicate keys, which would
            // otherwise let a second value quietly replace the first.
            if ($isJson) {
                $payload = RuleLoader::decode($raw);
            } elseif (is_string($payload['rules'] ?? null)) {
                // A form sends the patch as a JSON string in its `rules` field.
                $payload['rules'] = RuleLoader::decode($payload['rules']);
            }
        } catch (InvalidArgumentException) {
            $this->jsonError(400, 'invalid_rules');
            return;
        }
        $reset = $payload['reset'] ?? false;
        $reset = $reset === true || in_array($reset, [1, '1', 'true', 'on', 'yes'], true);
        if ($reset && array_key_exists('rules', $payload)) {
            $this->jsonError(400, 'invalid_rules');
            return;
        }
        try {
            $store = $this->container['pipStore'];
            $audit = $this->container['pipEcosystem'];
            if ($reset) {
                $store->clearRuleOverride($userId);
                $audit->auditEvent('pip.rules.reset', $userId);
                $this->jsonResponse(['ok' => true, 'overridden' => false]);
                return;
            }
            $store->saveRuleOverride($userId, self::checkedPatch($payload['rules'] ?? null));
            $audit->auditEvent('pip.rules.override', $userId, ['bytes' => strlen($raw)]);
            $this->jsonResponse(['ok' => true, 'overridden' => true]);
        } catch (InvalidArgumentException $error) {
            $this->jsonError(400, 'invalid_rules');
        } catch (Throwable $error) {
            $this->failJson($error);
        }
    }

    public function bosunSnooze(): void
    {
        $this->bosunAction('snooze');
    }

    public function bosunDismiss(): void
    {
        $this->bosunAction('dismiss');
    }

    /** The Harbor user-menu row posts here with `mode` in the URL and a CSRF token in the form. */
    public function toggle(): void
    {
        $userId = (int) $this->userSession->getId();
        if ($userId <= 0) {
            $this->refusePage();
            return;
        }
        if (!$this->request->isPost() || !$this->csrfValid($this->request->getRawFormValues())) {
            $this->refusePage();
            return;
        }
        $mode = $this->request->getStringParam('mode');
        $returnTo = (string) $this->request->getRawValue('return_to');
        $result = $this->intent($userId, 'toggle', ['hidden' => $mode === 'hidden']);
        if (($result['ok'] ?? false) !== true) {
            $this->refusePage();
            return;
        }
        $safeRedirect = method_exists($this->request, 'isSafeRedirectUri')
            ? $this->request->isSafeRedirectUri($returnTo)
            : ($returnTo !== '' && $returnTo[0] === '/' && !str_starts_with($returnTo, '//'));
        $url = $safeRedirect
            ? $returnTo
            : $this->helper->url->to('DashboardController', 'show');
        $this->response->redirect($url);
    }

    /** Configuration for the page overlay and the popout. No names, titles or task data. */
    public function configJson(): string
    {
        return json_encode($this->config((int) $this->userSession->getId()), self::JSON_FLAGS);
    }

    public function config(int $userId, string $surface = null): array
    {
        $base = rtrim((string) $this->helper->url->dir(), '/').'/plugins/Pip/Assets/';
        $href = fn (string $action): string => str_replace('&amp;', '&',
            $this->helper->url->href('PipController', $action, ['plugin' => 'Pip']));
        $settings = $this->settings($userId);
        $store = $this->container['pipStore'];
        $profile = method_exists($store, 'findProfile') ? $store->findProfile($userId) : $store->getOrCreateProfile($userId);
        return [
            'user_id' => $userId,
            'project_id' => $this->projectId(),
            'csrf_token' => (string) $this->token->getReusableCSRFToken(),
            'surface' => $surface ?? $settings['view'],
            'is_popout' => $surface === 'popout',
            'hidden' => $settings['hidden'],
            'character' => $profile['character_id'],
            'channel' => 'pip:bus',
            'asset_base' => $base,
            'endpoints' => [
                'state' => $href('state'),
                'interact' => $href('interact'),
                'rules' => $href('rules'),
                'popout' => $href('popout'),
                'studio' => $href('show'),
                'bosun_snooze' => $href('bosunSnooze'),
                'bosun_dismiss' => $href('bosunDismiss'),
            ],
        ];
    }

    /** The viewer's stored choices, with the defaults filled in. */
    public function settings(int $userId): array
    {
        try {
            $store = $this->container['pipStore'];
            $profile = method_exists($store, 'findProfile') ? $store->findProfile($userId) : $store->getOrCreateProfile($userId);
            return self::settingsOf($profile);
        } catch (Throwable) {
            return self::SETTINGS;
        }
    }

    /**
     * Apply one intent to the owner's pet and return its new state, or `ok => false` with an HTTP status.
     * The same code path serves the browser endpoints and the Switchboard handlers.
     *
     * @return array{ok: bool, action?: string, status?: int, error?: array{code: string}}
     */
    public function intent(int $userId, string $action, array $params = []): array
    {
        if ($userId <= 0) {
            return ['ok' => false, 'status' => 403, 'error' => ['code' => 'forbidden']];
        }
        if (!in_array($action, self::INTENTS, true)) {
            return ['ok' => false, 'status' => 400, 'error' => ['code' => 'unknown_action']];
        }
        $invalid = ['ok' => false, 'status' => 400, 'error' => ['code' => 'invalid_value']];
        try {
            $settings = $this->settings($userId);
            $rules = $this->rulesFor($userId);
            $change = [];
            $now = time();
            switch ($action) {
                case 'pat':
                case 'play':
                case 'feed':
                    $stamp = self::CARE_AT[$action];
                    if ($now - $settings[$stamp] < self::CARE_COOLDOWN_S) {
                        return ['ok' => false, 'status' => 429, 'error' => ['code' => 'cooldown']];
                    }
                    $settings[$stamp] = $now;
                    $change['thought'] = self::THOUGHTS[$action];
                    break;
                case 'snooze':
                case 'dismiss':
                    // A dismissed nudge starts a snooze, the same as asking for quiet time.
                    $change['snooze_s'] = (int) ($rules['policy']['snooze_s'] ?? 0);
                    break;
                case 'set_view':
                    $view = $params['view'] ?? null;
                    if (!is_string($view) || !in_array($view, $rules['surfaces']['supported'], true)) {
                        return $invalid;
                    }
                    // Persist only in-page views so transient popout/PiP states never hijack future tabs.
                    if (in_array($view, self::PERSISTENT_SURFACES, true)) {
                        $settings['view'] = $view;
                    }
                    $change['telemetry'] = ['surface' => $view];
                    break;
                case 'set_character':
                    $character = $params['character_id'] ?? null;
                    if (!is_string($character) || !in_array($character, array_column(self::characters(), 'id'), true)) {
                        return $invalid;
                    }
                    $change['fields']['character_id'] = $character;
                    break;
                case 'set_schedule':
                    $mask = $params['work_days_mask'] ?? null;
                    // JSON sends an integer; a form sends digits. Nothing else is a weekday mask.
                    if (!((is_int($mask) && $mask >= 0) || (is_string($mask) && ctype_digit($mask) && strlen($mask) <= 3))
                        || (int) $mask > 127) {
                        return $invalid;
                    }
                    $change['fields']['work_days_mask'] = (int) $mask;
                    break;
                case 'toggle':
                    $hidden = $params['hidden'] ?? null;
                    $settings['hidden'] = is_bool($hidden) ? $hidden : !$settings['hidden'];
                    break;
                case 'toggle_ghost':
                    $settings['view'] = $settings['view'] === 'ghost' ? 'paper' : 'ghost';
                    break;
            }
            $change['settings'] = $settings;
            $change['project_id'] = $this->projectId($params);
            return ['ok' => true, 'action' => $action] + $this->advance($userId, $change);
        } catch (Throwable $error) {
            $this->logger->error('Pip intent failed: '.get_class($error));
            return ['ok' => false, 'status' => 500, 'error' => ['code' => 'unavailable']];
        }
    }

    /** Installed character packs, read from the shipped files only. */
    public static function characters(): array
    {
        $packs = [];
        foreach (glob(__DIR__.'/../Assets/characters/*.json') ?: [] as $file) {
            try {
                $pack = json_decode((string) file_get_contents($file), true, 16, JSON_THROW_ON_ERROR);
            } catch (JsonException) {
                continue;
            }
            $id = basename($file, '.json');
            if (!is_array($pack) || ($pack['id'] ?? null) !== $id || !is_string($pack['name'] ?? null)) {
                continue;
            }
            $packs[] = [
                'id' => $id,
                'name' => $pack['name'],
                'species' => (string) ($pack['species'] ?? ''),
                'about' => (string) ($pack['about'] ?? ''),
                'grid' => is_array($pack['grid'] ?? null) ? $pack['grid'] : null,
                'palette' => is_array($pack['palette'] ?? null) ? $pack['palette'] : null,
            ];
        }
        usort($packs, static fn (array $a, array $b): int => strcmp($a['id'], $b['id']));
        return $packs;
    }

    /** Merge an owner's patch over the shipped rules and check the whole document exactly like the shipped ones. */
    public static function applyPatch(array $rules, array $patch): array
    {
        foreach ($patch as $section => $value) {
            if (!is_string($section) || !in_array($section, self::PATCH_SECTIONS, true)) {
                throw new InvalidArgumentException('Unknown or read-only rules section');
            }
            $rules[$section] = self::merge($rules[$section], $value);
        }
        RuleLoader::validate($rules);
        return $rules;
    }

    private static function merge(mixed $base, mixed $patch): mixed
    {
        if (!is_array($base) || !is_array($patch)) {
            return $patch;
        }
        if (!array_is_list($base) || !array_is_list($patch)) {
            // Two objects merge key by key; a list replaces a list, an object replaces an object.
            if (array_is_list($base) !== array_is_list($patch)) {
                return $patch;
            }
            foreach ($patch as $key => $value) {
                $base[$key] = array_key_exists($key, $base) ? self::merge($base[$key], $value) : $value;
            }
            return $base;
        }
        // A list of rows keeps its order: a row replaces the shipped row with the same id, a new id is appended.
        return self::mergeRows($base, $patch);
    }

    private static function mergeRows(array $base, array $patch): array
    {
        $rows = [];
        foreach ($base as $row) {
            $rows[] = $row;
        }
        $key = null;
        foreach ($patch as $row) {
            if (!is_array($row)) {
                throw new InvalidArgumentException('Expected a row');
            }
            $key ??= isset($row['id']) ? 'id' : 'counter';
            $name = $row[$key] ?? null;
            if (!is_string($name)) {
                throw new InvalidArgumentException('Row without an id');
            }
            $found = false;
            foreach ($rows as $i => $current) {
                if (is_array($current) && ($current[$key] ?? null) === $name) {
                    $rows[$i] = $row;
                    $found = true;
                    break;
                }
            }
            if (!$found) {
                $rows[] = $row;
            }
        }
        return $rows;
    }

    private static function checkedPatch(mixed $patch): array
    {
        if (!is_array($patch) || array_is_list($patch) || $patch === []) {
            throw new InvalidArgumentException('Expected a rules object');
        }
        self::buildPatched($patch);
        return $patch;
    }

    /**
     * The owner's rules: the patch goes over the shipped rules before the expansion packs are
     * merged, the same order RuleLoader::load() uses, so the whole document is validated.
     *
     * @return array{0: DecisionEngine, 1: array} The engine and the complete rules it runs
     */
    private static function buildPatched(array $patch): array
    {
        $rules = self::applyPatch(RuleLoader::load(null, false), $patch);
        foreach ($rules['expansion_slots'] as $slot) {
            $file = __DIR__.'/../Assets/rules/'.$slot['file'];
            if ($slot['id'] !== 'adversarial' && is_file($file)) {
                $rules = RuleLoader::mergePack($rules, RuleLoader::decode((string) file_get_contents($file)));
            }
        }
        return [new DecisionEngine($rules), $rules];
    }

    private function patched(int $userId): array
    {
        return $this->patched[$userId] ??= self::buildPatched($this->container['pipStore']->getRuleOverride($userId));
    }

    private function rulesFor(int $userId): array
    {
        return $this->container['pipStore']->getRuleOverride($userId) === null ? RuleLoader::load() : $this->patched($userId)[1];
    }

    /** The engine that runs the owner's rules: the shipped ones, or their validated patch over them. */
    private function engineFor(int $userId): DecisionEngine
    {
        return $this->container['pipStore']->getRuleOverride($userId) === null
            ? $this->container['pipDecisionEngine']
            : $this->patched($userId)[0];
    }

    /**
     * Bring the owner's pet up to now. When `$persist` is false (GET reads), evaluate without writing to the database.
     */
    private function advance(int $userId, array $change = [], bool $persist = true): array
    {
        $store = $this->container['pipStore'];
        $profile = (!$persist && method_exists($store, 'findProfile'))
            ? $store->findProfile($userId)
            : $store->getOrCreateProfile($userId);
        $brain = self::decodeBrain((string) $profile['brain_json']);
        $settings = $change['settings'] ?? self::settingsOf($profile);
        $now = time();
        $telemetry = ($change['telemetry'] ?? []) + ['surface' => $settings['view']];
        $projectId = $change['project_id'] ?? null;
        $snapshot = $this->container['pipSnapshot']->build($userId, $projectId, $telemetry, $now);

        // Surface unexpired streak-loss or milestone cues recorded at settlement.
        if (!isset($change['thought']) && is_string($profile['streak_cue_json'] ?? null)) {
            try {
                $cue = json_decode($profile['streak_cue_json'], true, 8, JSON_THROW_ON_ERROR);
                if (is_array($cue) && is_string($cue['thought'] ?? null) && (int) ($cue['until'] ?? 0) > $now) {
                    $change['thought'] = $cue['thought'];
                }
            } catch (JsonException) {
                // Ignore malformed cue JSON.
            }
        }

        try {
            $tick = $this->tick($this->engineFor($userId), $brain, $snapshot['values'], $now, $change);
        } catch (InvalidArgumentException) {
            // The saved brain no longer runs on these rules. Keep its learned values and start its timers over.
            $brain = is_array($brain) && is_array($brain['values'] ?? null) ? ['values' => $brain['values']] : null;
            $tick = $this->tick(new DecisionEngine(), $brain, $snapshot['values'], $now, $change);
        }
        if ($persist) {
            $fields = ['brain_json' => DecisionEngine::canonicalJson($tick['state']), 'settings_json' => json_encode($settings, JSON_THROW_ON_ERROR)]
                + ($change['fields'] ?? []);
            $store->saveProfile($userId, $fields);
            $profile = $store->getOrCreateProfile($userId);
        }
        $ui = self::safeUiContext($snapshot['ui_context']);
        $targets = $this->safeTargets($ui, $snapshot['values']);
        return [
            'ok' => true,
            'now' => $now,
            'revision' => (int) $profile['revision'],
            'profile' => self::ledger($profile),
            'settings' => $settings,
            'state' => $tick['state'],
            'decision' => $tick['decision'],
            'trace' => $tick['trace'],
            'facts' => ['values' => $snapshot['values'], 'events' => []],
            'ui_context' => $ui,
            'targets' => $targets,
            'mention' => $this->mention((string) ($tick['decision']['action'] ?? ''), $ui),
            'safe_copy' => $ui['safe_copy'],
            'characters' => self::characters(),
        ];
    }

    /**
     * The card this action's line names, with its own link. Title, days and link always describe one task;
     * a line about anything else gets no mention rather than an unrelated title.
     *
     * @return array{label: string, url: string, days: int, project: ?array}|null
     */
    private function mention(string $action, array $ui): ?array
    {
        $card = is_array($ui['stale_target'] ?? null) ? $ui['stale_target'] : [];
        $taskId = (int) ($card['task_id'] ?? 0);
        $label = trim((string) ($card['title'] ?? ''));
        if (($ui['safe_copy'] ?? true) !== false || !in_array($action, self::NAMES_STALE_CARD, true) || $taskId <= 0 || $label === '') {
            return null;
        }
        $projectId = (int) ($card['project_id'] ?? 0);
        $project = $projectId > 0 ? $this->projectModel->getById($projectId) : [];
        return [
            'label' => $label,
            'project' => empty($project['name']) ? null : [
                'label' => (string) $project['name'],
                'url' => str_replace('&amp;', '&', $this->helper->url->href('BoardViewController', 'show', ['project_id' => $projectId])),
            ],
            'url' => $this->taskUrl($taskId),
            'days' => (int) round((float) ($card['days_in_progress'] ?? 0)),
        ];
    }

    private function taskUrl(int $taskId): string
    {
        return str_replace('&amp;', '&', $this->helper->url->href('TaskViewController', 'show', ['task_id' => $taskId]));
    }

    private function safeTargets(array $ui, array $values): array
    {
        if ($ui['safe_copy'] !== false) {
            return [];
        }
        $targets = [];
        $staleTaskId = (int) ($ui['stale_target']['task_id'] ?? 0);
        if ($staleTaskId > 0) {
            $targets['open_oldest'] = $this->taskUrl($staleTaskId);
        }
        if (!empty($values['bosun.enabled'])) {
            $targets['review_finding'] = str_replace('&amp;', '&', $this->helper->url->href('InboxController', 'index', ['plugin' => 'AgentChat']));
        }
        if (class_exists('Kanboard\\Plugin\\Agents\\Plugin', false)) {
            $targets['view_wip'] = str_replace('&amp;', '&', $this->helper->url->href('WipController', 'index', ['plugin' => 'Agents']));
        }
        return $targets;
    }

    private function scopedBosunSummary(int $userId, int $now): array
    {
        $eco = $this->container['pipEcosystem'];
        if (!method_exists($eco, 'veilStatus')) {
            return $eco->bosunSummary($userId, $now);
        }
        $veil = $eco->veilStatus($userId);
        if ($veil['active'] === null) {
            return $eco->bosunSummary($userId, $now, [], true);
        }
        $accessible = [];
        try {
            $accessible = array_map('intval', (array) $this->projectPermissionModel->getActiveProjectIds($userId));
        } catch (Throwable) {
            $accessible = [];
        }
        $visible = array_values(array_diff($accessible, $veil['hidden_project_ids']));
        return $eco->bosunSummary($userId, $now, $visible, false);
    }

    /** Steps of at most one day catch the pet up, so day boundaries reset as they would have live. */
    private function tick(DecisionEngine $engine, ?array $brain, array $facts, int $now, array $change): array
    {
        // A pet away for months is brought back from at most 30 days ago: the work is bounded and
        // nothing that old is still decaying.
        $last = (int) ($brain['now_s'] ?? $now);
        $remaining = min(self::CATCH_UP_S, max(0, $now - $last));
        // A new pet is born now, in real time, not at the start of the simulation clock.
        $state = $brain ?? ['now_s' => $last];
        $seed = (int) ($state['next_seed'] ?? 0);
        $done = 0;
        do {
            // Two requests in one second still run a zero-length tick, so an interaction is applied at once.
            $step = min(86400, $remaining - $done);
            $done += $step;
            $final = $done >= $remaining;
            $events = [];
            if ($final && isset($change['thought'])) {
                // The sequence number is the watermark: the engine never applies the same care twice.
                $events[] = ['seq' => (int) ($state['seq'] ?? 0) + 1, 'thought' => $change['thought']];
            }
            if ($final && isset($change['snooze_s'])) {
                $state['values'] = is_array($state['values'] ?? null) ? $state['values'] : [];
                // The engine counts this step off the timer first, so the owner gets the whole snooze.
                $state['values']['pet.state.snooze_remaining_s'] = $change['snooze_s'] + $step;
            }
            $result = $engine->decide($state, ['values' => $facts, 'events' => $events], $step, $seed);
            $state = $result['state'];
            $seed = (int) ($state['next_seed'] ?? 0);
        } while (!$final);
        return $result;
    }

    private function initialState(array $state): array
    {
        $ui = is_array($state['ui_context'] ?? null) ? $state['ui_context'] : [];
        if (is_array($ui['stale_target'] ?? null)) {
            // Never bake raw task titles into server-rendered HTML attributes.
            $ui['stale_target']['title'] = null;
        }
        return [
            'facts' => $state['facts']['values'],
            'decision' => $state['decision'],
            'trace' => $state['trace'],
            'state' => $state['state'],
            'ui_context' => $ui,
            'targets' => $state['targets'] ?? [],
            'safe_copy' => $state['safe_copy'],
        ];
    }

    /** The ledger numbers the owner sees. Ledger math stays in the settlement service. */
    private static function ledger(array $profile): array
    {
        $numbers = [];
        foreach (['lifetime_xp', 'level', 'streak_days', 'tidy_streak', 'best_streak', 'verified_ships', 'positive_days',
            'independent_ships', 'tidy_days', 'work_days_mask'] as $key) {
            $numbers[$key] = (int) ($profile[$key] ?? 0);
        }
        $momentum = (float) ($profile['momentum'] ?? 50);
        return $numbers + [
            'momentum' => $momentum,
            'momentum_score' => $momentum,
            'verified_days' => $numbers['positive_days'],
            'character_id' => (string) ($profile['character_id'] ?? 'pip'),
            'last_settled_day' => (string) ($profile['last_settled_day'] ?? ''),
        ];
    }

    /** Settled days for the Studio chart. Internal bookkeeping columns stay in the database. */
    private static function ledgerDays(array $rows): array
    {
        $days = [];
        foreach ($rows as $row) {
            $weightUnits = round(((int) ($row['weight_millionths'] ?? 0)) / 1000000, 4);
            $arrivals = (int) ($row['arrivals'] ?? 0);
            $verified = (int) ($row['verified_count'] ?? 0);
            $days[] = [
                'utc_day' => (string) $row['utc_day'],
                'date' => (string) $row['utc_day'],
                'xp_awarded' => (int) $row['xp_awarded'],
                'xp' => (int) $row['xp_awarded'],
                'ranked_xp' => (int) $row['ranked_xp'],
                'verified_count' => $verified,
                'verified' => $verified,
                'weighted_units' => $weightUnits,
                'arrivals' => $arrivals,
                'excluded' => max(0, $arrivals - $verified),
                'streak_days' => (int) $row['streak_days'],
                'tidy_streak' => (int) $row['tidy_streak'],
                'momentum' => (float) $row['momentum'],
                'settled_at' => (int) $row['settled_at'],
            ];
        }
        return $days;
    }

    /**
     * The snapshot builder already blanks targets under Veil. Do it again here, so a target
     * can only leave the server when the viewer's own snapshot says sharing is off.
     */
    private static function safeUiContext(array $ui): array
    {
        $ui += ['safe_copy' => true, 'stale_target' => [], 'bosun_top_finding' => []];
        $ui['safe_copy'] = $ui['safe_copy'] !== false;
        if ($ui['safe_copy']) $ui['room'] = null;
        foreach (['stale_target' => ['task_id', 'project_id', 'title'], 'bosun_top_finding' => ['finding_id', 'watch_id', 'task_id']] as $target => $identifiers) {
            if (!is_array($ui[$target])) {
                $ui[$target] = [];
            }
            if ($ui['safe_copy']) {
                foreach ($identifiers as $identifier) {
                    if (array_key_exists($identifier, $ui[$target])) {
                        $ui[$target][$identifier] = null;
                    }
                }
            }
        }
        return $ui;
    }

    private static function decodeBrain(string $json): ?array
    {
        try {
            $brain = json_decode($json, true, 256, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            return null;
        }
        return is_array($brain) && $brain !== [] ? $brain : null;
    }

    private static function settingsOf(array $profile): array
    {
        try {
            $stored = json_decode((string) ($profile['settings_json'] ?? '{}'), true, 8, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            $stored = [];
        }
        $settings = self::SETTINGS;
        if (is_array($stored)) {
            $settings['view'] = is_string($stored['view'] ?? null) && in_array($stored['view'], self::SURFACES, true)
                ? $stored['view'] : $settings['view'];
            $settings['hidden'] = ($stored['hidden'] ?? false) === true;
            foreach (self::CARE_AT as $stamp) {
                $settings[$stamp] = is_int($stored[$stamp] ?? null) && $stored[$stamp] > 0 ? $stored[$stamp] : 0;
            }
        }
        return $settings;
    }

    /** The focused project, or null. The snapshot builder decides whether the viewer may see it. */
    private function projectId(array $source = null): ?int
    {
        $raw = $source['project_id'] ?? $this->request->getStringParam('project_id');
        if (is_int($raw) || (is_string($raw) && ctype_digit($raw))) {
            return (int) $raw > 0 ? (int) $raw : null;
        }
        return null;
    }

    /** Browser facts as typed values. The snapshot builder checks each one against the rules again. */
    private function telemetry(array $payload = []): array
    {
        $values = [];
        foreach (self::TELEMETRY as $key => $type) {
            $raw = $payload[$key] ?? $this->request->getStringParam($key);
            if ($raw === '' || $raw === null) {
                continue;
            }
            $values[$key] = match ($type) {
                'bool' => is_bool($raw) ? $raw
                    : (in_array($raw, ['1', 'true', 'on'], true) ? true : (in_array($raw, ['0', 'false', 'off'], true) ? false : null)),
                'int' => is_int($raw) ? $raw : (is_string($raw) && ctype_digit($raw) && strlen($raw) <= 9 ? (int) $raw : null),
                'number' => is_int($raw) || is_float($raw) ? (float) $raw
                    : (is_string($raw) && is_numeric($raw) && (float) $raw >= 0 ? (float) $raw : null),
                default => is_string($raw) ? $raw : null,
            };
            if ($values[$key] === null) {
                unset($values[$key]);
            }
        }
        return $values;
    }

    /** The request body as a map: a JSON object, decoded strictly, or the form fields, capped before parsing. */
    private function payload(int $maxBytes = self::MAX_PAYLOAD_BYTES): array
    {
        $raw = (string) $this->request->getBody();
        if (strlen($raw) > $maxBytes) {
            throw new \OverflowException('Payload exceeds size cap');
        }
        $trimmed = ltrim($raw);
        if ($trimmed !== '' && ($trimmed[0] === '{' || $trimmed[0] === '[')) {
            $decoded = self::decodeBody($raw);
            if (count($decoded) > self::MAX_PAYLOAD_KEYS) {
                throw new InvalidArgumentException('Too many fields');
            }
            return $decoded;
        }
        $form = $this->request->getRawFormValues();
        if (count($form) > self::MAX_PAYLOAD_KEYS || strlen(json_encode($form) ?: '') > $maxBytes) {
            throw new \OverflowException('Form payload exceeds size cap');
        }
        return $form;
    }

    private static function decodeBody(string $raw): array
    {
        try {
            $value = json_decode($raw, true, 64, JSON_THROW_ON_ERROR);
        } catch (JsonException $error) {
            throw new InvalidArgumentException('Malformed JSON body', 0, $error);
        }
        if (!is_array($value) || array_is_list($value)) {
            throw new InvalidArgumentException('Expected a JSON object');
        }
        return $value;
    }

    /** A form token, a JSON `csrf_token` or the `X-CSRF-Token` header, for this session. */
    private function csrfValid(array $payload): bool
    {
        foreach ([$payload['csrf_token'] ?? null, $this->request->getHeader('X-CSRF-Token')] as $token) {
            if (is_string($token) && $token !== '' && ($this->token->validateCSRFToken($token) || $this->token->validateReusableCSRFToken($token))) {
                return true;
            }
        }
        return false;
    }

    /** Snooze or dismiss a Bosun finding. Bosun's own inbox proves the finding is the viewer's before anything changes. */
    private function bosunAction(string $verb): void
    {
        $userId = (int) $this->userSession->getId();
        if ($userId <= 0) {
            $this->jsonError(403, 'forbidden');
            return;
        }
        if (!$this->request->isPost()) {
            $this->jsonError(405, 'method_not_allowed');
            return;
        }
        try {
            $payload = $this->payload();
        } catch (\OverflowException) {
            $this->jsonError(413, 'too_large');
            return;
        } catch (InvalidArgumentException) {
            $this->jsonError(400, 'bad_request');
            return;
        }
        if (!$this->csrfValid($payload)) {
            $this->jsonError(403, 'forbidden');
            return;
        }
        $bosun = $this->container['bosun'] ?? null;
        if (!is_object($bosun) || !method_exists($bosun, 'inbox') || !method_exists($bosun, 'change')) {
            $this->jsonError(404, 'bosun_unavailable');
            return;
        }
        $raw = $payload['finding_id'] ?? null;
        $finding = is_int($raw) || (is_string($raw) && ctype_digit($raw) && $raw !== '') ? (int) $raw : 0;
        if ($finding <= 0) {
            $summary = $this->scopedBosunSummary($userId, time());
            $finding = (int) ($summary['findings'][0]['finding_id'] ?? 0);
        }
        if ($finding <= 0 || !$this->ownsFinding($bosun, $userId, $finding)) {
            // A finding the viewer cannot see does not exist as far as this endpoint is concerned.
            $this->jsonError(404, 'not_found');
            return;
        }
        $changed = false;
        try {
            // Bosun checks ownership a second time, with the watch's live authorization, before writing.
            $changed = $bosun->change($userId, $verb, ['finding_id' => $finding]) === true;
        } catch (Throwable $error) {
            $this->logger->error('Pip Bosun change failed: '.get_class($error));
        }
        if (!$changed) {
            $this->jsonError(409, 'conflict');
            return;
        }
        // No identifier: without one in the request, the server picked the finding, and Veil may be hiding it.
        $this->jsonResponse(['ok' => true, 'action' => $verb]);
    }

    private function ownsFinding(object $bosun, int $userId, int $finding): bool
    {
        $hiddenProjectIds = [];
        $veilActive = false;
        $eco = $this->container['pipEcosystem'] ?? null;
        if (is_object($eco) && method_exists($eco, 'veilStatus')) {
            try {
                $veil = $eco->veilStatus($userId);
                if (($veil['active'] ?? null) === null) {
                    // Fail closed when Veil privacy status cannot be determined.
                    return false;
                }
                $veilActive = (bool) $veil['active'];
                $hiddenProjectIds = array_map('intval', (array) ($veil['hidden_project_ids'] ?? []));
            } catch (Throwable) {
                return false;
            }
        }
        try {
            foreach (($bosun->inbox($userId) ?: [])['watches'] ?? [] as $watch) {
                if (!is_array($watch) || !empty($watch['paused'])) {
                    continue;
                }
                if ($veilActive && $hiddenProjectIds !== []) {
                    $watchPid = (int) ($watch['project_id'] ?? 0);
                    if ($watchPid <= 0 || in_array($watchPid, $hiddenProjectIds, true)) {
                        continue;
                    }
                }
                foreach ($watch['items'] ?? [] as $item) {
                    if ((int) ($item['id'] ?? 0) === $finding) {
                        return true;
                    }
                }
            }
        } catch (Throwable $error) {
            $this->logger->error('Pip Bosun inbox failed: '.get_class($error));
        }
        return false;
    }

    private function jsonResponse(array $data, int $status = 200): void
    {
        $this->response->withHeader('Cache-Control', 'no-store')->json($data, $status);
    }

    private function jsonError(int $status, string $code): void
    {
        $this->jsonResponse(['ok' => false, 'error' => ['code' => $code]], $status);
    }

    private function refusePage(): void
    {
        $this->response->withHeader('Cache-Control', 'no-store')->text(t('Access Forbidden'), 403);
    }

    private function failJson(Throwable $error): void
    {
        $this->logger->error('Pip request failed: '.get_class($error));
        $this->jsonError(500, 'unavailable');
    }

    private function failPage(Throwable $error): void
    {
        $this->logger->error('Pip page failed: '.get_class($error));
        $this->response->withHeader('Cache-Control', 'no-store')->text(t('Pip is unavailable right now.'), 500);
    }
}
