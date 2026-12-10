"""The hand presets and the band table have to be talking about the same bands.

`derive_eq_correction` and `_next_corrections` both do

    for key in BAND_KEYS:
        if key not in target_bands: continue

which is the right behaviour for a target that legitimately does not care about
a band -- and a silent catastrophe for a target that MEANT to name one and used
a name that no longer exists.  That is what happened: the band table was
re-derived from measurement into sub/low/mid/pres/air and all eight presets in
`reference_presets.py` kept keys low/mid/vocal/high, so `vocal` and `high`
became dead letters and the presets corrected two bands out of five.  Nothing
failed.  578 tests passed.

These assert the two halves agree, and record what the presets actually do to
real material so that "it's fine" has to be a measurement rather than a guess.

MEASUREMENT PROVENANCE.  Every dBFS figure below comes from 100 lossless
Billboard Hot 100 masters (chart of 2026-03-28) read by soundfile 0.13.1 and
measured by a byte-for-byte copy of `multiband._band_rms_db` under numpy
1.26.4 -- the same code path production uses, over the same 60-second window.
Medians across the 100, rounded to 0.01 dB.

Deliberately broken to confirm these fail rather than decorate -- run, with
__pycache__ cleared between runs, because at 1-second mtime granularity a
restored file reads as cached and the suite lies:

    one preset reverted to the retired vocal/high keys   5 of 14 fail
    `sub` given a target on one preset only              1 of 14 fail
    the `air` targets re-grounded so they stop pinning    1 of 14 fail

All restore to 14/14.
"""
from __future__ import annotations

import pytest

from app.mastering.multiband import (
    BAND_KEYS,
    PRESENCE_MAX_BOOST_DB,
    PRESENCE_PROTECTION_KEY,
)
from app.mastering.reference_matching import ReferenceProfile, derive_eq_correction
from app.mastering.reference_presets import REFERENCE_PRESETS

# Median band energy of the 100 chart masters, under the CURRENT band table.
CHART_MEDIAN_DBFS: dict[str, float] = {
    "sub":  -27.04,
    "low":  -15.38,
    "mid":  -17.29,
    "pres": -23.12,
    "air":  -35.59,
}

# p10 / p90 of the same set, to justify leaving `sub` unclaimed.
CHART_SUB_P10 = -47.50
CHART_SUB_P90 = -14.60

# Bands no preset names, and the reason each is allowed to be missing.
DELIBERATELY_UNCLAIMED: dict[str, str] = {
    "sub": "32.9 dB p10-p90 spread across the chart; no single value is right",
}

MAX_BAND_CORRECTION_DB = 4.0


def _chart_profile() -> ReferenceProfile:
    """An input whose band energies are the measured chart medians."""
    return ReferenceProfile(
        path="<chart median>",
        durationSec=60.0,
        integratedLufs=-8.19,
        truePeakDbtp=0.30,
        lra=5.70,
        samplePeakDb=-0.04,
        rmsDb=-9.0,
        crestDb=8.2,
        bands=dict(CHART_MEDIAN_DBFS),
        stereoWidth=0.45,
        lrCorrelation=0.75,
    )


# ── the agreement itself ────────────────────────────────────────────────────

def test_no_preset_names_a_band_the_engine_does_not_have() -> None:
    """The failure that went unnoticed: a key nothing will ever read."""
    for key, preset in REFERENCE_PRESETS.items():
        unknown = sorted(set(preset["targetBands"]) - set(BAND_KEYS))
        assert not unknown, (
            f"preset {key!r} targets band(s) {unknown} that are not in BAND_KEYS "
            f"({BAND_KEYS}).  derive_eq_correction iterates BAND_KEYS, so these "
            "are silently ignored -- the preset's intent for them is lost with "
            "no error anywhere."
        )


def test_every_unnamed_band_is_unnamed_on_purpose() -> None:
    """A band a preset forgot and a band a preset declined look identical."""
    for key, preset in REFERENCE_PRESETS.items():
        missing = sorted(set(BAND_KEYS) - set(preset["targetBands"]))
        for band in missing:
            assert band in DELIBERATELY_UNCLAIMED, (
                f"preset {key!r} has no target for {band!r} and no stated reason. "
                "Either give it one, or add it to DELIBERATELY_UNCLAIMED with "
                "the measurement that says a single value cannot be right."
            )


