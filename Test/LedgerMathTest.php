<?php
declare(strict_types=1);
namespace Kanboard\Plugin\Pip\Test;
use PHPUnit\Framework\TestCase;
use Kanboard\Plugin\Pip\Model\LedgerMath;
use Kanboard\Plugin\Pip\Model\EvidenceEvaluator;
require_once __DIR__ . '/../Model/LedgerMath.php';
require_once __DIR__ . '/../Model/EvidenceEvaluator.php';

final class LedgerMathTest extends TestCase
{
    private function state(?int $bM, float $m=50.0, int $t=0): array { return ['baseline_millionths'=>$bM,'momentum'=>$m,'lifetime_xp'=>$t,'streak_days'=>0,'tidy_streak'=>0,'verified_ships'=>0,'verified_days'=>0,'tidy_days'=>0,'independent_ships'=>0]; }
    public function testFixtureSoloSteady(): void { $r=LedgerMath::settleDay($this->state(2250000),['X'=>2.25,'V'=>3,'A'=>3,'Z'=>0,'scheduled'=>true]); self::assertSame(50,$r['xp']); self::assertEqualsWithDelta(50.0,$r['state']['momentum'],1e-9); }
    public function testFixtureHealthySwarm(): void { $r=LedgerMath::settleDay($this->state(60000000),['X'=>60,'V'=>60,'A'=>60,'Z'=>0,'scheduled'=>true]); self::assertSame(50,$r['xp']); self::assertEqualsWithDelta(50.0,$r['state']['momentum'],1e-9); }
    public function testFixtureBacklogBloat(): void { $r=LedgerMath::settleDay($this->state(2250000),['X'=>2.25,'V'=>3,'A'=>30,'Z'=>3,'scheduled'=>true]); self::assertSame(50,$r['xp']); self::assertEqualsWithDelta(38.4375,$r['state']['momentum'],1e-9); }
    public function testFixtureBacklogOnly(): void { $r=LedgerMath::settleDay($this->state(2250000),['X'=>0,'V'=>0,'A'=>30,'Z'=>3,'scheduled'=>true]); self::assertSame(0,$r['xp']); self::assertEqualsWithDelta(37.5,$r['state']['momentum'],1e-9); }
    public function testFixtureCreateCloseSpam(): void { $r=LedgerMath::settleDay($this->state(2250000),['X'=>0,'V'=>0,'A'=>60,'Z'=>0,'scheduled'=>true]); self::assertSame(0,$r['xp']); self::assertEqualsWithDelta(37.5,$r['state']['momentum'],1e-9); }
    public function testFixtureIdleWeekend(): void { $r=LedgerMath::settleDay($this->state(2250000),['X'=>0,'V'=>0,'A'=>0,'Z'=>3,'scheduled'=>false]); self::assertSame(0,$r['xp']); self::assertEqualsWithDelta(50.0,$r['state']['momentum'],1e-9); self::assertSame(2250000,$r['state']['baseline_millionths']); }

    public function testBaselineSeedingAndHalfUp(): void {
        self::assertSame(2250000, LedgerMath::updateBaselineMillionths(null, 2.25));
        self::assertSame(2250000, LedgerMath::updateBaselineMillionths(2250000, 0.0));
        self::assertSame(1500001, LedgerMath::toMillionths(1.5000005));
        // max(0.75, ...) floor
        self::assertSame(750000, LedgerMath::updateBaselineMillionths(750000, 0.1));
    }
    public function testLevel(): void { self::assertSame(1, LedgerMath::levelFor(0)); self::assertSame(2, LedgerMath::levelFor(100)); self::assertSame(3, LedgerMath::levelFor(400)); }
    public function testRhoAndPressure(): void {
        self::assertEqualsWithDelta(10.0, LedgerMath::rho(30/7, 3/7), 1e-9);
        self::assertEqualsWithDelta(300.0, LedgerMath::rho(30.0, 0.0), 0.01);
        $p = LedgerMath::pressure(27/7, null, null); self::assertGreaterThan(0, $p);
        self::assertEqualsWithDelta(0.0, LedgerMath::pressure(null,null,null), 1e-9);
    }
    public function testRunRef(): void {
        $a=LedgerMath::generateRunRef('virtual-pet',42,'2026-12-19','daily','pet-1'); $b=LedgerMath::generateRunRef('virtual-pet',42,'2026-12-19','daily','pet-1');
        self::assertSame($a,$b); self::assertLessThanOrEqual(64, strlen($a)); self::assertStringNotContainsString('42', substr($a,4)); // opaque hash part may coincidentally contain digits; check no task id concept: length/format
        self::assertMatchesRegularExpression('/^pip_[0-9a-f]{40}$/', $a);
    }

