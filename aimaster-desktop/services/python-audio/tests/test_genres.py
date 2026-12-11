"""The six genres, and the measurements each one's claims rest on.

The failure this guards against is the one `reference_presets.py` documents in
its own header: eight hand-tuned genre presets shipped, and in the top two
bands all eight behaved identically because nobody counted the cells.  So the
tests here are mostly about PROVENANCE -- a genre may carry a number only if a
corpus produced it, and a genre with no corpus must say so by having no target
rather than quietly inheriting pop's.
"""
from __future__ import annotations

import pytest

from app.mastering.genre_corpus import (
    BAND_ORDER,
    CORPUS_FIXTURE_AGREEMENT,
    GENRE_CORPUS,
    ai_deviation,
    spread,
)
from app.mastering.genres import (
    DEFAULT_GENRE,
    GENRE_KEYS,
    GENRES,
    describe,
    is_legacy_style,
    legacy_migration_map,
    resolve_genre,
)
from app.mastering.multiband import BAND_DEFINITIONS
from app.mastering.reference_presets import REFERENCE_PRESETS

CHART = REFERENCE_PRESETS["streaming_safe"]["targetBands"]

# The genres with no corpus on either side -- stated here so a later change
# that gives one of them a target has to come past this list.
WITHOUT_CORPUS = ("jazz", "ambient")


# ── the corpus ─────────────────────────────────────────────────────────────

def test_the_six_genres_are_the_six_asked_for():
    assert GENRE_KEYS == ("pop", "kpop", "jpop", "jazz", "lofi", "ambient")
    assert DEFAULT_GENRE in GENRES


def test_every_corpus_band_is_a_real_band():
    for name, corpus in GENRE_CORPUS.items():
        for field in ("shapeP50", "shapeP10", "shapeP90"):
            unknown = set(corpus[field]) - set(BAND_DEFINITIONS)
            assert not unknown, f"{name}.{field} names non-bands: {unknown}"


def test_corpus_percentiles_are_ordered():
    # p10 above p90 would mean the summariser mixed them up, and every spread
    # and deviation derived from them would be backwards.
    for name, corpus in GENRE_CORPUS.items():
        for band in BAND_ORDER:
            lo = corpus["shapeP10"][band]
            mid = corpus["shapeP50"][band]
            hi = corpus["shapeP90"][band]
            assert lo <= mid <= hi, f"{name}.{band}: {lo} / {mid} / {hi}"


def test_the_corpus_records_what_it_measured():
    for name, corpus in GENRE_CORPUS.items():
        assert corpus["n"] >= 40, f"{name} has only {corpus['n']} tracks"
        assert corpus["what"], f"{name} does not say what it is"


def test_the_fixture_agreement_is_the_engines_own_measurement():
    # The corpus was measured by a copy of the engine's band maths running on
    # another machine, because the audio does not leave it.  The copy is only
    # worth anything if it agrees, so the fixture both machines measured is
    # recorded and re-measured here against the engine itself.
    from app.mastering.multiband import measure_band_profile
    import os
    import subprocess
    import tempfile

    from .conftest import ffmpeg_bin

    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "fixture.wav")
        subprocess.run(
            [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
             "-f", "lavfi", "-i", CORPUS_FIXTURE_AGREEMENT["fixture"],
             "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", path],
            check=True, capture_output=True,
        )
        measured = measure_band_profile(path)

    recorded = CORPUS_FIXTURE_AGREEMENT["bands"]
    assert measured, "the engine could not measure the fixture"
    for band, value in recorded.items():
        assert measured[band] == pytest.approx(value, abs=0.05), (
            f"{band}: the engine now measures {measured[band]:+.2f} where the "
            f"corpus run measured {value:+.2f}.  Every number in "
            "genre_corpus.py came from a copy that agreed with the engine on "
            "this fixture; if they no longer agree, the corpus needs "
            "re-measuring, not a wider tolerance."
        )


def test_the_measured_finding_that_drove_this():
    # AI pop sits above commercial masters in air.  This is the number behind
    # every air ceiling in genres.py; if it stops being true the ceilings
    # need re-arguing, not keeping.
    dev = ai_deviation("pop_ai")
    assert dev["air"] > 3.0, dev
    # ...and the other four bands are within a dB and a half, so air is the
    # finding rather than one column of a general offset.
    for band in ("low", "mid", "pres"):
        assert abs(dev[band]) < 1.5, dev


def test_lofi_is_measurably_a_different_genre():
    dev = ai_deviation("lofi_ai")
    assert dev["air"] < -10.0, dev
    assert dev["pres"] < -5.0, dev