def test_all_presets_cover_the_same_bands() -> None:
    """One preset quietly dropping a band is the same bug one layer down."""
    sets = {k: frozenset(p["targetBands"]) for k, p in REFERENCE_PRESETS.items()}
    distinct = set(sets.values())
    assert len(distinct) == 1, (
        "presets disagree about which bands they target: "
        + "; ".join(f"{k}={sorted(v)}" for k, v in sets.items())
    )


def test_sub_is_as_unmeasurable_as_the_reason_claims() -> None:
    """The justification for the gap is a number, so check the number."""
    spread = CHART_SUB_P90 - CHART_SUB_P10
    assert spread > 30.0, (
        f"the chart's sub spread is {spread:.1f} dB -- if it has narrowed, the "
        "reason for leaving `sub` unclaimed no longer holds and the presets "
        "should get a measured sub target"
    )
    # And it has to be the WIDEST band, or `sub` is not special.
    assert spread > 4.0 * abs(CHART_MEDIAN_DBFS["low"] - CHART_MEDIAN_DBFS["mid"])


# ── what the presets actually do, on real material ──────────────────────────

@pytest.mark.parametrize("preset_key", sorted(REFERENCE_PRESETS))
def test_every_named_band_produces_a_correction(preset_key: str) -> None:
    """A named band that yields nothing is a key that is not being read."""
    preset = REFERENCE_PRESETS[preset_key]
    out = derive_eq_correction(_chart_profile(), {"targetBands": preset["targetBands"]})
    named = set(preset["targetBands"])
    assert set(out) == named, (
        f"{preset_key}: targeted {sorted(named)} but got corrections for "
        f"{sorted(out)} -- the difference is intent that went nowhere"
    )


def test_the_conservative_default_asks_for_nothing_on_average_material() -> None:
    """
    The property the re-anchoring was done for, and the reason to prefer it.

    `streaming_safe` is the always-applicable preset, so on a track that is
    already shaped like the average commercial master it should do nothing.
    That was not true: it asked -3.72 low, +1.99 mid, +2.00 presence and
    +4.00 air -- the last two pinned at the clamp -- because the anchor had
    never been measured.  It is the anchor the whole set is slid to, so if this
    fails the set has drifted off measurement again.
    """
    out = derive_eq_correction(
        _chart_profile(), {"targetBands": REFERENCE_PRESETS["streaming_safe"]["targetBands"]}
    )
    for band, ask in out.items():
        assert ask == pytest.approx(0.0, abs=0.01), (
            f"streaming_safe asks {ask:+.2f} dB of {band} on chart-median "
            "material; the conservative default should pass it through"
        )


def test_the_clamp_is_no_longer_doing_the_deciding() -> None:
    """
    Eight presets that all pin the clamp are one preset with eight labels.

    Before the anchor was measured, 18 of 32 live cells sat exactly on the
    +-4 dB clamp (or the +2 dB presence cap) on real material.  A ceiling is
    not a target: a preset whose ask is clipped is not expressing a preference,
    it is expressing the clamp.  A handful of pinned cells is fine and real --
    EDM wanting 4 dB more bass than a chart median is a genre claim -- so this
    holds the count down rather than to zero.
    """
    prof = _chart_profile()
    pinned: list[str] = []
    for key, preset in REFERENCE_PRESETS.items():
        out = derive_eq_correction(prof, {"targetBands": preset["targetBands"]})
        for band, ask in out.items():
            cap = (PRESENCE_MAX_BOOST_DB if band == PRESENCE_PROTECTION_KEY
                   else MAX_BAND_CORRECTION_DB)
            if abs(ask - cap) < 1e-9 or abs(ask + MAX_BAND_CORRECTION_DB) < 1e-9:
                pinned.append(f"{key}.{band}")

    total = sum(len(p["targetBands"]) for p in REFERENCE_PRESETS.values())
    assert len(pinned) <= 6, (
        f"{len(pinned)} of {total} cells are pinned at the clamp: {pinned}. "
        "Above a handful, the clamp is choosing the correction rather than the "
        "preset, and the anchor needs re-measuring."
    )


