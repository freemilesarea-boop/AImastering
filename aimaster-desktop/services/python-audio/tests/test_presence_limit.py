"""How far presence may be boosted, measured instead of typed.

`PRESENCE_MAX_BOOST_DB` was the rule: every presence boost, on every track,
held to +2.0 dB, with the stated reason "boost above +2 dB causes harshness"
and nothing measured behind it.  A single number cannot be right for every
track, and this one was wrong in both directions at once.

MEASURED on twenty catalogue tracks against the shipped Billboard reference
(100 lossless commercial masters), by `extract.py`'s own harshness index --
the power of 2-5 kHz over the mean of 700-1500 Hz and 6-10 kHz, which the
chart puts at 0.3379:

    8 of 20 are ALREADY harsher than the chart, 1.21x to 2.62x its index.
    11 of 20 have 3.78 to 12 dB of headroom before reaching it.

And what the flat cap did with that:

    2 of the 8 were BOOSTED anyway, +1.99 and +1.13 dB onto tracks at 1.21x
      and 1.72x the chart.  The other 6 were already receiving cuts, which a
      boost cap never touched -- so the harm was two tracks, not eight.
    11 were HELD BACK at +2.0 with 3.78 to 12 dB of headroom.  They now get
      +3.01 to +4.00, which is the +-4 dB band clamp rather than this guard.
    7 are unchanged, getting cuts either way.

TWO THINGS THIS FILE CAUGHT WHILE BEING WRITTEN, both of them mine.

First, a band-ratio stand-in.  `reference_matching.ReferenceProfile` carries
five band levels and no spectrum, so the first version derived the limit from
`pres - mid` against the reference's.  Over all twenty tracks that agrees with
the harshness index 18/20, r +0.854 -- but over the four decisions where it
changes the applied correction it is 2 right and 2 wrong, because the
agreement is carried by the easy cases.  It survives as the fallback for a
target with no harshness figure, and nothing else.

Second, a second implementation of the index.  `measure_harshness_index`
originally computed the same ratio with `multiband._band_rms_db`, which sums a
band's total power, while `extract._third_oct_spectrum` takes the MEAN power
per bin -- so the two weight a wide band against a narrow one differently and
disagreed by a factor running 0.30x to 4.02x across twelve tracks.  Not an
offset: a different measurement, being compared against a shipped reference's
number, which made an entire validation run meaningless.  It delegates to the
extractor now and the two agree to 0.00e+00.

Deliberately broken to confirm these fail rather than decorate -- run, with
__pycache__ cleared between runs:

    the harshness pair ignored, band ratio always used      7 of 33 fail
    `measure_harshness_index` reimplementing the index      1 of 33
    `targetHarshness` dropped from the chart target         1 of 62 (with
                                                              test_builtin_reference)
    the neighbour term dropped from the boost model         1 of 19
    the peaking response flattened to its centre gain       6 of 19

The fourth of those passed everything until
`test_the_boost_model_accounts_for_the_neighbours_moving_too` was added: every
other test here checks the solver against `_harshness_after_boost`, so a broken
model stays self-consistent.  Counts differ because they were run against
different file sets as the tests grew.
"""
from __future__ import annotations

import math

import pytest

from app.mastering.iterative import _presence_limit_for, _refine_band_corrections
from app.mastering.multiband import (
    BAND_KEYS,
    PRESENCE_MAX_BOOST_DB,
    PRESENCE_PROTECTION_KEY,
    _harshness_after_boost,
    build_multiband_eq_chain,
    presence_boost_limit_db,
)
from app.mastering.reference_matching import ReferenceProfile, derive_eq_correction

# The shipped Billboard reference: band levels by `multiband._band_rms_db`,
# harshness by `extract.harshness_index_for`.
CHART_BANDS = {"sub": -27.04, "low": -15.38, "mid": -17.29,
               "pres": -23.12, "air": -35.59}
CHART_HARSHNESS = 0.3379

