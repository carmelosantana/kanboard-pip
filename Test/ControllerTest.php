<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Test;

use Kanboard\Core\Http\Request;
use Kanboard\Core\Http\Response;
use Kanboard\Core\Plugin\Loader;
use Kanboard\Model\UserModel;
use Kanboard\Plugin\Pip\Controller\PipController;
use Kanboard\Plugin\Pip\Model\PetStore;
use KanboardTests\units\Base;
use PDO;

final class ControllerTest extends Base
{
    private const ACTIONS = ['show', 'popout', 'state', 'interact', 'rules', 'bosunSnooze', 'bosunDismiss'];

    private int $user;
    private string $csrf;
    private object $snapshot;
    private object $ecosystem;
    private object $response;
    private object $template;

    protected function setUp(): void
    {
        parent::setUp();
        $this->container['request'] = new Request($this->container);

        $loader = new Loader($this->container);
        $this->container['pluginLoader'] = $loader;
        $loader->initializePlugin('Pip');
        $this->assertInstanceOf(\Kanboard\Plugin\Pip\Plugin::class, $loader->getPlugins()['Pip'] ?? null, 'initialize() must survive the core loader');

        // The controller is tested against fixed ecosystem answers; SnapshotBuilder and
        // EcosystemAdapter have their own suites.
        $this->snapshot = new class {
            public array $calls = [];
            public array $result = [
                'values' => ['veil.active' => false, 'board.global.idle_hours' => 24],
                'ui_context' => ['safe_copy' => false, 'stale_target' => ['task_id' => 9, 'title' => 'T9']],
            ];
            public function build(int $userId, ?int $projectId = null, array $telemetry = [], ?int $now = null): array
            {
                $this->calls[] = [$userId, $projectId, $telemetry, $now];
                return $this->result;
            }
        };
        $this->ecosystem = new class {
            public array $audits = [];
            public array $summary = ['enabled' => true, 'healthy' => true, 'open_findings' => 2, 'oldest_overdue_days' => 1.5];
            public function bosunSummary(int $userId, int $now): array
            {
                return $this->summary;
            }
            public function auditEvent(string $event, int $userId, array $context = []): void
            {
                $this->audits[] = [$event, $userId, $context];
            }
        };
        $this->container['pipSnapshot'] = $this->snapshot;
        $this->container['pipEcosystem'] = $this->ecosystem;

        $users = new UserModel($this->container);
        $this->user = $users->create(['username' => 'pip_owner']);
        $this->container['userSession']->initialize($users->getById($this->user));
        $this->csrf = $this->container['token']->getReusableCSRFToken();
    }

    /** @return array{0: int, 1: array|null, 2: array} status, decoded JSON (null for HTML), headers */
    private function call(string $action, string $method = 'GET', ?string $body = null, array $form = [], array $query = [], array $server = []): array
    {
        $headers = [];
        $this->response = new class ($this->container, $headers) extends Response {
            public int $status = 200;
            public string $body = '';
            public array $headers = [];

            public function __construct($container, array &$headers)
            {
                parent::__construct($container);
            }

            public function withHeader($header, $value)
            {
                $this->headers[$header] = $value;
                return parent::withHeader($header, $value);
            }

            public function withStatusCode($statusCode)
            {
                $this->status = $statusCode;
                return parent::withStatusCode($statusCode);
            }

            public function withBody($body)
            {
                $this->body = $body;
                return parent::withBody($body);
            }

            public function send()
            {
            }
        };
        $this->container['response'] = $this->response;
        $body ??= $form === [] ? '' : http_build_query($form);
        $request = $this->getMockBuilder(Request::class)
            ->setConstructorArgs([$this->container, ['REQUEST_METHOD' => $method, 'CONTENT_LENGTH' => (string) strlen($body)] + $server, $query, $form])
            ->onlyMethods(['getBody'])
            ->getMock();
        $request->method('getBody')->willReturn($body);
        $this->container['request'] = $request;

        (new PipController($this->container))->$action();

        $decoded = json_decode((string) $this->response->body, true);
        return [$this->response->status, is_array($decoded) ? $decoded : null, $this->response->headers];
    }

    private function sign(array $payload): string
    {
        return json_encode(['csrf_token' => $this->csrf] + $payload, JSON_THROW_ON_ERROR);
    }

    private function store(): PetStore
    {
        return $this->container['pipStore'];
    }

    private function settings(): array
    {
        return json_decode($this->store()->getOrCreateProfile($this->user)['settings_json'], true, JSON_THROW_ON_ERROR)
            + ['view' => 'paper', 'hidden' => false];
    }

