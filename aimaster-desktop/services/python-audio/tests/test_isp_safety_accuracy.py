"""The inter-sample peak meter, scored against answers known without it.

This number decides how far a finished master gets pulled down, so it has two
jobs and they are not symmetric:

  · it must NEVER read below the true inter-sample peak -- reading low ships a
    master over its ceiling, which is the whole failure the module exists to
    prevent
  · it should not read far above it either -- every decibel of over-read is a
    decibel of loudness given away for nothing, on a product whose users care
    about loudness

It was failing the second job badly.  `_fft_upsample` zero-pads the rFFT and
inverse-transforms, which is circular convolution: it treats each segment as
periodic, so the segment's first and last samples form a step, and sinc
interpolation of a step rings.  `max(abs(...))` cannot tell that ringing from
signal.

A PURE SINE IS THE TEST, because its answer needs no meter: a sine of
amplitude A has envelope peak exactly A, at any frequency and any phase
relative to the sample grid.  Measured that way, the error was

    997.00 Hz  +0.260 dB    1234.56 Hz  +2.058 dB    43.21 Hz  +1.747 dB
    997.37 Hz  +1.715 dB    11025.37    +1.281 dB

and growing the discarded edge 170-fold (64 -> 11025 samples) did not move the
high-frequency cases at all, which is what said the error was not where it
looked.  Per segment, 18 of 20 were within +0.002 dB; the two wrong ones were
the two touching the pad that had been added to cover the track's ends.  The
pad was the fault -- see ISP_EDGE_GUARD_SAMPLES.

Worst case now: +0.53 dB at 21.5 kHz, +0.20 at 20 kHz, and +0.064 dB anywhere
below 15 kHz.
"""
from __future__ import annotations

import numpy as np
import pytest

from app.utils.isp_safety import (
    ISP_EDGE_GUARD_SAMPLES,
    ISP_OVERSAMPLE,
    _fft_upsample,
    measure_inter_sample_peak_dbtp,
)

SR = 44100

# Above this the meter is allowed to be looser: a 21.5 kHz sine is not music,
# and at 4x oversample it is 2.05 samples per cycle.
AUDIO_BAND_HZ = 15000.0
TOL_IN_BAND_DB = 0.10
TOL_NEAR_NYQUIST_DB = 0.60

# Reading below the truth is the unsafe direction, and an oversampled grid can
# miss a sine's crest by half a step, so the floor is not zero -- it is
# cos(pi*f/(ISP_OVERSAMPLE*SR)), which at SR/4 and 8x is -0.042 dB.  Derived,
# not tuned: a phase sweep at 4x reproduced that formula's -0.169 dB exactly.
# `apply_isp_safety` keeps 0.1 dB of headroom, which covers it.
def unsafe_floor_db(freq: float) -> float:
    return 20.0 * np.log10(np.cos(np.pi * freq / (ISP_OVERSAMPLE * SR))) - 0.01


def sine(freq: float, amp: float, secs: float, phase: float = 0.0):
    t = np.arange(int(SR * secs)) / SR
    return (amp * np.sin(2 * np.pi * freq * t + phase)).astype(np.float32)


FREQS = [20.0, 43.21, 200.7, 997.0, 997.37, 1234.56, 5000.5,
         11025.0, 11025.37, 15000.3, 19999.7, 21500.9]
LENGTHS = [0.3, 1.0, 7.3, 10.0]
AMPS = [(0.5, 1.1), (0.9, np.pi / 4), (0.99, 0.0)]


@pytest.mark.parametrize("freq", FREQS)
@pytest.mark.parametrize("secs", LENGTHS)
@pytest.mark.parametrize("amp,phase", AMPS)
def test_a_sines_inter_sample_peak_is_its_amplitude(
    freq: float, secs: float, amp: float, phase: float
) -> None:
    truth = 20.0 * np.log10(amp)
    got = measure_inter_sample_peak_dbtp(sine(freq, amp, secs, phase), SR)
    tol = TOL_IN_BAND_DB if freq <= AUDIO_BAND_HZ else TOL_NEAR_NYQUIST_DB
    floor = unsafe_floor_db(freq)
    assert got >= truth + floor, (
        f"{freq:g} Hz amp {amp}: read {got:+.3f} dBTP against a true "
        f"{truth:+.3f}, {got - truth:+.3f} dB LOW -- past the {floor:+.3f} dB "
        f"an {ISP_OVERSAMPLE}x grid can lose to phase, so this is a meter bug "
        "and a master would ship over its ceiling"
    )
    assert got <= truth + tol, (
        f"{freq:g} Hz amp {amp} over {secs}s: read {got:+.3f} dBTP against a "
        f"true {truth:+.3f}, {got - truth:+.3f} dB high.  Every decibel here "
        "is pulled off a finished master for nothing."
    )