# Four real catalogue tracks, by their measured harshness index.
#   ABOVE_BOOSTED  track 17, 1.72x the chart -- the flat cap gave it +1.13 dB
#   ABOVE_CUT      track 06, 2.62x -- already getting a -4.00 cut either way
#   BELOW_HELD     track 11, 0.58x -- held at +2.0 with 3 dB of room to spare,
#                  and the band ratio restrains it to 0.00 by mistake
#   DULL           track 19, 0.01x -- 150x below the chart
HARSH_ABOVE_BOOSTED = 0.5826
HARSH_ABOVE_CUT = 0.8862
HARSH_BELOW_HELD = 0.1945
HARSH_DULL = 0.0022

# Band sets matching two of those tracks, for the band-ratio fallback path.
BINDING_BANDS = {"sub": -30.0, "low": -18.0, "mid": -23.88,
                 "pres": -26.13, "air": -34.0}      # pres-mid -2.25
DULL_BANDS = {"sub": -30.0, "low": -16.0, "mid": -19.82,
              "pres": -36.97, "air": -40.0}         # pres-mid -17.15

MAX_BAND_CORRECTION_DB = 4.0


def _profile(bands: dict[str, float], harshness: float | None = None) -> ReferenceProfile:
    return ReferenceProfile(
        path="<measured>", durationSec=180.0, integratedLufs=-12.0,
        truePeakDbtp=-1.0, lra=4.0, samplePeakDb=-1.2, rmsDb=-14.0,
        crestDb=10.0, bands=dict(bands), stereoWidth=0.4, lrCorrelation=0.8,
        harshnessIndex=harshness,
    )


def _limit(harshness: float) -> float:
    return presence_boost_limit_db(
        {}, {}, input_harshness=harshness, reference_harshness=CHART_HARSHNESS)


def _chart_target() -> dict:
    return {"targetBands": dict(CHART_BANDS), "targetHarshness": CHART_HARSHNESS}


# ── the rule, on the instrument it is meant to use ──────────────────────────

def test_a_track_above_the_references_harshness_gets_nothing() -> None:
    """Both above-chart shapes, whether or not the cap was boosting them."""
    assert _limit(HARSH_ABOVE_BOOSTED) == 0.0
    assert _limit(HARSH_ABOVE_CUT) == 0.0
    # And the reference against itself asks for nothing, the same property the
    # re-anchored presets have.
    assert _limit(CHART_HARSHNESS) == 0.0


def test_a_track_below_it_gets_the_distance_to_it() -> None:
    held = _limit(HARSH_BELOW_HELD)
    assert held > PRESENCE_MAX_BOOST_DB, (
        f"a track at {HARSH_BELOW_HELD / CHART_HARSHNESS:.2f}x the chart's "
        f"harshness was limited to {held:.2f} dB, no more than the flat cap"
    )
    # The boost it is allowed lands it ON the reference, not past it.
    assert _harshness_after_boost(HARSH_BELOW_HELD, held) == pytest.approx(
        CHART_HARSHNESS, rel=1e-3)


def test_the_limit_is_monotonic_in_harshness() -> None:
    """Harsher input, less room.  A limit that is not monotonic is not a limit."""
    seq = [_limit(h) for h in (HARSH_DULL, HARSH_BELOW_HELD,
                               HARSH_ABOVE_BOOSTED, HARSH_ABOVE_CUT)]
    assert seq == sorted(seq, reverse=True), seq
    assert seq[0] > seq[1] > 0.0
    assert seq[2] == seq[3] == 0.0


def test_the_solver_lands_on_the_target_wherever_it_starts() -> None:
    for h in (0.001, 0.01, 0.05, 0.1, 0.2, 0.3, 0.3378):
        lim = _limit(h)
        after = _harshness_after_boost(h, lim)
        assert after <= CHART_HARSHNESS * 1.001, (
            f"from {h} the solver allowed {lim:.3f} dB, reaching {after:.4f} "
            f"against a ceiling of {CHART_HARSHNESS}"
        )


