"""
Make the EQ layer deliver the band moves the matcher asked for.

The band matcher measures the input against a reference and asks for, say,
"+2.5 dB of presence".  Until this module existed, that ask was turned into one
ffmpeg filter and applied, and nobody checked what the band actually did.  Two
separate things were eating it, both measured on a real master:

1.  THE STYLE PRESET'S OWN EQ is appended to the same chain and does not know
    what the matcher asked for.  On an R&B master the matcher asked low -1.22
    and the style gave +1.46, so the band came out +0.07 -- the wrong way round
    -- while air rose 3x what was asked, `highshelf=f=12000` landing on the
    matcher's own boost.

2.  A FILTER DOES NOT DELIVER ITS OWN NUMBER.  `equalizer=f=445:t=q:w=0.50:
    g=+2.50` does not raise the 180-1100 Hz band by 2.50 dB; it raises it by
    whatever the music's energy distribution inside that band works out to.
    Measured per band on a real master, one filter asked for its band's full
    move delivered: mid 90%, pres 81%, low 63%, air 48%.

The first version of this fix modelled (1) alone: probe the style chain with
white noise, subtract what it measures.  That was wrong twice over.  Noise is
not music -- the same style chain measures
`{sub +0.76, low +1.24, mid -0.83, pres +0.24, air +1.3}` on white noise and
`{sub -0.76, low +0.44, mid -2.09, pres -1.34, air -0.11}` on the actual track,
with sub and air OPPOSITE IN SIGN -- so the subtraction pushed some bands
further from the ask than leaving them alone did: air went from -0.69 dB
uncompensated to +0.05 dB "compensated", against an ask of -2.50.  And
modelling (1) does nothing about (2), which is the larger error.

So this module does not model anything.  It renders the candidate EQ chain over
THE ACTUAL INPUT, measures what each band did, and corrects the filter gains by
the residual.  Both errors fall out of the same loop, because the loop measures
the chain as a whole over the signal it will really run on.

WHAT THIS DOES NOT PROMISE.  The loop measures the EQ layer only.  Downstream
multiband compression and the limiter reshape the bands again, so a band that
leaves the EQ layer at exactly +2.50 dB does not arrive at +2.50 dB in the
finished master.  Closing the loop around the whole pipeline would mean a full
two-pass loudnorm render per iteration; this one costs an EQ-only pass.
`solve_band_eq` reports what the EQ layer achieved, which is what it measured,
and nothing about the master.
"""

from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass, field

from app.mastering.multiband import (
    BAND_DEFINITIONS,
    build_multiband_eq_chain,
    measure_band_profile,
)
from app.mastering.reference_matching import band_level_offset_db
from app.utils.ffmpeg_wrapper import apply_filter_chain
from app.utils.logger import log

# How many measure-and-correct rounds to run.
#
# Measured on a real master (ask: low -1.42, mid +2.50, pres +2.50, air -2.50),
# the worst band's residual by round was:
#
#     round 1   1.97 dB     (this is the un-looped behaviour)
#     round 2   0.51 dB
#     round 3   0.30 dB
#     round 4   0.28 dB
#     round 5   0.29 dB
#
# Rounds 4 and 5 move the worst band by less than the measurement's own
# repeatability, so they are two renders for nothing.  Three it is.
SOLVER_ROUNDS = 3

# Stop early when every band is within this of its ask.
#
# Not an accuracy claim -- it is where the loop's own floor is.  Rounds 3-5
# above sit at 0.30 / 0.28 / 0.29 dB and do not improve, because adjacent
# bands' filters overlap and band RMS is a finite-length measurement.  Asking
# for better than this would just spend renders.
CONVERGED_DB = 0.3

# Ceiling on an individual FILTER's gain, which is not the ceiling on a band
# move.  The band ceiling is the matcher's (`MAX_BAND_DB` in
# default_band_match.py) and is the promise about how much the sound changes.
# This one only limits how hard a filter may be driven to keep that promise.
#
# Derived, not chosen: the least efficient band on the measured master was low,
# which needed about 2.7 dB of filter gain per dB of band move.  At the
# matcher's 2.5 dB band ceiling that is 6.75 dB, so 7.5 dB leaves margin for a
# track whose energy sits even further from a band's centre.  A solve that
# actually reaches this ceiling is reported in `clamped_bands` rather than
# quietly settling for less.
MAX_FILTER_DB = 7.5


def _band_weights(profile: dict[str, float]) -> dict[str, float]:
    """Linear power weights from a band profile in dBFS."""
    return {k: 10.0 ** (v / 10.0) for k, v in profile.items()}


