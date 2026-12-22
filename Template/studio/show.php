<?php

$encodeJson = static function ($value): string {
    return json_encode(
        $value,
        JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT | JSON_UNESCAPED_SLASHES
    ) ?: '{}';
};

$href = function (string $controller, string $action, array $params = []): string {
    return str_replace('&amp;', '&', $this->url->href($controller, $action, ['plugin' => 'Pip'] + $params));
};

$baseDir = rtrim((string) $this->url->dir(), '/');
$plugins = method_exists($this->app->pluginLoader, 'getPlugins')
    ? $this->app->pluginLoader->getPlugins()
    : [];
$lanpartyInstalled = isset($lanparty_installed) ? (bool) $lanparty_installed : isset($plugins['LanParty']);

$facts = is_array($facts ?? null) ? $facts : (is_array($snapshot ?? null) ? $snapshot : []);
$decision = is_array($decision ?? null) ? $decision : [];
$ledger = is_array($ledger ?? null) ? $ledger : [];
$ledgerDays = is_array($ledger_days ?? null) ? $ledger_days : [];
$bosun = is_array($bosun ?? null) ? $bosun : [];
$lanpartyBests = is_array($lanparty_bests ?? null) ? $lanparty_bests : [];

$safeCopy = isset($safe_copy) ? ($safe_copy !== false) : (($facts['veil.active'] ?? false) !== false);
$activeCharacter = isset($character_id) && is_string($character_id) && $character_id !== '' ? $character_id : 'pip';

$characters = is_array($characters ?? null) && !empty($characters)
    ? $characters
    : [
        [
            'id' => 'pip',
            'name' => 'Pip',
            'species' => 'cat',
            'about' => '1-bit Kanboard workshop cat.',
            'url' => $baseDir.'/plugins/Pip/Assets/characters/pip.json',
        ],
    ];
$charactersJson = $encodeJson($characters);

$rulesOverrideJson = '';
if (isset($rules_override_json) && is_string($rules_override_json)) {
    $rulesOverrideJson = $rules_override_json;
} elseif (isset($rules_override) && is_array($rules_override) && !empty($rules_override)) {
    $rulesOverrideJson = json_encode($rules_override, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) ?: '';
}

$studioConfig = is_array($studio_config ?? null) ? $studio_config : [];
$studioDefaults = [
    'user_id' => (int) $this->user->getId(),
    'csrf_token' => (string) $this->app->getToken()->getReusableCSRFToken(),
    'character' => $activeCharacter,
    'safe_copy' => $safeCopy,
    'channel' => 'pip:bus',
    'asset_base' => $baseDir.'/plugins/Pip/Assets/',
    'rules_url' => $baseDir.'/plugins/Pip/Assets/rules/rules-v1.json',
    'pack_urls' => [
        'scenarios' => $baseDir.'/plugins/Pip/Assets/rules/packs/scenarios.json',
        'thoughts' => $baseDir.'/plugins/Pip/Assets/rules/packs/thoughts.json',
        'drones' => $baseDir.'/plugins/Pip/Assets/rules/packs/drones.json',
        'ghost' => $baseDir.'/plugins/Pip/Assets/rules/packs/ghost.json',
    ],
    'initial_state' => is_array($initial_state ?? null) ? $initial_state : [
        'facts' => $facts,
        'decision' => $decision,
        'trace' => is_array($trace ?? null) ? $trace : null,
        'state' => is_array($brain_state ?? null) ? $brain_state : null,
        'safe_copy' => $safeCopy,
    ],
    'endpoints' => [
        'state' => $href('PipController', 'state'),
        'interact' => $href('PipController', 'interact'),
        'rules' => $href('PipController', 'rules'),
        'popout' => $href('PipController', 'popout'),
        'bosun_snooze' => $href('PipController', 'bosunSnooze'),
        'bosun_dismiss' => $href('PipController', 'bosunDismiss'),
    ],
];
$studioConfigJson = $encodeJson(array_replace_recursive($studioDefaults, $studioConfig));

