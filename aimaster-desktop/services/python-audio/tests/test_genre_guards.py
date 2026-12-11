"""The genre vetoes, and whether their thresholds fire where they should.

A threshold is only worth having if it separates something.  The corpus tests
at the bottom check that against the measured percentiles rather than against
my expectation: the noise guard has to fire on the worst tenth of lofi's air
and NOT on lofi's presence, because lofi's presence is quiet rather than
noisy, and a guard that cannot tell those apart is refusing boosts for the
wrong reason.
"""
from __future__ import annotations

import os
import subprocess

import pytest

from app.mastering.genre_corpus import GENRE_CORPUS
from app.mastering.genre_guards import (
    NEGLIGIBLE_DB,
    NOISE_GAP_FLOOR_DB,
    NOISE_GAP_GUARDED_BANDS,
    apply_band_ceilings,
    apply_codec_vocal_guard,
    apply_genre_guards,
    apply_noise_floor_guard,
    describe,
)
from app.mastering.genres import GENRES
from app.mastering.multiband import BAND_DEFINITIONS, measure_noise_gap_db

from .conftest import ffmpeg_bin

ASK = {"sub": 1.5, "low": 2.0, "mid": 1.0, "pres": 2.5, "air": 2.0}


# ── band ceilings ──────────────────────────────────────────────────────────

def test_jazz_refuses_the_air_boost_and_leaves_the_rest():
    kept, refusals = apply_band_ceilings(dict(ASK), GENRES["jazz"])
    assert kept["air"] == 0.0
    assert [r.band for r in refusals] == ["air"]
    for band in ("sub", "low", "mid", "pres"):
        assert kept[band] == pytest.approx(ASK[band]), band


def test_lofi_refuses_air_and_the_low_end():
    kept, refusals = apply_band_ceilings(dict(ASK), GENRES["lofi"])
    assert {r.band for r in refusals} == {"sub", "low", "air"}
    assert kept["mid"] == pytest.approx(ASK["mid"])
    assert kept["pres"] == pytest.approx(ASK["pres"])


def test_pop_has_no_ceilings_and_refuses_nothing():
    kept, refusals = apply_band_ceilings(dict(ASK), GENRES["pop"])
    assert kept == pytest.approx(ASK)
    assert refusals == []


def test_cuts_pass_at_any_size():
    cuts = {band: -6.0 for band in BAND_DEFINITIONS}
    for key in ("jazz", "lofi", "ambient"):
        kept, refusals = apply_band_ceilings(dict(cuts), GENRES[key])
        assert kept == pytest.approx(cuts), key
        assert refusals == [], key


def test_a_boost_already_under_the_ceiling_is_not_refused():
    kept, refusals = apply_band_ceilings({"air": -0.1}, GENRES["jazz"])
    assert kept["air"] == pytest.approx(-0.1)
    assert refusals == []


def test_a_negligible_overshoot_is_clamped_without_a_refusal():
    # The chain builder skips a move under 0.3 dB anyway, so reporting a
    # refusal for one would fill the report with decisions that changed
    # nothing -- but the value must still be clamped, or the ceiling is a
    # suggestion.
    kept, refusals = apply_band_ceilings(
        {"air": NEGLIGIBLE_DB - 0.05}, GENRES["jazz"]
    )
    assert kept["air"] == 0.0
    assert refusals == []


def test_every_refusal_carries_the_number_behind_it():
    _kept, refusals = apply_band_ceilings(dict(ASK), GENRES["lofi"])
    for refusal in refusals:
        assert refusal.asked > refusal.allowed
        assert refusal.guard
        assert refusal.reason
        d = refusal.to_dict()
        assert d["askedDb"] == pytest.approx(round(refusal.asked, 2))
        assert d["band"] in BAND_DEFINITIONS


# ── the noise floor guard ──────────────────────────────────────────────────

def test_the_noise_thresholds_are_the_measured_commercial_percentiles():
    p10 = GENRE_CORPUS["commercial"]["noiseGapP10"]
    assert set(NOISE_GAP_FLOOR_DB) == set(NOISE_GAP_GUARDED_BANDS)
    for band, value in NOISE_GAP_FLOOR_DB.items():
        assert value == p10[band], band


