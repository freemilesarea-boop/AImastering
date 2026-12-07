"""
`ai-harsh-mix-01` declares defects — this measures them on the WAV.

Why this file exists: every defect this fixture declared could be read off
its JSON, and three of the five were not in the audio at all.  `harshPeak`
(+8 dB at 3.5 kHz) boosted a bed of three sine partials, which has no
3.5 kHz energy to boost, and left the 3-4 kHz band 16.8 dB *below* the
midrange — darker than any of 120 real catalogue tracks.  `subRumble`
(+6 dB at 40 Hz) landed 0.4 dB below the midrange where real tracks sit
16.8 dB above it.  `clippingDb` (-0.2) never engaged, because the packed
compressor's output peaked at 0.665 against a 0.977 threshold.  Each was
plausible on the page and absent in the signal.

So each test here states a declared defect, then measures it — and where a
param claims a *change*, it measures the fixture against a variant with
that one param neutralised, so the number is attributable to the param and
not to the bed.

The catalogue column each absolute claim is checked against:

                             fixture target   catalogue p50   catalogue max
    integrated LUFS            hotter            -12.3
    true peak dBTP             > -0.5            -1.23
    LRA (LU)                   < 2.5              3.8
    crest dB                   < 8.0             12.7
    3-4 kHz vs 800-1250 Hz     > -6.0 dB        -13.3 dB        -6.0 dB
    40-63 Hz vs 800-1250 Hz    > +16.8 dB       +16.8 dB     (119/120 > 0)

(120 tracks, 6 genres, MP3 192 kbps, same extractor.  Band figures are the
mean of the 1/3-octave dB values in each group — the same reduction used
for the catalogue column, not a power sum.)

The fixture is a deliberate worst case, not a typical track: it is a
rescue test, and every number above is meant to sit outside the
catalogue's range in the direction its defect names.  See the fixture's
own `description` for which way each one is deliberately wrong.
"""
from __future__ import annotations

import copy
import math
import shutil
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf

from app.fixtures import load_builtin_fixture, materialise_fixture
from app.fixtures.schema import FixtureMetadata
from app.profiling import ExtractionOptions, extract_profile

# The extractor's own component measurements.  The ablation variants need
# the same numbers as `extract_profile` produces without paying for a full
# profile (and its per-sample K-weighting loop) six times over; the public
# entry point is exercised once below, and in test_reference_profiling.py.
from app.profiling.extract import (
    _crest_db,
    _measure_lufs_ffmpeg,
    _stereo_features,
    _third_oct_spectrum,
)

FIXTURE = "ai-harsh-mix-01"

MID_CENTRES = ("800", "1000", "1250")
HARSH_CENTRES = ("2500", "3150", "4000")
SUB_CENTRES = ("40", "50", "63")

# Measured over 120 catalogue tracks (6 genres, MP3 192 kbps, same extractor).
CATALOGUE_P50_LUFS = -12.3
CATALOGUE_P50_TP_DBTP = -1.23
CATALOGUE_P50_LRA = 3.8
CATALOGUE_P50_CREST = 12.7
CATALOGUE_P50_HARSH_VS_MID = -13.3
CATALOGUE_MAX_HARSH_VS_MID = -6.0
CATALOGUE_P50_SUB_VS_MID = 16.8

# app/analyzers/analyzer.py's own defect thresholds, so "declared" and
# "detected" mean the same thing in this repo.
BRICKWALL_LRA = 2.5          # _BRICKWALL_LRA
INTERSAMPLE_RISK_TP = -0.5    # _INTERSAMPLE_RISK_TP


@pytest.fixture(scope="session")
def ffmpeg_present() -> bool:
    return shutil.which("ffmpeg") is not None


def _band_mean_db(spectrum: dict[str, float], centres: tuple[str, ...]) -> float:
    """Mean of the 1/3-oct dB values in `centres` (the catalogue reduction)."""
    vals = [spectrum[c] for c in centres]
    assert all(math.isfinite(v) for v in vals), f"empty band in {centres}: {vals}"
    return sum(vals) / len(vals)


def _with_params(meta: FixtureMetadata, **overrides: Any) -> FixtureMetadata:
    """Copy `meta` with `source.params` patched — same id, so same bed."""
    src = copy.deepcopy(meta.source)
    src.params.update(overrides)
    return replace(meta, source=src)