    public function testEveryActionRefusesARequestWithoutASessionUser(): void
    {
        $this->container['userSession']->initialize([]);
        $signed = $this->sign(['action' => 'pat', 'rules' => ['policy' => []], 'finding_id' => 1]);
        foreach (self::ACTIONS as $action) {
            foreach (['GET' => '', 'POST' => $signed] as $method => $body) {
                [$status, $json] = $this->call($action, $method, $body);
                $this->assertSame(403, $status, $action.' '.$method);
                $this->assertSame('no-store', $this->response->headers['Cache-Control'], $action);
                if (in_array($action, ['show', 'popout'], true)) {
                    $this->assertNull($json, 'A page refusal is not a JSON API answer');
                    $this->assertStringContainsString('Forbidden', $this->response->body, $action);
                } else {
                    $this->assertSame('forbidden', $json['error']['code'], $action);
                }
            }
        }
        $this->assertSame(0, (int) $this->container['db']->table('pip_profiles')->count());
    }

    public function testPostRoutesRefuseAForgedTokenBeforeDoingAnything(): void
    {
        // Bodies without this session's token must never reach a pet row.
        $tampered = [
            'interact' => str_replace($this->csrf, str_rot13($this->csrf), $this->sign(['action' => 'pat'])),
            'rules' => '{"csrf_token":"forged","rules":{"policy":{"snooze_s":60}}}',
            'bosunSnooze' => str_replace($this->csrf, '', $this->sign(['finding_id' => 3])),
            'bosunDismiss' => json_encode(['finding_id' => 3], JSON_THROW_ON_ERROR),
        ];
        foreach ($tampered as $action => $body) {
            $status = $this->call($action, 'POST', $body)[0];
            $this->assertSame(403, $status, $action);
        }
        $this->assertSame(0, (int) $this->container['db']->table('pip_profiles')->count(), 'No pet row is created by a forged request');
        $this->assertNull($this->store()->getRuleOverride($this->user));
    }

    public function testPostRoutesAcceptTheReusableTokenFromAHeaderOrAForm(): void
    {
        $header = $this->call('interact', 'POST', json_encode(['action' => 'set_schedule', 'work_days_mask' => 32], JSON_THROW_ON_ERROR),
            [], [], ['HTTP_X_CSRF_TOKEN' => $this->csrf]);
        $this->assertSame(200, $header[0]);
        $this->assertSame(32, (int) $this->store()->getOrCreateProfile($this->user)['work_days_mask']);

        $form = $this->call('interact', 'POST', form: ['csrf_token' => $this->csrf, 'action' => 'set_schedule', 'work_days_mask' => '127']);
        $this->assertSame(200, $form[0]);
        $this->assertSame(127, (int) $this->store()->getOrCreateProfile($this->user)['work_days_mask']);
    }

    public function testWriteRoutesRefuseOtherMethods(): void
    {
        $this->assertSame(405, $this->call('interact', 'GET', query: ['csrf_token' => $this->csrf, 'action' => 'pat'])[0]);
        $this->assertSame(405, $this->call('rules', 'GET', query: ['csrf_token' => $this->csrf, 'reset' => '1'])[0]);
        $this->assertSame(405, $this->call('bosunSnooze', 'GET', query: ['csrf_token' => $this->csrf, 'finding_id' => 1])[0]);
        $this->assertSame(0, (int) $this->container['db']->table('pip_profiles')->count());
    }

    public function testInteractRunsOnlyTheClosedAllowlist(): void
    {
        foreach (['give_xp', 'set_lifetime_xp', 'PAT', 'pat ', 'interact', 'toggle', 'toggle_ghost', '', ['pat'], 1] as $action) {
            [$status, $json] = $this->call('interact', 'POST', $this->sign(['action' => $action]));
            $this->assertSame(400, $status, json_encode($action));
            $this->assertSame('unknown_action', $json['error']['code'], json_encode($action));
        }
        $this->assertSame(0, (int) $this->container['db']->table('pip_profiles')->count(), 'A rejected action touches no pet');
    }

    public function testInteractRejectsValuesOutsideTheRules(): void
    {
        foreach ([['set_view', ['view' => 'inverted']], ['set_view', []], ['set_character', ['character_id' => '../pip']],
            ['set_character', ['character_id' => 'nope']], ['set_schedule', ['work_days_mask' => 128]], ['set_schedule', ['work_days_mask' => -1]],
            ['set_schedule', ['work_days_mask' => '32 days']], ['set_schedule', ['work_days_mask' => 1.5]], ['set_schedule', []]] as [$action, $params]) {
            [$status, $json] = $this->call('interact', 'POST', $this->sign(['action' => $action] + $params));
            $this->assertSame(400, $status, $action.' '.json_encode($params));
            $this->assertSame('invalid_value', $json['error']['code'], $action);
        }
        $profile = $this->store()->getOrCreateProfile($this->user);
        $this->assertSame('paper', $this->settings()['view']);
        $this->assertSame('pip', $profile['character_id']);
        $this->assertSame(62, (int) $profile['work_days_mask']);
    }

