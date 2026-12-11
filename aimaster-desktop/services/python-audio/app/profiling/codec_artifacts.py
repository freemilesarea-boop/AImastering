"""Detect lossy-codec damage in a single file, and say when it cannot.

WHY THE NUMBERS HERE ARE TRUSTWORTHY IN A WAY THE HARSHNESS ONES ARE NOT
-----------------------------------------------------------------------
"Harsh" lives in a listener's head: the label has to be elicited, the null is
wide, and 192 paired judgements buy 94% power at d=1.0.  Codec damage is made,
not elicited.  A file either went through a 128 kbps encoder or it did not, so
the corpus below was manufactured from 40 lossless commercial masters, each
encoded and decoded at five settings.  No one was asked anything.

WHAT WAS MEASURED
-----------------
Thresholds were fitted on 20 tracks and scored on the 20 the fit never saw,
split by TRACK -- splitting by file would put one song's clean and damaged
halves on both sides and score memorisation.  Held-out numbers:

    cutoff_hz < 17_100 Hz        "damaged"
        MP3 128k   20/20 = 100% caught
        AAC 128k    1/20 =   5%            <- misses it, AAC keeps a higher edge
        MP3 192k    1/20 =   5%            <- misses it
        lossless    1/20 =   5% false alarm

    cutoff_hz < 19_104 Hz        "suspect", advisory only
        MP3 128k   20/20 = 100%
        MP3 192k   20/20 = 100%
        AAC 128k   19/20 =  95%
        lossless    3/20 =  15% false alarm
        MP3 320k    3/20 =  15%            <- same rate as lossless: no signal
        AAC 256k    3/20 =  15%            <- same rate as lossless: no signal

15% is the FLOOR on false alarms at that recall, not a tuning failure.  Some
lossless commercial masters simply stop early: the lowest clean top edge in
the corpus is 15_639 Hz, 6 of 40 clean files sit under 19_104, and MP3 192k
spans 15_680..18_932 -- straight through the clean distribution.  A spectrum
cannot tell "mastered dark" from "encoded at 192k", so the loose tier is
advisory and nothing acts on it automatically.

WHY hf_flatness IS MEASURED BUT NOT USED TO DECIDE
--------------------------------------------------
Alone it was the best single feature (98% against MP3 128k).  In combination it
adds nothing: a sweep over AND / OR / single-feature rules at a 90% recall
floor landed on `cutoff_hz` alone every time -- the AND threshold it chose
(0.3313) never binds and the OR threshold (0.0020) never fires.  The first
version of this file shipped an OR of two thresholds that had each been fitted
ALONE, and that combination flagged 7 of 40 lossless masters.  It is kept in
the report because it is informative to a person reading the numbers.

FEATURES THAT FAILED, KEPT HERE SO THEY ARE NOT PROPOSED AGAIN
--------------------------------------------------------------
  high-band level standard deviation over time -- 10.04 on mp3-128 against
      10.03 on the original.  Blind to damage that is plainly audible.
  frame_periodicity (autocorrelation of the high-band envelope at the codec's
      own frame length) -- 22/40 and 24/40 paired, i.e. chance.
  cutoff_sd (per-frame cutoff spread) -- separates, but the sign is the
      opposite of the obvious guess: an encoder's brick wall pins the top edge
      and makes it MORE stable, not less.  Weak on its own (55% single-file).

CALIBRATION LIMITS
------------------
The corpus was 48 kHz stereo, 20 s excerpts from 60 s in.  Both thresholds sit
far below either common Nyquist so they carry to 44.1 kHz, but nothing here has
been scored at 44.1 kHz, and a file whose own sample rate caps its bandwidth
below the threshold (22.05 kHz material, or anything resampled down) will read
as damaged for a reason that has nothing to do with a codec.  `measure_codec_
features` reports `bandwidth_limited` so that case can be told apart.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

try:
    import numpy as np
    HAS_NP = True
except ImportError:                                        # pragma: no cover
    HAS_NP = False

# Fitted on 20 tracks, scored on 20 held out.  See the table above.
# Only the cutoff decides; hf_flatness is reported, not thresholded.
CUTOFF_DAMAGED_HZ = 17_100.0    # MP3 128k 100%, lossless false alarm 5%
CUTOFF_SUSPECT_HZ = 19_104.0    # +MP3 192k 100%, AAC 128k 95%, false alarm 15%

# The strict threshold has to clear the loudest-edged damaged file in the
# corpus: MP3 128k topped out at 16_729 Hz.
_MP3_128_MAX_CUTOFF_HZ = 16_729.0

# Above this the detector has no signal: 320k scored 55% and 256k 70%, so a
# file that clears the thresholds is UNPLACED rather than clean.
BLIND_ABOVE_KBPS = 192

_FFT = 1 << 13
_PEAK_DROP_DB = 70.0


@dataclass(frozen=True)
class CodecFeatures:
    cutoff_hz: float
    slope_top: float
    hf_flatness: float
    dropout_rate: float
    cutoff_sd: float
    sample_rate: int
    bandwidth_limited: bool

    def as_dict(self) -> dict[str, Any]:
        return {
            "cutoffHz": round(self.cutoff_hz, 1),
            "slopeTopDbPerOct": round(self.slope_top, 2),
            "hfFlatness": round(self.hf_flatness, 5),
            "dropoutRate": round(self.dropout_rate, 4),
            "cutoffSdHz": round(self.cutoff_sd, 1),
            "sampleRate": self.sample_rate,
            "bandwidthLimited": self.bandwidth_limited,
        }


@dataclass(frozen=True)
class CodecVerdict:
    """`damaged` is None when the detector cannot place the file."""
    damaged: bool | None
    label: str
    reason: str
    features: CodecFeatures

    def as_dict(self) -> dict[str, Any]:
        return {"damaged": self.damaged, "label": self.label,
                "reason": self.reason, "features": self.features.as_dict()}


def measure_codec_features(samples: "np.ndarray", sample_rate: int) -> CodecFeatures:
    """
    The five features, on mono-summed samples.

    Raises RuntimeError without numpy rather than returning zeros, because a
    zero here reads as "no high frequencies" and would be scored as damage.
    """
    if not HAS_NP:
        raise RuntimeError("numpy is required to measure codec features")
    x = np.asarray(samples, dtype=np.float64)
    if x.ndim > 1:
        x = x.mean(axis=1)
    sr = int(sample_rate)
    nyq = sr / 2.0
    hop = _FFT // 2
    if len(x) < _FFT * 4:
        raise ValueError("need at least four FFT frames of audio")

    w = np.hanning(_FFT)
    frames = 1 + (len(x) - _FFT) // hop
    S = np.empty((frames, _FFT // 2 + 1))
    for i in range(frames):
        S[i] = np.abs(np.fft.rfft(x[i * hop:i * hop + _FFT] * w))
    fr = np.fft.rfftfreq(_FFT, 1.0 / sr)
    power = (S ** 2).mean(axis=0)
    pdb = 10.0 * np.log10(np.maximum(power, 1e-30))
    peak = float(pdb.max())

    above = np.where(pdb > peak - _PEAK_DROP_DB)[0]
    cutoff = float(fr[above[-1]]) if len(above) else 0.0

    lo = int(np.searchsorted(fr, 14_000.0))
    hi = int(np.searchsorted(fr, min(nyq - 1000.0, 21_000.0)))
    slope = (float(np.polyfit(np.log2(fr[lo:hi]), pdb[lo:hi], 1)[0])
             if hi > lo + 8 else 0.0)

    fdb = 10.0 * np.log10(np.maximum(S ** 2, 1e-30))
    fpk = fdb.max(axis=1, keepdims=True)
    mask = fdb > (fpk - _PEAK_DROP_DB)
    idx = np.where(mask.any(axis=1),
                   mask.shape[1] - 1 - np.argmax(mask[:, ::-1], axis=1), 0)
    loud = fpk[:, 0] > fpk[:, 0].max() - 40.0
    cutoff_sd = float(np.std(fr[idx][loud])) if int(loud.sum()) > 8 else 0.0

    i0 = int(np.searchsorted(fr, 16_000.0))
    i1 = int(min(np.searchsorted(fr, min(nyq - 500.0, 20_000.0)), len(fr)))
    if i1 > i0 + 2:
        top = 10.0 * np.log10(np.maximum((S[:, i0:i1] ** 2).mean(axis=1), 1e-30))
        top = top[loud] if int(loud.sum()) > 8 else top
        dropout = float(np.mean(top < float(np.median(top)) - 25.0))
    else:
        dropout = 0.0

    i3 = int(np.searchsorted(fr, 10_000.0))
    band = np.maximum(power[i3:i1] if i1 > i3 + 2 else power[i3:], 1e-30)
    flatness = (float(np.exp(np.log(band).mean()) / band.mean())
                if len(band) > 2 else 0.0)

    return CodecFeatures(
        cutoff_hz=cutoff, slope_top=slope, hf_flatness=flatness,
        dropout_rate=dropout, cutoff_sd=cutoff_sd, sample_rate=sr,
        # A 44.1 kHz file cannot hold energy above 22.05 kHz, and anything whose
        # own Nyquist sits near the heavy threshold cannot be judged by it.
        bandwidth_limited=bool(nyq <= CUTOFF_SUSPECT_HZ + 1500.0),
    )


def classify(features: CodecFeatures) -> CodecVerdict:
    """
    Place a file, or refuse to.

    Three values, and `False` is not one of them.  Above the suspect threshold
    the corpus gives no signal at all -- MP3 320k and AAC 256k were flagged at
    exactly the rate lossless was -- so such a file has NOT been shown to be
    clean, and saying it is would repeat the defect that made `NOISE_HIGH`
    useless: a label asserting what the measurement does not support.
    """
    f = features
    if f.bandwidth_limited:
        return CodecVerdict(
            None, "판정 불가",
            f"샘플레이트 {f.sample_rate} Hz 는 이 판정의 임계값보다 대역폭이 "
            f"낮아, 코덱 손상과 구분할 수 없습니다.", f)

    if f.cutoff_hz < CUTOFF_DAMAGED_HZ:
        return CodecVerdict(
            True, "코덱 손상 (MP3 128 kbps 급)",
            f"고역이 {f.cutoff_hz:.0f} Hz 에서 끊깁니다 (임계 "
            f"{CUTOFF_DAMAGED_HZ:.0f}). held-out 20곡에서 MP3 128k 를 "
            f"20/20 잡고 무손실 오탐 1/20. 고역 평탄도는 {f.hf_flatness:.4f} "
            f"입니다 (참고값, 판정에는 쓰지 않음).", f)

    if f.cutoff_hz < CUTOFF_SUSPECT_HZ:
        return CodecVerdict(
            True, "코덱 손상 의심 (192 kbps 급) — 자동 처리 금지",
            f"고역이 {f.cutoff_hz:.0f} Hz 에서 끊깁니다 (임계 "
            f"{CUTOFF_SUSPECT_HZ:.0f}). held-out 에서 MP3 192k 20/20, "
            f"AAC 128k 19/20 을 잡지만 무손실도 3/20 을 잡습니다. 어둡게 "
            f"마스터된 무손실 음원과 구분되지 않으므로 사람이 확인해야 "
            f"합니다.", f)

    return CodecVerdict(
        None, "판정 불가 — 손상 없음이 아님",
        f"{BLIND_ABOVE_KBPS} kbps 보다 높은 인코딩은 이 검출기가 구분하지 "
        f"못합니다 — 코퍼스에서 MP3 320k 와 AAC 256k 가 무손실과 똑같이 "
        f"3/20 로 걸렸습니다. 무손실일 수도 있고 고비트레이트 손실일 수도 "
        f"있습니다.", f)


def detect_codec_damage(samples: "np.ndarray", sample_rate: int) -> CodecVerdict:
    return classify(measure_codec_features(samples, sample_rate))


def detect_codec_damage_in_file(file_path: str) -> CodecVerdict:
    """`detect_codec_damage` for a path rather than samples.

    Added because two callers were each reading the file themselves and one of
    them got the call wrong -- it passed the path straight into
    `detect_codec_damage`, which takes samples, so the guard that depended on
    it logged a TypeError and then behaved as if the codec were unknown.  A
    guard that fails open and says nothing is the hardest kind to notice.

    Raises whatever soundfile raises; the caller decides whether a failed
    measurement is worth a master.
    """
    import soundfile as sf

    data, sample_rate = sf.read(file_path, dtype="float64", always_2d=True)
    return detect_codec_damage(data, sample_rate)


def describe(verdict: CodecVerdict) -> str:
    mark = {True: "손상", False: "깨끗", None: "불명"}[verdict.damaged]
    return f"[{mark}] {verdict.label}\n  {verdict.reason}"
