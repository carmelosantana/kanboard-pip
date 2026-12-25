<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Test;

use Kanboard\Core\Helper;
use Kanboard\Core\Http\Request;
use Kanboard\Core\Http\Route;
use Kanboard\Core\Http\Router;
use Kanboard\Core\Plugin\Hook;
use Kanboard\Core\Security\AccessMap;
use Kanboard\Core\Security\Role;
use Kanboard\Core\User\UserSession;
use Kanboard\Plugin\Pip\Plugin;
use PicoDb\Database;
use PHPUnit\Framework\TestCase;
use Pimple\Container;
use Symfony\Component\EventDispatcher\EventDispatcher;

final class PluginTest extends TestCase
{
    private const PLUGIN_DIR = __DIR__.'/..';

    private Container $container;

    protected function setUp(): void
    {
        $this->container = new Container();
        $this->container['hook'] = new Hook();
        $this->container['dispatcher'] = new EventDispatcher();
        $this->container['applicationAccessMap'] = (new AccessMap())
            ->setDefaultRole(Role::APP_PUBLIC)
            ->setRoleHierarchy(Role::APP_ADMIN, [Role::APP_MANAGER, Role::APP_USER]);
        $this->container['route'] = (new Route($this->container))->enable();
        $this->container['request'] = new Request($this->container);
        $this->container['helper'] = new Helper($this->container);
        $this->container['helper']->register('url', \Kanboard\Helper\UrlHelper::class);
    }

    private function userMenuRow(): array
    {
        return $this->listeners('harbor:user-menu:rows')[0]();
    }

    private function plugin(): Plugin
    {
        return new Plugin($this->container);
    }

    private function manifest(): array
    {
        return json_decode(file_get_contents(self::PLUGIN_DIR.'/plugin.json'), true, 512, JSON_THROW_ON_ERROR);
    }

    private function listeners(string $hook): array
    {
        return $this->container['hook']->getListeners($hook);
    }

    private function results(string $hook): array
    {
        $rows = [];
        foreach ($this->listeners($hook) as $listener) {
            $rows[] = $listener();
        }
        return array_merge([], ...$rows);
    }

    private function templates(string $hook): array
    {
        $paths = [];
        foreach ($this->listeners($hook) as $listener) {
            $paths[] = $listener['template'];
        }
        return $paths;
    }

    private function routerFor(string $plugin): Router
    {
        return new class ($this->container, $plugin) extends Router {
            public function __construct(Container $container, private string $pluginName)
            {
                parent::__construct($container);
            }

            public function getPlugin()
            {
                return $this->pluginName;
            }

            public function getController()
            {
                return 'PipController';
            }
        };
    }

    public function testMetadataMatchesPluginJson(): void
    {
        $manifest = $this->manifest();
        $plugin = $this->plugin();
        $this->assertSame($manifest['name'], $plugin->getPluginName());
        $this->assertSame($manifest['version'], $plugin->getPluginVersion());
        $this->assertSame($manifest['author'], $plugin->getPluginAuthor());
        $this->assertSame($manifest['license'], $plugin->getPluginLicense());
        $this->assertSame($manifest['homepage'], $plugin->getPluginHomepage());
        $this->assertSame($manifest['kanboard_version'], $plugin->getCompatibleVersion());
    }

    public function testPipControllerIsNeverPublic(): void
    {
        $this->plugin()->initialize();
        $map = $this->container['applicationAccessMap'];
        foreach (['show', 'popout', 'state', 'interact', 'rules', 'bosunsnooze', 'bosundismiss', 'toggle', 'unknown'] as $action) {
            $roles = $map->getRoles('pipcontroller', $action);
            $this->assertContains(Role::APP_USER, $roles, $action);
            $this->assertNotContains(Role::APP_PUBLIC, $roles, $action);
            $this->assertNotContains(Role::APP_MANAGER, $roles, $action);
        }
        $this->assertContains(Role::APP_PUBLIC, $map->getRoles('othercontroller', 'show'), 'The map default is untouched');
    }

