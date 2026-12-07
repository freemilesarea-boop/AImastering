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

The second one fails because over-attenuation made the file score BETTER than
0.5 dB -- +0.51 at gentle, +0.65 at balanced -- so a bigger number here is not
necessarily a better master, which is why the upper bound exists and must not
be widened to make a change pass.

HOW FAR THAT GOES, measured rather than reasoned about.  An earlier version of
this paragraph said the metric "rewards DELETING a damaged band" on the
arithmetic that an absent band leaves residual |clean| while a wrongly-rebuilt
one leaves ~sqrt(2)*|clean|, 3 dB worse.  That arithmetic is right and the
conclusion drawn from it was not.  Measured on this bed:

    zero everything above 16 kHz        the metric gets WORSE by 3.80 dB
    zero everything above 10 kHz        WORSE by 6.67 dB
    flat cut above 8 kHz, best depth    BETTER by only 0.09 dB (at 0.5 dB cut)
    wet_ratio pushed to 1.0             WORSE by 0.05 (gentle), 0.23 (balanced)

So deletion does not win, and nothing reachable through `process_audio`'s own
arguments wins either.  The +0.51 dB break needed the mask's spectral FLOOR
edited from 0.80 to 0.10 inside spectral_mask.py -- a frequency- and
time-selective over-subtraction that no public parameter can ask for.  The
exploit is real and it is not a trap a tuning change falls into by accident.

WHAT A RESIDUAL NORM GENUINELY CANNOT SEE is a different question from
exploitability, and it is the one that mattered.  "Closer in RMS" and "right
energy in each band" are not the same measurement, and this module moves them
in OPPOSITE directions.  Adding the per-band measurement below
(`spectral_band_error`, third-octave, same alignment and gain match):

    damaged, no cleanup        band error 2.45 dB
    gentle                     2.50   (+0.05)   residual improved 0.06
    balanced                   2.56   (+0.11)   residual improved 0.08
    gentle   wet_ratio 1.0     2.68   (+0.23)   residual improved -0.05
    balanced wet_ratio 1.0     2.77   (+0.32)   residual improved -0.23

Every setting makes per-band energy LESS accurate, monotonically with how much
processing is applied, and the tenth of a decibel of residual improvement is
bought with it.  That is the answer to "does ai_cleanup_v2 help": it does
something measurable, and measured spectrally the something points the wrong
way.  Ten mechanical tests and a residual norm could not say that; two numbers
instead of one can.

WHAT THIS STILL CANNOT TEST, and why that is not a gap this file can close.
MP3 damage is not the artefact the module exists for.  The "AI texture" comes
from the generator's neural codec or vocoder, upstream of any MP3 stage, and a
generated track HAS no clean original to measure against -- the generator's
output is the original.  So efficacy against generative artefacts is not
measurable by construction, here or anywhere, and needs labelled material.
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


# ── The second measurement: is the energy in each band right? ───────────────
#
# Third-octave centres, 25 Hz to 20 kHz, the same grid the shipped reference
# profiles use.  Fine enough that losing 16-20 kHz cannot hide inside an
# average of the top octave.
_THIRD_OCT = [25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400,
              500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000,
              6300, 8000, 10000, 12500, 16000, 20000]

# A band this far under the loudest one holds nothing a listener can miss, so
# including it only adds numerical noise.
_BAND_FLOOR_REL_DB = -70.0


def _band_energies_db(x: np.ndarray, sr: int) -> dict[float, float]:
    n = len(x)
    spec = np.fft.rfft(x)
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    out: dict[float, float] = {}
    for centre in _THIRD_OCT:
        lo, hi = centre / 2 ** (1 / 6), centre * 2 ** (1 / 6)
        m = (freqs >= lo) & (freqs < hi)
        if not m.any():
            continue
        out[centre] = 10 * np.log10(float(np.sum(np.abs(spec[m]) ** 2)) + 1e-30)
    return out


def spectral_band_error(clean: np.ndarray, x: np.ndarray, sr: int = SR) -> float:
    """
    RMS of the per-band energy error in dB, after the same alignment and gain
    match `_err_db` uses, so a level difference does not register as a
    spectral one.

    SIGNED ERROR, NOT JUST DEFICIT.  The first version of this counted only
    energy the output was MISSING, on the reasoning that the chain can only
    subtract.  The measurement refused that: over-subtracting the mask moved
    the worst band deficit by +0.26 dB and the worst EXCESS by +4.76 dB,
    because the optimal global gain match lifts everything to compensate for
    what was taken out, so removing high-frequency content shows up as the
    midrange being too loud.  A deficit-only metric is blind to exactly the
    case it was written for.
    """
    a, b = _align(clean, x)
    g = float(np.dot(a, b) / (np.dot(a, a) + 1e-20))
    ref, got = _band_energies_db(a * g, sr), _band_energies_db(b, sr)
    peak = max(ref.values())
    errs = [ref[c] - got[c] for c in ref if ref[c] >= peak + _BAND_FLOOR_REL_DB]
    return float(np.sqrt(np.mean(np.square(errs)))) if errs else 0.0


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


