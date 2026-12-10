"""The listening-label analysis, tested before any label exists.

An analysis written after the data arrives can be adjusted until it says
something.  These pin the two properties that make it worth trusting:

  · a pair cannot be recorded twice with opposite verdicts, because the pair
    is normalised and the constructor refuses the un-normalised form.  That is
    the failure `audio_qc_reports` had -- the same track carried HIGH and LOW
    with identical measurements.
  · the significance test contains its own search.  With 52 features and 8
    tracks a side, the best feature reaches AUC 0.81 ON SHUFFLED LABELS, so a
    test that compares one chosen feature against its own null calls noise a
    finding 88% of the time.

Deliberately broken to confirm these fail rather than decorate:

    the null built from the CHOSEN feature instead of the search   2 of 20 fail
    the pair normalisation dropped                                 1 of 20
    ranks not averaged over ties                                   1 of 20

The third passed until `test_ties_are_averaged_in_the_auc` was added: checking
only that `separation_test` avoided the constant feature passed anyway,
because the arbitrary tie order was not favourable on that seed.
"""
from __future__ import annotations

import math

import pytest

np = pytest.importorskip("numpy")

from app.profiling import listening
from app.profiling.listening import (
    Judgement,
    _auc,
    assign_classes,
    describe,
    from_rows,
    judge_agreement,
    rank_within_artist,
    self_consistency,
    separation_test,
)

A, B, C, D = "t-aaa", "t-bbb", "t-ccc", "t-ddd"


def j(lo: str, hi: str, verdict: str, judge: str = "j1", conf: int = 2,
      artist: str = "art1") -> Judgement:
    return Judgement(track_lo_id=lo, track_hi_id=hi, artist=artist,
                     verdict=verdict, judge_id=judge, confidence=conf)


# ── the contradiction the old label allowed ────────────────────────────────

def test_a_pair_must_be_stored_in_one_direction() -> None:
    """(A,B) and (B,A) as two rows is how a track ends up labelled both ways."""
    with pytest.raises(ValueError, match="track_lo_id < track_hi_id"):
        Judgement(track_lo_id=B, track_hi_id=A, artist="art1",
                  verdict="lo", judge_id="j1")
    with pytest.raises(ValueError, match="track_lo_id < track_hi_id"):
        Judgement(track_lo_id=A, track_hi_id=A, artist="art1",
                  verdict="lo", judge_id="j1")


def test_a_bad_verdict_or_confidence_is_refused() -> None:
    with pytest.raises(ValueError, match="verdict"):
        Judgement(track_lo_id=A, track_hi_id=B, artist="art1",
                  verdict="harsher", judge_id="j1")
    with pytest.raises(ValueError, match="confidence"):
        Judgement(track_lo_id=A, track_hi_id=B, artist="art1",
                  verdict="lo", judge_id="j1", confidence=0)


def test_rows_from_the_page_parse_and_a_broken_row_is_loud() -> None:
    rows = [{"track_lo_id": A, "track_hi_id": B, "artist": "art1",
             "verdict": "hi", "judge_id": "SH", "confidence": 3,
             "kind": "primary"}]
    got = from_rows(rows)
    assert len(got) == 1 and got[0].verdict == "hi" and got[0].confidence == 3
    with pytest.raises(ValueError, match="row 0"):
        from_rows([{"track_lo_id": A}])


# ── ranking ────────────────────────────────────────────────────────────────

def test_a_track_called_harsher_every_time_ranks_first() -> None:
    r = rank_within_artist([j(A, B, "lo"), j(A, C, "lo"), j(A, D, "lo"),
                            j(B, C, "lo"), j(B, D, "lo"), j(C, D, "lo")])
    assert r["art1"].ordered() == [A, B, C, D]
    assert r["art1"].comparisons == 6
    assert r["art1"].scores[A] == 1.0
    assert r["art1"].scores[D] == 0.0


def test_same_counts_half_to_each_side() -> None:
    """An indistinguishable pair pulls both toward the middle, not out."""
    r = rank_within_artist([j(A, B, "same")])
    assert r["art1"].scores[A] == pytest.approx(0.5)
    assert r["art1"].scores[B] == pytest.approx(0.5)


def test_confidence_weights_the_vote_without_discarding_it() -> None:
    low = rank_within_artist([j(A, B, "lo", conf=1), j(A, B, "hi", conf=3)])
    # The confident opposite verdict wins, but the uncertain one still moved it.
    assert 0.0 < low["art1"].scores[A] < 0.5


