<?php

if ($this->user->getId() <= 0 || !empty($pip_hidden)) {
    return;
}

if (!isset($pip_config_json) || !is_string($pip_config_json)) {
    $href = function (string $controller, string $action, array $params = []): string {
        return str_replace('&amp;', '&', $this->url->href($controller, $action, ['plugin' => 'Pip'] + $params));
    };

    $projectId = isset($project_id) ? (int) $project_id : (int) $this->app->request->getIntegerParam('project_id');
    if ($projectId <= 0 && isset($project['id'])) {
        $projectId = (int) $project['id'];
    }

    $baseDir = rtrim((string) $this->url->dir(), '/');
    $config = is_array($pip_config ?? null) ? $pip_config : [];
    $defaults = [
        'user_id' => (int) $this->user->getId(),
        'project_id' => $projectId > 0 ? $projectId : null,
        'csrf_token' => (string) $this->app->getToken()->getReusableCSRFToken(),
        'surface' => 'paper',
        'is_popout' => false,
        'character' => 'pip',
        'channel' => 'pip:bus',
        'asset_base' => $baseDir.'/plugins/Pip/Assets/',
        'character_url' => $baseDir.'/plugins/Pip/Assets/characters/pip.json',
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

    $merged = array_replace_recursive($defaults, $config);
    $pip_config_json = json_encode(
        $merged,
        JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT | JSON_UNESCAPED_SLASHES
    ) ?: '{}';
}
?>
<div id="pip-root" class="pip-root" data-pip-config="<?= $this->text->e($pip_config_json) ?>"></div>
