<?php if ($this->user->getId() > 0): ?>
<li class="pip-dropdown-item">
    <?= $this->url->icon('paw', t('Pip Studio'), 'PipController', 'show', ['plugin' => 'Pip']) ?>
</li>
<?php endif ?>