def test_the_segment_edges_are_where_the_error_was() -> None:
    """
    The mechanism, so the guard cannot be removed as unexplained.

    One segment, one sine, no chunking: the raw circular upsample reads high,
    and the same array with its edges discarded does not.  If this stops being
    true, `_fft_upsample` has changed and the guard may be unnecessary.
    """
    x = sine(997.37, 0.9, 1.0, phase=np.pi / 4)
    up = _fft_upsample(x, ISP_OVERSAMPLE)
    raw = 20.0 * np.log10(float(np.max(np.abs(up))))
    g = ISP_EDGE_GUARD_SAMPLES * ISP_OVERSAMPLE
    trimmed = 20.0 * np.log10(float(np.max(np.abs(up[g:-g]))))
    truth = 20.0 * np.log10(0.9)

    assert raw - truth > 0.04, (
        f"the raw upsample now reads {raw - truth:+.3f} dB high; it read "
        "+0.067 when the guard was added"
    )
    assert abs(trimmed - truth) < 0.02, (
        f"discarding the edges gives {trimmed:+.3f} against a true {truth:+.3f}"
    )
    assert raw > trimmed


def test_a_step_inside_one_segment_rings() -> None:
    """
    Why the guard is a guard and not a tuning constant.

    A constant signal has no inter-sample peak above its own value, and
    circular interpolation of a constant is exact.  Break the constant in the
    middle and the same interpolation overshoots by 2 dB -- that overshoot is
    arithmetic, not audio, and it is what used to be reported as true peak.
    """
    n = SR
    flat = np.full(n, 0.9, dtype=np.float32)
    up = _fft_upsample(flat, ISP_OVERSAMPLE)
    assert 20.0 * np.log10(float(np.max(np.abs(up)))) == pytest.approx(
        20.0 * np.log10(0.9), abs=0.01
    )

    step = np.concatenate([np.full(n // 2, -0.9, dtype=np.float32),
                           np.full(n // 2, +0.9, dtype=np.float32)])
    up = _fft_upsample(step, ISP_OVERSAMPLE)
    rung = 20.0 * np.log10(float(np.max(np.abs(up))))
    assert rung > 20.0 * np.log10(0.9) + 1.5, (
        f"a full-scale step now interpolates to {rung:+.3f} dB; it rang to "
        "+1.18 when this was written, 2.1 dB above the signal"
    )


def test_padding_the_track_was_the_regression() -> None:
    """
    The pad was added to cover the track's ends and made the meter worse.

    Reflection is continuous in value and broken in slope, and that cusp lands
    at the guard boundary where the trim cannot remove it.  This reproduces the
    comparison rather than trusting the comment: the production path (no pad)
    has to beat a reflect-padded one on the frequency where it was worst.
    """
    from app.utils.isp_safety import _segment_peak

    x = sine(11025.37, 0.9, 10.0, phase=np.pi / 4)
    truth = 20.0 * np.log10(0.9)
    guard, chunk_n = ISP_EDGE_GUARD_SAMPLES, SR
    step = chunk_n // 2

    def sweep(ch):
        peak = 0.0
        for start in range(0, len(ch), step):
            seg = ch[start:min(start + chunk_n, len(ch))]
            if len(seg) < max(16, 2 * guard + 2):
                continue
            peak = max(peak, _segment_peak(seg, ISP_OVERSAMPLE, guard))
        return 20.0 * np.log10(peak)

    padded = sweep(np.pad(x, guard, mode="reflect"))
    plain = sweep(x)
    assert plain - truth < 0.1
    assert padded - plain > 0.5, (
        f"reflect-padding reads {padded - truth:+.3f} and no padding "
        f"{plain - truth:+.3f}; the pad was costing 0.93 dB here"
    )


def test_the_unmeasured_ends_are_covered_by_the_sample_peak() -> None:
    """
    What the guard gives up, and why giving it up is safe.

    The first and last 64 samples fall outside every guarded interior, so a
    transient there would be missed -- except the file's raw sample peak is
    folded in, and sample peak is a floor on true peak.  A spike in the first
    sample of an otherwise quiet file must still be reported.
    """
    x = sine(997.37, 0.2, 3.0).copy()
    x[0] = 0.95
    got = measure_inter_sample_peak_dbtp(x, SR)
    assert got >= 20.0 * np.log10(0.95) - 0.01, (
        f"a 0.95 spike in sample 0 was reported as {got:+.3f} dBTP"
    )

    y = sine(997.37, 0.2, 3.0).copy()
    y[-1] = 0.95
    got = measure_inter_sample_peak_dbtp(y, SR)
    assert got >= 20.0 * np.log10(0.95) - 0.01, (
        f"a 0.95 spike in the last sample was reported as {got:+.3f} dBTP"
    )


def test_degenerate_inputs() -> None:
    assert measure_inter_sample_peak_dbtp(
        np.zeros(SR, dtype=np.float32), SR) == -120.0
    assert measure_inter_sample_peak_dbtp(
        np.zeros(0, dtype=np.float32), SR) == -120.0
    # Shorter than the FFT path's floor: must still report its sample peak.
    assert measure_inter_sample_peak_dbtp(
        np.full(8, 0.5, dtype=np.float32), SR) == pytest.approx(-6.02, abs=0.01)
    # Stereo: the louder channel decides.
    st = np.stack([sine(997.37, 0.9, 3.0), sine(11025.37, 0.5, 3.0)])
    assert measure_inter_sample_peak_dbtp(st, SR) == pytest.approx(
        20.0 * np.log10(0.9), abs=TOL_IN_BAND_DB)


# ── The oversample rate itself ──────────────────────────────────────────────
#
# Everything above derives its floor from ISP_OVERSAMPLE, which makes those
# tests blind to the constant: lower it and the tolerance loosens by exactly
# as much as the error grows.  Reverting 8x -> 4x passed all 149 of them.
#
# So this one carries a FIXED requirement instead, set by what the pipeline
# downstream keeps rather than by what the meter happens to do.

# `apply_isp_safety` is called with headroom_db=0.1.  A meter that can read
# 0.1 dB low eats the whole margin, so the requirement is half of it.
REQUIRED_ACCURACY_DB = 0.05


def test_the_oversample_rate_is_high_enough_for_the_headroom() -> None:
    """
    SR/4 is where an oversampled grid loses the most to phase, so it is the
    frequency to ask.  A sine's crest sits between grid points by up to half a
    step, and the loss is cos(pi*f/(oversample*SR)): -0.169 dB at 4x, -0.042 at
    8x, and a phase sweep reproduced the 4x figure exactly.

    0.169 dB is more than the 0.1 dB of headroom the caller keeps, which is
    what made 4x a safety problem rather than an accuracy one.
    """
    worst = 0.0
    for phase in np.linspace(0.0, np.pi / 2, 33):
        for amp in (0.5, 0.9, 0.99):
            truth = 20.0 * np.log10(amp)
            got = measure_inter_sample_peak_dbtp(sine(SR / 4.0, amp, 2.0, phase), SR)
            worst = min(worst, got - truth)
    assert worst >= -REQUIRED_ACCURACY_DB, (
        f"at SR/4 the meter reads up to {worst:+.3f} dB below the true peak. "
        f"The caller keeps {REQUIRED_ACCURACY_DB * 2:.2f} dB of headroom, so "
        f"anything past {-REQUIRED_ACCURACY_DB:.2f} dB puts a master over its "
        f"ceiling. ISP_OVERSAMPLE is {ISP_OVERSAMPLE}; it needs to be higher."
    )


def test_the_rate_is_at_least_the_standard_asks() -> None:
    """ITU BS.1770-4 says 4x or more.  Below that the meter is not one."""
    assert ISP_OVERSAMPLE >= 4
    assert ISP_OVERSAMPLE & (ISP_OVERSAMPLE - 1) == 0, "a power of two, for the FFT"