$streakDays = (int) ($ledger['streak_days'] ?? $facts['pet.streak_days'] ?? 0);
$tidyStreak = (int) ($ledger['tidy_streak'] ?? $facts['pet.tidy_streak'] ?? 0);
$lifetimeXp = (int) ($ledger['lifetime_xp'] ?? $facts['pet.lifetime_xp'] ?? 0);
$petLevel = (int) ($ledger['level'] ?? $facts['pet.level'] ?? 1);
$verifiedShips = (int) ($ledger['verified_ships'] ?? $facts['pet.verified_ships'] ?? 0);
$independentShips = (int) ($ledger['independent_ships'] ?? $facts['pet.independent_ships'] ?? 0);
$verifiedDays = (int) ($ledger['verified_days'] ?? $facts['pet.verified_days'] ?? 0);
$tidyDays = (int) ($ledger['tidy_days'] ?? $facts['pet.tidy_days'] ?? 0);
$momentumScore = (float) ($ledger['momentum_score'] ?? $facts['momentum.score'] ?? 50.0);
$xpToday = (int) ($ledger['xp_today'] ?? $facts['momentum.xp_today'] ?? 0);
$weightedToday = (float) ($ledger['weighted_units'] ?? $facts['momentum.weighted_units'] ?? 0.0);
$verifiedToday = (int) ($ledger['verified_today'] ?? $facts['momentum.verified_today'] ?? 0);
$pendingToday = (int) ($ledger['pending_today'] ?? $facts['momentum.pending_today'] ?? 0);
$excludedToday = (int) ($ledger['excluded_today'] ?? $facts['momentum.excluded_today'] ?? 0);
$petStage = (string) ($facts['pet.state.stage'] ?? $ledger['stage'] ?? 'sprout');
$petMode = (string) ($decision['mode'] ?? 'idle');

