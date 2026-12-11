"""
4-band multi-band processing for the iterative reference-matching mastering.

Bands (matches the user's spec):
    low   — 20 –   200 Hz   (sub + bass body)
    mid   — 200 –  2000 Hz  (instrument body, low vocal)
    vocal — 2000 – 5000 Hz  (lead vocal, snare, presence)
    high  — 5000 – 16000 Hz (cymbals, air, sibilance)

This module stays pragmatic: rather than building a 4-band parallel
acrossover/amix graph (which works in ffmpeg but quadruples the filter
chain length and risks phase issues at the crossovers), we use sequential
band-targeted shelving / peaking EQs.  The tonal effect is the same as
what Ozone's "EQ Match" mode does — push each band toward the reference's
energy without splitting the signal.

Multi-band *compression* is delegated to the existing dynamic-EQ presets
in `app/mastering/dynamic_eq.py`, whose bands already align with these
frequencies (boomy_low → low, muddy_lowmid → mid, harsh_highmid/vocal_
presence → vocal, sibilance/air_dynamic → high).  Vocal protection clamps
the vocal band cuts to ≤ 2.5 dB no matter what the reference asks for.
"""
from __future__ import annotations

import math
from typing import Any

from app.profiling.schema import (
    HARSH_BAND, HARSH_NEIGHBOUR_H, HARSH_NEIGHBOUR_L,
)
from app.utils.logger import log

try:
    import numpy as np
    import soundfile as sf
    HAS_SF = True
except ImportError:
    HAS_SF = False


# ── Band definitions ────────────────────────────────────────────────────────

# ── Bands derived from a measured target, not chosen ────────────────────────
#
# These were low/mid/vocal/high, four bands at (20-200, 200-2000, 2000-5000,
# 5000-16000) with peaking filters at 100/700/3000/9000 Hz.  Two things were
# wrong with that set, both measurable.
#
# FIRST, THE Q DID NOT COVER THE SPAN.  `low` carried 3.3 octaves with one
# peaking filter at 100 Hz, Q 1.0.  A requested -10 dB landed as:
#
#     25 Hz   8%     63 Hz  52%     125 Hz  81%
#     40     20%    100    100%     160     51%
#     50     32%                    200     32%
#
# A peaking filter applies roughly uniform gain across [lo, hi] only when
# Q ~ centre/(hi-lo); at Q 1.0 over 20-200 Hz it is a narrow bump sitting in
# the middle of a wide band.  Every band below now takes its Q from its own
# width instead.
#
# SECOND, AND THE REASON FOR THE SPLIT: the correction this platform needs
# CHANGES SIGN inside two of the old four bands.  Measured as 100 lossless
# commercial masters (Billboard Hot 100, shipped as
# profiling/references/billboard-hot100-2026-03-28.reference.json) minus 120
# catalogue tracks, both by extract_profile under numpy 1.26.4, relative to
# the 800-1250 Hz region:
#
#     25 Hz  +3.5   63 Hz  -3.1   1.25k +2.1   6.3k  +3.1   12.5k -4.2
#     31.5   +6.8   80     -4.1   2k    +2.2   8k    +1.1   16k   -4.9
#     40     +1.8   100    -4.0   3.15k +3.6   10k   -2.6   20k   -3.2
#                   125    -3.6
#                   160    -3.6
#
# Old `low` (20-200) must boost 25-40 Hz and cut 63-160 Hz.  Old `high`
# (5000-16000) must boost 6.3-8 kHz and cut 10-16 kHz.  One peaking filter has
# one sign, so no gain value satisfies either band.  That is not a tuning
# problem and no choice of centre or Q fixes it.
#
# So the boundaries are the measured sign changes, and every band below has a
# consistent sign in that curve — which is the property the old set lacked and
# the whole reason for renaming `vocal` to `pres`: the band that needs a boost
# runs 1.1-9 kHz, not 2-5 kHz.  Vocal protection follows the name; see
# PRESENCE_PROTECTION_KEY.
BAND_DEFINITIONS: dict[str, tuple[float, float, float, float]] = {
    # key    → (lo_hz, hi_hz, eq_centre_hz, eq_q)   Q ~ centre / (hi - lo)
    "sub":   (20.0,      45.0,     30.0,  1.2),
    "low":   (45.0,     180.0,     90.0,  0.7),
    "mid":   (180.0,   1100.0,    445.0,  0.5),
    "pres":  (1100.0,  9000.0,   3150.0,  0.4),
    "air":   (9000.0, 20000.0,  13400.0,  1.2),
}

