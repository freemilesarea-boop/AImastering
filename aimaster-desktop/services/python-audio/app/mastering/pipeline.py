"""
Full 6-stage commercial mastering pipeline.

Stage 1 — Input analysis + spectral balance measurement
Stage 2 — Preprocessing warnings (DC, sample rate, mono, clipping)
Stage 3 — Adaptive low-end + mid/high EQ (streaming-optimized)
Stage 4 — Bus compression (glue, not limiting)
Stage 5 — Loudness normalization (loudnorm 2-pass, target -14.5 LUFS, TP=-1.5)
Stage 6 — Brickwall true-peak limiter (ceiling -1.0 dBTP)

Design principles:
  - Do NOT blindly push LUFS — perceived loudness > numeric LUFS
  - Over-compression is forbidden — LRA must stay above 4 LU
  - If track already exceeds -14 LUFS, reduce gain instead of limiting harder
  - Spectral analysis drives adaptive EQ so every track gets what it needs
  - loudnorm TP=-1.5 leaves headroom; the limiter catches residual overshoots

Error policy:
  - FFmpegError  → logged in full (stderr saved), user gets Korean message
  - All other exceptions → caught, logged, re-raised with Korean summary
"""
from __future__ import annotations

import os
import time
import tempfile
from typing import Any, Callable

from app.utils.ffmpeg_wrapper import (
    FFmpegError,
    ffprobe_info,
    loudnorm_pass1,
    loudnorm_pass2,
    apply_limiter,
    apply_filter_chain,
    intermediate_bit_depth,
    measure_output,
    export_preview_mp3,
    parse_audio_stream,
    parse_bit_depth,
    extract_file_info,
    set_debug_recorder,
)
from app.utils.audio_io import analyze_waveform, waveform_stats_to_dict
from app.utils.isp_safety import apply_isp_safety

# How far under the requested ceiling every `alimiter` in this module aims.
#
# ffmpeg's alimiter is not oversampled: it clips the SAMPLE peak, and the
# inter-sample peak an ITU BS.1770 meter reports sits above that -- 0.45 to
# 0.62 dB above it, measured on real material through this pipeline.  So an
# alimiter asked for exactly the ceiling delivers a master over the ceiling.
#
# The margin is not the guarantee; `apply_isp_safety` is, because it measures.
# This only keeps the static down-gain that pass applies small enough not to
# be audible.  It was written out as `target_tp - 0.3` in the main limiter and
# omitted entirely in the final tonal guard, which is how a -0.8 dBTP request
# shipped at -0.18: the guard boosted the low end, re-limited at the raw
# ceiling, and nothing re-measured true peak afterwards.
ALIMITER_ISP_MARGIN_DB = 0.3
from app.utils.waveform_image import (
    generate_waveform_png,
    generate_waveform_dual_png,
    WaveformImageError,
)
from app.utils.debug_logger import DebugRecorder
from app.utils.env_info import is_debug_mode
from app.utils.vocal_protection import (
    VocalProtectionReport,
    clamp_entry_gain_db,
    clamp_limiter_input_gain_db,
    classify_vocal_loss,
)
from app.mastering.eq import build_eq_filter, build_eq_filter_with_report
from app.mastering.multiband import build_multiband_eq_chain
from app.mastering.band_match_solver import (
    describe as describe_band_solve,
    solve_band_eq,
)
from app.mastering.band_verify import (
    describe as describe_band_verify,
    verify_band_delivery,
)
from app.mastering.dynamics_guard import (
    compressor_ratio_ceiling,
    describe as describe_dynamics_guard,
)
from app.mastering.dynamics import build_dynamics_filter, describe_dynamics, get_comp_params, estimate_comp_gr
from app.mastering.dynamic_eq import build_dynamic_eq_chain
from app.mastering.effects import (
    saturation_filter,
    stereo_width_filter,
    soft_clipper_filter,
    deesser_filter,
    get_mode_defaults as get_effects_defaults,
)
from app.mastering.safe_modes import recommend_modes
from app.analysis.metrics import compute_metrics, build_metric_comparison
from app.analysis.segment_analysis import compute_segment_timeseries
from app.qc.quality_check import run_quality_check
from app.qc.limiter_check import run_limiter_check
from app.qc.gain_staging import build_gain_staging_report
from app.mastering.loudness_policy import resolve_target_lufs
from app.utils.logger import log

# ── Quality-check thresholds ──────────────────────────────────────────────────

_TARGET_LUFS      = -14.0   # streaming target
_TARGET_TP        = -1.0    # default limiter ceiling
_LUFS_TOLERANCE   = 0.5     # dB: tighter than before — correction pass kicks in if exceeded
_MIN_LRA          = 4.0     # LU
_TP_GUARD_DB      = 0.0     # dBTP: max acceptable overshoot before warning

# ── Limiter strength → input gain (dB) + attack/release ──────────────────────
# v3.3 — limiter is now a peak-safety device, not a loudness-pushing device.
# input_gain_db only adds *small* push to compensate for measurement error;
# loudness matching is done by the explicit volume= node BEFORE this stage.
# Values were previously {0.5, 2.0, 4.0} which combined with entry_gain (up to
# +24 dB) caused brickwalling on vocals.  See "급긴급 엔진 구조 개선" (v3.3).
LIMITER_STRENGTHS: dict[str, dict[str, float]] = {
    "low":    {"input_gain_db": 0.0, "attack_ms": 8.0, "release_ms": 200.0},
    "medium": {"input_gain_db": 0.5, "attack_ms": 5.0, "release_ms": 120.0},
    "high":   {"input_gain_db": 1.5, "attack_ms": 3.0, "release_ms":  60.0},
}

# 절대값이 작은 (= 큰 라우드니스) 타깃은 loudnorm linear 모드로 도달 불가 → dynamic 사용
_LOUDNORM_DYNAMIC_THRESHOLD = -12.0

# v3.2 — high-LUFS 모드 식별. dynamic loudnorm 의 short-term envelope 가 만드는
# 출렁임/펌핑을 막기 위해 정적 체인 (volume 노드 + alimiter) 으로 우회한다.
_STATIC_CHAIN_STYLES = {"loud", "kpop_loud"}
# v3.3 — 정적 체인 entry gain 한도.  과거 +24 dB 까지 허용했으나 그 결과
# 메인 멜로디 transient 가 limiter 에서 brickwall 되고 background 가
# 상대적으로 올라오는 문제 발생.  +6 dB 로 제한하고 부족분은 correction
# pass 가 단계적으로 채운다 (각 단계마다 safety limiter 가 더 부드럽게 작동).
_STATIC_ENTRY_GAIN_MAX = 6.0    # dB  (was 24.0)
_STATIC_ENTRY_GAIN_MIN = -12.0  # dB  (was -24.0)
# 정적 체인이 단일 패스로 도달 못한 양만큼 correction pass 가 메꾸므로
# 두 단계의 push 가 각자 더 적고 limiter GR 도 분산된다.


def _should_use_static_chain(target_lufs: float, style: str) -> bool:
    """
    high-LUFS 모드 (loud, kpop_loud) 또는 target_lufs > -12 → 정적 체인 사용.
    정적 체인은 loudnorm pass2 대신 단일 volume 노드로 라우드니스 매칭하므로
    dynamic loudnorm 의 시간 가변 게인이 만드는 short-term spread (= 출렁임)
    가 발생하지 않는다.
    """
    if style in _STATIC_CHAIN_STYLES:
        return True
    return target_lufs > _LOUDNORM_DYNAMIC_THRESHOLD


def _static_entry_gain_db(target_lufs: float, pre_lufs: float) -> tuple[float, str | None]:
    """
    정적 체인의 loudness match 게인 (target_lufs - pre_lufs) + clamp.
    한도 초과 시 correction pass 가 잡아주므로 push 부족은 자동 보정된다.
    Returns (gain_db, warning_message_or_None).
    """
    if pre_lufs is None or pre_lufs != pre_lufs or pre_lufs <= -90.0:
        return 0.0, "입력이 거의 무음입니다 — loudness match 게인을 적용할 수 없습니다."
    desired = target_lufs - pre_lufs
    clamped = max(_STATIC_ENTRY_GAIN_MIN, min(_STATIC_ENTRY_GAIN_MAX, desired))
    if abs(desired - clamped) > 0.01:
        return clamped, (f"입력이 너무 작아 {desired:+.1f} dB 푸시가 필요합니다. "
                         f"{clamped:+.1f} dB 로 제한합니다.")
    return clamped, None


ProgressCallback = Callable[[str, int, str], None]


def _noop_progress(_job_id: str, _pct: int, _stage: str) -> None:
    pass


# ── v3.4.7 — Tonal-balance issue classifier + final guard ───────────────────

def _classify_tonal_issue(issue: str) -> str:
    """Map a Korean issue string from gain_staging into a UI warning code.

    Codes (priority — most specific first):
      TELEPHONE_SOUND  — bass loss + bright tilt (low_loss + tilt > +4)
      BASS_HEAVY       — bass overload (lowEnergyRatio > 1.30)
      HIGH_HEAVY       — bright tilt without bass loss
      MUFFLED          — dark tilt (tilt < -4 dB)
      TONAL_IMBALANCE  — generic catch-all
      GAIN_STAGING_IMBALANCE — non-tonal (vocal/limiter/etc.)
    """
    txt = issue
    if "텔레폰" in txt or "전화기" in txt:
        return "TELEPHONE_SOUND"
    if "베이스 과다" in txt or "베이스 다소 과다" in txt:
        return "BASS_HEAVY"
    if "답답" in txt or "어두운" in txt:
        return "MUFFLED"
    if "얇은" in txt or "밝은 쪽" in txt:
        return "HIGH_HEAVY"
    if "저역 손실" in txt or "저역" in txt and "감소" in txt:
        return "TELEPHONE_SOUND"
    if "고역" in txt or "고역-저역" in txt:
        return "HIGH_HEAVY"
    return "GAIN_STAGING_IMBALANCE"


