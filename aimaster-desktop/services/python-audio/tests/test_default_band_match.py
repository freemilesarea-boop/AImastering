"""Band shaping on the default path, and the level trap it has to avoid.

The default `master` path reached none of the band work: the app only ever
calls `analyze`, `master`, `qc_check` and `env_info`, so re-anchoring the
presets changed nothing a user heard.  Two builds rendered one jazz track to
the same 24-bit sample, differing only by +0.3556 dB of gain.

The join is only correct if it compares SHAPE.  Both sides are absolute dBFS
and the preset targets are anchored to masters near -8 LUFS, so a quiet input
is below every target and every band saturates at the clamp -- measured on a
real source, +4.00 dB on all four bands for all eight presets, which says
nothing about the track and double-counts gain the loudness stage adds anyway.

The test that holds this down is level invariance: adding a constant to every
input band must not change a single move.
"""
from __future__ import annotations

import math

import pytest

from app.mastering.default_band_match import (
    DEFAULT_PRESET,
    MAX_BAND_DB,
    band_match_chain,
    resolve_preset,
)
from app.mastering.multiband import BAND_DEFINITIONS
from app.mastering.reference_matching import (
    ReferenceProfile,
    band_level_offset_db,
    derive_eq_correction,
)
from app.mastering.reference_presets import REFERENCE_PRESETS

CHART = REFERENCE_PRESETS["streaming_safe"]["targetBands"]


def _profile(bands, harshness=None):
    return ReferenceProfile(
        path="x", durationSec=1.0, integratedLufs=-14.0, truePeakDbtp=-1.0,
        lra=5.0, samplePeakDb=-1.0, rmsDb=-14.0, crestDb=10.0, bands=dict(bands),
        stereoWidth=None, lrCorrelation=None, available=True,
        harshnessIndex=harshness,
    )


# ── the level trap ─────────────────────────────────────────────────────────

def test_without_level_matching_a_quiet_input_saturates_every_band():
    # This is the measured failure, kept as a test so the reason the flag
    # exists cannot be forgotten.
    quiet = {k: v - 30.0 for k, v in CHART.items()}
    moves = derive_eq_correction(_profile(quiet), {"targetBands": CHART},
                                 max_band_correction_db=4.0)
    assert set(moves) == set(CHART)
    # Every band the clamp governs pins to it, on an input whose SHAPE is
    # already exactly the target's -- the ask is pure level, and pure level is
    # what the loudness stage is for.
    assert [moves["low"], moves["mid"], moves["air"]] == [4.0, 4.0, 4.0], moves
    # Presence is the exception, and not because of the clamp: this input has
    # no presence headroom over the target, so its own measured limit holds it
    # at zero.  That protection is the one thing working correctly here.
    assert moves["pres"] == pytest.approx(0.0), moves


def test_with_level_matching_a_pure_gain_asks_for_nothing():
    for offset in (-30.0, -12.0, -0.3, 0.0, +6.0, +18.0):
        shifted = {k: v + offset for k, v in CHART.items()}
        moves = derive_eq_correction(_profile(shifted), {"targetBands": CHART},
                                     max_band_correction_db=4.0, level_match=True)
        assert all(abs(v) < 0.01 for v in moves.values()), (offset, moves)


def test_level_matching_makes_the_moves_invariant_to_input_gain():
    # The property, on a shape that is NOT the target: same answer at any level.
    shape = {"low": -20.0, "mid": -14.0, "pres": -30.0, "air": -44.0}
    base = derive_eq_correction(_profile(shape), {"targetBands": CHART},
                                max_band_correction_db=4.0, level_match=True)
    assert any(abs(v) > 0.5 for v in base.values()), base
    for offset in (-25.0, -7.5, +3.0, +11.0):
        moved = derive_eq_correction(
            _profile({k: v + offset for k, v in shape.items()}),
            {"targetBands": CHART}, max_band_correction_db=4.0, level_match=True)
        for k in base:
            assert moved[k] == pytest.approx(base[k], abs=0.011), (offset, k, moved)


def test_the_offset_is_a_power_sum_not_a_mean_of_decibels():
    # A uniform shift cannot tell the two apart -- both give the shift -- so
    # this uses an ASYMMETRIC pair, where one loud band dominates the real
    # offset and a mean of decibels spreads it evenly instead.  The expected
    # value is re-derived here from 10log10 of the sums rather than by calling
    # the function, so the test cannot agree with a wrong implementation.
    bands = {"low": 0.0, "mid": -20.0, "pres": -20.0, "air": -20.0}
    target = {"low": -20.0, "mid": -20.0, "pres": -20.0, "air": -20.0}

    keys = sorted(set(bands) & set(target))
    expect = 10 * math.log10(
        sum(10 ** (target[k] / 10) for k in keys)
        / sum(10 ** (bands[k] / 10) for k in keys)
    )
    db_mean = (sum(target[k] for k in keys) - sum(bands[k] for k in keys)) / len(keys)
    assert abs(expect - db_mean) > 8.0, "pick a more asymmetric pair"

    got = band_level_offset_db(bands, target)
    assert got == pytest.approx(expect, abs=1e-9)
    assert got != pytest.approx(db_mean, abs=0.5)