def level_component_db(
    deltas: dict[str, float], weights: dict[str, float]
) -> float:
    """
    The part of `deltas` that is overall LEVEL rather than band balance.

    `measure_chain_bands` reports each band relative to the chain's own overall
    level change, so by construction the power-weighted mean of what it reports
    is zero.  That makes a whole class of asks unreachable in its frame: ask
    mid +2.0 and low -1.5 on a signal whose power is mostly mid, and the asks
    average out to a level RISE, which the frame has already subtracted.  A
    solve can land the asked BALANCE exactly and still show the same residual
    in every band, because the whole set sits a constant away from the asks.

    This is used to JUDGE a solve, not to steer it -- the loop steps on the
    whole residual, which measured better (see the comment on `step` in
    `solve_band_eq`).  Judging on the raw residual instead would mark a solve
    whose balance is right as 1.5 dB wrong and send it round again.  Overall
    level is the loudness stage's job; this module only moves bands relative to
    each other.

    `deltas` MUST cover every band `weights` covers, carrying 0.0 for the bands
    nobody asked about -- the denominator is the whole signal's power, not the
    asked bands' share of it.  Dividing by the asked bands' power alone makes
    this function return the entire residual whenever one band is asked for on
    its own, which reads as "all of this is level" and leaves the loop with
    nothing to correct: measured, a lone presence ask of +2.0 dB landed at
    +0.78 dB and the loop declared itself converged at round 1 with the filter
    still sitting on the raw ask.
    """
    if not weights:
        return 0.0
    total = sum(weights.values())
    if total <= 0.0:
        return 0.0
    return sum(deltas.get(k, 0.0) * w for k, w in weights.items()) / total


@dataclass
class BandSolve:
    """What the loop did, in enough detail to argue with."""

    chain: str
    applied: list[dict] = field(default_factory=list)
    asked: dict[str, float] = field(default_factory=dict)
    achieved: dict[str, float] = field(default_factory=dict)
    residual: dict[str, float] = field(default_factory=dict)
    gains: dict[str, float] = field(default_factory=dict)
    rounds: int = 0
    clamped_bands: list[str] = field(default_factory=list)
    level_component_db: float = 0.0
    measured: bool = False
    reason: str = ""

    @property
    def drift(self) -> dict[str, float]:
        """What the chain did to bands NOBODY ASKED ABOUT.

        Driving a filter hard enough to deliver its own band moves the
        neighbours with it: the 90 Hz filter's skirt reaches down into sub, so
        a measured solve that delivered low -0.95 dB also pulled sub to
        -1.24 dB with no target for it.  That is a real cost of delivering the
        ask, and it is reported rather than left for someone to find in a
        spectrum.
        """
        # `+ level`, not `- level`.  The level component is the common part of
        # the RESIDUAL (asked - achieved), so putting an achieved value on the
        # same footing as its ask adds it back:
        #     asked - (achieved + level) == residual - level == shape residual.
        # Subtracting instead moves every band the wrong way by twice the level
        # and made a solve whose balance matched its asks read as if every band
        # had missed by 1.5 dB.
        return {
            k: v + self.level_component_db
            for k, v in self.achieved.items()
            if k not in self.asked and abs(v + self.level_component_db) >= 0.3
        }

    @property
    def shape_residual(self) -> dict[str, float]:
        """The residual with the unreachable level component taken out."""
        return {
            k: v - self.level_component_db for k, v in self.residual.items()
        }

    @property
    def worst_shape_residual(self) -> float:
        """How far the BAND BALANCE still is from the ask.

        This, not `worst_residual`, is what the loop can act on: the level
        component is the loudness stage's to deliver.  See
        `level_component_db` for the measurement that made the distinction
        necessary.
        """
        shape = self.shape_residual
        if not shape:
            return 0.0
        return max(abs(v) for v in shape.values())

    @property
    def worst_residual(self) -> float:
        """The largest distance between what was asked and what the EQ did."""
        if not self.residual:
            return 0.0
        return max(abs(v) for v in self.residual.values())

    @property
    def converged(self) -> bool:
        return self.measured and self.worst_shape_residual <= CONVERGED_DB

    def report(self) -> dict:
        return {
            "measured":      self.measured,
            "rounds":        self.rounds,
            "asked":         {k: round(v, 2) for k, v in self.asked.items()},
            "achieved":      {k: round(v, 2) for k, v in self.achieved.items()},
            "residual":      {k: round(v, 2) for k, v in self.residual.items()},
            "shapeResidual": {k: round(v, 2)
                              for k, v in self.shape_residual.items()},
            "levelComponentDb": round(self.level_component_db, 2),
            "drift":         {k: round(v, 2) for k, v in self.drift.items()},
            "filterGainsDb": {k: round(v, 2) for k, v in self.gains.items()},
            "worstResidualDb":      round(self.worst_residual, 2),
            "worstShapeResidualDb": round(self.worst_shape_residual, 2),
            "converged":     self.converged,
            "clampedBands":  list(self.clamped_bands),
            "toleranceDb":   CONVERGED_DB,
            "reason":        self.reason,
        }


