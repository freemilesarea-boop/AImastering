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
    CUTOFF_DAMAGED_HZ,
    CUTOFF_SUSPECT_HZ,
    CodecFeatures,
    _MP3_128_MAX_CUTOFF_HZ,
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
    # The numbers that justify refusing, so a reader can check the claim: both
    # high-bitrate classes were flagged at exactly the lossless rate, which is
    # no signal at all rather than a weak one.
    assert "320" in v.reason and "256" in v.reason
    assert "3/20" in v.reason


def test_damaged_is_never_false_anywhere_in_the_decision_tree():
    # There is no evidence for "clean" at any point, so the type should never
    # produce it.  If a future change starts returning False, this fails.
    cases = [
        _features(),
        _features(hf_flatness=0.0),
        _features(cutoff_hz=0.0),
        _features(bandwidth_limited=True),
        _features(cutoff_hz=CUTOFF_SUSPECT_HZ - 1.0),
        _features(cutoff_hz=CUTOFF_DAMAGED_HZ - 1.0),
    ]
    assert {classify(f).damaged for f in cases} <= {True, None}


# ── the thresholds ─────────────────────────────────────────────────────────

def test_only_the_cutoff_decides():
    # hf_flatness was the best SINGLE feature and adds nothing in combination;
    # the first version of this module thresholded it too and flagged 7 of 40
    # lossless masters.  A wild flatness with a healthy cutoff must not decide.
    assert classify(_features(hf_flatness=0.0001)).damaged is None
    assert classify(_features(hf_flatness=0.99)).damaged is None
    assert classify(_features(cutoff_hz=CUTOFF_DAMAGED_HZ - 1.0)).damaged is True
    assert "128" in classify(_features(cutoff_hz=16_000.0)).label


def test_the_strict_threshold_clears_the_worst_damaged_file_in_the_corpus():
    # MP3 128k topped out at 16_729 Hz; a threshold at or below that would
    # start missing the class it is there to catch.
    assert CUTOFF_DAMAGED_HZ > _MP3_128_MAX_CUTOFF_HZ
    assert classify(_features(cutoff_hz=_MP3_128_MAX_CUTOFF_HZ)).damaged is True


def test_the_suspect_tier_says_not_to_act_on_it_automatically():
    v = classify(_features(cutoff_hz=CUTOFF_SUSPECT_HZ - 100.0))
    assert v.damaged is True
    assert "자동 처리 금지" in v.label
    assert "3/20" in v.reason          # the false-alarm rate is stated


def test_the_two_tiers_are_ordered_and_distinct():
    assert CUTOFF_DAMAGED_HZ < CUTOFF_SUSPECT_HZ
    strict = classify(_features(cutoff_hz=CUTOFF_DAMAGED_HZ - 1.0))
    loose = classify(_features(cutoff_hz=CUTOFF_SUSPECT_HZ - 1.0))
    assert strict.label != loose.label
    assert "자동 처리 금지" not in strict.label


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
    assert f.cutoff_hz > CUTOFF_SUSPECT_HZ, f.cutoff_hz


def test_a_brick_walled_file_is_called_damaged_end_to_end():
    v = detect_codec_damage(_noise(cutoff=15_500.0), SR)
    assert v.damaged is True
    assert "128" in v.label


def test_the_corpus_boundary_cases_land_where_the_measurement_says():
    # The numbers the held-out table is built on, as assertions.
    assert classify(_features(cutoff_hz=16_729.0)).damaged is True   # mp3 128k worst
    assert classify(_features(cutoff_hz=15_639.0)).damaged is True   # darkest clean
    # ...which is the 1/20 false alarm, stated rather than hidden
    assert classify(_features(cutoff_hz=19_998.0)).damaged is None   # median clean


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


def test_the_flatness_is_still_reported_even_though_it_does_not_decide():
    d = detect_codec_damage(_noise(cutoff=15_500.0), SR).as_dict()
    assert "hfFlatness" in d["features"]
    assert 0.0 <= d["features"]["hfFlatness"] <= 1.0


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
