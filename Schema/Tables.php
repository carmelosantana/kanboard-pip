<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Schema;

use PDO;

function version_1(PDO $pdo): void
{
    $driver = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME);
    $engine = $driver === 'mysql' ? ' ENGINE=InnoDB' : '';
    $id = match ($driver) {
        'sqlite' => 'INTEGER PRIMARY KEY AUTOINCREMENT',
        'mysql' => 'INTEGER AUTO_INCREMENT PRIMARY KEY',
        'pgsql' => 'SERIAL PRIMARY KEY',
    };
    $pdo->exec("CREATE TABLE pip_profiles (
        user_id INTEGER PRIMARY KEY,
        character_id VARCHAR(32) NOT NULL DEFAULT 'pip',
        brain_json TEXT NOT NULL,
        revision BIGINT NOT NULL DEFAULT 1,
        baseline_millionths BIGINT NOT NULL DEFAULT 0,
        lifetime_xp BIGINT NOT NULL DEFAULT 0,
        level INTEGER NOT NULL DEFAULT 1,
        momentum DOUBLE PRECISION NOT NULL DEFAULT 50,
        streak_days INTEGER NOT NULL DEFAULT 0,
        tidy_streak INTEGER NOT NULL DEFAULT 0,
        best_streak INTEGER NOT NULL DEFAULT 0,
        work_days_mask INTEGER NOT NULL DEFAULT 62,
        streak_cue_json TEXT NOT NULL,
        verified_ships INTEGER NOT NULL DEFAULT 0,
        positive_days INTEGER NOT NULL DEFAULT 0,
        independent_ships INTEGER NOT NULL DEFAULT 0,
        tidy_days INTEGER NOT NULL DEFAULT 0,
        settings_json TEXT NOT NULL,
        last_settled_day VARCHAR(10) NOT NULL DEFAULT '',
        updated_at BIGINT NOT NULL DEFAULT 0
    )".$engine);
    $pdo->exec("CREATE TABLE pip_events (
        id $id,
        owner_id INTEGER NOT NULL,
        task_id INTEGER NOT NULL,
        project_id INTEGER NOT NULL,
        event_type VARCHAR(32) NOT NULL,
        actor_id INTEGER NOT NULL DEFAULT 0,
        channel VARCHAR(16) NOT NULL DEFAULT 'web',
        source_ref VARCHAR(128) NOT NULL UNIQUE,
        meta_json TEXT NOT NULL,
        occurred_at BIGINT NOT NULL
    )".$engine);
    $pdo->exec('CREATE INDEX pip_events_owner ON pip_events(owner_id, occurred_at)');
    $pdo->exec('CREATE INDEX pip_events_task ON pip_events(task_id, occurred_at)');
    $pdo->exec("CREATE TABLE pip_task_awards (
        task_id INTEGER PRIMARY KEY,
        owner_id INTEGER NOT NULL,
        settled_day VARCHAR(10) NOT NULL,
        weight_millionths INTEGER NOT NULL,
        ranked_weight_millionths INTEGER NOT NULL DEFAULT 0,
        assisted INTEGER NOT NULL DEFAULT 0,
        artifact_ref VARCHAR(128) NULL UNIQUE,
        created_at BIGINT NOT NULL
    )".$engine);
    $pdo->exec("CREATE TABLE pip_daily_ledger (
        id $id,
        owner_id INTEGER NOT NULL,
        utc_day VARCHAR(10) NOT NULL,
        arrivals INTEGER NOT NULL DEFAULT 0,
        verified_count INTEGER NOT NULL DEFAULT 0,
        weight_millionths INTEGER NOT NULL DEFAULT 0,
        ranked_weight_millionths INTEGER NOT NULL DEFAULT 0,
        xp_awarded INTEGER NOT NULL DEFAULT 0,
        ranked_xp INTEGER NOT NULL DEFAULT 0,
        momentum DOUBLE PRECISION NOT NULL DEFAULT 50,
        baseline_millionths BIGINT NOT NULL DEFAULT 0,
        assisted INTEGER NOT NULL DEFAULT 0,
        streak_days INTEGER NOT NULL DEFAULT 0,
        tidy_streak INTEGER NOT NULL DEFAULT 0,
        lanparty_run_ref VARCHAR(64) NOT NULL DEFAULT '',
        lanparty_synced INTEGER NOT NULL DEFAULT 0,
        settled_at BIGINT NOT NULL DEFAULT 0,
        UNIQUE(owner_id, utc_day)
    )".$engine);
    $pdo->exec('CREATE TABLE pip_rule_overrides (
        user_id INTEGER PRIMARY KEY,
        rules_json TEXT NOT NULL,
        updated_at BIGINT NOT NULL DEFAULT 0
    )'.$engine);
    $pdo->exec("CREATE TABLE pip_agent_interactions (
        id $id,
        owner_id INTEGER NOT NULL,
        agent_id INTEGER NOT NULL,
        action VARCHAR(32) NOT NULL,
        occurred_at BIGINT NOT NULL
    )".$engine);
    $pdo->exec('CREATE INDEX pip_interactions_owner ON pip_agent_interactions(owner_id, occurred_at)');
}