def test_rankings_do_not_mix_artists() -> None:
    r = rank_within_artist([j(A, B, "lo", artist="x"),
                            j(C, D, "lo", artist="y")])
    assert set(r) == {"x", "y"}
    assert set(r["x"].scores) == {A, B}
    assert set(r["y"].scores) == {C, D}


# ── class assignment ───────────────────────────────────────────────────────

def test_the_classes_are_the_halves_of_each_artist() -> None:
    labels = assign_classes(rank_within_artist(
        [j(A, B, "lo"), j(A, C, "lo"), j(A, D, "lo"),
         j(B, C, "lo"), j(B, D, "lo"), j(C, D, "lo")]))
    assert labels == {A: 1, B: 1, C: 0, D: 0}


def test_an_artist_with_too_few_tracks_is_skipped() -> None:
    """A split of two is a coin toss, not a label."""
    labels = assign_classes(rank_within_artist([j(A, B, "lo")]))
    assert labels == {}


def test_an_odd_count_drops_its_middle_rather_than_guessing() -> None:
    five = ["t-1", "t-2", "t-3", "t-4", "t-5"]
    js = []
    for i in range(len(five)):
        for k in range(i + 1, len(five)):
            js.append(j(five[i], five[k], "lo"))
    labels = assign_classes(rank_within_artist(js))
    assert sorted(labels) == ["t-1", "t-2", "t-4", "t-5"]
    assert labels["t-1"] == labels["t-2"] == 1
    assert labels["t-4"] == labels["t-5"] == 0


# ── agreement ──────────────────────────────────────────────────────────────

def test_agreement_counts_pairs_two_judges_both_answered() -> None:
    js = [j(A, B, "lo", judge="j1"), j(A, B, "lo", judge="j2"),
          j(C, D, "lo", judge="j1"), j(C, D, "hi", judge="j2")]
    assert judge_agreement(js) == pytest.approx(0.5)


def test_agreement_is_none_when_nobody_overlapped() -> None:
    assert judge_agreement([j(A, B, "lo", judge="j1")]) is None
    # And one judge answering twice is self-consistency, not agreement.
    assert judge_agreement([j(A, B, "lo", judge="j1"),
                            j(A, B, "hi", judge="j1")]) is None


def test_self_consistency_catches_a_judge_contradicting_themselves() -> None:
    assert self_consistency([j(A, B, "lo", judge="j1"),
                             j(A, B, "hi", judge="j1")]) == 0.0
    assert self_consistency([j(A, B, "lo", judge="j1"),
                             j(A, B, "lo", judge="j1")]) == 1.0


# ── the search inside the null ─────────────────────────────────────────────

