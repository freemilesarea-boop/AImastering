"""Whether the genre actually reaches the audio.

A registry and a guard module that nothing calls change nothing.  That is not
hypothetical here: `kpop` was passed straight into the engine's style tables,
every one of which falls back to `balanced` for a name it does not have, and
SILENTLY -- so pop and kpop produced the same five band deltas to the last
0.01 dB until they were measured side by side.  The same shape of defect as the
band work that lived on a method the app never called, and as the band solver
whose chain could be discarded with every test still green.

So these tests catch the genre where it reaches the renderer: the filter chain,
the band target, and the DSP tables' keys.
"""
from __future__ import annotations

import pytest

from app.mastering import mastering as mastering_mod
from app.mastering.default_band_match import band_match_chain
from app.mastering.dynamics import _STYLE_COMP
from app.mastering.eq import _STYLE_OVERLAYS, _build_base_eq
from app.mastering.genres import GENRE_KEYS, GENRES, resolve_genre


# ── the base EQ's air shelf ────────────────────────────────────────────────

def test_the_air_shelf_is_on_every_master_by_default():
    # The thing being capped.  `_adaptive_air_boost` has a 2.0 dB floor, so
    # this shelf goes on regardless of how bright the input already is -- and
    # AI pop measures +4.43 dB above commercial masters in that band before it
    # is added.
    filters, moves = _build_base_eq(-15.0, -22.0)
    assert any("highshelf=f=12000" in f for f in filters), filters
    assert any(m.freq_hz == 12000 and m.gain_db > 0 for m in moves)


def test_a_zero_ceiling_removes_the_shelf_rather_than_zeroing_it():
    # `g=+0.0` is a filter ffmpeg still runs, and it would appear in the chain
    # and in the report as an air move that was applied.
    filters, moves = _build_base_eq(-15.0, -22.0, air_boost_ceiling_db=0.0)
    assert not any("highshelf=f=12000" in f for f in filters), filters
    assert not any(m.freq_hz == 12000 for m in moves)


def test_a_ceiling_only_lowers_the_shelf_never_raises_it():
    _f, capped = _build_base_eq(-15.0, -22.0, air_boost_ceiling_db=1.0)
    _f, uncapped = _build_base_eq(-15.0, -22.0)
    capped_gain = next(m.gain_db for m in capped if m.freq_hz == 12000)
    plain_gain = next(m.gain_db for m in uncapped if m.freq_hz == 12000)
    assert capped_gain == pytest.approx(1.0)
    assert capped_gain < plain_gain
    # A ceiling far above the adaptive value must not become a boost.
    _f, generous = _build_base_eq(-15.0, -22.0, air_boost_ceiling_db=9.0)
    assert next(m.gain_db for m in generous if m.freq_hz == 12000) == (
        pytest.approx(plain_gain)
    )


def test_the_shelf_is_untouched_when_no_ceiling_is_given():
    # Every genre without an air ceiling must render exactly as it shipped.
    plain = _build_base_eq(-15.0, -22.0)
    passed_none = _build_base_eq(-15.0, -22.0, air_boost_ceiling_db=None)
    assert plain[0] == passed_none[0]


# ── the DSP tables' keys ───────────────────────────────────────────────────

@pytest.mark.parametrize("key", GENRE_KEYS)
def test_every_genre_names_a_dsp_character_the_tables_actually_have(key):
    # The fallback in these tables is silent.  A genre naming a character that
    # is not there would sound like `balanced` and say nothing about it.
    character = GENRES[key].dsp_character
    assert character in _STYLE_OVERLAYS, (
        f"{key} asks for EQ character '{character}', which eq.py does not have"
    )
    assert character in _STYLE_COMP, (
        f"{key} asks for compressor '{character}', which dynamics.py lacks"
    )


def test_the_genres_do_not_all_collapse_onto_one_character():
    characters = {GENRES[k].dsp_character for k in GENRE_KEYS}
    assert len(characters) >= 3, (
        f"six genres share only {len(characters)} DSP characters: {characters}"
    )


def test_kpop_keeps_the_loud_character_rather_than_falling_back():
    # The measured bug: `kpop` reached `_STYLE_OVERLAYS.get("kpop", ...)`,
    # which has no such key, so it rendered as `balanced` -- identical to pop.
    assert GENRES["kpop"].dsp_character == "kpop_loud"
    assert "kpop" not in _STYLE_OVERLAYS, (
        "if the tables ever learn the genre names, this translation should go "
        "away rather than sit on top of them"
    )


