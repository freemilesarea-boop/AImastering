"""
Does ai_cleanup_v2 move a damaged file TOWARD its clean original?

The ten tests next to this one all check mechanics: that STFT/ISTFT round-trips
a sine, an impulse, white noise and an unaligned length, that a unity mask is a
passthrough, that SpectralContext has the attributes it says it has.  Every one
of them would pass on a module that attenuates at random.  None of them asks
whether the output is better than the input, and neither does
test_ai_cleanup_poc.py, whose closest tests are "HF is reduced on noise" and
"a clean signal is not over-damaged" -- both of which measure that something
happened, not that it helped.

This test constructs the reference instead of needing a corpus: take a clean
signal, damage it with MP3 at 192 kbps -- the exact codec and bitrate 98% of
the catalogue ships in -- and compare the distance to the clean original before
and after cleaning.

    err(x) = RMS of (x - clean), integer-aligned and gain-matched

WHAT THIS PINS, measured 2026-12 on this machine.  Against a 20 s synthetic bed
(harmonic series + 10-20 kHz noise + jittered transients):

    gentle    broadband error -32.20 -> -32.26 dB   (improved 0.06)
    balanced  broadband error -32.20 -> -32.28 dB   (improved 0.08)

and against a real lossless catalogue track (128 s, 44.1 kHz, acoustic):

    gentle    -53.78 -> -53.87 dB   (improved 0.09)
    balanced  -53.78 -> -53.81 dB   (improved 0.03)   <- WORSE than gentle

Two things that matter follow from those numbers.  The ceiling of measurable
benefit is about a tenth of a decibel.  And `balanced`, the stronger of the two
shipped presets, does LESS good than `gentle` on real material, because the
extra attenuation takes more music than artefact -- which is what the
architecture implies: spectral_mask clips the mask to [floor, 1.0] so the chain
can only subtract, and reconstruction.py says in its own docstring that it
"does NOT generate new audio content", capping recovery at 1.0 dB.

WHAT THIS CANNOT TEST, and why that is not a gap this file can close.  MP3
damage is not the artefact the module exists for.  The "AI texture" comes from
the generator's neural codec or vocoder, upstream of any MP3 stage, and a
generated track HAS no clean original to measure against -- the generator's
output is the original.  So efficacy against generative artefacts is not
measurable by construction, here or anywhere, and needs labelled material.
This file measures what can be measured and says so.

The assertions are RANGES, not quality gates.  If a change makes the module
genuinely effective these fail, and that is the point: the pin has to be
updated deliberately, with new numbers, rather than drifting.

WHAT THE METRIC CANNOT SEE, found by breaking the module on purpose.  Each
assertion here was checked against a deliberate break:

    mask forced to np.ones_like(mask)      -> test_the_chain_is_not_a_no_op
                                              fails on both strengths
    mask * 0.45, floor 0.1 (over-subtract) -> test_measured_benefit_stays_
                                              inside_the_pinned_range fails

The second one fails for a reason worth writing down: over-attenuation made the
file score BETTER than 0.5 dB, not worse.  RMS distance to a clean original
rewards DELETING a damaged band, because a band that is absent is closer to the
original in an RMS sense than a band the codec rebuilt wrongly.  So this metric
cannot tell "removed the artefact" from "removed the air", and a large
improvement here is a red flag rather than a win -- which is the whole reason
the upper bound exists and why it must not be widened to make a change pass.

The consequence: these assertions bound the module from both sides without ever
establishing that it helps a listener.  That question needs ears on labelled
material; no residual norm substitutes for it.
"""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

soundfile = pytest.importorskip("soundfile")

from app.mastering.ai_cleanup_v2.processor import process_audio  # noqa: E402

SR = 44100
DUR = 20.0


def _ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None


def _bandpass(x: np.ndarray, lo: float, hi: float, sr: int = SR) -> np.ndarray:
    n = len(x)
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(n, 1.0 / sr)
    X[(f < lo) | (f > hi)] = 0.0
    return np.fft.irfft(X, n=n)


def _clean_signal(seed: int = 7) -> np.ndarray:
    """
    Deterministic bed built to give MP3 something to damage.

    The 10-20 kHz noise is the part a 192 kbps encoder reshapes, and the
    transients are JITTERED: a regular grid would put a comb at every multiple
    of its rate into the envelope spectrum, which is how an earlier rig
    reported 68 Hz of codec periodicity on a file that had none.
    """
    rng = np.random.default_rng(seed)
    n = int(SR * DUR)
    t = np.arange(n) / SR

    bed = np.zeros(n)
    for k in range(1, 40):
        bed += (1.0 / k) * np.sin(2 * np.pi * 110.0 * k * t + rng.uniform(0, 2 * np.pi))
    bed *= 0.30 / (np.max(np.abs(bed)) + 1e-12)

    hf = _bandpass(rng.standard_normal(n), 10000.0, 20000.0)
    hf *= 0.10 / (np.std(hf) + 1e-12)

    tr = np.zeros(n)
    hit = int(0.010 * SR)
    decay = np.exp(-np.arange(hit) / (0.0015 * SR))
    pos = 0
    while True:
        pos += int(rng.uniform(0.25, 0.75) * SR)
        if pos + hit >= n:
            break
        tr[pos:pos + hit] += decay * rng.standard_normal(hit) * 0.45

    mono = bed + hf + tr
    side = _bandpass(rng.standard_normal(n), 200.0, 20000.0)
    side *= 0.05 / (np.std(side) + 1e-12)
    y = np.stack([mono + side, mono - side], axis=1)
    return (y * (0.95 / (np.max(np.abs(y)) + 1e-12))).astype(np.float64)


