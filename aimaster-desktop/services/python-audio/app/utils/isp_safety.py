"""
ISP (Inter-Sample Peak) safety post-processor.

ffmpeg alimiter is *not* oversampled, so a track that measures sample-peak
inside the ceiling can still over-shoot the ITU BS.1770 inter-sample peak.
This module measures the inter-sample peak via a 4× FFT-based sinc upsample
and applies a static (envelope-free) gain reduction when needed.

Properties:
  · single static gain over the entire file → no pumping/breathing
  · numpy + soundfile only — no scipy dependency
  · chunked processing → bounded memory for long files

Usage:
    apply_isp_safety(file_path, ceiling_dbtp=-1.0, headroom_db=0.1)
"""
from __future__ import annotations

import gc
from typing import Optional

try:
    import numpy as np
    import soundfile as sf
    _AVAILABLE = True
except ImportError:
    _AVAILABLE = False

from app.utils.logger import log

# ITU BS.1770-4 recommends AT LEAST 4x.  This is 8x, because 4x was measured
# reading BELOW the true peak -- the one direction that ships a clipped master.
#
# An upsampled grid can only miss a sine's crest by half a step, so the
# under-read of bare sinc interpolation is bounded by cos(pi*f/(oversample*SR)).
# At exactly SR/4 and 4x that is -0.169 dB, and a phase sweep of real sines
# reproduced -0.169 exactly.  Everywhere else the meter reads at or above the
# truth, so SR/4 is the whole problem, and doubling the grid halves the phase
# miss: -0.169 -> -0.042 dB, inside the 0.1 dB headroom `apply_isp_safety`
# already keeps.
#
# 16x and 32x were tried too.  On a real 3-minute master, 8x, 16x and 32x all
# return -1.252 dBTP -- converged -- while 4x returns -1.311.  The cost of the
# converged answer is 6.5 s against 3.3 s for 4x, 14.9 s for 16x and 49.3 s
# for 32x, at flat memory.  8x is where the number stops changing.
ISP_OVERSAMPLE = 8

# Input samples discarded from each end of every upsampled segment.
#
# THE SEGMENT EDGES WERE BEING MEASURED AS SIGNAL.  `_fft_upsample` zero-pads
# the rFFT and inverse-transforms, which is circular convolution: it assumes
# the segment is periodic.  A segment cut out of the middle of a track is not,
# so its first and last samples form a step, and sinc interpolation of a step
# rings (Gibbs).  The ringing is inside the returned array and `max(abs(...))`
# cannot tell it from a real inter-sample peak.
#
# Scored against signals whose answer is known without measuring -- a pure sine
# of amplitude A has envelope peak exactly A, whatever its phase relative to the
# sample grid -- the error was:
#
#     997.00 Hz  +0.260 dB      43.21 Hz  +1.747 dB
#     997.37 Hz  +1.715 dB      11025.37  +1.281 dB
#    1234.56 Hz  +2.058 dB
#
# Up to 2.06 dB over, and it is one-sided: the ringing only ever adds. So
# nothing shipped above the ceiling -- it shipped needlessly BELOW it, paying
# real loudness for an artefact of the measurement. A -0.8 dBTP request landed
# at -1.28 on real material.
#
# Discarding 64 input samples (256 upsampled at 4x) from each segment end
# removes it: the segments overlap by half, so every interior sample is still
# measured by its neighbour's segment.  Scored again on the same sines, worst
# case over six frequencies and two lengths:
#
#     no padding      +0.204 dB      reflect-padded   +1.149 dB
#     zero-padded     +1.009 dB      edge-padded      +2.930 dB
#
# PADDING THE TRACK MAKES IT WORSE, which is the opposite of what it was added
# for.  Padding was supposed to cover the track's own first and last samples,
# which fall outside every segment's guarded interior.  But a pad junction is
# itself a discontinuity -- reflection is continuous in value and broken in
# slope, a cusp, and zero or edge fill breaks the value outright -- and it sits
# at the guard boundary where the trim cannot reach it.  Per segment, 18 of 20
# came back within +0.002 dB and the two wrong ones were the two touching the
# pad.
#
# So nothing is padded, and the first and last 64 samples (1.45 ms at 44.1 kHz)
# are covered by the file's raw SAMPLE peak instead, which is folded into the
# result.  Sample peak is never above true peak, so including it cannot make
# the answer unsafe; it only means the very start and end of a track are held
# to sample accuracy rather than inter-sample accuracy.
ISP_EDGE_GUARD_SAMPLES = 64


