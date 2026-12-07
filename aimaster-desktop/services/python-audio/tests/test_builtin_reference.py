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
    compare_profiles,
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