def test_the_guard_only_reads_bands_whose_distribution_can_carry_the_claim():
    # The guard fires on "bottom tenth of commercial masters".  That only
    # means something where the bottom tenth is far from the middle; the
    # tail from p10 to p50 is 11 dB in sub, low and air and 4-6 dB in mid and
    # pres.  Including mid cost a real boost on the harsh AI fixture, which is
    # dense rather than noisy.
    p10 = GENRE_CORPUS["commercial"]["noiseGapP10"]
    p50 = GENRE_CORPUS["commercial"]["noiseGapP50"]
    for band in NOISE_GAP_GUARDED_BANDS:
        assert p50[band] - p10[band] > 9.0, (
            f"{band} is guarded but its tail is only "
            f"{p50[band] - p10[band]:.2f} dB"
        )
    for band in set(BAND_DEFINITIONS) - set(NOISE_GAP_GUARDED_BANDS):
        assert p50[band] - p10[band] < 9.0, (
            f"{band} is excluded but its tail is "
            f"{p50[band] - p10[band]:.2f} dB -- wide enough to guard"
        )


def test_a_dense_mid_is_never_refused_as_noise():
    gaps = {band: 40.0 for band in BAND_DEFINITIONS}
    gaps["mid"] = 1.0
    kept, refusals = apply_noise_floor_guard(dict(ASK), gaps)
    assert kept["mid"] == pytest.approx(ASK["mid"])
    assert refusals == []


def test_a_band_close_to_its_floor_loses_its_boost():
    gaps = {band: 40.0 for band in BAND_DEFINITIONS}
    gaps["sub"] = NOISE_GAP_FLOOR_DB["sub"] - 1.0
    kept, refusals = apply_noise_floor_guard(dict(ASK), gaps)
    assert kept["sub"] == 0.0
    assert [r.band for r in refusals] == ["sub"]
    assert "quietest tenth" in refusals[0].reason


def test_a_clean_band_keeps_its_boost():
    gaps = {band: 40.0 for band in BAND_DEFINITIONS}
    kept, refusals = apply_noise_floor_guard(dict(ASK), gaps)
    assert kept == pytest.approx(ASK)
    assert refusals == []


def test_a_cut_is_never_refused_by_the_noise_guard():
    # Cutting a noisy band lowers the noise.  Refusing that would be backwards.
    gaps = {band: 0.0 for band in BAND_DEFINITIONS}
    cuts = {band: -3.0 for band in BAND_DEFINITIONS}
    kept, refusals = apply_noise_floor_guard(cuts, gaps)
    assert kept == pytest.approx(cuts)
    assert refusals == []


def test_no_measurement_means_no_refusal():
    # The guard cannot refuse on evidence it does not have.  Treating a missing
    # measurement as "noisy" would quietly flatten the low end of every master
    # whose noise measurement failed.
    for missing in (None, {}):
        kept, refusals = apply_noise_floor_guard(dict(ASK), missing)
        assert kept == pytest.approx(ASK)
        assert refusals == []


def test_a_band_with_no_threshold_is_not_refused():
    gaps = {"air": 0.0}
    kept, refusals = apply_noise_floor_guard({"air": 2.0}, gaps, floors={})
    assert kept["air"] == pytest.approx(2.0)
    assert refusals == []


# ── the codec vocal guard ──────────────────────────────────────────────────

def test_detected_damage_withholds_the_presence_boost():
    kept, refusals = apply_codec_vocal_guard(dict(ASK), True)
    assert kept["pres"] == 0.0
    assert [r.band for r in refusals] == ["pres"]
    for band in ("sub", "low", "mid", "air"):
        assert kept[band] == pytest.approx(ASK[band])


def test_unknown_is_not_damage():
    # The detector is three-valued and says None above 192 kbps.  Treating
    # None as damage would withhold presence on every file it cannot judge,
    # which is most lossless input.
    kept, refusals = apply_codec_vocal_guard(dict(ASK), None)
    assert kept == pytest.approx(ASK)
    assert refusals == []


def test_false_is_not_damage():
    kept, refusals = apply_codec_vocal_guard(dict(ASK), False)
    assert kept == pytest.approx(ASK)
    assert refusals == []


def test_the_codec_guard_never_adds_a_cut():
    kept, refusals = apply_codec_vocal_guard({"pres": -2.0}, True)
    assert kept["pres"] == pytest.approx(-2.0)
    assert refusals == []


# ── the whole set, per genre ───────────────────────────────────────────────

