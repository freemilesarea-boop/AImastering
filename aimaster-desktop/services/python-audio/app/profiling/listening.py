"""Turning pairwise listening judgements into a label set, and testing it.

Written BEFORE any judgement exists, on purpose.  An analysis written after
seeing the data is an analysis that can be adjusted until it says something,
and the thing it would be adjusted toward is exactly the false positive this
module is built to refuse.

THE SHAPE OF THE PROBLEM.  Listeners compare two tracks BY THE SAME ARTIST and
say which is harsher.  Four tracks per artist, fully round-robined, gives a
local ordering; the top half and bottom half of each artist become the two
classes, so artist is MATCHED rather than confounded.  That is the correction
for how `audio_qc_reports` failed -- 51 tracks from 22 artists, so its label
could not be told apart from "which generator made this".

WHY THE PERMUTATION TEST IS NOT OPTIONAL.  `extract_profile` gives 52 features.
Asking all 52 "do you separate these classes" and keeping the best is a search,
and a search finds something in noise.  Measured on 41 real catalogue tracks
with labels shuffled at random:

    n per class   median best AUC   95th pct   P(best AUC >= 0.75)
              8             0.812      0.922                 88.5%
             12             0.757      0.855                 57.8%
             16             0.719      0.813                 26.2%
             24             0.677      0.757                  6.8%
             32             0.659      0.729                  2.0%

So at eight per class, "the best feature reaches AUC 0.81" is what NOTHING
looks like.  A finding has to beat the 95th percentile of that column, and the
only honest way to know the column is to compute it on the same features and
the same n -- which `separation_test` does, every time, rather than comparing
against a remembered threshold.

The planned set is 48 per class from 192 judgements, where the null's 95th
percentile is 0.683 and a real effect of d=1.0 is found 94% of the time.
"""
from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any, Iterable, Sequence

try:
    import numpy as np
    HAS_NP = True
except ImportError:                                        # pragma: no cover
    HAS_NP = False

VERDICTS = ("lo", "hi", "same")


@dataclass(frozen=True)
class Judgement:
    """One listener's answer about one pair, as the page records it."""
    track_lo_id: str
    track_hi_id: str
    artist: str
    verdict: str
    judge_id: str
    confidence: int = 2
    kind: str = "primary"

    def __post_init__(self) -> None:
        if self.verdict not in VERDICTS:
            raise ValueError(f"verdict must be one of {VERDICTS}, got {self.verdict!r}")
        if self.track_lo_id >= self.track_hi_id:
            raise ValueError(
                "a pair must be stored with track_lo_id < track_hi_id so that "
                "(A,B) and (B,A) cannot become two rows that disagree"
            )
        if not 1 <= self.confidence <= 3:
            raise ValueError(f"confidence is 1-3, got {self.confidence}")


def from_rows(rows: Iterable[dict[str, Any]]) -> list[Judgement]:
    """Parse the listening page's JSON rows, skipping nothing silently."""
    out: list[Judgement] = []
    for i, r in enumerate(rows):
        try:
            out.append(Judgement(
                track_lo_id=str(r["track_lo_id"]),
                track_hi_id=str(r["track_hi_id"]),
                artist=str(r["artist"]),
                verdict=str(r["verdict"]),
                judge_id=str(r["judge_id"]),
                confidence=int(r.get("confidence", 2)),
                kind=str(r.get("kind", "primary")),
            ))
        except (KeyError, ValueError) as exc:
            raise ValueError(f"row {i} is not a usable judgement: {exc}") from exc
    return out


# ── Agreement: the ceiling any feature is read against ─────────────────────

def judge_agreement(judgements: Sequence[Judgement]) -> float | None:
    """
    How often two judges answering the same pair gave the same verdict.

    None when no pair was answered twice.  This is the number every AUC below
    has to be read against: a feature cannot be expected to predict a label
    more reliably than the label predicts itself.
    """
    by_pair: dict[tuple[str, str], list[Judgement]] = defaultdict(list)
    for j in judgements:
        by_pair[(j.track_lo_id, j.track_hi_id)].append(j)

    agree = total = 0
    for group in by_pair.values():
        seen: dict[str, str] = {}
        for j in group:
            if j.judge_id in seen:
                continue
            seen[j.judge_id] = j.verdict
        verdicts = list(seen.values())
        for a in range(len(verdicts)):
            for b in range(a + 1, len(verdicts)):
                total += 1
                agree += verdicts[a] == verdicts[b]
    return agree / total if total else None


