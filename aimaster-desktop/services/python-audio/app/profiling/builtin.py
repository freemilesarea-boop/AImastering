"""
Reference profiles that ship with the engine.

A target is only a target if it is on the same scale as the thing it judges, so
a builtin profile is useless unless something can load it.  `extract_profile`
had no counterpart: it writes `to_dict()` and nothing read one back, so a
measured reference could be produced and then not consumed.  This module is
that half.

THE FINGERPRINT IS CHECKED ON LOAD, and that is the point of checking it here
rather than trusting the file.  `extract.py` writes `featureFingerprint` as the
sha256 of the canonicalised features, for cache invalidation.  A profile whose
numbers were hand-edited keeps its old fingerprint, and a target that has been
quietly adjusted is worse than no target: every correction derived from it is
wrong by however much the edit was, with nothing to say so.  A mismatch raises.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from .schema import (
    REFERENCE_PROFILE_SCHEMA_ID,
    Percentiles,
    ReferenceProfile,
    ReferenceProfileDynamics,
    ReferenceProfileFeatures,
    ReferenceProfileLoudness,
    ReferenceProfileProvenance,
    ReferenceProfileStereo,
    ReferenceProfileTonal,
)
from .validate import ProfileValidationError, validate_reference_profile

BUILTIN_DIR = Path(__file__).resolve().parent / "references"
_SUFFIX = ".reference.json"


def list_builtin_references() -> list[str]:
    """Ids of every profile shipped in `references/`, sorted."""
    if not BUILTIN_DIR.is_dir():
        return []
    return sorted(p.name[: -len(_SUFFIX)] for p in BUILTIN_DIR.glob(f"*{_SUFFIX}"))


def feature_fingerprint(features: dict) -> str:
    """
    The fingerprint as `extract.py` computes it.

    Kept identical on purpose -- sorted keys, no whitespace -- so a profile
    built by aggregating measurements and one extracted from a single file are
    fingerprinted the same way and can be compared.
    """
    canon = json.dumps(features, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canon.encode("utf-8")).hexdigest()


def _percentiles(d: dict) -> Percentiles:
    return Percentiles(p10=float(d["p10"]), p50=float(d["p50"]), p90=float(d["p90"]))


def profile_from_dict(data: dict) -> ReferenceProfile:
    """
    Rebuild a ReferenceProfile from its own `to_dict()` shape.

    Validated first, so a malformed file fails here with every error listed
    rather than as a KeyError halfway through assembly.
    """
    errs = validate_reference_profile(data)
    if errs:
        raise ProfileValidationError(errs)

    expected = feature_fingerprint(data["features"])
    actual = data.get("featureFingerprint")
    if actual != expected:
        raise ProfileValidationError([{
            "path": "/featureFingerprint",
            "message": (
                f"does not match the features it covers (file says {actual}, "
                f"features hash to {expected}) — the numbers were changed "
                "without re-deriving the fingerprint, so this profile cannot "
                "be trusted as a target"
            ),
        }])

    p = data["provenance"]
    f = data["features"]
    ln, dy, tn, st = f["loudness"], f["dynamics"], f["tonal"], f["stereo"]

    return ReferenceProfile(
        id=data["id"],
        version=data["version"],
        provenance=ReferenceProfileProvenance(
            sourceType=p["sourceType"],
            createdAt=p["createdAt"],
            durationSec=float(p["durationSec"]),
            sampleRate=int(p["sampleRate"]),
            channels=int(p["channels"]),
            extractorVersion=p["extractorVersion"],
            sourceFileSha256=p.get("sourceFileSha256"),
            userLabel=p.get("userLabel"),
        ),
        features=ReferenceProfileFeatures(
            loudness=ReferenceProfileLoudness(
                integratedLufs=float(ln["integratedLufs"]),
                truePeakDbtp=float(ln["truePeakDbtp"]),
                loudnessRange=float(ln["loudnessRange"]),
                shortTermPercentiles=_percentiles(ln["shortTermPercentiles"]),
                momentaryPercentiles=_percentiles(ln["momentaryPercentiles"]),
            ),
            dynamics=ReferenceProfileDynamics(
                crestDb=float(dy["crestDb"]),
                transientDensityPerMin=float(dy["transientDensityPerMin"]),
                compressionScore=float(dy["compressionScore"]),
            ),
            tonal=ReferenceProfileTonal(
                thirdOctSpectrumDb={k: float(v) for k, v in tn["thirdOctSpectrumDb"].items()},
                spectralTiltDbPerOct=float(tn["spectralTiltDbPerOct"]),
                subEnergyRatio=float(tn["subEnergyRatio"]),
                lowMidBalanceDb=float(tn["lowMidBalanceDb"]),
                vocalRegionEnergyDb=float(tn["vocalRegionEnergyDb"]),
                airBandEnergyDb=float(tn["airBandEnergyDb"]),
                harshnessIndex=float(tn["harshnessIndex"]),
            ),
            stereo=ReferenceProfileStereo(
                correlationMean=float(st["correlationMean"]),
                msRatioDb=float(st["msRatioDb"]),
                stereoWidthIndex=float(st["stereoWidthIndex"]),
            ),
        ),
        featureFingerprint=actual,
    )


def load_builtin_reference(profile_id: str) -> ReferenceProfile:
    """Load, validate and fingerprint-check one shipped profile."""
    path = BUILTIN_DIR / f"{profile_id}{_SUFFIX}"
    if not path.is_file():
        raise FileNotFoundError(
            f"no builtin reference {profile_id!r}; have: {list_builtin_references()}"
        )
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("$schema") != REFERENCE_PROFILE_SCHEMA_ID:
        raise ProfileValidationError([{
            "path": "/$schema",
            "message": f"must equal {REFERENCE_PROFILE_SCHEMA_ID}",
        }])
    return profile_from_dict(data)


def describe_builtin_references() -> list[dict]:
    """
    Every shipped profile with the figures a chooser needs, ids first.

    Fingerprint-checked on the way through, so a tampered profile is a loud
    failure here rather than a quiet wrong number in the list.
    """
    out: list[dict] = []
    for pid in list_builtin_references():
        p = load_builtin_reference(pid)
        ln, tn = p.features.loudness, p.features.tonal
        out.append({
            "id":              pid,
            "label":           p.provenance.userLabel or pid,
            "sourceType":      p.provenance.sourceType,
            "createdAt":       p.provenance.createdAt,
            "durationSec":     round(p.provenance.durationSec, 2),
            "integratedLufs":  round(ln.integratedLufs, 2),
            "truePeakDbtp":    round(ln.truePeakDbtp, 2),
            "loudnessRange":   round(ln.loudnessRange, 2),
            "spectralTiltDbPerOct": round(tn.spectralTiltDbPerOct, 3),
            "thirdOctBins":    len(tn.thirdOctSpectrumDb),
            "featureFingerprint": p.featureFingerprint,
        })
    return out


# The axes a builtin profile can hand the mastering loop, and the one it cannot.
#
# WHY `targetBands` IS NOT IN THE LIST, measured rather than assumed.  A
# profile's `thirdOctSpectrumDb` comes from `extract.py`; the iterative loop
# compares a target against `multiband.measure_band_profile`, which computes
# band energy a different way.  Integrating this profile's own 30 bins over
# BAND_DEFINITIONS, against running `measure_band_profile` over the same 100
# masters -- band function minus spectrum integration, in dB:
#
#     sub  +4.12    low  +7.71    mid  +13.80    pres  +20.49    air  +28.23
#
# NOT AN OFFSET.  A 24.1 dB spread, rising monotonically with frequency: the
# two disagree about the spectrum's shape, so no single calibration number
# reconciles them.  And `derive_eq_correction` subtracts absolute values,
#
#     delta = target_bands[key] - input_profile.bands[key]
#
# so a target built from the spectrum would ask for a DIFFERENT wrong
# correction in every band -- up to 28 dB, far past the +-4 dB clamp, in the
# same direction on every track.  Until the two are put on one scale this
# profile declines to speak about bands.  An absent key is skipped by the loop;
# a wrong one is chased.  `tests/test_builtin_reference.py` holds both the
# spread and its monotonicity, so if someone unifies the scales the test says
# to come back here.
TRANSFERABLE_TARGET_AXES: tuple[str, ...] = (
    "targetLufs", "targetTruePeak", "targetLra",
    "targetStereoWidth", "targetCrestDb",
    # A ratio between three frequency regions, so it survives the scale
    # mismatch that keeps `targetBands` out of this list: both sides compute it
    # from their own spectrum and the absolute offset cancels.
    "targetHarshness",
)


def builtin_target_profile(profile_id: str) -> dict:
    """
    One shipped profile as a target dict for `master_with_reference`.

    Same shape as `reference_matching.compute_target_profile`, minus
    `targetBands` -- see TRANSFERABLE_TARGET_AXES for the measurement that says
    why.  The true-peak value is passed through as measured, clamps included,
    because this is a reference profile and not a delivery decision; the
    delivery ceiling is applied downstream.
    """
    p = load_builtin_reference(profile_id)
    ln = p.features.loudness
    return {
        "targetLufs":          round(ln.integratedLufs, 2),
        "targetTruePeak":      round(min(-1.0, max(-8.0, ln.truePeakDbtp)), 2),
        "targetLra":           round(max(1.0, min(30.0, ln.loudnessRange)), 2),
        "targetStereoWidth":   round(p.features.stereo.stereoWidthIndex, 3),
        "targetCrestDb":       round(p.features.dynamics.crestDb, 2),
        # Carried so `presence_boost_limit_db` can use the harshness index
        # rather than the band ratio that stands in for it: the chart's own
        # 0.3379 becomes the ceiling a track's presence may be pushed to.
        "targetHarshness":     round(p.features.tonal.harshnessIndex, 5),
        "sourceReferencePath": f"builtin:{profile_id}",
        "featureFingerprint":  p.featureFingerprint,
    }