    public function testInteractKeepsSettingsOnTheServerForTheSessionUserOnly(): void
    {
        [$status, $state] = $this->call('interact', 'POST', $this->sign(['action' => 'set_view', 'view' => 'ghost', 'user_id' => 999]));
        $this->assertSame(200, $status);
        $this->assertSame('ghost', $this->settings()['view']);
        $this->assertSame('ghost', $state['settings']['view']);
        $this->assertFalse($this->settings()['hidden']);

        $this->assertSame(200, $this->call('interact', 'POST', $this->sign(['action' => 'set_view', 'view' => 'document_pip']))[0]);
        $this->assertSame('ghost', $this->settings()['view'], 'Transient PiP surfaces never overwrite the saved in-page view');
        $this->assertSame(200, $this->call('interact', 'POST', form: ['csrf_token' => $this->csrf, 'action' => 'set_character', 'character_id' => 'pip'])[0]);
        $this->assertSame(200, $this->call('interact', 'POST', $this->sign(['action' => 'set_schedule', 'work_days_mask' => 0]))[0]);
        $profile = $this->store()->getOrCreateProfile($this->user);
        $this->assertSame(0, (int) $profile['work_days_mask']);
        $this->assertSame('pip', $profile['character_id']);
        $this->assertSame(0, (int) $this->container['db']->table('pip_profiles')->eq('user_id', 999)->count(), 'A user id in the payload selects no other pet');
    }

    public function testCareAdvancesTheBrainAndNeverMintsXp(): void
    {
        $before = $this->store()->getOrCreateProfile($this->user);
        foreach (['pat', 'play', 'feed'] as $action) {
            [$status, $state] = $this->call('interact', 'POST', $this->sign(['action' => $action]));
            $this->assertSame(200, $status, $action);
            $this->assertTrue($state['ok']);
            $this->assertSame($action, $state['action']);
            $this->assertArrayHasKey('mode', $state['decision']);
            $this->assertArrayHasKey('trace', $state);
            $this->assertSame([], $state['facts']['events'], 'An interaction is answered once and never replayed');
        }
        $after = $this->store()->getOrCreateProfile($this->user);
        $brain = json_decode($after['brain_json'], true, JSON_THROW_ON_ERROR);
        $this->assertEqualsCanonicalizing(['praise', 'play', 'meal'], array_keys($brain['stacks']));
        $this->assertGreaterThan($before['revision'], $after['revision']);
        $this->assertSame((int) $before['lifetime_xp'], (int) $after['lifetime_xp']);
        $this->assertSame((int) $before['level'], (int) $after['level']);
        $this->assertSame([$this->user, $this->user, $this->user], array_column($this->snapshot->calls, 0));
    }

    public function testCareIsRateLimitedPerKind(): void
    {
        $this->assertSame(200, $this->call('interact', 'POST', $this->sign(['action' => 'pat']))[0]);
        [$status, $json] = $this->call('interact', 'POST', $this->sign(['action' => 'pat']));
        $this->assertSame(429, $status);
        $this->assertSame('cooldown', $json['error']['code']);
        $this->assertSame(200, $this->call('interact', 'POST', $this->sign(['action' => 'play']))[0], 'Another kind of care is not blocked');
        $profile = $this->store()->getOrCreateProfile($this->user);
        $this->assertSame(1, count(json_decode($profile['brain_json'], true, JSON_THROW_ON_ERROR)['stacks']['praise']));
    }

    public function testSnoozeAndDismissQuietNudgesThroughTheRulePolicy(): void
    {
        [$status, $state] = $this->call('interact', 'POST', $this->sign(['action' => 'snooze']));
        $this->assertSame(200, $status);
        $this->assertSame(14400, $state['state']['values']['pet.state.snooze_remaining_s']);
        $this->assertSame(200, $this->call('interact', 'POST', $this->sign(['action' => 'dismiss']))[0]);
        $brain = json_decode($this->store()->getOrCreateProfile($this->user)['brain_json'], true, JSON_THROW_ON_ERROR);
        $this->assertSame(14400, $brain['values']['pet.state.snooze_remaining_s']);
    }

    public function testStateReturnsTheDecisionTheOwnerAloneCanRead(): void
    {
        [$status, $state] = $this->call('state', query: ['project_id' => '4', 'surface' => 'ghost', 'input_idle_s' => '12']);
        $this->assertSame(200, $status);
        $this->assertTrue($state['ok']);
        foreach (['state', 'decision', 'trace', 'ui_context', 'facts', 'profile', 'settings', 'characters'] as $key) {
            $this->assertArrayHasKey($key, $state, $key);
        }
        $this->assertSame('rest', $state['decision']['mode']);
        $this->assertSame('pip', $state['profile']['character_id']);
        $this->assertSame([$this->user, 4, ['surface' => 'ghost', 'input_idle_s' => 12.0]], array_slice($this->snapshot->calls[0], 0, 3));
        $this->assertSame('no-store', $this->response->headers['Cache-Control']);
        $this->assertSame(['pip'], array_column($state['characters'], 'id'));

        [$other, ] = $this->call('state', query: ['project_id' => '4', 'user_id' => '999', 'title' => 'x']);
        $this->assertSame(200, $other);
        $this->assertSame($this->user, end($this->snapshot->calls)[0]);
        $this->assertSame(['surface'], array_keys(end($this->snapshot->calls)[2]), 'Only named telemetry keys reach the snapshot; user_id and title do not');
    }

