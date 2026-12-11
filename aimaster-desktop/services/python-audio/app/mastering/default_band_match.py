"""Band shaping for the DEFAULT mastering path.

WHY THIS FILE EXISTS
--------------------
The band table, the eight presets' `targetBands` and the measured presence
limit all lived on `master_with_reference`.  The app never calls it: the only
engine methods its TypeScript reaches are `analyze`, `master`, `qc_check` and
`env_info` (`packages/audio-engine/src/mastering/index.ts` calls `'master'`).
So re-anchoring the presets to the chart medians changed nothing a user hears.

It was measured rather than argued: a jazz track taken from its source through
both builds came out as the OLD render times one constant --
x1.041790530 (+0.3556 dB), residual -146 dBFS, 133 dB below the signal, zero
samples past two 24-bit LSBs.  Every one of the 30 third-octave bands moved by
the same +0.356 dB.  The default path's own EQ reads two numbers
(`lowEnergyRatio`, `highLowTiltDb`, thresholds 0.75/1.30 and ±4 dB) and this
track sat inside both, so both builds applied nothing.

This module is the join: measure the input's bands, compare SHAPE against a
preset, and hand `run_pipeline` the filter string it already accepts through
`reference_eq_correction`.

TWO THINGS IT DELIBERATELY DOES NOT DO
--------------------------------------
It does not run the iterative loop.  That loop measures the rendered output and
corrects from there, which costs a render per pass; the default path gets one
shape-matched pass.

It does not use the ±4 dB clamp the reference path uses.  The default path's
existing correction is capped at ±2.5 dB, so arriving with ±4 dB moves would be
a larger change in what users hear than closing this gap needs.  `MAX_BAND_DB`
is that cap, and it is a choice, not a measurement.
"""
from __future__ import annotations

from typing import Any

from app.mastering.multiband import (
    build_multiband_eq_chain,
    measure_band_profile,
    measure_harshness_index,
    measure_noise_gap_db,
    presence_boost_limit_db,
)
from app.mastering.genre_guards import (
    apply_genre_guards,
    describe as describe_guards,
)
from app.mastering.genres import Genre
from app.mastering.reference_matching import ReferenceProfile, derive_eq_correction
from app.mastering.reference_presets import REFERENCE_PRESETS
from app.profiling.codec_artifacts import detect_codec_damage_in_file
from app.utils.logger import log

# The default path's own tonal guard moves at most ±2.5 dB; this matches it.
MAX_BAND_DB = 2.5

# `streaming_safe`'s targetBands ARE the Billboard Hot 100 band medians, so this
# default means "the chart's balance" rather than a genre guess.  Mapping a
# style name ("balanced", "warm", "bright", "punch") onto a genre preset is a
# product decision and is not made here: a caller that knows the genre passes
# `band_target_preset`.
DEFAULT_PRESET = "streaming_safe"


def resolve_preset(name: str | None) -> tuple[str, dict[str, Any]] | None:
    """The named preset, or the default, or None when neither exists."""
    for candidate in (name, DEFAULT_PRESET):
        if candidate and candidate in REFERENCE_PRESETS:
            return candidate, REFERENCE_PRESETS[candidate]
    return None