def measure_chain_bands(
    input_path: str,
    chain: str,
    *,
    sample_rate: int = 48000,
    bit_depth: int = 24,
) -> dict[str, float]:
    """
    {band → dB this chain adds to that band of THIS file}.

    The overall level change the chain causes is removed first, so the result
    is the chain's effect on the balance BETWEEN bands and not on how loud it
    is.  Without that subtraction a chain that lifts everything by 2 dB would
    read as +2 dB in every band and the loop would chase its own gain.

    Returns {} if anything fails, which the caller must treat as "could not
    measure" and not as "the chain does nothing".
    """
    if not chain:
        return {}
    tmp_dir = tempfile.mkdtemp(prefix="aimaster_bandsolve_")
    dst = os.path.join(tmp_dir, "probe.wav")
    try:
        before = measure_band_profile(input_path)
        apply_filter_chain(
            input_path, dst, chain,
            sample_rate=sample_rate, bit_depth=bit_depth,
        )
        after = measure_band_profile(dst)
        if not before or not after:
            return {}
        offset = band_level_offset_db(before, after)
        if offset is None:
            return {}
        return {
            k: after[k] - (before[k] + offset)
            for k in BAND_DEFINITIONS
            if k in before and k in after
        }
    except Exception as exc:          # noqa: BLE001 — a probe must never kill a master
        log("WARN", f"[band-solve] could not measure the chain: {exc}")
        return {}
    finally:
        try:
            if os.path.exists(dst):
                os.remove(dst)
            os.rmdir(tmp_dir)
        except OSError:
            pass


