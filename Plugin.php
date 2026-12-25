<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip;

use Kanboard\Core\Plugin\Base;
use Kanboard\Core\Security\Role;
use Kanboard\Plugin\Pip\Api\PipProcedure;
use Kanboard\Plugin\Pip\Controller\PipController;
use Kanboard\Plugin\Pip\Model\DecisionEngine;
use Kanboard\Plugin\Pip\Model\EcosystemAdapter;
use Kanboard\Plugin\Pip\Model\PetStore;
use Kanboard\Plugin\Pip\Model\RuleLoader;
use Kanboard\Plugin\Pip\Model\SettlementService;
use Kanboard\Plugin\Pip\Model\SnapshotBuilder;
use Kanboard\Plugin\Pip\Subscriber\BoardEventSubscriber;
use Pimple\Container;

final class Plugin extends Base
{
    /** Container services, each built on first use. */
    public const SERVICES = [
        'pipRuleLoader' => RuleLoader::class,
        'pipDecisionEngine' => DecisionEngine::class,
        'pipStore' => 'PetStore',
        'pipSettlement' => 'SettlementService',
        'pipEcosystem' => EcosystemAdapter::class,
        'pipSnapshot' => SnapshotBuilder::class,
    ];

    public const STUDIO_SCRIPT = 'plugins/Pip/Assets/js/pip-studio.js';
    public const LANPARTY_GAME = ['plugin' => 'Pip', 'path' => __DIR__.'/Games/pip'];

    private const LAYOUT_SCRIPTS = [
        'pip-engine.js',
        'pip-copy.js',
        'pip-room.js',
        'pip-glass.js',
        'pip-renderer.js',
        'pip-ghost.js',
        'pip-overlay.js',
    ];

    public function initialize(): void
    {
        $container = $this->container;
        $container['pipRuleLoader'] = static fn (Container $c): RuleLoader => new RuleLoader($c);
        $container['pipDecisionEngine'] = static fn (Container $c): DecisionEngine => new DecisionEngine($c['pipRuleLoader']->load());
        $container['pipStore'] = static fn (Container $c): PetStore => new PetStore($c);
        $container['pipSettlement'] = static fn (Container $c): SettlementService => new SettlementService($c);
        $container['pipEcosystem'] = static fn (Container $c): EcosystemAdapter => new EcosystemAdapter($c);
        $container['pipSnapshot'] = static fn (Container $c): SnapshotBuilder => new SnapshotBuilder($c);

        $this->registerLanPartyGame();

        if (isset($container['dispatcher'])) {
            $this->dispatcher->addSubscriber(new BoardEventSubscriber($container));
        }

        if (isset($container['route'])) {
            $this->registerRoutes();
        }
        if (isset($container['applicationAccessMap'])) {
            // Every Pip action serves the signed-in pet owner. Nothing is public.
            $this->applicationAccessMap->add('PipController', '*', Role::APP_USER);
        }

        if (isset($container['api'])) {
            $procedure = new PipProcedure($container);
            $this->api->getProcedureHandler()
                ->withCallback('petStatus', $procedure->petStatus(...))
                ->withCallback('petInteract', $procedure->petInteract(...));
        }

        $this->registerHooks();
    }

    public function onStartup(): void
    {
        // Kanboard may load Pip before LAN Party, so the game registration runs again here.
        $this->registerLanPartyGame();

        // Core's asset hook takes static paths: add the Studio script once the router knows the page.
        if (isset($this->container['router']) && strcasecmp($this->router->getPlugin(), 'Pip') === 0) {
            $this->hook->on('template:layout:js', ['template' => self::STUDIO_SCRIPT]);
        }
    }

    private function registerRoutes(): void
    {
        $routes = [
            'pip' => 'show',
            'pip/popout' => 'popout',
            'pip/state' => 'state',
            'pip/interact' => 'interact',
            'pip/rules' => 'rules',
            'pip/bosun/snooze' => 'bosunSnooze',
            'pip/bosun/dismiss' => 'bosunDismiss',
        ];
        foreach ($routes as $path => $action) {
            $this->route->addRoute($path, 'PipController', $action, 'Pip');
        }
    }

    private function registerLanPartyGame(): void
    {
        $games = $this->container['lanpartyGames'] ?? [];
        if (!in_array(self::LANPARTY_GAME, $games, true)) {
            $games[] = self::LANPARTY_GAME;
        }
        $this->container['lanpartyGames'] = $games;
    }

