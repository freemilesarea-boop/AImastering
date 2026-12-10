"""The Python true-peak rule must be the TypeScript rule.

The rule shipped in TypeScript and was wired into the renderer and the Rust
offline path.  It never reached the Python pipeline, which is what renders the
audio -- so a master at -11.38 LUFS went out at -1.10 dBTP, 0.9 dB above the
-2.0 the rule computes, and `tp-ceiling-selftest.ts` could not see it because
it tests the TypeScript function rather than the path the audio takes.

Now the numbers exist twice.  These tests read them out of the TypeScript
source, so changing one side turns red instead of letting the two engines
disagree quietly about what a legal master is.
"""
from __future__ import annotations

import math
import re
from pathlib import Path

import pytest

from app.mastering.tp_ceiling import (
    NORMALISATION_TARGET_LUFS,
    TP_CEILING_DBTP,
    TP_CEILING_HOT_DBTP,
    TP_CEILING_WAIVED_STYLES,
    apply_tp_ceiling,
    describe_tp_ceiling,
    is_tp_ceiling_waived,
    tp_ceiling_for,
)

TS = (Path(__file__).resolve().parents[3]
      / "packages" / "shared-types" / "src" / "index.ts")


def _ts_number(name: str) -> float:
    src = TS.read_text(encoding="utf-8")
    m = re.search(rf"export const {name}\s*=\s*(-?[\d.]+)\s*;", src)
    assert m, f"{name} not found in {TS}"
    return float(m.group(1))


def _ts_waived() -> list[str]:
    src = TS.read_text(encoding="utf-8")
    m = re.search(r"TP_CEILING_WAIVED_STYLES[^=]*=\s*\[(.*?)\]", src, re.S)
    assert m, "TP_CEILING_WAIVED_STYLES not found"
    return re.findall(r"'([^']+)'|\"([^\"]+)\"", m.group(1)) and [
        a or b for a, b in re.findall(r"'([^']+)'|\"([^\"]+)\"", m.group(1))
    ]


@pytest.mark.skipif(not TS.exists(), reason="shared-types source not in this tree")
def test_the_three_constants_match_typescript():
    assert TP_CEILING_DBTP == _ts_number("TP_CEILING_DBTP")
    assert TP_CEILING_HOT_DBTP == _ts_number("TP_CEILING_HOT_DBTP")
    assert NORMALISATION_TARGET_LUFS == _ts_number("NORMALISATION_TARGET_LUFS")


@pytest.mark.skipif(not TS.exists(), reason="shared-types source not in this tree")
def test_the_waiver_list_matches_typescript():
    assert sorted(TP_CEILING_WAIVED_STYLES) == sorted(_ts_waived())


def test_the_boundary_is_the_normalisation_target():
    # Exactly at the target is NOT "louder than" it.
    assert tp_ceiling_for(NORMALISATION_TARGET_LUFS) == TP_CEILING_DBTP
    assert tp_ceiling_for(NORMALISATION_TARGET_LUFS + 0.01) == TP_CEILING_HOT_DBTP
    assert tp_ceiling_for(NORMALISATION_TARGET_LUFS - 0.01) == TP_CEILING_DBTP


@pytest.mark.parametrize("bad", [None, float("nan"), float("inf"),
                                 float("-inf"), "loud", object()])
def test_a_target_we_cannot_read_gets_the_strict_ceiling(bad):
    # A target we cannot prove is quiet costs 1 dB of headroom rather than
    # codec distortion.
    assert tp_ceiling_for(bad) == TP_CEILING_HOT_DBTP


def test_the_real_master_that_exposed_this():
    # -11.38 LUFS shipped at -1.10 dBTP.  The rule says -2.0.
    tp, ceiling, tightened = apply_tp_ceiling(-1.0, -11.38)
    assert ceiling == -2.0
    assert tp == -2.0
    assert tightened == -1.0
    assert "-2.0" in (describe_tp_ceiling(tightened, ceiling) or "")


def test_a_request_already_under_the_ceiling_is_left_alone():
    tp, ceiling, tightened = apply_tp_ceiling(-3.0, -11.38)
    assert (tp, ceiling, tightened) == (-3.0, -2.0, None)
    assert describe_tp_ceiling(tightened, ceiling) is None


def test_the_waiver_lets_a_loud_style_through_and_says_so():
    tp, ceiling, tightened = apply_tp_ceiling(-0.8, -9.0, "kpop_loud")
    assert tp == -0.8            # honoured
    assert ceiling == -2.0       # but the rule is still reported
    assert tightened is None
    # and it is the only style waived
    assert is_tp_ceiling_waived("kpop_loud")
    assert not is_tp_ceiling_waived("balanced")
    assert not is_tp_ceiling_waived(None)
    assert is_tp_ceiling_waived("  KPOP_LOUD ")