def test_the_wide_bands_are_the_ones_left_out_of_targets():
    # `sub` on the chart and `air` on lofi are the two bands no single number
    # can speak for; both are absent from the targets that would use them.
    assert spread("commercial", "sub") > 20.0
    assert spread("lofi_ai", "air") > 20.0
    assert "sub" not in CHART
    assert "air" not in (GENRES["lofi"].band_target or {})
    # And they are wide RELATIVE to their own corpus, not just in absolute
    # terms -- which is the claim the exclusion rests on.
    others = [spread("lofi_ai", b) for b in BAND_ORDER if b != "air"]
    assert spread("lofi_ai", "air") > 2.0 * max(others)


def test_lofi_noise_floor_is_closer_than_commercial_in_the_low_end():
    # The measurement behind `protect_noise_floor`.
    lofi = GENRE_CORPUS["lofi_ai"]["noiseGapP50"]["sub"]
    commercial = GENRE_CORPUS["commercial"]["noiseGapP50"]["sub"]
    pop = GENRE_CORPUS["pop_ai"]["noiseGapP50"]["sub"]
    assert lofi < commercial - 5.0, (lofi, commercial)
    assert lofi < pop - 5.0, (lofi, pop)


def test_hf_flatness_does_not_support_a_lofi_hiss_detector():
    # Kept as a test because it is a NEGATIVE result that shapes the design:
    # lofi is low-passed, so above 10 kHz there is less there to be noise, and
    # its flatness reads LOWER than commercial rather than higher.  A
    # white-noise detector pointed above 10 kHz would find nothing in lofi,
    # which is why the lofi guard refuses to AMPLIFY noise instead of trying
    # to detect and remove it.
    assert (GENRE_CORPUS["lofi_ai"]["hfFlatness"]["p50"]
            < GENRE_CORPUS["commercial"]["hfFlatness"]["p50"])


# ── targets and their provenance ───────────────────────────────────────────

@pytest.mark.parametrize("key", GENRE_KEYS)
def test_every_genre_states_what_its_target_rests_on(key):
    genre = GENRES[key]
    assert genre.band_target_basis, f"{key} does not say where its target came from"
    if genre.band_target is None:
        assert "none" in genre.band_target_basis.lower()


@pytest.mark.parametrize("key", WITHOUT_CORPUS)
def test_a_genre_with_no_corpus_pushes_nothing(key):
    # Not "inherits pop's target".  Handing jazz a pop target is the lofi
    # mistake: measured, the chart target asks lofi for +8 dB of presence.
    assert GENRES[key].band_target is None, (
        f"{key} has no corpus but carries a band target"
    )


def test_a_genre_that_borrows_the_chart_says_so():
    for key in ("kpop", "jpop"):
        genre = GENRES[key]
        assert genre.band_target == GENRES["pop"].band_target
        assert "not separately measured" in genre.band_target_basis.lower(), (
            f"{key} carries pop's numbers without saying they are borrowed"
        )


def test_pop_targets_the_chart_itself_rather_than_a_copy_of_it():
    # Copying the medians into genres.py would give them a second home to
    # drift from; the preset that IS the chart medians is the single source.
    assert GENRES["pop"].band_target == {
        band: value for band, value in CHART.items() if band != "sub"
    }


def test_lofi_target_is_the_measured_lofi_shape_not_the_chart():
    lofi = GENRES["lofi"].band_target
    assert lofi is not None
    assert lofi != GENRES["pop"].band_target
    # Anchored at `mid`, so that band agrees with the chart and the genre's
    # character shows in the bands around it.
    assert lofi["mid"] == pytest.approx(CHART["mid"], abs=0.01)
    # ...and it asks for more low and much less presence, which is what the
    # corpus measured.
    assert lofi["low"] > CHART["low"] + 2.0, lofi
    assert lofi["pres"] < CHART["pres"] - 5.0, lofi


def test_every_target_band_is_a_real_band():
    for key, genre in GENRES.items():
        unknown = set(genre.band_target or {}) - set(BAND_DEFINITIONS)
        assert not unknown, f"{key} targets non-bands: {unknown}"


def test_the_genres_are_not_one_preset_wearing_six_labels():
    # The counting that was never done for the eight hand-tuned presets.
    distinct_targets = {
        tuple(sorted((genre.band_target or {}).items()))
        for genre in GENRES.values()
    }
    assert len(distinct_targets) >= 3, (
        f"only {len(distinct_targets)} distinct band targets across six genres"
    )
    guards = {
        (tuple(sorted(genre.band_boost_ceiling_db.items())),
         genre.protect_noise_floor, genre.codec_vocal_guard)
        for genre in GENRES.values()
    }
    assert len(guards) >= 3, f"only {len(guards)} distinct guard sets"