def test_a_pop_track_with_codec_damage_loses_only_presence():
    result = apply_genre_guards(dict(ASK), GENRES["pop"], codec_damaged=True)
    assert result.asks["pres"] == 0.0
    assert result.asks["air"] == pytest.approx(ASK["air"])
    assert [r.guard for r in result.refusals] == ["codec_vocal"]


def test_jazz_ignores_the_codec_verdict():
    # The codec guard was asked for on the pop family.  Jazz carrying it would
    # mean a jazz track's presence silently depended on a detector that false
    # alarms on 15% of clean masters.
    result = apply_genre_guards(dict(ASK), GENRES["jazz"], codec_damaged=True)
    assert result.asks["pres"] == pytest.approx(ASK["pres"])
    assert {r.guard for r in result.refusals} == {"band_ceiling"}


def test_pop_ignores_a_noise_measurement_it_does_not_act_on():
    gaps = {band: 0.0 for band in BAND_DEFINITIONS}
    result = apply_genre_guards(dict(ASK), GENRES["pop"], noise_gaps=gaps)
    assert result.asks == pytest.approx(ASK)
    assert not result.changed


def test_one_decision_is_reported_once_not_twice():
    # The ceiling runs first, so a band it already holds at 0.0 is no longer a
    # boost and the noise guard has nothing to refuse on it.  Two refusals for
    # one decision would make the report read as two separate problems.
    gaps = {band: 0.0 for band in BAND_DEFINITIONS}
    result = apply_genre_guards(dict(ASK), GENRES["lofi"], noise_gaps=gaps)
    bands = [r.band for r in result.refusals]
    assert len(bands) == len(set(bands)), bands


def test_the_report_survives_a_round_trip():
    result = apply_genre_guards(dict(ASK), GENRES["lofi"],
                                noise_gaps={b: 0.0 for b in BAND_DEFINITIONS})
    report = result.report()
    assert set(report["asks"]) == set(ASK)
    assert len(report["refusals"]) == len(result.refusals)
    assert "lofi" in describe(result) or result.refusals
    assert "nothing refused" in describe(
        apply_genre_guards(dict(ASK), GENRES["pop"])
    )


def test_guards_never_turn_a_cut_into_a_boost_or_deepen_one():
    # The whole contract in one assertion: a guard may only move an ask
    # toward zero.
    asks = {"sub": 2.0, "low": -2.0, "mid": 1.0, "pres": 2.5, "air": 3.0}
    gaps = {band: 0.0 for band in BAND_DEFINITIONS}
    for key, genre in GENRES.items():
        result = apply_genre_guards(dict(asks), genre, noise_gaps=gaps,
                                    codec_damaged=True)
        for band, before in asks.items():
            after = result.asks[band]
            assert abs(after) <= abs(before) + 1e-9, (key, band, before, after)
            assert after * before >= 0.0, (key, band, before, after)


# ── the threshold against the corpus it came from ──────────────────────────

def test_the_noise_guard_fires_on_the_worst_lofi_air():
    lofi_p10 = GENRE_CORPUS["lofi_ai"]["noiseGapP10"]
    assert lofi_p10["air"] < NOISE_GAP_FLOOR_DB["air"], (
        "the worst tenth of lofi air no longer trips the guard, so the guard "
        "no longer does the thing it was measured for"
    )
    # And it fires on the worst tenth of lofi air specifically, not on lofi in
    # general: the median lofi track is covered by the test above.
    gaps = dict(GENRE_CORPUS["lofi_ai"]["noiseGapP10"])
    _kept, refusals = apply_noise_floor_guard({"air": 2.0}, gaps)
    assert [r.band for r in refusals] == ["air"]


def test_lofi_presence_is_quiet_rather_than_noisy_and_is_not_guarded():
    # Worth stating as its own test because it is the distinction the guard
    # has to make.  Lofi's presence sits FURTHER from its floor than
    # commercial masters' does (17.77 against 8.94 at p10) -- it is quiet, not
    # noisy -- and `pres` is excluded from the guard entirely besides.
    assert "pres" not in NOISE_GAP_GUARDED_BANDS
    assert (GENRE_CORPUS["lofi_ai"]["noiseGapP10"]["pres"]
            > GENRE_CORPUS["commercial"]["noiseGapP10"]["pres"])


def test_the_median_commercial_master_trips_nothing():
    # If the thresholds fired on typical commercial material they would be
    # measuring normality, not noise.
    gaps = GENRE_CORPUS["commercial"]["noiseGapP50"]
    _kept, refusals = apply_noise_floor_guard(dict(ASK), gaps)
    assert refusals == [], [r.to_dict() for r in refusals]