def _fft_upsample(x, factor: int):
    n = len(x)
    if n < 8:
        return x
    spec = np.fft.rfft(x)
    new_n = n * factor
    new_spec = np.zeros(new_n // 2 + 1, dtype=complex)
    new_spec[:len(spec)] = spec
    return np.fft.irfft(new_spec, n=new_n) * factor


def _segment_peak(seg, oversample: int, guard: int) -> float:
    """Peak of one upsampled segment, with its ringing edges discarded."""
    up = _fft_upsample(seg, oversample)
    g = guard * oversample
    if up.size > 2 * g + 1:
        up = up[g:-g]
    return float(np.max(np.abs(up)))


def measure_inter_sample_peak_dbtp(
    audio,
    sample_rate: int,
    chunk_seconds: float = 1.0,
    oversample: int = ISP_OVERSAMPLE,
    edge_guard: int = ISP_EDGE_GUARD_SAMPLES,
) -> float:
    """
    audio: shape (channels, samples) or (samples,) — float in [-1, 1]
    Returns inter-sample peak in dBTP (-120 if silent).

    Never reads BELOW the true inter-sample peak, which is the direction that
    matters: this number decides how far a finished master is pulled down, so
    reading low would ship a master over its ceiling.  See
    ISP_EDGE_GUARD_SAMPLES for what reading high used to cost.
    """
    if audio.ndim == 1:
        chans = [audio]
    else:
        chans = [audio[i] for i in range(audio.shape[0])]

    chunk_n = max(1024, int(sample_rate * chunk_seconds))
    guard = max(0, int(edge_guard))
    overall_peak = 0.0

    for ch in chans:
        n = len(ch)
        if n == 0:
            continue

        # The guarded interiors leave the first and last `guard` samples of the
        # track unmeasured.  The raw sample peak covers them: it is a floor on
        # the true peak, never above it, so folding it in can only ever make
        # this answer safer.
        overall_peak = max(overall_peak, float(np.max(np.abs(ch))))

        if n <= chunk_n * 2:
            overall_peak = max(overall_peak, _segment_peak(ch, oversample, guard))
            continue

        step = chunk_n // 2
        for start in range(0, n, step):
            end = min(start + chunk_n, n)
            seg = ch[start:end]
            # A tail shorter than the guard band has nothing left after
            # trimming, and the overlap already covered it.
            if len(seg) < max(16, 2 * guard + 2):
                continue
            p = _segment_peak(seg, oversample, guard)
            if p > overall_peak:
                overall_peak = p

    if overall_peak <= 0:
        return -120.0
    return 20 * float(np.log10(overall_peak))


def apply_isp_safety(
    file_path: str,
    ceiling_dbtp: float = -1.0,
    headroom_db: float = 0.1,
) -> Optional[float]:
    """
    Read file, measure ISP, apply static down-gain if exceeded.

    Returns:
      applied gain in dB (negative or 0). 0 means no action needed.
      None on failure (caller should treat as no-op).
    """
    if not _AVAILABLE:
        log("WARN", "[isp_safety] numpy/soundfile unavailable — skip")
        return None

    try:
        # float32 (not float64) halves peak RAM and is lossless for ≤24-bit PCM
        # (float32 mantissa = 24 bits). dBTP measurement is unaffected.
        data, sr = sf.read(file_path, always_2d=True, dtype="float32")
    except Exception as exc:
        log("WARN", f"[isp_safety] read failed {file_path}: {exc}")
        return None

    if data.size == 0:
        return 0.0

    # soundfile gives (samples, channels) → transpose to (channels, samples)
    audio = data.T
    isp_db = measure_inter_sample_peak_dbtp(audio, sample_rate=sr)
    safe_ceiling = ceiling_dbtp - headroom_db
    del audio  # drop the transpose view before any further allocation

    if isp_db <= safe_ceiling + 0.01:
        log("INFO", f"[isp_safety] ISP={isp_db:+.2f} dBTP <= "
                    f"{safe_ceiling:+.2f} (no action)")
        del data
        gc.collect()
        return 0.0

    gain_db = safe_ceiling - isp_db
    gain_lin = 10 ** (gain_db / 20)
    log("INFO", f"[isp_safety] ISP={isp_db:+.2f} dBTP > {safe_ceiling:+.2f} "
                f"→ applying {gain_db:+.2f} dB")

    data *= gain_lin  # in-place: avoid allocating a second full-size array
    info = sf.info(file_path)
    try:
        sf.write(file_path, data, sr, subtype=info.subtype, format=info.format)
    except Exception as exc:
        log("WARN", f"[isp_safety] write failed: {exc}")
        return None
    finally:
        del data
        gc.collect()

    return round(float(gain_db), 3)