def band_match_chain(
    input_path: str,
    *,
    preset_name: str | None = None,
    max_band_db: float = MAX_BAND_DB,
    genre: Genre | None = None,
) -> dict[str, Any]:
    """
    Decide the default path's band EQ for this input.

    Returns a dict that is always safe to read:
      filter      ffmpeg filter string ("" = nothing to do)
      applied     list of per-band moves the chain really applies
      corrections {band: dB} before the chain's own clamps
      bands       the input's measured bands
      preset      which preset was compared against
      guards      what the genre refused, and why
      reason      why it is empty, when it is

    `genre` supplies the target and then vetoes parts of the result.  Given
    one, its `band_target` is used instead of a named preset -- and a genre
    whose target is None does NOTHING here, which is the point: jazz and
    ambient have no corpus, and handing them the chart's target is how lofi
    ended up being asked for +8 dB of presence.

    Never raises: a measurement that cannot be taken returns an empty chain, so
    a missing numpy or an unreadable file costs the shaping and not the master.
    """
    empty: dict[str, Any] = {"filter": "", "applied": [], "corrections": {},
                             "bands": {}, "preset": None, "guards": None,
                             "reason": ""}

    if genre is not None:
        name = genre.key
        target_bands = dict(genre.band_target or {})
        if not target_bands:
            return {**empty, "preset": name,
                    "reason": (f"{genre.key} has no measured band target: "
                               f"{genre.band_target_basis}")}
    else:
        resolved = resolve_preset(preset_name)
        if resolved is None:
            return {**empty, "reason": "no such preset, and no default"}
        name, preset = resolved
        target_bands = preset.get("targetBands") or {}
        if not target_bands:
            return {**empty, "preset": name,
                    "reason": "preset names no targetBands"}

    try:
        bands = measure_band_profile(input_path)
    except Exception as exc:                                  # noqa: BLE001
        log("WARN", f"[band-match] band measurement failed: {exc}")
        return {**empty, "preset": name, "reason": f"measurement failed: {exc}"}
    if not bands:
        return {**empty, "preset": name,
                "reason": "band measurement unavailable (numpy/soundfile?)"}

    try:
        harshness = measure_harshness_index(input_path)
    except Exception:                                         # noqa: BLE001
        harshness = None

    profile = ReferenceProfile(
        path=input_path, durationSec=0.0, integratedLufs=0.0, truePeakDbtp=0.0,
        lra=0.0, samplePeakDb=0.0, rmsDb=0.0, crestDb=0.0, bands=bands,
        stereoWidth=None, lrCorrelation=None, available=True,
        harshnessIndex=harshness,
    )
    target: dict[str, Any] = {"targetBands": target_bands}
    if genre is None and preset.get("targetHarshness") is not None:
        target["targetHarshness"] = preset["targetHarshness"]

    # level_match is the whole point: both sides are absolute dBFS, and the
    # targets are anchored to masters near -8 LUFS.  Without it a quiet input
    # asks for a boost on every band and every band saturates -- measured on a
    # real source, +4.00 dB on all four bands for all eight presets.  The
    # loudness stage adds that level anyway, so correcting it here would add it
    # twice.
    corrections = derive_eq_correction(
        profile, target,
        max_band_correction_db=max_band_db,
        level_match=True,
    )
    if not corrections:
        return {**empty, "preset": name, "bands": bands,
                "reason": "no band is present on both sides"}

    # The genre's veto, applied to the asks BEFORE the chain is built from
    # them, so the filter that gets rendered is the one the genre allowed.
    # Applying it afterwards would leave a chain and a report that disagree.
    guard_report: dict | None = None
    if genre is not None:
        noise_gaps: dict[str, float] = {}
        if genre.protect_noise_floor:
            try:
                noise_gaps = measure_noise_gap_db(input_path)
            except Exception as exc:                          # noqa: BLE001
                log("WARN", f"[band-match] noise gap measurement failed: {exc}")
        codec_damaged: bool | None = None
        if genre.codec_vocal_guard:
            try:
                codec_damaged = detect_codec_damage_in_file(input_path).damaged
            except Exception as exc:                          # noqa: BLE001
                log("WARN", f"[band-match] codec detection failed: {exc}")
        guarded = apply_genre_guards(
            corrections, genre,
            noise_gaps=noise_gaps, codec_damaged=codec_damaged,
        )
        if guarded.changed:
            log("INFO", describe_guards(guarded))
        guard_report = guarded.report()
        corrections = guarded.asks

    # The SAME presence limit `derive_eq_correction` used, handed to the chain
    # explicitly.  Passing None here instead would make the chain fall back to
    # PRESENCE_MAX_BOOST_DB (2.0) and clamp presence a second time, with a
    # typed number overruling the measured one -- which is exactly the defect
    # that demoting that constant was meant to end.
    pres_limit = presence_boost_limit_db(
        bands, target_bands,
        input_harshness=harshness,
        reference_harshness=target.get("targetHarshness"),
    )
    protection: list[dict] = []
    filter_str, applied = build_multiband_eq_chain(
        corrections,
        protection_log=protection,
        presence_boost_limit=pres_limit,
    )
    return {
        "filter": filter_str,
        "applied": applied,
        # Carried so the solver that rebuilds this chain works to the SAME
        # measured presence limit, and holds it on the band rather than on the
        # filter.  A rebuild that fell back to PRESENCE_MAX_BOOST_DB would
        # overrule the measurement exactly as passing None to the chain
        # builder did; see app/mastering/band_match_solver.py.
        "presenceLimit": pres_limit,
        "corrections": corrections,
        "guards": guard_report,
        "bands": bands,
        "preset": name,
        "protection": protection,
        "harshnessIndex": harshness,
        "reason": "" if filter_str else "every move was below the skip threshold",
    }