    private function cfg(): array { return ['stage_rank'=>['backlog'=>0,'ready'=>1,'doing'=>2,'done'=>3],'active_stages'=>['doing'],'settlement_time'=>100000]; }
    private function ev(int $task, int $createdAge, int $cycle, bool $withFS=true, bool $withD=false, bool $auto=false): array {
        $close = 10000; $created = $close - $createdAge; $start = $close - $cycle;
        $evs=[['id'=>"c$task",'type'=>'created','task_id'=>$task,'ts'=>$created,'actor_id'=>1,'owner_id'=>1,'stage'=>'backlog'],
              ['id'=>"s$task",'type'=>'moved','task_id'=>$task,'ts'=>$start,'actor_id'=>1,'owner_id'=>1,'stage_from'=>'backlog','stage_to'=>'doing'],
              ['id'=>"cl$task",'type'=>'closed','task_id'=>$task,'ts'=>$close,'actor_id'=>1,'owner_id'=>1]];
        if($withFS){
            $evs[]=['id'=>"m$task",'type'=>'moved','task_id'=>$task,'ts'=>$start,'actor_id'=>1,'owner_id'=>1,'stage_from'=>'backlog','stage_to'=>'doing'];
            // genuine forward already the start move (held to close); add subtask
            $evs[]=['id'=>"st$task",'type'=>'subtask_started','task_id'=>$task,'ts'=>$start,'actor_id'=>1,'owner_id'=>1,'subtask_id'=>1];
            $evs[]=['id'=>"sd$task",'type'=>'subtask_done','task_id'=>$task,'ts'=>$close-120,'actor_id'=>1,'owner_id'=>1,'subtask_id'=>1,'explicit'=>!$auto,'auto'=>$auto,'from'=>'unfinished','source'=>$auto?'parent_close':'explicit'];
        }
        if($withD) $evs[]=['id'=>"pr$task",'type'=>'pr_merged_verified','task_id'=>$task,'ts'=>$close-10,'actor_id'=>2,'owner_id'=>1,'artifact_id'=>"pr-$task",'revision'=>'abc'];
        return $evs;
    }
    public function testBoundary299vs300(): void {
        $r=EvidenceEvaluator::evaluate($this->ev(1,299,200), $this->cfg()); self::assertSame(0,$r['tasks'][1]['G']);
        $r=EvidenceEvaluator::evaluate($this->ev(1,300,200), $this->cfg()); self::assertSame(1,$r['tasks'][1]['G']);
    }
    public function testBoundary119vs120Cycle(): void {
        $r=EvidenceEvaluator::evaluate($this->ev(1,400,119), $this->cfg()); self::assertSame(0,$r['tasks'][1]['G']);
        $r=EvidenceEvaluator::evaluate($this->ev(1,400,120), $this->cfg()); self::assertSame(1,$r['tasks'][1]['G']);
    }
    public function testBoundary59vs60Subtask(): void {
        // subtask at close-59 should fail S: craft manually
        $evs=$this->ev(1,1000,500); foreach($evs as &$e){ if($e['type']==='subtask_done') $e['ts']=10000-59; } unset($e);
        $r=EvidenceEvaluator::evaluate($evs,$this->cfg()); self::assertSame(0,$r['tasks'][1]['S']);
        $evs=$this->ev(1,1000,500); foreach($evs as &$e){ if($e['type']==='subtask_done') $e['ts']=10000-60; } unset($e);
        $r=EvidenceEvaluator::evaluate($evs,$this->cfg()); self::assertSame(1,$r['tasks'][1]['S']);
    }
    public function testParentAutoCloseRejection(): void { $r=EvidenceEvaluator::evaluate($this->ev(1,1000,500,true,false,true),$this->cfg()); self::assertSame(0,$r['tasks'][1]['S']); self::assertEqualsWithDelta(0.0,$r['tasks'][1]['w'],1e-9); }
    public function testSoloWeight075AndDVale(): void {
        $r=EvidenceEvaluator::evaluate($this->ev(1,1000,500,true,false),$this->cfg()); self::assertEqualsWithDelta(0.75,$r['tasks'][1]['w'],1e-9);
        $r=EvidenceEvaluator::evaluate($this->ev(1,1000,500,true,true),$this->cfg()); self::assertSame(1,$r['tasks'][1]['D']); self::assertEqualsWithDelta(1.0,$r['tasks'][1]['w'],1e-9); self::assertEqualsWithDelta(1.0,$r['ranked_X'],1e-9);
    }
    public function testReopenBeforeSettlement(): void {
        $evs=$this->ev(1,1000,500); $evs[]=['id'=>'re1','type'=>'reopened','task_id'=>1,'ts'=>10001,'actor_id'=>1,'owner_id'=>1];
        $cfg=$this->cfg(); $cfg['settlement_time']=20000; $r=EvidenceEvaluator::evaluate($evs,$cfg); self::assertSame(0,$r['tasks'][1]['G']);
        // later qualifying close replaces
        $evs[]=['id'=>'cl2','type'=>'closed','task_id'=>1,'ts'=>11000,'actor_id'=>1,'owner_id'=>1];
        $r=EvidenceEvaluator::evaluate($evs,$cfg); self::assertSame(1,$r['tasks'][1]['G']);
    }
    public function testUniqueLifetimeAward(): void { $cfg=$this->cfg(); $cfg['credited_task_ids']=[1]; $r=EvidenceEvaluator::evaluate($this->ev(1,1000,500),$cfg); self::assertSame(0,$r['tasks'][1]['G']); }
    public function testDuplicatePrReuse(): void {
        $a=$this->ev(1,1000,500,true,true); $b=$this->ev(2,1000,500,true,true);
        foreach($b as &$e){ if(isset($e['artifact_id'])) $e['artifact_id']='pr-1'; if($e['type']==='closed') $e['ts']=10001; } unset($e);
        // adjust close times: task2 closes later, keep others
        $r=EvidenceEvaluator::evaluate(array_merge($a,$b),$this->cfg());
        self::assertSame(1,$r['tasks'][1]['D']); self::assertSame(0,$r['tasks'][2]['D']);
    }
    public function testBurstMixedWithValidOld(): void {
        $evs=$this->ev(99,100000,50000,true,true); // old valid, close 10000
        for($i=1;$i<=5;$i++){ $evs=array_merge($evs, $this->ev($i,30,30,false,false)); foreach($evs as &$e){} unset($e); }
        // burst tasks created/closed within 60 at close 10000, oldest valid also closes 10000 but created long ago -> not in burst set by age criterion; burst flag true
        $r=EvidenceEvaluator::evaluate($evs,$this->cfg()); self::assertTrue($r['burst']); self::assertGreaterThan(0,$r['tasks'][99]['w']); self::assertNotContains(99,$r['burst_task_ids']);
    }
    public function testWeekendPreservationAndIndependentResets(): void {
        $s=$this->state(2250000); $s['streak_days']=5; $s['tidy_streak']=5;
        $r=LedgerMath::settleDay($s,['X'=>0,'V'=>0,'A'=>0,'Z'=>0,'scheduled'=>false]); self::assertSame(5,$r['state']['streak_days']); self::assertSame(5,$r['state']['tidy_streak']);
        // scheduled miss: V=0 but tidy also fails; work reset independent: give tidy-failing but work-passing day
        $r=LedgerMath::settleDay($s,['X'=>0.75,'V'=>1,'A'=>5,'Z'=>1,'scheduled'=>true]); self::assertSame(6,$r['state']['streak_days']); self::assertSame(0,$r['state']['tidy_streak']); self::assertTrue($r['tidy_lost']); self::assertFalse($r['streak_lost']);
        // vacation scheduled miss resets both
        $r=LedgerMath::settleDay($s,['X'=>0,'V'=>0,'A'=>0,'Z'=>0,'scheduled'=>true]); self::assertSame(0,$r['state']['streak_days']); self::assertTrue($r['loss_coalesced']);
    }
    public function testBotsProvenance(): void {
        $evs=$this->ev(1,1000,500,true,true); foreach($evs as &$e){ $e['channel']='mcp'; $e['agent']=true; } unset($e);
        $r=EvidenceEvaluator::evaluate($evs,$this->cfg()); self::assertTrue($r['bots']);
    }
    public function testIsScheduledWeekday(): void { self::assertTrue(LedgerMath::isScheduledWeekday('2026-12-21')); self::assertFalse(LedgerMath::isScheduledWeekday('2026-12-20')); } // Mon / Sun
    public function testLooseThreadForecast(): void { $f=LedgerMath::looseThreadForecast(true,3600,false,true,3,3); self::assertTrue($f['at_risk']); self::assertFalse($f['tidy_at_risk']); $f=LedgerMath::looseThreadForecast(true,7300,false,false,3,3); self::assertFalse($f['at_risk']); }