    /** @return iterable<string, array{string, bool}> */
    public static function linesThatNameACard(): iterable
    {
        yield 'knock names the stale card' => ['knock', true];
        yield 'finish_one names the stale card' => ['finish_one', true];
        yield 'wait_here names the stale card' => ['wait_here', true];
        yield 'pull_print is about a shipped card, not the stale one' => ['pull_print', false];
        yield 'idle_groom names nothing' => ['idle_groom', false];
    }

    #[\PHPUnit\Framework\Attributes\DataProvider('linesThatNameACard')]
    public function testAMentionCarriesTheLinkToTheCardItNames(string $action, bool $named): void
    {
        $mention = $this->mention($action, ['safe_copy' => false, 'stale_target' => ['task_id' => 9, 'title' => 'T9', 'days_in_progress' => 4.4]]);
        if (!$named) {
            $this->assertNull($mention);
            return;
        }
        $this->assertSame(['T9', 4], [$mention['label'], $mention['days']]);
        $this->assertStringContainsString('TaskViewController', $mention['url']);
        $this->assertStringContainsString('task_id=9', $mention['url']);
    }

    public function testMentionLinksToItsOwnBoard(): void
    {
        $id = $this->container['projectModel']->create(['name' => 'Northwind']);
        $mention = $this->mention('knock', ['safe_copy' => false, 'stale_target' => ['task_id' => 9, 'title' => 'T9', 'project_id' => $id]]);
        $this->assertSame('Northwind', $mention['project']['label'] ?? null);
        $this->assertStringContainsString('BoardViewController', $mention['project']['url']);
        $this->assertStringContainsString('project_id='.$id, $mention['project']['url']);
    }

    public function testNoMentionLeavesTheServerUnderVeilOrWithoutACard(): void
    {
        $this->assertNull($this->mention('knock', ['safe_copy' => true, 'stale_target' => ['task_id' => 9, 'title' => 'T9', 'days_in_progress' => 4.0]]));
        $this->assertNull($this->mention('knock', ['safe_copy' => false, 'stale_target' => ['task_id' => null, 'title' => null]]));
    }

    private function mention(string $action, array $ui): ?array
    {
        return (new \ReflectionMethod(PipController::class, 'mention'))->invoke(new PipController($this->container), $action, $ui);
    }

    public function testStateWithholdsTargetsUnderVeil(): void
    {
        $this->snapshot->result['values']['veil.active'] = true;
        $this->snapshot->result['ui_context'] = ['safe_copy' => true, 'stale_target' => ['task_id' => null, 'title' => null]];
        [, $state] = $this->call('state');
        $this->assertTrue($state['safe_copy']);
        $this->assertSame([null, null], array_values($state['ui_context']['stale_target']));
        $this->assertStringNotContainsString('T9', $this->response->body);
        $this->assertStringNotContainsString('"template_key": "pet.knock"', $this->response->body);
    }

    public function testStateSurvivesACorruptBrainWithoutLosingProgress(): void
    {
        $this->store()->saveProfile($this->user, ['brain_json' => '{"mode":"nope","values":{"pet.state.bond":0.25}}', 'lifetime_xp' => 400, 'level' => 3]);
        [$status, $state] = $this->call('state');
        $this->assertSame(200, $status);
        $profile = $this->store()->getOrCreateProfile($this->user);
        $this->assertSame(400, (int) $profile['lifetime_xp']);
        $this->assertSame(3, (int) $profile['level']);
        $this->assertSame(0.25, $state['state']['values']['pet.state.bond']);
    }

    public function testRulesRefusesAnOversizedBodyBeforeReadingIt(): void
    {
        // 65,536 bytes pass and one more byte is refused, whatever the content.
        $prefix = $this->sign(['rules' => ['policy' => ['snooze_s' => 60]]]);
        $this->assertSame(200, $this->call('rules', 'POST', str_pad($prefix, 65536, ' ', STR_PAD_RIGHT))[0]);
        [$status, $json] = $this->call('rules', 'POST', str_pad($prefix, 65537, ' ', STR_PAD_RIGHT));
        $this->assertSame(413, $status);
        $this->assertSame('too_large', $json['error']['code']);
        $this->assertSame(['policy' => ['snooze_s' => 60]], $this->store()->getRuleOverride($this->user));
        $this->assertCount(1, $this->ecosystem->audits);
    }

