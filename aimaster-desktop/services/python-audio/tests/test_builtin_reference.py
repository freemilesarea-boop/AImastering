"""
The shipped Billboard reference, and the correction curve it implies.

`extract_profile` could write a profile and nothing could read one back, so a
measured reference was producible and not consumable.  `app.profiling.builtin`
is that half, and this file holds it to what was measured.

HOW THE TARGET WAS MEASURED.  100 lossless commercial masters (Billboard Hot
100, 2026-03-28) were measured on the machine that holds them, with
`extract_profile` under numpy 1.26.4 -- the same code (md5-identical) and the
same pinned version used on the 120-track catalogue sample.  requirements.txt
pins numpy for exactly this reason: the values depend on its FFT and percentile
implementations, so a target measured under a different version is not a target.
No audio moved and none is stored here; thirty band levels and about twenty
scalars, all aggregate.

THE CODEC CONFOUND, measured rather than assumed.  The catalogue ships 98% MP3
at 192 kbps and the reference is lossless, so the comparison could have been
"lossless vs MP3" wearing a "human vs AI" label.  The whole reference set was
therefore re-encoded to MP3 192 / 44.1 kHz and re-measured: every third-octave
band from 25 Hz to 16 kHz moved by 0.0 dB, integrated LUFS by -0.3, octave
coherence by at most 0.003 below 2 kHz, and only 20 kHz by -3.6 dB.  The codec
is transparent to everything measured here, so the lossless numbers ship.

WHAT THE CURVE SAYS, and why it was worth the trouble.  Before this reference
existed the catalogue's low end looked 16.8 dB hot against its own midrange,
which reads as a gross defect.  The chart is 17.7 dB hot in the same band.  The
real difference is 3-4 dB, and it does not point one way:

    25-40 Hz     catalogue is 1.8 to 6.8 dB LOW      boost
    63-160 Hz    catalogue is 3.1 to 4.1 dB HIGH     cut
    1.25-8 kHz   catalogue is 1.1 to 3.6 dB LOW      boost
    10-20 kHz    catalogue is 2.6 to 4.9 dB HIGH     cut

Two of those overturn things stated earlier in this work.  The catalogue is not
short of high frequencies -- it has 3 to 5 dB MORE air than the chart -- and
what it lacks is presence, 1.25-8 kHz.  And the sign changes inside the single
20-200 Hz correction band are the measured reason `multiband.BAND_DEFINITIONS`
cannot express this target: one peaking filter has one sign.
"""
from __future__ import annotations

import json

import pytest

from app.profiling import (
    TRANSFERABLE_TARGET_AXES,
    builtin_target_profile,
    compare_profiles,
    describe_builtin_references,
    list_builtin_references,
    load_builtin_reference,
    profile_from_dict,
    validate_reference_profile,
)
from app.profiling.validate import ProfileValidationError

PROFILE_ID = "billboard-hot100-2026-03-28"

# Anchor used throughout: the mean of the three bands around 1 kHz, the same
# reference the catalogue sample was normalised to.
MID_BANDS = ("800", "1000", "1250")

# Catalogue medians, relative to that anchor, from 120 tracks across 6 genres
# (Jazz, POP, K-POP, Lo-fi, Indie Pop, R&B), MP3 192 kbps.
CATALOGUE_REL_DB = {
    "25": -5.6, "31.5": 0.2, "40": 12.0, "50": 19.8, "63": 20.2, "80": 19.3,
    "100": 17.8, "125": 14.9, "160": 12.9, "200": 9.1, "2000": -8.2,
    "3150": -14.1, "6300": -18.8, "10000": -16.9, "12500": -19.8,
    "16000": -26.5,
}


def _relative(profile) -> dict[str, float]:
    spec = profile.features.tonal.thirdOctSpectrumDb
    anchor = sum(spec[b] for b in MID_BANDS) / len(MID_BANDS)
    return {k: v - anchor for k, v in spec.items()}


def test_the_profile_ships_and_is_listed() -> None:
    assert PROFILE_ID in list_builtin_references()