    private function registerHooks(): void
    {
        $this->hook->on('template:layout:css', ['template' => 'plugins/Pip/Assets/css/pip.css']);
        foreach (self::LAYOUT_SCRIPTS as $script) {
            $this->hook->on('template:layout:js', ['template' => 'plugins/Pip/Assets/js/'.$script]);
        }

        $container = $this->container;
        $this->hook->on('template:layout:bottom', [
            'template' => 'Pip:layout/overlay',
            'callable' => static function () use ($container): array {
                if (!isset($container['userSession']) || !$container['userSession']->isLogged()) {
                    return [];
                }
                if (isset($container['router'])
                    && strcasecmp((string) $container['router']->getPlugin(), 'Pip') === 0
                    && strcasecmp((string) $container['router']->getController(), 'PipController') === 0) {
                    return ['pip_hidden' => true, 'pip_config_json' => '{}'];
                }
                $ctrl = new PipController($container);
                $userId = (int) $container['userSession']->getId();
                return [
                    'pip_hidden' => (bool) ($ctrl->settings($userId)['hidden'] ?? false),
                    'pip_config_json' => $ctrl->configJson(),
                ];
            },
        ]);
        $this->hook->on('template:header:dropdown', ['template' => 'Pip:header/dropdown']);
        $this->hook->on('template:harbor:header:status', ['template' => 'Pip:header/status']);

        $this->hook->on('kit:apps', static fn (): array => [[
            'id' => 'pip.studio',
            'label' => 'Pip',
            'icon' => 'paw',
            'order' => 35,
            'keywords' => ['pet', 'virtual pet', 'studio'],
            'route' => ['PipController', 'show', 'plugin' => 'Pip'],
        ]]);

        $this->hook->on('harbor:user-menu:rows', function (): array {
            if (!isset($this->container['userSession']) || !$this->userSession->isLogged()) {
                return [];
            }
            try {
                $hidden = (new PipController($this->container))->settings($this->userSession->getId())['hidden'];
            } catch (\Throwable) {
                return [];
            }
            return [
                'label' => t('Pip'),
                'plugin' => 'Pip',
                'controller' => 'PipController',
                'action' => 'toggle',
                'current' => $hidden ? 'hidden' : 'visible',
                'options' => ['visible' => t('Shown'), 'hidden' => t('Hidden')],
            ];
        });

        $this->hook->on('switchboard:commands', $this->switchboardCommands(...));
        $this->hook->on('foreman:jobs', $this->foremanJobs(...));
        $this->hook->on('aiconnector:features', static fn (): array => [[
            'id' => 'pip.flavor',
            'label' => t('Optional post-decision Pip flavor text'),
            'plugin' => 'Pip',
        ]]);
    }

    /** @return list<array{id: string, title: string, group: string, risk: string, permission: string, target: array}> */
    private function switchboardCommands(): array
    {
        $container = $this->container;
        // The palette runs handlers on the server. Each one applies the intent for the
        // signed-in user and reports the result; none of them can act on another pet.
        $handler = static function (Container $container, string $action, string $done): \Closure {
            return static function (array $user) use ($container, $action, $done): array {
                $result = (new PipController($container))->intent((int) ($user['id'] ?? 0), $action);
                return ['type' => 'toast', 'message' => ($result['ok'] ?? false) === false
                    ? t('Pip could not do that right now.')
                    : $done];
            };
        };

        $command = static fn (string $id, string $title, array $target): array => [
            'id' => $id,
            'title' => t($title),
            'group' => 'Pip',
            'risk' => in_array($target['kind'], ['route', 'modal'], true) ? 'read' : 'reversible',
            'permission' => Role::APP_USER,
            'target' => $target,
        ];
        $route = static fn (string $action): array => ['kind' => 'route', 'controller' => 'PipController', 'action' => $action, 'params' => ['plugin' => 'Pip']];

        return [
            $command('pip.toggle', 'Summon/Hide Pip', ['kind' => 'handler', 'handler' => $handler($container, 'toggle', t('Pip updated.'))]),
            $command('pip.ghost', 'Toggle Ghost Card-Walk', ['kind' => 'handler', 'handler' => $handler($container, 'toggle_ghost', t('Pip updated.'))]),
            $command('pip.popout', 'Open Pip Popout', $route('popout')),
            $command('pip.studio', 'Open Pip Studio', $route('show')),
            $command('pip.praise', 'Praise Pip', ['kind' => 'handler', 'handler' => $handler($container, 'pat', t('Pip is pleased.'))]),
            $command('pip.snooze', 'Snooze Pip Nudges', ['kind' => 'handler', 'handler' => $handler($container, 'snooze', t('Pip will stay quiet for a while.'))]),
        ];
    }

    private function foremanJobs(): array
    {
        $container = $this->container;
        return [[
            'id' => 'pip.settle',
            'plugin' => 'Pip',
            'title' => t('Settle Pip verified days'),
            'interval' => 3600,
            'budget' => 20,
            'run' => static function (int $deadline, string $trigger) use ($container): array {
                if (!isset($container['pipSettlement'])) {
                    return ['status' => 'failed', 'summary' => 'Pip settlement is unavailable'];
                }
                return $container['pipSettlement']->sweep($deadline, $trigger);
            },
        ]];
    }

    public function getMcpHandlers(): array
    {
        return PipProcedure::mcpHandlers(new PipProcedure($this->container));
    }

    public function getPluginName(): string
    {
        return 'Pip';
    }

    public function getPluginDescription(): string
    {
        return 'A monochromatic 1-bit virtual pet fueled by verified Kanboard work.';
    }

    public function getPluginVersion(): string
    {
        return '0.1.0';
    }

    public function getPluginAuthor(): string
    {
        return 'Carmelo Santana';
    }

    public function getPluginLicense(): string
    {
        return 'MIT';
    }

    public function getPluginHomepage(): string
    {
        return 'https://github.com/carmelosantana/kanboard-pip';
    }

    public function getCompatibleVersion(): string
    {
        return '>=1.2.47';
    }
}