class _Measured:
    """What the extractor sees for one materialised variant."""

    def __init__(self, meta: FixtureMetadata, cache_dir: Path, with_loudness: bool) -> None:
        res = materialise_fixture(meta, cache_dir=cache_dir)
        self.path = res.wavPath
        samples, sr = sf.read(str(res.wavPath), always_2d=True)
        self.sr = int(sr)
        self.samples = samples
        self.spectrum = _third_oct_spectrum(samples, sr)
        self.crest_db = _crest_db(samples)
        self.correlation, self.ms_ratio_db, self.width = _stereo_features(samples, sr)
        self.sample_peak = float(np.max(np.abs(samples)))
        if with_loudness:
            loud = _measure_lufs_ffmpeg(res.wavPath)
            self.lufs_i = loud["lufsI"]
            self.tp_dbtp = loud["tpDb"]
            self.lra = loud["lra"]

    @property
    def harsh_vs_mid(self) -> float:
        return _band_mean_db(self.spectrum, HARSH_CENTRES) - _band_mean_db(self.spectrum, MID_CENTRES)

    @property
    def sub_vs_mid(self) -> float:
        return _band_mean_db(self.spectrum, SUB_CENTRES) - _band_mean_db(self.spectrum, MID_CENTRES)


@pytest.fixture(scope="session")
def meta() -> FixtureMetadata:
    return load_builtin_fixture(FIXTURE)


@pytest.fixture(scope="session")
def measured(meta: FixtureMetadata, tmp_path_factory, ffmpeg_present: bool) -> _Measured:
    """The fixture as published."""
    if not ffmpeg_present:
        pytest.skip("ffmpeg unavailable")
    return _Measured(meta, tmp_path_factory.mktemp("full"), with_loudness=True)


@pytest.fixture(scope="session")
def ablations(meta: FixtureMetadata, tmp_path_factory) -> dict[str, _Measured]:
    """
    The same fixture with one declared param neutralised at a time.

    Same fixture id, so the bed, the arrangement and every other stage are
    bit-identical — the delta is the param's own work.
    """
    params = meta.source.params
    cases = {
        "no_harsh": {"harshPeak": {**params["harshPeak"], "gainDb": 0.0}},
        "no_rumble": {"subRumble": {**params["subRumble"], "gainDb": 0.0}},
        "no_delay": {"phaseyStereo": {**params["phaseyStereo"], "leftDelayMs": 0.0}},
        "no_clip": {"clippingDb": 0.0},
        "no_packing": {
            "prePackedDynamics": {**params["prePackedDynamics"], "compressorRatio": 1.0, "makeupDb": 0.0},
        },
    }
    out: dict[str, _Measured] = {}
    for name, patch in cases.items():
        out[name] = _Measured(
            _with_params(meta, **patch), tmp_path_factory.mktemp(name), with_loudness=False
        )
    return out


# ── The bed the EQ stages act on ───────────────────────────────────────────


def test_bed_is_broadband(measured: _Measured) -> None:
    """
    No band the recipe boosts may be empty.

    The v1 bed was a 440 Hz sine, a 110 Hz bass and a 60 Hz kick: a line
    spectrum.  Of the 30 1/3-oct bins, the ones the recipe's two EQ stages
    target held nothing but window leakage, 40-60 dB below the midrange,
    which is why boosting them did nothing.
    """
    mid = _band_mean_db(measured.spectrum, MID_CENTRES)
    for centres, label in ((HARSH_CENTRES, "harsh"), (SUB_CENTRES, "sub")):
        for c in centres:
            assert measured.spectrum[c] > mid - 30.0, (
                f"{label} band {c} Hz is {mid - measured.spectrum[c]:.1f} dB below the "
                f"midrange — too little energy there for a boost to act on"
            )
    # And the broadband floor is continuous, not a comb of partials.
    for c in ("200", "315", "500", "800", "1250", "2000", "3150", "5000", "8000"):
        assert measured.spectrum[c] > mid - 40.0, f"gap in the bed at {c} Hz"


# ── harshPeak ──────────────────────────────────────────────────────────────