# ── the band target ────────────────────────────────────────────────────────

@pytest.fixture(scope="module")
def pink(tmp_path_factory) -> str:
    import subprocess

    from .conftest import ffmpeg_bin

    path = tmp_path_factory.mktemp("genrewire") / "pink.wav"
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "anoisesrc=color=pink:seed=3:duration=20",
         "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", str(path)],
        check=True, capture_output=True,
    )
    return str(path)


def test_a_genre_with_no_target_shapes_nothing_and_says_why(pink):
    for key in ("jazz", "ambient"):
        decision = band_match_chain(pink, genre=GENRES[key])
        assert decision["filter"] == "", key
        assert decision["corrections"] == {}, key
        assert decision["preset"] == key
        # The reason has to carry the basis, not just "no target": that
        # sentence is the whole argument for leaving the genre alone.
        assert "corpus exists" in decision["reason"].lower(), (
            decision["reason"]
        )


def test_a_genre_with_a_target_shapes_toward_it(pink):
    decision = band_match_chain(pink, genre=GENRES["pop"])
    assert decision["preset"] == "pop"
    assert decision["corrections"], decision["reason"]


def test_lofi_and_pop_ask_for_different_things_on_the_same_file(pink):
    pop = band_match_chain(pink, genre=GENRES["pop"])["corrections"]
    lofi = band_match_chain(pink, genre=GENRES["lofi"])["corrections"]
    assert pop and lofi
    assert pop != lofi, (
        "the two measured targets produced the same ask, so one of them is "
        "not being used"
    )
    # The directional claim belongs on the TARGETS, not on these asks: on this
    # fixture both presence asks land on the +-2.5 dB clamp, so comparing them
    # would read as "the same" while the targets differ by 6.47 dB.
    pop_target = GENRES["pop"].band_target
    lofi_target = GENRES["lofi"].band_target
    assert lofi_target["pres"] < pop_target["pres"] - 5.0
    assert lofi_target["low"] > pop_target["low"] + 2.0


def test_an_explicit_preset_still_wins_over_the_genre(pink):
    # A caller that names a preset knows what it wants; the genre is the
    # default, not an override.
    decision = band_match_chain(pink, preset_name="jazz_natural")
    assert decision["preset"] == "jazz_natural"


def test_the_guard_report_travels_with_the_decision(pink):
    # A guard that refuses silently is indistinguishable from one that is not
    # running.
    decision = band_match_chain(pink, genre=GENRES["lofi"])
    assert decision["guards"] is not None
    assert "refusals" in decision["guards"]
    for refusal in decision["guards"]["refusals"]:
        assert refusal["guard"]
        assert refusal["reason"]
        assert refusal["askedDb"] != refusal["allowedDb"]


def test_a_guarded_band_is_absent_from_the_chain_not_merely_reduced(pink):
    # lofi holds sub, low and air at 0.0, and the chain builder skips a move
    # under 0.3 dB -- so those bands must not appear as filters at all.
    decision = band_match_chain(pink, genre=GENRES["lofi"])
    for applied in decision["applied"]:
        if applied["band"] in ("sub", "low", "air"):
            assert applied["appliedDb"] <= 0.0, applied


def test_the_preset_path_is_unchanged_by_the_genre_parameter(pink):
    # Every existing caller passes no genre.  Its behaviour must be identical.
    before = band_match_chain(pink)
    after = band_match_chain(pink, genre=None)
    assert before["filter"] == after["filter"]
    assert before["preset"] == after["preset"] == "streaming_safe"
    assert before["guards"] is None


# ── the whole path ─────────────────────────────────────────────────────────

def test_master_translates_the_genre_before_the_engine_sees_it(pink, monkeypatch):
    seen: dict = {}

    def spy(input_path, output_path, **kwargs):
        seen.update(kwargs)
        return {"outputPath": output_path, "warnings": []}

    monkeypatch.setattr(mastering_mod, "run_pipeline", spy)
    mastering_mod.master_file(
        {"input_path": pink, "output_path": pink + "-out.wav",
         "style": "kpop", "target_lufs": -12.0},
        "wiring", lambda *a: None,
    )
    assert seen, "master_file never reached the pipeline"
    assert seen["style"] == "kpop_loud", (
        f"the engine was handed style={seen['style']!r}; the style tables fall "
        "back to 'balanced' silently, so a genre name reaching them makes "
        "every genre sound the same"
    )