def solve_band_eq(
    input_path: str,
    asked: dict[str, float],
    *,
    style_eq_chain: str = "",
    presence_boost_limit: float | None = None,
    rounds: int = SOLVER_ROUNDS,
    sample_rate: int = 48000,
    bit_depth: int = 24,
) -> BandSolve:
    """
    Build the band EQ whose combination with `style_eq_chain` delivers `asked`.

    `asked` is per-band dB, already clamped to the matcher's band ceiling.
    `style_eq_chain` is the style preset's own EQ nodes, which run after the
    band EQ in the same chain; pass "" when there are none.

    `presence_boost_limit` is the measured headroom for a presence BOOST and is
    a limit on THE BAND, not on the filter.  The loop enforces it on the ask up
    front and then drives the presence filter as hard as it needs to to reach
    that already-limited band value -- which is what the limit was always
    about.  Letting it clamp the filter instead is how presence ended up
    under-delivering by 19% while the report said the cap was not binding.

    Degrades to the un-looped chain -- one filter per ask, exactly what shipped
    before -- if the probe cannot measure, with `measured=False` and a reason.
    """
    asked = {
        k: float(v) for k, v in (asked or {}).items()
        if k in BAND_DEFINITIONS
    }
    if not asked:
        return BandSolve(chain="", reason="nothing was asked for")

    # The presence limit is a promise about the BAND, so apply it to the ask.
    clamped_bands: list[str] = []
    if presence_boost_limit is not None and "pres" in asked:
        limit = float(presence_boost_limit)
        if asked["pres"] > limit:
            asked["pres"] = limit
            clamped_bands.append("pres")

    # From here on the inner builder must not re-clamp presence at the band
    # value, because the loop needs to drive that filter past it to REACH the
    # band value.  MAX_FILTER_DB is the only ceiling left.
    def build(gains: dict[str, float]) -> tuple[str, list[dict]]:
        return build_multiband_eq_chain(
            gains, presence_boost_limit=MAX_FILTER_DB,
        )

    # Power weights for splitting level off shape, taken from the input once.
    try:
        weights = _band_weights(measure_band_profile(input_path) or {})
    except Exception as exc:          # noqa: BLE001
        log("WARN", f"[band-solve] could not weigh the input's bands: {exc}")
        weights = {}

    gains = dict(asked)
    chain, applied = build(gains)
    best: BandSolve | None = None

    for round_no in range(1, max(1, int(rounds)) + 1):
        combined = ",".join(x for x in (chain, style_eq_chain) if x)
        achieved = measure_chain_bands(
            input_path, combined,
            sample_rate=sample_rate, bit_depth=bit_depth,
        )
        if not achieved:
            if best is not None:
                best.reason = (
                    f"the probe stopped measuring after round {round_no - 1}; "
                    "keeping the best chain it did measure"
                )
                return best
            fallback_chain, fallback_applied = build_multiband_eq_chain(
                asked, presence_boost_limit=presence_boost_limit,
            )
            return BandSolve(
                chain=fallback_chain, applied=fallback_applied,
                asked=asked, gains=dict(asked), rounds=0,
                clamped_bands=clamped_bands, measured=False,
                reason=("could not measure the chain over this input, so the "
                        "moves are applied as asked and the style EQ is not "
                        "compensated"),
            )

        residual = {k: asked[k] - achieved.get(k, 0.0) for k in asked}
        solve = BandSolve(
            chain=chain, applied=applied, asked=asked,
            achieved=achieved, residual=residual, gains=dict(gains),
            rounds=round_no, clamped_bands=list(clamped_bands),
            level_component_db=level_component_db(residual, weights),
            measured=True,
        )
        improved = (best is None
                    or solve.worst_shape_residual < best.worst_shape_residual)
        if improved:
            best = solve
        if solve.converged:
            best.reason = (
                f"every band within {CONVERGED_DB} dB of the ask's balance "
                f"after {round_no} round(s)"
            )
            return best
        if not improved:
            # The previous round was already as close as this loop gets.  Going
            # again does not refine it, it only drives the gains further -- on
            # pink noise, rounds 4-8 left the worst band at 0.82/0.82/0.81 dB
            # while low's gain walked from -1.53 to +0.01 and mid's to +7.45.
            best.reason = (
                f"round {round_no} did not improve on round {best.rounds}; "
                f"the band balance is {best.worst_shape_residual:.2f} dB from "
                f"the ask (tolerance {CONVERGED_DB} dB)"
            )
            best.clamped_bands = list(clamped_bands)
            return best
        if round_no >= max(1, int(rounds)):
            break

        # Step by the WHOLE residual, level component included.
        #
        # Stepping by the shape residual instead looks more principled -- the
        # level part is the loudness stage's to deliver, so why chase it --
        # and it measured worse on every number.  Same track, same ask, same
        # three rounds, through the whole master:
        #
        #                      worst balance   end-to-end error   sub pulled
        #     whole residual       0.12 dB          1.36 dB         -1.35 dB
        #     shape residual       0.31 dB          1.51 dB         -1.73 dB
        #
        # The runaway the shape step was introduced to stop turned out to be a
        # bug in how the level component was computed (it divided by the asked
        # bands' power instead of the whole signal's), and it is held down now
        # by the round cap, the no-improvement stop below, and MAX_FILTER_DB.
        step = solve.residual
        at_ceiling: list[str] = []
        next_gains: dict[str, float] = {}
        for k, g in gains.items():
            want = g + step.get(k, 0.0)
            if abs(want) > MAX_FILTER_DB:
                want = MAX_FILTER_DB if want > 0 else -MAX_FILTER_DB
                at_ceiling.append(k)
            next_gains[k] = want
        for k in at_ceiling:
            if k not in clamped_bands:
                clamped_bands.append(k)
        gains = next_gains
        chain, applied = build(gains)

    assert best is not None
    best.clamped_bands = list(clamped_bands)
    best.reason = (
        f"stopped after {best.rounds} round(s) with the band balance "
        f"{best.worst_shape_residual:.2f} dB from the ask "
        f"(tolerance {CONVERGED_DB} dB)"
    )
    return best


def describe(solve: BandSolve) -> str:
    """One line for the log."""
    if not solve.measured:
        return f"[band-solve] not measured — {solve.reason}"
    bands = ", ".join(
        f"{k} {solve.asked[k]:+.2f}→"
        f"{solve.achieved.get(k, 0.0) + solve.level_component_db:+.2f}"
        for k in solve.asked
    )
    level = (f", level {solve.level_component_db:+.2f} dB left to the "
             "loudness stage" if abs(solve.level_component_db) >= 0.1 else "")
    drift = solve.drift
    pulled = (", pulled unasked bands "
              + ", ".join(f"{k} {v:+.2f}" for k, v in drift.items())
              if drift else "")
    tail = "" if solve.converged else f" — {solve.reason}"
    return (f"[band-solve] {solve.rounds} round(s): {bands}; "
            f"worst balance {solve.worst_shape_residual:.2f} dB"
            f"{level}{pulled}{tail}")