# Which ffmpeg filter shape moves each band.  A band not listed here gets one
# `equalizer` peak at its centre frequency, which is what every band used to
# get.
#
# `air` is listed because the peak could not move it.  Asked for -2.50 dB of
# air on a real master (24-bit, 48 kHz, band RMS measured before and after with
# the overall level offset removed), the three candidates delivered:
#
#     equalizer=f=13400:t=q:w=1.20   ->  -1.20 dB air  (48% of the ask)
#     highshelf=f=10500              ->  -1.81 dB air  (72%)
#     highshelf=f=9000               ->  -1.98 dB air  (79%), pres -0.26
#
# The peak sits at 13400 Hz with a -3 dB bandwidth of 13400/1.2 = 11 kHz, which
# looks like it spans 9-20 kHz, but a peak only reaches its full gain AT f0 and
# music puts most of its 9-20 kHz energy near the bottom of that span, where
# the peak barely acts.  A shelf hinged at the band's lower edge acts on all of
# it.  The closed loop in band_match_solver.py then clears the remaining 21%;
# with the peak it could not -- pushing the peak to -6.92 dB still left the
# band at -1.82 dB and climbing ~0.05 dB per extra dB of gain.
#
# `sub` is deliberately NOT listed: the same measurement on sub came out the
# other way round, peak -1.82 dB (73%) against lowshelf=f=45 -1.42 dB (57%),
# and the shelf also spilled +0.26 dB into mid and pres.  Below 45 Hz a shelf
# has to hinge inside the audible band, so it leans on the bands above it; the
# peak stays.
#
# A key here that is not a band is a typo that would otherwise do nothing, so
# tests/test_band_filter_shape.py refuses it.
BAND_FILTER_SHAPE: dict[str, str] = {
    "air": "highshelf",
}

# The band whose BOOSTS are capped, because boosting it promotes harshness and
# sibilance while cutting it only thins the sound.  It was keyed on the literal
# "vocal"; the band is now `pres` and the guard follows it rather than silently
# switching off when the key changed.
PRESENCE_PROTECTION_KEY = "pres"

# What a presence boost is allowed to reach WHEN NOTHING CAN BE MEASURED.
#
# This used to be the rule itself: every presence boost, on every track, held
# to +2.0 dB with the stated reason "boost above +2 dB causes harshness" and no
# measurement behind it.  Measured against the shipped Billboard reference on
# twenty catalogue tracks, it was wrong in both directions.
#
# What the harshness index says about the material -- `extract.py`'s own
# measure, 2-5 kHz over the mean of 700-1500 Hz and 6-10 kHz, which the chart's
# 100 masters put at 0.3379:
#
#     8 of 20 are ALREADY harsher than the chart, 1.21x to 2.62x its index.
#       No presence boost takes them toward a commercial master.
#     11 of 20 have 3.78 to 12 dB of headroom before reaching it.
#
# What that cost in the correction the engine actually applied, chart target,
# +-4 dB band clamp, old rule against new:
#
#     2 of the 8 were being BOOSTED anyway -- +1.99 and +1.13 dB of presence
#       onto tracks at 1.21x and 1.72x the chart's harshness.  Those now get
#       0.00.  The other 6 were already receiving CUTS, which a boost cap
#       never touched, so the harm was two tracks and not eight.
#     11 of 20 were being HELD BACK at +2.0 with 3.78 to 12 dB of headroom.
#       Those now get +3.01 to +4.00, the band clamp.
#     7 of 20 are unchanged: presence already above the chart's in absolute
#       terms, so they were getting cuts either way.
#
# The waste was the larger half of it by five to one.
#
# The limit is per-track now and `presence_boost_limit_db` derives it.  This
# constant survives as the fallback for a caller with no reference to compare
# against, which is the only case where a typed number is the best available
# answer.
PRESENCE_MAX_BOOST_DB = 2.0