def test_an_unreadable_request_falls_back_to_the_ceiling_not_to_zero():
    for bad in (None, float("nan"), "hot", object()):
        tp, ceiling, tightened = apply_tp_ceiling(bad, -11.0)
        assert tp == ceiling == -2.0
        assert tightened is None


def test_the_rule_never_returns_a_positive_ceiling():
    for lufs in (-30.0, -14.0, -13.9, -8.0, -5.0, 0.0, 3.0):
        assert tp_ceiling_for(lufs) <= -1.0
        tp, _, _ = apply_tp_ceiling(+1.0, lufs)
        assert tp <= -1.0, (lufs, tp)


# ── the value has to reach the pipeline, not just be computable ────────────

def _captured_master(monkeypatch, params):
    """Run master_file with run_pipeline stubbed; return its kwargs."""
    from app.mastering import mastering as m

    seen: dict = {}

    def fake_pipeline(_inp, _out, **kwargs):
        seen.update(kwargs)
        return {"ok": True}

    monkeypatch.setattr(m, "run_pipeline", fake_pipeline)
    # Band matching reads the file; this suite is about the ceiling.
    monkeypatch.setattr(m, "band_match_chain",
                        lambda *_a, **_k: {"filter": "", "applied": [],
                                           "corrections": {}, "bands": {},
                                           "preset": None, "reason": "stubbed"})
    m.master_file({"input_path": "in.wav", "output_path": "out.wav", **params},
                  "job", lambda *_a, **_k: None)
    return seen


def test_master_file_hands_the_pipeline_the_ruled_ceiling(monkeypatch):
    # The defect: -11.38 LUFS rendered at -1.10 because this value was a
    # hardcoded -1.0 that never read the target.
    seen = _captured_master(monkeypatch, {"target_lufs": -11.4, "target_tp": -1.0})
    assert seen["target_tp"] == -2.0


def test_a_quiet_target_still_gets_the_normal_ceiling(monkeypatch):
    seen = _captured_master(monkeypatch, {"target_lufs": -14.0, "target_tp": -1.0})
    assert seen["target_tp"] == -1.0


def test_an_absent_request_does_not_become_zero(monkeypatch):
    seen = _captured_master(monkeypatch, {"target_lufs": -11.4})
    assert seen["target_tp"] == -2.0


def test_a_stricter_request_is_honoured(monkeypatch):
    seen = _captured_master(monkeypatch, {"target_lufs": -11.4, "target_tp": -6.0})
    assert seen["target_tp"] == -6.0


def test_the_waived_style_reaches_the_pipeline_unclamped(monkeypatch):
    seen = _captured_master(monkeypatch, {"target_lufs": -9.0, "target_tp": -0.8,
                                          "style": "kpop_loud"})
    assert seen["target_tp"] == -0.8


def test_the_band_filter_reaches_the_pipeline_when_there_is_one(monkeypatch):
    # The other half of the gap: `run_pipeline` already accepted
    # `reference_eq_correction` and nothing on this path ever filled it.
    from app.mastering import mastering as m

    seen: dict = {}
    monkeypatch.setattr(m, "run_pipeline",
                        lambda _i, _o, **kw: (seen.update(kw), {"ok": True})[1])
    monkeypatch.setattr(m, "band_match_chain", lambda *_a, **_k: {
        "filter": "equalizer=f=445:t=q:w=0.50:g=+2.50",
        "applied": [{"band": "mid", "gainDb": 2.5}],
        "corrections": {"mid": 2.5}, "bands": {"mid": -20.0},
        "preset": "streaming_safe", "reason": ""})
    m.master_file({"input_path": "in.wav", "output_path": "out.wav",
                   "target_lufs": -11.4}, "job", lambda *_a, **_k: None)
    assert seen["reference_eq_correction"] == "equalizer=f=445:t=q:w=0.50:g=+2.50"
    assert seen["reference_eq_applied"] == [{"band": "mid", "gainDb": 2.5}]


def test_band_matching_can_be_switched_off(monkeypatch):
    from app.mastering import mastering as m

    called = {"n": 0}

    def counting(*_a, **_k):
        called["n"] += 1
        return {"filter": "x", "applied": [], "corrections": {}, "bands": {},
                "preset": None, "reason": ""}

    seen: dict = {}
    monkeypatch.setattr(m, "run_pipeline",
                        lambda _i, _o, **kw: (seen.update(kw), {"ok": True})[1])
    monkeypatch.setattr(m, "band_match_chain", counting)
    m.master_file({"input_path": "in.wav", "output_path": "out.wav",
                   "target_lufs": -11.4, "band_match": False},
                  "job", lambda *_a, **_k: None)
    assert called["n"] == 0
    assert "reference_eq_correction" not in seen