    public function testRoutes(): void
    {
        $this->plugin()->initialize();
        $expected = [
            'pip' => 'show', 'pip/popout' => 'popout', 'pip/state' => 'state', 'pip/interact' => 'interact',
            'pip/rules' => 'rules', 'pip/bosun/snooze' => 'bosunSnooze', 'pip/bosun/dismiss' => 'bosunDismiss',
        ];
        foreach ($expected as $path => $action) {
            $route = $this->container['route']->findRoute($path);
            $this->assertSame('PipController', $route['controller'], $path);
            $this->assertSame($action, $route['action'], $path);
            $this->assertSame('Pip', $route['plugin'], $path);
        }
        $this->assertNotSame('PipController', $this->container['route']->findRoute('pip/unknown')['controller']);
    }

    public function testServicesAreLazyAndNamed(): void
    {
        $this->plugin()->initialize();
        foreach (array_keys(Plugin::SERVICES) as $key) {
            $this->assertTrue(isset($this->container[$key]), $key);
            $this->assertInstanceOf(\Closure::class, $this->container->raw($key), $key);
        }
        $this->assertInstanceOf(\Kanboard\Plugin\Pip\Model\RuleLoader::class, $this->container['pipRuleLoader']);
        $this->assertInstanceOf(\Kanboard\Plugin\Pip\Model\DecisionEngine::class, $this->container['pipDecisionEngine']);
    }

    public function testBoardEventsReachTheSubscriberOnce(): void
    {
        $plugin = $this->plugin();
        $plugin->initialize();
        $plugin->onStartup();
        $plugin->initialize();
        $this->assertSame(1, $this->subscriberRegistrations());
        $this->assertNotSame([], $this->container['dispatcher']->getListeners(), 'The subscriber listens to board events');
    }

    private function subscriberRegistrations(): int
    {
        $subscribers = [];
        foreach ($this->container['dispatcher']->getListeners() as $event => $listeners) {
            foreach ($listeners as $listener) {
                if (is_array($listener) && $listener[0] instanceof \Kanboard\Plugin\Pip\Subscriber\BoardEventSubscriber) {
                    $subscribers[] = [$event, $listener[1]];
                }
            }
        }
        return count(array_unique($subscribers));
    }

    public function testLayoutAssets(): void
    {
        $plugin = $this->plugin();
        $plugin->initialize();
        $this->assertSame(['plugins/Pip/Assets/css/pip.css'], $this->templates('template:layout:css'));
        $this->assertSame([
            'plugins/Pip/Assets/js/pip-engine.js',
            'plugins/Pip/Assets/js/pip-copy.js',
            'plugins/Pip/Assets/js/pip-room.js',
            'plugins/Pip/Assets/js/pip-glass.js',
            'plugins/Pip/Assets/js/pip-renderer.js',
            'plugins/Pip/Assets/js/pip-ghost.js',
            'plugins/Pip/Assets/js/pip-overlay.js',
        ], $this->templates('template:layout:js'));
        foreach ($this->templates('template:layout:css') + $this->templates('template:layout:js') as $path) {
            $this->assertFileExists(self::PLUGIN_DIR.'/'.substr($path, strlen('plugins/Pip/')), $path);
        }
    }

    public function testStudioScriptLoadsOnlyOnPipRoutes(): void
    {
        $this->container['router'] = $this->routerFor('BoardViewController');
        $plugin = $this->plugin();
        $plugin->initialize();
        $plugin->onStartup();
        $this->assertNotContains('plugins/Pip/Assets/js/pip-studio.js', $this->templates('template:layout:js'));

        $this->container['router'] = $this->routerFor('Pip');
        (new Plugin($this->container))->onStartup();
        $scripts = $this->templates('template:layout:js');
        $this->assertSame(1, count(array_keys($scripts, 'plugins/Pip/Assets/js/pip-studio.js', true)));
        $this->assertSame('plugins/Pip/Assets/js/pip-studio.js', end($scripts));
    }

