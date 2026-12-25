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
$hasHarborTokens = isset($plugins['Harbor']) && defined('PLUGINS_DIR') && is_file(PLUGINS_DIR.'/Harbor/Assets/css/tokens.css');

if (!isset($pip_config_json) || !is_string($pip_config_json)) {
    $config = is_array($pip_config ?? null) ? $pip_config : [];
    $defaults = [
        'user_id' => (int) $this->user->getId(),
        'project_id' => null,
        'csrf_token' => (string) $this->app->getToken()->getReusableCSRFToken(),
        'surface' => 'popout',
        'is_popout' => true,
        'character' => is_string($character_id ?? null) ? $character_id : 'pip',
        'channel' => 'pip:bus',
        'asset_base' => $baseDir.'/plugins/Pip/Assets/',
        'character_url' => $baseDir.'/plugins/Pip/Assets/characters/pip.json',
        'initial_state' => is_array($initial_state ?? null) ? $initial_state : null,
        'endpoints' => [
            'state' => $href('PipController', 'state'),
            'interact' => $href('PipController', 'interact'),
            'bosun_snooze' => $href('PipController', 'bosunSnooze'),
            'bosun_dismiss' => $href('PipController', 'bosunDismiss'),
            'popout' => $href('PipController', 'popout'),
            'studio' => $href('PipController', 'show'),
            'rules' => $href('PipController', 'rules'),
        ],
    ];

    $pip_config_json = $encodeJson(array_replace_recursive($defaults, $config));
}

$pageTitle = isset($title) && is_string($title) && $title !== '' ? $title : t('Pip');
?>
<!DOCTYPE html>
<html lang="<?= $this->text->e($this->app->jsLang()) ?>">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex,nofollow">
    <title><?= $this->text->e($pageTitle) ?></title>
    <?php if ($hasHarborTokens): ?>
        <?= $this->asset->css('plugins/Harbor/Assets/css/tokens.css') ?>
    <?php endif ?>
    <?= $this->asset->css('plugins/Pip/Assets/css/pip.css') ?>
</head>
<body class="pip-popout-body">
    <main class="pip-popout-shell" aria-label="<?= $this->text->e(t('Pip Companion')) ?>">
        <div id="pip-root" class="pip-root pip-root--popout" data-pip-config="<?= $this->text->e($pip_config_json) ?>"></div>
    </main>
    <?= $this->asset->js('plugins/Pip/Assets/js/pip-engine.js') ?>
    <?= $this->asset->js('plugins/Pip/Assets/js/pip-copy.js') ?>
    <?= $this->asset->js('plugins/Pip/Assets/js/pip-room.js') ?>
    <?= $this->asset->js('plugins/Pip/Assets/js/pip-glass.js') ?>
    <?= $this->asset->js('plugins/Pip/Assets/js/pip-renderer.js') ?>
    <?= $this->asset->js('plugins/Pip/Assets/js/pip-overlay.js') ?>
</body>
</html>