def test_a_silent_harsh_region_does_not_ask_for_infinite_gain() -> None:
    """index 0 has no finite solution, so something has to bound it."""
    lim = _limit(0.0)
    assert math.isfinite(lim)
    assert lim == 12.0, "the solver's own ceiling"
    # And the band clamp is what actually bounds it in production.
    out = derive_eq_correction(
        _profile(DULL_BANDS, harshness=0.0), _chart_target(),
        max_band_correction_db=MAX_BAND_CORRECTION_DB)
    assert out[PRESENCE_PROTECTION_KEY] == pytest.approx(MAX_BAND_CORRECTION_DB)


# ── the fallback, and why it is one ─────────────────────────────────────────

def test_the_band_ratio_is_used_only_when_harshness_is_missing() -> None:
    bands = dict(BINDING_BANDS)
    # Band ratio alone: this track reads as already past the reference.
    assert presence_boost_limit_db(bands, CHART_BANDS) == 0.0
    # With harshness, the same track gets the room it actually has.  This is
    # two of the four decisions the band ratio was getting wrong.
    with_index = presence_boost_limit_db(
        bands, CHART_BANDS,
        input_harshness=HARSH_BELOW_HELD, reference_harshness=CHART_HARSHNESS)
    assert with_index > PRESENCE_MAX_BOOST_DB


def test_half_a_harshness_pair_is_not_enough() -> None:
    """One side's index cannot be compared against the other side's absence."""
    bands = dict(BINDING_BANDS)
    only_input = presence_boost_limit_db(
        bands, CHART_BANDS, input_harshness=HARSH_BELOW_HELD)
    only_ref = presence_boost_limit_db(
        bands, CHART_BANDS, reference_harshness=CHART_HARSHNESS)
    assert only_input == only_ref == presence_boost_limit_db(bands, CHART_BANDS) == 0.0


def test_unmeasurable_returns_none_rather_than_guessing() -> None:
    for bad in ({}, {"pres": -20.0}, {"mid": -17.0},
                {"pres": "x", "mid": -17.0}, {"pres": float("nan"), "mid": -17.0}):
        assert presence_boost_limit_db(bad, CHART_BANDS) is None, bad
        assert presence_boost_limit_db(CHART_BANDS, bad) is None, bad
    # A non-finite index falls through to the bands rather than being used.
    assert presence_boost_limit_db(
        {}, {}, input_harshness=float("nan"),
        reference_harshness=CHART_HARSHNESS) is None


# ── both enforcement points ─────────────────────────────────────────────────

def test_derive_eq_correction_holds_presence_to_the_measured_limit() -> None:
    target = _chart_target()

    # Above the chart: zero, where the flat cap gave +1.13 dB.
    above = derive_eq_correction(
        _profile(BINDING_BANDS, harshness=HARSH_ABOVE_BOOSTED), target,
        max_band_correction_db=MAX_BAND_CORRECTION_DB)
    assert above[PRESENCE_PROTECTION_KEY] == 0.0

    # Below it: bounded by the band clamp, not by this guard.
    below = derive_eq_correction(
        _profile(DULL_BANDS, harshness=HARSH_DULL), target,
        max_band_correction_db=MAX_BAND_CORRECTION_DB)
    assert below[PRESENCE_PROTECTION_KEY] == pytest.approx(MAX_BAND_CORRECTION_DB)


def test_the_band_clamp_still_applies_on_top() -> None:
    """Measured headroom widens the presence limit; it does not widen the clamp."""
    out = derive_eq_correction(
        _profile(DULL_BANDS, harshness=HARSH_DULL), _chart_target(),
        max_band_correction_db=2.5)
    assert out[PRESENCE_PROTECTION_KEY] == pytest.approx(2.5)
    for band, v in out.items():
        assert -2.5 <= v <= 2.5, f"{band} escaped the clamp at {v}"


def test_cuts_are_never_limited() -> None:
    """Only boosts promote harshness; a cut toward the reference must pass."""
    log: list[dict] = []
    _, applied = build_multiband_eq_chain({"pres": -3.5}, protection_log=log,
                                          presence_boost_limit=0.0)
    entry = next(a for a in applied if a["band"] == PRESENCE_PROTECTION_KEY)
    assert entry["appliedDb"] == -3.5
    assert log == []


