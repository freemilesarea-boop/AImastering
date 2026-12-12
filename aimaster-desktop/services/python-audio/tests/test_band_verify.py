"""Checking the finished master, and correcting it where the dynamics moved it.

The band solver makes the EQ layer deliver its ask and says plainly that it
cannot see past the EQ.  Measured on a real track, stage by stage, with every
parameter copied from the app's own log and the last stage landing on the
shipped master to within 0.04 dB:

    asked air +1.12 -> EQ layer delivered +1.20, shipped master delivered +2.83

    the compressor contributed +1.26
    loudnorm contributed        +0.67
    everything else            <=0.04 each

So the master is measured and corrected in the correction pass, which already
re-renders the finished file.  These tests hold down the frame the comparison
is made in, the threshold, and -- the part that has now been the blind spot
twice -- whether the correction reaches the renderer at all.
"""
from __future__ import annotations

import subprocess

import pytest

from app.mastering.band_verify import (
    CORRECTION_TRIGGER_DB,
    BandVerdict,
    describe,
    verify_band_delivery,
)
from app.mastering.band_match_solver import CONVERGED_DB
from app.mastering.multiband import BAND_DEFINITIONS

from .conftest import ffmpeg_bin

ASK = {"low": -1.22, "mid": 1.68, "pres": 2.5, "air": 1.12}


# ── the threshold ──────────────────────────────────────────────────────────

def test_the_trigger_is_above_the_solvers_own_noise_floor():
    # The solver's repeated measurements of one chain agreed to about 0.3 dB
    # (rounds 3-5 sat at 0.30 / 0.28 / 0.29).  A correction smaller than that
    # cannot be told from noise.
    assert CORRECTION_TRIGGER_DB > CONVERGED_DB
    assert CORRECTION_TRIGGER_DB == pytest.approx(2.0 * CONVERGED_DB)


def test_the_trigger_separates_the_measured_case():
    # On the track this exists for: air was 1.71 dB out, the other three bands
    # within 0.34.  The threshold has to sit between.
    assert 0.34 < CORRECTION_TRIGGER_DB < 1.71


# ── the verdict ────────────────────────────────────────────────────────────

def test_only_the_bands_that_are_out_get_corrected():
    verdict = BandVerdict(
        asked=dict(ASK),
        delivered={"low": -1.05, "mid": 1.88, "pres": 2.51, "air": 2.83},
        residual={"low": -0.17, "mid": -0.20, "pres": -0.01, "air": -1.71},
        measured=True,
    )
    assert verdict.needs_correction
    assert set(verdict.correction_ask()) == {"air"}
    assert verdict.correction_ask()["air"] == pytest.approx(-1.71)
    assert verdict.worst_residual == pytest.approx(1.71)


def test_a_master_within_tolerance_asks_for_nothing():
    verdict = BandVerdict(
        asked=dict(ASK), delivered=dict(ASK),
        residual={k: 0.1 for k in ASK}, measured=True,
    )
    assert not verdict.needs_correction
    assert verdict.correction_ask() == {}


def test_an_unmeasured_verdict_never_triggers_a_correction():
    # A failed probe must cost the correction, not the master.
    verdict = BandVerdict(asked=dict(ASK), residual={"air": 9.0}, measured=False)
    assert not verdict.needs_correction


def test_the_residual_sign_asks_for_the_move_that_closes_the_gap():
    # asked +1.12, delivered +2.83 -> the band is 1.71 too HOT, so the
    # correction must be a CUT.  A sign error here would make it worse by
    # exactly twice the error.
    verdict = BandVerdict(
        asked={"air": 1.12}, delivered={"air": 2.83},
        residual={"air": 1.12 - 2.83}, measured=True,
    )
    assert verdict.correction_ask()["air"] < 0.0


def test_the_report_round_trips():
    verdict = BandVerdict(
        asked=dict(ASK), delivered=dict(ASK),
        residual={k: 0.0 for k in ASK}, measured=True,
    )
    report = verdict.report()
    assert set(report["asked"]) == set(ASK)
    assert report["triggerDb"] == CORRECTION_TRIGGER_DB
    assert report["needsCorrection"] is False


