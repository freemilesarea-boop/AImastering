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
Thresholds were fitted on 20 tracks and scored on 20 the fit never saw, split
by TRACK -- splitting by file would put one song's clean and damaged halves on
both sides and score memorisation.

    vs MP3 128k   hf_flatness < 0.0814   98%  (0/20 false pos, 1/20 false neg)
                  cutoff_hz   < 17.1 kHz 98%  (1/20, 0/20)
    vs AAC 128k   hf_flatness < 0.174    92%  (2/20, 1/20)
    vs MP3 192k   cutoff_hz   < 19.1 kHz 92%  (3/20, 0/20)
    vs MP3 320k   best of six             55%
    vs AAC 256k   best of six             70%

So this detector finds 128k and 192k and IS BLIND ABOVE THAT.  `verdict` is
three-valued for that reason: a file it cannot place comes back `None`, never
"clean".  Calling 320k clean would be the same error as the harshness label
that claimed a 36 dB difference the audio did not have.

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
HF_FLATNESS_HEAVY = 0.0814      # mp3 128k, 98%
HF_FLATNESS_LOSSY = 0.174       # aac 128k, 92%
CUTOFF_HEAVY_HZ = 17_100.0      # <=128k, 98%
CUTOFF_LOSSY_HZ = 19_100.0      # <=192k, 92%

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
        bandwidth_limited=bool(nyq <= CUTOFF_LOSSY_HZ + 1500.0),
    )


def classify(features: CodecFeatures) -> CodecVerdict:
    """
    Place a file, or refuse to.

    The refusal is the point: 320 kbps scored 55% and AAC 256 kbps 70%, so a
    file that clears the thresholds has NOT been shown to be clean.
    """
    f = features
    if f.bandwidth_limited:
        return CodecVerdict(
            None, "판정 불가",
            f"샘플레이트 {f.sample_rate} Hz 는 이 판정의 임계값보다 대역폭이 "
            f"낮아, 코덱 손상과 구분할 수 없습니다.", f)

    if f.hf_flatness < HF_FLATNESS_HEAVY or f.cutoff_hz < CUTOFF_HEAVY_HZ:
        return CodecVerdict(
            True, "심한 코덱 손상 (128 kbps 급)",
            f"고역 평탄도 {f.hf_flatness:.4f} (임계 {HF_FLATNESS_HEAVY}), "
            f"컷오프 {f.cutoff_hz:.0f} Hz (임계 {CUTOFF_HEAVY_HZ:.0f}). "
            f"검증 정확도 98% (held-out 20곡).", f)

    if f.hf_flatness < HF_FLATNESS_LOSSY or f.cutoff_hz < CUTOFF_LOSSY_HZ:
        return CodecVerdict(
            True, "코덱 손상 (192 kbps 급 이하)",
            f"고역 평탄도 {f.hf_flatness:.4f} (임계 {HF_FLATNESS_LOSSY}), "
            f"컷오프 {f.cutoff_hz:.0f} Hz (임계 {CUTOFF_LOSSY_HZ:.0f}). "
            f"검증 정확도 92% (held-out 20곡).", f)

    return CodecVerdict(
        None, "판정 불가 — 손상 없음이 아님",
        f"{BLIND_ABOVE_KBPS} kbps 보다 높은 인코딩은 이 검출기가 구분하지 "
        f"못합니다 (320 kbps 55%, AAC 256 kbps 70%). 무손실일 수도 있고 "
        f"고비트레이트 손실일 수도 있습니다.", f)


def detect_codec_damage(samples: "np.ndarray", sample_rate: int) -> CodecVerdict:
    return classify(measure_codec_features(samples, sample_rate))


def describe(verdict: CodecVerdict) -> str:
    mark = {True: "손상", False: "깨끗", None: "불명"}[verdict.damaged]
    return f"[{mark}] {verdict.label}\n  {verdict.reason}"
