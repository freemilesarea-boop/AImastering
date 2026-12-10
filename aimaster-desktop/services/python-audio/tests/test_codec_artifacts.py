"""The codec detector, held to what it was measured to do — and to its refusal.

The thresholds came from 40 lossless masters encoded at five settings, fitted
on 20 tracks and scored on 20 held out: 98% against MP3 128k, 92% against AAC
128k and MP3 192k, 55% against MP3 320k and 70% against AAC 256k.

So the most important behaviour is the one a test can easily miss: a file the
detector cannot place must come back `None`, not `False`.  Reporting 320 kbps
as clean would repeat the defect that made `NOISE_HIGH` useless -- a label
asserting something the measurement does not support.

These tests synthesise their own audio: a brick-walled signal stands in for an
encoded one, and full-band noise for a lossless one.  That is enough to hold
the DECISION logic down.  It is not a re-run of the corpus, and it is not
claimed to be: the accuracy figures above come from real encodes and live in
the module docstring, not in an assertion here.
"""
from __future__ import annotations

import math

import pytest

np = pytest.importorskip("numpy")

from app.profiling.codec_artifacts import (
    BLIND_ABOVE_KBPS,
    CUTOFF_HEAVY_HZ,
    CUTOFF_LOSSY_HZ,
    HF_FLATNESS_HEAVY,
    HF_FLATNESS_LOSSY,
    CodecFeatures,
    classify,
    describe,
    detect_codec_damage,
    measure_codec_features,
)

SR = 48_000


def _noise(seconds=3.0, sr=SR, cutoff=None, seed=0):
    rng = np.random.default_rng(seed)
    n = int(seconds * sr)
    x = rng.standard_normal(n)
    if cutoff is not None:
        spec = np.fft.rfft(x)
        fr = np.fft.rfftfreq(n, 1.0 / sr)
        spec[fr > cutoff] = 0.0
        x = np.fft.irfft(spec, n)
    return (x / np.max(np.abs(x)) * 0.5).astype(np.float64)


def _features(**over):
    base = dict(cutoff_hz=20_000.0, slope_top=-60.0, hf_flatness=0.40,
                dropout_rate=0.0, cutoff_sd=900.0, sample_rate=SR,
                bandwidth_limited=False)
    base.update(over)
    return CodecFeatures(**base)


# ── the refusal ────────────────────────────────────────────────────────────

def test_a_file_it_cannot_place_is_none_and_not_clean():
    v = classify(_features())
    assert v.damaged is None, "a high-bitrate file must not be reported clean"
    assert "손상 없음이 아님" in v.label
    assert str(BLIND_ABOVE_KBPS) in v.reason


def test_the_refusal_names_the_measured_blind_spot():
    v = classify(_features())
    # the numbers that justify refusing, so a reader can check the claim
    assert "320" in v.reason and "55%" in v.reason
    assert "256" in v.reason and "70%" in v.reason


def test_damaged_is_never_false_anywhere_in_the_decision_tree():
    # There is no evidence for "clean" at any point, so the type should never
    # produce it.  If a future change starts returning False, this fails.
    cases = [
        _features(),
        _features(hf_flatness=0.0),
        _features(cutoff_hz=0.0),
        _features(bandwidth_limited=True),
        _features(hf_flatness=HF_FLATNESS_LOSSY - 1e-9),
        _features(cutoff_hz=CUTOFF_LOSSY_HZ - 1.0),
    ]
    assert {classify(f).damaged for f in cases} <= {True, None}


# ── the thresholds ─────────────────────────────────────────────────────────

def test_heavy_damage_is_called_by_either_feature_alone():
    assert classify(_features(hf_flatness=HF_FLATNESS_HEAVY - 1e-4)).damaged is True
    assert classify(_features(cutoff_hz=CUTOFF_HEAVY_HZ - 1.0)).damaged is True
    for v in (classify(_features(hf_flatness=0.01)),
              classify(_features(cutoff_hz=16_000.0))):
        assert "128" in v.label


def test_the_lossy_band_sits_between_the_two_thresholds():
    v = classify(_features(cutoff_hz=CUTOFF_LOSSY_HZ - 100.0))
    assert v.damaged is True
    assert "192" in v.label
    assert "128" not in v.label


def test_the_thresholds_are_ordered_so_the_bands_cannot_overlap():
    assert HF_FLATNESS_HEAVY < HF_FLATNESS_LOSSY
    assert CUTOFF_HEAVY_HZ < CUTOFF_LOSSY_HZ


def test_a_file_whose_own_nyquist_is_below_the_threshold_is_refused():
    # 32 kHz material cannot hold 19.1 kHz, and judging it by that threshold
    # would call every such file damaged for the wrong reason.
    v = classify(_features(sample_rate=32_000, bandwidth_limited=True,
                           cutoff_hz=15_000.0))
    assert v.damaged is None
    assert "샘플레이트" in v.reason


def test_bandwidth_limited_is_derived_from_the_sample_rate():
    low = measure_codec_features(_noise(sr=32_000, seconds=3.0), 32_000)
    assert low.bandwidth_limited is True
    high = measure_codec_features(_noise(sr=48_000, seconds=3.0), 48_000)
    assert high.bandwidth_limited is False


# ── the measurement ────────────────────────────────────────────────────────

def test_a_brick_wall_moves_the_cutoff_to_the_wall():
    for wall in (12_000.0, 16_000.0, 19_000.0):
        f = measure_codec_features(_noise(cutoff=wall), SR)
        assert abs(f.cutoff_hz - wall) < 900.0, (wall, f.cutoff_hz)


def test_full_band_noise_reads_as_full_band():
    f = measure_codec_features(_noise(), SR)
    assert f.cutoff_hz > CUTOFF_LOSSY_HZ, f.cutoff_hz


def test_a_brick_walled_file_is_called_damaged_end_to_end():
    v = detect_codec_damage(_noise(cutoff=15_500.0), SR)
    assert v.damaged is True
    assert "128" in v.label


def test_full_band_noise_is_refused_rather_than_cleared():
    v = detect_codec_damage(_noise(), SR)
    assert v.damaged is None


def test_stereo_input_is_accepted():
    mono = _noise(cutoff=15_500.0)
    stereo = np.stack([mono, mono], axis=1)
    assert detect_codec_damage(stereo, SR).damaged is True


def test_too_little_audio_raises_instead_of_guessing():
    with pytest.raises(ValueError):
        measure_codec_features(_noise(seconds=0.2), SR)


def test_the_flatness_is_a_ratio_in_range():
    for cutoff in (None, 19_000.0, 15_000.0):
        f = measure_codec_features(_noise(cutoff=cutoff), SR)
        assert 0.0 <= f.hf_flatness <= 1.0 + 1e-9, (cutoff, f.hf_flatness)


def test_the_dict_form_keeps_every_number_a_caller_needs():
    d = detect_codec_damage(_noise(cutoff=15_500.0), SR).as_dict()
    assert d["damaged"] is True
    for key in ("cutoffHz", "hfFlatness", "slopeTopDbPerOct",
                "dropoutRate", "cutoffSdHz", "sampleRate", "bandwidthLimited"):
        assert key in d["features"], key


def test_describe_says_which_of_the_three_states_it_is():
    assert "[손상]" in describe(detect_codec_damage(_noise(cutoff=15_500.0), SR))
    assert "[불명]" in describe(detect_codec_damage(_noise(), SR))