def test_describe_says_which_bands_it_will_correct():
    verdict = BandVerdict(
        asked={"air": 1.12}, delivered={"air": 2.83},
        residual={"air": -1.71}, measured=True,
    )
    assert "air" in describe(verdict)
    assert "correcting" in describe(verdict)
    assert "not measured" in describe(BandVerdict(reason="probe refused"))


# ── the measurement ────────────────────────────────────────────────────────

@pytest.fixture(scope="module")
def pair(tmp_path_factory) -> tuple[str, str]:
    """A source and a copy of it with one band deliberately moved."""
    out = tmp_path_factory.mktemp("bandverify")
    src = str(out / "src.wav")
    moved = str(out / "moved.wav")
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "anoisesrc=color=pink:seed=5:duration=20",
         "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", src],
        check=True, capture_output=True,
    )
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error", "-i", src,
         "-af", "highshelf=f=9000:g=+6.0", "-acodec", "pcm_s24le", moved],
        check=True, capture_output=True,
    )
    return src, moved


def test_it_measures_the_band_that_moved(pair):
    src, moved = pair
    # At least two bands, because with one the level offset IS that band's
    # change -- see `test_one_band_cannot_be_verified`.
    verdict = verify_band_delivery(src, moved, {"air": 0.0, "mid": 0.0})
    assert verdict.measured, verdict.reason
    assert verdict.delivered["air"] > 2.0, verdict.report()
    # Asked for nothing and got a boost, so the residual asks for a cut.
    assert verdict.correction_ask()["air"] < 0.0


def test_an_unmoved_master_reads_as_delivering_nothing(pair):
    src, _moved = pair
    verdict = verify_band_delivery(src, src, {k: 0.0 for k in BAND_DEFINITIONS})
    assert verdict.measured
    for band, value in verdict.delivered.items():
        assert abs(value) < 0.05, (band, value)
    assert not verdict.needs_correction


def test_a_pure_gain_change_is_not_a_band_change(pair):
    # The whole point of removing the level offset: a master is louder than its
    # source, and that must not read as every band having moved.
    src, _moved = pair
    louder = src.replace(".wav", "-louder.wav")
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error", "-i", src,
         "-af", "volume=+5dB", "-acodec", "pcm_s24le", louder],
        check=True, capture_output=True,
    )
    verdict = verify_band_delivery(src, louder, {k: 0.0 for k in BAND_DEFINITIONS})
    assert verdict.measured
    assert verdict.level_offset_db == pytest.approx(5.0, abs=0.2)
    for band, value in verdict.delivered.items():
        assert abs(value) < 0.1, (band, value)


def test_the_frame_is_the_asked_bands_not_all_five(pair):
    # Measured on the real pair, the offset over four bands was 1.31 dB and
    # over five 1.15 -- so the frame changes every number.  The matcher's ask
    # was derived in the four-band frame, so the check has to use it too.
    src, moved = pair
    four = verify_band_delivery(src, moved, {k: 0.0 for k in
                                             ("low", "mid", "pres", "air")})
    five = verify_band_delivery(src, moved, {k: 0.0 for k in BAND_DEFINITIONS})
    assert four.measured and five.measured
    assert four.level_offset_db != pytest.approx(five.level_offset_db, abs=0.01)


def test_one_band_cannot_be_verified_and_says_so(pair):
    # Not "reports 0.00".  Measured: the +6 dB air master verified against a
    # lone `air` ask read as air delivered +0.00, because the offset over one
    # band is that band's own change.  A guard that can never fire has to say
    # it cannot, or it looks like a guard that found nothing wrong.
    src, moved = pair
    verdict = verify_band_delivery(src, moved, {"air": 0.0})
    assert not verdict.measured
    assert "one band" in verdict.reason or "1 band" in verdict.reason
    assert not verdict.needs_correction


def test_a_missing_file_is_not_measured(pair):
    src, _moved = pair
    verdict = verify_band_delivery(src, "/nonexistent.wav", {"air": 0.0})
    assert not verdict.measured
    assert verdict.reason


def test_nothing_asked_is_not_measured(pair):
    src, moved = pair
    assert not verify_band_delivery(src, moved, {}).measured
    assert not verify_band_delivery(src, moved, {"not_a_band": 1.0}).measured


# ── the part that was the blind spot ───────────────────────────────────────

