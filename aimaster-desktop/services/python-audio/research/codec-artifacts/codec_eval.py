"""Evaluate codec-damage features against manufactured ground truth.

Three questions, in order of how much they matter, written before the corpus
finished so the method cannot be chosen to flatter the result.

1. PAIRED DIRECTION.  Each track appears clean and damaged, so the comparison
   can be within-track: does the feature move the same way on every track?
   That is a sign test with n = tracks, and 40/40 is p = 9e-13.  It is the
   easiest question and the least useful on its own -- it needs the clean twin,
   which a real file never has.

2. SINGLE-FILE THRESHOLD.  A detector sees one file.  So: fit a threshold on a
   TRAIN half of the tracks, then report false positives on clean and false
   negatives on damaged in the TEST half it never saw.  Splitting by TRACK, not
   by file, or the clean and damaged halves of one song land on both sides and
   the score is about memorising songs.

3. WHICH BITRATES.  128 kbps and 256 kbps are not one problem.  A detector that
   catches 128 and misses 256 is still worth having, and saying so is better
   than one averaged number that hides it.

The honest failure mode is named too: if nothing separates 256 kbps from clean,
that is the answer, and the feature set is what has to change -- not the corpus
size, since the label here is free.
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

rows = [json.loads(l) for l in Path(sys.argv[1]).read_text(encoding="utf-8").splitlines() if l.strip()]
print(f"tracks: {len(rows)}")
if not rows:
    sys.exit("no data")

VARIANTS = [v for v in rows[0]["variants"] if v != "clean"]
FEATURES = sorted(rows[0]["variants"]["clean"])
print(f"variants: {VARIANTS}")
print(f"features: {FEATURES}\n")


def binom_sf(k: int, n: int, p: float = 0.5) -> float:
    if k <= 0:
        return 1.0
    if k > n:
        return 0.0
    return sum(math.comb(n, i) * p ** i * (1 - p) ** (n - i) for i in range(k, n + 1))


# ── 1. paired direction ────────────────────────────────────────────────────
print("PAIRED (same track, clean vs damaged) — tracks ordered correctly / n, p")
print(f"{'feature':>18} " + " ".join(f"{v:>12}" for v in VARIANTS))
best_dir: dict[str, int] = {}
for f in FEATURES:
    cells = []
    for v in VARIANTS:
        n = agree = 0
        for r in rows:
            if v not in r["variants"]:
                continue
            c, d = r["variants"]["clean"][f], r["variants"][v][f]
            if c == d:
                continue
            n += 1
            agree += 1 if d < c else 0
        # the direction is whichever wins; a feature is allowed to point down
        k = max(agree, n - agree)
        sign = -1 if agree >= n - agree else +1
        p = binom_sf(k, n) if n else 1.0
        best_dir[f] = sign
        cells.append(f"{k:2d}/{n:2d} {p:7.1e}" if n else "     -      ")
    print(f"{f:>18} " + " ".join(f"{c:>12}" for c in cells))


# ── 2. single-file threshold, split by track ───────────────────────────────
half = len(rows) // 2
train, test = rows[:half], rows[half:]
print(f"\nSINGLE FILE — threshold fitted on {len(train)} tracks, scored on {len(test)}")


def thresholds(values_clean, values_bad):
    """Midpoints between sorted unique values, as candidate cut points."""
    vals = sorted(set(values_clean) | set(values_bad))
    return [(a + b) / 2.0 for a, b in zip(vals[:-1], vals[1:])] or vals


for v in VARIANTS:
    print(f"\n  vs {v}")
    print(f"    {'feature':>18} {'thr':>12} {'train err':>10} "
          f"{'TEST fp':>8} {'TEST fn':>8} {'TEST acc':>9}")
    scored = []
    for f in FEATURES:
        cl = [r["variants"]["clean"][f] for r in train]
        bd = [r["variants"][v][f] for r in train if v in r["variants"]]
        if not bd:
            continue
        best = None
        for thr in thresholds(cl, bd):
            for direction in (-1, +1):
                # direction -1: damaged is BELOW the threshold
                fp = sum(1 for x in cl if (x < thr) == (direction < 0))
                fn = sum(1 for x in bd if (x < thr) != (direction < 0))
                err = (fp + fn) / (len(cl) + len(bd))
                if best is None or err < best[0]:
                    best = (err, thr, direction)
        err, thr, direction = best
        cl_t = [r["variants"]["clean"][f] for r in test]
        bd_t = [r["variants"][v][f] for r in test if v in r["variants"]]
        fp = sum(1 for x in cl_t if (x < thr) == (direction < 0))
        fn = sum(1 for x in bd_t if (x < thr) != (direction < 0))
        acc = 1.0 - (fp + fn) / max(len(cl_t) + len(bd_t), 1)
        scored.append((acc, f, thr, err, fp, len(cl_t), fn, len(bd_t), direction))
    for acc, f, thr, err, fp, ncl, fn, nbd, d in sorted(scored, reverse=True)[:4]:
        print(f"    {f:>18} {thr:>12.4g} {err:>9.0%} "
              f"{fp:>4}/{ncl:<3} {fn:>4}/{nbd:<3} {acc:>8.0%}"
              f"   ({'lower' if d < 0 else 'higher'} = damaged)")
