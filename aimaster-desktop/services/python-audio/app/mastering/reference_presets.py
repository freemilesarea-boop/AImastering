"""
Built-in reference target profiles (v3.4).

Provides genre-curated `TargetProfile` dicts so users can run the iterative
reference-matching mastering WITHOUT supplying an actual reference audio
file.  Each preset is hand-tuned to match the typical spectral / loudness
shape of well-mastered commercial releases in that genre.

Why this matters: the v3.4 reference-matching loop produces excellent
results when fed a good reference, and unpredictable results when fed a
bad one (a quiet demo, a wildly different genre, etc.).  These presets
give users a safe starting point — the iterative loop will chase the
preset's spectral curve and the engine's vocal-protection guards will
keep the lead intact regardless.

Each preset returns the same shape as `compute_target_profile()` so they
plug directly into `run_iterative_mastering(target_profile_override=...)`.

Band conventions (from app/mastering/multiband.py):
    sub  :    20 Hz –    45 Hz  (the part that moves air, not the part you hear)
    low  :    45 Hz –   180 Hz  (bass body)
    mid  :   180 Hz –  1100 Hz  (instrument body, low vocal)
    pres :  1100 Hz –  9000 Hz  (lead vocal, snare, presence)
    air  :  9000 Hz – 20000 Hz  (cymbals, air, sibilance)

Band energy values are *typical* RMS dBFS measurements pulled from a
representative sample of well-mastered commercial tracks in each genre,
clamped to a safe range.  They are intentionally conservative — the
matching loop targets these as a *direction*, not as a hard requirement.

CARRIED ACROSS THE BAND SPLIT, NOT RE-MEASURED.  These values were written for
the old four-band table (low 20–200, mid 200–2000, vocal 2000–5000, high
5000–16000).  When the table was re-derived from measurement into the five
bands above, `derive_eq_correction` kept iterating `BAND_KEYS` and skipping
keys a target does not name — so `vocal` and `high` became dead letters in
silence and these presets started correcting two bands out of five.  The keys
below were converted by the amount the MEASUREMENT moved when the edges moved,
taken from 100 lossless Billboard Hot 100 masters run through this engine's own
`measure_band_profile` (the same set shipped as
profiling/references/billboard-hot100-2026-03-28.reference.json):

    old low   -14.28  ->  new low   -15.38     +1.10 dB
    old mid   -16.99  ->  new mid   -17.29     +0.29 dB
    old vocal -27.68  ->  new pres  -23.12     -4.55 dB
    old high  -30.34  ->  new air   -35.59     +5.25 dB

`sub` IS DELIBERATELY ABSENT and must stay absent until someone measures it per
genre.  Across those 100 masters the 20–45 Hz band runs p10 -47.50, p50 -27.04,
p90 -14.60 dBFS: a 32.9 dB spread, the widest of any band by a factor of four.
Any single number here would be ~16 dB wrong for a third of the chart, and the
loop would chase it to the clamp every time.  An absent key costs nothing — the
correction is skipped — and a wrong one costs 4 dB of misplaced bass.  The
measured five-band target that CAN speak for `sub` is the builtin reference
profile, which is per-track rather than per-genre; see app/profiling/builtin.py.

AND THE ANCHOR IS MEASURED NOW TOO.  Carrying the numbers across the band
split left a defect that predated it: `pres` and `air` were 8–10 dB hotter than
real masters measure, so on real material all eight presets pinned the clamp in
those two bands — +2.00 dB presence (the protection cap) and +4.00 dB air,
identically, for every genre.  18 of 32 live cells pinned.  Eight genre presets
that behave the same way in the top two bands are one preset wearing eight
labels.

A preset's band numbers are two claims in one: a SHAPE (how this genre differs)
and an ANCHOR (what absolute energy counts as normal).  The shape is the
preset's own and nobody measured anything better.  The anchor was never
measured at all.  So every preset keeps its exact offsets and the whole set
slides until `streaming_safe` — the one described as always-applicable, the
conservative default — lands on the chart median:

    low  +3.72    mid  -1.99    pres  -10.72    air  -8.39

That gives a property worth having and worth testing: ON CHART-SHAPED MATERIAL
`streaming_safe` ASKS FOR NOTHING. +0.00 dB in every band. The conservative
default leaves an averagely-mastered track alone, which is what conservative
should mean, and every other preset is a stated distance from that point.

Pinned cells: 18 of 32 → 4 of 32.  The four that remain are genre claims
rather than a broken anchor — edm_loud and hiphop_punchy want 4 dB more bass
than a chart median, jazz_natural 4 dB less, acoustic_warm the full presence
allowance — and the asks per band went from 6/4/1/1 distinct values to 6/4/5/4.
`pres` and `air` tell the presets apart again.

An alternative anchor, centring the set's MEAN on the chart, pins 3 of 32
rather than 4.  It was not chosen: it re-centres the presets instead of sliding
them, so `streaming_safe` would ask for -0.75/-0.25/0.00/-0.25 on material it
should pass through, and one fewer pinned cell does not buy that.

Still not re-measured per genre: the SHAPES.  They remain the original
hand-tuned deviations, and `sub` remains unclaimed for the reason above.  See
tests/test_reference_presets_bands.py.
"""
from __future__ import annotations

