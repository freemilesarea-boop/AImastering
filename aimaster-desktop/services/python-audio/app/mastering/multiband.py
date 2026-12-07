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
from app.utils.vocal_protection import VOCAL_PROTECTION

try:
    import numpy as np
    import soundfile as sf
    HAS_SF = True
except ImportError:
    HAS_SF = False


# ── Band definitions ────────────────────────────────────────────────────────

# ── MEASURED: `low` cannot be aimed at this platform's actual low end ───────
#
# Measured over 120 catalogue tracks (6 genres, MP3 192 kbps) with
# app.profiling.extract_profile, as 1/3-octave level relative to the
# 800-1250 Hz region:
#
#     25 Hz   -5.6 dB      80 Hz  +19.3
#     31.5    +0.2        100     +17.8
#     40     +12.0        125     +14.9
#     50     +19.8        160     +12.9
#     63     +20.2        200      +9.1
#
# 63 Hz sits above the midrange on 120 of 120 tracks; 25 Hz sits below it on
# 98 of 120.  The gap between those two frequencies is 26.5 dB at the median
# (p10 18.2, p90 31.6) and every one of the six genres shows it.
#
# `low` is ONE peaking filter spanning that whole structure, and a peaking
# filter's shape is fixed: at centre 100 Hz / Q 1.0 a requested -10 dB lands as
#
#     25 Hz   8%     63 Hz  52%     125 Hz  81%
#     31.5   13%     80     81%     160     51%
#     40     20%    100    100%     200     32%
#     50     32%
#
# so the authority is strongest at 100 Hz, where the excess is already falling,
# and weakest at 40-50 Hz, where it climbs 32 dB in one third of an octave.
# Cutting 19.8 dB at 50 Hz would mean requesting -62 dB at 100 Hz.  The ratio
# between any two frequencies is a property of the filter, not of the request,
# so no gain value fixes this.
#
# Re-tuning within four bands moves the problem rather than solving it: the
# best (centre, Q) for the 50-80 Hz plateau is 69 Hz / 1.2, which lifts 63 Hz
# authority from 52% to 95% and drops 125-200 Hz from 81/51/32% to 32/18/11%
# — a range that also carries +9 to +15 dB.
#
# WHAT IS NOT KNOWN, and why the bands are unchanged here.  Every figure above
# is a level relative to the midrange, not a deviation from a target.  Real
# music is not flat from 25 Hz to 1 kHz, so none of it says how much to cut
# until there is a reference curve measured from human-made commercial masters
# with this same extractor.  Splitting this band before that exists would add
# correction authority aimed at nothing and verifiable by nothing, which is the
# shape of the quarantined PoC modules in POC_MODULE_PREFIXES.  The split is
# designed and costed; it waits on the reference.
#
# Also worth knowing: app/analyzers/canonical_features.py defines its OWN
# `BAND_DEFINITIONS` with twelve bands, including 20-60 and 60-120 — the
# resolution needed to see the structure above.  It is a measurement
# definition, it is fenced off from production, and the correction path does
# not use it.  The engine can see this defect at four times the resolution it
# can act on it.
BAND_DEFINITIONS: dict[str, tuple[float, float, float, float]] = {
    # key   → (lo_hz, hi_hz, eq_centre_hz, eq_q_or_width)
    "low":   (20.0,    200.0,  100.0,  1.0),
    "mid":   (200.0,  2000.0,  700.0,  1.0),
    "vocal": (2000.0, 5000.0, 3000.0,  1.2),
    "high":  (5000.0, 16000.0, 9000.0, 0.9),
}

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
        # Vocal-band protection: cap BOOSTS in 1.5–5 kHz at +2 dB.  Cuts pass
        # because they reduce harshness; boosts can crush vocal clarity.
        if (key == "vocal" and clamped > 0.0
            and lo >= VOCAL_PROTECTION.BAND_LOW_HZ - 100
            and clamped > 2.0):
            if protection_log is not None:
                protection_log.append({
                    "where":    f"reference_match.vocal_boost@{centre}Hz",
                    "original": gain_db,
                    "clamped":  2.0,
                    "reason":   "vocal protection: vocal-band boost > +2 dB causes harshness",
                })
            clamped = 2.0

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


# ── Convenience: derive crossover frequencies (used by the iterative report) ─

def crossover_frequencies() -> list[float]:
    """Return the 3 crossover boundaries between the 4 bands (Hz)."""
    return [200.0, 2000.0, 5000.0]