def test_the_median_lofi_track_trips_nothing_either():
    # The per-track guard is for OUTLIERS; lofi's genre-level low end is
    # already held by its band ceiling.  A threshold set at the commercial
    # median instead of its p10 would refuse the typical lofi track's sub
    # (19.45 against 26.06) and air (22.22 against 28.07), which is the guard
    # measuring the genre rather than the track.
    gaps = GENRE_CORPUS["lofi_ai"]["noiseGapP50"]
    _kept, refusals = apply_noise_floor_guard(dict(ASK), gaps)
    assert refusals == [], [r.to_dict() for r in refusals]


def test_the_median_ai_pop_track_trips_nothing():
    gaps = GENRE_CORPUS["pop_ai"]["noiseGapP50"]
    _kept, refusals = apply_noise_floor_guard(dict(ASK), gaps)
    assert refusals == [], [r.to_dict() for r in refusals]


# ── the measurement the guard runs on ──────────────────────────────────────

@pytest.fixture(scope="module")
def noisy_and_clean(tmp_path_factory) -> tuple[str, str]:
    """Pulsed pink noise with hiss under it, and the same without.

    The guard's input is a GAP, so the test needs two files that differ only
    in how far their quiet moments sit below their loud ones.

    PINK NOISE RATHER THAN A TONE, and that is load-bearing: a 3 kHz sine has
    no content in `sub`, `low` or `air`, so those bands measure quantisation
    rather than audio.  With a tone fixture the level-independence test read
    `low` as 4.23 dB at one level and 2.73 at another and failed -- not
    because the measurement moved with level, but because it was measuring
    nothing.  Pink noise puts energy in every band.
    """
    out = tmp_path_factory.mktemp("noisegap")
    clean = str(out / "clean.wav")
    noisy = str(out / "noisy.wav")
    # A tone pulsed on and off, so there are real gaps to measure.
    pulse = "anoisesrc=color=pink:seed=7:duration=20,tremolo=f=0.5:d=1.0"
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", pulse,
         "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", clean],
        check=True, capture_output=True,
    )
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", pulse,
         "-f", "lavfi", "-i", "anoisesrc=color=white:duration=20:amplitude=0.02",
         "-filter_complex", "[0:a][1:a]amix=inputs=2:duration=shortest",
         "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", noisy],
        check=True, capture_output=True,
    )
    return clean, noisy


def test_the_gap_measurement_separates_hiss_from_silence(noisy_and_clean):
    clean, noisy = noisy_and_clean
    clean_gaps = measure_noise_gap_db(clean)
    noisy_gaps = measure_noise_gap_db(noisy)
    assert clean_gaps and noisy_gaps
    assert set(clean_gaps) == set(BAND_DEFINITIONS)
    # Hiss under the gaps lifts the floor, so the gap shrinks.  This is the
    # whole premise of the measurement; if it does not hold, the number the
    # guard acts on is not measuring noise.
    assert noisy_gaps["pres"] < clean_gaps["pres"] - 6.0, (
        clean_gaps["pres"], noisy_gaps["pres"]
    )


def test_the_gap_measurement_is_level_independent(noisy_and_clean):
    # The thresholds come from commercial masters mastered about 6 dB louder
    # than anything this engine outputs by default, so a gap that moved with
    # level would be compared against the wrong numbers.
    clean, _noisy = noisy_and_clean
    quieter = clean.replace(".wav", "-quiet.wav")
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
         "-i", clean, "-af", "volume=-9dB",
         "-acodec", "pcm_s24le", quieter],
        check=True, capture_output=True,
    )
    before = measure_noise_gap_db(clean)
    after = measure_noise_gap_db(quieter)
    for band in BAND_DEFINITIONS:
        assert after[band] == pytest.approx(before[band], abs=0.5), (
            band, before[band], after[band]
        )
    os.remove(quieter)


def test_too_short_to_be_a_distribution_returns_nothing(tmp_path):
    # Ten windows of 50 ms is half a second.  A quantile over three numbers is
    # not a floor, and the guard would act on it.
    path = str(tmp_path / "tiny.wav")
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "sine=frequency=1000:duration=0.2",
         "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", path],
        check=True, capture_output=True,
    )
    assert measure_noise_gap_db(path) == {}