BAND_KEYS = list(BAND_DEFINITIONS.keys())


def measure_harshness_index(file_path: str) -> float | None:
    """
    The harshness index of a file, delegated to the profiling extractor.

    NOT reimplemented here, and that is the whole point.  The first version of
    this computed the same ratio with `_band_rms_db`, which sums a band's total
    power, while `extract._third_oct_spectrum` takes the mean power per bin --
    so a wide band and a narrow one are weighted differently and the two
    answers differed by a factor running from 0.30 to 4.02 across twelve
    catalogue tracks.  That is not an offset, it is a different measurement,
    and the number here is compared against a shipped reference's number.  One
    implementation or no comparison.

    The whole file is read, not a window, because the reference profiles were
    measured over whole files.

    None when the file cannot be read: a harshness of 0.0 and an unreadable
    file are different facts and the presence limit has to tell them apart.
    """
    if not HAS_SF:
        return None
    try:
        data, sr = sf.read(file_path, always_2d=True)
    except Exception as exc:                                        # noqa: BLE001
        log("WARN", f"[multiband] harshness read failed: {exc}")
        return None
    if data.size == 0:
        return None
    from app.profiling.extract import harshness_index_for
    try:
        return float(harshness_index_for(data, int(sr)))
    except Exception as exc:                                        # noqa: BLE001
        log("WARN", f"[multiband] harshness measure failed: {exc}")
        return None


def _peaking_gain_db(freq: float, f0: float, q: float, gain_db: float,
                     sr: float = 44100.0) -> float:
    """RBJ peaking EQ magnitude in dB at `freq` -- what ffmpeg's `equalizer` does."""
    if gain_db == 0.0:
        return 0.0
    a = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * f0 / sr
    alpha = math.sin(w0) / (2.0 * q)
    b0, b1, b2 = 1 + alpha * a, -2 * math.cos(w0), 1 - alpha * a
    a0, a1, a2 = 1 + alpha / a, -2 * math.cos(w0), 1 - alpha / a
    z = complex(math.cos(-2.0 * math.pi * freq / sr),
                math.sin(-2.0 * math.pi * freq / sr))
    h = (b0 + b1 * z + b2 * z * z) / (a0 + a1 * z + a2 * z * z)
    return 20.0 * math.log10(abs(h) + 1e-30)


def _harshness_after_boost(index: float, gain_db: float) -> float:
    """
    The harshness index this input would have after `gain_db` of presence.

    The pres band is corrected by ONE peaking filter, so the harsh region and
    both of its neighbours move -- by different amounts, because they sit at
    different distances from the filter's centre.  Taking the filter's gain at
    each region's geometric centre is the approximation here, and it is the
    right one for a Q 0.4 filter whose response is nearly flat across a third
    of an octave.
    """
    _lo, _hi, f0, q = BAND_DEFINITIONS[PRESENCE_PROTECTION_KEY]

    def at(band: tuple[float, float]) -> float:
        return _peaking_gain_db(math.sqrt(band[0] * band[1]), f0, q, gain_db)

    dh = at(HARSH_BAND)
    dn = 10.0 * math.log10(
        (10.0 ** (at(HARSH_NEIGHBOUR_L) / 10.0)
         + 10.0 ** (at(HARSH_NEIGHBOUR_H) / 10.0)) / 2.0)
    return index * 10.0 ** ((dh - dn) / 10.0)


def _harshness_headroom_db(index: float, target: float, ceiling: float = 12.0) -> float:
    """Largest presence boost whose harshness index stays at or under `target`."""
    if index <= 0.0:
        return ceiling
    # No early return for `index >= target`: the bisection below starts at 0.0
    # and only raises it when a midpoint stays under the target, which cannot
    # happen for an input already at or over it.  Verified -- 0.5, 0.9 and 1.5
    # against a target of 0.3379 all come back 0.000 -- so a guard here would
    # be a second code path to the same answer, and the kind that stops being
    # exercised and then stops being right.
    if _harshness_after_boost(index, ceiling) <= target:
        return ceiling
    lo, hi = 0.0, ceiling
    for _ in range(40):
        mid = (lo + hi) / 2.0
        if _harshness_after_boost(index, mid) <= target:
            lo = mid
        else:
            hi = mid
    return round(lo, 3)