def test_it_loads_and_validates() -> None:
    p = load_builtin_reference(PROFILE_ID)
    assert p.id == PROFILE_ID
    assert p.provenance.sourceType == "builtin"
    assert p.provenance.sampleRate == 44100
    assert p.provenance.channels == 2
    assert len(p.features.tonal.thirdOctSpectrumDb) == 30
    assert validate_reference_profile(json.loads(json.dumps({
        "$schema": "https://schemas.loui.studio/reference-profile/v1",
        "id": p.id, "version": p.version,
        "provenance": p.provenance.to_dict(),
        "features": p.features.to_dict(),
        "featureFingerprint": p.featureFingerprint,
    }))) == []


def test_a_tampered_number_is_caught() -> None:
    """
    The load-bearing one.  A target that was quietly adjusted is worse than no
    target: every correction derived from it is wrong by however much the edit
    was, with nothing to say so.  Changing a single band by 0.1 dB without
    re-deriving the fingerprint must fail the load.
    """
    p = load_builtin_reference(PROFILE_ID)
    data = {
        "$schema": "https://schemas.loui.studio/reference-profile/v1",
        "id": p.id, "version": p.version,
        "provenance": p.provenance.to_dict(),
        "features": p.features.to_dict(),
        "featureFingerprint": p.featureFingerprint,
    }
    data["features"]["tonal"]["thirdOctSpectrumDb"]["63"] += 0.1
    with pytest.raises(ProfileValidationError) as ei:
        profile_from_dict(data)
    assert "featureFingerprint" in str(ei.value) or "fingerprint" in str(ei.value).lower()


def test_the_reference_is_a_loud_modern_master() -> None:
    """
    Pinned because it reframes the loudness work: the chart does not follow the
    specs this app cites.  Spotify documents -14 LUFS and -1 dBTP, EBU R 128
    forbids exceeding -1 dBTP, Apple asks for 1 dB of headroom -- and the
    median of the Hot 100 sits at -8.2 LUFS with its true peak ABOVE zero.
    """
    ln = load_builtin_reference(PROFILE_ID).features.loudness
    assert -9.5 < ln.integratedLufs < -7.0, f"got {ln.integratedLufs}"
    assert ln.truePeakDbtp > 0.0, (
        f"true peak {ln.truePeakDbtp} — the measured median was +0.30 dBTP, "
        "over every ceiling this app cites"
    )
    assert 4.0 < ln.loudnessRange < 8.0, f"got {ln.loudnessRange}"


@pytest.mark.parametrize("band,direction", [
    # Boost: the catalogue sits below the chart here.
    ("31.5", +1), ("40", +1), ("2000", +1), ("3150", +1), ("6300", +1),
    # Cut: the catalogue sits above it.
    ("63", -1), ("80", -1), ("100", -1), ("125", -1), ("160", -1),
    ("10000", -1), ("12500", -1), ("16000", -1),
])
def test_the_correction_changes_sign_across_the_spectrum(band: str, direction: int) -> None:
    """
    The curve's shape, band by band, as the sign of (reference - catalogue).

    This is what makes the target useful and what makes the current correction
    stage unable to apply it: `multiband.BAND_DEFINITIONS` covers 20-200 Hz
    with ONE peaking filter, and inside that span this curve asks for a boost
    at 31.5-40 Hz and a cut at 63-160 Hz.  No gain value on one filter does
    both.
    """
    rel = _relative(load_builtin_reference(PROFILE_ID))
    delta = rel[band] - CATALOGUE_REL_DB[band]
    assert delta * direction > 0, (
        f"{band} Hz: reference {rel[band]:+.1f} dB vs catalogue "
        f"{CATALOGUE_REL_DB[band]:+.1f} dB gives {delta:+.1f}, expected "
        f"{'a boost' if direction > 0 else 'a cut'}"
    )
    assert abs(delta) < 9.0, f"{band} Hz delta {delta:+.1f} dB is larger than measured"


def test_the_low_end_is_not_the_gross_defect_it_looked_like() -> None:
    """
    Before the reference existed, the catalogue's +19.8 dB at 50 Hz against its
    own midrange looked like a defect worth cutting hard.  The chart is +17.6 dB
    in the same band.  The measurable error is a couple of dB, not twenty, and
    anything built on the raw figure would have gutted the low end.
    """
    rel = _relative(load_builtin_reference(PROFILE_ID))
    assert rel["50"] > 15.0, (
        f"the reference itself is {rel['50']:+.1f} dB at 50 Hz — a large low-end "
        "lift is NORMAL in commercial masters"
    )
    assert abs(rel["50"] - CATALOGUE_REL_DB["50"]) < 4.0


