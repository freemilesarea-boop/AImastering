"""Pick 20 pairs that can tell the engine's harshness metric from its decoys.

The registered ordering is `harshnessIndex` -- the metric the engine already
computes and the one the catalogue would actually be labelled with, not an
ad-hoc band average invented for this test.

14 pairs are the strongest the catalogue offers on that axis.  6 are chosen
BECAUSE the brightness decoy points the other way on them.  That split is what
makes a pass attributable: a listener who follows harshnessIndex scores 20/20
on it and at most 14/20 on brightness (p = 0.058, fails), and a listener who is
really just hearing treble scores the mirror image.  Without those 6, the two
orderings agree on 18 of the 20 strongest pairs and the test cannot separate
them -- which is what the first attempt at this selection did.

One pair per artist, so no single artist carries the result.
"""
import json
import math
import random
import sys
from itertools import combinations
from pathlib import Path

EX, REF, OUT = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
STRONG, DISSOC = 14, 6

rows = json.loads(EX.read_text())
ref = json.loads(REF.read_text())["features"]["tonal"]["thirdOctSpectrumDb"]
bands = sorted((k for k in ref if f"toct_{k}" in rows[0]), key=float)
TREBLE = [b for b in bands if float(b) >= 8000]

for r in rows:
    v = [r[f"toct_{b}"] for b in bands]
    lvl = 10 * math.log10(sum(10 ** (x / 10) for x in v))
    r["_treble"] = sum(v[bands.index(b)] - lvl for b in TREBLE) / len(TREBLE)

by_artist: dict[str, list[dict]] = {}
for r in rows:
    by_artist.setdefault(r["artist"], []).append(r)

def sgn(x): return 1 if x > 0 else (-1 if x < 0 else 0)

cands = [(a, x, y) for a, ts in by_artist.items() for x, y in combinations(ts, 2)]
cands.sort(key=lambda p: -abs(p[1]["harshnessIndex"] - p[2]["harshnessIndex"]))

def agrees_with_treble(x, y):
    return sgn(x["harshnessIndex"] - y["harshnessIndex"]) == sgn(x["_treble"] - y["_treble"])

picked, used = [], set()
for a, x, y in cands:                                   # the 6 dissociating first
    if len([p for p in picked if p[0] == "dissoc"]) == DISSOC:
        break
    if a in used or agrees_with_treble(x, y):
        continue
    used.add(a); picked.append(("dissoc", a, x, y))
for a, x, y in cands:                                   # then the strongest
    if len([p for p in picked if p[0] == "strong"]) == STRONG:
        break
    if a in used:
        continue
    used.add(a); picked.append(("strong", a, x, y))

assert len(picked) == STRONG + DISSOC, len(picked)

pairs = []
for role, artist, x, y in picked:
    lo, hi = (x, y) if x["track_id"] < y["track_id"] else (y, x)
    target = min(lo["integratedLufs"], hi["integratedLufs"])
    pairs.append({
        "role": role,
        "artist": artist,
        "excerpt_length_sec": 10.0,
        "lo": {"track_id": lo["track_id"], "url": lo["url"],
               "excerpt_start_sec": lo["excerpt_start_sec"],
               "gain": round(10 ** ((target - lo["integratedLufs"]) / 20.0), 6)},
        "hi": {"track_id": hi["track_id"], "url": hi["url"],
               "excerpt_start_sec": hi["excerpt_start_sec"],
               "gain": round(10 ** ((target - hi["integratedLufs"]) / 20.0), 6)},
        "predictions": {
            "harshness_index": "lo" if lo["harshnessIndex"] > hi["harshnessIndex"] else "hi",
            "treble_8k": "lo" if lo["_treble"] > hi["_treble"] else "hi",
            "level": "lo" if lo["integratedLufs"] > hi["integratedLufs"] else "hi",
        },
        "measured": {
            "harshness_index_lo": round(lo["harshnessIndex"], 4),
            "harshness_index_hi": round(hi["harshnessIndex"], 4),
            "harshness_delta": round(lo["harshnessIndex"] - hi["harshnessIndex"], 4),
            "treble_delta_db": round(lo["_treble"] - hi["_treble"], 3),
            "level_delta_db": round(lo["integratedLufs"] - hi["integratedLufs"], 3),
        },
    })

rng = random.Random(20261210)
for p in pairs:
    p["lo_played_first"] = rng.random() < 0.5
rng.shuffle(pairs)
for i, p in enumerate(pairs):
    p["seq"] = i + 1
OUT.write_text(json.dumps(pairs, indent=1), encoding="utf-8")

d = sorted(abs(p["measured"]["harshness_delta"]) for p in pairs)
print(f"pairs {len(pairs)}  artists {len({p['artist'] for p in pairs})}  "
      f"roles {{'strong': {sum(1 for p in pairs if p['role']=='strong')}, "
      f"'dissoc': {sum(1 for p in pairs if p['role']=='dissoc')}}}")
print(f"|delta harshnessIndex|  min {d[0]:.3f}  median {d[len(d)//2]:.3f}  max {d[-1]:.3f}")
for decoy in ("treble_8k", "level"):
    k = sum(1 for p in pairs
            if p["predictions"]["harshness_index"] == p["predictions"][decoy])
    print(f"registered ordering agrees with {decoy:>9} decoy on {k}/20 pairs")
g = [p[s]["gain"] for p in pairs for s in ("lo", "hi")]
print(f"playback gain  min {min(g):.3f}  max {max(g):.3f}   "
      f"level spread before matching: "
      f"{max(abs(p['measured']['level_delta_db']) for p in pairs):.1f} dB")
print(f"lo played first on {sum(1 for p in pairs if p['lo_played_first'])}/20")