def presence_boost_limit_db(
    input_bands: dict[str, float],
    reference_bands: dict[str, float],
    *,
    input_harshness: float | None = None,
    reference_harshness: float | None = None,
) -> float | None:
    """
    How much presence boost keeps this input no more presence-forward than the
    reference -- or None when either side cannot say.

    TWO INSTRUMENTS, AND THE BETTER ONE WINS.  When both sides carry a
    harshness index, the limit is derived from THAT: the boost at which the
    input's index would reach the reference's, found by applying the pres
    band's own peaking filter to the harsh region and its two neighbours.  The
    band ratio below is the fallback, and it is a fallback because it was
    measured being wrong:

        over all twenty catalogue tracks the two criteria agree 18/20
        over the four decisions where the band ratio CHANGES the applied
          correction: 2 right, 2 wrong

    The headline agreement is carried by the easy cases.  The four tracks it
    restrains are at 0.58x, 1.21x, 1.72x and 0.52x the chart's harshness, so
    two of them had three decibels of room it took away.  It is kept only for
    targets that carry no harshness figure -- the hand-tuned presets -- and not
    used when one is available.

    THE RULE: a track may be pushed up to the presence balance a commercial
    master has, and not past it.  Balance rather than absolute level, because
    the two files are at different loudnesses and only the ratio travels, so it
    is measured as `pres` against `mid`:

        headroom = reference(pres - mid) - input(pres - mid)

    A track already above the reference gets 0.0, and cuts are untouched --
    only boosts are dangerous here, and a track that is too presence-forward
    should come down, which the ordinary correction already does.

    WHY `pres - mid` AND NOT THE HARSHNESS INDEX.  `extract.py` measures
    harshness properly (2-5 kHz against 700-1500 and 6-10 kHz), and the right
    rule would use it -- but `reference_matching.ReferenceProfile`, which is
    what the correction path actually holds, carries five band levels and no
    spectrum.  So the question was whether the bands can stand in for it.
    Measured on twenty catalogue tracks: Pearson r +0.854 between `pres - mid`
    and log harshness, and the two criteria agree on which side of the chart a
    track sits for 18 of 20.  Both disagreements go the same way -- `pres -
    mid` says "already above" where harshness says "not yet" -- so the band
    version withholds a boost the spectral one would allow, which is the
    direction an approximation is allowed to be wrong in.

    None rather than a number when a band is missing: the caller decides what
    an unmeasurable track gets, and it should not be this function's silent
    default.
    """
    if (input_harshness is not None and reference_harshness is not None
            and math.isfinite(input_harshness) and math.isfinite(reference_harshness)):
        return _harshness_headroom_db(input_harshness, reference_harshness)

    mid = "mid"
    pres = PRESENCE_PROTECTION_KEY
    for side in (input_bands, reference_bands):
        if not side or pres not in side or mid not in side:
            return None
    try:
        got = float(input_bands[pres]) - float(input_bands[mid])
        want = float(reference_bands[pres]) - float(reference_bands[mid])
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(got) and math.isfinite(want)):
        return None
    return max(0.0, want - got)


# ── Measurement ─────────────────────────────────────────────────────────────

def _band_rms_db(mono, sr: int, lo_hz: float, hi_hz: float) -> float:
    """RMS energy (dBFS) of a mono signal restricted to [lo_hz, hi_hz]."""
    if mono.size == 0:
        return -120.0
    n = len(mono)
    spec = np.fft.rfft(mono)
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    mask = (freqs >= lo_hz) & (freqs <= hi_hz)
    spec_band = np.zeros_like(spec)
    spec_band[mask] = spec[mask]
    filtered = np.fft.irfft(spec_band, n=n)
    rms = float(np.sqrt(np.mean(filtered ** 2)))
    return round(20.0 * math.log10(max(rms, 1e-12)), 2)