def _align(ref: np.ndarray, test: np.ndarray, max_lag: int = 8192):
    """Integer alignment by FFT cross-correlation — MP3 adds encoder delay."""
    n = min(len(ref), len(test))
    a = ref[:n] - ref[:n].mean()
    b = test[:n] - test[:n].mean()
    size = 1 << int(np.ceil(np.log2(2 * n)))
    cc = np.fft.irfft(np.fft.rfft(b, size) * np.conj(np.fft.rfft(a, size)), size)
    cc = np.concatenate([cc[-max_lag:], cc[:max_lag + 1]])
    lag = int(np.argmax(cc)) - max_lag
    if lag >= 0:
        a2, b2 = a[:n - lag], b[lag:n]
    else:
        a2, b2 = a[-lag:n], b[:n + lag]
    m = min(len(a2), len(b2))
    return a2[:m], b2[:m]


def _err_db(clean: np.ndarray, x: np.ndarray) -> float:
    a, b = _align(clean, x)
    g = float(np.dot(a, b) / (np.dot(a, a) + 1e-20))
    res = b - g * a
    return 20 * np.log10(float(np.sqrt(np.mean(res ** 2))) + 1e-30)


@pytest.fixture(scope="module")
def damaged(tmp_path_factory):
    """Clean bed, and the same bed round-tripped through MP3 192 kbps."""
    if not _ffmpeg():
        pytest.skip("ffmpeg unavailable")
    d = tmp_path_factory.mktemp("efficacy")
    clean_p = d / "clean.wav"
    soundfile.write(str(clean_p), _clean_signal(), SR, subtype="PCM_24")
    mp3_p, dmg_p = d / "d.mp3", d / "d.wav"
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                    "-i", str(clean_p), "-c:a", "libmp3lame", "-b:a", "192k",
                    str(mp3_p)], check=True)
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                    "-i", str(mp3_p), "-ar", str(SR), "-ac", "2",
                    "-c:a", "pcm_s24le", str(dmg_p)], check=True)
    clean, _ = soundfile.read(str(clean_p), always_2d=True)
    dmg, sr = soundfile.read(str(dmg_p), always_2d=True)
    return clean.mean(axis=1), dmg, sr


def _improvement_db(clean_mono, dmg, sr, strength: str) -> float:
    res = process_audio(dmg, sr, strength=strength, reconstruction=True, retry=True)
    assert getattr(res, "bypassed", False) is False, (
        f"{strength} bypassed itself ({getattr(res, 'bypass_reason', None)}) — "
        "a before/after that shows no change proves nothing about a chain that "
        "declined to run"
    )
    cleaned = np.asarray(res.cleaned)
    cleaned = cleaned.mean(axis=1) if cleaned.ndim > 1 else cleaned
    before = _err_db(clean_mono, dmg.mean(axis=1))
    after = _err_db(clean_mono, cleaned)
    return before - after          # positive = closer to clean


@pytest.mark.parametrize("strength", ["gentle", "balanced"])
def test_cleanup_does_not_move_the_file_away_from_clean(damaged, strength):
    """The floor: whatever else it does, it must not make the file worse."""
    clean_mono, dmg, sr = damaged
    imp = _improvement_db(clean_mono, dmg, sr, strength)
    assert imp > -0.05, (
        f"{strength} moved the file AWAY from its clean original by "
        f"{-imp:.3f} dB — it is removing music, not artefact"
    )


@pytest.mark.parametrize("strength", ["gentle", "balanced"])
def test_measured_benefit_stays_inside_the_pinned_range(damaged, strength):
    """
    The ceiling, pinned.  Measured 0.06 dB (gentle) and 0.08 dB (balanced) on
    this bed.  An upper bound of 0.5 dB is loose enough to absorb machine and
    encoder variation and tight enough that a real improvement trips it.
    """
    clean_mono, dmg, sr = damaged
    imp = _improvement_db(clean_mono, dmg, sr, strength)
    assert imp < 0.5, (
        f"{strength} improved the file by {imp:.3f} dB, past the pinned "
        "ceiling of 0.5 dB. If the module was genuinely improved, re-measure "
        "and raise the pin on purpose — do not widen it to make this pass."
    )


@pytest.mark.parametrize("strength", ["gentle", "balanced"])
def test_the_chain_is_not_a_no_op(damaged, strength):
    """
    The lower bound, and the reason it exists.

    Written without this, the three assertions above all passed with the mask
    forced to `np.ones_like(mask)` — a chain doing literally nothing scored
    0.000 dB, which is inside "not worse" and inside "under the ceiling".  A
    test that a no-op satisfies is not testing the module.

    0.02 dB is a third of the smallest measured benefit (0.06 at gentle), so
    it separates "a tenth of a dB" from "nothing" with margin, without
    pretending a tenth of a dB is a good result.
    """
    clean_mono, dmg, sr = damaged
    imp = _improvement_db(clean_mono, dmg, sr, strength)
    assert imp > 0.02, (
        f"{strength} improved the file by only {imp:.3f} dB — at or below the "
        "level of doing nothing at all. Either the chain stopped acting or it "
        "is now taking as much music as artefact."
    )