from typing import Any


# ── Preset registry ─────────────────────────────────────────────────────────
# Each preset documents:
#   · its target loudness (LUFS)
#   · TP / LRA / 4-band energy / stereo width
#   · A user-facing description and "best for" guidance

REFERENCE_PRESETS: dict[str, dict[str, Any]] = {
    "kpop_modern": {
        "label":       "K-Pop / Modern",
        "description": "현대 K-Pop 표준 — 넓은 스테레오, 강한 베이스, 명료한 보컬",
        "bestFor":     "댄스, 일렉, 트로피컬 K-Pop",
        "targetLufs":     -9.5,
        "targetTruePeak": -1.0,
        "targetLra":      4.0,
        "targetBands":    {"low": -13.38, "mid": -16.29, "pres": -24.12, "air": -35.59},
        "targetStereoWidth": 0.45,
        "targetCrestDb":  7.0,
        "sourceReferencePath": "preset:kpop_modern",
    },
    "edm_loud": {
        "label":       "EDM / Festival",
        "description": "EDM 페스티벌 사운드 — 매우 큰 라우드니스, 강한 sub-bass",
        "bestFor":     "EDM, House, Big Room, Future Bass",
        "targetLufs":     -8.5,
        "targetTruePeak": -1.0,
        "targetLra":      3.5,
        "targetBands":    {"low": -11.38, "mid": -17.29, "pres": -25.12, "air": -34.59},
        "targetStereoWidth": 0.50,
        "targetCrestDb":  6.5,
        "sourceReferencePath": "preset:edm_loud",
    },
    "pop_ballad": {
        "label":       "Pop Ballad",
        "description": "발라드/미드템포 팝 — 자연스러운 다이내믹, 따뜻한 보컬",
        "bestFor":     "발라드, R&B, 어쿠스틱 팝",
        "targetLufs":     -12.0,
        "targetTruePeak": -1.0,
        "targetLra":      7.0,
        "targetBands":    {"low": -15.38, "mid": -17.29, "pres": -22.12, "air": -35.59},
        "targetStereoWidth": 0.35,
        "targetCrestDb":  10.0,
        "sourceReferencePath": "preset:pop_ballad",
    },
    "rock_modern": {
        "label":       "Rock / Alt-Rock",
        "description": "현대 록 — 강한 미드, 빵빵한 드럼, 명료한 보컬",
        "bestFor":     "Alt-Rock, Indie Rock, Pop-Rock",
        "targetLufs":     -10.0,
        "targetTruePeak": -1.0,
        "targetLra":      5.0,
        "targetBands":    {"low": -14.38, "mid": -15.29, "pres": -22.12, "air": -33.59},
        "targetStereoWidth": 0.40,
        "targetCrestDb":  8.0,
        "sourceReferencePath": "preset:rock_modern",
    },
    "hiphop_punchy": {
        "label":       "Hip-Hop / Trap",
        "description": "힙합/트랩 — 공격적인 808, 펀치 있는 드럼, 정면 보컬",
        "bestFor":     "Hip-Hop, Trap, R&B",
        "targetLufs":     -9.0,
        "targetTruePeak": -1.0,
        "targetLra":      4.5,
        "targetBands":    {"low": -10.38, "mid": -18.29, "pres": -23.12, "air": -36.59},
        "targetStereoWidth": 0.40,
        "targetCrestDb":  7.5,
        "sourceReferencePath": "preset:hiphop_punchy",
    },
    "acoustic_warm": {
        "label":       "Acoustic / Folk",
        "description": "어쿠스틱/포크 — 자연스러운 다이내믹, 따뜻한 톤",
        "bestFor":     "Singer-Songwriter, 포크, 라이브 어쿠스틱",
        "targetLufs":     -14.0,
        "targetTruePeak": -1.5,
        "targetLra":      9.0,
        "targetBands":    {"low": -17.38, "mid": -16.29, "pres": -21.12, "air": -34.59},
        "targetStereoWidth": 0.30,
        "targetCrestDb":  12.0,
        "sourceReferencePath": "preset:acoustic_warm",
    },
    "jazz_natural": {
        "label":       "Jazz / Classical",
        "description": "재즈/클래식 — 가장 자연스러운 다이내믹, 보존 우선",
        "bestFor":     "Jazz, 클래식, 어쿠스틱 인스트루먼트",
        "targetLufs":     -16.0,
        "targetTruePeak": -2.0,
        "targetLra":      12.0,
        "targetBands":    {"low": -19.38, "mid": -18.29, "pres": -24.12, "air": -36.59},
        "targetStereoWidth": 0.30,
        "targetCrestDb":  14.0,
        "sourceReferencePath": "preset:jazz_natural",
    },
    "streaming_safe": {
        "label":       "Streaming Safe (-14 LUFS)",
        "description": "Spotify / Apple Music 안전 마스터 — 모든 장르 호환",
        "bestFor":     "장르 불명, 보수적 마스터링이 필요한 경우",
        "targetLufs":     -14.0,
        "targetTruePeak": -1.0,
        "targetLra":      8.0,
        "targetBands":    {"low": -15.38, "mid": -17.29, "pres": -23.12, "air": -35.59},
        "targetStereoWidth": 0.35,
        "targetCrestDb":  10.0,
        "sourceReferencePath": "preset:streaming_safe",
    },
}