    public function testRulesRefusesMalformedAndForeignDocuments(): void
    {
        // Each body carries this session's token, so only the rules themselves can be wrong.
        $cases = [
            'duplicate key' => '{"csrf_token":"'.$this->csrf.'","rules":{"policy":{"snooze_s":1,"snooze_s":2}}}',
            'list' => $this->sign(['rules' => []]),
            'unknown section' => $this->sign(['rules' => ['parameters' => []]]),
            'registry change' => $this->sign(['rules' => ['verification' => []]]),
            'new operator' => $this->sign(['rules' => ['policy' => ['allow_nudge' => ['eval' => true]]]]),
            'unknown operator' => $this->sign(['rules' => ['actions' => [['id' => 'knock', 'mode' => 'idle', 'when' => ['xor' => [true, false]]]]]]),
            'unsafe string' => $this->sign(['rules' => ['policy' => ['nudge_gap_s' => 'eval']]]),
            'policy value' => $this->sign(['rules' => ['policy' => ['snooze_s' => -5]]]),
            'no rules and no reset' => $this->sign([]),
        ];
        foreach ($cases as $name => $body) {
            [$status, $json] = $this->call('rules', 'POST', $body);
            $this->assertSame(400, $status, $name);
            $this->assertSame('invalid_rules', $json['error']['code'], $name);
            $this->assertSame(['code'], array_keys($json['error']), $name.' leaks no rule content');
            $this->assertStringNotContainsString('eval', $this->response->body, $name);
        }
        $this->assertNull($this->store()->getRuleOverride($this->user));
        $this->assertSame([], $this->ecosystem->audits);
    }

    public function testRulesPersistsAValidOverrideThenResetsIt(): void
    {
        $patch = ['policy' => ['snooze_s' => 3600]];
        [$status, $json] = $this->call('rules', 'POST', $this->sign(['rules' => $patch]));
        $this->assertSame(200, $status);
        $this->assertSame(['ok' => true, 'overridden' => true], $json);
        $this->assertSame($patch, $this->store()->getRuleOverride($this->user));
        $this->assertSame([['pip.rules.override', true]], $this->replaceAuditContext($this->ecosystem->audits));
        $this->assertSame([['pip.rules.override', $this->user, ['bytes' => strlen($this->sign(['rules' => ['policy' => ['snooze_s' => 3600]]]))]]],
            array_map(static fn (array $row): array => [$row[0], $row[1], $row[2]], $this->ecosystem->audits), 'The audit names the owner and the size only');

        [$status, $state] = $this->call('interact', 'POST', $this->sign(['action' => 'snooze']));
        $this->assertSame(3600, $state['state']['values']['pet.state.snooze_remaining_s'], 'The engine runs the override');

        [$status, $json] = $this->call('rules', 'POST', $this->sign(['reset' => true]));
        $this->assertSame(200, $status);
        $this->assertFalse($json['overridden']);
        $this->assertNull($this->store()->getRuleOverride($this->user));
        $this->assertSame([['pip.rules.override', true], ['pip.rules.reset', null]], $this->replaceAuditContext($this->ecosystem->audits));
        [, $state] = $this->call('interact', 'POST', $this->sign(['action' => 'snooze']));
        $this->assertSame(14400, $state['state']['values']['pet.state.snooze_remaining_s']);
    }

    public function testStudioRendersForTheOwnerOnly(): void
    {
        $this->template = $this->templateSpy();
        $this->container['template'] = $this->template;
        [$status, , $headers] = $this->call('show');
        $this->assertSame(200, $status);
        [$name, $context] = $this->template->rendered[0];
        $this->assertSame('Pip:studio/show', $name);
        foreach (['characters', 'facts', 'decision', 'trace', 'ledger', 'ledger_days', 'bosun', 'lanparty_installed', 'character_id', 'safe_copy', 'studio_config'] as $key) {
            $this->assertArrayHasKey($key, $context, $key);
        }
        $this->assertSame('pip', $context['character_id']);
        foreach ($this->ecosystem->summary as $bk => $bv) {
            $this->assertSame($bv, $context['bosun'][$bk], 'bosun.'.$bk);
        }
        $this->assertArrayHasKey('inbox_url', $context['bosun']);
        $this->assertTrue($this->container['token']->validateReusableCSRFToken($context['studio_config']['csrf_token']));
        $this->assertSame($this->user, $context['studio_config']['user_id']);
        $this->assertSame([], $context['ledger_days']);
        $this->assertFalse($context['lanparty_installed']);
    }