def _random_features(n_tracks: int, n_feat: int, seed: int = 1):
    rng = np.random.default_rng(seed)
    ids = [f"t{i:03d}" for i in range(n_tracks)]
    feats = {t: {f"f{k}": float(v) for k, v in enumerate(rng.normal(size=n_feat))}
             for t, v in zip(ids, range(n_tracks))}
    # Redraw properly: one row per track.
    feats = {t: {f"f{k}": float(rng.normal()) for k in range(n_feat)} for t in ids}
    labels = {t: int(i < n_tracks // 2) for i, t in enumerate(ids)}
    return feats, labels


def test_pure_noise_does_not_come_back_as_a_finding() -> None:
    """
    The whole reason this module exists.

    40 tracks, 52 features, labels that mean nothing.  The best feature WILL
    reach a high AUC; the test has to refuse it anyway.
    """
    feats, labels = _random_features(40, 52, seed=5)
    res = separation_test(feats, labels, permutations=400, seed=5)
    assert res is not None
    assert res.auc > 0.6, (
        "the best of 52 features on 40 tracks should look impressive even on "
        f"noise; it only reached {res.auc:.3f}, so this test is not exercising "
        "the thing it was written for"
    )
    assert not res.separates, (
        f"noise was reported as a finding: AUC {res.auc:.3f} against a null "
        f"95th percentile of {res.null_p95:.3f}, p={res.p_value:.3f}"
    )
    assert res.p_value > 0.05


def test_a_planted_effect_is_found() -> None:
    feats, labels = _random_features(60, 52, seed=9)
    for t, lab in labels.items():
        if lab == 1:
            feats[t]["f0"] += 3.0          # unmistakable
    res = separation_test(feats, labels, permutations=400, seed=9)
    assert res is not None and res.separates
    assert res.feature == "f0"
    assert res.auc > res.null_p95


def test_the_p_value_cannot_be_zero() -> None:
    """With no permutation as extreme, the bound is 1/(perms+1), not 0."""
    feats, labels = _random_features(40, 4, seed=3)
    for t, lab in labels.items():
        if lab == 1:
            feats[t]["f0"] += 50.0
    res = separation_test(feats, labels, permutations=100, seed=3)
    assert res is not None
    assert res.p_value == pytest.approx(1 / 101, abs=1e-9)
    assert res.p_value > 0


def test_too_little_data_returns_none_rather_than_a_number() -> None:
    feats, labels = _random_features(4, 10, seed=2)
    assert separation_test(feats, labels, permutations=50) is None
    # And a side with fewer than three tracks.
    feats, labels = _random_features(20, 10, seed=2)
    for i, t in enumerate(sorted(labels)):
        labels[t] = 1 if i < 2 else 0
    assert separation_test(feats, labels, permutations=50) is None


def test_ties_are_averaged_in_the_auc() -> None:
    """
    A column of one value must score 0.5, not 1.0.

    Without averaging ranks over ties, `argsort` puts the equal values in some
    arbitrary stable order and the AUC reads whatever that order happens to
    give -- which on a constant feature is a perfect separation of nothing.
    Asserted on `_auc` directly: removing the averaging and checking only that
    `separation_test` picked a different feature passed anyway, because the
    arbitrary order was not favourable on that seed.
    """
    y = np.array([1] * 10 + [0] * 10)
    assert _auc(np.full(20, 7.0), y) == pytest.approx(0.5), (
        "a constant feature separates nothing and must score 0.5"
    )
    # Half tied, and the tie boundary lines up with the classes: still perfect.
    assert _auc(np.array([1.0] * 10 + [2.0] * 10), y) == pytest.approx(1.0)
    # Folded, so a feature that is perfectly backwards is just as separating.
    assert _auc(np.array([2.0] * 10 + [1.0] * 10), y) == pytest.approx(1.0)


def test_a_constant_feature_is_not_chosen() -> None:
    feats, labels = _random_features(20, 3, seed=4)
    for t in feats:
        feats[t]["f0"] = 7.0
    res = separation_test(feats, labels, permutations=200, seed=4)
    assert res is not None
    assert res.feature != "f0"


def test_describe_says_what_to_do_when_the_answer_is_no() -> None:
    feats, labels = _random_features(40, 52, seed=5)
    res = separation_test(feats, labels, permutations=200, seed=5)
    text = describe(res, agreement=0.78)
    assert "does not separate" in text
    assert "different features" in text, (
        "a null result has to say that more labels will not help, or the next "
        "person runs a bigger listening session for nothing"
    )
    assert "78%" in text
    assert "Not enough labelled tracks" in describe(None)


# ── The 20-pair pre-registered proxy test ─────────────────────────────────

def _j(lo, hi, verdict, *, artist="a", judge="J", kind="primary", conf=2):
    return listening.Judgement(track_lo_id=lo, track_hi_id=hi, artist=artist,
                               verdict=verdict, judge_id=judge,
                               confidence=conf, kind=kind)


def _pairs(n):
    """n pairs with ids that satisfy lo < hi."""
    return [(f"t{i:02d}a", f"t{i:02d}b") for i in range(n)]


def test_binomial_sf_matches_hand_computed_values():
    # P(X >= 15 | n=20, p=0.5) is the number the 20-pair design is sold on.
    assert listening.binomial_sf(15, 20, 0.5) == pytest.approx(0.0206947, abs=1e-7)
    # One step down must NOT clear 5%, or the threshold is in the wrong place.
    assert listening.binomial_sf(14, 20, 0.5) == pytest.approx(0.0576592, abs=1e-7)
    assert listening.binomial_sf(20, 20, 0.5) == pytest.approx(0.5 ** 20, rel=1e-12)
    assert listening.binomial_sf(0, 20, 0.5) == 1.0
    assert listening.binomial_sf(21, 20, 0.5) == 0.0


def test_binomial_sf_is_a_real_distribution():
    # Independent of the implementation: the tail at k plus the head below it
    # must be exactly 1, for every k.
    n = 13
    for k in range(0, n + 2):
        head = sum(math.comb(n, i) * 0.5 ** n for i in range(0, k))
        assert head + listening.binomial_sf(k, n, 0.5) == pytest.approx(1.0, abs=1e-12)


def test_threshold_is_the_smallest_k_that_clears_alpha():
    for n in range(5, 31):
        k = listening.preregistered_threshold(n)
        if k is None:
            continue
        assert listening.binomial_sf(k, n, 0.5) < 0.05
        # smallest: one less must fail, which is what stops the threshold
        # from drifting down after the verdicts are in
        assert listening.binomial_sf(k - 1, n, 0.5) >= 0.05


def test_twenty_pairs_needs_fifteen():
    assert listening.preregistered_threshold(20) == 15


def test_a_session_too_small_to_answer_says_so():
    assert listening.preregistered_threshold(4) is None
    v = listening.validate_proxy([_j("a", "b", "lo")], {("a", "b"): "lo"})
    assert v.n_effective == 1
    assert v.threshold is None
    assert "too few pairs" in listening.describe_validation(v)


def test_ties_are_not_counted_as_agreement_or_disagreement():
    ps = _pairs(20)
    preds = {p: "lo" for p in ps}
    js = [_j(lo, hi, "lo") for lo, hi in ps[:12]]
    js += [_j(lo, hi, "same") for lo, hi in ps[12:]]
    v = listening.validate_proxy(js, preds)
    assert (v.agree, v.disagree, v.ties) == (12, 0, 8)
    assert v.n_effective == 12          # not 20
    assert v.threshold == 10            # the rule re-evaluated at 12
    assert v.validates


def test_fourteen_of_twenty_does_not_validate():
    ps = _pairs(20)
    preds = {p: "lo" for p in ps}
    js = [_j(lo, hi, "lo") for lo, hi in ps[:14]]
    js += [_j(lo, hi, "hi") for lo, hi in ps[14:]]
    v = listening.validate_proxy(js, preds)
    assert (v.agree, v.disagree) == (14, 6)
    assert not v.validates
    out = listening.describe_validation(v)
    assert "validated at 5%" not in out
    # 14/20 misses the threshold but does not refute anything: the verdict has
    # to say which of those two it is, and must not blame ties it did not see.
    assert "inconclusive" in out
    assert "0 of the pairs were called same" not in out


def test_fifteen_of_twenty_validates():
    ps = _pairs(20)
    preds = {p: "lo" for p in ps}
    js = [_j(lo, hi, "lo") for lo, hi in ps[:15]]
    js += [_j(lo, hi, "hi") for lo, hi in ps[15:]]
    v = listening.validate_proxy(js, preds)
    assert v.validates
    assert "validated at 5%" in listening.describe_validation(v)


def test_predictions_come_from_the_argument_not_the_judgements():
    # The whole saving of the 20-pair design is that the ordering was named in
    # advance.  Inverting only the predictions must invert the score; if it
    # does not, the function is reading the verdicts to decide what it predicted.
    ps = _pairs(20)
    js = [_j(lo, hi, "lo") for lo, hi in ps]
    a = listening.validate_proxy(js, {p: "lo" for p in ps})
    b = listening.validate_proxy(js, {p: "hi" for p in ps})
    assert (a.agree, a.disagree) == (20, 0)
    assert (b.agree, b.disagree) == (0, 20)
    assert a.validates and not b.validates


def test_pairs_without_a_prediction_are_skipped():
    ps = _pairs(20)
    js = [_j(lo, hi, "lo") for lo, hi in ps]
    v = listening.validate_proxy(js, {p: "lo" for p in ps[:6]})
    assert v.n_effective == 6
    assert v.ties == 0


def test_a_bad_prediction_value_is_refused():
    with pytest.raises(ValueError):
        listening.validate_proxy([_j("a", "b", "lo")], {("a", "b"): "louder"})


def test_a_decoy_that_also_passes_makes_the_result_ambiguous():
    ps = _pairs(20)
    js = [_j(lo, hi, "lo") for lo, hi in ps[:18]] + \
         [_j(lo, hi, "hi") for lo, hi in ps[18:]]
    band = listening.validate_proxy(js, {p: "lo" for p in ps}, name="band")
    loud = listening.validate_proxy(js, {p: "lo" for p in ps}, name="level")
    assert band.validates and loud.validates
    out = listening.describe_validation(band, loud)
    assert "ambiguous" in out
    assert "validated at 5%" not in out


def test_a_decoy_that_fails_leaves_the_result_standing():
    ps = _pairs(20)
    js = [_j(lo, hi, "lo") for lo, hi in ps[:18]] + \
         [_j(lo, hi, "hi") for lo, hi in ps[18:]]
    band = listening.validate_proxy(js, {p: "lo" for p in ps}, name="band")
    # decoy predicts the opposite on most pairs, so it should fail
    loud = listening.validate_proxy(js, {p: "hi" for p in ps}, name="level")
    assert band.validates and not loud.validates
    assert "validated at 5%" in listening.describe_validation(band, loud)


# ── Telling "ruled out" apart from "too small to tell" ────────────────────

def test_upper_bound_brackets_the_observed_rate():
    for n in (8, 13, 20, 60):
        for k in range(0, n + 1):
            ub = listening.agreement_upper_bound(k, n)
            assert k / n <= ub + 1e-9, (k, n, ub)
            assert 0.0 <= ub <= 1.0
    # a complete sweep cannot be bounded below 1
    assert listening.agreement_upper_bound(20, 20) == 1.0


def test_upper_bound_tightens_as_the_session_grows():
    # same rate, more pairs -> a narrower claim.  If this ever stops holding,
    # the bound is not reading n and the power verdict below is decoration.
    wide = listening.agreement_upper_bound(9, 13)
    tight = listening.agreement_upper_bound(90, 130)
    assert wide > tight
    # 9/13 cannot rule anything out; neither can 90/130, because the rate
    # ITSELF (0.692) sits at the floor -- a bound can only be below the floor
    # when the observed rate is.  That is the distinction the verdict needs.
    assert wide > listening.USEFUL_AGREEMENT
    assert tight > listening.USEFUL_AGREEMENT
    assert listening.agreement_upper_bound(65, 130) < listening.USEFUL_AGREEMENT


def test_a_tie_heavy_session_is_inconclusive_not_a_refutation():
    # the shape of the real 20-pair session: 9 agree, 4 disagree, 7 same
    ps = _pairs(20)
    preds = {p: "lo" for p in ps}
    js = [_j(lo, hi, "lo") for lo, hi in ps[:9]]
    js += [_j(lo, hi, "hi") for lo, hi in ps[9:13]]
    js += [_j(lo, hi, "same") for lo, hi in ps[13:]]
    v = listening.validate_proxy(js, preds, name="harshnessIndex")
    assert (v.agree, v.disagree, v.ties, v.n_effective) == (9, 4, 7, 13)
    assert not v.validates
    assert not v.conclusive_null
    out = listening.describe_validation(v)
    assert "inconclusive" in out
    assert "ruled out" not in out
    assert "more pairs will not" not in out


def test_a_wide_clear_null_is_a_refutation():
    ps = _pairs(120)
    preds = {p: "lo" for p in ps}
    js = [_j(lo, hi, "lo") for lo, hi in ps[:60]]
    js += [_j(lo, hi, "hi") for lo, hi in ps[60:]]
    v = listening.validate_proxy(js, preds, name="harshnessIndex")
    assert not v.validates
    assert v.conclusive_null
    out = listening.describe_validation(v)
    assert "ruled out" in out
    assert "inconclusive" not in out


def test_the_inconclusive_verdict_says_how_many_more_pairs():
    ps = _pairs(20)
    preds = {p: "lo" for p in ps}
    js = [_j(lo, hi, "lo") for lo, hi in ps[:9]]
    js += [_j(lo, hi, "hi") for lo, hi in ps[9:13]]
    js += [_j(lo, hi, "same") for lo, hi in ps[13:]]
    out = listening.describe_validation(listening.validate_proxy(js, preds))
    assert "non-tie pairs" in out
    assert "more than this session" in out


def test_pairs_needed_grows_as_the_effect_shrinks():
    a = listening.pairs_needed(0.85)
    b = listening.pairs_needed(0.75)
    c = listening.pairs_needed(0.65)
    assert a < b < c
    assert listening.pairs_needed(0.50) is None
    assert listening.pairs_needed(0.40) is None
    # and the n it returns really does reach the power it promises
    for rate in (0.65, 0.75, 0.85):
        n = listening.pairs_needed(rate)
        k = listening.preregistered_threshold(n)
        assert listening.binomial_sf(k, n, rate) >= 0.80


def test_a_pass_is_still_a_pass_once_power_is_considered():
    ps = _pairs(20)
    preds = {p: "lo" for p in ps}
    js = [_j(lo, hi, "lo") for lo, hi in ps[:18]] + \
         [_j(lo, hi, "hi") for lo, hi in ps[18:]]
    v = listening.validate_proxy(js, preds)
    assert v.validates and not v.conclusive_null
    out = listening.describe_validation(v)
    assert "validated at 5%" in out
    assert "inconclusive" not in out and "ruled out" not in out