def test_declared_harsh_peak_raises_its_own_band(
    measured: _Measured, ablations: dict[str, _Measured], meta: FixtureMetadata
) -> None:
    """The declared boost must move the band it names."""
    declared_db = float(meta.source.params["harshPeak"]["gainDb"])
    delta = measured.harsh_vs_mid - ablations["no_harsh"].harsh_vs_mid
    assert delta > 0.5 * declared_db, (
        f"harshPeak declares +{declared_db:.1f} dB at "
        f"{meta.source.params['harshPeak']['centerHz']} Hz but moved the "
        f"3-4 kHz band by only {delta:+.2f} dB"
    )


def test_harshness_exceeds_every_catalogue_track(measured: _Measured) -> None:
    """Harsher than the brightest of 120 real tracks — that is the point."""
    assert measured.harsh_vs_mid > CATALOGUE_MAX_HARSH_VS_MID, (
        f"3-4 kHz vs midrange is {measured.harsh_vs_mid:+.2f} dB; the brightest "
        f"catalogue track is {CATALOGUE_MAX_HARSH_VS_MID:+.1f} dB and the median "
        f"{CATALOGUE_P50_HARSH_VS_MID:+.1f} dB, so this is not a harsh mix"
    )


# ── subRumble ──────────────────────────────────────────────────────────────


def test_declared_sub_rumble_raises_its_own_band(
    measured: _Measured, ablations: dict[str, _Measured], meta: FixtureMetadata
) -> None:
    declared_db = float(meta.source.params["subRumble"]["gainDb"])
    delta = measured.sub_vs_mid - ablations["no_rumble"].sub_vs_mid
    assert delta > 0.3 * declared_db, (
        f"subRumble declares +{declared_db:.1f} dB at "
        f"{meta.source.params['subRumble']['centerHz']} Hz but moved the "
        f"40-63 Hz band by only {delta:+.2f} dB"
    )


def test_low_end_excess_exceeds_the_catalogue_median(measured: _Measured) -> None:
    """
    A rumble fixture must at least have the low end real music has.

    v1 measured -0.4 dB here against a catalogue median of +16.8 dB, with
    119 of 120 tracks positive: it under-represented the one spectral
    defect the catalogue measurably has.
    """
    assert measured.sub_vs_mid > CATALOGUE_P50_SUB_VS_MID, (
        f"40-63 Hz vs midrange is {measured.sub_vs_mid:+.2f} dB, at or below the "
        f"catalogue median {CATALOGUE_P50_SUB_VS_MID:+.1f} dB — no rumble excess"
    )


# ── phaseyStereo ───────────────────────────────────────────────────────────


def test_declared_left_delay_decorrelates(
    measured: _Measured, ablations: dict[str, _Measured]
) -> None:
    """The bed is mono; the declared delay is the only thing that widens it."""
    assert ablations["no_delay"].correlation > 0.95, (
        "with leftDelayMs=0 the fixture should be effectively mono, measured "
        f"{ablations['no_delay'].correlation:+.3f}"
    )
    assert measured.correlation < 0.0, (
        f"correlationMean is {measured.correlation:+.3f}; a phasey mix should "
        f"fold down worse than mono, i.e. below zero"
    )


# ── prePackedDynamics ──────────────────────────────────────────────────────


def test_packed_dynamics_narrow_the_range_without_flattening_it(
    measured: _Measured, ablations: dict[str, _Measured]
) -> None:
    """
    LRA below the repo's brickwall threshold, and not zero.

    v1 measured exactly 0.00 LU, which is not a narrow dynamic range — it
    is a take with no arrangement in it at all, and nothing a real
    over-compressed master can produce.  The bed now has sections, so the
    number is small for a reason and can be read as a measurement.

    Note what `_packed_compressor` can and cannot be credited with: it is
    memory-less, so it shapes the waveform's crest and leaves section-level
    differences roughly intact.  The narrow LRA therefore comes from the
    declared `sectionGainsDb`, and the crest from the compressor and the
    clipper — which is what is asserted here, each against the thing that
    actually causes it.
    """
    assert 0.3 < measured.lra < BRICKWALL_LRA, (
        f"LRA is {measured.lra:.2f} LU; wanted below the brickwall threshold "
        f"{BRICKWALL_LRA} LU (catalogue median {CATALOGUE_P50_LRA} LU) and above "
        f"0.3 LU, so that it is a small range and not a flat line"
    )
    assert measured.crest_db < 8.0 < CATALOGUE_P50_CREST, (
        f"crest is {measured.crest_db:.2f} dB; a packed mix should sit well below "
        f"the catalogue median {CATALOGUE_P50_CREST} dB"
    )
    assert ablations["no_packing"].crest_db - measured.crest_db > 6.0, (
        "the compressor and clipper must be what packs the waveform: crest "
        f"without them is {ablations['no_packing'].crest_db:.2f} dB, with them "
        f"{measured.crest_db:.2f} dB"
    )