def list_reference_presets() -> list[dict[str, Any]]:
    """
    Return public preset metadata for the UI dropdown.
    Each entry: { key, label, description, bestFor, targetLufs }.
    """
    return [
        {
            "key":         k,
            "label":       v["label"],
            "description": v["description"],
            "bestFor":     v["bestFor"],
            "targetLufs":  v["targetLufs"],
            "targetLra":   v["targetLra"],
        }
        for k, v in REFERENCE_PRESETS.items()
    ]


def get_reference_preset(key: str) -> dict[str, Any] | None:
    """Return a full TargetProfile dict for the given preset key, or None."""
    preset = REFERENCE_PRESETS.get(key)
    if not preset:
        return None
    # Strip the UI-only keys to leave a pure TargetProfile shape
    return {
        "targetLufs":          preset["targetLufs"],
        "targetTruePeak":      preset["targetTruePeak"],
        "targetLra":           preset["targetLra"],
        "targetBands":         dict(preset["targetBands"]),
        "targetStereoWidth":   preset["targetStereoWidth"],
        "targetCrestDb":       preset["targetCrestDb"],
        "sourceReferencePath": preset["sourceReferencePath"],
    }


# ── Auto-recommend a preset based on input profile ──────────────────────────

# ── Recommender thresholds, moved with the band edges ───────────────────────
#
# These were literals: `(low - mid) > 2` and `mid > low + 1`.  They are a
# comparison between two band energies, so they are only meaningful against the
# band edges they were tuned for -- and the edges moved.
#
# Measured on the 100 Billboard masters, `low - mid`:
#
#     old bands (20-200 vs 200-2000)    -14.28 - -16.99  =  +2.71 dB
#     new bands (45-180 vs 180-1100)    -15.38 - -17.29  =  +1.91 dB
#
# So the same material reads 0.81 dB less bass-dominant than it used to, and a
# typical chart master sat at 2.71 (above the old threshold of 2, recommending
# `hiphop_punchy`) and now sits at 1.91 (below it, recommending `kpop_modern`).
# The band split would have flipped the recommender's answer for the median
# chart track without anyone touching the recommender.
#
# Both thresholds therefore move by the measured shift, 1.10 - 0.29 = 0.81 dB,
# which keeps the decision boundary over the same material it was drawn for.
BAND_SHIFT_LOW_MINUS_MID_DB = 0.81
BASS_DOMINANCE_DB = round(2.0 - BAND_SHIFT_LOW_MINUS_MID_DB, 2)   # 1.19
MID_DOMINANCE_DB  = round(1.0 + BAND_SHIFT_LOW_MINUS_MID_DB, 2)   # 1.81


