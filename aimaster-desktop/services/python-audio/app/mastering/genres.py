"""The six genres, what each one targets, and what each one refuses to do.

This replaces choosing a mastering CHARACTER (balanced / warm / bright /
punch / loud / natural / kpop_loud) with choosing what the track IS.  The
reason is in the measurements, not in taste: every input used to be matched
against the Billboard chart's band medians regardless of the style picked,
because `default_band_match.DEFAULT_PRESET` was `streaming_safe` and the style
name never reached it.  On pop that is right.  On lofi, measured over 49 AI
lofi tracks, the chart target asks for about +8 dB of presence and +14 dB of
air -- the default path was undoing the genre.

WHAT EACH GENRE'S TARGET RESTS ON, stated per genre in `band_target_basis`
and summarised here:

    POP     the Billboard chart medians, measured (95 masters)
    KPOP    the same, because the chart corpus contains K-pop and nothing
            separates them; the shape is NOT separately measured
    JPOP    the same, with the same caveat
    LOFI    the measured median of 49 AI lofi tracks, minus `air`
    JAZZ    nothing.  No jazz corpus exists, AI or commercial, so this genre
            does not push the balance anywhere
    AMBIENT nothing, for the same reason

A genre with no corpus gets NO band target rather than the chart's.  Handing
jazz and ambient a pop target would be the lofi mistake again, and "we have
not measured this" is a thing a preset can say by leaving the key out -- the
same device `reference_presets.py` already uses for `sub`, whose spread across
the chart is 26 dB.

GUARDS ARE THE PART THAT IS GENRE KNOWLEDGE.  A target says where to go; a
guard says what must never happen on the way, and each one here exists because
something measurable was going wrong:

    `band_boost_ceiling_db` -- air
        Measured on an AI jazz master, against the source's own balance:
        +2.5 dB at 8-11 kHz, +3.9 at 11-14, +4.8 at 14-17, rising with
        frequency.  Two separate causes: AI pop output already sits +4.43 dB
        above commercial masters in air (74 tracks against 95), and
        `eq.py:_build_base_eq` then adds `highshelf=f=12000` to EVERY style,
        including the ones whose overlay is empty.  Cymbals and hi-hats live
        exactly there.  For jazz, lofi and ambient this ceiling is 0.0: the
        air band may be cut, never boosted.

    `band_boost_ceiling_db` -- sub and low, on lofi and ambient
        AI lofi's sub sits 19.45 dB above its own noise floor, against 26.06
        for commercial masters and 27.03 for AI pop -- 6.6 dB closer.  In those
        genres the low end is where the noise lives, so boosting it raises the
        noise with the music.

    `protect_noise_floor`
        The per-track half of the same problem, and a separate mechanism
        because the genre ceilings above cannot see an individual track.  A
        single absolute threshold does not work here: measured, the gap
        between a band's level and its quietest tenth runs

            commercial p10   sub 14.77   low 9.46   mid 6.16   pres 8.94   air 16.81

        and `mid` sits at 6-12 dB in EVERY corpus, because dense material never
        goes quiet enough for that window to be a noise floor at all.  So the
        threshold is per band and taken from the commercial corpus's p10: a
        boost is refused when this track's band is closer to its own floor
        than 90% of commercial masters are.  On the worst tenth of lofi that
        fires on air (11.08 against 16.81); on lofi's presence it does not
        (17.77 against 8.94), which is correct -- lofi's presence is quiet,
        not noisy.

        BOTH refuse a boost rather than removing noise, and that distinction is
        deliberate: in lofi and ambient the noise is often the point (vinyl
        crackle, tape hiss), so taking it out would be a worse error than
        leaving it.

    `codec_vocal_guard`
        Lead vocals live in `pres` (1100-9000 Hz), which is also where codec
        damage shows.  Where the detector in `profiling/codec_artifacts.py`
        finds damage, boosting presence sharpens the artefacts along with the
        voice, so the boost is refused.  The detector is honest about its
        reach: it finds MP3/AAC at 128 kbps and MP3 at 192, says "unknown"
        above that, and false-alarms on 15% of clean masters -- so this guard
        can cost a legitimate presence boost on about one clean track in
        seven.  It only ever withholds a boost; it never adds a cut.

WHAT THE HI-HAT ASK DID NOT BECOME.  "Do not boost the hi-hat band" is
implemented as a ceiling on the `air` band, not as a notch at a hi-hat
frequency.  A notch needs to know where the hi-hats are in this track, and
nothing here measures that; the band ceiling needs only the band table, and
the measurement above says the whole 9-20 kHz region is what was rising.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from app.mastering.genre_corpus import GENRE_CORPUS
from app.mastering.reference_presets import REFERENCE_PRESETS

# The chart medians, taken from the preset that IS them rather than copied.
# `streaming_safe`'s targetBands were anchored to the Billboard Hot 100 band
# medians; see reference_presets.py.  Copying the numbers here would give them
# a second home to drift from.
_CHART_BANDS: dict[str, float] = dict(
    REFERENCE_PRESETS["streaming_safe"]["targetBands"]
)

# The streaming normalisation target.  Used as the default wherever no corpus
# says otherwise, because it is a published platform standard and not a guess.
_STREAMING_LUFS = -14.0

# Bands whose spread across their own corpus is too wide for one number to
# mean anything.  Leaving a key out skips that band's correction entirely.
#
#   commercial sub   26.1 dB p10..p90
#   lofi       air   24.0 dB p10..p90
#
# Both are four to ten times the other bands' spreads in the same corpus.
_UNCLAIMABLE: dict[str, tuple[str, ...]] = {
    "pop":   ("sub",),
    "kpop":  ("sub",),
    "jpop":  ("sub",),
    "lofi":  ("sub", "air"),
}


def _lofi_bands() -> dict[str, float]:
    """The lofi target, in the same absolute frame as the chart presets.

    The lofi corpus was measured as a SHAPE (each band against that file's own
    power-weighted mean) because shapes survive a level difference and absolute
    dBFS does not.  The chart presets are absolute.  So the lofi shape is
    placed on the chart's anchor: the two are made to agree at `mid`, the band
    whose spread is smallest in both corpora, and every other band keeps its
    measured distance from it.

    Anchoring at `mid` rather than at the power-weighted mean is a choice, and
    a conservative one: it leaves the band that carries most of the music where
    the chart puts it and lets the genre's character show in the bands around
    it, instead of sliding the whole genre up or down by an amount no corpus
    measured.
    """
    lofi = GENRE_CORPUS["lofi_ai"]["shapeP50"]
    offset = _CHART_BANDS["mid"] - lofi["mid"]
    return {
        band: round(value + offset, 2)
        for band, value in lofi.items()
        if band not in _UNCLAIMABLE["lofi"]
    }


def _chart_bands(genre_key: str) -> dict[str, float]:
    return {
        band: value
        for band, value in _CHART_BANDS.items()
        if band not in _UNCLAIMABLE.get(genre_key, ())
    }


@dataclass(frozen=True)
class Genre:
    """One genre: where it aims, and what it will not do to get there."""

    key: str
    name: str

    # Old style ids that become this genre.  The user's saved projects and
    # settings carry those names; an unknown style used to fall through to
    # "balanced" in six separate tables, so the mapping is explicit and
    # tested rather than left to a default.
    legacy_styles: tuple[str, ...]

    target_lufs: float
    limiter_strength: str

    # Absolute per-band dBFS, or None for "this genre pushes nothing".
    band_target: dict[str, float] | None
    band_target_basis: str

    # ── guards ────────────────────────────────────────────────────────────
    # Per-band ceilings on a BOOST, in dB.  A band absent from the dict has no
    # ceiling; a band at 0.0 may be cut but never boosted.  Cuts always pass,
    # because every ask here was "stop making X louder", not "freeze X".
    band_boost_ceiling_db: dict[str, float] = field(default_factory=dict)
    protect_noise_floor: bool = False
    codec_vocal_guard: bool = False

    # The DSP character this genre inherits, by the name of the entry in
    # eq._STYLE_OVERLAYS / dynamics._STYLE_COMP / effects / dynamic_eq.
    # These tables are not re-tuned here: moving the preset names and
    # re-tuning the DSP in one change would make it impossible to tell which
    # half altered the sound.
    dsp_character: str = "balanced"

    notes: str = ""

    def boost_ceiling(self, band: str) -> float | None:
        """The most this genre will let `band` be boosted, or None for no cap."""
        return self.band_boost_ceiling_db.get(band)

    def forbids_air_boost(self) -> bool:
        return self.band_boost_ceiling_db.get("air") == 0.0


GENRES: dict[str, Genre] = {
    "pop": Genre(
        key="pop",
        name="Pop",
        legacy_styles=("balanced", "natural"),
        target_lufs=_STREAMING_LUFS,
        limiter_strength="medium",
        band_target=_chart_bands("pop"),
        band_target_basis=(
            "Billboard Hot 100 band medians, measured over 95 masters; `sub` "
            "left out because its spread across that corpus is 26.1 dB"
        ),
        codec_vocal_guard=True,
        dsp_character="balanced",
        notes=(
            "`natural` migrates here as well.  It was the minimum-intervention "
            "character rather than a genre, and pop is the general case; the "
            "difference a project will hear is that the band target now "
            "applies, which on chart-shaped material asks for nothing."
        ),
    ),
    "kpop": Genre(
        key="kpop",
        name="K-Pop",
        legacy_styles=("kpop_loud", "loud", "punch"),
        target_lufs=-9.0,
        limiter_strength="high",
        band_target=_chart_bands("kpop"),
        band_target_basis=(
            "the chart medians, NOT separately measured: the Billboard corpus "
            "contains K-pop and nothing in it separates the genre out, so "
            "this is pop's target wearing a second label until a K-pop "
            "corpus exists"
        ),
        codec_vocal_guard=True,
        dsp_character="kpop_loud",
        notes=(
            "-9.0 LUFS and the waived true-peak ceiling are carried from the "
            "shipped `kpop_loud`, not chosen here; see "
            "tp_ceiling.TP_CEILING_WAIVED_STYLES."
        ),
    ),
    "jpop": Genre(
        key="jpop",
        name="J-Pop",
        legacy_styles=("bright",),
        target_lufs=-11.0,
        limiter_strength="medium",
        band_target=_chart_bands("jpop"),
        band_target_basis=(
            "the chart medians, NOT separately measured -- no J-pop corpus "
            "exists on either side"
        ),
        codec_vocal_guard=True,
        dsp_character="bright",
        notes=(
            "-11.0 LUFS sits between pop's streaming target and K-pop's and "
            "is NOT measured; no J-pop corpus exists to set it from."
        ),
    ),
    "jazz": Genre(
        key="jazz",
        name="Jazz",
        legacy_styles=(),
        target_lufs=_STREAMING_LUFS,
        limiter_strength="low",
        band_target=None,
        band_target_basis=(
            "none.  No jazz corpus exists, AI or commercial, so this genre "
            "does not push the band balance anywhere -- which is also the "
            "direct fix for the measured +4.8 dB at 14-17 kHz, since most of "
            "that came from an air ask plus the base EQ's 12 kHz shelf"
        ),
        band_boost_ceiling_db={"air": 0.0},
        dsp_character="natural",
        notes=(
            "The cymbal ceiling is the whole point of this genre's entry.  "
            "Measured on an AI jazz master: +2.5 dB at 8-11 kHz, +3.9 at "
            "11-14, +4.8 at 14-17, against the source's own balance."
        ),
    ),
    "lofi": Genre(
        key="lofi",
        name="Lo-Fi",
        legacy_styles=("warm",),
        target_lufs=_STREAMING_LUFS,
        limiter_strength="low",
        band_target=_lofi_bands(),
        band_target_basis=(
            "the measured median of 49 AI lofi tracks, placed on the chart's "
            "anchor at `mid`; `air` left out because its spread is 24.0 dB "
            "and `sub` for the same reason the chart presets leave it out"
        ),
        band_boost_ceiling_db={"air": 0.0, "sub": 0.0, "low": 0.0},
        protect_noise_floor=True,
        dsp_character="warm",
        notes=(
            "Lofi measures 14.7 dB darker and 8.2 dB less present than the "
            "chart.  That is the genre, and the chart target was asking the "
            "engine to remove it."
        ),
    ),
    "ambient": Genre(
        key="ambient",
        name="Ambient",
        legacy_styles=(),
        target_lufs=-16.0,
        limiter_strength="low",
        band_target=None,
        band_target_basis=(
            "none.  No ambient corpus exists on either side, and ambient is "
            "no more pop-shaped than lofi is, so pushing it toward the chart "
            "would repeat the lofi mistake"
        ),
        band_boost_ceiling_db={"air": 0.0, "sub": 0.0, "low": 0.0},
        protect_noise_floor=True,
        dsp_character="natural",
        notes=(
            "-16.0 LUFS is NOT measured.  It is quieter than the streaming "
            "target on the reasoning that ambient is listened to as a "
            "background at low level, which is an argument and not a "
            "measurement; the user can set any target."
        ),
    ),
}

GENRE_KEYS = tuple(GENRES)
DEFAULT_GENRE = "pop"


def resolve_genre(name: str | None) -> Genre:
    """The genre for a name, accepting the old style ids.

    Falls back to `DEFAULT_GENRE` so an unrecognised name cannot stop a
    master, and the caller can tell the two apart with `is_legacy_style`.
    """
    if name:
        key = str(name).strip().lower()
        if key in GENRES:
            return GENRES[key]
        for genre in GENRES.values():
            if key in genre.legacy_styles:
                return genre
    return GENRES[DEFAULT_GENRE]


def is_legacy_style(name: str | None) -> bool:
    if not name:
        return False
    key = str(name).strip().lower()
    return key not in GENRES and any(
        key in genre.legacy_styles for genre in GENRES.values()
    )


def legacy_migration_map() -> dict[str, str]:
    """Every old style id, and the genre it becomes."""
    return {
        style: genre.key
        for genre in GENRES.values()
        for style in genre.legacy_styles
    }


def describe(genre: Genre) -> str:
    bands = (", ".join(f"{k} {v:+.2f}" for k, v in genre.band_target.items())
             if genre.band_target else "no band target")
    guards = [
        "boost ≤ " + ", ".join(
            f"{band} {ceiling:+.1f} dB"
            for band, ceiling in genre.band_boost_ceiling_db.items()
        ) if genre.band_boost_ceiling_db else "",
        "noise floor protected" if genre.protect_noise_floor else "",
        "codec vocal guard" if genre.codec_vocal_guard else "",
    ]
    kept = [g for g in guards if g]
    return (f"[genre] {genre.key}: {genre.target_lufs:+.1f} LUFS, {bands}"
            + (f"; {', '.join(kept)}" if kept else ""))