def self_consistency(judgements: Sequence[Judgement]) -> float | None:
    """How often ONE judge gave the same verdict on a pair they saw twice."""
    by_key: dict[tuple[str, str, str], list[str]] = defaultdict(list)
    for j in judgements:
        by_key[(j.judge_id, j.track_lo_id, j.track_hi_id)].append(j.verdict)
    agree = total = 0
    for verdicts in by_key.values():
        for a in range(len(verdicts)):
            for b in range(a + 1, len(verdicts)):
                total += 1
                agree += verdicts[a] == verdicts[b]
    return agree / total if total else None


# ── From comparisons to a score, per artist ────────────────────────────────

@dataclass
class ArtistRanking:
    artist: str
    scores: dict[str, float] = field(default_factory=dict)
    comparisons: int = 0

    def ordered(self) -> list[str]:
        """Harshest first.  Ties break on track id, so the order is stable."""
        return sorted(self.scores, key=lambda t: (-self.scores[t], t))


def rank_within_artist(judgements: Sequence[Judgement]) -> dict[str, ArtistRanking]:
    """
    A harshness score per track, from the comparisons inside its own artist.

    The score is the share of comparisons a track was called the harsher of --
    a "same" counts half to each side, which is what makes an indistinguishable
    pair push both tracks toward the middle instead of being thrown away.
    Confidence weights the vote, so an uncertain judgement still counts and
    counts less.

    Scores are NOT comparable across artists, and nothing here pretends they
    are: the class assignment that follows is per-artist for that reason.
    """
    wins: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
    seen: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
    counts: dict[str, int] = defaultdict(int)

    for j in judgements:
        w = float(j.confidence)
        lo, hi, a = j.track_lo_id, j.track_hi_id, j.artist
        seen[a][lo] += w
        seen[a][hi] += w
        counts[a] += 1
        if j.verdict == "lo":
            wins[a][lo] += w
        elif j.verdict == "hi":
            wins[a][hi] += w
        else:
            wins[a][lo] += w / 2.0
            wins[a][hi] += w / 2.0

    out: dict[str, ArtistRanking] = {}
    for artist, totals in seen.items():
        out[artist] = ArtistRanking(
            artist=artist,
            scores={t: wins[artist][t] / w for t, w in totals.items() if w > 0},
            comparisons=counts[artist],
        )
    return out


def assign_classes(
    rankings: dict[str, ArtistRanking],
    *,
    min_tracks_per_artist: int = 4,
) -> dict[str, int]:
    """
    {track_id: 1 for the harsher half of its artist, 0 for the cleaner half}.

    Artists with an odd count drop their middle track rather than pushing it
    into a half it did not earn.  Artists with fewer than
    `min_tracks_per_artist` are skipped entirely: a split of two is a coin
    toss wearing a label's clothes.
    """
    labels: dict[str, int] = {}
    for ranking in rankings.values():
        order = ranking.ordered()
        if len(order) < min_tracks_per_artist:
            continue
        half = len(order) // 2
        for t in order[:half]:
            labels[t] = 1
        for t in order[len(order) - half:]:
            labels[t] = 0
    return labels


# ── Does anything measurable separate them? ────────────────────────────────

def _auc(values: "np.ndarray", labels: "np.ndarray") -> float:
    """Mann-Whitney AUC, folded so 0.5 is no separation and 1.0 is perfect."""
    pos = labels == 1
    n1, n0 = int(pos.sum()), int((~pos).sum())
    if n1 == 0 or n0 == 0:
        return 0.5
    order = np.argsort(values, kind="stable")
    ranks = np.empty(len(order), dtype=float)
    ranks[order] = np.arange(1, len(order) + 1)
    # Average ranks over ties, or a constant feature scores 1.0.
    _, inv, counts = np.unique(values, return_inverse=True, return_counts=True)
    sums = np.zeros(len(counts))
    np.add.at(sums, inv, ranks)
    ranks = (sums / counts)[inv]
    auc = (ranks[pos].sum() - n1 * (n1 + 1) / 2) / (n1 * n0)
    return float(max(auc, 1.0 - auc))