def measure_noise_gap_db(
    file_path: str,
    max_seconds: float = 60.0,
    window_ms: float = 50.0,
    quantile: float = 0.10,
) -> dict[str, float]:
    """{band → how far that band sits ABOVE its own quietest tenth}, in dB.

    A noise floor is what is left when the music stops, and finding it by
    detecting silence fails on material that never stops.  Taking a quantile of
    short-window band RMS needs no silence detection: the quiet windows ARE the
    gaps, and in a track with no gaps the quantile is simply its quietest
    passage, which is the honest answer to "how low does this band get".

    The RETURNED VALUE IS A GAP, not a level, so it survives a level change --
    which matters because it is compared against percentiles measured on
    commercial masters that are 6 dB louder than anything this engine outputs
    by default.

    What the number does NOT mean: a small gap in `mid` is not noise.  Measured
    across three corpora, `mid` sits 6-12 dB above its quietest tenth in all of
    them, because dense material never goes quiet enough there.  The thresholds
    in genre_guards.py are per band for exactly this reason.
    """
    if not HAS_SF:
        return {}
    try:
        data, sr = sf.read(file_path, always_2d=True, dtype="float32")
    except Exception as exc:
        log("WARN", f"[multiband] read failed: {exc}")
        return {}
    if data.size == 0:
        return {}
    mono = np.mean(data[: int(max_seconds * sr)], axis=1).astype(np.float32)
    win = max(1, int(sr * window_ms / 1000.0))
    n_win = len(mono) // win
    if n_win < 10:
        # Fewer than ten windows is not a distribution; refusing to answer is
        # better than a quantile over three numbers, which the guard would
        # then act on.
        return {}
    n = len(mono)
    spec = np.fft.rfft(mono)
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    out: dict[str, float] = {}
    for key, (lo, hi, _c, _q) in BAND_DEFINITIONS.items():
        mask = (freqs >= lo) & (freqs <= min(hi, sr / 2.0 - 1.0))
        spec_band = np.zeros_like(spec)
        spec_band[mask] = spec[mask]
        filtered = np.fft.irfft(spec_band, n=n)[: n_win * win]
        frames = filtered.reshape(n_win, win)
        rms = np.sqrt(np.mean(frames ** 2, axis=1))
        floor = max(float(np.quantile(rms, quantile)), 1e-12)
        overall = max(float(np.sqrt(np.mean(filtered ** 2))), 1e-12)
        out[key] = round(20.0 * math.log10(overall / floor), 2)
    return out


def measure_band_profile(file_path: str, max_seconds: float = 60.0) -> dict[str, float]:
    """Return {band_key → RMS_dBFS} for every band in BAND_DEFINITIONS."""
    if not HAS_SF:
        return {}
    try:
        data, sr = sf.read(file_path, always_2d=True, dtype="float32")
    except Exception as exc:
        log("WARN", f"[multiband] read failed: {exc}")
        return {}
    if data.size == 0:
        return {}
    max_samples = int(max_seconds * sr)
    mono = np.mean(data[:max_samples], axis=1).astype(np.float32)
    nyquist = sr / 2.0
    out: dict[str, float] = {}
    for key, (lo, hi, _c, _q) in BAND_DEFINITIONS.items():
        out[key] = _band_rms_db(mono, sr, lo, min(hi, nyquist - 1.0))
    return out


# ── EQ chain builder ────────────────────────────────────────────────────────

