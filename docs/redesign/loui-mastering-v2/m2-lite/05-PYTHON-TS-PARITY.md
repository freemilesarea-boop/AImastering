# M2-lite — Python / TS Parity

> Cross-language equivalence baseline.  The Rust dsp-core's measurements
> must match the existing Python extractor (industry-standard FFmpeg
> `loudnorm` + libebur128-style K-weighting) closely enough that the
> renderer can swap to Rust without behaviour change.

---

## 1. Harness

`dsp-core/scripts/parity_test.py`:
1. Builds `analyze_wav` (release).
2. Materialises all 9 M1.5 fixtures (cached at `/tmp/aimaster-fixtures/`).
3. Runs Rust `analyze_wav` against each fixture.
4. Runs Python `extract_profile` against the same fixture.
5. Computes per-axis deltas and writes a report.

Run:
```sh
python3 aimaster-desktop/dsp-core/scripts/parity_test.py
```

Outputs:
- `/tmp/aimaster-m2-lite-parity/<fixture>.rust.json`
- `/tmp/aimaster-m2-lite-parity/<fixture>.python.json`
- `/tmp/aimaster-m2-lite-parity/report.json`  (aggregate + per-fixture)

---

## 2. Result table (9 fixtures — first run, one row re-measured 2026-12-07)

| Fixture | LUFS-I R | LUFS-I P | ΔLUFS | TP R | TP P | ΔTP | LRA R | LRA P | corr R | corr P |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| acoustic-fingerpick-01 | -33.279 | -33.320 | **+0.041** | -23.066 | -23.070 | **+0.004** | 20.221 | 20.500 | 1.000 | 0.429 |
| ai-harsh-mix-01 †      |  -6.146 |  -6.080 | **-0.066** |  -0.118 |  -0.110 | **-0.008** |  2.159 |  2.100 | -0.374 | -0.375 |
| ballad-piano-01        | -22.410 | -22.320 | **-0.090** | -15.111 | -15.110 | **-0.001** |  4.390 |  3.800 |  0.988 |  0.939 |
| edm-festival-01        | -13.649 | -13.650 | **+0.001** |  -2.485 |  -2.480 | **-0.005** |  2.789 |  2.700 |  0.887 |  0.706 |
| female-vocal-01        | -15.396 | -15.240 | **-0.156** | -11.496 | -11.330 | **-0.166** |  4.080 |  3.800 |  1.000 |  0.999 |
| hiphop-trap-01         | -17.193 | -17.180 | **-0.013** |  -3.930 |  -3.890 | **-0.040** |  2.637 |  2.700 |  1.000 |  1.000 |
| kpop-modern-01         | -18.028 | -18.040 | **+0.012** |  -7.402 |  -7.340 | **-0.062** |  3.110 |  2.900 |  0.188 |  0.125 |
| lofi-chill-01          | -28.674 | -28.710 | **+0.036** | -15.080 | -15.080 | **-0.000** |  1.065 |  1.200 |  0.997 |  0.998 |
| male-vocal-01          | -16.243 | -15.920 | **-0.323** |  -9.554 |  -9.560 | **+0.006** |  3.783 |  4.100 |  1.000 |  0.995 |

Aggregate:
- **max |ΔLUFS|** = 0.323 LU  (`male-vocal-01`)
- **max |ΔTP|** = 0.166 dB  (`female-vocal-01`)
- **max |Δcorrelation|** = 0.571 (algorithmic difference — see § 4)

† `ai-harsh-mix-01` was rebuilt as fixture v2.0.0 on 2026-12-07 — its declared harsh peak, sub
rumble and clipping were not in the v1.0.0 signal at all (`m1.5/03-M1.5-EXECUTION-REPORT.md`
§4.7), so the WAV changed and the first-run row for it no longer reproduces.  The row above is
from a re-run of this same harness on 2026-12-07 (`python3 dsp-core/scripts/parity_test.py`,
Rust `analyze_wav` built from the same sources).  In that re-run **the other eight rows came
back identical to the first run, digit for digit**, so only this row and the aggregate above
were edited; everything else on this page is still the original measurement.  The aggregate
max |ΔTP| moved because `ai-harsh-mix-01` used to own it (0.221 dB) and now measures 0.008 dB.

---

## 3. Interpretation

### 3.1 LUFS-I — within tight tolerance

Most fixtures agree within ±0.1 LU.  Three exceed slightly:
- `female-vocal-01`: ΔLUFS -0.156 (Rust slightly louder)
- `male-vocal-01`:   ΔLUFS -0.323 (Rust slightly louder)
- `ballad-piano-01`: ΔLUFS -0.090

