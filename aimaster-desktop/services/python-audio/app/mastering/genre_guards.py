"""What a genre refuses to do to a band, and why it refused.

The band matcher produces a per-band ask; the solver then makes that ask
actually land.  Both are indifferent to what the track IS.  These guards are
the genre's veto on that ask, and every one of them only ever WITHHOLDS A
BOOST -- none adds a cut, none removes anything from the audio.  That is a
deliberate limit: the three things asked for ("do not boost jazz hi-hats",
"do not make lofi's noise worse", "mind codec artefacts in pop vocals") are all
of the form "stop making X louder", and a guard that started removing noise or
cutting bands could make a track worse while reporting that it protected it.

Every refusal is returned with the number behind it, because a guard that
silently drops an ask is indistinguishable from a guard that is not running.
The band solver's own history is the argument for that: deleting the two lines
that applied its chain left every test green.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from app.mastering.genre_corpus import GENRE_CORPUS
from app.mastering.genres import Genre

# Bands where "this track is in the bottom tenth" is a statement about noise.
#
# Not all of them are.  The gap between a band's level and its quietest tenth,
# measured across 95 commercial masters, has a long low tail in some bands and
# almost none in others:
#
#     band    p10     p50     tail
#     sub    14.77   26.06   11.29
#     low     9.46   20.47   11.01
#     mid     6.16   10.59    4.43
#     pres    8.94   14.77    5.83
#     air    16.81   28.07   11.26
#
# Where the tail is 11 dB, being in the bottom tenth means this track keeps
# that band unusually close to its own floor.  Where it is 4-6 dB the
# distribution is too compressed for the bottom tenth to mean anything, and in
# `mid` the window is not measuring a floor at all -- dense material never goes
# quiet enough there, which is why every corpus reads 6-12 dB.
#
# Measured, including mid cost a real boost: on the harsh AI fixture the guard
# refused a +0.83 dB mid move because that track's mid gap fell under 6.16 dB,
# which says it is dense, not that it is noisy.  So the guard applies to the
# three bands whose distribution can carry the claim.
NOISE_GAP_GUARDED_BANDS = ("sub", "low", "air")

# A boost is refused when this track's band sits closer to its own quietest
# tenth than 90% of commercial masters do.  Taken from the measured corpus
# rather than typed.
NOISE_GAP_FLOOR_DB: dict[str, float] = {
    band: value
    for band, value in GENRE_CORPUS["commercial"]["noiseGapP10"].items()
    if band in NOISE_GAP_GUARDED_BANDS
}

# Below this, an ask is not worth reporting a refusal for: the chain builder
# already skips a move this small (`build_multiband_eq_chain(skip_below=0.3)`),
# so refusing it would fill the report with decisions that changed nothing.
NEGLIGIBLE_DB = 0.3


@dataclass
class Refusal:
    band: str
    asked: float
    allowed: float
    guard: str
    reason: str

    def to_dict(self) -> dict:
        return {
            "band":      self.band,
            "askedDb":   round(self.asked, 2),
            "allowedDb": round(self.allowed, 2),
            "guard":     self.guard,
            "reason":    self.reason,
        }


@dataclass
class GuardResult:
    asks: dict[str, float]
    refusals: list[Refusal] = field(default_factory=list)

    @property
    def changed(self) -> bool:
        return bool(self.refusals)

    def report(self) -> dict:
        return {
            "asks":     {k: round(v, 2) for k, v in self.asks.items()},
            "refusals": [r.to_dict() for r in self.refusals],
        }


def apply_band_ceilings(
    asks: dict[str, float], genre: Genre
) -> tuple[dict[str, float], list[Refusal]]:
    """Hold each band's BOOST to this genre's ceiling for it.

    A cut passes untouched at any size.  The ceiling is a ceiling, not a
    freeze: on jazz it stops the cymbal band being lifted while still letting
    a harsh AI top end be brought down, which is what the request asked for.
    """
    kept: dict[str, float] = {}
    refusals: list[Refusal] = []
    for band, asked in asks.items():
        ceiling = genre.boost_ceiling(band)
        if ceiling is None or asked <= ceiling:
            kept[band] = asked
            continue
        if asked - ceiling < NEGLIGIBLE_DB:
            kept[band] = ceiling
            continue
        kept[band] = ceiling
        refusals.append(Refusal(
            band=band, asked=asked, allowed=ceiling, guard="band_ceiling",
            reason=(f"{genre.key} holds a {band} boost to "
                    f"{ceiling:+.1f} dB"),
        ))
    return kept, refusals


def apply_noise_floor_guard(
    asks: dict[str, float],
    noise_gaps: dict[str, float] | None,
    *,
    floors: dict[str, float] | None = None,
) -> tuple[dict[str, float], list[Refusal]]:
    """Refuse a boost on a band this track keeps close to its own noise floor.

    `noise_gaps` is `multiband.measure_noise_gap_db`.  An empty or missing
    measurement means the guard does not fire -- it cannot refuse on evidence
    it does not have, and silently refusing anyway would make every master
    quieter in the low end for want of a measurement.
    """
    if not noise_gaps:
        return dict(asks), []
    limits = NOISE_GAP_FLOOR_DB if floors is None else floors
    kept: dict[str, float] = {}
    refusals: list[Refusal] = []
    for band, asked in asks.items():
        gap = noise_gaps.get(band)
        limit = limits.get(band)
        if (asked <= 0.0 or gap is None or limit is None or gap >= limit
                or asked < NEGLIGIBLE_DB):
            kept[band] = asked
            continue
        kept[band] = 0.0
        refusals.append(Refusal(
            band=band, asked=asked, allowed=0.0, guard="noise_floor",
            reason=(f"{band} sits {gap:.1f} dB above its own quietest tenth, "
                    f"under the {limit:.1f} dB that 90% of commercial masters "
                    "keep; a boost here raises the noise with the music"),
        ))
    return kept, refusals


def apply_codec_vocal_guard(
    asks: dict[str, float],
    codec_damaged: bool | None,
) -> tuple[dict[str, float], list[Refusal]]:
    """Refuse a presence boost on a track whose codec damage was detected.

    Lead vocals and codec artefacts share the `pres` band (1100-9000 Hz), so a
    presence boost sharpens both.

    `codec_damaged` comes from `profiling/codec_artifacts.detect_codec_damage`
    and is THREE-VALUED: True, or None for "could not tell".  None does not
    fire the guard.  The detector finds MP3/AAC at 128 kbps and MP3 at 192,
    reports unknown above that, and false-alarms on 15% of clean masters, so a
    True can cost a legitimate presence boost on roughly one clean track in
    seven -- acceptable only because the cost is a boost not taken.
    """
    asked = asks.get("pres")
    if codec_damaged is not True or asked is None or asked < NEGLIGIBLE_DB:
        return dict(asks), []
    kept = dict(asks)
    kept["pres"] = 0.0
    return kept, [Refusal(
        band="pres", asked=asked, allowed=0.0, guard="codec_vocal",
        reason=("codec damage was detected, and a presence boost sharpens the "
                "artefacts along with the voice"),
    )]


def apply_genre_guards(
    asks: dict[str, float],
    genre: Genre,
    *,
    noise_gaps: dict[str, float] | None = None,
    codec_damaged: bool | None = None,
) -> GuardResult:
    """Every guard this genre carries, in order, with what each one refused.

    Order matters only in that the ceilings run first: a band already held to
    0.0 is no longer a boost, so the later guards have nothing to refuse on it
    and the report names one reason instead of two for the same decision.
    """
    current = {k: float(v) for k, v in (asks or {}).items()}
    refusals: list[Refusal] = []

    current, got = apply_band_ceilings(current, genre)
    refusals.extend(got)

    if genre.protect_noise_floor:
        current, got = apply_noise_floor_guard(current, noise_gaps)
        refusals.extend(got)

    if genre.codec_vocal_guard:
        current, got = apply_codec_vocal_guard(current, codec_damaged)
        refusals.extend(got)

    return GuardResult(asks=current, refusals=refusals)


def describe(result: GuardResult) -> str:
    if not result.refusals:
        return "[genre-guard] nothing refused"
    parts = "; ".join(
        f"{r.band} {r.asked:+.2f}→{r.allowed:+.2f} ({r.guard})"
        for r in result.refusals
    )
    return f"[genre-guard] {parts}"