    public function testOverlayConfigOnlyForSignedInUsers(): void
    {
        $this->plugin()->initialize();
        $bottom = $this->listeners('template:layout:bottom');
        $this->assertCount(1, $bottom);
        $this->assertSame('Pip:layout/overlay', $bottom[0]['template']);

        $this->assertSame([], ($bottom[0]['callable'])());

        $this->signedIn(2);
        $this->container['token'] = new class {
            public array $issued = [];
            public function getReusableCSRFToken()
            {
                return $this->issued[] = 'pcsrf-'.count($this->issued);
            }
        };
        $context = ($bottom[0]['callable'])();
        $this->assertSame(['pip_hidden', 'pip_config_json'], array_keys($context));
        $this->assertFalse($context['pip_hidden']);
        $config = json_decode($context['pip_config_json'], true, 512, JSON_THROW_ON_ERROR);
        $this->assertSame('pcsrf-0', $config['csrf_token']);
        $this->assertSame('pip:bus', $config['channel']);
        $this->assertStringNotContainsString('<', $context['pip_config_json']);
        $this->assertSame(['state', 'interact', 'rules', 'popout', 'studio', 'bosun_snooze', 'bosun_dismiss'],
            array_keys($config['endpoints']));
        $this->assertSame(count($config['endpoints']), count(array_unique($config['endpoints'], SORT_REGULAR)), 'Each endpoint is its own URL');
        foreach ($config['endpoints'] as $action => $url) {
            $this->assertNotSame('', $url, "$action has a URL");
            $this->assertStringNotContainsString('://', $url, "$action is a same-origin URL");
            $this->assertDoesNotMatchRegularExpression('~^(?:[^/?]*:)?//~', $url, "$action cannot name another host");
        }
    }

    public function testTemplateHooks(): void
    {
        $this->plugin()->initialize();
        $this->assertSame('Pip:header/dropdown', $this->templates('template:header:dropdown')[0]);
        $this->assertSame('Pip:header/status', $this->templates('template:harbor:header:status')[0]);
    }

    public function testHarborAppLauncherEntry(): void
    {
        $this->plugin()->initialize();
        $this->assertSame([[
            'id' => 'pip.studio',
            'label' => 'Pip',
            'icon' => 'paw',
            'order' => 35,
            'keywords' => ['pet', 'virtual pet', 'studio'],
            'route' => ['PipController', 'show', 'plugin' => 'Pip'],
        ]], $this->results('kit:apps'));
    }

    public function testHarborUserMenuRowIsValid(): void
    {
        $this->plugin()->initialize();
        $this->assertSame([], $this->userMenuRow(), 'No row is offered or read for a signed-out request');

        $this->signedIn(2);
        $row = $this->userMenuRow();
        foreach (['label', 'plugin', 'controller', 'action', 'current', 'options'] as $key) {
            $this->assertArrayHasKey($key, $row, $key);
        }
        $this->assertSame('Pip', $row['plugin']);
        $this->assertSame('PipController', $row['controller']);
        $this->assertContains($row['current'], array_keys($row['options']));
        $this->assertSame(['visible' => 'Shown', 'hidden' => 'Hidden'], $row['options']);

        $this->signedIn(3);
        $this->container['pipStore']->saveProfile(3, ['settings_json' => '{"hidden":true}']);
        $this->assertSame('hidden', $this->userMenuRow()['current']);
    }

    /** A signed-in session and a Pip database for the hooks that read the viewer's settings. */
    private function signedIn(int $userId): void
    {
        $this->container['db'] = new Database(['driver' => 'sqlite', 'filename' => ':memory:']);
        require_once self::PLUGIN_DIR.'/Schema/Sqlite.php';
        \Kanboard\Plugin\Pip\Schema\version_1($this->container['db']->getConnection());
        $this->container['userSession'] = new class ($userId) extends UserSession {
            public function __construct(private int $id)
            {
            }

            public function isLogged()
            {
                return true;
            }

            public function getId()
            {
                return $this->id;
            }
        };
    }

