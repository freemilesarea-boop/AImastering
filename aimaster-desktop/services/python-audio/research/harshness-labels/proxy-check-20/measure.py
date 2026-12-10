"""Measure the EXACT 10 s excerpt that will be played, for all 96 tracks.

The test is "does the engine's own 2-5 kHz measurement of this audio predict a
listener's verdict on this audio".  That only holds if the window measured and
the window played are the same samples, so the start offset is decided here and
carried into the page -- not recomputed there.
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, "/home/user/AImastering/aimaster-desktop/services/python-audio")
from app.profiling import extract_profile          # noqa: E402

TSV = Path(sys.argv[1])
OUT = Path(sys.argv[2])
DL = Path(sys.argv[3])
PREFIX = ("https://nsoesrvwkxqifjcxzvol.supabase.co/storage/v1/object/public/"
          "audio/artist_uploads/")
LEN = 10.0

rows = [l.rstrip("\n").split("\t") for l in TSV.open(encoding="utf-8") if l.strip()]
out = []
for n, (artist, track_id, suffix) in enumerate(rows, 1):
    url = PREFIX + suffix + ".mp3"
    mp3 = DL / "a.mp3"
    if mp3.exists():
        mp3.unlink()
    r = subprocess.run(["curl", "-sS", "--max-time", "120", "-o", str(mp3), url],
                       capture_output=True)
    if r.returncode != 0 or not mp3.exists() or mp3.stat().st_size < 10000:
        print(f"{n:3d} FETCH FAIL {track_id}", flush=True)
        continue
    pr = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                         "format=duration", "-of", "csv=p=0", str(mp3)],
                        capture_output=True, text=True)
    try:
        dur = float(pr.stdout.strip())
    except ValueError:
        print(f"{n:3d} PROBE FAIL {track_id}", flush=True)
        continue
    start = min(60.0, max(0.0, dur - LEN - 5.0))
    with tempfile.TemporaryDirectory() as td:
        wav = Path(td) / "w.wav"
        d = subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                            "-ss", f"{start:.3f}", "-t", f"{LEN:.3f}", "-i", str(mp3),
                            "-ar", "44100", "-ac", "2", "-c:a", "pcm_s24le", str(wav)],
                           capture_output=True)
        if d.returncode != 0 or not wav.exists():
            print(f"{n:3d} DECODE FAIL {track_id}", flush=True)
            continue
        try:
            p = extract_profile(wav, profile_id=track_id)
        except Exception as exc:                            # noqa: BLE001
            print(f"{n:3d} EXTRACT FAIL {track_id}: {type(exc).__name__} {exc}", flush=True)
            continue
    f = p.features
    row = {"artist": artist, "track_id": track_id, "url": url,
           "duration_sec": dur, "excerpt_start_sec": start, "excerpt_length_sec": LEN,
           "integratedLufs": float(f.loudness.integratedLufs),
           "truePeakDbtp": float(f.loudness.truePeakDbtp),
           "harshnessIndex": float(f.tonal.harshnessIndex)}
    for c, v in f.tonal.thirdOctSpectrumDb.items():
        row[f"toct_{c}"] = float(v)
    out.append(row)
    print(f"{n:3d} ok {artist} {track_id[:8]} start={start:6.1f} "
          f"lufs={row['integratedLufs']:7.2f} hi={row['harshnessIndex']:.3f}", flush=True)
    mp3.unlink(missing_ok=True)

OUT.write_text(json.dumps(out, indent=1), encoding="utf-8")
print(f"\nwrote {len(out)}/{len(rows)} rows -> {OUT}")