def test_a_uniform_shift_still_reads_as_that_shift():
    bands = {"low": 0.0, "mid": -20.0, "pres": -20.0, "air": -20.0}
    assert band_level_offset_db(bands, bands) == pytest.approx(0.0, abs=1e-9)
    louder = {k: v + 4.0 for k, v in bands.items()}
    assert band_level_offset_db(louder, bands) == pytest.approx(-4.0, abs=1e-9)


def test_level_invariance_holds_on_an_asymmetric_shape_too():
    # The invariance test above uses a moderate shape; a mean-of-dB offset can
    # survive that.  This one is dominated by a single band, where the two
    # definitions disagree by more than 8 dB.
    shape = {"low": 0.0, "mid": -24.0, "pres": -30.0, "air": -42.0}
    base = derive_eq_correction(_profile(shape), {"targetBands": CHART},
                                max_band_correction_db=4.0, level_match=True)
    for offset in (-20.0, -6.0, +9.0):
        moved = derive_eq_correction(
            _profile({k: v + offset for k, v in shape.items()}),
            {"targetBands": CHART}, max_band_correction_db=4.0, level_match=True)
        for k in base:
            assert moved[k] == pytest.approx(base[k], abs=0.011), (offset, k, moved)


def test_no_shared_band_is_reported_rather_than_guessed():
    assert band_level_offset_db({}, CHART) is None
    assert band_level_offset_db({"low": -10.0}, {}) is None


# ── the presence limit must not be clamped twice ───────────────────────────

def test_the_chain_is_given_the_measured_presence_limit():
    # A dark input has harshness headroom, so presence should be allowed past
    # the 2.0 dB fallback.  If the chain were handed None it would fall back to
    # PRESENCE_MAX_BOOST_DB and overrule the measurement.
    from app.mastering import default_band_match as dbm

    seen = {}

    def fake_chain(corrections, *, skip_below=0.3, protection_log=None,
                   presence_boost_limit=None):
        seen["limit"] = presence_boost_limit
        return "equalizer=f=3150", [{"band": "pres", "gainDb": corrections.get("pres", 0.0)}]

    dark = {k: v for k, v in CHART.items()}
    dark["pres"] = CHART["pres"] - 8.0
    dbm_measure = dbm.measure_band_profile
    dbm_harsh = dbm.measure_harshness_index
    dbm_build = dbm.build_multiband_eq_chain
    try:
        dbm.measure_band_profile = lambda *_a, **_k: dict(dark)
        dbm.measure_harshness_index = lambda *_a, **_k: 0.05
        dbm.build_multiband_eq_chain = fake_chain
        out = band_match_chain("whatever.wav")
    finally:
        dbm.measure_band_profile = dbm_measure
        dbm.measure_harshness_index = dbm_harsh
        dbm.build_multiband_eq_chain = dbm_build

    assert out["filter"]
    assert "limit" in seen
    assert seen["limit"] is not None, "the chain was handed None and will clamp at 2.0"


# ── the decision function never costs the master ───────────────────────────

def test_an_unreadable_input_costs_the_shaping_and_not_the_master():
    out = band_match_chain("/no/such/file.wav")
    assert out["filter"] == ""
    assert out["applied"] == []
    assert out["reason"]


def test_an_unknown_preset_falls_back_to_the_default():
    name, preset = resolve_preset("not_a_preset")
    assert name == DEFAULT_PRESET
    assert preset["targetBands"]
    name2, _ = resolve_preset(None)
    assert name2 == DEFAULT_PRESET


def test_the_default_preset_is_the_chart_itself():
    # streaming_safe's targetBands ARE the Billboard Hot 100 band medians, so
    # the default is a measurement and not a genre guess.
    assert REFERENCE_PRESETS[DEFAULT_PRESET]["targetBands"] == CHART


def test_the_default_cap_matches_what_the_path_already_moved():
    # The existing tonal guard moves at most ±2.5 dB; arriving with ±4 dB would
    # be a bigger change in what users hear than closing this gap needs.
    assert MAX_BAND_DB == 2.5
    shape = {"low": -4.0, "mid": -40.0, "pres": -60.0, "air": -80.0}
    moves = derive_eq_correction(_profile(shape), {"targetBands": CHART},
                                 max_band_correction_db=MAX_BAND_DB,
                                 level_match=True)
    assert all(abs(v) <= MAX_BAND_DB + 1e-9 for v in moves.values()), moves
    assert any(abs(v) == pytest.approx(MAX_BAND_DB) for v in moves.values())


def test_every_preset_asks_for_something_different_on_the_same_input():
    # If the presets all produced the same moves, re-anchoring them was
    # pointless -- which is what the retired band names had quietly caused.
    shape = {"low": -20.0, "mid": -24.0, "pres": -34.0, "air": -48.0}
    answers = {}
    for name, preset in REFERENCE_PRESETS.items():
        tb = preset.get("targetBands")
        if not tb:
            continue
        moves = derive_eq_correction(_profile(shape), {"targetBands": tb},
                                     max_band_correction_db=4.0, level_match=True)
        answers[name] = tuple(sorted(moves.items()))
    assert len(answers) >= 8
    assert len(set(answers.values())) >= 5, answers


def test_the_bands_it_corrects_are_the_band_tables_own():
    shape = {k: -20.0 for k in BAND_DEFINITIONS}
    moves = derive_eq_correction(_profile(shape), {"targetBands": CHART},
                                 max_band_correction_db=4.0, level_match=True)
    assert set(moves) <= set(BAND_DEFINITIONS)
    assert set(moves) == set(CHART) & set(BAND_DEFINITIONS)