@pytest.mark.parametrize("key", ("jazz", "lofi", "ambient"))
def test_master_hands_the_air_ceiling_to_the_renderer(pink, monkeypatch, key):
    seen: dict = {}

    def spy(input_path, output_path, **kwargs):
        seen.update(kwargs)
        return {"outputPath": output_path, "warnings": []}

    monkeypatch.setattr(mastering_mod, "run_pipeline", spy)
    mastering_mod.master_file(
        {"input_path": pink, "output_path": pink + "-out.wav",
         "style": key, "target_lufs": -12.0},
        "wiring", lambda *a: None,
    )
    assert seen.get("air_boost_ceiling_db") == 0.0, (
        f"{key} refuses air boosts in the registry but the renderer was not "
        f"told: {seen.get('air_boost_ceiling_db')!r}"
    )


def test_master_leaves_the_shelf_alone_for_genres_without_a_ceiling(
    pink, monkeypatch
):
    seen: dict = {}

    def spy(input_path, output_path, **kwargs):
        seen.update(kwargs)
        return {"outputPath": output_path, "warnings": []}

    monkeypatch.setattr(mastering_mod, "run_pipeline", spy)
    mastering_mod.master_file(
        {"input_path": pink, "output_path": pink + "-out.wav",
         "style": "pop", "target_lufs": -12.0},
        "wiring", lambda *a: None,
    )
    assert "air_boost_ceiling_db" not in seen, (
        "pop was given a ceiling it does not ask for, which would change how "
        "every pop master sounds"
    )


@pytest.mark.parametrize("old", ("balanced", "warm", "bright", "kpop_loud"))
def test_an_old_style_name_still_masters(pink, monkeypatch, old):
    # The user's saved projects carry these.  They must resolve, not fail.
    seen: dict = {}

    def spy(input_path, output_path, **kwargs):
        seen.update(kwargs)
        return {"outputPath": output_path, "warnings": []}

    monkeypatch.setattr(mastering_mod, "run_pipeline", spy)
    mastering_mod.master_file(
        {"input_path": pink, "output_path": pink + "-out.wav",
         "style": old, "target_lufs": -12.0},
        "wiring", lambda *a: None,
    )
    assert seen["style"] == resolve_genre(old).dsp_character


def test_the_ceiling_reaches_the_rendered_chain_not_just_the_pipeline_call():
    """Spying on `run_pipeline`'s kwargs is not enough.

    Deleting the line that forwards `air_boost_ceiling_db` from `run_pipeline`
    into `_build_filter_chain` left all 28 other tests in this file green: the
    kwarg arrived and was then dropped on the floor.  So the chain that
    actually reaches loudnorm is read instead -- the same place the band
    solver's chain had to be caught.
    """
    import subprocess
    import tempfile

    import app.mastering.pipeline as pipeline_mod

    from .conftest import ffmpeg_bin

    with tempfile.TemporaryDirectory() as tmp:
        src = f"{tmp}/pink.wav"
        subprocess.run(
            [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
             "-f", "lavfi", "-i", "anoisesrc=color=pink:seed=11:duration=12",
             "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", src],
            check=True, capture_output=True,
        )

        real_pass1 = pipeline_mod.loudnorm_pass1
        rendered: list[str] = []

        def pass1_spy(*args, **kwargs):
            pre = kwargs.get("pre_filter", args[4] if len(args) > 4 else "")
            if pre:
                rendered.append(pre)
            return real_pass1(*args, **kwargs)

        pipeline_mod.loudnorm_pass1 = pass1_spy
        try:
            chains: dict[str, list[str]] = {}
            for key in ("pop", "jazz"):
                rendered.clear()
                mastering_mod.master_file(
                    {"input_path": src, "output_path": f"{tmp}/{key}.wav",
                     "style": key, "target_lufs": -12.0, "bit_depth": 24,
                     "generate_waveforms": False},
                    "ceiling", lambda *a: None,
                )
                chains[key] = list(rendered)
        finally:
            pipeline_mod.loudnorm_pass1 = real_pass1

    assert chains["pop"], "pop never rendered"
    assert chains["jazz"], "jazz never rendered"
    assert any("highshelf=f=12000" in c for c in chains["pop"]), (
        "the air shelf is gone from pop too, so this test is no longer "
        "measuring the ceiling"
    )
    assert not any("highshelf=f=12000" in c for c in chains["jazz"]), (
        "jazz refuses air boosts, but the 12 kHz shelf still reached the "
        f"renderer: {chains['jazz']}"
    )