def test_compare_profiles_accepts_it() -> None:
    """A target nothing can consume is not a target; prove the pairing works."""
    p = load_builtin_reference(PROFILE_ID)
    cmp = compare_profiles(p, p)
    assert cmp.sourceId == PROFILE_ID and cmp.targetId == PROFILE_ID
    assert cmp.overallSimilarity01 > 0.99, (
        f"a profile compared with itself scored {cmp.overallSimilarity01}"
    )


# ── Can the correction stage actually apply this target? ────────────────────

# Catalogue medians relative to the 800-1250 Hz anchor, all 30 third-octave
# centres, from the same 120 tracks as CATALOGUE_REL_DB above.
CATALOGUE_FULL_REL_DB = {
    "25": -5.6, "31.5": 0.2, "40": 12.0, "50": 19.8, "63": 20.2, "80": 19.3,
    "100": 17.8, "125": 14.9, "160": 12.9, "200": 9.1, "250": 7.6, "315": 6.8,
    "400": 5.1, "500": 5.4, "630": 5.9, "800": 3.1, "1000": 1.0, "1250": -4.0,
    "1600": -5.7, "2000": -8.2, "2500": -10.8, "3150": -14.1, "4000": -14.9,
    "5000": -15.3, "6300": -18.8, "8000": -18.8, "10000": -16.9,
    "12500": -19.8, "16000": -26.5, "20000": -39.5,
}

# A band can carry a correction only if it is not asked for a boost at one end
# and a cut at the other: `build_multiband_eq_chain` gives each band ONE
# peaking filter, and one filter has one sign.  Deltas inside this much of zero
# are not a demand in either direction.
SIGN_CONFLICT_TOL_DB = 2.0

# The four bands this engine shipped before the measurement, kept here so a
# revert cannot happen quietly.
OLD_BAND_DEFINITIONS = {
    "low": (20.0, 200.0), "mid": (200.0, 2000.0),
    "vocal": (2000.0, 5000.0), "high": (5000.0, 16000.0),
}


def _deltas_in(lo: float, hi: float) -> dict[str, float]:
    """target - catalogue, for every third-octave centre inside [lo, hi)."""
    rel = _relative(load_builtin_reference(PROFILE_ID))
    return {
        b: rel[b] - CATALOGUE_FULL_REL_DB[b]
        for b in CATALOGUE_FULL_REL_DB
        if lo <= float(b) < hi
    }


def _conflicted(deltas: dict[str, float]) -> bool:
    """True when the band is asked for a real boost AND a real cut."""
    if not deltas:
        return False
    return (max(deltas.values()) > SIGN_CONFLICT_TOL_DB
            and min(deltas.values()) < -SIGN_CONFLICT_TOL_DB)


@pytest.mark.parametrize("band", ["low", "high"])
def test_the_old_four_band_set_could_not_express_this_target(band: str) -> None:
    """
    Why the bands changed, stated as a failing property of the old set.

    `low` spanned 20-200 Hz and this target wants +3.5 dB at 25 Hz and -4.1 dB
    at 80 Hz.  `high` spanned 5-16 kHz and wants +3.1 dB at 6.3 kHz and -4.9 dB
    at 16 kHz.  One peaking filter per band means one sign per band, so neither
    was satisfiable at any gain — not a tuning problem, and no choice of centre
    or Q fixes it.
    """
    lo, hi = OLD_BAND_DEFINITIONS[band]
    deltas = _deltas_in(lo, hi)
    assert _conflicted(deltas), (
        f"old band {band} ({lo}-{hi} Hz) was expected to hold a sign conflict, "
        f"got {{{', '.join(f'{k}:{v:+.1f}' for k, v in deltas.items())}}}"
    )