# ── What the residual norm could not say ────────────────────────────────────

def _band_error_delta(clean_mono, dmg, sr, strength: str, wet=None) -> tuple[float, float]:
    """(residual improvement dB, band-error increase dB) for one setting."""
    res = process_audio(dmg, sr, strength=strength, wet_ratio=wet,
                        reconstruction=True, retry=True)
    assert getattr(res, "bypassed", False) is False, (
        f"{strength}/wet={wet} bypassed itself "
        f"({getattr(res, 'bypass_reason', None)})"
    )
    cleaned = np.asarray(res.cleaned)
    cleaned = cleaned.mean(axis=1) if cleaned.ndim > 1 else cleaned
    dmg_mono = dmg.mean(axis=1)
    return (_err_db(clean_mono, dmg_mono) - _err_db(clean_mono, cleaned),
            spectral_band_error(clean_mono, cleaned, sr)
            - spectral_band_error(clean_mono, dmg_mono, sr))


@pytest.mark.parametrize("strength", ["gentle", "balanced"])
def test_the_spectrum_gets_less_accurate_not_more(damaged, strength):
    """
    The finding the residual norm hid, pinned as a measurement.

    Band energy error goes 2.45 dB -> 2.50 (gentle) -> 2.56 (balanced): every
    setting is WORSE than doing nothing, and the tenth of a decibel of
    residual improvement is bought with it.  This is not a quality gate, it is
    a record: if a change makes the module actually restore energy, the delta
    goes negative and this fails, which is the point -- the pin moves
    deliberately, with new numbers.
    """
    clean_mono, dmg, sr = damaged
    _, band_delta = _band_error_delta(clean_mono, dmg, sr, strength)
    assert band_delta > 0.0, (
        f"{strength} IMPROVED per-band accuracy by {-band_delta:.3f} dB. That "
        "would be the module doing its job for the first time -- re-measure "
        "and update the pin rather than deleting this test."
    )
    assert band_delta < 0.25, (
        f"{strength} degraded per-band accuracy by {band_delta:.3f} dB, past "
        "the 0.25 dB pinned here (measured 0.05 and 0.11). It is taking more "
        "spectrum than it was."
    )


@pytest.mark.parametrize("strength", ["gentle", "balanced"])
def test_a_residual_gain_cannot_be_bought_with_spectral_error(damaged, strength):
    """
    The guard the single metric could not provide.

    Editing the mask's spectral floor from 0.80 to 0.10 makes the residual
    metric report +0.51 dB (gentle) and +0.65 (balanced) -- past the pinned
    ceiling -- while per-band error degrades by 0.66 and 0.87 dB.  The old
    file caught that only through its upper bound, which also fires on a
    genuine improvement and so cannot tell the two apart.  This can: a real
    restoration improves both numbers, an over-subtraction trades one for the
    other.
    """
    clean_mono, dmg, sr = damaged
    residual_gain, band_delta = _band_error_delta(clean_mono, dmg, sr, strength)
    if residual_gain > 0.20:
        assert band_delta <= 0.0, (
            f"{strength} improved the residual by {residual_gain:.3f} dB while "
            f"making per-band energy {band_delta:.3f} dB WORSE. A residual win "
            "that costs spectral accuracy is a subtraction wearing a "
            "restoration's number."
        )


def test_more_processing_moves_the_spectrum_further_wrong(damaged):
    """
    Monotonic, which is what says the direction is structural.

    A module that removed artefact and left music would degrade band accuracy
    less as it worked harder, or at least not more.  This one degrades more:
    gentle +0.05 -> wet 0.5 +0.11 -> wet 1.0 +0.23, and balanced +0.11 ->
    +0.15 -> +0.32, while the residual improvement goes 0.06 -> 0.08 -> -0.05.
    More processing, less accurate spectrum, and past a point not even a better
    residual.
    """
    clean_mono, dmg, sr = damaged
    for strength in ("gentle", "balanced"):
        deltas = [_band_error_delta(clean_mono, dmg, sr, strength, wet)[1]
                  for wet in (None, 0.5, 1.0)]
        assert deltas == sorted(deltas), (
            f"{strength}: band error no longer grows with wet_ratio "
            f"({[round(d, 3) for d in deltas]}). Either the chain changed "
            "shape or the blend stopped scaling what it does."
        )
        assert deltas[-1] > deltas[0], (
            f"{strength}: full wet ({deltas[-1]:+.3f}) is no worse than the "
            f"preset default ({deltas[0]:+.3f})"
        )

    # And full wet stops buying even a residual improvement.
    for strength in ("gentle", "balanced"):
        full_gain, _ = _band_error_delta(clean_mono, dmg, sr, strength, 1.0)
        assert full_gain < 0.02, (
            f"{strength} at wet_ratio 1.0 now improves the residual by "
            f"{full_gain:+.3f} dB; it measured -0.05 and -0.23 (i.e. worse "
            "than no cleanup at all)"
        )
