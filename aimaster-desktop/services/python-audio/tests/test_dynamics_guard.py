"""The compressor ratio ceiling, and the measurements it rests on.

`pipeline.py` has always said "Over-compression is forbidden — LRA must stay
above 4 LU" and has always only warned.  Two masters rendered from the app came
out at 1.8 and 2.4 LU.

The 4.0 LU floor is unreachable on those inputs and this file holds that fact
down with the sweep that produced it: with the compressor off entirely, a
2.5 LU jazz source still finishes at 2.4 LU.  So the rule here is a ceiling on
the LOSS, not a floor on the output, and the tests check it is applied where it
can be and reported where it cannot.
"""
from __future__ import annotations

import pytest

from app.mastering.dynamics import _STYLE_COMP, build_dynamics_filter
from app.mastering.dynamics_guard import (
    LRA_ALREADY_FLAT_LU,
    RANGE_SENSITIVE_GENRES,
    RATIO_DYNAMIC_GENRE,
    RATIO_PASSTHROUGH,
    apply_ratio_ceiling,
    compressor_ratio_ceiling,
    describe,
)
from app.mastering.genre_corpus import GENRE_CORPUS
from app.mastering.genres import GENRES


# ── the threshold ──────────────────────────────────────────────────────────

def test_the_flat_threshold_is_the_measured_commercial_p10():
    assert LRA_ALREADY_FLAT_LU == GENRE_CORPUS["commercial"]["lra"]["p10"]


def test_the_threshold_separates_the_two_measured_sources():
    # The sweep's two tracks: 2.5 LU (compressor cost 1.0 LU) and 3.2 LU
    # (cost 0.5).  The threshold has to put them on opposite sides, or it is
    # not separating "has range to glue" from "has none".
    assert 2.5 < LRA_ALREADY_FLAT_LU < 3.2


def test_the_threshold_is_below_the_commercial_median():
    # A threshold above the median would bypass the compressor on most
    # commercial-shaped material, which is not what it is for.
    assert LRA_ALREADY_FLAT_LU < GENRE_CORPUS["commercial"]["lra"]["p50"]


def test_the_passthrough_ratio_is_unity():
    # `acompressor` at ratio 1.0 passes the signal through.  Anything above it
    # still compresses, just less.
    assert RATIO_PASSTHROUGH == 1.0


# ── the decision ───────────────────────────────────────────────────────────

def test_a_flat_input_gets_the_compressor_held_at_unity():
    decision = compressor_ratio_ceiling(LRA_ALREADY_FLAT_LU - 0.5, "pop")
    assert decision.applies
    assert decision.ratio_ceiling == RATIO_PASSTHROUGH
    assert "no range to glue" in decision.reason


def test_an_input_with_range_is_left_alone():
    decision = compressor_ratio_ceiling(LRA_ALREADY_FLAT_LU + 2.0, "pop")
    assert not decision.applies
    assert decision.ratio_ceiling is None
    assert decision.reason


@pytest.mark.parametrize("key", sorted(RANGE_SENSITIVE_GENRES))
def test_a_range_sensitive_genre_is_held_gently_even_with_room(key):
    decision = compressor_ratio_ceiling(8.0, key)
    assert decision.applies
    assert decision.ratio_ceiling == RATIO_DYNAMIC_GENRE


def test_flatness_beats_the_genre_rule_when_both_apply():
    # A flat jazz input gets unity, not the genre's 1.3: the stricter of the
    # two is the one that preserves range.
    decision = compressor_ratio_ceiling(1.0, "jazz")
    assert decision.ratio_ceiling == RATIO_PASSTHROUGH
    assert decision.ratio_ceiling < RATIO_DYNAMIC_GENRE


@pytest.mark.parametrize("missing", [None, 0.0, -1.0])
def test_an_unmeasured_lra_applies_no_ceiling_on_its_own(missing):
    # Guessing that an unmeasured track is flat would disable the compressor on
    # every file whose loudness measurement failed.
    #
    # And an LRA of exactly 0.0 is safe to treat this way for the thing the
    # guard protects: if there is no range, the compressor cannot take any.
    # Measured on the repo's stationary fixture, every ratio from 1.0 to 2.5
    # left it at 0.0 LU.
    decision = compressor_ratio_ceiling(missing, "pop")
    assert not decision.applies
    assert decision.input_lra is None


def test_an_unmeasured_lra_still_lets_the_genre_rule_apply():
    decision = compressor_ratio_ceiling(None, "jazz")
    assert decision.applies
    assert decision.ratio_ceiling == RATIO_DYNAMIC_GENRE


def test_the_genre_name_is_read_loosely():
    assert compressor_ratio_ceiling(8.0, " JAZZ ").applies


def test_every_range_sensitive_genre_is_a_real_genre():
    assert RANGE_SENSITIVE_GENRES <= set(GENRES)