def test_the_correction_reaches_the_renderer(tmp_path, monkeypatch):
    """Spying on the verdict is not enough: the chain has to be rendered.

    Twice now a correction has been computed and then dropped -- the band
    solver's chain could be discarded with every test green, and the genre's
    air ceiling could be dropped between `run_pipeline` and the EQ builder the
    same way.  So this reads the filter chain handed to the correction render.
    """
    import app.mastering.mastering as mastering_mod
    import app.mastering.pipeline as pipeline_mod

    src = str(tmp_path / "src.wav")
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "anoisesrc=color=pink:seed=9:duration=12",
         "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", src],
        check=True, capture_output=True,
    )

    # Force a verdict that demands a correction, so the test does not depend
    # on a fixture happening to reproduce the dynamics' tilt.
    forced = BandVerdict(
        asked={"air": 0.0}, delivered={"air": 3.0},
        residual={"air": -3.0}, measured=True,
    )
    monkeypatch.setattr(
        pipeline_mod, "verify_band_delivery", lambda *a, **k: forced,
    )

    seen: list[str] = []
    real_apply = pipeline_mod.apply_filter_chain

    def spy(input_path, output_path, chain, *args, **kwargs):
        seen.append(chain)
        return real_apply(input_path, output_path, chain, *args, **kwargs)

    monkeypatch.setattr(pipeline_mod, "apply_filter_chain", spy)

    mastering_mod.master_file(
        {"input_path": src, "output_path": str(tmp_path / "out.wav"),
         "style": "pop", "target_lufs": -12.0, "bit_depth": 24,
         "generate_waveforms": False},
        "verify", lambda *a: None,
    )

    corrections = [c for c in seen if "alimiter" in c]
    assert corrections, f"the correction pass never rendered: {seen}"
    assert any("highshelf" in c or "equalizer" in c for c in corrections), (
        "the correction pass rendered without the band correction:\n  "
        + "\n  ".join(corrections)
    )


def test_the_correction_measurably_closes_the_gap(tmp_path):
    """The whole claim, end to end, on a file this suite renders itself.

    Measured here with the correction off and on, same input, same target:

        band            ask    off      on
        low           +2.50   +3.08   +2.80
        mid           +0.75   -0.05   +0.30
        pres          -2.50   -3.21   -2.95
        air           -2.50   -2.20   -2.51
        worst residual         0.80    0.45

    Every band moved toward its ask, so this is not one band improving at
    another's expense.  The numbers above are this fixture's; the assertion is
    the relation, because a tolerance tied to them would fail on a different
    ffmpeg build rather than on a regression.
    """
    import subprocess

    import app.mastering.mastering as mastering_mod
    import app.mastering.pipeline as pipeline_mod
    from app.mastering.default_band_match import band_match_chain
    from app.mastering.genres import GENRES

    src = str(tmp_path / "pink.wav")
    subprocess.run(
        [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "anoisesrc=color=pink:seed=3:duration=30",
         "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", src],
        check=True, capture_output=True,
    )
    ask = band_match_chain(src, genre=GENRES["pop"])["corrections"]
    assert len(ask) >= 2, ask

    def master(tag: str, verify: bool) -> BandVerdict:
        out = str(tmp_path / f"{tag}.wav")
        real = pipeline_mod.verify_band_delivery
        if not verify:
            pipeline_mod.verify_band_delivery = (
                lambda *a, **k: BandVerdict(reason="disabled for the A/B")
            )
        try:
            mastering_mod.master_file(
                {"input_path": src, "output_path": out, "style": "pop",
                 "target_lufs": -12.0, "bit_depth": 24,
                 "generate_waveforms": False},
                tag, lambda *a: None,
            )
        finally:
            pipeline_mod.verify_band_delivery = real
        return verify_band_delivery(src, out, ask)

    off = master("off", verify=False)
    on = master("on", verify=True)
    assert off.measured and on.measured

    assert on.worst_residual < off.worst_residual, (
        f"the correction did not help: {off.worst_residual:.2f} dB without it, "
        f"{on.worst_residual:.2f} dB with it"
    )
    for band in ask:
        assert abs(on.residual[band]) <= abs(off.residual[band]) + 0.1, (
            f"{band} got worse: {off.residual[band]:+.2f} → "
            f"{on.residual[band]:+.2f}"
        )