@dataclass
class SeparationResult:
    feature: str
    auc: float
    null_p95: float
    p_value: float
    n_pos: int
    n_neg: int
    n_features: int
    permutations: int

    @property
    def separates(self) -> bool:
        return self.auc > self.null_p95 and self.p_value < 0.05


def separation_test(
    features: dict[str, dict[str, float]],
    labels: dict[str, int],
    *,
    permutations: int = 2000,
    seed: int = 0,
) -> SeparationResult | None:
    """
    Best feature by AUC, with the SEARCH ITSELF inside the null.

    `features` is {track_id: {feature_name: value}}; `labels` is the output of
    `assign_classes`.  Only tracks present in both are used.

    The p-value is the share of label shuffles whose BEST-of-all-features AUC
    reached the observed one.  That is the whole point: comparing one chosen
    feature against its own null would ignore that it was chosen out of fifty,
    which is how a null result is reported as a finding.

    None when there is not enough to test -- fewer than three tracks on a side,
    or no feature shared by every track.
    """
    if not HAS_NP:                                          # pragma: no cover
        raise RuntimeError("numpy is required for separation_test")

    ids = sorted(set(features) & set(labels))
    if len(ids) < 6:
        return None
    names = sorted(set.intersection(*(set(features[i]) for i in ids)))
    names = [n for n in names
             if all(isinstance(features[i][n], (int, float))
                    and math.isfinite(float(features[i][n])) for i in ids)]
    if not names:
        return None

    X = np.array([[float(features[i][n]) for n in names] for i in ids])
    y = np.array([labels[i] for i in ids], dtype=int)
    keep = np.std(X, axis=0) > 0
    if not keep.any():
        return None
    X, names = X[:, keep], [n for n, k in zip(names, keep) if k]

    n_pos, n_neg = int((y == 1).sum()), int((y == 0).sum())
    if n_pos < 3 or n_neg < 3:
        return None

    observed = np.array([_auc(X[:, j], y) for j in range(X.shape[1])])
    best_j = int(np.argmax(observed))
    best = float(observed[best_j])

    rng = np.random.default_rng(seed)
    null = np.empty(permutations)
    for p in range(permutations):
        shuffled = rng.permutation(y)
        null[p] = max(_auc(X[:, j], shuffled) for j in range(X.shape[1]))

    return SeparationResult(
        feature=names[best_j],
        auc=best,
        null_p95=float(np.percentile(null, 95)),
        # +1 on both sides: with no permutation at least as extreme, the
        # honest p-value is bounded by the number of permutations, not 0.
        p_value=float((np.sum(null >= best) + 1) / (permutations + 1)),
        n_pos=n_pos,
        n_neg=n_neg,
        n_features=len(names),
        permutations=permutations,
    )


def describe(result: SeparationResult | None, agreement: float | None = None) -> str:
    """One paragraph a person can act on, including when the answer is no."""
    if result is None:
        return ("Not enough labelled tracks to test: at least three on each "
                "side, and one feature every track has.")
    lines = [
        f"best feature: {result.feature}  AUC {result.auc:.3f}",
        f"null 95th percentile over {result.n_features} features, "
        f"{result.permutations} shuffles: {result.null_p95:.3f}",
        f"p = {result.p_value:.4f}   n = {result.n_pos} harsher / "
        f"{result.n_neg} cleaner",
    ]
    if agreement is not None:
        lines.append(f"judge agreement: {agreement:.0%} -- no feature can be "
                     "expected to beat the label's own consistency")
    if result.separates:
        lines.append("VERDICT: separates. Confirm on new tracks before "
                     "building anything on it.")
    else:
        lines.append(
            "VERDICT: does not separate. More labels will not help if the "
            "effect is simply not in these features -- the next move is "
            "different features (timing and phase rather than spectrum), not "
            "a bigger listening session.")
    return "\n".join(lines)


