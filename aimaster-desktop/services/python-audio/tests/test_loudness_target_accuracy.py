"""The master has to land on the loudness it was asked for.

A request for -11.4 LUFS shipped at -9.4.  The engine noticed -- it emitted
LUFS_DEVIATION saying exactly that -- and then shipped it anyway, which is why
this needed a test rather than a warning.

The cause was ffmpeg's `alimiter`.  Its `level` (auto level) parameter defaults
to TRUE, and it adds back exactly the headroom the ceiling creates: measured
-20*log10(limit) dB, to 0.00 dB at limits of -0.5, -1.0, -2.0, -2.3 and -3.0
dBTP.  The correction pass computed a gain to land on the target and then ran a
stage that undid it.  Tightening the true-peak ceiling made it WORSE -- 1.0 dB
of error at a -1.0 dBTP ceiling, 2.0 dB at -2.0 -- so tying the ceiling to the
target loudness doubled this without anyone measuring an output.

The soft clipper, the other suspect, measured +0.00 LU on its own at both
ceilings.  It was the limiter.

Two levels of test, because either alone can pass while the product is broken:
the model (what auto level does), and the product (where a render lands).
"""
from __future__ import annotations

import math
import re
import subprocess
from pathlib import Path

import pytest

from tests.conftest import ffmpeg_bin           # type: ignore[attr-defined]

from app.mastering.pipeline import ALIMITER_ISP_MARGIN_DB, soft_clipper_filter

ENGINE_ROOT = Path(__file__).resolve().parents[1]
TOLERANCE_LU = 0.6      # what a listener will not notice; the bug was 2.0


def _integrated_lufs(path: str) -> float:
    r = subprocess.run(
        [ffmpeg_bin(), "-hide_banner", "-i", str(path), "-af",
         "loudnorm=I=-14:TP=-1:print_format=json", "-f", "null", "-"],
        capture_output=True, text=True, timeout=300)
    m = re.search(r'"input_i"\s*:\s*"(-?[\d.]+)"', r.stderr)
    assert m, f"could not measure {path}"
    return float(m.group(1))


def _apply(src: str, af: str, dst: Path) -> float:
    subprocess.run(
        [ffmpeg_bin(), "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
         "-af", af, "-ar", "44100", "-c:a", "pcm_s24le", str(dst)],
        check=True, capture_output=True, timeout=300)
    return _integrated_lufs(str(dst))


def _alimiter(limit_dbtp: float, *, auto_level: bool) -> str:
    lim = 10.0 ** (limit_dbtp / 20.0)
    s = (f"alimiter=level_in=1.0:level_out=1:limit={lim:.6f}"
         f":attack=5.0:release=120.0:asc=1")
    return s if auto_level else s + ":level=disabled"


# ── the model: what auto level actually does ───────────────────────────────

@pytest.mark.parametrize("limit_dbtp", [-0.5, -1.0, -2.0, -2.3, -3.0])
def test_auto_level_adds_back_exactly_the_ceilings_headroom(
        pink_noise_wav, tmp_path, limit_dbtp):
    base = _integrated_lufs(pink_noise_wav)
    got = _apply(pink_noise_wav, _alimiter(limit_dbtp, auto_level=True),
                 tmp_path / f"on{limit_dbtp}.wav")
    predicted = -20.0 * math.log10(10.0 ** (limit_dbtp / 20.0))
    assert got - base == pytest.approx(predicted, abs=0.15), (
        f"auto level moved {got - base:+.2f} LU, model says {predicted:+.2f}")


@pytest.mark.parametrize("limit_dbtp", [-1.0, -2.0, -3.0])
def test_disabling_auto_level_leaves_the_loudness_alone(
        pink_noise_wav, tmp_path, limit_dbtp):
    base = _integrated_lufs(pink_noise_wav)
    got = _apply(pink_noise_wav, _alimiter(limit_dbtp, auto_level=False),
                 tmp_path / f"off{limit_dbtp}.wav")
    assert got - base == pytest.approx(0.0, abs=0.15), (
        f"level=disabled still moved {got - base:+.2f} LU")


def test_the_soft_clipper_is_not_what_moves_the_loudness(pink_noise_wav, tmp_path):
    # Named here because it was the obvious suspect and it is innocent; a
    # future reader should not have to re-measure that.
    base = _integrated_lufs(pink_noise_wav)
    for tp in (-1.0, -2.0):
        got = _apply(pink_noise_wav, soft_clipper_filter(tp),
                     tmp_path / f"sc{tp}.wav")
        assert got - base == pytest.approx(0.0, abs=0.2), (tp, got - base)


# ── the chain the correction pass actually builds ──────────────────────────

def _code_lines() -> list[str]:
    """
    pipeline.py with comments and docstring prose stripped.

    A source check that reads the whole block matches the COMMENT explaining
    the fix, not the fix: dropping the ISP margin from the correction pass left
    every test green, because the identifier was still in the paragraph above
    it.  So these tests read code only.
    """
    src = (ENGINE_ROOT / "app" / "mastering" / "pipeline.py").read_text(encoding="utf-8")
    out = []
    for line in src.splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            continue
        out.append(line.split("  #")[0])
    return out