def recommend_preset_for_input(input_profile: Any) -> dict[str, Any] | None:
    """
    Best-effort suggestion of a preset based on the input file's existing
    spectral / loudness shape.  Heuristic — definitely not a substitute for
    user choice — but good enough to show "이 곡은 ___ 프리셋이 어울려요".

    Decision tree:
      · LRA > 10 LU + crest > 12 dB → acoustic_warm or jazz_natural
      · LRA 5-10  + crest 8-12      → pop_ballad
      · LRA < 5   + low band heavy  → hiphop_punchy or kpop_modern
      · LRA < 5   + mid band heavy  → rock_modern
      · default                     → streaming_safe (always-applicable)
    """
    try:
        lra   = float(input_profile.lra)
        crest = float(input_profile.crestDb)
        bands = input_profile.bands or {}
    except (AttributeError, TypeError, ValueError):
        return _wrap_with_reason("streaming_safe",
                                  "입력 분석 정보가 부족합니다 — 보수적 기본값 추천")

    # Very dynamic, transient-rich → acoustic / jazz family
    if lra > 10.0 and crest > 12.0:
        return _wrap_with_reason(
            "jazz_natural" if lra > 13 else "acoustic_warm",
            f"LRA {lra:.1f} LU + crest {crest:.1f} dB — 자연스러운 다이내믹",
        )

    # Mid-dynamic ballad/pop
    if 5.0 <= lra <= 10.0 and 8.0 <= crest <= 12.5:
        return _wrap_with_reason(
            "pop_ballad",
            f"LRA {lra:.1f} LU — 발라드 / 미드템포 팝 적합",
        )

    # Low-dynamic loud styles — pick by spectrum
    if lra < 5.0:
        low  = float(bands.get("low",  -30))
        mid  = float(bands.get("mid",  -30))
        # Bass-heavy → hip-hop / k-pop
        if low > mid:
            return _wrap_with_reason(
                "hiphop_punchy" if (low - mid) > BASS_DOMINANCE_DB else "kpop_modern",
                f"low band 우세 ({low:.1f} dB) — 힙합/K-Pop 적합",
            )
        # Mid-heavy → rock
        if mid > low + MID_DOMINANCE_DB:
            return _wrap_with_reason(
                "rock_modern",
                f"mid band 우세 ({mid:.1f} dB) — 록 적합",
            )

    return _wrap_with_reason(
        "streaming_safe",
        f"입력 분석 결과 (LRA {lra:.1f}, crest {crest:.1f}) — 보수적 기본값 추천",
    )


def _wrap_with_reason(preset_key: str, reason: str) -> dict[str, Any]:
    """Bundle a preset key + a Korean reason for the UI tooltip."""
    preset = REFERENCE_PRESETS.get(preset_key)
    if preset is None:
        return {"key": "streaming_safe", "reason": "default", "preset": REFERENCE_PRESETS["streaming_safe"]}
    return {
        "key":    preset_key,
        "label":  preset["label"],
        "reason": reason,
        "targetLufs": preset["targetLufs"],
    }