    public function testSwitchboardCommands(): void
    {
        $this->plugin()->initialize();
        $commands = $this->results('switchboard:commands');
        $this->assertSame([
            'pip.toggle' => 'Summon/Hide Pip',
            'pip.ghost' => 'Toggle Ghost Card-Walk',
            'pip.popout' => 'Open Pip Popout',
            'pip.studio' => 'Open Pip Studio',
            'pip.praise' => 'Praise Pip',
            'pip.snooze' => 'Snooze Pip Nudges',
        ], array_column($commands, 'title', 'id'));
        foreach ($commands as $command) {
            $this->assertContains($command['risk'], ['read', 'reversible'], $command['id']);
            $this->assertSame(Role::APP_USER, $command['permission']);
            $this->assertSame('Pip', $command['group']);
            $target = $command['target'];
            if ($target['kind'] === 'handler') {
                $this->assertIsCallable($target['handler']);
            } else {
                $this->assertSame('route', $target['kind']);
                $this->assertSame(['plugin' => 'Pip'], $target['params']);
            }
        }
        $targets = [];
        foreach ($commands as $command) {
            $targets[$command['id']] = $command['target']['kind'];
        }
        $this->assertSame('route', $targets['pip.popout']);
        $this->assertSame(['PipController', 'popout'], [$commands[2]['target']['controller'], $commands[2]['target']['action']]);
        $this->assertSame(['PipController', 'show'], [$commands[3]['target']['controller'], $commands[3]['target']['action']]);
    }

    public function testForemanJobSweepsThroughTheSettlementService(): void
    {
        $this->plugin()->initialize();
        $jobs = $this->results('foreman:jobs');
        $this->assertSame(['pip.settle'], array_column($jobs, 'id'));
        $this->assertSame('Pip', $jobs[0]['plugin']);
        $this->assertIsCallable($jobs[0]['run']);
        $this->assertGreaterThanOrEqual(60, $jobs[0]['interval']);
        $this->assertGreaterThan(0, $jobs[0]['budget']);

        $calls = [];
        $this->container['pipSettlement'] = new class ($calls) {
            public array $calls = [];
            public function __construct(array &$calls)
            {
                $this->calls = &$calls;
            }
            public function sweep(int $deadline, string $trigger): array
            {
                $this->calls[] = [$deadline, $trigger];
                return $this->calls;
            }
        };
        $this->assertSame([[1700000000, 'daily']], $jobs[0]['run'](1700000000, 'daily'));
    }

    public function testMcpToolsManifestMatchesMcpServerContract(): void
    {
        $manifest = json_decode((string) file_get_contents(__DIR__.'/../mcp-tools.json'), true, 64, JSON_THROW_ON_ERROR);
        $this->assertSame('Pip', $manifest['plugin']);
        $this->assertCount(2, $manifest['tools']);
        foreach ($manifest['tools'] as $tool) {
            foreach ($tool['actions'] as $action) {
                $this->assertSame([], $action['errors'], 'McpServer requires empty or integer-coded errors');
                $this->assertNotContains('action', $action['params']['required'], 'action is reserved by McpServer');
            }
        }
        $this->assertSame(['gesture'], $manifest['tools'][1]['actions'][0]['params']['required']);
    }

    public function testAiConnectorFeature(): void
    {
        $this->plugin()->initialize();
        $this->assertSame([[
            'id' => 'pip.flavor',
            'label' => 'Optional post-decision Pip flavor text',
            'plugin' => 'Pip',
        ]], $this->results('aiconnector:features'));
    }

    public function testLanPartyGameIsRegisteredOnceWhateverTheLoadOrder(): void
    {
        $entry = ['plugin' => 'Pip', 'path' => realpath(self::PLUGIN_DIR).'/Games/pip'];
        $this->plugin()->initialize();
        $this->assertSame([$entry], $this->container['lanpartyGames']);
        $plugin = $this->plugin();
        $plugin->onStartup();
        $plugin->initialize();
        $plugin->onStartup();
        $this->assertSame([$entry], $this->container['lanpartyGames']);

        $other = ['plugin' => 'LanParty', 'path' => '/elsewhere/Games/pop'];
        $this->container['lanpartyGames'] = [$other];
        (new Plugin($this->container))->onStartup();
        $this->assertSame([$other, $entry], $this->container['lanpartyGames']);
    }

