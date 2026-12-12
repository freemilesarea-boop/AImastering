"""What AI output and commercial masters actually measure, per genre.

Every number here came out of `measure_band_profile` -- the engine's own band
measurement, not a second implementation of it.  The audio never left the
machine it sits on; a copy of `_band_rms_db` and `BAND_DEFINITIONS` was run
there and proved to agree with the engine to 0.01 dB in all five bands on a
deterministic pink-noise fixture both machines generated (air -27.94,
low -25.56, mid -24.30, pres -23.74, sub -28.01, identical).

WHAT WAS MEASURED, AND WHAT WAS NOT.  Three corpora:

    POP          74 AI-generated pop tracks
    LOFI         49 AI-generated lofi tracks
    COMMERCIAL   95 masters from the Billboard Hot 100 (2026-03-28 chart),
                 the same set behind profiling/references/billboard-hot100

There is NO corpus for kpop, jpop, jazz or ambient -- not AI output, not
commercial. Zero files on either side. So four of the six genres have no
measured band shape, and `genres.py` says so for each of them rather than
quietly carrying a number somebody typed. The last time hand-typed genre
shapes shipped, eight presets behaved identically in the top two bands and
nobody noticed until the cells were counted; see the header of
reference_presets.py.

SHAPES ARE LEVEL-REMOVED.  Each band is given against that file's own
power-weighted mean across the five bands, so a loud file and a quiet file
with the same balance read the same. Absolute dBFS would make these a
measurement of how loud each folder happens to be.

THE TWO FINDINGS THAT DROVE THE GENRE SPLIT:

1.  AI POP SITS +4.43 dB ABOVE COMMERCIAL IN AIR (median of 74 against median
    of 95). The engine then adds `highshelf=f=12000:g=+2.0` from
    `eq.py:_build_base_eq` on top, for every style, including the ones whose
    overlay is empty. Measured end to end on an AI jazz track, the master came
    out +2.5 dB at 8-11 kHz, +3.9 at 11-14 and +4.8 at 14-17 against the
    source's own balance, rising monotonically. The harsh top end is not one
    track's bad luck.

2.  LOFI IS 14.7 dB DARKER AND 8.2 dB LESS PRESENT THAN THE CHART, AND THAT IS
    THE GENRE. Feeding it the chart-median target -- which is what every input
    got before genres existed -- makes the band matcher ask for about +8 dB of
    presence and +14 dB of air, which the 2.5 dB clamp then delivers as far as
    it can. The default path was actively undoing lofi.

A SPREAD WORTH RESPECTING.  Lofi's air runs p10 -44.90 to p90 -20.90: a 24 dB
spread, the widest in this table. A single air number for lofi is a weak
claim, so `genres.py` treats these as a direction under a cap rather than a
point to chase, and the per-band clamp is what keeps a wrong direction cheap.
"""

from __future__ import annotations

# Band keys are app/mastering/multiband.py BAND_DEFINITIONS keys.

CORPUS_FIXTURE_AGREEMENT = {
    # The pink-noise fixture both machines measured, identically.  Kept so a
    # future re-measurement can prove its own copy still agrees before it
    # replaces anything here.
    "fixture": "anoisesrc=color=pink:seed=20261211:duration=30:sample_rate=44100",
    "bands": {"sub": -28.01, "low": -25.56, "mid": -24.30,
              "pres": -23.74, "air": -27.94},
}