def test_the_report_carries_the_numbers():
    decision = compressor_ratio_ceiling(2.0, "pop")
    report = decision.report()
    assert report["ratioCeiling"] == RATIO_PASSTHROUGH
    assert report["inputLra"] == pytest.approx(2.0)
    assert report["flatBelowLu"] == LRA_ALREADY_FLAT_LU
    assert report["reason"]


# ── applying it ────────────────────────────────────────────────────────────

def test_the_ceiling_lowers_a_harder_ratio_and_says_what_it_changed():
    params = {"ratio": 2.2, "threshold": -14}
    out, original = apply_ratio_ceiling(params, compressor_ratio_ceiling(1.0, "pop"))
    assert out["ratio"] == RATIO_PASSTHROUGH
    assert original == pytest.approx(2.2)
    assert out["threshold"] == -14, "the ceiling touched something else"


def test_the_ceiling_never_raises_a_gentler_ratio():
    params = {"ratio": 1.1}
    out, original = apply_ratio_ceiling(params, compressor_ratio_ceiling(8.0, "jazz"))
    assert out["ratio"] == pytest.approx(1.1)
    assert original is None


def test_no_decision_leaves_the_params_untouched():
    params = {"ratio": 2.0}
    out, original = apply_ratio_ceiling(params, compressor_ratio_ceiling(8.0, "pop"))
    assert out == params
    assert original is None


def test_apply_does_not_mutate_its_input():
    params = {"ratio": 2.2}
    apply_ratio_ceiling(params, compressor_ratio_ceiling(1.0, "pop"))
    assert params["ratio"] == pytest.approx(2.2)


def test_describe_names_the_change_or_says_there_was_none():
    decision = compressor_ratio_ceiling(1.0, "pop")
    assert "2.20" in describe(decision, 2.2)
    assert "1.00" in describe(decision, 2.2)
    assert "unchanged" in describe(decision, None)


# ── the filter the engine actually renders ─────────────────────────────────

def test_the_rendered_compressor_carries_the_lowered_ratio():
    # The decision is worthless if it does not reach ffmpeg.
    shipped = build_dynamics_filter("balanced", -3.0)
    held = build_dynamics_filter("balanced", -3.0, ratio_ceiling=1.0)
    assert "acompressor" in shipped
    assert f"ratio={_STYLE_COMP['balanced']['ratio']}" in shipped
    assert "ratio=1.0" in held, held
    assert shipped != held


def test_no_ceiling_renders_exactly_what_shipped():
    assert (build_dynamics_filter("balanced", -3.0)
            == build_dynamics_filter("balanced", -3.0, ratio_ceiling=None))


def test_a_ceiling_above_the_styles_ratio_changes_nothing():
    assert (build_dynamics_filter("natural", -3.0)
            == build_dynamics_filter("natural", -3.0, ratio_ceiling=9.0))


@pytest.mark.parametrize("style", sorted(_STYLE_COMP))
def test_every_style_can_be_held_to_unity(style):
    held = build_dynamics_filter(style, -3.0, ratio_ceiling=1.0)
    if "acompressor" in held:
        assert "ratio=1.0" in held, (style, held)


# ── the genre has to reach the guard ───────────────────────────────────────

def test_master_hands_the_genre_to_the_dynamics_guard(tmp_path, monkeypatch):
    """The decision function being right is not enough.

    The guard reads `genre_key`, and if `master_file` never sets it, jazz and
    ambient quietly get the full ratio while every unit test above still
    passes.  That is the third time this shape of defect has come up in this
    engine, so it gets a test at the boundary rather than an assumption.
    """
    import subprocess

    import app.mastering.mastering as mastering_mod
    import app.mastering.pipeline as pipeline_mod

    from .conftest import ffmpeg_bin

    src = str(tmp_path / "src.wav")
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
         "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", src],
        check=True, capture_output=True,
    )

    seen: dict = {}

    def spy(input_path, output_path, **kwargs):
        seen.update(kwargs)
        return {"outputPath": output_path, "warnings": []}

    monkeypatch.setattr(mastering_mod, "run_pipeline", spy)
    mastering_mod.master_file(
        {"input_path": src, "output_path": str(tmp_path / "out.wav"),
         "style": "jazz", "target_lufs": -12.0},
        "guard", lambda *a: None,
    )
    assert seen.get("genre_key") == "jazz", (
        f"the pipeline was handed genre_key={seen.get('genre_key')!r}; the "
        "dynamics guard reads it, and without it jazz gets the full ratio"
    )
    # ...and the pipeline turns that into a real ceiling.
    decision = compressor_ratio_ceiling(None, seen["genre_key"])
    assert decision.applies
    assert decision.ratio_ceiling == RATIO_DYNAMIC_GENRE


def test_the_pipeline_signature_accepts_the_genre():
    import inspect

    import app.mastering.pipeline as pipeline_mod

    params = inspect.signature(pipeline_mod.run_pipeline).parameters
    assert "genre_key" in params
    assert params["genre_key"].default == ""