    public function testPopoutIsAStandaloneSameOriginDocument(): void
    {
        $this->template = $this->templateSpy();
        $this->container['template'] = $this->template;
        [$status, , $headers] = $this->call('popout', query: ['project_id' => '7']);
        $this->assertSame(200, $status);
        [$name, $context] = $this->template->rendered[0];
        $this->assertSame('Pip:studio/popout', $name);
        $this->assertSame('SAMEORIGIN', $headers['X-Frame-Options']);
        $this->assertSame('no-store', $headers['Cache-Control']);
        $config = $context['pip_config'];
        $this->assertTrue($this->container['token']->validateReusableCSRFToken($config['csrf_token']));
        $this->assertTrue($config['is_popout']);
        $this->assertSame('popout', $config['surface']);
        $this->assertSame('rest', $context['initial_state']['decision']['mode']);
        $this->assertSame($this->user, $this->snapshot->calls[0][0]);
    }

    public function testBosunActionsNeedBosunAndAnOwnedFinding(): void
    {
        foreach (['bosunSnooze', 'bosunDismiss'] as $action) {
            [$status, $json] = $this->call($action, 'POST', $this->sign(['finding_id' => 3]));
            $this->assertSame(404, $status, $action);
            $this->assertSame('bosun_unavailable', $json['error']['code'], $action);
        }

        $owner = $this->user;
        $this->container['bosun'] = new class ($owner) {
            public array $changes = [];
            public function __construct(private int $owner)
            {
            }
            public function inbox(int $owner): array
            {
                return $owner === $this->owner ? ['watches' => [['items' => [['id' => 3, 'title' => 'Secret']]]]] : ['watches' => []];
            }
            public function change(int $owner, string $action, array $values): bool
            {
                $this->changes[] = [$owner, $action, $values];
                return $values['finding_id'] === 3;
            }
        };
        [$status, $json] = $this->call('bosunSnooze', 'POST', $this->sign(['finding_id' => '3']));
        $this->assertSame([200, ['ok' => true, 'action' => 'snooze', 'finding_id' => 3]], [$status, $json]);
        $this->assertSame(200, $this->call('bosunDismiss', 'POST', form: ['csrf_token' => $this->csrf, 'finding_id' => 3])[0]);
        $this->assertSame([[$owner, 'snooze', ['finding_id' => 3]], [$owner, 'dismiss', ['finding_id' => 3]]], $this->container['bosun']->changes);

        foreach ([4, 0, 'abc', '3 OR 1=1'] as $finding) {
            [$status, $json] = $this->call('bosunSnooze', 'POST', $this->sign(['finding_id' => $finding]));
            $this->assertSame(404, $status, json_encode($finding));
            $this->assertSame('not_found', $json['error']['code']);
        }
        $this->assertStringNotContainsString('Secret', $this->response->body);
        $this->assertCount(2, $this->container['bosun']->changes, 'A finding outside the inbox never reaches Bosun');
    }

    public function testVisibilityTogglesForTheOwnerThroughTheIntentAndTheMenuForm(): void
    {
        $controller = new PipController($this->container);
        $this->assertSame(['ok' => false, 'status' => 403, 'error' => ['code' => 'forbidden']], $controller->intent(0, 'toggle'));
        $this->assertSame(['ok' => false, 'status' => 400, 'error' => ['code' => 'unknown_action']], $controller->intent($this->user, 'delete_pet'));
        $this->assertSame(0, (int) $this->container['db']->table('pip_profiles')->count());

        $this->assertTrue($controller->intent($this->user, 'toggle')['settings']['hidden']);
        $this->assertFalse($controller->intent($this->user, 'toggle', ['hidden' => false])['settings']['hidden']);
        $this->assertSame('ghost', $controller->intent($this->user, 'toggle_ghost')['settings']['view']);
        $this->assertSame('paper', $controller->intent($this->user, 'toggle_ghost')['settings']['view']);

        [$status, , $headers] = $this->call('toggle', 'POST', form: ['csrf_token' => $this->csrf, 'return_to' => '/?controller=board'],
            query: ['mode' => 'hidden', 'user_id' => '999']);
        $this->assertSame(200, $status);
        $this->assertSame('/?controller=board', $headers['Location']);
        $this->assertTrue($this->settings()['hidden']);
        $this->assertSame(200, $this->call('toggle', 'POST', form: ['csrf_token' => $this->csrf, 'return_to' => '//evil.example/pip'],
            query: ['mode' => 'visible'])[0]);
        $this->assertFalse($this->settings()['hidden']);
        $this->assertSame($this->container['helper']->url->to('DashboardController', 'show'), $this->response->headers['Location'], 'An off-site return URL is dropped');

        $this->assertSame(403, $this->call('toggle', 'POST', form: ['csrf_token' => 'forged', 'return_to' => '/'], query: ['mode' => 'hidden'])[0]);
        $this->assertSame(403, $this->call('toggle', 'GET', query: ['mode' => 'hidden'])[0]);
        $this->assertFalse($this->settings()['hidden']);
    }