def test_the_comment_stripper_actually_strips():
    # Without this, every check below could be reading prose again.
    joined = "\n".join(_code_lines())
    assert "# 보정 패스의 alimiter" not in joined
    assert "auto level" not in joined          # only ever said in comments
    assert "alimiter=" in joined               # and the code is still there


def test_every_alimiter_after_the_loudness_is_set_disables_auto_level():
    # Three alimiters run after the loudness is set.  The main one may push;
    # a pass whose job is EQ or a gain trim must not change the loudness.
    lines = _code_lines()
    alimiters = [l for l in lines if "alimiter=level_in" in l or "alimiter=" in l]
    assert len(alimiters) >= 3, alimiters
    disabled = [l for l in lines if "level=disabled" in l]
    assert len(disabled) >= 2, (
        f"only {len(disabled)} limiter(s) disable auto level, in code: {disabled}")


def test_the_correction_pass_limit_carries_the_isp_margin_in_the_code():
    lines = _code_lines()
    # the limit expression the correction pass hands its alimiter
    limits = [l.strip() for l in lines if "lim_out_lin = 10.0 **" in l]
    assert len(limits) >= 2, f"expected the main and correction limits: {limits}"
    # The main limiter reaches the margin through `safe_ceiling`, which is
    # `target_tp - ALIMITER_ISP_MARGIN_DB` one line above it; the correction
    # pass applies it inline.  Either spelling is fine — aiming at a bare
    # `target_tp` is not, and that is what shipped.
    for expr in limits:
        assert ("ALIMITER_ISP_MARGIN_DB" in expr or "safe_ceiling" in expr), (
            f"a limit expression aims at the raw ceiling: {expr}")
    assert any("safe_ceiling = target_tp - ALIMITER_ISP_MARGIN_DB" in l.strip()
               for l in lines), "safe_ceiling stopped carrying the margin"


# ── the product: where a render lands ──────────────────────────────────────

@pytest.mark.parametrize("target_lufs", [-11.4, -14.0])
def test_a_render_lands_on_the_loudness_it_was_asked_for(
        pink_noise_wav, tmp_path, target_lufs):
    from app.mastering.mastering import master_file

    out = tmp_path / f"m{abs(target_lufs)}.wav"
    result = master_file(
        {"input_path": str(pink_noise_wav), "output_path": str(out),
         "style": "balanced", "target_lufs": target_lufs,
         "generate_waveforms": False, "band_match": False},
        "test", lambda *_a, **_k: None)
    got = result["loudnessAfter"]["integratedLufs"]
    assert abs(got - target_lufs) <= TOLERANCE_LU, (
        f"asked {target_lufs}, got {got} ({got - target_lufs:+.2f} LU)")
    # and the engine must not be warning about its own output
    codes = [w["code"] for w in result.get("pipelineWarnings", [])]
    assert "LUFS_DEVIATION" not in codes, codes


def test_a_target_the_ceiling_forbids_is_missed_at_the_ceiling_and_declared(
        pink_noise_wav, tmp_path):
    """
    Some targets are unreachable, and that is the ceiling doing its job.

    Pink noise has a high crest factor; -9 LUFS under a -2.0 dBTP ceiling would
    need peaks above the ceiling, so the limiter runs out of headroom and the
    render lands at -10.1.  The contract is therefore not "always hits the
    target" -- it is "hits it, or sits at the ceiling and says so".  Asserting
    the first alone is how this test first failed, on my own wrong expectation
    rather than on the product.
    """
    from app.mastering.mastering import master_file
    from app.mastering.tp_ceiling import tp_ceiling_for

    target = -9.0
    out = tmp_path / "ceiling.wav"
    result = master_file(
        {"input_path": str(pink_noise_wav), "output_path": str(out),
         "style": "balanced", "target_lufs": target,
         "generate_waveforms": False, "band_match": False},
        "test", lambda *_a, **_k: None)
    got = result["loudnessAfter"]["integratedLufs"]
    tp = result["loudnessAfter"]["truePeakDbtp"]
    ceiling = tp_ceiling_for(target)

    if abs(got - target) <= TOLERANCE_LU:
        return                                  # it fitted after all
    # Missed: it must be because the peak is up against the ceiling, and the
    # engine must be saying so rather than shipping it quietly.
    assert tp >= ceiling - ALIMITER_ISP_MARGIN_DB - 0.35, (
        f"missed the target at {got} LUFS with the peak only at {tp} dBTP — "
        f"headroom was left unused, so the ceiling is not the reason")
    assert got < target, "a miss under a ceiling can only be too quiet"
    codes = [w["code"] for w in result.get("pipelineWarnings", [])]
    assert "LUFS_DEVIATION" in codes, (
        f"missed by {got - target:+.2f} LU and said nothing: {codes}")


def test_the_deviation_warning_still_exists_for_when_it_cannot_be_hit():
    # The warning was right; shipping past it was the bug.  Removing it would
    # leave a genuine miss silent.
    src = (ENGINE_ROOT / "app" / "mastering" / "pipeline.py").read_text(encoding="utf-8")
    assert "LUFS_DEVIATION" in src