def build_multiband_eq_chain(
    band_deltas_db: dict[str, float],
    *,
    skip_below: float = 0.3,
    protection_log: list[dict] | None = None,
    presence_boost_limit: float | None = None,
) -> tuple[str, list[dict[str, Any]]]:
    """
    Translate a per-band gain delta dict into an ffmpeg filter string.

    Each band gets one `equalizer` peak filter at its centre frequency.
    Presence-band BOOSTs are held to `presence_boost_limit`; cuts pass, because
    cutting presence only thins the sound while boosting it promotes harshness
    and sibilance.

    `presence_boost_limit` is what `presence_boost_limit_db` measured for this
    input against its reference.  None means nobody measured, and then
    PRESENCE_MAX_BOOST_DB stands in -- see that constant for what the typed
    number was getting wrong when it was the rule rather than the fallback.

    Returns (filter_string, applied_list).  applied_list is one dict per
    band describing the actual gain that ended up applied (after clamps).
    """
    parts: list[str] = []
    applied: list[dict[str, Any]] = []

    measured = presence_boost_limit is not None
    pres_limit = (float(presence_boost_limit) if measured
                  else PRESENCE_MAX_BOOST_DB)

    for key, gain_db in band_deltas_db.items():
        if key not in BAND_DEFINITIONS:
            continue
        if abs(gain_db) < skip_below:
            continue
        lo, hi, centre, q = BAND_DEFINITIONS[key]

        clamped = float(gain_db)
        # Presence-band protection.
        #
        # This used to read `key == "vocal"` with a second condition on
        # VOCAL_PROTECTION.BAND_LOW_HZ.  Renaming the band would have turned the
        # guard off silently -- the branch would simply stop matching and every
        # boost would pass -- so it keys on PRESENCE_PROTECTION_KEY now, which
        # lives next to the band table it refers to.  The old lower-bound check
        # is dropped because the band's own `lo` (1100 Hz) is already inside the
        # region it was approximating.
        if (key == PRESENCE_PROTECTION_KEY and clamped > pres_limit):
            if protection_log is not None:
                protection_log.append({
                    "where":    f"reference_match.presence_boost@{centre}Hz",
                    "original": gain_db,
                    "clamped":  pres_limit,
                    "reason":   (
                        (f"presence protection: this input is already "
                         f"{-pres_limit:+.2f} dB past the reference's presence "
                         "balance, so a boost would make it harsher than the "
                         "reference") if measured and pres_limit <= 0.0
                        else (f"presence protection: measured headroom to the "
                              f"reference's presence balance is "
                              f"+{pres_limit:.2f} dB") if measured
                        else (f"presence protection: no reference to measure "
                              f"against, holding at +{pres_limit} dB")
                    ),
                })
            clamped = pres_limit

        # Filter shape.  Peak at the band centre unless BAND_FILTER_SHAPE says
        # otherwise -- see that table for the measurement behind each entry.
        shape = BAND_FILTER_SHAPE.get(key, "peak")
        if shape == "highshelf":
            # Hinged at the band's LOWER edge, so the shelf's flat region is
            # the band and its transition falls below it.
            node = f"highshelf=f={lo:.0f}:g={clamped:+.2f}"
        elif shape == "lowshelf":
            node = f"lowshelf=f={hi:.0f}:g={clamped:+.2f}"
        else:
            # Width (Q) — use 'q' type with q value
            node = f"equalizer=f={centre:.0f}:t=q:w={q:.2f}:g={clamped:+.2f}"
        parts.append(node)
        applied.append({
            "band":      key,
            "rangeHz":   [lo, hi],
            "centreHz":  centre,
            "q":         q,
            "shape":     shape,
            "requestedDb": round(float(gain_db), 2),
            "appliedDb":   round(float(clamped), 2),
        })

    return ",".join(parts), applied


# ── Crossover frequencies ───────────────────────────────────────────────────

def crossover_frequencies() -> list[float]:
    """
    The boundaries between the bands, in Hz.

    This said "derive" in its heading and then returned the literal
    [200, 2000, 5000] -- the three crossovers of the retired four-band table,
    typed out.  When BAND_DEFINITIONS was re-derived from measurement it kept
    returning the old numbers, and its comment claimed the iterative report
    used it, which nothing does: grep finds no caller in the repo.

    It is kept rather than deleted because a report SHOULD be able to say where
    the bands split, and now it derives the answer instead of asserting one, so
    it cannot go stale again.  Each boundary is where one band ends and the
    next begins; a gap between two bands would be a hole in the table, so it is
    refused here rather than reported as a crossover that is not one.
    """
    edges = [BAND_DEFINITIONS[k] for k in BAND_KEYS]
    out: list[float] = []
    for (_lo, hi, _c, _q), (next_lo, _h2, _c2, _q2) in zip(edges, edges[1:]):
        if hi != next_lo:
            raise ValueError(
                f"BAND_DEFINITIONS is not contiguous: a band ends at {hi} Hz "
                f"and the next starts at {next_lo} Hz, so there is no crossover "
                "between them"
            )
        out.append(float(hi))
    return out