    public function testRulesPatchReplacesOrAddsWholeRowsById(): void
    {
        $shipped = \Kanboard\Plugin\Pip\Model\RuleLoader::load(null, false);
        $idle = array_column($shipped['modes'], null, 'id')['idle'];
        $idle['min_dwell_s'] = 7;
        $patch = ['modes' => [$idle], 'drones' => ['poses' => [['id' => 'watching', 'when' => true]]]];
        $this->assertSame(200, $this->call('rules', 'POST', $this->sign(['rules' => $patch]))[0]);
        $this->assertSame($patch, $this->store()->getRuleOverride($this->user));
        $rules = (new \ReflectionMethod(PipController::class, 'applyPatch'))->invoke(null, $shipped, $patch);
        $this->assertSame(7, array_column($rules['modes'], null, 'id')['idle']['min_dwell_s']);
        $untouched = static fn (array $modes): array => array_values(array_filter($modes, static fn (array $m): bool => $m['id'] !== 'idle'));
        $this->assertSame($untouched($shipped['modes']), $untouched($rules['modes']), 'Other rows are untouched');
        $this->assertSame(count($shipped['modes']), count($rules['modes']));
        $this->assertSame([...array_column($shipped['drones']['poses'], 'id'), 'watching'], array_column($rules['drones']['poses'], 'id'), 'A new row is appended');
        [, $state] = $this->call('state');
        $this->assertTrue($state['ok']);
    }

    public function testRulesPatchCannotShadowAnExpansionPackEntry(): void
    {
        $pack = json_decode(file_get_contents(__DIR__.'/../Assets/rules/packs/thoughts.json'), true, 64, JSON_THROW_ON_ERROR);
        $entry = ['id' => $pack['entries'][0]['id']];
        [$status, $json] = $this->call('rules', 'POST', $this->sign(['rules' => ['thoughts' => [$entry]]]));
        $this->assertSame(400, $status);
        $this->assertSame('invalid_rules', $json['error']['code']);
        $this->assertNull($this->store()->getRuleOverride($this->user));
    }

    public function testTheRealStudioTemplatesRenderForTheOwner(): void
    {
        foreach (['show' => 'id="pip-studio"', 'popout' => 'pip-root--popout'] as $action => $marker) {
            [$status, , $headers] = $this->call($action, query: ['project_id' => '7']);
            $this->assertSame(200, $status, $action);
            $this->assertTrue(str_contains($this->response->body, $marker), $action.' renders its own markup');
            $this->assertStringNotContainsString('T9', $this->response->body, 'Task titles are not baked into the page');
            $this->assertStringNotContainsString('<script>alert', $this->response->body);
        }
    }

    public function testRulesAcceptsAFormAndRefusesAnAmbiguousOne(): void
    {
        $patch = '{"policy":{"snooze_s":1800}}';
        $this->assertSame(200, $this->call('rules', 'POST', form: ['csrf_token' => $this->csrf, 'rules' => $patch])[0]);
        $this->assertSame(['policy' => ['snooze_s' => 1800]], $this->store()->getRuleOverride($this->user));
        $this->assertSame(400, $this->call('rules', 'POST', form: ['csrf_token' => $this->csrf, 'rules' => '{'])[0]);
        $this->assertSame(400, $this->call('rules', 'POST', $this->sign(['reset' => true, 'rules' => ['policy' => []]]))[0]);
        $this->assertSame(['policy' => ['snooze_s' => 1800]], $this->store()->getRuleOverride($this->user));
        $this->assertSame(200, $this->call('rules', 'POST', form: ['csrf_token' => $this->csrf, 'reset' => '1'])[0]);
        $this->assertNull($this->store()->getRuleOverride($this->user));
        $this->assertSame(403, $this->call('rules', 'POST', form: ['reset' => '1'])[0]);
        $this->assertSame(403, $this->call('rules', 'POST', '{"csrf_token":"forged",')[0], 'An unreadable body with no vouching header is not trusted');
        $this->assertSame(400, $this->call('rules', 'POST', '{', server: ['HTTP_X_CSRF_TOKEN' => $this->csrf])[0], 'A vouched-for body that cannot be read is a bad request');
    }

    public function testGetStateIsReadOnlyAndPostStateRequiresCsrf(): void
    {
        $this->assertSame(0, (int) $this->container['db']->table('pip_profiles')->eq('user_id', $this->user)->count());
        [$status, $json] = $this->call('state', 'GET');
        $this->assertSame(200, $status);
        $this->assertTrue($json['ok']);
        $this->assertSame(0, (int) $this->container['db']->table('pip_profiles')->eq('user_id', $this->user)->count(), 'First GET pip/state must not insert a profile row');

        [$statusNoCsrf] = $this->call('state', 'POST', json_encode(['visibility' => 'visible']));
        $this->assertSame(403, $statusNoCsrf, 'POST pip/state without CSRF must fail closed');

        [$statusWithCsrf, $postJson] = $this->call('state', 'POST', $this->sign(['visibility' => 'visible']));
        $this->assertSame(200, $statusWithCsrf);
        $this->assertTrue($postJson['ok']);
        $this->assertSame(1, (int) $this->container['db']->table('pip_profiles')->eq('user_id', $this->user)->count());
    }