    public function testJsonRpcAndMcpExposeTheSameClosedProcedures(): void
    {
        $this->container['api'] = new \JsonRPC\Server();
        $this->plugin()->initialize();
        $handlers = $this->plugin()->getMcpHandlers();
        $this->assertSame(['pet_status', 'pet_interact'], array_keys($handlers));
        foreach ($handlers as $handler) {
            $this->assertIsCallable($handler);
        }
        $server = $this->container['api'];
        $procedures = $server->getProcedureHandler();
        $this->assertSame(['ok' => false, 'error' => 'unauthorized'], $procedures->executeProcedure('petStatus'));
        $this->assertSame(['ok' => false, 'error' => 'unknown_action'], $procedures->executeProcedure('petInteract', ['grant_xp']));
    }

    public function testGameManifestFollowsTheLaunchOutContract(): void
    {
        $dir = self::PLUGIN_DIR.'/Games/pip';
        $game = json_decode(file_get_contents($dir.'/game.json'), true, 64, JSON_THROW_ON_ERROR);
        $this->assertFalse(array_key_exists('entry', $game), 'Launch-out games carry no entry page');
        $this->assertFalse(isset($game['scoring']['min_seconds']), 'Launch-out scores are not timed runs');
        $this->assertSame([
            'slug' => 'pip', 'title' => 'Pip', 'tagline' => 'A 1-bit pixel pet fueled by verified work.',
            'version' => $this->manifest()['version'], 'kind' => 'original', 'licence' => 'MIT', 'content_licence' => 'CC-BY-4.0',
            'launch' => ['plugin' => 'Pip', 'controller' => 'PipController', 'action' => 'show'],
            'art' => ['cover' => 'cover.svg', 'hero' => 'hero.svg'],
            'players' => ['min' => 1, 'max' => 1], 'modes' => ['solo', 'async'],
            'scoring' => ['order' => 'high', 'unit' => 'day XP', 'max' => 99, 'ruleset' => 'pet-1', 'modes' => [['id' => 'daily', 'label' => 'Best verified day']], 'shared' => false],
            'files' => [],
        ], $game);

        $method = new \ReflectionMethod(\Kanboard\Plugin\Pip\Controller\PipController::class, 'show');
        $this->assertTrue($method->isPublic(), 'The launch target is a public action');
    }

    public function testGameFolderOnlyShipsServeableStaticFiles(): void
    {
        $dir = self::PLUGIN_DIR.'/Games/pip';
        $found = array_values(array_diff(scandir($dir), ['.', '..']));
        sort($found);
        $this->assertSame(['cover.svg', 'game.json', 'hero.svg'], $found);
        foreach (['cover.svg', 'hero.svg', 'game.json'] as $name) {
            $this->assertFalse(is_link($dir.'/'.$name), $name);
            $this->assertDoesNotMatchRegularExpression('/\A(?|data|.*\.(?:php\d?|phtml|phar|phps|log|sqlite))\z/i', $name);
        }
    }

    public function testGameArtIsTextlessOneBitPixelArt(): void
    {
        foreach (['cover.svg' => [240, 360], 'hero.svg' => [420, 180]] as $file => [$width, $height]) {
            $xml = simplexml_load_string(file_get_contents(self::PLUGIN_DIR.'/Games/pip/'.$file));
            $this->assertNotFalse($xml, $file);
            $this->assertSame('svg', $xml->getName(), $file);
            $this->assertSame(sprintf('0 0 %d %d', $width, $height), (string) $xml['viewBox'], $file);
            $this->assertSame([], $xml->xpath('//text'), $file.' carries no text');
            $this->assertSame([], $xml->xpath('//script|//foreignObject|//image|//*[@onclick or @onload or @href]'), $file);
            $paint = implode(' ', array_map('strval', $xml->xpath('//@fill | //@stroke')));
            preg_match_all('/#[0-9a-fA-F]{3,8}\b/', $paint, $colors);
            $this->assertSame([], array_diff(array_unique(array_map('strtolower', $colors[0])), ['#1b1a17', '#ece6d8']), $file.' uses only the Beige Factory palette');
            $this->assertNotEmpty($colors[0]);
            $this->assertNotEmpty($xml->xpath('//*[@shape-rendering="crispEdges"]'), $file.' stays crisp when scaled');
        }
    }
}