def _build_tonal_correction_chain(
    pre_report: dict[str, Any],
    target_tp: float,
) -> tuple[str, list[dict[str, Any]]]:
    """Inspect the gain_staging report and build a corrective filter chain.

    Returns (filter_string, applied_moves).  Empty filter = no correction needed.

    Decision logic (linear ratios, NOT dB) — v3.5 Phase 1: limits raised
    from ±1.5 dB → ±2.5 dB to handle larger imbalances surfaced by the
    architecture analysis (worst-case −10 dB LOW loss in fallback path).
      lowEnergyRatio < 0.75   → +0.5~+2.5 dB warmth bell at 90 Hz
      lowEnergyRatio > 1.30   → -0.5~-2.5 dB shelf cut at 80–120 Hz
      highLowTiltDb  > +4 dB  → -0.5~-2.5 dB high-shelf at 10 kHz
      highLowTiltDb  < -4 dB  → +0.5~+2.0 dB high-shelf at 8 kHz

    Final safety limiter (level_in=1.0) is appended so any peaks the EQ
    introduces don't slip past the ceiling.
    """
    parts:   list[str] = []
    applied: list[dict[str, Any]] = []

    low_ratio = pre_report.get("lowEnergyRatio")
    tilt_db   = pre_report.get("highLowTiltDb")

    # ── v3.5 Phase 2: TARGET-CONVERGENCE 1-PASS solver ──
    # Converge BOTH lowEnergyRatio AND highLowTilt to ideal (0.85-1.15 / ±2)
    # simultaneously in a single corrective ffmpeg pass.  Math-based — uses
    # the empirical effectiveness lookup from tonal_budget.py.
    import math as _m
    from app.mastering.tonal_budget import (
        KPOP_LOUD_TARGETS, gain_for_band_change,
    )

    target_low_lo, target_low_hi = KPOP_LOUD_TARGETS.low_relative_db_ideal
    target_tilt_lo, target_tilt_hi = KPOP_LOUD_TARGETS.high_low_tilt_ideal

    warmth_db:    float = 0.0
    low_trim_db:  float = 0.0
    high_shelf_db: float = 0.0

    # ── LOW band convergence ──
    # lowEnergyRatio is computed as 10^(lowRelativeDb / 10) where
    # lowRelativeDb = lowΔ - midΔ.  Target = ratio 0.85–1.15, i.e.
    # lowRelativeDb in (-0.7, +0.6).  Compute residual band-change needed.
    if low_ratio is not None:
        cur_low_rel_db = 10.0 * _m.log10(max(low_ratio, 1e-6))
        if cur_low_rel_db < target_low_lo:
            # bass-light: need to RAISE LOW band by Δ = target_low_lo - cur
            needed_band_change = target_low_lo - cur_low_rel_db
            warmth_db = gain_for_band_change(
                "low_warmth_bell_90", needed_band_change, max_gain_db=2.5,
            )
            if warmth_db >= 0.05:
                parts.append(f"equalizer=f=90:t=q:w=0.7:g={warmth_db:+.2f}")
                applied.append({
                    "where": "final_guard.warmth_bell", "freq": 90,
                    "gainDb": warmth_db,
                    "reason": (f"lowRelativeDb={cur_low_rel_db:+.2f} < "
                               f"{target_low_lo:+.2f} → need +{needed_band_change:.2f}"),
                })
        elif cur_low_rel_db > target_low_hi:
            # bass-heavy: need to LOWER LOW band by Δ = cur - target_low_hi
            needed_band_change = -(cur_low_rel_db - target_low_hi)  # negative
            low_trim_db = gain_for_band_change(
                "low_trim_bell_100", needed_band_change, max_gain_db=2.5,
            )
            if low_trim_db <= -0.05:
                parts.append(f"equalizer=f=100:t=q:w=0.9:g={low_trim_db:+.2f}")
                applied.append({
                    "where": "final_guard.low_trim", "freq": 100,
                    "gainDb": low_trim_db,
                    "reason": (f"lowRelativeDb={cur_low_rel_db:+.2f} > "
                               f"{target_low_hi:+.2f} → need {needed_band_change:+.2f}"),
                })

    # ── HIGH-band tilt convergence ──
    # NOTE: a high-shelf trim ALSO reduces the LOW relative — but only
    # because it reduces highs, not lows.  Tilt = highΔ − lowΔ.  Trimming
    # high shelf reduces highΔ → reduces tilt.  Doesn't affect lowΔ.
    if tilt_db is not None:
        if tilt_db > target_tilt_hi:
            # Bright tilt — shelf at 10 kHz down.  Reduce tilt to target_tilt_hi.
            needed_high_change = -(tilt_db - target_tilt_hi)
            high_shelf_db = gain_for_band_change(
                "high_shelf_10000", needed_high_change, max_gain_db=2.5,
            )
            if high_shelf_db <= -0.05:
                parts.append(f"highshelf=f=10000:g={high_shelf_db:+.2f}")
                applied.append({
                    "where": "final_guard.high_shelf_trim", "freq": 10000,
                    "gainDb": high_shelf_db,
                    "reason": (f"tilt={tilt_db:+.2f} > {target_tilt_hi:+.1f} → "
                               f"need {needed_high_change:+.2f}"),
                })
        elif tilt_db < target_tilt_lo:
            # Dark tilt — shelf at 8 kHz up.
            needed_high_change = target_tilt_lo - tilt_db
            high_shelf_db = gain_for_band_change(
                "high_shelf_8000", needed_high_change, max_gain_db=2.0,
            )
            if high_shelf_db >= 0.05:
                parts.append(f"highshelf=f=8000:g={high_shelf_db:+.2f}")
                applied.append({
                    "where": "final_guard.high_shelf_lift", "freq": 8000,
                    "gainDb": high_shelf_db,
                    "reason": (f"tilt={tilt_db:+.2f} < {target_tilt_lo:+.1f} → "
                               f"need {needed_high_change:+.2f}"),
                })

    # v3.5 Phase 1 BUGFIX — only attach safety limiter when ANY applied
    # move is a BOOST.  Pure cuts can never push peaks above the existing
    # ceiling, so a limiter (even with asc=0 level=disabled) only makes
    # things worse — it broadband-reduces and neutralizes the EQ's
    # relative-ratio effect.  Empirical:
    #   cut + limiter(asc=0, level=disabled): both LOW and MID dropped
    #     equally by the limiter → relative ratio unchanged
    #   cut, no limiter: LOW dropped only at the EQ centre band → ratio fixes
    has_boost = any(float(a.get("gainDb", 0.0)) > 0 for a in applied)
    if parts and has_boost:
        # Same margin as the main limiter.  This aimed at the raw ceiling, which
        # on a boost put the output over it with no pass left to notice.
        lim_out = 10.0 ** ((target_tp - ALIMITER_ISP_MARGIN_DB) / 20.0)
        parts.append(
            f"alimiter=level_in=1.0:level_out=1:limit={lim_out:.6f}"
            f":attack=5.0:release=80.0:asc=0:level=disabled"
        )

    return ",".join(parts), applied


def _reduce_to_delivery_depth(
    output_path: str, *, sample_rate: int, work_depth: int, bit_depth: int,
) -> bool:
    """Reduce the finished render from the working depth to the delivery depth.

    The chain runs at `work_depth` (24-bit or better) so that the two or three
    ffmpeg passes in series do not each throw away the bottom bits — measured,
    three undithered 16-bit passes leave 13 dB more harmonic distortion on a
    quiet tone than one does.  This is the single pass that reduces, and the
    only one that dithers.

    A no-op when the chain was already running at the delivery depth.
    Returns True when it actually converted.
    """
    if int(work_depth) <= int(bit_depth):
        return False

    out_dir = os.path.dirname(os.path.abspath(output_path)) or "."
    fd, tmp = tempfile.mkstemp(suffix="_deliver.wav", prefix="aimaster_", dir=out_dir)
    os.close(fd)
    try:
        apply_filter_chain(output_path, tmp, "anull",
                           sample_rate=sample_rate, bit_depth=bit_depth, dither=True)
        os.replace(tmp, output_path)
        log("INFO", f"[deliver] {work_depth}-bit → {bit_depth}-bit, dithered")
        return True
    except Exception as exc:
        # The render at the working depth is still a valid, better-than-asked-for
        # file.  Losing it to a failed format conversion would be the worse
        # outcome, so keep it and say what happened.
        log("ERROR", f"[deliver] word-length reduction failed, keeping {work_depth}-bit: {exc}")
        try:
            if os.path.exists(tmp): os.unlink(tmp)
        except OSError:
            pass
        return False


def _apply_final_tonal_guard(
    output_path: str,
    *,
    sample_rate: int,
    work_depth: int,
    target_tp: float,
    input_metrics: dict[str, Any],
    output_metrics: dict[str, Any],
    input_path: str,
    pipeline_stages: dict[str, float],
    recorder: Any,
    applied_corrections: list[str],
    pipeline_warnings: list[dict[str, str]],
    pre_report: dict[str, Any],
    loudness_policy_reason: str | None = None,
    skip_isp_safety: bool = False,
) -> dict[str, Any]:
    """Run the final tonal-balance correction pass if needed.

    Writes at the WORKING depth, not the delivery depth: this is another
    intermediate rewrite, and the single reduction happens after it.

    No-op when pre_report is already balanced.  Otherwise renders one
    additional ffmpeg pass through the corrective EQ chain and re-measures
    the gain-staging report so callers see the corrected numbers.

    Returns the (possibly fresh) gain_staging report.
    """
    chain, applied = _build_tonal_correction_chain(pre_report, target_tp)
    if not chain or not applied:
        return pre_report

    log("INFO", f"[final-guard] applying tonal correction: {chain}")
    recorder.event("INFO", "final tonal guard triggered",
                   lowEnergyRatio=pre_report.get("lowEnergyRatio"),
                   highLowTiltDb=pre_report.get("highLowTiltDb"),
                   appliedMoves=applied)

    output_dir = os.path.dirname(os.path.abspath(output_path)) or "."
    fd, tmp = tempfile.mkstemp(suffix="_tonal.wav", prefix="aimaster_",
                               dir=output_dir)
    os.close(fd)
    try:
        apply_filter_chain(output_path, tmp, chain,
                           sample_rate=sample_rate, bit_depth=work_depth)
        os.replace(tmp, output_path)
    except Exception as exc:
        log("ERROR", f"[final-guard] correction render failed: {exc}")
        try:
            if os.path.exists(tmp): os.unlink(tmp)
        except OSError: pass
        return pre_report

    # ── Restore the true-peak guarantee this pass just invalidated ─────────
    #
    # `run_pipeline` measures the inter-sample peak and pulls the file down to
    # the ceiling -- and then calls this function, which renders the file
    # again through a boost and a non-oversampled limiter.  Everything that
    # pass established was stale the moment the replace above succeeded, and
    # nothing downstream looked again: a -0.8 dBTP request measured -0.18 and
    # -0.35 dBTP on two real renders, over the ceiling by 0.45 to 0.62 dB.
    #
    # It is re-run HERE rather than after the call site because this is the
    # function that broke it.  A guarantee restored by the caller is a
    # guarantee the next caller forgets.
    if skip_isp_safety:
        log("INFO", "[final-guard] ISP re-check skipped (fast mode)")
    else:
        try:
            isp_gain = apply_isp_safety(output_path, ceiling_dbtp=target_tp,
                                        headroom_db=0.1)
        except Exception as exc:                                  # noqa: BLE001
            isp_gain = None
            log("WARN", f"[final-guard] ISP re-check failed: {exc}")
        if isp_gain is None:
            # Same reasoning as the pipeline's own branch: a safety device that
            # did not run is not a line for the log file.  The user is about to
            # upload this.
            pipeline_warnings.append({
                "code": "ISP_SAFETY_UNAVAILABLE",
                "level": "warning",
                "userMessage": (
                    "톤 보정 후 인터샘플 피크 안전장치를 실행하지 못했습니다 — "
                    f"출력 트루 피크가 한계({target_tp:.1f} dBTP)를 넘었을 수 "
                    "있습니다. 스트리밍 플랫폼에 올리기 전에 확인하세요."
                ),
            })
            log("WARN", "[final-guard] true peak is not guaranteed after correction")
        elif abs(isp_gain) > 0.01:
            pipeline_stages["finalGuardIspCorrectionDb"] = round(float(isp_gain), 3)
            applied_corrections.append(f"final-guard ISP safety ({isp_gain:+.2f} dB)")
            log("INFO", f"[final-guard] ISP re-check applied {isp_gain:+.2f} dB")

    # Append a human-readable correction line (UI shows it in the chain badge)
    summary_bits = []
    for a in applied:
        summary_bits.append(f"{a['where'].split('.')[-1]} {a['gainDb']:+.1f} dB")
    applied_corrections.append(f"Final tonal guard ({', '.join(summary_bits)})")

    # Stash the applied moves in pipeline_stages for the gain-staging report
    pipeline_stages["finalTonalCorrectionDb"] = round(
        sum(float(a.get("gainDb", 0.0)) for a in applied), 2,
    )

    # Surface a TONAL_GUARD_APPLIED info-level note so the UI can show it.
    pipeline_warnings.append({
        "code":   "TONAL_GUARD_APPLIED",
        "level":  "info",
        "userMessage": (
            f"톤 밸런스 자동 보정 적용: "
            + ", ".join(f"{a['where'].split('.')[-1]} {a['gainDb']:+.2f} dB"
                        for a in applied)
        ),
    })

    # Re-measure gain-staging
    try:
        new_report = build_gain_staging_report(
            input_metrics  = input_metrics,
            output_metrics = output_metrics,
            input_path     = input_path,
            output_path    = output_path,
            pipeline_stages = pipeline_stages,
            # Carried through, or the re-measured report would drop the field
            # the first one had and the panel would change after a correction.
            loudness_policy_reason = loudness_policy_reason,
        )
        log("INFO",
            f"[final-guard] post-correction lowEnergyRatio="
            f"{new_report.get('lowEnergyRatio')}, "
            f"highLowTiltDb={new_report.get('highLowTiltDb')}, "
            f"verdict={new_report.get('verdict')}")
        return new_report
    except Exception as exc:
        log("WARN", f"[final-guard] re-measure failed: {exc}")
        return pre_report


# ── Filter chain builder ──────────────────────────────────────────────────────

