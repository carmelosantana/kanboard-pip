<?php

if ($this->user->getId() <= 0) {
    return;
}

$mood = isset($pip_mood) && is_string($pip_mood) && $pip_mood !== '' ? $pip_mood : 'idle';
$streak = isset($pip_streak) ? max(0, (int) $pip_streak) : 0;
$bosunAlert = !empty($pip_bosun_alert);
$safeCopy = !isset($pip_safe_copy) || $pip_safe_copy !== false;
$label = $streak > 0
    ? t('Pip (%s, %d-day streak) — toggle companion', $mood, $streak)
    : t('Pip (%s) — toggle companion', $mood);
?>
<button type="button"
        class="pip-header-status<?= $bosunAlert ? ' pip-header-status--alert' : '' ?>"
        data-pip-summon="1"
        data-pip-mood="<?= $this->text->e($mood) ?>"
        data-pip-streak="<?= $streak ?>"
        data-pip-safe="<?= $safeCopy ? '1' : '0' ?>"
        aria-label="<?= $this->text->e($label) ?>"
        title="<?= $this->text->e($label) ?>">
    <canvas class="pip-header-status-icon" width="16" height="16" aria-hidden="true"></canvas>
    <span class="pip-header-status-streak" aria-hidden="true"><?= $streak > 0 ? $streak : '' ?></span>
    <?php if ($bosunAlert): ?>
        <span class="pip-header-status-lantern" aria-hidden="true"></span>
    <?php endif ?>
</button>