    public function testDronesPackValidation(): void {
        $root=__DIR__.'/..'; $rules=json_decode(file_get_contents($root.'/Assets/rules/rules-v1.json'),true); $pack=json_decode(file_get_contents($root.'/Assets/rules/packs/drones.json'),true);
        self::assertSame('1.0.0',$pack['schema_version']); self::assertSame('drones',$pack['id']); self::assertLessThanOrEqual(32,count($pack['entries']));
        $ops=$rules['logic_operators']; $params=$rules['parameters']; $ids=[];
        $walk=function($x) use (&$walk,$ops,$params,&$ids){
            if(is_array($x)){
                if(count($x)===1){ $k=array_key_first($x); if(in_array($k,$ops,true)){ if($k==='var'){ $p=$x[$k]; self::assertArrayHasKey($p,$params); self::assertNotContains($params[$p]['tier'],['admin','render']); return; } foreach((array)$x[$k] as $v) $walk($v); return; } }
                foreach($x as $v) $walk($v);
            }
        };
        foreach($pack['entries'] as $e){ self::assertStringStartsWith('drones.',$e['id']); self::assertNotContains($e['id'],$ids); $ids[]=$e['id']; self::assertArrayHasKey('when',$e); self::assertArrayHasKey('pose',$e); $walk($e['when']); }
        // cover all 10 flags
        foreach(array_keys($rules['drones']['flags']) as $flag){ $found=false; foreach($pack['entries'] as $e){ if(str_contains(json_encode($e['when']),$flag)) $found=true; } self::assertTrue($found,$flag); }
    }
}