def _build_filter_chain(
    style: str,
    ai_detections: dict[str, bool],
    apply_ai_corrections: bool,
    input_peak_db: float,
    low_to_mid_db: float,
    high_to_mid_db: float,
    *,
    saturation_amount: float | None = None,
    stereo_width: float | None = None,
    output_gain_db: float = 0.0,
    dynamic_eq_intensity: float = 1.0,
    safe_mode_overrides: dict[str, Any] | None = None,
    protection_log: list[dict] | None = None,
    air_boost_ceiling_db: float | None = None,
    comp_ratio_ceiling: float | None = None,
) -> tuple[str, list[str], list[dict], dict, str]:
    """
    Combine Stage-3 EQ → Stage-3.5 Dynamic EQ → Stage-4 dynamics → Stage-4.5
    effects (deesser / saturation / stereo widening / output gain) into a
    single ffmpeg filter chain.  Loudnorm + brickwall limiter are added by
    the caller.

    Returns:
        (filter_string, applied_correction_strings, eq_move_dicts, dyn_eq_report,
         static_eq_chain)

    `static_eq_chain` is the style's own EQ nodes on their own, so a caller can
    measure what they do to each band.  It is already inside `filter_string`;
    it is handed back separately because the band matcher has to know what the
    style will do to the bands it just corrected.
    """
    applied: list[str] = []

    # Stage 3 — Adaptive streaming EQ
    eq_chain, eq_moves = build_eq_filter_with_report(
        style,
        low_to_mid_db=low_to_mid_db,
        high_to_mid_db=high_to_mid_db,
        ai_detections=ai_detections,
        apply_ai_corrections=apply_ai_corrections,
        air_boost_ceiling_db=air_boost_ceiling_db,
    )

    if apply_ai_corrections:
        if ai_detections.get("harshHighMid"):
            applied.append("고음역 거친 주파수 보정 (4 kHz −3 dB)")
        if ai_detections.get("boomyLowEnd"):
            applied.append("저음역 과잉 보정 (120 Hz −4 dB)")

    applied.append("스트리밍 베이스 EQ (80Hz 밀도 +, 250Hz 머드 -, 12kHz 에어 +)")
    if style != "balanced":
        applied.append(f"{style.capitalize()} 스타일 오버레이 적용")

    # Stage 3.5 — Dynamic EQ (v3.4.7: kpop_loud boomy/muddy 가 입력 spectrum
    # 에 따라 adaptive 하게 강도 조절됨)
    dyn_eq_report = build_dynamic_eq_chain(
        style, intensity=dynamic_eq_intensity, protection_log=protection_log,
        low_to_mid_db=low_to_mid_db, high_to_mid_db=high_to_mid_db,
    )

    # Vocal Safe Mode: drop bands whose centre frequency lies in the 2-6 kHz
    # vocal range so heavy cuts can't crush vocal presence.
    so = safe_mode_overrides or {}
    if so.get("vocal_band_protection"):
        kept_bands = []
        kept_parts = []
        for band, part in zip(dyn_eq_report.get("bands", []),
                              (dyn_eq_report.get("chain") or "").split(",")):
            f = float(band.get("freq", 0))
            if 2000.0 <= f <= 6000.0 and band.get("mode") == "cut":
                continue  # skip this cut
            kept_bands.append(band)
            if part:
                kept_parts.append(part)
        dyn_eq_report = {
            **dyn_eq_report,
            "bands": kept_bands,
            "chain": ",".join(kept_parts),
        }

    dyn_eq_chain = dyn_eq_report.get("chain", "")
    if dyn_eq_chain and dyn_eq_report.get("bands"):
        engine = dyn_eq_report.get("engine", "fallback")
        n_bands = len(dyn_eq_report.get("bands", []))
        applied.append(
            f"Dynamic EQ ({n_bands} 밴드, "
            f"{'동적' if engine == 'adynamicequalizer' else '정적 fallback'})"
        )

    # Stage 4 — Bus compression (vocal-protected)
    dyn_chain = build_dynamics_filter(
        style, input_peak_db, protection_log=protection_log,
        ratio_ceiling=comp_ratio_ceiling,
    )
    applied.append(describe_dynamics(style))

    # Stage 4.5 — effects
    defaults = get_effects_defaults(style)
    sat = saturation_amount if saturation_amount is not None else defaults["saturation"]
    width = stereo_width if stereo_width is not None else defaults["stereo_width"]
    use_deesser = bool(defaults.get("deesser", False))
    if so.get("deesser_disabled"):
        use_deesser = False

    deesser_str   = deesser_filter()        if use_deesser    else ""
    saturation_str = saturation_filter(sat) if sat > 0.001    else ""
    width_str     = stereo_width_filter(width)
    gain_str      = (f"volume={max(-12.0, min(12.0, output_gain_db)):.2f}dB"
                     if abs(output_gain_db) > 0.01 else "")

    if deesser_str:
        applied.append("De-esser 6.5kHz −1.5dB")
    if saturation_str:
        applied.append(f"Harmonic saturation (강도 {sat:.2f})")
    if width_str:
        applied.append(f"Stereo width ×{width:.2f}")
    if gain_str:
        applied.append(f"Output gain {output_gain_db:+.1f} dB")

    parts = [p for p in (eq_chain, dyn_eq_chain, dyn_chain, deesser_str,
                         saturation_str, width_str, gain_str) if p]
    return ",".join(parts), applied, eq_moves, dyn_eq_report, eq_chain


# ── Main pipeline ─────────────────────────────────────────────────────────────

