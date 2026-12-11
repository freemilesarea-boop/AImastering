"""Check the FINISHED master against what the band matcher asked for.

`band_match_solver` makes the EQ layer deliver its ask, and it is explicit that
this is all it can promise: it measures an EQ-only render, so anything after the
EQ is invisible to it.  That limit has now been measured rather than assumed.

On a real AI pop track, asked `{low -1.22, mid +1.68, pres +2.50, air +1.12}`,
the chain was reproduced one stage at a time -- every parameter copied from the
app's own log, and the last stage landed on the shipped master to within
0.04 dB, so the decomposition is faithful:

    stage            air     that stage's contribution
    EQ only         +1.20    --        (the ask was +1.12: the solver worked)
    + dynamic EQ    +0.89    -0.31
    + COMPRESSOR    +2.15    +1.26     <--
    + soft clip     +2.16    +0.01
    + stereo width  +2.16     0.00
    + LOUDNORM      +2.83    +0.67     <--
    + limiter       +2.83     0.00
    + correction    +2.87    +0.04
    shipped master  +2.83

Two stages account for the whole 1.93 dB overshoot, and neither is an EQ.
`acompressor` is broadband, but its detector follows an envelope that bass
dominates, so it ducks the bottom more than the top in the time average and the
balance tilts upward (low -0.51 while air +1.26).  `loudnorm` does the same
through its internal true-peak limiting, which `linear=true` does not switch
off.

AN EARLIER ISOLATION OF THE SAME STAGES SAID ZERO, and the reason it was wrong
is worth keeping: the compressor was measured on the raw fixture, where a
-20 dB threshold is barely reached.  In the real chain the EQ ahead of it lifts
mid by 4.69 dB and presence by 3.19, and only then does the compressor bite.
A stage measured outside the signal conditions it runs in measures nothing.

So the master is measured and corrected where it can be: in the correction
pass, which already re-renders the finished file and whose own limiter moved
the bands by 0.01-0.04 dB -- small enough that a correction applied there
arrives.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from app.mastering.band_match_solver import CONVERGED_DB
from app.mastering.multiband import BAND_DEFINITIONS, measure_band_profile
from app.mastering.reference_matching import band_level_offset_db
from app.utils.logger import log

# Below this, a correction is not worth rendering for.
#
# Twice the solver's own convergence floor.  That floor is where repeated
# measurement of the same chain stops agreeing with itself (rounds 3-5 of the
# solver sat at 0.30 / 0.28 / 0.29 dB on the same input), so a correction
# smaller than it cannot be told from noise, and one at 2x it can.
#
# Measured against the case this exists for: air was 1.71 dB out while low, mid
# and presence were within 0.34 -- so this threshold separates the stage-induced
# error from the solver's own residual on the same render.
CORRECTION_TRIGGER_DB = 2.0 * CONVERGED_DB


@dataclass
class BandVerdict:
    """What the finished master did, against what was asked."""

    asked: dict[str, float] = field(default_factory=dict)
    delivered: dict[str, float] = field(default_factory=dict)
    residual: dict[str, float] = field(default_factory=dict)
    level_offset_db: float = 0.0
    measured: bool = False
    reason: str = ""

    @property
    def worst_residual(self) -> float:
        if not self.residual:
            return 0.0
        return max(abs(v) for v in self.residual.values())

    @property
    def needs_correction(self) -> bool:
        return self.measured and self.worst_residual >= CORRECTION_TRIGGER_DB

    def correction_ask(self) -> dict[str, float]:
        """The residual, as an ask for a second EQ pass.

        Only the bands that are actually out: correcting a band already within
        tolerance spends a filter to move it inside its own measurement noise.
        """
        return {
            band: value
            for band, value in self.residual.items()
            if abs(value) >= CORRECTION_TRIGGER_DB
        }

    def report(self) -> dict:
        return {
            "measured":        self.measured,
            "asked":           {k: round(v, 2) for k, v in self.asked.items()},
            "delivered":       {k: round(v, 2) for k, v in self.delivered.items()},
            "residual":        {k: round(v, 2) for k, v in self.residual.items()},
            "levelOffsetDb":   round(self.level_offset_db, 2),
            "worstResidualDb": round(self.worst_residual, 2),
            "needsCorrection": self.needs_correction,
            "triggerDb":       CORRECTION_TRIGGER_DB,
            "reason":          self.reason,
        }


def verify_band_delivery(
    source_path: str,
    master_path: str,
    asked: dict[str, float],
) -> BandVerdict:
    """Measure what the finished master delivered on each asked band.

    The frame is the band matcher's own: the overall level change is removed
    using a power sum over THE BANDS THAT WERE ASKED ABOUT, which is what
    `derive_eq_correction(level_match=True)` did to produce the ask.  Removing
    it over all five bands instead would answer a different question and shift
    every number -- measured, 1.15 dB against 1.31 on the same pair of files.

    Never raises: a measurement that cannot be taken returns `measured=False`,
    so a failed probe costs the correction and not the master.
    """
    wanted = {
        band: float(value)
        for band, value in (asked or {}).items()
        if band in BAND_DEFINITIONS
    }
    if not wanted:
        return BandVerdict(reason="nothing was asked for")
    if len(wanted) < 2:
        # With one band in the frame, the level offset is that band's own
        # change and the comparison returns 0.00 for it, always.  Measured:
        # a master boosted +6 dB at 9 kHz, verified against a single `air`
        # ask, reported air delivered +0.00.  Refusing is the only honest
        # answer; reporting 0.00 would be a guard that can never fire.
        return BandVerdict(
            asked=wanted,
            reason=(f"only {len(wanted)} band asked for; the level offset "
                    "would absorb its whole change"),
        )

    try:
        before = measure_band_profile(source_path)
        after = measure_band_profile(master_path)
    except Exception as exc:                        # noqa: BLE001
        log("WARN", f"[band-verify] measurement failed: {exc}")
        return BandVerdict(asked=wanted, reason=f"measurement failed: {exc}")
    if not before or not after:
        return BandVerdict(
            asked=wanted,
            reason="band measurement unavailable (numpy/soundfile?)",
        )

    frame = {band: before[band] for band in wanted if band in before}
    target_frame = {band: after[band] for band in wanted if band in after}
    if len(frame) != len(wanted) or len(target_frame) != len(wanted):
        return BandVerdict(
            asked=wanted,
            reason="a band is missing from one side of the comparison",
        )

    offset = band_level_offset_db(frame, target_frame)
    if offset is None:
        return BandVerdict(asked=wanted, reason="level offset unavailable")

    delivered = {
        band: after[band] - (before[band] + offset) for band in wanted
    }
    residual = {band: wanted[band] - delivered[band] for band in wanted}
    verdict = BandVerdict(
        asked=wanted, delivered=delivered, residual=residual,
        level_offset_db=offset, measured=True,
    )
    verdict.reason = (
        f"worst band {verdict.worst_residual:.2f} dB from its ask "
        f"(trigger {CORRECTION_TRIGGER_DB:.2f} dB)"
    )
    return verdict


def describe(verdict: BandVerdict) -> str:
    if not verdict.measured:
        return f"[band-verify] not measured — {verdict.reason}"
    bands = ", ".join(
        f"{band} {verdict.asked[band]:+.2f}→{verdict.delivered[band]:+.2f}"
        for band in verdict.asked
    )
    tail = (f"; correcting {sorted(verdict.correction_ask())}"
            if verdict.needs_correction else "; within tolerance")
    return f"[band-verify] {bands}{tail}"