$bosunEnabled = (bool) ($bosun['enabled'] ?? $facts['bosun.enabled'] ?? false);
$bosunHealthy = (bool) ($bosun['healthy'] ?? $facts['bosun.healthy'] ?? false);
$bosunOpen = (int) ($bosun['open_findings'] ?? $facts['bosun.open_findings'] ?? 0);
$bosunOverdue = (float) ($bosun['oldest_overdue_days'] ?? $facts['bosun.oldest_overdue_days'] ?? 0.0);
$bosunDraft = (bool) ($bosun['has_draft_ready'] ?? $facts['bosun.has_draft_ready'] ?? false);
$bosunInboxUrl = isset($bosun['inbox_url']) && is_string($bosun['inbox_url']) ? $bosun['inbox_url'] : '';
?>
<section id="pip-studio"
         class="pip-studio"
         data-pip-studio="<?= $this->text->e($studioConfigJson) ?>"
         data-characters="<?= $this->text->e($charactersJson) ?>">

    <header class="pip-studio-header">
        <div class="pip-studio-title">
            <h1><?= t('Pip Studio') ?></h1>
            <span class="pip-badge" data-studio-stage><?= $this->text->e($petStage) ?></span>
            <span class="pip-badge" data-studio-level><?= $this->text->e(t('Lv %d', $petLevel)) ?></span>
            <span class="pip-badge" data-studio-mode><?= $this->text->e($petMode) ?></span>
            <?php if ($safeCopy): ?>
                <span class="pip-badge pip-badge--veil" data-studio-veil><?= t('Veil active') ?></span>
            <?php endif ?>
        </div>

        <nav class="pip-studio-actions" aria-label="<?= $this->text->e(t('Pip Studio controls')) ?>">
            <?php if ($lanpartyInstalled): ?>
                <a class="btn pip-btn" href="<?= $this->url->href('LauncherController', 'index', ['plugin' => 'LanParty']) ?>">
                    <i class="fa fa-gamepad fa-fw" aria-hidden="true"></i><?= t('LAN Party') ?>
                </a>
            <?php endif ?>
            <button type="button" class="btn pip-btn" data-pip-launch="popout"><?= t('Popout') ?></button>
            <button type="button" class="btn pip-btn" data-pip-launch="document_pip"><?= t('Document PiP') ?></button>
            <button type="button" class="btn pip-btn" data-pip-launch="video_pip"><?= t('Video PiP') ?></button>
            <label class="pip-character-picker">
                <span><?= t('Character') ?></span>
                <select id="pip-character-select" data-pip-character-select>
                    <?php foreach ($characters as $pack): ?>
                        <?php
                        $packId = (string) ($pack['id'] ?? 'pip');
                        $packName = (string) ($pack['name'] ?? $packId);
                        $packSpecies = (string) ($pack['species'] ?? '');
                        $packLabel = $packSpecies !== '' ? $packName.' ('.$packSpecies.')' : $packName;
                        ?>
                        <option value="<?= $this->text->e($packId) ?>"<?= $packId === $activeCharacter ? ' selected' : '' ?>>
                            <?= $this->text->e($packLabel) ?>
                        </option>
                    <?php endforeach ?>
                </select>
            </label>
        </nav>
    </header>

    <div class="pip-studio-notice" data-studio-notice role="status" aria-live="polite" hidden></div>

    <div class="pip-studio-grid">
        <article class="pip-card pip-studio-habitat">
            <h2><?= t('Live Habitat') ?></h2>
            <div class="pip-studio-stage">
                <canvas id="pip-studio-canvas" class="pip-habitat-canvas" width="240" height="128" aria-label="<?= $this->text->e(t('Pip habitat preview')) ?>"></canvas>
            </div>
            <p class="pip-studio-speech" data-studio-speech role="status" aria-live="polite"><?= t('Pip is here.') ?></p>
            <p class="pip-studio-trace-line" data-studio-explain></p>
            <div class="pip-studio-care">
                <button type="button" class="btn pip-btn" data-studio-interact="pat"><?= t('Pat') ?></button>
                <button type="button" class="btn pip-btn" data-studio-interact="play"><?= t('Play') ?></button>
                <button type="button" class="btn pip-btn" data-studio-interact="feed"><?= t('Feed') ?></button>
                <button type="button" class="btn pip-btn" data-studio-interact="snooze"><?= t('Snooze') ?></button>
            </div>
        </article>

        <article class="pip-card pip-studio-ledger">
            <h2><?= t('Streak & Anti-Spoof XP Ledger') ?></h2>
            <dl class="pip-metrics-grid">
                <div>
                    <dt><?= t('Work streak') ?></dt>
                    <dd data-ledger="streak_days"><?= $streakDays ?></dd>
                </div>
                <div>
                    <dt><?= t('Tidy streak') ?></dt>
                    <dd data-ledger="tidy_streak"><?= $tidyStreak ?></dd>
                </div>
                <div>
                    <dt><?= t('Lifetime XP') ?></dt>
                    <dd data-ledger="lifetime_xp"><?= $lifetimeXp ?></dd>
                </div>
                <div>
                    <dt><?= t('Momentum') ?></dt>
                    <dd data-ledger="momentum_score"><?= $this->text->e(number_format($momentumScore, 1)) ?></dd>
                </div>
                <div>
                    <dt><?= t('XP today') ?></dt>
                    <dd data-ledger="xp_today"><?= $xpToday ?></dd>
                </div>
                <div>
                    <dt><?= t('Weighted units') ?></dt>
                    <dd data-ledger="weighted_units"><?= $this->text->e(number_format($weightedToday, 2)) ?></dd>
                </div>
                <div>
                    <dt><?= t('Verified / Pending / Excluded') ?></dt>
                    <dd data-ledger="today_counts"><?= $verifiedToday ?> / <?= $pendingToday ?> / <?= $excludedToday ?></dd>
                </div>
                <div>
                    <dt><?= t('Verified ships (independent)') ?></dt>
                    <dd data-ledger="ships"><?= $verifiedShips ?> (<?= $independentShips ?>)</dd>
                </div>
                <div>
                    <dt><?= t('Verified / Tidy days') ?></dt>
                    <dd data-ledger="days"><?= $verifiedDays ?> / <?= $tidyDays ?></dd>
                </div>
            </dl>
            <?php if (!empty($ledgerDays)): ?>
                <div class="pip-table-wrap">
                    <table class="pip-table">
                        <thead>
                            <tr>
                                <th><?= t('UTC Date') ?></th>
                                <th><?= t('X') ?></th>
                                <th><?= t('XP') ?></th>
                                <th><?= t('M') ?></th>
                                <th><?= t('Verified') ?></th>
                                <th><?= t('Excluded') ?></th>
                            </tr>
                        </thead>
                        <tbody>
                            <?php foreach ($ledgerDays as $row): ?>
                                <tr>
                                    <td><?= $this->text->e((string) ($row['date'] ?? $row['utc_date'] ?? '')) ?></td>
                                    <td><?= $this->text->e(number_format((float) ($row['weighted_units'] ?? $row['x'] ?? 0), 2)) ?></td>
                                    <td><?= (int) ($row['xp'] ?? 0) ?></td>
                                    <td><?= $this->text->e(number_format((float) ($row['momentum'] ?? $row['m'] ?? 50), 1)) ?></td>
                                    <td><?= (int) ($row['verified'] ?? $row['v'] ?? 0) ?></td>
                                    <td><?= (int) ($row['excluded'] ?? 0) ?></td>
                                </tr>
                            <?php endforeach ?>
                        </tbody>
                    </table>
                </div>
            <?php endif ?>
        </article>

        <?php if ($bosunEnabled): ?>
            <article class="pip-card pip-studio-bosun" data-studio-bosun>
                <h2><?= t('Bosun Watch') ?></h2>
                <dl class="pip-metrics-grid">
                    <div>
                        <dt><?= t('Adapter') ?></dt>
                        <dd data-bosun="health"><?= $bosunHealthy ? t('Healthy') : t('Unavailable') ?></dd>
                    </div>
                    <div>
                        <dt><?= t('Open findings') ?></dt>
                        <dd data-bosun="open_findings"><?= $bosunOpen ?></dd>
                    </div>
                    <div>
                        <dt><?= t('Oldest overdue (days)') ?></dt>
                        <dd data-bosun="oldest_overdue_days"><?= $this->text->e(number_format($bosunOverdue, 1)) ?></dd>
                    </div>
                    <div>
                        <dt><?= t('Draft review') ?></dt>
                        <dd data-bosun="has_draft_ready"><?= $bosunDraft ? t('Ready (read-only)') : t('None') ?></dd>
                    </div>
                </dl>
                <div class="pip-studio-care">
                    <?php if ($bosunInboxUrl !== '' && !$safeCopy): ?>
                        <a class="btn pip-btn" href="<?= $this->text->e($bosunInboxUrl) ?>"><?= t('Open Bosun Inbox') ?></a>
                    <?php endif ?>
                    <button type="button" class="btn pip-btn" data-bosun-action="snooze"><?= t('Snooze Watch') ?></button>
                    <button type="button" class="btn pip-btn" data-bosun-action="dismiss"><?= t('Dismiss Alert') ?></button>
                </div>
            </article>
        <?php endif ?>

        <article class="pip-card pip-studio-lanparty" data-studio-lanparty>
            <h2><?= t('LAN Party Daily Bests') ?></h2>
            <?php if (!empty($lanpartyBests)): ?>
                <div class="pip-table-wrap">
                    <table class="pip-table">
                        <thead>
                            <tr>
                                <th><?= t('Mode') ?></th>
                                <th><?= t('Best') ?></th>
                                <th><?= t('Recorded') ?></th>
                            </tr>
                        </thead>
                        <tbody>
                            <?php foreach ($lanpartyBests as $best): ?>
                                <tr>
                                    <td><?= $this->text->e((string) ($best['mode'] ?? $best['label'] ?? 'daily')) ?></td>
                                    <td><?= $this->text->e((string) ($best['score'] ?? 0)) ?></td>
                                    <td><?= $this->text->e((string) ($best['date'] ?? $best['updated_at'] ?? '')) ?></td>
                                </tr>
                            <?php endforeach ?>
                        </tbody>
                    </table>
                </div>
            <?php else: ?>
                <p class="pip-muted"><?= t('Verified UTC daily XP and streak milestones mirror to LAN Party at 00:15 UTC settlement.') ?></p>
            <?php endif ?>
        </article>
    </div>

    <details class="pip-card pip-studio-collapsible" open>
        <summary><h2><?= t('Interactive Scenario Simulator & Decision Tree') ?></h2></summary>
        <div class="pip-simulator" data-studio-simulator>
            <div class="pip-sim-toolbar">
                <label>
                    <span><?= t('Scenario') ?></span>
                    <select id="pip-sim-scenario" data-sim-scenario></select>
                </label>
                <label>
                    <span><?= t('dt (s)') ?></span>
                    <input type="number" id="pip-sim-dt" data-sim-dt min="0" max="86400" step="1" value="60">
                </label>
                <label>
                    <span><?= t('Seed') ?></span>
                    <input type="number" id="pip-sim-seed" data-sim-seed min="1" max="4294967295" step="1" value="1">
                </label>
                <button type="button" class="btn pip-btn" data-sim-step><?= t('Step Tick') ?></button>
                <button type="button" class="btn pip-btn" data-sim-reset><?= t('Reset Cold') ?></button>
            </div>

            <div class="pip-sim-events" aria-label="<?= $this->text->e(t('Inject events')) ?>">
                <span class="pip-muted"><?= t('Events:') ?></span>
                <button type="button" class="btn pip-btn pip-btn--sm" data-sim-event="verified_ship"><?= t('+ Verified ship') ?></button>
                <button type="button" class="btn pip-btn pip-btn--sm" data-sim-event="praise"><?= t('+ Praise') ?></button>
                <button type="button" class="btn pip-btn pip-btn--sm" data-sim-event="meal"><?= t('+ Meal') ?></button>
                <button type="button" class="btn pip-btn pip-btn--sm" data-sim-event="play"><?= t('+ Play') ?></button>
                <button type="button" class="btn pip-btn pip-btn--sm" data-sim-event="spoof_eye_roll"><?= t('+ Rapid close') ?></button>
                <button type="button" class="btn pip-btn pip-btn--sm" data-sim-event="parcel"><?= t('+ Agent parcel') ?></button>
                <button type="button" class="btn pip-btn pip-btn--sm" data-sim-event="streak_milestone"><?= t('+ Milestone') ?></button>
            </div>

            <div class="pip-sim-layout">
                <div class="pip-sim-preview">
                    <canvas id="pip-sim-canvas" class="pip-habitat-canvas" width="200" height="112" aria-label="<?= $this->text->e(t('Simulated Pip pose')) ?>"></canvas>
                    <p class="pip-studio-speech" data-sim-copy></p>
                    <p class="pip-studio-trace-line" data-sim-explain></p>
                    <div class="pip-sim-meta" data-sim-meta></div>
                </div>

                <div class="pip-sim-overrides">
                    <div class="pip-sim-add-row">
                        <select data-sim-param-picker aria-label="<?= $this->text->e(t('Add parameter override')) ?>"></select>
                        <button type="button" class="btn pip-btn pip-btn--sm" data-sim-param-add><?= t('Override') ?></button>
                    </div>
                    <div class="pip-sim-sliders" data-sim-sliders></div>
                </div>
            </div>

            <div class="pip-sim-tables">
                <div>
                    <h3><?= t('Mode Tree Evaluation') ?></h3>
                    <div class="pip-table-wrap">
                        <table class="pip-table">
                            <thead>
                                <tr>
                                    <th><?= t('Mode') ?></th>
                                    <th><?= t('Enter') ?></th>
                                    <th><?= t('Exit') ?></th>
                                    <th><?= t('Ready') ?></th>
                                    <th><?= t('Status') ?></th>
                                </tr>
                            </thead>
                            <tbody data-sim-modes></tbody>
                        </table>
                    </div>
                </div>
                <div>
                    <h3><?= t('Utility AI Action Scores') ?></h3>
                    <div class="pip-table-wrap">
                        <table class="pip-table">
                            <thead>
                                <tr>
                                    <th><?= t('Action') ?></th>
                                    <th><?= t('Eligible') ?></th>
                                    <th><?= t('Curves') ?></th>
                                    <th><?= t('Utility') ?></th>
                                    <th><?= t('Retained') ?></th>
                                </tr>
                            </thead>
                            <tbody data-sim-actions></tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>
    </details>

    <details class="pip-card pip-studio-collapsible">
        <summary><h2><?= t('Live 243-Parameter Inspector') ?></h2></summary>
        <div class="pip-inspector" data-studio-inspector>
            <div class="pip-inspector-controls">
                <div class="pip-namespace-tabs" data-inspector-namespaces role="tablist" aria-label="<?= $this->text->e(t('Parameter namespaces')) ?>"></div>
                <div class="pip-inspector-filters">
                    <input type="search" data-inspector-search placeholder="<?= $this->text->e(t('Filter parameters…')) ?>" aria-label="<?= $this->text->e(t('Filter parameters')) ?>">
                    <label>
                        <input type="checkbox" data-inspector-changed>
                        <span><?= t('Changed only') ?></span>
                    </label>
                    <span class="pip-muted" data-inspector-count></span>
                </div>
            </div>
            <div class="pip-table-wrap">
                <table class="pip-table">
                    <thead>
                        <tr>
                            <th><?= t('Parameter') ?></th>
                            <th><?= t('Live Value') ?></th>
                            <th><?= t('Type') ?></th>
                            <th><?= t('Range') ?></th>
                            <th><?= t('Default') ?></th>
                            <th><?= t('Tier') ?></th>
                        </tr>
                    </thead>
                    <tbody data-inspector-body></tbody>
                </table>
            </div>
        </div>
    </details>

    <details class="pip-card pip-studio-collapsible">
        <summary><h2><?= t('JSON Rule Override Editor') ?></h2></summary>
        <div class="pip-rules-editor" data-studio-rules>
            <p class="pip-muted"><?= t('Edit declarative JSON rules or expansion packs. Client-side PipEngine validation runs before saving.') ?></p>
            <textarea id="pip-rules-textarea"
                      class="pip-code-editor"
                      rows="14"
                      spellcheck="false"
                      data-rules-textarea
                      aria-label="<?= $this->text->e(t('JSON Rule Override')) ?>"><?= $this->text->e($rulesOverrideJson) ?></textarea>
            <div class="pip-studio-care">
                <button type="button" class="btn pip-btn" data-rules-validate><?= t('Validate') ?></button>
                <button type="button" class="btn btn-blue pip-btn" data-rules-save><?= t('Save Overrides') ?></button>
                <button type="button" class="btn pip-btn" data-rules-reset><?= t('Reset to Defaults') ?></button>
            </div>
            <div class="pip-rules-status" data-rules-status role="status" aria-live="polite"></div>
        </div>
    </details>
</section>
