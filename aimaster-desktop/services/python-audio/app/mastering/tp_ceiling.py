"""The true-peak ceiling rule, on the Python side.

WHY THIS FILE EXISTS
--------------------
The rule was written in TypeScript (`packages/shared-types/src/index.ts`:
`tpCeilingFor`, `applyTpCeiling`) and wired into the renderer and the Rust
offline path.  It never reached the Python pipeline, which renders the audio:
`pipeline.py` holds its own `_TARGET_TP = -1.0` and `mastering.py` defaulted
`target_tp` to -1.0, with nothing reading the target loudness.

Measured on a real master: a track rendered at -11.38 LUFS came out at
-1.10 dBTP -- just under the Python default, and 0.9 dB ABOVE the -2.0 the rule
computes for anything louder than -14 LUFS.  The 17 checks in
`tp-ceiling-selftest.ts` could not see it: they test the TypeScript function,
not the path the audio takes.

So the rule lives in two languages, and `tests/test_tp_ceiling_parity.py` reads
the TypeScript file to make sure the numbers here are still its numbers.  A
drift is a failing test rather than two engines quietly disagreeing.
"""
from __future__ import annotations

# Spotify: a master at or below the normalisation target may peak at -1 dBTP;
# one louder than it has to stay "below -2dB".
TP_CEILING_DBTP = -1.0
TP_CEILING_HOT_DBTP = -2.0
NORMALISATION_TARGET_LUFS = -14.0

# Styles the hot ceiling does NOT bind, because loudness is the point of them.
# A deliberate departure from the spec, kept as a named exception rather than
# folded into the rule.  The chart's own true-peak median is +0.30 dBTP, so the
# spec is what is strict here, not the market.
TP_CEILING_WAIVED_STYLES: tuple[str, ...] = ("kpop_loud",)


def tp_ceiling_for(target_lufs: float | None) -> float:
    """
    The strictest true peak a master at `target_lufs` should reach.

    A target we cannot read is a target we cannot prove is quiet, so it gets
    the hot ceiling: the cost of being wrong that way is 1 dB of headroom
    rather than codec distortion.
    """
    if target_lufs is None:
        return TP_CEILING_HOT_DBTP
    try:
        value = float(target_lufs)
    except (TypeError, ValueError):
        return TP_CEILING_HOT_DBTP
    if value != value or value in (float("inf"), float("-inf")):   # NaN / inf
        return TP_CEILING_HOT_DBTP
    return TP_CEILING_HOT_DBTP if value > NORMALISATION_TARGET_LUFS else TP_CEILING_DBTP


def is_tp_ceiling_waived(style: str | None) -> bool:
    return bool(style) and str(style).strip().lower() in TP_CEILING_WAIVED_STYLES


def apply_tp_ceiling(
    requested_tp: float | None,
    target_lufs: float | None,
    style: str | None = None,
) -> tuple[float, float, float | None]:
    """
    Return (tp_to_use, ceiling, tightened_from).

    `tightened_from` is the request when the rule moved it, else None -- so a
    caller can tell the user their ceiling changed instead of silently
    delivering something else.
    """
    ceiling = tp_ceiling_for(target_lufs)
    if requested_tp is None:
        return ceiling, ceiling, None
    try:
        requested = float(requested_tp)
    except (TypeError, ValueError):
        return ceiling, ceiling, None
    if requested != requested or requested in (float("inf"), float("-inf")):
        return ceiling, ceiling, None
    if requested <= ceiling:
        return requested, ceiling, None
    if is_tp_ceiling_waived(style):
        return requested, ceiling, None
    return ceiling, ceiling, requested


def describe_tp_ceiling(tightened_from: float | None, ceiling: float) -> str | None:
    """One Korean sentence when the rule moved the ceiling, else None."""
    if tightened_from is None:
        return None
    return (f"요청한 트루 피크 {tightened_from:.1f} dBTP 는 이 목표 라우드니스에서 "
            f"{ceiling:.1f} dBTP 로 조정되었습니다 (스트리밍 규격).")