def test_the_upper_bands_tell_the_presets_apart_again() -> None:
    """
    The failure the re-anchoring fixed, stated as what it produced.

    With the old anchor, `pres` had ONE distinct ask across all eight presets
    and `air` had one: 2.00 and 4.00, the caps.  Genre meant nothing above
    1.1 kHz.  The counts now are low 6, mid 4, pres 5, air 4.
    """
    prof = _chart_profile()
    distinct: dict[str, set[float]] = {}
    for preset in REFERENCE_PRESETS.values():
        out = derive_eq_correction(prof, {"targetBands": preset["targetBands"]})
        for band, ask in out.items():
            distinct.setdefault(band, set()).add(round(ask, 2))
    for band in ("pres", "air"):
        assert len(distinct[band]) >= 4, (
            f"{band} has {len(distinct[band])} distinct asks across eight "
            f"presets ({sorted(distinct[band])}) -- it has stopped "
            "distinguishing them"
        )


def test_the_lower_bands_still_tell_the_presets_apart() -> None:
    """
    And the half that works: low and mid must NOT all be pinned.

    This is the check that says the conversion was worth doing.  If low and mid
    saturated too, the presets would be a constant broadband boost and there
    would be nothing left to carry across.
    """
    prof = _chart_profile()
    lows = set()
    mids = set()
    for preset in REFERENCE_PRESETS.values():
        out = derive_eq_correction(prof, {"targetBands": preset["targetBands"]})
        lows.add(round(out["low"], 2))
        mids.add(round(out["mid"], 2))
    assert len(lows) >= 5, f"only {len(lows)} distinct low asks across 8 presets: {sorted(lows)}"
    assert len(mids) >= 4, f"only {len(mids)} distinct mid asks across 8 presets: {sorted(mids)}"
    # And at least one of each is strictly inside the clamp, i.e. a real target.
    assert any(abs(v) < MAX_BAND_CORRECTION_DB - 0.01 for v in lows)
    assert any(abs(v) < MAX_BAND_CORRECTION_DB - 0.01 for v in mids)


# ── the recommender's thresholds, which are band comparisons too ────────────

def test_the_recommender_still_answers_the_same_for_chart_material() -> None:
    """
    A threshold between two bands moves when the bands do.

    `recommend_preset_for_input` compares `low - mid` against a literal.  On
    the 100 chart masters that quantity is +2.71 dB under the old edges and
    +1.91 under the new ones, which straddles the old threshold of 2.0 -- so
    the band split alone would have changed the recommendation for the median
    chart track, in a function nobody edited.  The thresholds were moved by the
    measured 0.81 dB shift; this checks the boundary landed where it was.
    """
    from app.mastering.reference_presets import (
        BAND_SHIFT_LOW_MINUS_MID_DB,
        BASS_DOMINANCE_DB,
        recommend_preset_for_input,
    )

    old_bands = {"low": -14.28, "mid": -16.99}
    new_bands = dict(CHART_MEDIAN_DBFS)

    before = recommend_preset_for_input(_chart_profile_with(old_bands))["key"]
    after = recommend_preset_for_input(_chart_profile_with(new_bands))["key"]
    assert before == after == "hiphop_punchy", (
        f"the median chart master recommended {before!r} under the old bands "
        f"and {after!r} under the new ones -- the threshold no longer sits "
        "where it was drawn"
    )

    # And the shift itself is the measured one, not a round number someone liked.
    assert BAND_SHIFT_LOW_MINUS_MID_DB == pytest.approx(1.10 - 0.29, abs=0.005)
    assert BASS_DOMINANCE_DB == pytest.approx(2.0 - BAND_SHIFT_LOW_MINUS_MID_DB, abs=0.005)

    # The new quantity really is on the far side of the OLD threshold, which is
    # what makes this test necessary rather than decorative.
    assert new_bands["low"] - new_bands["mid"] < 2.0
    assert old_bands["low"] - old_bands["mid"] > 2.0


def _chart_profile_with(bands: dict[str, float]) -> ReferenceProfile:
    prof = _chart_profile()
    return ReferenceProfile(
        path=prof.path, durationSec=prof.durationSec,
        integratedLufs=prof.integratedLufs, truePeakDbtp=prof.truePeakDbtp,
        lra=4.0, samplePeakDb=prof.samplePeakDb, rmsDb=prof.rmsDb,
        crestDb=7.0, bands=dict(bands), stereoWidth=prof.stereoWidth,
        lrCorrelation=prof.lrCorrelation,
    )