These are below the GA target of ±0.5 LU and within the M2-lite expected
range (Python uses FFmpeg's `loudnorm` which has its own gating
implementation, Rust uses dsp-core's hand-written gating per BS.1770-4).

### 3.2 TP — excellent agreement

8/9 fixtures within ±0.07 dB.  One outlier:
- `female-vocal-01`: ΔTP -0.166 dB

Within GA target ±0.2 dB.

The first run read this section differently: `ai-harsh-mix-01` was the larger outlier at
ΔTP -0.221 dB, explained there as "the intentionally brickwall signal exercises ISP detection
differently in oversampler designs".  That explanation does not survive the fixture rebuild —
v2.0.0 is clipped harder than v1.0.0 (hard-clipped at -0.2 dBFS, 2.2% of samples on the
ceiling, TP -0.11 dBTP against v1.0.0's -3.55) and the two implementations now agree on it to
0.008 dB.  Whatever caused the 0.221 dB gap, it was specific to that signal, not to brickwall
content in general.

### 3.3 LRA — algorithmic variance

LRA differences up to ±0.6 LU.  Both algorithms claim BS.1770-4
compliance, but the gating threshold and percentile windowing have
documented variance across implementations (libebur128, FFmpeg, ITU
reference).  No public reference signal pins LRA tighter than ±1 LU
across implementations.

### 3.4 Stereo correlation — algorithmic difference

This is the biggest reported gap.  Causes:

- **Rust** computes Pearson correlation over a sliding 1-second window,
  returning the value at the most recent block.
- **Python** computes per-1-second-block correlation and returns the
  arithmetic mean.

Both are valid; neither is wrong.  For mostly-stable stereo signals
(female-vocal, hiphop, lofi) the two agree to 0.005.  For transient-rich
signals (acoustic-fingerpick, edm-festival, kpop) the mean-of-blocks
attenuates short-term deviations, hence the gap.

→ M2-lite-NEXT decision: pick one canonical algorithm and align both
adapters.  Track as issue `M2-LITE-A`.

---

## 4. Tolerances vs M1 → M1.5 baselines

`docs/redesign/loui-mastering-v2/m1/02-MISMATCH-REPORT.md` § 7 set
expected ΔLUFS:

| Stage | Target |
|---|---:|
| M1 baseline (Python ↔ TS preview) | 16.80 LU |
| M1.5 real-music (Python ↔ TS preview) | 3.19 LU |
| **M2-lite (Rust analyzer ↔ Python extractor)** | **0.32 LU** |
| GA target | 0.10 LU |

The Rust analyzer has **closed 50× of the gap in one step** vs the TS
preview heuristic.  Final tightening to ±0.1 LU is a matter of choosing
a canonical FFmpeg-vs-libebur128 reference and aligning the two adapters
(M2-lite-NEXT issue).

---

## 5. Issues for M2-lite-NEXT

| ID | Issue | Severity |
|---|---|---|
| **M2-LITE-A** | Stereo correlation algorithm: sliding vs mean-of-blocks divergence | Low — both correct, pick one |
| **M2-LITE-B** | Vocal fixtures show systematic +0.15 LU Rust offset — investigate K-weighting coefficient precision | Medium |
| **M2-LITE-C** | LRA gating threshold needs cross-check against ITU reference signals | Medium |
| **M2-LITE-D** | Add EBU R128 Tech 3341/3342 reference vector tests to CI | High |

---

## 6. CI integration plan

The parity script is shaped for direct CI use:

```yaml
# .github/workflows/dsp-core.yml (M2-lite-NEXT)
- name: Build Rust analyzer
  run: cd aimaster-desktop/dsp-core && cargo build --release --example analyze_wav

- name: Run Rust unit tests
  run: cd aimaster-desktop/dsp-core && cargo test -p loui-dsp

- name: Run Rust benchmark (collect baselines)
  run: cd aimaster-desktop/dsp-core && cargo bench --bench analyzer_bench

- name: Cross-language parity
  run: |
    cd aimaster-desktop/services/python-audio
    pytest tests/test_engine_preset_realmusic.py  # materialise fixtures
    python3 ../../dsp-core/scripts/parity_test.py

- name: Verify parity ≤ tolerance
  run: |
    python3 -c '
    import json
    r = json.load(open("/tmp/aimaster-m2-lite-parity/report.json"))
    assert r["aggregate"]["maxLufsDelta"] < 0.5
    assert r["aggregate"]["maxTpDelta"]   < 0.3
    '
```

Deferred from this commit — needs the workflow file + runner choice.