def run_pipeline(
    input_path: str,
    output_path: str,
    *,
    style: str = "balanced",
    target_lufs: float = _TARGET_LUFS,
    # True when the caller deliberately chose target_lufs (user slider, preset,
    # API). False → the commercial loudness policy resolves it from the input.
    explicit_target_lufs: bool = True,
    target_tp: float = _TARGET_TP,
    lra: float = 11.0,
    sample_rate: int = 44100,
    bit_depth: int = 24,
    apply_ai_corrections: bool = True,
    ai_detections: dict[str, bool] | None = None,
    trim_silence: bool = False,
    limiter_strength: str = "medium",
    saturation_amount: float | None = None,
    stereo_width: float | None = None,
    output_gain_db: float = 0.0,
    # v3.2 P3 — Dynamic EQ 강도 (0.0 ~ 2.0).  0 = 비활성, 1.0 = 모드 기본.
    dynamic_eq_intensity: float = 1.0,
    # v3.2 P2 — 출력 waveform PNG 생성 여부.  False 일 때는 path 키 누락.
    generate_waveforms: bool = True,
    # Optional pre-measured loudness from the Node-side analyze step.
    # When provided, the pipeline skips its own raw loudnorm pass1
    # (saves ~20% of master time).
    pre_loudness: dict[str, float] | None = None,
    # Fast-mode skips (mobile test app). Default False = unchanged behavior, so
    # the desktop pipeline path stays byte-identical. Each flag removes one or
    # more full-file ffmpeg passes that the mobile result does not need.
    skip_preview: bool = False,
    skip_correction: bool = False,
    skip_post_analysis: bool = False,
    skip_isp_safety: bool = False,
    # debug-quality system (v3.3): override settings produced by safe_modes
    # build_safe_mode_overrides().  When present, the pipeline clamps a
    # subset of parameters before running.
    safe_mode_overrides: dict[str, Any] | None = None,
    # Force-enable structured debug recorder (else env AIMASTER_DEBUG decides).
    debug_logging: bool | None = None,
    # v3.4 — Reference matching: pre-built ffmpeg filter string applying
    # per-band EQ corrections (from multiband.build_multiband_eq_chain()).
    # Inserted BEFORE the adaptive EQ so reference-driven shaping happens
    # before the style preset's own moves.
    reference_eq_correction: str = "",
    reference_eq_applied:    list | None = None,
    # The band matcher's raw per-band asks, already clamped to its own band
    # ceiling.  This module solves for the filter gains that actually deliver
    # them once the style's EQ is in the same chain -- see band_match_solver.
    band_match_moves: dict[str, float] | None = None,
    band_match_presence_limit: float | None = None,
    # The genre, for the guards that need to know what the track IS rather
    # than which DSP character it borrows.  "" = no genre was resolved.
    genre_key: str = "",
    # The genre's ceiling on the base EQ's 12 kHz air shelf.  None leaves that
    # shelf exactly as it shipped; see eq._build_base_eq for the measurement.
    air_boost_ceiling_db: float | None = None,
    job_id: str = "job",
    progress: ProgressCallback = _noop_progress,
) -> dict[str, Any]:
    """
    Execute the full 6-stage commercial mastering pipeline.

    Returns a result dict compatible with MasteringResult in shared-types, plus:
      preVerify, postVerify, pipelineWarnings, spectralBalance.
    """
    t_start = time.time()
    pipeline_warnings: list[dict[str, str]] = []

    # The chain is several ffmpeg passes in series, each writing a WAV the next
    # one reads.  They all run at the WORKING depth (24-bit or better) and the
    # word length is reduced exactly once, at the end, with dither — see
    # `_reduce_to_delivery_depth`.  Writing every pass at a 16-bit delivery
    # depth instead compounds: measured, three such passes leave 13 dB more
    # harmonic distortion on a quiet tone than one does.
    work_depth = intermediate_bit_depth(bit_depth)

    # ── v3.3.1 — Vocal protection (always-on engine guard).  Records every
    # clamp the engine had to apply so the UI can render "보컬 보호 모드 적용됨".
    vocal_protection = VocalProtectionReport()

    # ── v3.3 — gain-staging tracker.  Every dB the pipeline adds (compressor
    # makeup, entry gain, limiter input gain, correction gain, ISP gain) is
    # recorded here for the gain_staging QC + UI gain-staging panel.
    gain_stages: dict[str, float] = {
        "compressorMakeupDb":  0.0,
        "preGainDb":           0.0,
        "limiterInputGainDb":  0.0,
        "correctionGainDb":    0.0,
        "ispCorrectionDb":     0.0,
    }

    # ── Debug recorder (P0: input/env/ffmpeg/filter chain logging) ────────
    debug_enabled = bool(debug_logging) if debug_logging is not None else is_debug_mode()
    recorder = DebugRecorder(job_id=job_id, debug_mode=debug_enabled)
    set_debug_recorder(recorder)
    recorder.event("INFO", "pipeline started", style=style, debug=debug_enabled)
    recorder.set_mastering_settings({
        "style":            style,
        "targetLufs":       target_lufs,
        "targetTruePeak":   target_tp,
        "lra":              lra,
        "sampleRate":       sample_rate,
        "bitDepth":         bit_depth,
        "limiterStrength":  limiter_strength,
        "saturationAmount": saturation_amount,
        "stereoWidth":      stereo_width,
        "outputGainDb":     output_gain_db,
        "dynamicEqIntensity": dynamic_eq_intensity,
        "applyAiCorrections": apply_ai_corrections,
        "safeModeOverrides": safe_mode_overrides or {},
    })

    # ── Apply safe-mode overrides to local clamps ────────────────────────
    overrides = safe_mode_overrides or {}
    static_entry_gain_max = float(overrides.get("static_entry_gain_max", _STATIC_ENTRY_GAIN_MAX))
    correction_gain_clamp = float(overrides.get("correction_gain_clamp", 12.0))
    limiter_input_gain_clamp = (
        float(overrides["limiter_input_gain_clamp"])
        if "limiter_input_gain_clamp" in overrides else None
    )
    if overrides:
        recorder.event("INFO", "safe-mode overrides active",
                       modes=overrides.get("_appliedModes"),
                       limiterInputGainClamp=limiter_input_gain_clamp,
                       staticEntryGainMax=static_entry_gain_max,
                       correctionGainClamp=correction_gain_clamp)

    # ═══════════════════════════════════════════════════════════════════════
    # Stage 1 — Input validation + spectral analysis
    # ═══════════════════════════════════════════════════════════════════════
    progress(job_id, 5, "입력 파일 확인 중")
    log("INFO", f"[pipeline] stage1 — validating + spectral analysis: {input_path}")
    recorder.stage("stage1_input_validation", inputPath=input_path)

    if not os.path.exists(input_path):
        raise FFmpegError(f"파일을 찾을 수 없습니다: {os.path.basename(input_path)}")
    if os.path.getsize(input_path) == 0:
        raise FFmpegError("파일 크기가 0입니다. 올바른 오디오 파일을 선택해주세요.")

    os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)

    probe = ffprobe_info(input_path)
    audio = parse_audio_stream(probe)
    fmt   = probe.get("format", {})
    input_sample_rate = int(audio.get("sample_rate", 44100))
    input_channels    = int(audio.get("channels", 2))
    input_bit_depth   = parse_bit_depth(audio)
    input_duration    = float(fmt.get("duration") or audio.get("duration") or 0.0)

    # Rich input metadata for debug bundle (codec, bitrate, VBR/CBR, container)
    rich_input_info = extract_file_info(probe, input_path)
    recorder.set_input_info(rich_input_info)
    log("INFO", f"[pipeline] input: codec={rich_input_info['codec']} "
                f"sr={rich_input_info['sampleRate']} ch={rich_input_info['channels']} "
                f"bits={rich_input_info['bitDepth']} bitrate={rich_input_info['bitRateBps']} "
                f"vbr={rich_input_info['vbrCbr']} container={rich_input_info['containerFormat']}")

    # Waveform + spectral balance analysis (soundfile/numpy)
    progress(job_id, 10, "스펙트럴 분석 중")
    waveform = analyze_waveform(input_path)
    input_peak_db = waveform.sample_peak_db if waveform else -3.0

    # Extract spectral balance ratios (used for adaptive EQ)
    if waveform is not None:
        low_to_mid_db  = waveform.low_to_mid_db
        high_to_mid_db = waveform.high_to_mid_db
        log("INFO", f"[pipeline] spectral: low_to_mid={low_to_mid_db:.1f} dB, "
                    f"high_to_mid={high_to_mid_db:.1f} dB")
    else:
        # Defaults represent a typical balanced track
        low_to_mid_db  = -15.0
        high_to_mid_db = -22.0
        log("WARN", "[pipeline] spectral analysis unavailable — using defaults")

    # ═══════════════════════════════════════════════════════════════════════
    # Stage 2 — Preprocessing warnings
    # ═══════════════════════════════════════════════════════════════════════
    progress(job_id, 15, "전처리 분석 중")
    log("INFO", "[pipeline] stage2 — preprocessing warnings")

    _RECOMMENDED_SR = {44100, 48000, 88200, 96000}
    if input_sample_rate not in _RECOMMENDED_SR:
        pipeline_warnings.append({
            "code": "NON_STANDARD_SAMPLE_RATE",
            "level": "warning",
            "userMessage": (
                f"입력 샘플레이트 {input_sample_rate} Hz는 비권장 값입니다. "
                f"출력은 {sample_rate} Hz로 변환됩니다."
            ),
        })

    if input_channels == 1:
        pipeline_warnings.append({
            "code": "MONO_INPUT",
            "level": "warning",
            "userMessage": "모노 파일이 감지되었습니다. 처리는 가능하지만 스테레오 변환은 하지 않습니다.",
        })

    if waveform and waveform.dc_offset_detected:
        pipeline_warnings.append({
            "code": "DC_OFFSET",
            "level": "warning",
            "userMessage": (
                f"DC 오프셋이 감지되었습니다 "
                f"(L: {waveform.dc_offset_db_l:.1f} dB). "
                f"마스터링 결과에 영향을 줄 수 있습니다."
            ),
        })

    if waveform and waveform.clipping_detected:
        pipeline_warnings.append({
            "code": "INPUT_CLIPPING",
            "level": "warning",
            "userMessage": (
                f"입력 파일에 클리핑이 감지되었습니다 "
                f"({waveform.clipping_samples}개 샘플). "
                f"피크를 사전에 줄여서 처리합니다."
            ),
        })

    # ═══════════════════════════════════════════════════════════════════════
    # Stage 3 + 4 — Build adaptive EQ + bus compression filter chain
    # ═══════════════════════════════════════════════════════════════════════
    progress(job_id, 22, "EQ / 컴프레서 체인 구성 중")
    log("INFO", f"[pipeline] stage3+4 — filter chain (style={style}, "
                f"low_to_mid={low_to_mid_db:.1f}, high_to_mid={high_to_mid_db:.1f})")

    # ── "Before" loudness, measured before the chain is built ───────────
    # 1) The Node analyze step may hand it over (fastest).
    # 2) Otherwise one raw loudnorm pass1 over the input.
    # Same pure expression as the one pass1 uses further down; computed here
    # only to take the raw measurement, and named apart so nobody has to keep
    # two variables in step.
    raw_tp_internal = max(-9.0, min(0.0, target_tp - 0.5))
    pass1_raw: dict[str, float] | None = None
    pre_lufs, pre_tp, pre_lra = -99.0, 0.0, 0.0
    if pre_loudness is not None:
        pre_lufs = float(pre_loudness.get("integratedLufs", pre_loudness.get("input_i", -99.0)))
        pre_tp   = float(pre_loudness.get("truePeakDbtp",  pre_loudness.get("input_tp",   0.0)))
        pre_lra  = float(pre_loudness.get("lra",            pre_loudness.get("input_lra",  0.0)))
        log("INFO", "[pipeline] using pre-measured loudness from analyze step "
                    "(saved one pass1 round-trip)")
    else:
        try:
            pass1_raw = loudnorm_pass1(input_path, target_lufs, raw_tp_internal, lra)
            pre_lufs = float(pass1_raw.get("input_i", -99.0))
            pre_tp   = float(pass1_raw.get("input_tp", 0.0))
            pre_lra  = float(pass1_raw.get("input_lra", 0.0))
        except FFmpegError as exc:
            log("WARN", f"[pipeline] raw pass1 failed ({exc}); the dynamics "
                        "guard has no input LRA to work from")
    log("INFO", f"[pipeline] pre-master (raw): LUFS={pre_lufs:.1f}, "
                f"TP={pre_tp:.1f}, LRA={pre_lra:.1f}")

    # How hard the glue compressor may squeeze THIS input.
    _dyn_decision = compressor_ratio_ceiling(
        pre_lra if pre_lra > 0.0 else None, genre_key,
    )
    if _dyn_decision.applies:
        log("INFO", f"[dynamics-guard] holding the compressor ratio to "
                    f"{_dyn_decision.ratio_ceiling:.2f} — {_dyn_decision.reason}")

    ai = ai_detections or {}
    (pre_filter, applied_corrections, eq_moves, dyn_eq_report,
     style_eq_chain) = _build_filter_chain(
        style, ai, apply_ai_corrections, input_peak_db,
        low_to_mid_db, high_to_mid_db,
        saturation_amount=saturation_amount,
        stereo_width=stereo_width,
        output_gain_db=output_gain_db,
        dynamic_eq_intensity=dynamic_eq_intensity,
        safe_mode_overrides=overrides,
        protection_log=vocal_protection.appliedClamps,
        air_boost_ceiling_db=air_boost_ceiling_db,
        comp_ratio_ceiling=_dyn_decision.ratio_ceiling,
    )

    # v3.3 — Soft clipper is now applied AFTER the loudness-match gain push
    # (in the static chain) so it actually rounds the post-push peaks before
    # the brickwall limiter sees them.  Previously it was inside pre_filter,
    # i.e. BEFORE entry_gain, which made it ineffective at high LUFS targets.
    soft_clip_filter_str = ""
    if limiter_strength in ("medium", "high") and style != "bright":
        soft_clip_filter_str = soft_clipper_filter(target_tp) or ""
        if soft_clip_filter_str:
            applied_corrections.append("Soft clipper (entry-gain → limiter 사이)")

    # v3.4 — prepend reference-derived multi-band EQ correction so it shapes
    # the input toward the reference BEFORE the style preset's adaptive EQ
    # adds its own moves on top.  This is the single insertion point for
    # iterative reference matching.
    band_solve_report: dict | None = None
    if band_match_moves:
        # Asking for a band move and applying one filter is not the same as
        # getting the move: the style preset's own EQ lands on the same bands
        # right after, and a single filter delivers only part of its own number
        # anyway (48-90% of it, by band, measured).  So the chain is rendered
        # over THIS input, the bands are measured, and the filter gains are
        # corrected by what is still missing.  See band_match_solver.py for the
        # measurements behind the round count and the ceilings -- and for why
        # the previous version of this, which modelled the style EQ against
        # white noise, pushed some bands further from the ask.
        solve = solve_band_eq(
            input_path, band_match_moves,
            style_eq_chain=style_eq_chain,
            presence_boost_limit=band_match_presence_limit,
        )
        band_solve_report = solve.report()
        log("INFO", describe_band_solve(solve))
        if solve.chain:
            reference_eq_correction = solve.chain
            reference_eq_applied = solve.applied

    if reference_eq_correction:
        pre_filter = (f"{reference_eq_correction},{pre_filter}"
                       if pre_filter else reference_eq_correction)
        applied_corrections.insert(0,
            f"Reference 매칭 EQ ({len(reference_eq_applied or [])} 밴드)")

    log("INFO", f"[pipeline] pre_filter: {pre_filter or '(none)'}")
    log("INFO", f"[pipeline] limiter strength: {limiter_strength}, "
                f"target LUFS: {target_lufs}, TP: {target_tp}")

    # Record compressor makeup gain (capped) into the gain-staging tracker
    _comp_params = get_comp_params(style)
    gain_stages["compressorMakeupDb"] = round(min(float(_comp_params.get("makeup", 0.0)), 1.0), 2)

    recorder.set_filter_chain(
        preFilter=pre_filter,
        softClip=soft_clip_filter_str,
        appliedCorrections=list(applied_corrections),
        eqMoves=list(eq_moves),
        dynamicEq=dyn_eq_report,
        referenceEqCorrection=reference_eq_correction,
        referenceEqApplied=list(reference_eq_applied or []),
        bandMatchSolve=band_solve_report,
        limiterStrength=limiter_strength,
    )
    recorder.stage("stage3_filter_chain_built",
                   length=len(pre_filter), parts=len(applied_corrections))

    # ═══════════════════════════════════════════════════════════════════════
    # Stage 5a — loudnorm pass-1 on FILTERED signal (accurate measurement)
    #
    # CRITICAL: pass1 must measure the signal AFTER the pre_filter is applied
    # so that pass2's measured_I/TP values match the actual input to loudnorm.
    # Running pass1 on raw input gives wrong values when EQ/compressor changes
    # the loudness before normalization.
    # ═══════════════════════════════════════════════════════════════════════
    progress(job_id, 30, "라우드니스 측정 중 (1/2)")
    log("INFO", "[pipeline] stage5a — loudnorm pass1 (with pre_filter)")

    # Loudnorm 내부 TP 는 후단 brickwall limiter 에 0.5 dB 여유를 남겨둔다.
    # Defensively clamp to loudnorm's accepted range [-9.0, 0.0] so an
    # unusually low caller-supplied target_tp doesn't crash the filter graph.
    loudnorm_tp_internal = max(-9.0, min(0.0, target_tp - 0.5))

    # 매우 큰 LUFS 타깃 (예: -10, -9, -8) 은 linear 로는 도달 불가 → dynamic
    use_linear_loudnorm = target_lufs <= _LOUDNORM_DYNAMIC_THRESHOLD

    try:
        pass1 = loudnorm_pass1(
            input_path, target_lufs, loudnorm_tp_internal, lra, pre_filter
        )
    except FFmpegError as exc:
        log("ERROR", f"loudnorm pass1 failed: {exc}\nstderr:\n{exc.stderr}")
        raise

    # "Before" 라우드니스 통계 — measured ABOVE the filter chain now.
    #
    # It used to be measured here, after the chain, with a comment saying that
    # was safe because "the EQ/compressor chain is target-independent".  The
    # chain is still target-independent; it is no longer INPUT-independent.
    # `dynamics_guard` needs the input's own LRA to decide how hard the glue
    # compressor may squeeze it, and measured, that compressor costs 1.0 LU on
    # a 2.5 LU source against 0.5 on a 3.2 LU one.  So the measurement moved
    # and the loudness POLICY stayed where it was.
    #
    # No extra ffmpeg pass: this is the same single raw pass1, earlier.
    if pre_lufs <= -98.0 and pre_lra <= 0.0 and pass1_raw is None:
        # The raw measurement failed up there; fall back to the measurement
        # taken through the filter chain, which is what this did before.
        pre_lufs = float(pass1.get("input_i", -99.0))
        pre_tp   = float(pass1.get("input_tp", 0.0))
        pre_lra  = float(pass1.get("input_lra", 0.0))
        log("WARN", "[pipeline] raw pre-master measurement failed; using the "
                    "filtered pass1 instead")

    # ── Commercial loudness policy ───────────────────────────────────────────
    # Resolve the loudness target from the measured input. Placed here because
    # pre_lufs is now known and nothing above consumed target_lufs for DSP —
    # the EQ/compressor chain is target-independent, and loudnorm pass1 only
    # measures (its measured_* values do not depend on the target passed in).
    # Peak safety downstream is unchanged and may still attenuate further.
    _target_decision = resolve_target_lufs(
        pre_lufs=pre_lufs,
        pre_lra=pre_lra,
        requested_target=target_lufs,
        explicit_target=explicit_target_lufs,
        style=style,
    )
    if abs(_target_decision.target_lufs - target_lufs) > 1e-6:
        log("INFO", f"[pipeline] loudness policy: target {target_lufs:.1f} → "
                    f"{_target_decision.target_lufs:.1f} LUFS "
                    f"({_target_decision.reason})")
    else:
        log("INFO", f"[pipeline] loudness policy: target {target_lufs:.1f} LUFS "
                    f"({_target_decision.reason})")
    target_lufs = _target_decision.target_lufs
    # NOT into `gain_stages` — that is a dict of decibels and the report turns
    # every entry into a float.  Putting this string there raised ValueError
    # inside `build_gain_staging_report`, which the caller catches and logs as
    # a warning, so the gain-staging panel came back empty on every job with
    # nobody the wiser.  It has a parameter of its own now.
    loudness_policy_reason = _target_decision.reason
    # target_lufs changed → the linear/dynamic loudnorm choice must follow it.
    use_linear_loudnorm = target_lufs <= _LOUDNORM_DYNAMIC_THRESHOLD

    if pre_lra < 2.5:
        pipeline_warnings.append({
            "code": "BRICKWALL_INPUT",
            "level": "warning",
            "userMessage": (
                f"입력 파일의 LRA가 {pre_lra:.1f} LU로 매우 낮습니다. "
                f"이미 과도한 압축이 적용된 것으로 보입니다."
            ),
        })

    # Smart gain decision:
    # If the track already exceeds the target loudness, DO NOT limit harder —
    # reduce gain instead.  The loudnorm linear mode handles this automatically
    # via negative gain, but we log it clearly for transparency.
    if pre_lufs > target_lufs:
        log("INFO", f"[pipeline] track exceeds target ({pre_lufs:.1f} > {target_lufs}) "
                    f"— reducing gain, not limiting harder")

    # ═══════════════════════════════════════════════════════════════════════
    # Stage 5b/6 — Loudness 매칭 + Limiter
    # ═══════════════════════════════════════════════════════════════════════
    use_static_chain = _should_use_static_chain(target_lufs, style)
    static_entry_gain_db = 0.0  # populated below in static branch
    pre_lim_peak_db = 0.0
    pre_lim_lufs    = -99.0

    if use_static_chain:
        # ── 정적 체인: volume= 노드로 라우드니스 매칭 후 단일 ffmpeg pass ──
        # 흐름: pre_filter (EQ+comp+sat+width+softclip) → volume → alimiter → output
        # loudnorm pass2 의 dynamic gain envelope 가 만드는 short-term 출렁임 제거.
        progress(job_id, 45, "정적 체인 마스터링 중")
        log("INFO", "[pipeline] stage5/6 (static chain) — single ffmpeg pass")

        entry_gain, gain_warning = _static_entry_gain_db(target_lufs, pre_lufs)
        # Vocal-protection clamp: entry gain cannot exceed +6 dB (engine guard,
        # always-on regardless of mode).  Excess loudness is recovered by the
        # post-verify correction pass in a separate stage.
        if entry_gain > 0:
            clamped_eg, vp_clamp = clamp_entry_gain_db(entry_gain)
            if vp_clamp is not None:
                vocal_protection.record_clamp(**vp_clamp)
                recorder.event("INFO", "entry gain clamped by vocal protection",
                               original=vp_clamp["original"], clamped=clamped_eg)
                entry_gain = clamped_eg
        # Safe-mode tighter clamp on entry gain (low_limit / safe modes)
        if static_entry_gain_max < _STATIC_ENTRY_GAIN_MAX:
            clamped = max(-static_entry_gain_max, min(static_entry_gain_max, entry_gain))
            if abs(clamped - entry_gain) > 0.01:
                recorder.event("INFO", "entry gain clamped by safe mode",
                               original=entry_gain, clamped=clamped, max=static_entry_gain_max)
                entry_gain = clamped
        static_entry_gain_db = entry_gain
        if gain_warning:
            pipeline_warnings.append({
                "code": "STATIC_GAIN_CLAMPED",
                "level": "warning",
                "userMessage": gain_warning,
            })
            log("WARN", f"[pipeline] static chain: {gain_warning}")

        # 안전 마진을 위해 alimiter limit 을 ceiling - 0.3 dB 로 (ISP oversample 부재 보완)
        lim_strength = LIMITER_STRENGTHS.get(limiter_strength, LIMITER_STRENGTHS["medium"])
        # Safe-mode clamp on limiter input gain (low_limit / safe modes)
        lim_input_gain_db = lim_strength["input_gain_db"]
        # Vocal-protection clamp: limiter level_in ≤ +0.5 dB (peak-safety only)
        clamped_lin, vp_clamp = clamp_limiter_input_gain_db(lim_input_gain_db)
        if vp_clamp is not None:
            vocal_protection.record_clamp(**vp_clamp)
            recorder.event("INFO", "limiter input gain clamped by vocal protection",
                           original=vp_clamp["original"], clamped=clamped_lin)
            lim_input_gain_db = clamped_lin
        # Safe-mode tighter clamp (low_limit / safe modes)
        if limiter_input_gain_clamp is not None and lim_input_gain_db > limiter_input_gain_clamp:
            recorder.event("INFO", "limiter input gain clamped by safe mode",
                           original=lim_input_gain_db, clamped=limiter_input_gain_clamp)
            lim_input_gain_db = float(limiter_input_gain_clamp)
        lim_in_lin  = 10.0 ** (lim_input_gain_db / 20.0)
        safe_ceiling = target_tp - ALIMITER_ISP_MARGIN_DB
        lim_out_lin = 10.0 ** (safe_ceiling / 20.0)

        # v3.3 — corrected gain staging order:
        #   1. pre_filter   : EQ → Dynamic EQ → glue compressor → saturation → width
        #   2. entry_gain   : SINGLE static gain to match target LUFS (clamped ±6 dB)
        #   3. soft_clip    : gentle peak rounding for the new push (was upstream, ineffective)
        #   4. alimiter     : peak-safety only (level_in ≈ 1.0 — no extra push)
        # v3.5 Phase 1 — split the static chain into TWO passes so we can
        # measure pre-limiter band balance and apply a pre-correction shelf
        # if tilt > ±3 dB (architecture-analysis problem #4).
        #
        #   Pass 1: pre_filter → tmp WAV         (no entry gain, no limiter)
        #   measure 4 bands of tmp WAV vs input
        #   build optional pre-correction shelf
        #   Pass 2: tmp WAV → entry_gain + (pre-correction) + soft-clip + alimiter

        # ── Pass 1: pre_filter alone ──
        prelim_fd, prelim_wav = tempfile.mkstemp(
            suffix="_prelim.wav", prefix="aimaster_",
            dir=os.path.dirname(os.path.abspath(output_path)) or ".",
        )
        os.close(prelim_fd)
        try:
            apply_filter_chain(
                input_path, prelim_wav,
                pre_filter or "anull",
                sample_rate=sample_rate, bit_depth=work_depth,
            )
        except FFmpegError as exc:
            log("ERROR", f"static chain pass 1 (pre-filter) failed: {exc}\n"
                         f"stderr:\n{exc.stderr}")
            try:
                if os.path.exists(prelim_wav): os.unlink(prelim_wav)
            except OSError: pass
            raise

        # ── Pre-limiter 4-BAND measurement + target-convergence shelf ──
        # v3.5 Phase 2: full LOW/MID/HIGH/AIR measurement instead of just
        # LOW + AIR.  Pre-correction shelf is computed via target-convergence
        # (math) instead of a fixed multiplier.
        prelim_correction_filter = ""
        prelim_correction_meta: dict[str, float] = {}
        try:
            from app.qc.gain_staging import _measure_bands
            from app.mastering.tonal_budget import (
                KPOP_LOUD_TARGETS, gain_for_band_change,
            )
            input_bands  = _measure_bands(input_path)  or {}
            prelim_bands = _measure_bands(prelim_wav)  or {}
            if input_bands and prelim_bands:
                low_d  = float(prelim_bands.get("low", -120.0)
                               - input_bands.get("low", -120.0))
                mid_d  = float(prelim_bands.get("backgroundLowMid", -120.0)
                               - input_bands.get("backgroundLowMid", -120.0))
                high_d = float(prelim_bands.get("backgroundHigh", -120.0)
                               - input_bands.get("backgroundHigh", -120.0))
                air_d  = float(prelim_bands.get("highAir", -120.0)
                               - input_bands.get("highAir", -120.0))
                tilt_pre = round(air_d - low_d, 2)
                low_rel  = round(low_d - mid_d, 2)  # ratio expressed in dB
                prelim_correction_meta = {
                    "preLimitLowDelta":  round(low_d, 2),
                    "preLimitMidDelta":  round(mid_d, 2),
                    "preLimitHighDelta": round(high_d, 2),
                    "preLimitAirDelta":  round(air_d, 2),
                    "preLimitTiltDb":    tilt_pre,
                    "preLimitLowRelDb":  low_rel,
                }
                log("INFO", f"[prelim] LOW Δ={low_d:+.2f} MID Δ={mid_d:+.2f} "
                            f"HIGH Δ={high_d:+.2f} AIR Δ={air_d:+.2f} | "
                            f"tilt={tilt_pre:+.2f} lowRel={low_rel:+.2f}")

                # Target convergence: aim for tilt within target range
                # (KPOP_LOUD_TARGETS.high_low_tilt_ideal = ±2.0 dB).  If
                # outside ideal, compute the shelf gain needed to hit
                # +2.0 (or -2.0) using the empirical effectiveness lookup.
                tilt_lo, tilt_hi = KPOP_LOUD_TARGETS.high_low_tilt_ideal
                if tilt_pre > tilt_hi:
                    # Excess tilt — high-shelf at 10 kHz down.
                    needed_band_change = -(tilt_pre - tilt_hi)  # negative → reduce highs
                    shelf_db = gain_for_band_change(
                        "high_shelf_10000", needed_band_change, max_gain_db=2.5,
                    )
                    if abs(shelf_db) >= 0.05:
                        prelim_correction_filter = (
                            f"highshelf=f=10000:g={shelf_db:+.2f}"
                        )
                        prelim_correction_meta["preLimitShelfDb"] = shelf_db
                        prelim_correction_meta["preLimitShelfTarget"] = tilt_hi
                        log("INFO", f"[prelim] tilt {tilt_pre:+.2f} > {tilt_hi:+.1f} "
                                    f"→ shelf {shelf_db:+.2f} dB at 10 kHz "
                                    f"(target convergence)")
                elif tilt_pre < tilt_lo:
                    needed_band_change = tilt_lo - tilt_pre  # positive
                    shelf_db = gain_for_band_change(
                        "high_shelf_8000", needed_band_change, max_gain_db=2.0,
                    )
                    if abs(shelf_db) >= 0.05:
                        prelim_correction_filter = (
                            f"highshelf=f=8000:g={shelf_db:+.2f}"
                        )
                        prelim_correction_meta["preLimitShelfDb"] = shelf_db
                        prelim_correction_meta["preLimitShelfTarget"] = tilt_lo
                        log("INFO", f"[prelim] tilt {tilt_pre:+.2f} < {tilt_lo:+.1f} "
                                    f"→ shelf {shelf_db:+.2f} dB at 8 kHz "
                                    f"(target convergence)")
        except Exception as exc:
            log("WARN", f"[prelim] measurement failed (skipping pre-correction): {exc}")

        recorder.event("INFO", "pre-limiter measured", **prelim_correction_meta)

        # ── Pass 2: tmp WAV → entry_gain + pre-correction + soft-clip + alimiter ──
        chain_parts: list[str] = []
        if abs(entry_gain) > 0.05:
            chain_parts.append(f"volume={entry_gain:.2f}dB")
        if prelim_correction_filter:
            chain_parts.append(prelim_correction_filter)
        if soft_clip_filter_str:
            chain_parts.append(soft_clip_filter_str)
        chain_parts.append(
            f"alimiter=level_in={lim_in_lin:.4f}:level_out=1:limit={lim_out_lin:.6f}"
            f":attack={lim_strength['attack_ms']}:release={lim_strength['release_ms']}:asc=0"
        )
        static_chain_filter = ",".join(chain_parts)
        log("INFO", f"[pipeline] static chain pass 2: {static_chain_filter[:180]}…")
        gain_stages["preGainDb"]          = round(float(entry_gain), 2)
        gain_stages["limiterInputGainDb"] = round(float(lim_input_gain_db), 2)
        if prelim_correction_meta.get("preLimitShelfDb") is not None:
            gain_stages["preLimitShelfDb"] = round(
                float(prelim_correction_meta["preLimitShelfDb"]), 2,
            )
        recorder.event(
            "INFO", "static chain composed (2-pass v3.5)",
            entryGainDb=round(entry_gain, 2),
            limiterInputGainDb=round(lim_input_gain_db, 2),
            ceilingDbtp=safe_ceiling,
            preLimitTiltDb=prelim_correction_meta.get("preLimitTiltDb"),
            preLimitShelfDb=prelim_correction_meta.get("preLimitShelfDb"),
        )

        try:
            apply_filter_chain(
                prelim_wav, output_path, static_chain_filter,
                sample_rate=sample_rate, bit_depth=work_depth,
            )
        except FFmpegError as exc:
            log("ERROR", f"static chain pass 2 failed: {exc}\nstderr:\n{exc.stderr}")
            raise
        finally:
            try:
                if os.path.exists(prelim_wav): os.unlink(prelim_wav)
            except OSError: pass

        applied_corrections.append(
            f"정적 체인 (entry gain {entry_gain:+.2f} dB + limiter)"
        )
    else:
        # ── 기존 loudnorm 2-pass 흐름 (target_lufs ≤ -12 의 ‘natural / balanced /
        # bright / warm / punch’ 같은 streaming 타깃) ──
        progress(job_id, 45, "라우드니스 정규화 중 (2/2)")
        log("INFO", f"[pipeline] stage5b — loudnorm pass2 → intermediate WAV")

        tmp_fd, tmp_wav = tempfile.mkstemp(suffix="_loudnorm.wav")
        os.close(tmp_fd)

        try:
            loudnorm_pass2(
                input_path,
                tmp_wav,
                pass1,
                target_lufs=target_lufs,
                target_tp=loudnorm_tp_internal,
                lra=lra,
                sample_rate=sample_rate,
                bit_depth=work_depth,
                pre_filter=pre_filter,
                linear=use_linear_loudnorm,
            )
        except FFmpegError as exc:
            log("ERROR", f"loudnorm pass2 failed: {exc}\nstderr:\n{exc.stderr}")
            try:
                os.unlink(tmp_wav)
            except OSError:
                pass
            raise

        progress(job_id, 65, "트루 피크 리미터 적용 중")
        log("INFO", f"[pipeline] stage6 — brickwall limiter → {output_path}")

        try:
            pre_lim_stats   = measure_output(tmp_wav, target_lufs, target_tp)
            pre_lim_peak_db = pre_lim_stats.get("truePeakDbtp", 0.0)
            pre_lim_lufs    = pre_lim_stats.get("integratedLufs", -99.0)
        except FFmpegError:
            pass

        lim_strength = LIMITER_STRENGTHS.get(limiter_strength, LIMITER_STRENGTHS["medium"])
        lim_input_gain_db = lim_strength["input_gain_db"]
        # Vocal-protection clamp: limiter level_in ≤ +0.5 dB (peak-safety only)
        clamped_lin, vp_clamp = clamp_limiter_input_gain_db(lim_input_gain_db)
        if vp_clamp is not None:
            vocal_protection.record_clamp(**vp_clamp)
            recorder.event("INFO", "limiter input gain clamped by vocal protection",
                           original=vp_clamp["original"], clamped=clamped_lin)
            lim_input_gain_db = clamped_lin
        # Safe-mode tighter clamp (low_limit / safe modes)
        if limiter_input_gain_clamp is not None and lim_input_gain_db > limiter_input_gain_clamp:
            recorder.event("INFO", "limiter input gain clamped by safe mode",
                           original=lim_input_gain_db, clamped=limiter_input_gain_clamp)
            lim_input_gain_db = float(limiter_input_gain_clamp)
        gain_stages["limiterInputGainDb"] = round(float(lim_input_gain_db), 2)
        try:
            apply_limiter(
                tmp_wav,
                output_path,
                ceiling_dbfs=target_tp,
                attack_ms=lim_strength["attack_ms"],
                release_ms=lim_strength["release_ms"],
                sample_rate=sample_rate,
                bit_depth=work_depth,
                level_in_db=lim_input_gain_db,
            )
        except FFmpegError as exc:
            log("ERROR", f"limiter failed: {exc}\nstderr:\n{exc.stderr}")
            raise
        finally:
            try:
                os.unlink(tmp_wav)
            except OSError:
                pass

    # ═══════════════════════════════════════════════════════════════════════
    # Post-verification — re-measure output
    # ═══════════════════════════════════════════════════════════════════════
    progress(job_id, 78, "출력 파일 검증 중")
    log("INFO", "[pipeline] post-verification")
    isp_correction_db = 0.0  # populated below if ISP safety triggers

    try:
        post_stats = measure_output(output_path, target_lufs, target_tp)
    except FFmpegError as exc:
        log("ERROR", f"Post-verification failed: {exc}\nstderr:\n{exc.stderr}")
        post_stats = {
            "integratedLufs": -99.0,
            "truePeakDbtp": 0.0,
            "lra": 0.0,
            "durationSec": 0.0,
        }
        pipeline_warnings.append({
            "code": "POST_VERIFY_FAILED",
            "level": "warning",
            "userMessage": "출력 파일 검증에 실패했습니다. 파일은 저장되었으나 수치 확인이 불가합니다.",
        })

    post_waveform = analyze_waveform(output_path)

    post_lufs = post_stats["integratedLufs"]
    post_tp   = post_stats["truePeakDbtp"]
    post_lra  = post_stats["lra"]

    # ── Band delivery check on the FINISHED master ─────────────────────
    #
    # The solver makes the EQ LAYER deliver the ask and cannot see past it.
    # Measured stage by stage on a real track, the compressor then added
    # 1.26 dB to air and loudnorm another 0.67 -- so the master missed an air
    # ask of +1.12 by 1.71 dB while low, mid and presence landed within 0.34.
    # See band_verify.py for the whole decomposition.
    band_verdict = None
    band_correction_chain = ""
    if band_match_moves and not skip_correction:
        band_verdict = verify_band_delivery(
            input_path, output_path, band_match_moves,
        )
        log("INFO", describe_band_verify(band_verdict))
        if band_verdict.needs_correction:
            # Solved ON THE MASTER, so the correction's own filter efficiency
            # is measured rather than assumed -- the same loop, pointed at a
            # different file, with no style EQ to compensate for this time.
            corr_solve = solve_band_eq(
                output_path, band_verdict.correction_ask(), style_eq_chain="",
            )
            band_correction_chain = corr_solve.chain
            log("INFO", "[band-verify] correction " + describe_band_solve(corr_solve))

    # ── Correction pass (목표 LUFS / TP 미달 시 자동 보정) ──────────────
    correction_applied = False
    correction_gain_db = 0.0
    recorder.set_filter_chain(
        bandVerify=(band_verdict.report() if band_verdict else None),
        bandCorrectionChain=band_correction_chain,
    )
    if post_lufs > -90.0 and not skip_correction:
        lufs_delta = target_lufs - post_lufs   # 양수 = 더 키워야 함
        tp_over    = post_tp - target_tp        # 양수 = TP 초과
        if (abs(lufs_delta) > _LUFS_TOLERANCE or tp_over > _TP_GUARD_DB
                or band_correction_chain):
            # v3.2 R1: ±12 dB 까지 허용 — push 부족 / 과다 양방향 안전.
            # alimiter level_in=1.0 (보정 단계에서 추가 push 없음) 과 결합되어
            # 정확한 LUFS 도달을 보장.  Safe-mode 가 활성이면 clamp 더 좁힘.
            corr_clamp = float(correction_gain_clamp)
            correction_gain_db = max(-corr_clamp, min(corr_clamp, lufs_delta))
            log("INFO", f"[pipeline] correction pass: gain={correction_gain_db:+.2f} dB, "
                        f"tp_over={tp_over:+.2f} dB")
            progress(job_id, 84, f"보정 패스 적용 중 ({correction_gain_db:+.1f} dB)")

            corr_chain_parts = []
            # The band correction goes FIRST, before the gain and the clipper,
            # so the limiter at the end of this pass sees the corrected
            # spectrum rather than correcting a signal it has already clipped.
            if band_correction_chain:
                corr_chain_parts.append(band_correction_chain)
            if abs(correction_gain_db) > 0.05:
                corr_chain_parts.append(f"volume={correction_gain_db:.2f}dB")
            sc = soft_clipper_filter(target_tp)
            if sc:
                corr_chain_parts.append(sc)
            corr_chain = ",".join(corr_chain_parts) if corr_chain_parts else ""

            # Output 와 같은 디렉토리에 임시 파일을 만든다 (Windows: os.replace 는
            # cross-volume 시 실패할 수 있으므로 같은 볼륨을 보장).
            output_dir = os.path.dirname(os.path.abspath(output_path)) or "."
            corr_fd, corr_tmp = tempfile.mkstemp(
                suffix="_corr.wav",
                prefix="aimaster_",
                dir=output_dir,
            )
            os.close(corr_fd)
            try:
                # 보정 패스의 alimiter 는 ceiling 가드 only.
                # v3.2 R1 fix: input gain (+4 dB high) 을 더하면 -4 dB 보정이
                # 상쇄되어 LUFS 가 target 에 도달하지 못한다.  이미 1차에서
                # limiter 가 적용된 신호이므로 보정 단계에는 input gain 불필요.
                lim_ls = LIMITER_STRENGTHS.get(limiter_strength, LIMITER_STRENGTHS["medium"])
                # `level=disabled`, and the same ISP margin the other two
                # alimiters in this module use.
                #
                # ffmpeg's alimiter has `level` (auto level) ON by default, and
                # it adds back exactly the headroom its own ceiling creates --
                # measured as -20*log10(limit) dB, to 0.00 dB at limits of
                # -0.5, -1.0, -2.0, -2.3 and -3.0 dBTP.  So this pass computed
                # a gain to land on the target and then undid it: a request for
                # -11.4 LUFS shipped at -9.4, exactly the 2.0 dB that a -2.0
                # dBTP ceiling hands back.  Tightening the ceiling made it
                # WORSE, 1.0 dB at -1.0 and 2.0 dB at -2.0, which is how
                # tying the ceiling to the target loudness doubled this error
                # before anyone measured the output.
                #
                # The soft clipper is innocent: measured +0.00 LU on its own at
                # both ceilings.  It was the limiter.
                #
                # The margin is the same omission ALIMITER_ISP_MARGIN_DB was
                # written for -- the main limiter had it, the tonal guard did
                # not, and this pass is the third site.
                lim_out_lin = 10.0 ** ((target_tp - ALIMITER_ISP_MARGIN_DB) / 20.0)
                af = (
                    (corr_chain + "," if corr_chain else "")
                    + f"alimiter=level_in=1.0:level_out=1:limit={lim_out_lin:.6f}"
                    + f":attack={lim_ls['attack_ms']}:release={lim_ls['release_ms']}"
                    + ":asc=1:level=disabled"
                )
                apply_filter_chain(
                    output_path,
                    corr_tmp,
                    af,
                    sample_rate=sample_rate,
                    bit_depth=work_depth,
                )
                os.replace(corr_tmp, output_path)
                correction_applied = True
                gain_stages["correctionGainDb"] = round(float(correction_gain_db), 2)
                applied_corrections.append(
                    f"보정 패스 ({correction_gain_db:+.2f} dB + soft clip + limiter)"
                )
                # 재측정
                try:
                    post_stats = measure_output(output_path, target_lufs, target_tp)
                    post_lufs  = post_stats["integratedLufs"]
                    post_tp    = post_stats["truePeakDbtp"]
                    post_lra   = post_stats["lra"]
                    log("INFO", f"[pipeline] post-correction: LUFS={post_lufs:.1f}, "
                                f"TP={post_tp:.1f}, LRA={post_lra:.1f}")
                except FFmpegError:
                    pass
            except Exception as exc:
                log("ERROR", f"correction pass failed: {exc}")
                pipeline_warnings.append({
                    "code": "CORRECTION_FAILED",
                    "level": "warning",
                    "userMessage": f"자동 보정 패스가 실패했습니다: {exc}",
                })
            finally:
                try:
                    if os.path.exists(corr_tmp):
                        os.unlink(corr_tmp)
                except OSError:
                    pass

    # ── ISP safety (numpy 4× FFT oversample, static down-gain) ───────────
    # ffmpeg alimiter is not oversampled, so inter-sample peaks can overshoot
    # the ceiling even when sample peak is inside.  Apply a static gain
    # reduction (envelope-free) when ISP exceeds the ceiling.
    #
    # skip_isp_safety (fast mode): the ISP pass loads the whole output into RAM,
    # which is the pipeline's memory peak (OOM risk on small servers for long
    # tracks). The stage-6 alimiter already targets ceiling-0.3 dB to leave
    # inter-sample headroom, so true peak stays controlled without this pass.
    if skip_isp_safety:
        log("INFO", "[pipeline] ISP safety skipped (fast mode); alimiter margin retained")
    try:
        isp_gain = None if skip_isp_safety else apply_isp_safety(
            output_path, ceiling_dbtp=target_tp, headroom_db=0.1)
        if isp_gain is None and not skip_isp_safety:
            # apply_isp_safety returns None — never raises — when numpy/soundfile
            # are missing, or the output could not be read or written back.  The
            # alimiter on its own leaves 0.3 dB for inter-sample peaks, and dense
            # loud material walks straight through that, so what just came out
            # may be over the ceiling.  Logging it and moving on hands the user a
            # master that looks finished and is not; say it where they can see it.
            pipeline_warnings.append({
                "code": "ISP_SAFETY_UNAVAILABLE",
                "level": "warning",
                "userMessage": (
                    "인터샘플 피크 안전장치를 실행하지 못했습니다 — 출력 트루 피크가 "
                    f"한계({target_tp:.1f} dBTP)를 넘었을 수 있습니다. "
                    "스트리밍 플랫폼에 올리기 전에 확인하세요."
                ),
            })
            log("WARN", "[pipeline] ISP safety unavailable — true peak is not guaranteed")
        elif isp_gain is not None and abs(isp_gain) > 0.01:
            isp_correction_db = isp_gain
            gain_stages["ispCorrectionDb"] = round(float(isp_gain), 3)
            applied_corrections.append(f"ISP safety ({isp_gain:+.2f} dB)")
            log("INFO", f"[pipeline] ISP safety applied: {isp_gain:+.2f} dB")
            # 재측정
            try:
                post_stats = measure_output(output_path, target_lufs, target_tp)
                post_lufs  = post_stats["integratedLufs"]
                post_tp    = post_stats["truePeakDbtp"]
                post_lra   = post_stats["lra"]
                log("INFO", f"[pipeline] post-ISP: LUFS={post_lufs:.1f}, "
                            f"TP={post_tp:.1f}, LRA={post_lra:.1f}")
            except FFmpegError:
                pass
    except Exception as exc:
        # Same reasoning as the None branch above: a safety device that did not
        # run is not a detail for the log file.
        pipeline_warnings.append({
            "code": "ISP_SAFETY_FAILED",
            "level": "warning",
            "userMessage": (
                f"인터샘플 피크 안전장치가 실패했습니다 ({exc}) — 출력 트루 피크가 "
                f"한계({target_tp:.1f} dBTP)를 넘었을 수 있습니다."
            ),
        })
        log("WARN", f"[pipeline] ISP safety skipped: {exc}")

    # ── Quality checks ────────────────────────────────────────────────────

    lufs_diff = abs(post_lufs - target_lufs)
    if lufs_diff > _LUFS_TOLERANCE:
        msg = (
            f"출력 라우드니스가 목표값과 {lufs_diff:.1f} LU 차이 납니다 "
            f"(목표 {target_lufs:.1f} LUFS, 결과 {post_lufs:.1f} LUFS). "
            f"원본이 매우 작거나 dynamic range 가 극단적일 때 발생할 수 있습니다."
        )
        pipeline_warnings.append({"code": "LUFS_DEVIATION", "level": "warning", "userMessage": msg})
        log("WARN", msg)

    if post_tp - target_tp > _TP_GUARD_DB:
        msg = (
            f"출력 트루 피크가 {post_tp:.1f} dBTP 로 한계({target_tp:.1f} dBTP)를 초과합니다. "
            f"스트리밍 플랫폼 업로드 전 추가 리미팅을 권장합니다."
        )
        pipeline_warnings.append({"code": "TRUE_PEAK_EXCEEDED", "level": "error", "userMessage": msg})
        log("ERROR", msg)

    if post_lra < _MIN_LRA and post_lra > 0:
        msg = (
            f"출력 LRA가 {post_lra:.1f} LU로 너무 낮습니다. "
            f"과도한 압축이 적용되었거나 입력 파일이 이미 과압축 상태입니다."
        )
        pipeline_warnings.append({"code": "OUTPUT_OVER_COMPRESSED", "level": "warning", "userMessage": msg})
        log("WARN", msg)

    if post_waveform and post_waveform.clipping_detected:
        pipeline_warnings.append({
            "code": "OUTPUT_CLIPPING",
            "level": "error",
            "userMessage": "출력 파일에 클리핑이 발생했습니다. 입력 신호의 왜곡이 심하거나 처리 설정을 검토해주세요.",
        })

    if post_stats["durationSec"] > 0 and abs(post_stats["durationSec"] - input_duration) > 0.5:
        pipeline_warnings.append({
            "code": "DURATION_MISMATCH",
            "level": "warning",
            "userMessage": (
                f"출력 파일 길이가 입력과 다릅니다 "
                f"(입력 {input_duration:.2f}s → 출력 {post_stats['durationSec']:.2f}s)."
            ),
        })

    log("INFO", f"[pipeline] post-master: LUFS={post_lufs:.1f}, "
                f"TP={post_tp:.1f}, LRA={post_lra:.1f}")

    # ── MP3 preview ───────────────────────────────────────────────────────
    preview_path = ""
    if skip_preview:
        log("INFO", "[pipeline] preview skipped (fast mode)")
    else:
        progress(job_id, 88, "프리뷰 MP3 생성 중")
        preview_path = os.path.splitext(output_path)[0] + "_preview.mp3"
        try:
            export_preview_mp3(output_path, preview_path)
            log("INFO", f"[pipeline] preview: {preview_path}")
        except FFmpegError as exc:
            log("ERROR", f"MP3 preview export failed: {exc}")
            preview_path = ""
            pipeline_warnings.append({
                "code": "PREVIEW_EXPORT_FAILED",
                "level": "warning",
                "userMessage": "MP3 프리뷰 생성에 실패했습니다. WAV 파일은 정상적으로 저장되었습니다.",
            })

    # ── v3.2 P2 — Waveform PNG 생성 (before / after / compare) ─────────────
    before_wave_path: str = ""
    after_wave_path:  str = ""
    compare_wave_path: str = ""
    if generate_waveforms:
        progress(job_id, 92, "waveform 이미지 생성 중")
        out_root = os.path.splitext(output_path)[0]
        before_wave_path  = f"{out_root}_before.png"
        after_wave_path   = f"{out_root}_after.png"
        compare_wave_path = f"{out_root}_compare.png"
        try:
            generate_waveform_png(input_path, before_wave_path)
        except WaveformImageError as exc:
            log("WARN", f"[pipeline] before waveform 실패: {exc}")
            before_wave_path = ""
            pipeline_warnings.append({
                "code": "WAVEFORM_BEFORE_FAILED", "level": "warning",
                "userMessage": "before waveform 이미지 생성에 실패했습니다. 마스터링 결과는 정상입니다.",
            })
        try:
            generate_waveform_png(output_path, after_wave_path)
        except WaveformImageError as exc:
            log("WARN", f"[pipeline] after waveform 실패: {exc}")
            after_wave_path = ""
            pipeline_warnings.append({
                "code": "WAVEFORM_AFTER_FAILED", "level": "warning",
                "userMessage": "after waveform 이미지 생성에 실패했습니다.",
            })
        if before_wave_path and after_wave_path:
            try:
                generate_waveform_dual_png(input_path, output_path, compare_wave_path)
            except WaveformImageError as exc:
                log("WARN", f"[pipeline] compare waveform 실패: {exc}")
                compare_wave_path = ""

    # ── v3.2 P2 — Metrics + before/after 비교 ──────────────────────────────
    progress(job_id, 95, "전/후 비교 metrics 계산 중")
    metric_comparison: list[dict] = []
    quality_check_report: dict | None = None
    output_metrics: dict = {}
    input_metrics:  dict = {}
    try:
        before_loudness = {
            "integratedLufs": pre_lufs,
            "truePeakDbtp":   pre_tp,
            "lra":            pre_lra,
        }
        after_loudness = {
            "integratedLufs": post_lufs,
            "truePeakDbtp":   post_tp,
            "lra":            post_lra,
        }
        if not skip_post_analysis:
            input_metrics  = compute_metrics(input_path,  before_loudness)
            output_metrics = compute_metrics(output_path, after_loudness)
            metric_comparison = build_metric_comparison(
                input_metrics, output_metrics, target_true_peak=target_tp
            )
    except Exception as exc:
        log("WARN", f"[pipeline] metric_comparison 실패: {exc}")
        pipeline_warnings.append({
            "code": "METRICS_FAILED", "level": "warning",
            "userMessage": "전/후 비교 지표 계산에 실패했습니다. 기본 라우드니스 정보만 제공됩니다.",
        })

    # ── v3.2 P2 — Quality check (마스터링 결과 자동 검사) ──────────────────
    if not skip_post_analysis:
        progress(job_id, 96, "품질 자동 검사 중")
    try:
        if not skip_post_analysis:
            quality_check_report = run_quality_check(
                output_path,
                output_metrics,
                target_true_peak=target_tp,
                target_lufs=target_lufs,
                input_metrics=input_metrics,
            )
    except Exception as exc:
        log("WARN", f"[pipeline] quality_check 실패: {exc}")
        pipeline_warnings.append({
            "code": "QC_FAILED", "level": "warning",
            "userMessage": "품질 자동 검사에 실패했습니다.",
        })

    # ── v3.3 P1 — Limiter excess check ─────────────────────────────────────
    limiter_check_report: dict[str, Any] | None = None
    try:
        if not skip_post_analysis:
            recorder.stage("limiter_check")
            limiter_check_report = run_limiter_check(
                output_path,
                target_lufs=target_lufs,
                target_tp=target_tp,
                input_metrics=input_metrics,
                output_metrics=output_metrics,
                isp_correction_db=isp_correction_db,
                limiter_strength=limiter_strength,
            )
            recorder.set_limiter_qc(limiter_check_report)
    except Exception as exc:
        log("WARN", f"[pipeline] limiter_check 실패: {exc}")
        pipeline_warnings.append({
            "code": "LIMITER_QC_FAILED", "level": "warning",
            "userMessage": "리미터 과다 검사에 실패했습니다.",
        })

    # ── v3.3 P2 — Time-series suspect segment detection ────────────────────
    segment_report: dict[str, Any] = {"windowSec": 0.5, "windows": [], "suspectSegments": [], "summary": None}
    try:
        recorder.stage("segment_analysis")
        if not skip_post_analysis:
            segment_report = compute_segment_timeseries(
                output_path,
                window_sec=0.5,
                ceiling_dbtp=target_tp,
            )
        for seg in segment_report.get("suspectSegments", []):
            recorder.add_suspect_segment(**seg)
        # When debug mode is on, dump the per-window time series to disk so
        # the bundle includes it; it's too large to ship through JSON-RPC.
        if debug_enabled and segment_report.get("windows"):
            try:
                import json as _json
                import os as _os
                d = recorder._ensure_artifact_dir()  # noqa: SLF001 — internal helper
                with open(_os.path.join(d, "segment_timeseries.json"), "w",
                          encoding="utf-8") as f:
                    _json.dump(segment_report, f, ensure_ascii=False)
            except Exception as exc2:
                log("WARN", f"[pipeline] segment dump 실패: {exc2}")
    except Exception as exc:
        log("WARN", f"[pipeline] segment analysis 실패: {exc}")

    # ── v3.3 — gain-staging report (vocal/background band balance, crest/LRA) ──
    gain_staging_report: dict[str, Any] | None = None
    try:
        recorder.stage("gain_staging_report")
        gain_staging_report = {} if skip_post_analysis else build_gain_staging_report(
            input_metrics  = input_metrics,
            output_metrics = output_metrics,
            input_path     = input_path,
            output_path    = output_path,
            pipeline_stages = gain_stages,
            loudness_policy_reason = loudness_policy_reason,
        )
        # v3.4.6 — diagnostic spectral table (kpop_loud telephone-sound debug).
        # Logs per-band before/after RMS so we can correlate user complaints
        # ("저역이 사라짐", "전화기 소리") with measured energy ratios.
        bands_before = gain_staging_report.get("bandsBefore") or {}
        bands_after  = gain_staging_report.get("bandsAfter")  or {}
        log("INFO", f"[spectral][{style}] band energy table (dBFS):")
        for key in ("low", "backgroundLowMid", "vocalPresence", "backgroundHigh", "highAir"):
            b = bands_before.get(key)
            a = bands_after.get(key)
            d = round(a - b, 2) if (a is not None and b is not None) else None
            log("INFO", f"  {key:18}: {b!r} → {a!r}  Δ={d}")
        log("INFO",
            f"[spectral][{style}] lowLossFrac={gain_staging_report.get('lowLossFrac')} "
            f"highLowTiltDb={gain_staging_report.get('highLowTiltDb')} "
            f"verdict={gain_staging_report.get('verdict')}")

        # v3.4.7 — final tonal-balance guard.  Apply ONE corrective EQ pass
        # if the post-master spectrum is outside the acceptable envelope.
        # Returns the same gain_staging_report (re-measured if applied).
        if gain_staging_report and style == "kpop_loud":
            try:
                gain_staging_report = _apply_final_tonal_guard(
                    output_path,
                    sample_rate=sample_rate, work_depth=work_depth,
                    target_tp=target_tp,
                    input_metrics=input_metrics,
                    output_metrics=output_metrics,
                    input_path=input_path,
                    pipeline_stages=gain_stages,
                    recorder=recorder,
                    applied_corrections=applied_corrections,
                    pipeline_warnings=pipeline_warnings,
                    pre_report=gain_staging_report,
                    loudness_policy_reason=loudness_policy_reason,
                    skip_isp_safety=skip_isp_safety,
                )
            except Exception as exc:
                log("WARN", f"[pipeline] final tonal guard failed: {exc}")

        # Promote vocal/background issues to pipeline_warnings.  Each issue
        # gets the most specific warning code so the UI can show targeted
        # hints (telephone vs bass-heavy vs vocal-mush vs generic).
        if gain_staging_report.get("verdict") in ("warn", "danger"):
            for issue in gain_staging_report.get("issues", []):
                code = _classify_tonal_issue(issue)
                pipeline_warnings.append({
                    "code":  code,
                    "level": "warning" if gain_staging_report["verdict"] == "warn" else "error",
                    "userMessage": issue,
                })

        # ── v3.3.1 — Vocal-protection auto-fallback ────────────────────────
        # The gain-staging report measures input vs output 1.5–5 kHz band RMS
        # via build_gain_staging_report().  If vocal loss exceeds the warn
        # threshold, surface that into the vocal_protection report and tell
        # the user to re-master with Vocal Safe Mode + Low Limiting Mode.
        vocal_loss_db = (gain_staging_report or {}).get("vocalLossDb")
        if vocal_loss_db is not None:
            vocal_protection.vocalLossDb = round(float(vocal_loss_db), 2)
            severity = classify_vocal_loss(float(vocal_loss_db))
            vocal_protection.vocalLossSeverity = severity
            if severity in ("warn", "danger"):
                vocal_protection.autoFallbackTriggered = True
                vocal_protection.autoFallbackReason = (
                    f"보컬 대역(1.5–5 kHz) 이 {vocal_loss_db:+.1f} dB 손실되었습니다. "
                    f"Vocal Safe Mode + Low Limiting Mode 재마스터링을 권장합니다."
                )
                # Add a high-priority recommendation so the UI banner shows it
                pipeline_warnings.append({
                    "code":   "VOCAL_LOSS_DETECTED",
                    "level":  "warning" if severity == "warn" else "error",
                    "userMessage": vocal_protection.autoFallbackReason,
                })
    except Exception as exc:
        log("WARN", f"[pipeline] gain_staging report 실패: {exc}")

    # ── v3.3 P5 — Mode recommendations ─────────────────────────────────────
    try:
        mode_recs = recommend_modes(
            quality_check    = quality_check_report,
            limiter_check    = limiter_check_report,
            suspect_segments = segment_report.get("suspectSegments"),
            input_info       = rich_input_info,
        )
        # Vocal-protection auto-fallback: if the engine detected vocal loss,
        # promote vocal_safe + low_limit to the top of the recommendation list.
        if vocal_protection.autoFallbackTriggered:
            existing = {r["mode"] for r in mode_recs}
            if "vocal_safe" not in existing:
                mode_recs.insert(0, {
                    "mode":     "vocal_safe",
                    "reason":   vocal_protection.autoFallbackReason,
                    "severity": "danger" if vocal_protection.vocalLossSeverity == "danger" else "warn",
                    "evidence": ["vocal_protection.auto_fallback"],
                })
            if "low_limit" not in existing:
                mode_recs.insert(1, {
                    "mode":     "low_limit",
                    "reason":   "보컬 손실은 보통 limiter 과다 적용에서 비롯됩니다.",
                    "severity": "warn",
                    "evidence": ["vocal_protection.auto_fallback"],
                })

        # Fold gain-staging recommendations into the main rec list so users
        # see "Vocal Safe Mode 추천" when the band-balance check trips.
        gs_recs = (gain_staging_report or {}).get("recommendations") or []
        existing_modes = {r["mode"] for r in mode_recs}
        for r in gs_recs:
            if r in existing_modes:
                continue
            reason = {
                "vocal_safe": "보컬/메인 멜로디가 눌리고 배경 대역이 상대적으로 커졌습니다.",
                "low_limit":  "Limiter 가 transient 를 강하게 눌렀습니다 (crest factor 손실).",
                "safe":       "다이내믹 손실이 큽니다 (LRA 가 입력 대비 크게 줄었습니다).",
            }.get(r, f"{r} 모드 권장")
            mode_recs.append({
                "mode": r, "reason": reason, "severity": "warn",
                "evidence": ["gain_staging_report"],
            })
        for rec in mode_recs:
            recorder.add_recommendation(rec["mode"], rec["reason"], rec["severity"])
    except Exception as exc:
        log("WARN", f"[pipeline] mode recommendation 실패: {exc}")
        mode_recs = []

    # ── Delivery word length ───────────────────────────────────────────────
    # Everything above wrote at `work_depth`.  This is the one pass that
    # reduces to what was asked for, and the one that dithers.  It runs after
    # the tonal guard and the correction pass, because both of those rewrite
    # the output file and each would otherwise be a second quantisation.
    _reduce_to_delivery_depth(
        output_path, sample_rate=sample_rate, work_depth=work_depth, bit_depth=bit_depth,
    )

    # Capture before/after metrics into recorder for the debug bundle
    recorder.set_metrics(input_metrics, output_metrics)
    recorder.output_path = output_path

    # In debug mode, persist debug.json + dispose the recorder hook
    if debug_enabled:
        recorder.persist()
    set_debug_recorder(None)

    progress(job_id, 100, "완료")
    elapsed = round(time.time() - t_start, 2)
    log("INFO", f"[pipeline] done in {elapsed}s")

    # ── Build analysis report ──────────────────────────────────────────────
    comp_params  = get_comp_params(style)
    comp_gr_est  = estimate_comp_gr(style, input_peak_db)
    lim_gr       = round(max(0.0, pre_lim_peak_db - target_tp), 2)
    loudnorm_gain = round(target_lufs - pre_lufs, 1)

    post_spectral = None
    if post_waveform and hasattr(post_waveform, "low_to_mid_db"):
        post_spectral = {
            "lowToMidDb":  round(post_waveform.low_to_mid_db, 1),
            "highToMidDb": round(post_waveform.high_to_mid_db, 1),
        }

    # 적용된 게인(원본 → 출력 LUFS 차이) 및 리미터 압축량 추정
    applied_gain_db = round(post_lufs - pre_lufs, 2) if pre_lufs > -90 else 0.0
    pre_push_db = (
        LIMITER_STRENGTHS.get(limiter_strength, LIMITER_STRENGTHS["medium"])["input_gain_db"]
        + (correction_gain_db if correction_applied else 0.0)
    )
    limiter_reduction_db = round(max(0.0, pre_push_db - max(0.0, applied_gain_db)), 2)
    target_reached = (
        abs(post_lufs - target_lufs) <= _LUFS_TOLERANCE
        and (post_tp - target_tp) <= _TP_GUARD_DB
    )

    analysis_report = {
        # Mastering meta (v3) — UI report panel 에서 사용
        "mastering": {
            "mode":                 style,
            "targetLufs":           target_lufs,
            "targetTruePeak":       target_tp,
            "limiterStrength":      limiter_strength,
            "appliedGainDb":        applied_gain_db,
            "limiterReductionDb":   limiter_reduction_db,
            "correctionApplied":    correction_applied,
            "correctionGainDb":     round(correction_gain_db, 2) if correction_applied else 0.0,
            "ispCorrectionDb":      round(isp_correction_db, 3),
            "staticChain":          bool(use_static_chain),
            "useLinearLoudnorm":    bool(use_linear_loudnorm and not use_static_chain),
            "targetReached":        target_reached,
        },

        # Per-band EQ description
        "eqMoves": eq_moves,

        # Compressor
        "compressor": {
            "style":          style,
            "thresholdDb":    comp_params["threshold"],
            "ratio":          comp_params["ratio"],
            "attackMs":       comp_params["attack"],
            "releaseMs":      comp_params["release"],
            "makeupDb":       min(comp_params["makeup"], 3.0),
            "estimatedGrDb":  comp_gr_est,
        },

        # Limiter
        "limiter": {
            "ceilingDbtp":    target_tp,
            "preGainDbtp":    round(pre_lim_peak_db, 2),
            "appliedGrDb":    lim_gr,
            "preLimLufs":     round(pre_lim_lufs, 2),
        },

        # Loudnorm
        "loudnorm": {
            "targetLufs":     target_lufs,
            "measuredBefore": round(pre_lufs, 2),
            "gainAppliedDb":  loudnorm_gain,
        },

        # Spectral before/after
        "spectralBefore": {
            "lowToMidDb":  round(low_to_mid_db, 1),
            "highToMidDb": round(high_to_mid_db, 1),
        } if waveform else None,
        "spectralAfter": post_spectral,

        # Key loudness metrics
        "loudnessBefore": {
            "integratedLufs": round(pre_lufs, 2),
            "truePeakDbtp":   round(pre_tp, 2),
            "lra":            round(pre_lra, 2),
        },
        "loudnessAfter": {
            "integratedLufs": round(post_lufs, 2),
            "truePeakDbtp":   round(post_tp, 2),
            "lra":            round(post_lra, 2),
        },
    }

    result: dict[str, Any] = {
        # Output files
        "outputPath":  output_path,
        "previewPath": preview_path,

        # What was applied
        "appliedCorrections": applied_corrections,
        "style": style,

        # Loudness before/after
        "loudnessBefore": {
            "integratedLufs": round(pre_lufs, 2),
            "truePeakDbtp":   round(pre_tp, 2),
            "lra":            round(pre_lra, 2),
        },
        "loudnessAfter": {
            "integratedLufs": round(post_lufs, 2),
            "truePeakDbtp":   round(post_tp, 2),
            "lra":            round(post_lra, 2),
            "durationSec":    round(post_stats["durationSec"], 3),
        },

        # Spectral balance info (from input analysis)
        "spectralBalance": {
            "lowToMidDb":  round(low_to_mid_db, 1),
            "highToMidDb": round(high_to_mid_db, 1),
        } if waveform else None,

        # Post-waveform (clipping check on output)
        "postWaveform": waveform_stats_to_dict(post_waveform) if post_waveform else None,

        # Full analysis report (EQ moves, compressor, limiter, spectral before/after)
        "analysisReport": analysis_report,

        # v3.2 P2 — before/after metric 비교 + 자동 품질 검사
        "metricComparison": metric_comparison,
        "qualityCheck":     quality_check_report,

        # v3.3 — debug-quality system
        "limiterCheck":     limiter_check_report,
        "suspectSegments":  segment_report.get("suspectSegments", []),
        "segmentAnalysis":  {
            "windowSec":  segment_report.get("windowSec"),
            "summary":    segment_report.get("summary"),
            "windowCount": len(segment_report.get("windows", [])),
        },
        "gainStaging":      gain_staging_report,
        "vocalProtection":  vocal_protection.to_dict(),
        "modeRecommendations": mode_recs,
        "debugSummary":     recorder.to_summary(),
        "inputFileInfo":    rich_input_info,

        # v3.2 P3 — Dynamic EQ 리포트 (적용 밴드, 엔진 종류)
        "dynamicEq": {
            "preset": dyn_eq_report.get("preset"),
            "engine": dyn_eq_report.get("engine"),
            "bands":  dyn_eq_report.get("bands", []),
        },

        # Warnings
        "pipelineWarnings": pipeline_warnings,

        # Timing
        "processingTimeSec": elapsed,
    }

    # v3.2 P2 — waveform PNG 경로 (생성 성공한 것만 포함)
    if before_wave_path:
        result["beforeWaveformPath"]  = before_wave_path
    if after_wave_path:
        result["afterWaveformPath"]   = after_wave_path
    if compare_wave_path:
        result["compareWaveformPath"] = compare_wave_path

    return result