# ── The 20-pair pre-registered test of a measured proxy ────────────────────
#
# The 192-judgement design above is sized for SEARCH: 52 candidate features,
# ~13 independent questions, so the null's best-of-52 AUC sits at 0.683 and the
# sample has to be large enough to clear it.
#
# If instead ONE ordering is named in advance -- "the engine's 2-5 kHz band
# measurement says this side is harsher" -- there is nothing to search, and a
# sign test on 20 pairs is a valid 5% test: P(X>=15 | n=20, p=0.5) = 0.0207.
# That is a 9x smaller listening session, bought entirely by giving up the
# freedom to pick the feature afterwards.  Naming the ordering after seeing the
# verdicts would spend that back, so `validate_proxy` takes the predictions as
# an argument and never derives them from the judgements.
#
# A pass has one more hurdle.  Pairs chosen for a large band difference also
# tend to differ in level and in overall brightness, and "louder" and
# "brighter" both read as "harsher" to a listener.  So the same test is run
# against a DECOY ordering, and agreement that the decoy explains just as well
# is not evidence for the band measurement.

PREREGISTERED_ALPHA = 0.05

# The agreement rate below which a measured ordering is not worth labelling a
# catalogue with.  This is a CHOSEN floor, not a derived one: at 0.70 the proxy
# already contradicts the ear on 3 pairs in 10, and `assign_classes` reads three
# comparisons per track, so the class a track lands in stops being trustworthy
# well before the rate reaches chance.  It is named here so that a verdict can
# say which of two different failures happened, and so moving it is a visible
# edit rather than a re-reading of the same number.
USEFUL_AGREEMENT = 0.70


def binomial_sf(k: int, n: int, p: float = 0.5) -> float:
    """P(X >= k) for X ~ Binomial(n, p).  Exact, no scipy."""
    if k <= 0:
        return 1.0
    if k > n:
        return 0.0
    return sum(math.comb(n, i) * p ** i * (1.0 - p) ** (n - i)
               for i in range(k, n + 1))


def preregistered_threshold(n: int, alpha: float = PREREGISTERED_ALPHA) -> int | None:
    """
    Smallest k with P(X >= k | n, 0.5) < alpha.

    The threshold is a RULE evaluated at the n that survives ties, not a number
    chosen once and then re-chosen when the n comes out inconvenient.  None
    means no k clears alpha at this n, i.e. the session is too small to be able
    to answer -- which is a result, and better delivered than hidden.
    """
    for k in range(1, n + 1):
        if binomial_sf(k, n, 0.5) < alpha:
            return k
    return None


def agreement_upper_bound(k: int, n: int, level: float = 0.95) -> float:
    """
    Exact upper confidence bound on the true agreement rate, by bisection.

    This is what separates "the ordering is wrong" from "the session was too
    small to tell" -- a distinction a p-value alone cannot make, and the one a
    verdict gets wrong if it reports only significance.  P(X <= k | p) is
    decreasing in p, so there is a single crossing to find.
    """
    if n <= 0:
        return 1.0
    if k >= n:
        return 1.0
    tail = 1.0 - level
    lo, hi = 0.0, 1.0
    for _ in range(200):
        mid = (lo + hi) / 2.0
        # P(X <= k | mid) == 1 - P(X >= k+1 | mid)
        if 1.0 - binomial_sf(k + 1, n, mid) > tail:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2.0


def pairs_needed(
    true_rate: float,
    *,
    power: float = 0.80,
    alpha: float = PREREGISTERED_ALPHA,
    limit: int = 1000,
) -> int | None:
    """Smallest number of non-tie pairs that would detect `true_rate`."""
    if true_rate <= 0.5:
        return None
    for n in range(2, limit + 1):
        k = preregistered_threshold(n, alpha)
        if k is not None and binomial_sf(k, n, true_rate) >= power:
            return n
    return None


@dataclass
class ProxyValidation:
    name: str
    n_effective: int
    agree: int
    disagree: int
    ties: int
    p_value: float
    threshold: int | None

    @property
    def validates(self) -> bool:
        return self.p_value < PREREGISTERED_ALPHA

    @property
    def rate(self) -> float | None:
        return self.agree / self.n_effective if self.n_effective else None

    @property
    def upper_bound(self) -> float:
        return agreement_upper_bound(self.agree, self.n_effective)

    @property
    def conclusive_null(self) -> bool:
        """
        True only when a useful rate has been RULED OUT, not merely missed.

        Without this, a session that ties away half its pairs reports the same
        verdict as one that genuinely found nothing, and the second verdict --
        "more pairs will not help" -- is a claim about power that a failed
        significance test does not support.
        """
        return (not self.validates
                and self.n_effective > 0
                and self.upper_bound < USEFUL_AGREEMENT)


