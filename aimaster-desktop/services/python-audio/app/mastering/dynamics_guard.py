"""Stop the glue compressor flattening a track that has nothing left to flatten.

`pipeline.py` has said since it was written that

    Over-compression is forbidden — LRA must stay above 4 LU

and `_MIN_LRA = 4.0` sits next to that line.  Both are true as intentions and
neither is enforced: the engine measures the output's LRA, warns when it is
under 4, and ships the file.  Two masters rendered from the app came out at
1.8 and 2.4 LU.

WHAT CAN AND CANNOT BE FIXED HERE.  The 4.0 LU floor is unreachable on these
inputs, and that is measured rather than argued.  On a jazz source of 2.5 LU,
the chain was run with every dynamics setting swept:

    stage / setting            jazz (src 2.5 LU)   pop (src 3.2 LU)
    EQ only                          3.1                 3.0
    + dynamic EQ                     3.5                 3.1
    + COMPRESSOR ratio 1.6           2.5                 2.6
    + soft clipper                   2.5                 2.6
    + LOUDNORM                       1.9                 2.4
    + limiter                        1.9                 2.4

    whole chain, compressor ratio 1.0 (off)   2.4         2.6
    whole chain, compressor ratio 1.3         2.1          --
    whole chain, compressor ratio 1.6         1.9         2.4
    whole chain, compressor ratio 2.0         1.7          --

Turning the compressor off entirely gets jazz to 2.4 LU, not 4.0.  Nothing in
the dynamics can manufacture range that the input does not have, so the
enforceable rule is not a floor on the output -- it is a CEILING ON THE LOSS,
which is what this module implements.

WHAT THE SWEEP SAYS.  The compressor's ratio maps onto output LRA almost
linearly (2.4 / 2.1 / 1.9 / 1.7 for 1.0 / 1.3 / 1.6 / 2.0), so it is the knob.
The soft clipper and the final limiter cost ~0.0 LU and are left alone;
`loudnorm`'s internal true-peak limiting costs 0.2-0.6 LU and cannot be turned
off without giving up the loudness target.  And the EQ INCREASES range, by
0.6 LU on jazz -- worth knowing before anyone blames the EQ for a flat master.

WHY THE INPUT'S OWN LRA DECIDES.  The compressor cost 1.0 LU on the 2.5 LU
source and 0.5 LU on the 3.2 LU one: the less range there is, the larger the
share it takes.  A glue compressor is for gluing a mix that moves; on a source
already flatter than the bottom tenth of commercial masters there is nothing
to glue and the ratio only costs range.  So the threshold is the commercial
corpus's own p10, taken from the measured table rather than typed.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.mastering.genre_corpus import GENRE_CORPUS

# An input flatter than the bottom tenth of commercial masters.  Below this
# there is no range for a glue compressor to glue.
LRA_ALREADY_FLAT_LU: float = float(GENRE_CORPUS["commercial"]["lra"]["p10"])

# Ratio 1.0 is unity: `acompressor` passes the signal through.  This is the
# ceiling applied to an already-flat input, because the sweep shows that is
# what preserves the range -- 2.4 LU against 1.9 at the shipped 1.6.
RATIO_PASSTHROUGH = 1.0

# The ceiling for a genre whose character IS its dynamics, whatever the input
# measures.  1.3 is the gentlest ratio the shipped tables use (`natural`), so
# this holds those genres at the softest setting the engine already had rather
# than inventing a new one.
RATIO_DYNAMIC_GENRE = 1.3

# Genres asked to keep their range.  Jazz because an unmoving jazz record is
# not a jazz record; ambient for the same reason.  Both are also the genres
# with no measured band target, so the dynamics are most of what the engine
# does to them at all.
RANGE_SENSITIVE_GENRES: frozenset[str] = frozenset({"jazz", "ambient"})


@dataclass
class DynamicsDecision:
    """The ratio ceiling, and the measured reason for it."""

    ratio_ceiling: float | None = None
    input_lra: float | None = None
    genre: str = ""
    reason: str = ""

    @property
    def applies(self) -> bool:
        return self.ratio_ceiling is not None

    def report(self) -> dict:
        return {
            "ratioCeiling": self.ratio_ceiling,
            "inputLra":     (round(self.input_lra, 2)
                             if self.input_lra is not None else None),
            "genre":        self.genre,
            "flatBelowLu":  LRA_ALREADY_FLAT_LU,
            "reason":       self.reason,
        }


def compressor_ratio_ceiling(
    input_lra: float | None,
    genre_key: str = "",
) -> DynamicsDecision:
    """How hard the glue compressor may squeeze this input, if at all.

    `input_lra` is the pipeline's own pre-master measurement.  None or a
    non-positive value means nobody measured, and then NO ceiling is applied:
    guessing that an unmeasured track is flat would quietly disable the
    compressor on every file whose loudness measurement failed.
    """
    key = (genre_key or "").strip().lower()
    measured = (input_lra if (input_lra is not None and input_lra > 0.0)
                else None)

    if measured is not None and measured < LRA_ALREADY_FLAT_LU:
        return DynamicsDecision(
            ratio_ceiling=RATIO_PASSTHROUGH, input_lra=measured, genre=key,
            reason=(f"input LRA {measured:.1f} LU is under the "
                    f"{LRA_ALREADY_FLAT_LU:.1f} LU that 90% of commercial "
                    "masters clear, so there is no range to glue and the "
                    "ratio would only spend it"),
        )

    if key in RANGE_SENSITIVE_GENRES:
        return DynamicsDecision(
            ratio_ceiling=RATIO_DYNAMIC_GENRE, input_lra=measured, genre=key,
            reason=(f"{key} is mastered for its dynamics, so the compressor "
                    f"is held to the gentlest ratio the engine has"),
        )

    return DynamicsDecision(
        input_lra=measured, genre=key,
        reason=("input has room for the glue compressor"
                if measured is not None else "input LRA was not measured"),
    )


def apply_ratio_ceiling(
    params: dict, decision: DynamicsDecision
) -> tuple[dict, float | None]:
    """A copy of `params` with its ratio held to the ceiling.

    Returns (params, original_ratio_or_None).  The original is returned rather
    than discarded so the report can say what was changed; a guard that only
    says what it allowed cannot be told from one that is not running.
    """
    if not decision.applies:
        return dict(params), None
    out = dict(params)
    current = float(out.get("ratio", 1.0))
    ceiling = float(decision.ratio_ceiling or 1.0)
    if current <= ceiling:
        return out, None
    out["ratio"] = ceiling
    return out, current


def describe(decision: DynamicsDecision, original_ratio: float | None) -> str:
    if original_ratio is None:
        return (f"[dynamics-guard] ratio unchanged — {decision.reason}"
                if decision.reason else "[dynamics-guard] ratio unchanged")
    return (f"[dynamics-guard] compressor ratio {original_ratio:.2f} → "
            f"{decision.ratio_ceiling:.2f}: {decision.reason}")