def test_every_current_band_can_carry_one_sign() -> None:
    """
    The property the new set was chosen for: each band's boundaries are the
    measured sign changes, so no band is asked for a boost and a cut at once.
    """
    from app.mastering.multiband import BAND_DEFINITIONS, BAND_KEYS

    report = []
    for key in BAND_KEYS:
        lo, hi, _c, _q = BAND_DEFINITIONS[key]
        deltas = _deltas_in(lo, hi)
        assert deltas, f"band {key} ({lo}-{hi} Hz) contains no third-octave centre"
        report.append((key, min(deltas.values()), max(deltas.values())))
        assert not _conflicted(deltas), (
            f"band {key} ({lo}-{hi} Hz) is asked for both a boost and a cut: "
            f"{{{', '.join(f'{k}:{v:+.1f}' for k, v in deltas.items())}}} — "
            "its boundaries do not follow the target's sign changes"
        )
    # Every third-octave centre must land in exactly one band, or whatever
    # falls outside is uncorrectable and nothing says so.
    covered = set()
    for key in BAND_KEYS:
        lo, hi, _c, _q = BAND_DEFINITIONS[key]
        covered |= set(_deltas_in(lo, hi))
    missing = set(CATALOGUE_FULL_REL_DB) - covered
    assert missing <= {"20000"}, f"bands do not cover {sorted(missing)}"
    assert len(report) == len(BAND_KEYS)


# ── Reaching it from a request ───────────────────────────────────────────────
#
# A loader with no caller is the same defect as a writer with no reader, one
# level up, and that is what shipped: `tests/test_engine_module_reach.py`
# refused app.profiling.builtin because no request could get to it.  These
# cover the two entry points that fixed it -- `list_builtin_references` and
# `master_with_reference`'s `builtin_reference` parameter -- and, more
# importantly, the ONE THING THE PROFILE REFUSES TO SAY.

# `multiband.measure_band_profile` over the same 100 masters, by a byte-for-byte
# copy of `_band_rms_db` under the pinned numpy.  Medians, dBFS.
MEASURED_BAND_DBFS = {
    "sub": -27.04, "low": -15.38, "mid": -17.29, "pres": -23.12, "air": -35.59,
}

# The band table the mastering loop corrects with.
CURRENT_BAND_EDGES = {
    "sub":  (20.0, 45.0),
    "low":  (45.0, 180.0),
    "mid":  (180.0, 1100.0),
    "pres": (1100.0, 9000.0),
    "air":  (9000.0, 20000.0),
}

# The two measurements do not differ by a constant, which is the whole reason
# the omission cannot be patched with a calibration number.  Per band, the
# difference (band function minus spectrum integration) runs:
#
#     sub  +4.12    low  +7.71    mid  +13.80    pres  +20.49    air  +28.23
#
# That is a 24.1 dB SPREAD: the two disagree about the SHAPE of the spectrum,
# not just its level.  One offset cannot reconcile them, so a target built from
# the spectrum would be wrong by a different amount in every band -- up to
# 28 dB, far past the +-4 dB clamp, in the same direction every time.
#
# If that spread ever collapses, the two have been put on one scale and this
# profile should carry targetBands.  Until then it says nothing about bands.
SCALE_SHAPE_SPREAD_FLOOR_DB = 10.0


def test_the_listing_describes_the_shipped_profile() -> None:
    rows = describe_builtin_references()
    assert [r["id"] for r in rows] == list_builtin_references()
    row = next(r for r in rows if r["id"] == PROFILE_ID)
    assert row["thirdOctBins"] == 30
    assert row["integratedLufs"] == pytest.approx(-8.18, abs=0.01)
    # The fingerprint travels with the row, so a caller can tell two vintages
    # of the same id apart without loading both.
    assert len(row["featureFingerprint"]) == 64


def test_the_target_carries_every_axis_that_transfers() -> None:
    t = builtin_target_profile(PROFILE_ID)
    for axis in TRANSFERABLE_TARGET_AXES:
        assert axis in t, f"{axis} missing from the builtin target"
        assert isinstance(t[axis], (int, float)), f"{axis} is not a number"
    assert t["sourceReferencePath"] == f"builtin:{PROFILE_ID}"


