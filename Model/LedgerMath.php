<?php
declare(strict_types=1);
namespace Kanboard\Plugin\Pip\Model;

final class LedgerMath
{
    public const MILLION = 1000000;

    public static function clamp(float $v, float $lo, float $hi): float { return max($lo, min($hi, $v)); }
    public static function clampUnit(float $v): float { return self::clamp($v, 0.0, 1.0); }
    public static function toMillionths(float $v): int { return (int) floor($v * self::MILLION + 0.5); }
    public static function fromMillionths(int $m): float { return $m / self::MILLION; }

    /** Returns new baseline in millionths, or null if unset and X==0. */
    public static function updateBaselineMillionths(?int $bM, float $x): ?int
    {
        if ($x == 0.0) return $bM;
        if ($bM === null) return self::toMillionths($x);
        $b = self::fromMillionths($bM);
        $clamped = self::clamp($x, $b / 2, 2 * $b);
        $bp = max(0.75, 0.8 * $b + 0.2 * $clamped);
        return self::toMillionths($bp);
    }
    public static function updateBaseline(?float $b, float $x): ?float
    {
        if ($x == 0.0) return $b;
        if ($b === null) return $x;
        return max(0.75, 0.8 * $b + 0.2 * self::clamp($x, $b / 2, 2 * $b));
    }
    public static function p(float $x, float $b): float { return ($x + $b) == 0.0 ? 0.0 : $x / ($x + $b); }
    public static function xp(float $x, float $b): int { return (int) floor(100 * self::p($x, $b)); }
    public static function levelFor(int $t): int { return 1 + (int) floor(sqrt($t / 100)); }
    public static function healthH(int $a, int $v): float { return 1 - max(0, $a - $v) / max(1, $a); }
    public static function agingJ(int $z, float $b): float { return min(1.0, $z / (2 * max(1, (int) ceil($b)))); }
    public static function momentumNext(float $m, float $x, ?float $bForP, int $a, int $v, int $z): float
    {
        if ($a === 0 && $x == 0.0) return $m;
        $b = $bForP ?? 1.0; $p = self::p($x, $b);
        $h = self::healthH($a, $v); $j = self::agingJ($z, $b);
        return 0.75 * $m + 25 * $p * $h * (1 - $j / 2);
    }
    public static function rho(float $lambda, float $mu): float { return $lambda / max($mu, 0.1); }
    public static function pressure(?float $netInflow, ?float $wipLimitRatio, ?float $oldestWipDays): float
    {
        $sum = 0.0;
        if ($netInflow !== null) $sum += 0.40 * self::clampUnit(7 * $netInflow / 10);
        if ($wipLimitRatio !== null) $sum += 0.35 * self::clampUnit($wipLimitRatio - 0.5);
        if ($oldestWipDays !== null) $sum += 0.25 * self::clampUnit($oldestWipDays / 6);
        return $sum;
    }

    /**
     * Settle one day. $state: baseline_millionths(?int), lifetime_xp int, momentum float,
     * streak_days int, tidy_streak int, verified_ships int, verified_days int, tidy_days int, independent_ships int
     * $day: X float, V int, A int, Z int, scheduled bool, verified_ships int, independent_ships int
     */
    public static function settleDay(array $state, array $day): array
    {
        $x = (float)($day['X'] ?? 0); $v = (int)($day['V'] ?? 0); $a = (int)($day['A'] ?? 0); $z = (int)($day['Z'] ?? 0);
        $scheduled = (bool)($day['scheduled'] ?? true);
        $bM = $state['baseline_millionths'] ?? null;
        $bForScoring = $bM === null ? ($x > 0 ? $x : 1.0) : self::fromMillionths($bM);
        // If unset and positive, seed B=X before scoring so p=0.5
        $p = self::p($x, $bForScoring);
        $xp = ($bM === null && $x == 0.0) ? 0 : (int) floor(100 * $p);
        if ($bM === null && $x == 0.0) $xp = 0;
        $t = (int)($state['lifetime_xp'] ?? 0) + $xp;
        $mOld = (float)($state['momentum'] ?? 50.0);
        $mNew = self::momentumNext($mOld, $x, $bForScoring, $a, $v, $z);
        $bNewM = self::updateBaselineMillionths($bM, $x);

        $streak = (int)($state['streak_days'] ?? 0); $tidy = (int)($state['tidy_streak'] ?? 0);
        $lost = false; $tidyLost = false;
        if ($scheduled) {
            $workMet = $v > 0; $tidyMet = $v > 0 && $a <= $v && $z === 0;
            if ($workMet) $streak++; elseif ($streak > 0) { $streak = 0; $lost = true; }
            if ($tidyMet) $tidy++; elseif ($tidy > 0) { $tidy = 0; $tidyLost = true; }
        }
        $coalesced = ($lost || $tidyLost);
        $vs = (int)($day['verified_ships'] ?? $v); $ind = (int)($day['independent_ships'] ?? 0);
        $newState = $state;
        $newState['baseline_millionths'] = $bNewM;
        $newState['lifetime_xp'] = $t;
        $newState['momentum'] = $mNew;
        $newState['streak_days'] = $streak; $newState['tidy_streak'] = $tidy;
        $newState['verified_ships'] = (int)($state['verified_ships'] ?? 0) + $vs;
        $newState['independent_ships'] = (int)($state['independent_ships'] ?? 0) + $ind;
        if ($v > 0) $newState['verified_days'] = (int)($state['verified_days'] ?? 0) + 1;
        if ($scheduled && $v > 0 && $a <= $v && $z === 0) $newState['tidy_days'] = (int)($state['tidy_days'] ?? 0) + 1;
        return ['state'=>$newState,'xp'=>$xp,'p'=>$p,'level'=>self::levelFor($t),'H'=>self::healthH($a,$v),'J'=>self::agingJ($z,$bForScoring),
            'baseline'=> $bNewM===null?null:self::fromMillionths($bNewM),'streak_lost'=>$lost,'tidy_lost'=>$tidyLost,'loss_coalesced'=>$coalesced,
            'work_met'=> $scheduled ? $v>0 : null,'tidy_met'=> $scheduled ? ($v>0 && $a<=$v && $z===0) : null];
    }

    public static function isScheduledWeekday(string $utcDate, array $weekdays = [1,2,3,4,5]): bool
    {
        $dow = (int) date('N', strtotime($utcDate . ' UTC')); // 1 Mon ..7 Sun
        return in_array($dow, $weekdays, true);
    }
    /** 2-hour loose-thread forecast: only in final 7200s of scheduled day. */
    public static function looseThreadForecast(bool $scheduled, int $secondsRemaining, bool $projectedWorkMet, bool $projectedTidyMet, int $streakDays, int $tidyStreak): array
    {
        $inWindow = $scheduled && $secondsRemaining >= 0 && $secondsRemaining <= 7200;
        return ['at_risk'=> $inWindow && !$projectedWorkMet && $streakDays>0,
                'tidy_at_risk'=> $inWindow && !$projectedTidyMet && $tidyStreak>0];
    }
    public static function generateRunRef(string $game, int $ownerId, string $utcDay, string $mode, string $season, string $secret = 'pip'): string
    {
        $raw = hash_hmac('sha256', implode('|', [$game,$ownerId,$utcDay,$mode,$season]), $secret);
        $ref = 'pip_' . substr($raw, 0, 40);
        return strlen($ref) <= 64 ? $ref : substr($ref, 0, 64);
    }
}