    public function testOversizedBodiesRejectedWith413AcrossAllEndpoints(): void
    {
        $huge = '{"csrf_token":"'.$this->csrf.'","action":"pat","pad":"'.str_repeat('a', PipController::MAX_PAYLOAD_BYTES + 64).'"}';
        foreach (['state', 'interact', 'bosunSnooze', 'bosunDismiss'] as $action) {
            [$status, $json] = $this->call($action, 'POST', $huge);
            $this->assertSame(413, $status, $action.' must reject oversized bodies');
            $this->assertSame('too_large', $json['error']['code'], $action);
        }
    }

    public function testStudioBosunWithholdsCountsUnderUnknownVeilAndFiltersHiddenProjects(): void
    {
        $this->template = $this->templateSpy();
        $this->container['template'] = $this->template;
        $this->container['pipEcosystem'] = new \Kanboard\Plugin\Pip\Model\EcosystemAdapter($this->container);
        $this->container['projectPermissionModel'] = new class {
            public function getActiveProjectIds(int $uid): array { return [1, 2]; }
        };
        $this->container['bosun'] = new class {
            public array $changes = [];
            public function inbox(int $uid): array {
                return [
                    'agent_id' => 9,
                    'healthy' => true,
                    'watches' => [
                        ['id' => 1, 'project_id' => 1, 'paused' => false, 'items' => [['id' => 10, 'task_id' => 100, 'due' => time() - 86400]]],
                        ['id' => 2, 'project_id' => 2, 'paused' => false, 'items' => [['id' => 20, 'task_id' => 200, 'due' => time() - 172800]]],
                    ],
                ];
            }
            public function change(int $uid, string $verb, array $values): bool {
                $this->changes[] = [$uid, $verb, $values];
                return true;
            }
        };
        $this->container['veilState'] = new class {
            public function active(): bool { return true; }
            public function hiddenIds(): array { return [2]; }
        };
        [$status] = $this->call('show');
        $this->assertSame(200, $status);
        $context = $this->template->rendered[0][1];
        $this->assertSame(1, $context['bosun']['open_findings']);
        $this->assertSame(10, $context['bosun']['findings'][0]['finding_id']);

        // Explicit hidden-project finding_id must return 404 and never call Bosun change().
        [$hiddenStatus, $hiddenJson] = $this->call('bosunSnooze', 'POST', $this->sign(['finding_id' => 20]));
        $this->assertSame(404, $hiddenStatus);
        $this->assertSame('not_found', $hiddenJson['error']['code']);
        $this->assertCount(0, $this->container['bosun']->changes);

        // Visible finding_id succeeds.
        [$visStatus] = $this->call('bosunSnooze', 'POST', $this->sign(['finding_id' => 10]));
        $this->assertSame(200, $visStatus);
        $this->assertCount(1, $this->container['bosun']->changes);

        $this->template->rendered = [];
        $this->container['veilState'] = new class {
            public function active(): bool { throw new \RuntimeException('boom'); }
            public function hiddenIds(): array { return []; }
        };
        [$statusUnknown] = $this->call('show');
        $this->assertSame(200, $statusUnknown);
        $ctxUnknown = $this->template->rendered[0][1];
        $this->assertFalse($ctxUnknown['bosun']['enabled']);
        $this->assertSame(0, $ctxUnknown['bosun']['open_findings']);

        // Explicit finding_id under unknown Veil must fail closed with 404.
        [$unkStatus, $unkJson] = $this->call('bosunDismiss', 'POST', $this->sign(['finding_id' => 10]));
        $this->assertSame(404, $unkStatus);
        $this->assertSame('not_found', $unkJson['error']['code']);
        $this->assertCount(1, $this->container['bosun']->changes);
    }

    private function replaceAuditContext(array $audits): array
    {
        // The audit context is reduced to whether it carries a positive byte count and nothing else.
        return array_map(static fn (array $row): array => [$row[0], count($row[2]) === 0 ? null
            : (array_keys($row[2]) === ['bytes'] && is_int($row[2]['bytes']) && $row[2]['bytes'] > 0)], $audits);
    }

    private function templateSpy(): object
    {
        return new class {
            public array $rendered = [];
            public function render($name, array $args = []): string
            {
                $this->rendered[] = [$name, $args];
                return '<html>pip</html>';
            }
        };
    }
}
