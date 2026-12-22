<?php
declare(strict_types=1);
namespace Kanboard\Plugin\Pip\Model;

final class EvidenceEvaluator
{
    /**
     * $config: stage_rank array stage=>int, active_stages array, credited_task_ids array, consumed_artifacts array, settlement_time int
     * Events: id, type, task_id, ts, actor_id, owner_id, channel, agent(bool), stage_from, stage_to, stage(at creation),
     * subtask_id, explicit(bool), auto(bool), artifact_id, revision, actor_is_owner/implementer flags via actor_id compare.
     */
    public static function evaluate(array $events, array $config = []): array
    {
        $rank = $config['stage_rank'] ?? [];
        $active = $config['active_stages'] ?? [];
        $credited = array_fill_keys($config['credited_task_ids'] ?? [], true);
        $consumed = array_fill_keys($config['consumed_artifacts'] ?? [], true);
        $settlement = (int)($config['settlement_time'] ?? PHP_INT_MAX);

        // dedup by id (or composite)
        $seen = []; $dedup = [];
        foreach ($events as $e) {
            $id = $e['id'] ?? md5(json_encode($e));
            if (isset($seen[$id])) continue; $seen[$id]=true; $dedup[]=$e;
        }
        usort($dedup, fn($a,$b)=> (($a['ts']??0)<=>($b['ts']??0)) ?: strcmp((string)($a['id']??''),(string)($b['id']??'')));
        $byTask = [];
        foreach ($dedup as $e) $byTask[(int)$e['task_id']][] = $e;

        $candidates = [];
        foreach ($byTask as $taskId => $evs) {
            $created = null; $start = null; $owner = null;
            foreach ($evs as $e) {
                if (($e['type']??'')==='created') { $created ??= (int)$e['ts']; if (in_array($e['stage']??null,$active,true) && $start===null){$start=(int)$e['ts']; $owner=$e['owner_id']??$e['actor_id']??null;} }
                if (($e['type']??'')==='moved' && in_array($e['stage_to']??null,$active,true) && $start===null){$start=(int)$e['ts']; $owner=$e['owner_id']??$e['actor_id']??null;}
                if (($e['type']??'')==='subtask_started' && $start===null){$start=(int)$e['ts']; $owner=$e['owner_id']??$e['actor_id']??null;}
            }
            // closes & reopens in order; candidate = last close with no reopen after it before settlement and no reopen between close and settlement
            $candidateClose = null;
            foreach ($evs as $e) {
                if (($e['ts']??0) > $settlement) continue;
                if (($e['type']??'')==='closed') $candidateClose = $e;
                if (($e['type']??'')==='reopened' && $candidateClose !== null && (int)$e['ts'] > (int)$candidateClose['ts']) $candidateClose = null;
            }
            // reverted artifacts set
            $revertedArtifacts = [];
            foreach ($evs as $e) if (($e['type']??'')==='reverted' && !empty($e['artifact_id'])) $revertedArtifacts[$e['artifact_id']]=true;

            $closeTs = $candidateClose ? (int)$candidateClose['ts'] : null;
            $G=0;$F=0;$S=0;$D=0;
            if ($candidateClose !== null && $created !== null && $start !== null && !isset($credited[$taskId])) {
                if (($closeTs - $created >= 300) && ($closeTs - $start >= 120)) $G=1;
            }
            // F
            if ($candidateClose !== null && $start !== null) {
                $maxReached = -INF; // rank
                // initial rank from created stage
                foreach ($evs as $e) if(($e['type']??'')==='created' && isset($rank[$e['stage']??''])) $maxReached=$rank[$e['stage']];
                foreach ($evs as $idx=>$e) {
                    if (($e['type']??'')!=='moved') continue;
                    $fromR = $rank[$e['stage_from']??''] ?? null; $toR = $rank[$e['stage_to']??''] ?? null;
                    if ($fromR===null||$toR===null) continue;
                    if ($fromR === $toR) continue; // self-loop
                    if ($toR <= $maxReached) continue; // reversal/recrossing
                    // genuine forward
                    $moveTs=(int)$e['ts']; if ($moveTs < $start) continue;
                    // hold until next move below toR, or close
                    $holdEnd = $closeTs;
                    foreach ($evs as $e2) {
                        if (($e2['type']??'')!=='moved') continue; if ((int)$e2['ts'] <= $moveTs) continue; if ((int)$e2['ts'] >= $closeTs) continue;
                        $r2=$rank[$e2['stage_to']??'']??null; if ($r2!==null && $r2 < $toR){$holdEnd=(int)$e2['ts']; break;}
                        if ($r2!==null && $r2 >= $toR){$holdEnd=min($holdEnd ?? $closeTs, $closeTs);}
                    }
                    if ($holdEnd !== null && $holdEnd - $moveTs >= 120 && $moveTs + 120 <= $closeTs) { $F=1; }
                    $maxReached = max($maxReached, $toR);
                }
            }
            // S
            if ($candidateClose !== null && $start !== null) {
                foreach ($evs as $e) {
                    if (($e['type']??'')!=='subtask_done') continue;
                    if (!($e['explicit']??false)) continue; if (($e['auto']??false)) continue;
                    if (($e['source']??'')==='parent_close' || ($e['source']??'')==='auto') continue;
                    if (($e['from']??'unfinished')!=='unfinished' && ($e['subtask_from']??'unfinished')!=='unfinished') continue;
                    $ts=(int)$e['ts']; if ($ts < $start) continue; if ($closeTs - $ts < 60) continue;
                    // still done immediately before close: no later undo for same subtask
                    $undone=false;
                    foreach ($evs as $e2) {
                        if ((int)$e2['ts'] <= $ts || (int)$e2['ts'] >= $closeTs) continue;
                        if (($e2['subtask_id']??null) !== ($e['subtask_id']??null)) continue;
                        if (in_array($e2['type']??'', ['subtask_reopened','subtask_started'], true)) $undone=true;
                        if (($e2['type']??'')==='subtask_done' && (($e2['to']??'done')!=='done')) $undone=true;
                    }
                    if (!$undone) $S=1;
                }
            }
            // D candidate (artifact consumption decided later in order)
            $artifact = null;
            if ($candidateClose !== null) {
                foreach ($evs as $e) {
                    if (!in_array($e['type']??'', ['pr_merged_verified','human_signoff'], true)) continue;
                    if (empty($e['artifact_id'])) continue;
                    if (isset($revertedArtifacts[$e['artifact_id']])) continue;
                    if (!empty($e['reverted'])) continue;
                    // self-approval excluded
                    if (($e['type']??'')==='human_signoff') {
                        if (isset($e['actor_id'], $e['owner_id']) && $e['actor_id']===$e['owner_id']) continue;
                        if (!empty($e['self_approval'])) continue;
                    }
                    $artifact = $e['artifact_id']; break;
                }
            }
            // provenance
            $assisted=false;
            foreach ($evs as $e) {
                $ch = strtolower((string)($e['channel']??''));
                if (!empty($e['agent']) || in_array($ch,['agent','json-rpc','jsonrpc','mcp'],true)) $assisted=true;
            }
            $candidates[$taskId]=['task_id'=>$taskId,'created'=>$created,'start'=>$start,'close_time'=>$closeTs,'owner'=>$owner,
                'G'=>$G,'F'=>$F,'S'=>$S,'D'=>0,'artifact'=>$artifact,'assisted'=>$assisted,'has_candidate'=>$candidateClose!==null];
        }
        // D consumption in (close_time, task_id) order
        $ordered = array_values(array_filter($candidates, fn($c)=>$c['has_candidate'] && $c['artifact']!==null));
        usort($ordered, fn($a,$b)=> ($a['close_time']<=>$b['close_time']) ?: ($a['task_id']<=>$b['task_id']));
        foreach ($ordered as $c) {
            if (isset($consumed[$c['artifact']])) continue;
            $candidates[$c['task_id']]['D']=1; $consumed[$c['artifact']]=true;
        }
        // Burst: rolling 60s
        $burstIds=[]; $burst=false;
        $rapid = array_values(array_filter($candidates, fn($c)=>$c['has_candidate'] && $c['created']!==null && $c['close_time']!==null && ($c['close_time']-$c['created']<=60)));
        // group by owner
        $byOwner=[];
        foreach ($rapid as $c) $byOwner[(string)($c['owner']??'unknown')][]=$c;
        foreach ($byOwner as $list) {
            usort($list, fn($a,$b)=>$a['close_time']<=>$b['close_time']);
            $n=count($list);
            for($i=0;$i<$n;$i++){ $cnt=0;$ids=[]; for($j=$i;$j<$n;$j++){ if($list[$j]['close_time']-$list[$i]['close_time']<=60){$cnt++;$ids[]=$list[$j]['task_id'];} } if($cnt>=5){$burst=true; foreach($ids as $id)$burstIds[]=$id;} }
        }
        $burstIds=array_values(array_unique($burstIds));
        $X=0.0;$V=0;$ranked=0.0;$bots=false;$tasksOut=[];
        foreach ($candidates as $tid=>$c) {
            $w = $c['G'] * max($c['D'], 0.75 * $c['F'] * $c['S']);
            $r = $c['G'] * $c['D'];
            $X+=$w; if($w>0)$V++; $ranked+=$r;
            if($w>0 && $c['assisted']) $bots=true;
            $tasksOut[$tid]=['G'=>$c['G'],'F'=>$c['F'],'S'=>$c['S'],'D'=>$c['D'],'w'=>$w,'ranked'=>$r,'owner'=>$c['owner'],
                'close_time'=>$c['close_time'],'created'=>$c['created'],'start'=>$c['start'],'bots'=>$c['assisted'],'artifact'=>$c['artifact']];
        }
        return ['tasks'=>$tasksOut,'X'=>$X,'V'=>$V,'ranked_X'=>$ranked,'burst'=>$burst,'burst_task_ids'=>$burstIds,'bots'=>$bots,'consumed_artifacts'=>array_keys($consumed)];
    }
    public static function weight(int $g,int $f,int $s,int $d): float { return $g * max($d, 0.75*$f*$s); }
}
