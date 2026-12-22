<?php

declare(strict_types=1);

namespace Kanboard\Plugin\Pip\Model;

use InvalidArgumentException;

final class Xorshift32
{
    public static function next(int $seed): int
    {
        $x = ($seed & 0xffffffff) ?: 1;
        $x = ($x ^ ($x << 13)) & 0xffffffff;
        $x = ($x ^ ($x >> 17)) & 0xffffffff;

        return ($x ^ ($x << 5)) & 0xffffffff;
    }

    /** floor(draw * sum / 2^32), without overflowing a signed 64-bit integer. */
    public static function weightedDraw(int $draw, int $sum): int
    {
        if ($draw < 0 || $draw > 0xffffffff || $sum < 0) {
            throw new InvalidArgumentException('Invalid draw or weight sum');
        }

        // Fold the low two base-65536 digits with their carry before adding the high part.
        $carry = ($draw * ($sum & 0xffff)) >> 16;
        $low = ($draw * (($sum >> 16) & 0xffff) + $carry) >> 16;

        return $draw * ($sum >> 32) + $low;
    }
}