def test_the_target_refuses_to_name_a_single_band() -> None:
    """
    The omission is the point, so it is asserted rather than hoped for.

    `derive_eq_correction` subtracts absolute dBFS, so a target on the wrong
    absolute scale does not produce a smaller correction -- it produces a
    confident wrong one, in every band, on every track.
    """
    t = builtin_target_profile(PROFILE_ID)
    assert "targetBands" not in t, (
        "the builtin target named bands.  Either extract_profile and "
        "measure_band_profile are now on one scale -- in which case update "
        "TRANSFERABLE_TARGET_AXES and this test with the new measurement -- or "
        "this profile is about to move every band by the scale offset."
    )
    assert "targetBands" not in TRANSFERABLE_TARGET_AXES


def test_a_bandless_target_is_consumable_rather_than_a_crash() -> None:
    """An absent key has to be skipped, which is the premise of the omission."""
    from app.mastering.multiband import BAND_KEYS
    from app.mastering.reference_matching import ReferenceProfile, derive_eq_correction

    prof = ReferenceProfile(
        path="<input>", durationSec=60.0, integratedLufs=-12.0, truePeakDbtp=-1.0,
        lra=6.0, samplePeakDb=-1.2, rmsDb=-14.0, crestDb=9.0,
        bands=dict(MEASURED_BAND_DBFS), stereoWidth=0.4, lrCorrelation=0.8,
    )
    out = derive_eq_correction(prof, builtin_target_profile(PROFILE_ID))
    assert out == {}, (
        f"a target that names no band produced corrections {out} -- something "
        "is supplying band numbers the target did not"
    )
    assert set(MEASURED_BAND_DBFS) == set(BAND_KEYS)


def _gap_per_band() -> dict[str, float]:
    """Band function minus spectrum integration, per band, in dB."""
    import math

    spec = {
        float(k): float(v)
        for k, v in load_builtin_reference(PROFILE_ID)
        .features.tonal.thirdOctSpectrumDb.items()
    }
    out: dict[str, float] = {}
    for band, (lo, hi) in CURRENT_BAND_EDGES.items():
        power = sum(10.0 ** (db / 10.0) for c, db in spec.items() if lo <= c < hi)
        assert power > 0, f"no third-octave bin falls inside {band} ({lo}-{hi} Hz)"
        out[band] = MEASURED_BAND_DBFS[band] - 10.0 * math.log10(power)
    return out


def test_the_two_measurements_disagree_about_shape_not_just_level() -> None:
    """
    The measurement behind the omission, checked.

    Not "are they offset" -- they are, but an offset is fixable.  The question
    is whether one number could reconcile them, and the answer is no: the
    difference grows monotonically with frequency across the whole spectrum.
    """
    gaps = _gap_per_band()
    spread = max(gaps.values()) - min(gaps.values())
    assert spread > SCALE_SHAPE_SPREAD_FLOOR_DB, (
        "the two measurements now differ by roughly a constant "
        f"({spread:.2f} dB spread: "
        + ", ".join(f"{b} {g:+.2f}" for b, g in gaps.items())
        + ").  A single calibration offset would reconcile them, so this "
        "profile should carry targetBands -- update TRANSFERABLE_TARGET_AXES "
        "and `builtin_target_profile`."
    )


def test_the_disagreement_is_monotonic_in_frequency() -> None:
    """
    Which says it is a weighting difference, not noise in the aggregation.

    Worth pinning separately: a monotonic ramp means the two functions treat
    bandwidth differently and the fix is one well-understood change, whereas a
    scattered gap would mean something else is wrong and the fix is unknown.
    """
    gaps = _gap_per_band()
    order = ["sub", "low", "mid", "pres", "air"]
    seq = [gaps[b] for b in order]
    assert seq == sorted(seq), (
        "the gap is no longer monotonic across "
        + " < ".join(order)
        + ": "
        + ", ".join(f"{b} {g:+.2f}" for b, g in zip(order, seq))
    )
    assert seq[-1] - seq[0] > SCALE_SHAPE_SPREAD_FLOOR_DB


def test_an_unknown_builtin_id_is_refused_by_name() -> None:
    with pytest.raises(FileNotFoundError) as exc:
        builtin_target_profile("no-such-reference")
    # The error has to carry what IS available, or the caller is left guessing.
    assert PROFILE_ID in str(exc.value)