# ── guards ─────────────────────────────────────────────────────────────────

def test_the_genres_that_must_not_be_brightened_refuse_air_boosts():
    for key in ("jazz", "lofi", "ambient"):
        genre = GENRES[key]
        assert genre.forbids_air_boost(), f"{key} allows an air boost"
        assert genre.boost_ceiling("air") == 0.0, (
            f"{key} caps air at {genre.boost_ceiling('air')}, not 0.0 -- a "
            "non-zero ceiling still boosts cymbals, just less"
        )


def test_the_genres_whose_noise_lives_down_low_refuse_low_end_boosts():
    # The measurement is lofi's sub sitting 6.6 dB closer to its own noise
    # floor than commercial masters; the genre-level answer is not to boost
    # down there at all.
    for key in ("lofi", "ambient"):
        for band in ("sub", "low"):
            assert GENRES[key].boost_ceiling(band) == 0.0, (
                f"{key} still allows a {band} boost"
            )
    # Jazz's complaint was the top end, so its low end is left alone.
    assert GENRES["jazz"].boost_ceiling("low") is None


def test_a_genre_without_a_ceiling_for_a_band_says_None_not_zero():
    # None and 0.0 must not be confused: 0.0 refuses every boost, None allows
    # them.  A guard that read a missing key as 0.0 would silently stop pop
    # from ever being brightened.
    assert GENRES["pop"].boost_ceiling("air") is None
    assert GENRES["pop"].band_boost_ceiling_db == {}


def test_a_zero_ceiling_still_allows_a_cut():
    # The ask was "do not BOOST the hi-hat band", not "do not touch it".
    # 0.0 is a ceiling, so cuts pass; if this became a hard freeze, a harsh
    # AI top end could no longer be brought down.
    from app.mastering.genre_guards import apply_band_ceilings

    kept, refusals = apply_band_ceilings({"air": -2.5}, GENRES["jazz"])
    assert kept["air"] == pytest.approx(-2.5)
    assert refusals == []


def test_pop_family_carries_the_codec_guard_and_the_others_do_not():
    for key in ("pop", "kpop", "jpop"):
        assert GENRES[key].codec_vocal_guard, f"{key} has no codec guard"
    for key in ("jazz", "lofi", "ambient"):
        assert not GENRES[key].codec_vocal_guard, (
            f"{key} carries the vocal codec guard, which was asked for on the "
            "pop family"
        )


def test_the_noise_guard_is_on_the_genres_whose_noise_is_the_point():
    for key in ("lofi", "ambient"):
        assert GENRES[key].protect_noise_floor, f"{key} does not protect noise"
    for key in ("pop", "kpop", "jpop", "jazz"):
        assert not GENRES[key].protect_noise_floor


# ── migration off the old style names ──────────────────────────────────────

OLD_STYLES = ("natural", "balanced", "warm", "bright", "punch", "loud",
              "kpop_loud")


@pytest.mark.parametrize("old", OLD_STYLES)
def test_every_old_style_resolves_to_a_genre(old):
    # The user's saved projects and settings carry these names.  An unknown
    # style used to fall through to "balanced" independently in six tables,
    # so the mapping is explicit.
    assert old in legacy_migration_map(), f"{old} has nowhere to migrate to"
    assert is_legacy_style(old)
    assert resolve_genre(old).key == legacy_migration_map()[old]


def test_the_migration_map_covers_exactly_the_old_styles():
    assert set(legacy_migration_map()) == set(OLD_STYLES), (
        "the map must cover every shipped style and invent none"
    )


def test_no_old_style_name_is_also_a_genre_key():
    assert not set(OLD_STYLES) & set(GENRE_KEYS)


def test_a_genre_key_is_not_treated_as_legacy():
    for key in GENRE_KEYS:
        assert not is_legacy_style(key)
        assert resolve_genre(key).key == key


def test_an_unknown_name_falls_back_without_claiming_to_be_legacy():
    assert resolve_genre("nonsense").key == DEFAULT_GENRE
    assert not is_legacy_style("nonsense")
    assert resolve_genre(None).key == DEFAULT_GENRE
    assert not is_legacy_style(None)


def test_names_resolve_regardless_of_case_and_padding():
    assert resolve_genre("  KPOP ").key == "kpop"
    assert resolve_genre("KPop_Loud").key == "kpop"


def test_describe_names_the_guards_it_has():
    line = describe(GENRES["lofi"])
    assert "lofi" in line
    assert "noise floor" in line
    assert "air +0.0" in line
    assert "no band target" not in line
    assert "no band target" in describe(GENRES["jazz"])