# measured 2026-12-11
GENRE_CORPUS: dict[str, dict] = {
    "pop_ai": {
        "n": 74,
        "what": "AI-generated pop",
        "shapeP50": {"sub": -10.238, "low": 3.793, "mid": 2.704,
                     "pres": -3.213, "air": -11.914},
        "shapeP10": {"sub": -15.485, "low": 1.765, "mid": 1.002,
                     "pres": -6.230, "air": -16.285},
        "shapeP90": {"sub": -3.103, "low": 4.880, "mid": 4.561,
                     "pres": 0.132, "air": -9.350},
        "noiseGapP50": {"sub": 27.03, "low": 21.56, "mid": 11.16,
                        "pres": 17.93, "air": 33.16},
        "noiseGapP10": {"sub": 16.85, "low": 12.28, "mid": 7.08,
                        "pres": 12.20, "air": 19.26},
        "hfFlatness": {"p10": 0.344, "p50": 0.566, "p90": 0.685},
        "lra": {"p10": 3.4, "p50": 4.6, "p90": 6.3, "min": 2.6, "max": 11.9},
    },
    "lofi_ai": {
        "n": 49,
        "what": "AI-generated lofi",
        "shapeP50": {"sub": -12.121, "low": 5.629, "mid": 0.643,
                     "pres": -11.654, "air": -31.061},
        "shapeP10": {"sub": -16.426, "low": 3.738, "mid": -0.781,
                     "pres": -14.610, "air": -44.903},
        "shapeP90": {"sub": -8.230, "low": 6.044, "mid": 3.723,
                     "pres": -9.216, "air": -20.899},
        "noiseGapP50": {"sub": 19.45, "low": 21.59, "mid": 11.84,
                        "pres": 30.29, "air": 22.22},
        "noiseGapP10": {"sub": 16.38, "low": 14.41, "mid": 7.22,
                        "pres": 17.77, "air": 11.08},
        "hfFlatness": {"p10": 0.300, "p50": 0.418, "p90": 0.661},
        "lra": {"p10": 2.6, "p50": 4.1, "p90": 6.6, "min": 2.0, "max": 8.0},
    },
    "commercial": {
        "n": 95,
        "what": "Billboard Hot 100 masters, 2026-03-28 chart",
        # Integrated loudness, ffmpeg ebur128, whole files.
        #
        # WORTH READING BEFORE SETTING A DEFAULT: the chart is mastered at
        # -8.20 LUFS, nearly 6 dB above the -14.0 streaming normalisation
        # target that `genres.py` uses as its default.  The two numbers answer
        # different questions -- -14.0 is where Spotify normalises TO, -8.20 is
        # where these records were actually made -- and a master delivered at
        # -14.0 next to a chart track sounds quieter until the platform
        # normalises both.  The default stays at the published standard
        # because that is a standard rather than a preference; this number is
        # here so changing it is a one-line decision with evidence behind it.
        "integratedLufs": {"p10": -10.20, "p50": -8.20, "p90": -6.80,
                           "min": -13.00, "max": -4.10},
        # Loudness range, ffmpeg ebur128, whole files.
        #
        # This is the reference point for "how much dynamic range should a
        # master have", and it says the engine's own `_MIN_LRA = 4.0` is close
        # to the chart's p25 rather than arbitrary -- but also that the chart
        # itself runs down to 1.2 LU, so 4.0 is not a floor every record
        # clears.
        "lra": {"p10": 3.0, "p50": 5.5, "p90": 9.6, "min": 1.2, "max": 12.9},
        "shapeP50": {"sub": -8.127, "low": 3.442, "mid": 2.107,
                     "pres": -3.417, "air": -16.339},
        "shapeP10": {"sub": -22.699, "low": -0.688, "mid": -1.921,
                     "pres": -8.339, "air": -21.519},
        "shapeP90": {"sub": 3.446, "low": 5.616, "mid": 4.923,
                     "pres": -0.805, "air": -13.353},
        "noiseGapP50": {"sub": 26.06, "low": 20.47, "mid": 10.59,
                        "pres": 14.77, "air": 28.07},
        "noiseGapP10": {"sub": 14.77, "low": 9.46, "mid": 6.16,
                        "pres": 8.94, "air": 16.81},
        "hfFlatness": {"p10": 0.437, "p50": 0.590, "p90": 0.712},
    },
}

BAND_ORDER = ("sub", "low", "mid", "pres", "air")


def ai_deviation(ai_key: str, reference_key: str = "commercial") -> dict[str, float]:
    """How far an AI corpus's median balance sits from a reference corpus's.

    Positive means the AI side has MORE of that band.  This is the number a
    genre target wants: the correction is its negative.
    """
    ai = GENRE_CORPUS[ai_key]["shapeP50"]
    ref = GENRE_CORPUS[reference_key]["shapeP50"]
    return {
        band: round(ai[band] - ref[band], 3)
        for band in BAND_ORDER
        if band in ai and band in ref
    }


def spread(corpus_key: str, band: str) -> float:
    """p90 - p10 for one band: how much a single number for it is worth.

    Lofi's air returns 24.00 here, which is why that target is a capped
    direction and not a point.
    """
    corpus = GENRE_CORPUS[corpus_key]
    return round(corpus["shapeP90"][band] - corpus["shapeP10"][band], 3)