def validate_proxy(
    judgements: Sequence[Judgement],
    predictions: dict[tuple[str, str], str],
    *,
    name: str = "band 2-5 kHz",
) -> ProxyValidation:
    """
    Sign test of a named ordering against the listener.

    `predictions[(lo_id, hi_id)]` is "lo" or "hi": which side the measurement
    claims is harsher.  Pairs the judge called "same" carry no sign and are
    counted as ties, not as agreement and not as disagreement -- a tie is the
    judge saying the pair does not order, and scoring it either way would be
    inventing a verdict they declined to give.
    """
    agree = disagree = ties = 0
    for j in judgements:
        pred = predictions.get((j.track_lo_id, j.track_hi_id))
        if pred is None:
            continue
        if pred not in ("lo", "hi"):
            raise ValueError(f"prediction must be 'lo' or 'hi', got {pred!r}")
        if j.verdict == "same":
            ties += 1
        elif j.verdict == pred:
            agree += 1
        else:
            disagree += 1
    n = agree + disagree
    return ProxyValidation(
        name=name,
        n_effective=n,
        agree=agree,
        disagree=disagree,
        ties=ties,
        p_value=binomial_sf(agree, n, 0.5) if n else 1.0,
        threshold=preregistered_threshold(n) if n else None,
    )


def describe_validation(
    primary: ProxyValidation,
    decoy: ProxyValidation | None = None,
) -> str:
    """What the 20-pair session established, including when it established nothing."""
    lines = [
        f"{primary.name}: {primary.agree}/{primary.n_effective} agree "
        f"({primary.ties} called same)",
        f"  one-sided sign test p = {primary.p_value:.4f}"
        + (f", pre-registered threshold {primary.threshold}/{primary.n_effective}"
           if primary.threshold is not None
           else ", NO threshold clears 5% at this n -- too few pairs to answer"),
    ]
    if decoy is not None:
        lines.append(
            f"{decoy.name} (decoy): {decoy.agree}/{decoy.n_effective} agree, "
            f"p = {decoy.p_value:.4f}"
        )

    if primary.n_effective:
        lines.append(
            f"  observed rate {primary.rate:.3f}, 95% upper bound "
            f"{primary.upper_bound:.3f} (useful floor {USEFUL_AGREEMENT:.2f})"
        )

    if primary.conclusive_null:
        lines.append(
            f"VERDICT: {primary.name} is ruled out. Even the optimistic end of "
            f"the interval is below the rate the catalogue would need, so more "
            f"pairs will not rescue it -- the ordering is not what the ear "
            f"follows. Next move is different features (timing and phase "
            f"rather than spectrum), not a longer session."
        )
    elif not primary.validates:
        need = pairs_needed(max(primary.rate or 0.0, USEFUL_AGREEMENT))
        more = ("" if need is None
                else f" Settling it needs about {need} non-tie pairs "
                     f"({need - primary.n_effective} more than this session "
                     f"produced).")
        why = (f", and {primary.ties} of the pairs were called same and carry "
               f"no sign" if primary.ties else "")
        lines.append(
            f"VERDICT: inconclusive -- not a pass, and not a refutation. The "
            f"interval still contains rates that would be useful, so this "
            f"session was too small to decide{why}.{more}"
        )
    elif decoy is not None and decoy.validates:
        lines.append(
            "VERDICT: ambiguous. The listener agreed with the measurement, but "
            f"agreed with {decoy.name} too, and the pairs do not separate the "
            "two. Re-run on pairs matched for that before believing the band."
        )
    else:
        lines.append(
            "VERDICT: validated at 5%. The catalogue can be labelled by "
            "measurement from here. Confirm on pairs this session did not use "
            "before labelling all of it."
        )
    return "\n".join(lines)
