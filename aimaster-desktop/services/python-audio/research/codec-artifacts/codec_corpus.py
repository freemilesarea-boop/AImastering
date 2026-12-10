"""Build a codec-damage corpus with MANUFACTURED ground truth, and measure it.

Why this is not the harshness problem: there, "harsh" existed only in a
listener's head, the null was wide, and 192 judgements bought 94% power at
d=1.0.  Here the label is made, not elicited -- a file either went through a
128 kbps encoder or it did not, and no human has to be asked.  A detector that
cannot separate these classes is wrong, with no p-value to argue about.

The clean side has to be genuinely clean.  The catalogue is .mp3, so it cannot
serve: these are lossless FLAC masters.  The audio stays on this machine; only
the numbers in `features.jsonl` leave it.

The candidate features deliberately do NOT include the one that already failed
calibration: "high-band level standard deviation over time" gave 10.04 for
mp3-128 against 10.03 for the original, i.e. it does not see damage that is
plainly audible.  What replaced it:

  cutoff_hz        highest third-octave centre still above peak-70 dB
  slope_top        dB/oct over 14 kHz..Nyquist-1k
  cutoff_sd        per-FRAME cutoff, standard deviation.  A lossless top edge
                   sits still; an encoder moves its bandwidth frame to frame.
  dropout_rate     share of frames whose 16k+ band falls >25 dB under its own
                   median -- bands the encoder zeroed, which a level standard
                   deviation averages away.
  frame_periodicity autocorrelation peak of the high-band envelope at the
                   codec's own frame length (MP3 576/1152, AAC 1024 samples).
  hf_flatness      spectral flatness above 10 kHz: quantisation to a few
                   surviving lines flattens or spikes it.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

SRC_DIR = Path(sys.argv[1])
OUT = Path(sys.argv[2])
LIMIT = int(sys.argv[3]) if len(sys.argv) > 3 else 30
EXCERPT_START, EXCERPT_LEN = 60.0, 20.0

VARIANTS = [
    ("clean", None),
    ("mp3_128", ["-c:a", "libmp3lame", "-b:a", "128k"]),
    ("mp3_192", ["-c:a", "libmp3lame", "-b:a", "192k"]),
    ("mp3_320", ["-c:a", "libmp3lame", "-b:a", "320k"]),
    ("aac_128", ["-c:a", "aac", "-b:a", "128k"]),
    ("aac_256", ["-c:a", "aac", "-b:a", "256k"]),
]
EXT = {"mp3_128": "mp3", "mp3_192": "mp3", "mp3_320": "mp3",
       "aac_128": "m4a", "aac_256": "m4a"}

N = 1 << 13
HOP = N // 2


def features(path: Path) -> dict[str, float]:
    x, sr = sf.read(str(path), dtype="float64", always_2d=True)
    m = x.mean(axis=1)
    if len(m) < N * 4:
        raise ValueError("too short")
    w = np.hanning(N)
    nf = 1 + (len(m) - N) // HOP
    S = np.empty((nf, N // 2 + 1))
    for i in range(nf):
        S[i] = np.abs(np.fft.rfft(m[i * HOP:i * HOP + N] * w))
    fr = np.fft.rfftfreq(N, 1 / sr)
    P = (S ** 2).mean(axis=0)
    Pdb = 10 * np.log10(np.maximum(P, 1e-30))
    peak = Pdb.max()
    nyq = sr / 2.0

    above = np.where(Pdb > peak - 70.0)[0]
    cutoff = float(fr[above[-1]]) if len(above) else 0.0

    lo = np.searchsorted(fr, 14000.0)
    hi = np.searchsorted(fr, min(nyq - 1000.0, 21000.0))
    slope = (float(np.polyfit(np.log2(fr[lo:hi]), Pdb[lo:hi], 1)[0])
             if hi > lo + 8 else 0.0)

    # per-frame cutoff
    fdb = 10 * np.log10(np.maximum(S ** 2, 1e-30))
    fpk = fdb.max(axis=1, keepdims=True)
    mask = fdb > (fpk - 70.0)
    idx = np.where(mask.any(axis=1),
                   mask.shape[1] - 1 - np.argmax(mask[:, ::-1], axis=1), 0)
    fc = fr[idx]
    loud = fpk[:, 0] > fpk[:, 0].max() - 40.0
    cutoff_sd = float(np.std(fc[loud])) if loud.sum() > 8 else 0.0

    # dropouts in the top band
    i0 = np.searchsorted(fr, 16000.0)
    i1 = min(np.searchsorted(fr, min(nyq - 500.0, 20000.0)), len(fr))
    if i1 > i0 + 2:
        top = 10 * np.log10(np.maximum((S[:, i0:i1] ** 2).mean(axis=1), 1e-30))
        top = top[loud] if loud.sum() > 8 else top
        med = float(np.median(top))
        dropout = float(np.mean(top < med - 25.0))
    else:
        dropout = 0.0

    # frame periodicity of the high-band envelope
    i2 = np.searchsorted(fr, 8000.0)
    env = 10 * np.log10(np.maximum((S[:, i2:] ** 2).mean(axis=1), 1e-30))
    env = env - env.mean()
    if len(env) > 64 and env.std() > 0:
        ac = np.correlate(env, env, mode="full")[len(env) - 1:]
        ac = ac / ac[0]
        period = float(np.max(np.abs(ac[1:min(16, len(ac))])))
    else:
        period = 0.0

    i3 = np.searchsorted(fr, 10000.0)
    hb = P[i3:i1] if i1 > i3 + 2 else P[i3:]
    hb = np.maximum(hb, 1e-30)
    flat = float(np.exp(np.log(hb).mean()) / hb.mean()) if len(hb) > 2 else 0.0

    return {"cutoff_hz": cutoff, "slope_top": slope, "cutoff_sd": cutoff_sd,
            "dropout_rate": dropout, "frame_periodicity": period,
            "hf_flatness": flat}


def run(cmd: list[str]) -> bool:
    return subprocess.run(cmd, capture_output=True).returncode == 0


done = set()
if OUT.exists():
    for line in OUT.read_text(encoding="utf-8").splitlines():
        if line.strip():
            done.add(json.loads(line)["track"])

flacs = sorted(SRC_DIR.glob("*.flac"))[:LIMIT]
print(f"{len(flacs)} sources, {len(done)} already measured", flush=True)

with OUT.open("a", encoding="utf-8") as fh:
    for n, src in enumerate(flacs, 1):
        key = src.stem
        if key in done:
            continue
        row: dict = {"track": key, "variants": {}}
        with tempfile.TemporaryDirectory() as td:
            t = Path(td)
            base = t / "clean.wav"
            if not run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                        "-ss", str(EXCERPT_START), "-t", str(EXCERPT_LEN),
                        "-i", str(src), "-ar", "48000", "-ac", "2",
                        "-c:a", "pcm_s24le", str(base)]):
                print(f"{n:3d} SKIP decode {key}", flush=True)
                continue
            ok = True
            for name, enc in VARIANTS:
                if enc is None:
                    wav = base
                else:
                    comp = t / f"{name}.{EXT[name]}"
                    dec = t / f"{name}.wav"
                    if not run(["ffmpeg", "-hide_banner", "-loglevel", "error",
                                "-y", "-i", str(base), *enc, str(comp)]) or \
                       not run(["ffmpeg", "-hide_banner", "-loglevel", "error",
                                "-y", "-i", str(comp), "-ar", "48000", "-ac", "2",
                                "-c:a", "pcm_s24le", str(dec)]):
                        ok = False
                        break
                    wav = dec
                try:
                    row["variants"][name] = features(wav)
                except Exception as exc:                      # noqa: BLE001
                    print(f"{n:3d} SKIP {key} {name}: {exc}", flush=True)
                    ok = False
                    break
            if not ok:
                continue
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        fh.flush()
        c = row["variants"]
        print(f"{n:3d} ok  cutoff clean {c['clean']['cutoff_hz']:6.0f} / "
              f"mp3_128 {c['mp3_128']['cutoff_hz']:6.0f} / "
              f"aac_256 {c['aac_256']['cutoff_hz']:6.0f}   "
              f"sd {c['clean']['cutoff_sd']:5.0f}/{c['mp3_128']['cutoff_sd']:5.0f}",
              flush=True)

print("done", flush=True)