def test_the_chain_builder_takes_the_limit_and_says_what_it_did() -> None:
    log: list[dict] = []
    _, applied = build_multiband_eq_chain({"pres": +4.0}, protection_log=log,
                                          presence_boost_limit=0.0)
    entry = next(a for a in applied if a["band"] == PRESENCE_PROTECTION_KEY)
    assert entry["requestedDb"] == 4.0
    assert entry["appliedDb"] == 0.0
    assert len(log) == 1
    # The reason has to name the measurement, not a constant, or the log tells
    # the user something that is no longer true.
    assert "reference" in log[0]["reason"]
    assert f"+{PRESENCE_MAX_BOOST_DB}" not in log[0]["reason"]


def test_the_typed_constant_is_only_the_fallback() -> None:
    log: list[dict] = []
    _, applied = build_multiband_eq_chain({"pres": +4.0}, protection_log=log)
    entry = next(a for a in applied if a["band"] == PRESENCE_PROTECTION_KEY)
    assert entry["appliedDb"] == PRESENCE_MAX_BOOST_DB
    assert "no reference" in log[0]["reason"]

    # And the helper the loop uses falls back the same way.
    assert _presence_limit_for(_profile(DULL_BANDS), {}) == PRESENCE_MAX_BOOST_DB
    assert _presence_limit_for(_profile(DULL_BANDS, harshness=HARSH_DULL),
                               _chart_target()) > PRESENCE_MAX_BOOST_DB


# ── the iteration hole ──────────────────────────────────────────────────────

def test_the_refine_pass_is_limited_too() -> None:
    """
    `_refine_band_corrections` had no presence protection at all.

    It clamped to +-4 dB and nothing else, so from pass 2 the loop believed it
    had asked for up to +4 dB of presence while the chain builder rendered the
    capped value.  A feedback loop told the wrong number about its own output
    converges on the wrong place.
    """
    nxt = _refine_band_corrections(
        {PRESENCE_PROTECTION_KEY: 2.0},
        _profile(BINDING_BANDS, harshness=HARSH_ABOVE_BOOSTED), _chart_target())
    assert nxt[PRESENCE_PROTECTION_KEY] <= 0.0, (
        f"the refine pass proposed {nxt[PRESENCE_PROTECTION_KEY]:+.2f} dB of "
        "presence for a track already harsher than the target"
    )
    assert set(nxt) <= set(BAND_KEYS)
    for band, v in nxt.items():
        assert -4.0 <= v <= 4.0


def test_the_refine_pass_re_measures_against_the_latest_output() -> None:
    """
    Headroom is spent by using it, so pass 2 must not reuse pass 1's figure.

    Same previous correction, two current outputs: the one whose harshness has
    already climbed toward the target gets less than the one that has not.
    """
    target = _chart_target()
    far = _refine_band_corrections({PRESENCE_PROTECTION_KEY: 1.0},
                                   _profile(DULL_BANDS, harshness=HARSH_DULL),
                                   target)
    near = _refine_band_corrections({PRESENCE_PROTECTION_KEY: 1.0},
                                    _profile(DULL_BANDS, harshness=0.30),
                                    target)
    assert far[PRESENCE_PROTECTION_KEY] > near[PRESENCE_PROTECTION_KEY], (
        f"a track at 0.89x the target's harshness was allowed the same or more "
        f"presence ({near[PRESENCE_PROTECTION_KEY]:+.2f}) as one at 0.01x "
        f"({far[PRESENCE_PROTECTION_KEY]:+.2f})"
    )


# ── the two implementations are one ─────────────────────────────────────────

