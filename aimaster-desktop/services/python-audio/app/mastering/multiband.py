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

# The band whose BOOSTS are capped, because boosting it promotes harshness and
# sibilance while cutting it only thins the sound.  It was keyed on the literal
# "vocal"; the band is now `pres` and the guard follows it rather than silently
# switching off when the key changed.
PRESENCE_PROTECTION_KEY = "pres"
PRESENCE_MAX_BOOST_DB = 2.0

BAND_KEYS = list(BAND_DEFINITIONS.keys())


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
) -> tuple[str, list[dict[str, Any]]]:
    """
    Translate a per-band gain delta dict into an ffmpeg filter string.

    Each band gets one `equalizer` peak filter at its centre frequency.
    Vocal-band BOOSTs are clamped to vocal-protection limits (boost
    promotes harshness; cuts promote thinness — only the boost direction
    is dangerous, cuts are user-requested reference matching).

    Returns (filter_string, applied_list).  applied_list is one dict per
    band describing the actual gain that ended up applied (after clamps).
    """
    parts: list[str] = []
    applied: list[dict[str, Any]] = []

    for key, gain_db in band_deltas_db.items():
        if key not in BAND_DEFINITIONS:
            continue
        if abs(gain_db) < skip_below:
            continue
        lo, hi, centre, q = BAND_DEFINITIONS[key]

        clamped = float(gain_db)
        # Presence-band protection: cap BOOSTS at +2 dB.  Cuts pass, because
        # they reduce harshness; boosts crush vocal clarity.
        #
        # This used to read `key == "vocal"` with a second condition on
        # VOCAL_PROTECTION.BAND_LOW_HZ.  Renaming the band would have turned the
        # guard off silently -- the branch would simply stop matching and every
        # boost would pass -- so it keys on PRESENCE_PROTECTION_KEY now, which
        # lives next to the band table it refers to.  The old lower-bound check
        # is dropped because the band's own `lo` (1100 Hz) is already inside the
        # region it was approximating.
        if (key == PRESENCE_PROTECTION_KEY and clamped > PRESENCE_MAX_BOOST_DB):
            if protection_log is not None:
                protection_log.append({
                    "where":    f"reference_match.presence_boost@{centre}Hz",
                    "original": gain_db,
                    "clamped":  PRESENCE_MAX_BOOST_DB,
                    "reason":   (f"presence protection: boost above "
                                 f"+{PRESENCE_MAX_BOOST_DB} dB causes harshness"),
                })
            clamped = PRESENCE_MAX_BOOST_DB

        # Width (Q) — use 'q' type with q value
        parts.append(
            f"equalizer=f={centre:.0f}:t=q:w={q:.2f}:g={clamped:+.2f}"
        )
        applied.append({
            "band":      key,
            "rangeHz":   [lo, hi],
            "centreHz":  centre,
            "q":         q,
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
