"""
AI Cleanup v2 - Test-only spectral processing module.

This module is NOT connected to the commercial pipeline.
It exists solely for validating the spectral core on isolated segments.

NOT imported by: run_pipeline, master_file, IPC handlers, presets, renderer, Export.

── What it measures, now that something measured it ─────────────────────────

This chain is SUBTRACTIVE, which the name "Reconstruction" in stage 5 hides:
spectral_mask clips the mask to [spectral_floor, 1.0], so it can only
attenuate, and reconstruction.py says in its own docstring that it "does NOT
generate new audio content", capping recovery at DEFAULT_MAX_RECOVERY_DB = 1.0.
Nothing here extends bandwidth or synthesises content.

tests/mastering/ai_cleanup_v2/test_efficacy.py measures the benefit against a
constructed reference -- clean signal, damaged with MP3 192 kbps (the codec and
bitrate 98% of the catalogue ships in), distance to the clean original before
and after:

    synthetic bed      gentle  -32.20 -> -32.26 dB   improved 0.06
                       balanced -32.20 -> -32.28 dB  improved 0.08
    real lossless      gentle  -53.78 -> -53.87 dB   improved 0.09
    track, 128 s       balanced -53.78 -> -53.81 dB  improved 0.03

So the ceiling of measurable benefit is about a tenth of a decibel, and
`balanced` does LESS good than `gentle` on real material -- the extra
attenuation takes more music than artefact.  On a 150 s catalogue track at
gentle the only spectral change above 0.3 dB was 0.37 dB at 12.5 kHz, the
cutoff was bit-identical before and after, octave coherence moved by less than
0.001 everywhere, and it took 58 seconds.

Two further facts bear on whether this should ever graduate.  Measured across
120 catalogue tracks, NOT ONE carries any 3-4 kHz or 10-16 kHz excess over its
own midrange (max -6.0 dB and -11.9 dB respectively) and the high band already
sits 13-21 dB down -- so there is nothing up there to subtract that is not also
the music.  And the artefact this module is named for comes from the
generator's neural codec or vocoder, which leaves no clean original to measure
against: a generated track's output IS its original.  Efficacy against
generative artefacts is therefore not measurable by construction and needs
labelled material, which is why the numbers above are about MP3 and say so.

The ten tests beside the efficacy one check mechanics only: STFT/ISTFT
round-trip on a sine, an impulse, noise, an unaligned length, a unity-mask
passthrough, dataclass attributes.  Every one of them passes on a module that
attenuates at random, and all of them passed with the mask forced to
np.ones_like(mask).
"""

__version__ = "0.1.0"
__all__ = [
    "SpectralContext",
    "SpectralMask",
    "Smoothing",
    "Protection",
    "Reconstruction",
    "Blend",
    "PeakControl",
    "SafetyGate",
    "Processor",
]