# ── clippingDb ─────────────────────────────────────────────────────────────


def test_declared_clipping_actually_engages(
    measured: _Measured, ablations: dict[str, _Measured], meta: FixtureMetadata
) -> None:
    """
    The clip stage must be reached.

    v1's compressor peaked at 0.665 linear against a 0.977 threshold, so
    the declared `clippingDb` did nothing whatsoever.
    """
    clip_db = float(meta.source.params["clippingDb"])
    ceiling = 10 ** (clip_db / 20.0)
    assert ablations["no_clip"].sample_peak > ceiling, (
        f"nothing to clip: the chain peaks at {ablations['no_clip'].sample_peak:.4f} "
        f"before the clip stage, below the {ceiling:.4f} threshold "
        f"({clip_db:+.2f} dBFS)"
    )
    assert measured.sample_peak == pytest.approx(ceiling, abs=2e-4), (
        f"sample peak {measured.sample_peak:.4f} does not sit on the declared "
        f"{clip_db:+.2f} dBFS ceiling ({ceiling:.4f})"
    )
    flat = int(np.sum(np.abs(measured.samples) >= ceiling - 1e-6))
    assert flat > 0.001 * measured.samples.size, (
        f"only {flat} of {measured.samples.size} samples reach the ceiling — "
        f"the clip stage is nominally engaged but does no work"
    )
    assert measured.tp_dbtp > INTERSAMPLE_RISK_TP, (
        f"true peak {measured.tp_dbtp:+.2f} dBTP is below this repo's "
        f"inter-sample risk threshold {INTERSAMPLE_RISK_TP:+.1f} dBTP; a "
        f"hard-clipped input is supposed to trip it "
        f"(catalogue median {CATALOGUE_P50_TP_DBTP:+.2f} dBTP)"
    )


# ── The declaration in `characteristics` ───────────────────────────────────


def test_declared_pre_master_lufs_matches_the_wav(
    measured: _Measured, meta: FixtureMetadata
) -> None:
    """`preMasterLufsI` is a measurement of this WAV, so it must match it."""
    declared = meta.characteristics.preMasterLufsI
    assert declared is not None
    assert measured.lufs_i == pytest.approx(declared, abs=1.0), (
        f"characteristics.preMasterLufsI says {declared:+.1f} LUFS, the WAV "
        f"measures {measured.lufs_i:+.2f}"
    )
    assert measured.lufs_i > CATALOGUE_P50_LUFS, (
        "an over-cooked AI bounce should be hotter than the catalogue median "
        f"{CATALOGUE_P50_LUFS} LUFS, measured {measured.lufs_i:+.2f}"
    )


def test_public_extractor_agrees_with_the_component_measurements(
    measured: _Measured, meta: FixtureMetadata
) -> None:
    """
    The same numbers through `extract_profile`, which is what consumes this
    fixture in production — the tests above take the extractor apart for
    speed, this one checks the assembled path sees the same signal.
    """
    profile = extract_profile(
        measured.path,
        profile_id=f"fixture-{FIXTURE}",
        options=ExtractionOptions(source_type="fixture", user_label=meta.name),
    )
    f = profile.features
    assert f.loudness.integratedLufs == pytest.approx(measured.lufs_i, abs=0.01)
    assert f.loudness.loudnessRange == pytest.approx(measured.lra, abs=0.01)
    assert f.dynamics.crestDb == pytest.approx(measured.crest_db, abs=0.01)
    assert f.stereo.correlationMean == pytest.approx(measured.correlation, abs=0.01)
    harsh = _band_mean_db(f.tonal.thirdOctSpectrumDb, HARSH_CENTRES)
    mid = _band_mean_db(f.tonal.thirdOctSpectrumDb, MID_CENTRES)
    assert harsh - mid == pytest.approx(measured.harsh_vs_mid, abs=0.01)