def test_the_harshness_measure_is_not_reimplemented() -> None:
    """
    `measure_harshness_index` must go through the extractor.

    It had its own copy, computed with `_band_rms_db`, and the two disagreed by
    0.30x to 4.02x across twelve tracks -- while one of them was being compared
    against a shipped reference produced by the other.  This asserts the
    delegation rather than the numbers, because the numbers are what drifts.
    """
    import inspect

    from app.mastering import multiband

    fn = multiband.measure_harshness_index
    src = inspect.getsource(fn)
    # The docstring explains the history and names the old implementation, so
    # the check has to read the CODE.  Matching prose is how a test starts
    # asserting its own comments.
    if fn.__doc__:
        src = src.replace(fn.__doc__, "")
    assert "harshness_index_for" in src, (
        "measure_harshness_index no longer calls the extractor; if it computes "
        "the index itself, its answer and a reference profile's are two "
        "different measurements"
    )
    assert "_band_rms_db" not in src, (
        "measure_harshness_index is summing band power again -- that is the "
        "implementation that disagreed with the extractor by up to 4x"
    )


def test_the_shipped_reference_still_reads_as_this_file_assumes() -> None:
    """Every figure above is relative to 0.3379; check the profile still says so."""
    from app.profiling import load_builtin_reference

    got = load_builtin_reference(
        "billboard-hot100-2026-03-28").features.tonal.harshnessIndex
    assert got == pytest.approx(CHART_HARSHNESS, abs=0.0001), (
        f"the shipped chart harshness is {got:.5f}, not {CHART_HARSHNESS} -- "
        "every per-track figure in this file's docstring was measured against "
        "the old value and needs re-deriving"
    )


# ── the boost model, re-derived rather than trusted ─────────────────────────

def test_the_boost_model_accounts_for_the_neighbours_moving_too() -> None:
    """
    One filter raises the harsh band AND both of its neighbours.

    The index is a ratio, so what matters is the DIFFERENCE between the gain at
    the harsh region and the gain at the neighbours -- a boost that lifted all
    three equally would not change it at all.  Dropping the neighbour term
    makes the model over-predict harshness, which shrinks the limit, and every
    other test in this file checks the solver against `_harshness_after_boost`
    itself, so all of them pass with it dropped.  That is the self-referential
    hole this closes: the combination is re-derived here from the filter
    response, not taken from the function under test.
    """
    from app.mastering.multiband import (
        BAND_DEFINITIONS, _peaking_gain_db,
    )
    from app.profiling.schema import (
        HARSH_BAND, HARSH_NEIGHBOUR_H, HARSH_NEIGHBOUR_L,
    )

    _lo, _hi, f0, q = BAND_DEFINITIONS[PRESENCE_PROTECTION_KEY]

    def at(band: tuple[float, float], g: float) -> float:
        return _peaking_gain_db(math.sqrt(band[0] * band[1]), f0, q, g)

    for gain in (0.5, 1.0, 2.0, 4.0, 8.0):
        dh = at(HARSH_BAND, gain)
        dn = 10.0 * math.log10(
            (10.0 ** (at(HARSH_NEIGHBOUR_L, gain) / 10.0)
             + 10.0 ** (at(HARSH_NEIGHBOUR_H, gain) / 10.0)) / 2.0)
        # The neighbours really do move -- otherwise there is nothing to drop.
        assert dn > 0.01, f"at {gain} dB the neighbours moved {dn:.4f} dB"
        assert dh > dn, "the harsh band must gain more than its neighbours"

        expected = 0.2 * 10.0 ** ((dh - dn) / 10.0)
        assert _harshness_after_boost(0.2, gain) == pytest.approx(expected, rel=1e-9), (
            f"at {gain} dB the model predicts "
            f"{_harshness_after_boost(0.2, gain):.6f}; the filter response says "
            f"{expected:.6f} ({dh:+.3f} dB harsh against {dn:+.3f} dB neighbours)"
        )


def test_a_boost_that_moved_everything_equally_would_change_nothing() -> None:
    """The ratio's defining property, which is what makes the model's shape right."""
    assert _harshness_after_boost(0.2, 0.0) == pytest.approx(0.2)
    # And more gain always means more harshness, since the filter is centred
    # inside the harsh region rather than on a neighbour.
    seq = [_harshness_after_boost(0.2, g) for g in (0.0, 1.0, 2.0, 4.0, 8.0)]
    assert seq == sorted(seq)
    assert seq[-1] > seq[0]
