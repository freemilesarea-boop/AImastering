"""
Mastering entry point — thin adapter between JSON-RPC params and pipeline.py.

Translates the JSON-RPC 'master' method params into pipeline.run_pipeline()
arguments, then formats the result for the caller.

Error handling:
  - FFmpegError  → user_msg surfaced to caller, full stderr logged to file
  - Any other exception → wrapped with a Korean summary message + logged
"""
from __future__ import annotations

import os
import shutil
import traceback
from typing import Any, Callable

from app.mastering.loudness_policy import AUTO_TARGET_FLOOR_LUFS
from app.mastering.pipeline import run_pipeline
from app.mastering.rc_engine import (
    apply_precorrection,
    is_rc_enabled,
    log_engine_banner,
)
from app.mastering.iterative import run_iterative_mastering
from app.mastering.default_band_match import band_match_chain
from app.mastering.genres import (
    describe as describe_genre,
    is_legacy_style,
    resolve_genre,
)
from app.mastering.tp_ceiling import (
    TP_CEILING_DBTP,
    apply_tp_ceiling,
    describe_tp_ceiling,
)
from app.mastering.safe_modes import (
    apply_overrides_to_pipeline_args,
    build_safe_mode_overrides,
)
from app.utils.ffmpeg_wrapper import FFmpegError
from app.utils.logger import log


def master_file(
    params: dict[str, Any],
    job_id: str,
    send_progress: Callable[[str, int, str], None],
) -> dict[str, Any]:
    """
    JSON-RPC 'master' handler.

    Expected params keys:
      input_path          str   (required)
      output_path         str   (required)
      style               str   "balanced"|"warm"|"bright"|"punch"
      target_lufs         float default -14.0
      target_tp           float default -1.0
      lra                 float default 11.0
      sample_rate         int   default 44100
      bit_depth           int   16 | 24
      apply_ai_corrections bool  default True
      ai_detections       dict  {harshHighMid, boomyLowEnd, ...} — from analyze step
    """
    input_path  = params["input_path"]
    output_path = params["output_path"]
    # What the caller asked for, and the DSP key the engine's own tables know.
    #
    # The six genres are the user-facing choice; the EQ overlay, compressor,
    # effects and dynamic-EQ tables are still keyed by the seven shipped style
    # names.  Each of those tables falls back to "balanced" for a name it does
    # not have, SILENTLY -- so passing "kpop" straight through made every
    # genre sound identical, which is how this was found: pop and kpop
    # produced the same five band deltas to the last 0.01 dB.
    #
    # `dsp_character` is that translation, and it is a bridge rather than the
    # destination: the tables keep their names until they are re-tuned per
    # genre, and re-tuning them in the same change that renamed them would
    # make it impossible to tell which half altered the sound.
    requested_style = str(params.get("style", "balanced"))
    _genre = resolve_genre(requested_style)
    style = _genre.dsp_character
    # An absent target_lufs means AUTO — the commercial loudness policy resolves
    # it from the measured input. A supplied value is explicit caller intent and
    # is passed through untouched.
    _target_raw = params.get("target_lufs")
    explicit_target_lufs = _target_raw is not None
    target_lufs = float(_target_raw) if explicit_target_lufs else AUTO_TARGET_FLOOR_LUFS
    # The true-peak ceiling now follows the target loudness here too, not only
    # in the renderer and the Rust path.  Measured before this: a master
    # rendered at -11.38 LUFS came out at -1.10 dBTP, 0.9 dB above the -2.0 the
    # rule computes for anything louder than -14 -- because this file defaulted
    # to -1.0 and never read the target.  `params["target_tp"]` is still
    # honoured when it is already at or under the ceiling.
    _requested_tp = params.get("target_tp", TP_CEILING_DBTP)
    target_tp, _tp_ceiling, _tp_tightened = apply_tp_ceiling(
        _requested_tp, target_lufs, style,
    )
    lra         = float(params.get("lra", 11.0))
    sample_rate = int(params.get("sample_rate", 44100))
    bit_depth   = int(params.get("bit_depth", 24))
    apply_ai    = bool(params.get("apply_ai_corrections", True))
    ai_dets     = params.get("ai_detections") or {}

    # v3 신규 파라미터 (모두 optional — 누락 시 모드별 기본값 사용)
    limiter_strength  = str(params.get("limiter_strength", "medium")).lower()
    saturation_amount = params.get("saturation_amount")
    stereo_width      = params.get("stereo_width")
    output_gain_db    = float(params.get("output_gain_db", 0.0))
    # v3.2 신규
    dyn_eq_intensity  = float(params.get("dynamic_eq_intensity", 1.0))
    gen_waveforms     = bool(params.get("generate_waveforms", True))
    # Node analyze 단계가 측정해서 넘겨주는 사전 라우드니스 (선택).
    pre_loudness      = params.get("pre_loudness") or None

    # v3.3 — debug-quality system params
    safe_modes_raw  = params.get("safe_modes") or []
    if isinstance(safe_modes_raw, str):
        safe_modes_raw = [safe_modes_raw]
    debug_logging   = params.get("debug_logging")  # None = use env

    pipeline_kwargs: dict[str, Any] = {
        "style": style,
        "target_lufs": target_lufs,
        "explicit_target_lufs": explicit_target_lufs,
        "target_tp": target_tp,
        "lra": lra,
        "sample_rate": sample_rate,
        "bit_depth": bit_depth,
        "apply_ai_corrections": apply_ai,
        "ai_detections": ai_dets,
        "limiter_strength": limiter_strength,
        "saturation_amount": (float(saturation_amount) if saturation_amount is not None else None),
        "stereo_width": (float(stereo_width) if stereo_width is not None else None),
        "output_gain_db": output_gain_db,
        "dynamic_eq_intensity": dyn_eq_intensity,
        "generate_waveforms": gen_waveforms,
        "pre_loudness": (dict(pre_loudness) if isinstance(pre_loudness, dict) else None),
        "debug_logging": (None if debug_logging is None else bool(debug_logging)),
        # Fast-mode skips (mobile API). Default False → desktop path unchanged.
        "skip_preview": bool(params.get("skip_preview", False)),
        "skip_correction": bool(params.get("skip_correction", False)),
        "skip_post_analysis": bool(params.get("skip_post_analysis", False)),
        "skip_isp_safety": bool(params.get("skip_isp_safety", False)),
    }

    overrides = build_safe_mode_overrides(list(safe_modes_raw))
    apply_overrides_to_pipeline_args(pipeline_kwargs, overrides)

    # ── Band shaping on the DEFAULT path ───────────────────────────────────
    # The preset band targets, the five-band table and the measured presence
    # limit used to be reachable only through `master_with_reference`, which
    # the app never calls.  See app/mastering/default_band_match.py for the
    # measurement that showed two builds producing the same render to the last
    # 24-bit LSB.  Opt-out with band_match=false; name a genre preset with
    # band_target_preset.
    # The genre decides the target and then vetoes parts of the result.  An
    # explicit `band_target_preset` still wins, so a caller that knows exactly
    # which preset it wants is not overruled by a genre guess.
    genre = _genre
    if is_legacy_style(requested_style):
        log("INFO", f"[genre] '{requested_style}' is a retired style name; "
                    f"mastering as {genre.key}")
    log("INFO", describe_genre(genre))

    # The genre's air ceiling reaches the base EQ's 12 kHz shelf, which went on
    # every master with a 2.0 dB floor regardless of how bright the input
    # already was.
    if genre.boost_ceiling("air") is not None:
        pipeline_kwargs["air_boost_ceiling_db"] = genre.boost_ceiling("air")
    # The genre reaches the dynamics guard too: jazz and ambient are mastered
    # for their range, and measured, the glue compressor takes 1.0 LU of a
    # 2.5 LU jazz source.
    pipeline_kwargs["genre_key"] = genre.key

    band_match_enabled = bool(params.get("band_match", True))
    band_preset_name = params.get("band_target_preset")
    if band_match_enabled:
        decision = band_match_chain(
            input_path,
            preset_name=(str(band_preset_name) if band_preset_name else None),
            genre=(None if band_preset_name else genre),
        )
        if decision["filter"]:
            pipeline_kwargs["reference_eq_correction"] = decision["filter"]
            pipeline_kwargs["reference_eq_applied"] = decision["applied"]
            # The raw asks travel too: the pipeline renders the chain over this
            # input, measures what each band actually did, and corrects the
            # filter gains -- because the style's own EQ lands on these same
            # bands, and because one filter delivers only part of its own
            # number.  The prebuilt filter above is the fallback for when that
            # measurement cannot be taken.
            pipeline_kwargs["band_match_moves"] = decision["corrections"]
            pipeline_kwargs["band_match_presence_limit"] = decision.get("presenceLimit")
            log("INFO", f"[band-match] preset={decision['preset']} "
                        f"moves={decision['corrections']}")
        else:
            log("INFO", f"[band-match] no shaping: {decision['reason'] or 'nothing to do'}")

    tp_note = describe_tp_ceiling(_tp_tightened, _tp_ceiling)
    log("INFO", f"master_file: genre={genre.key} (dsp={style}), target={pipeline_kwargs['target_lufs']} LUFS / "
                f"{target_tp} dBTP (ceiling {_tp_ceiling}), "
                f"limiter={pipeline_kwargs['limiter_strength']}, "
                f"sr={sample_rate}, bits={bit_depth}, ai={apply_ai}, "
                f"safe_modes={safe_modes_raw}")
    if tp_note:
        log("INFO", f"master_file: {tp_note}")

    # ── RC engine (opt-in) ───────────────────────────────────────────────────
    # Adds one advisory pre-correction pass on a COPY of the input; the stable
    # pipeline below then runs unchanged, so every output safety stage still
    # applies. Falls back to the original input on any failure.
    rc_enabled = is_rc_enabled(params)
    rc_outcome: dict[str, Any] | None = None
    pipeline_input = input_path

    if rc_enabled:
        rc_outcome = apply_precorrection(
            input_path,
            sample_rate=sample_rate,
            bit_depth=bit_depth,
            file_name=os.path.basename(input_path),
        )
        pipeline_input = rc_outcome["path"]
        log_engine_banner(True, rc_outcome.get("plan"))
    else:
        log_engine_banner(False)

    try:
        result = run_pipeline(
            pipeline_input,
            output_path,
            job_id=job_id,
            progress=send_progress,
            **pipeline_kwargs,
        )
        # Echo back the exact safe-mode set that was applied so the UI can
        # display the resulting chip / banner.
        if safe_modes_raw:
            result["appliedSafeModes"] = list(safe_modes_raw)
        if rc_enabled:
            plan = (rc_outcome or {}).get("plan") or {}
            result["engineMode"] = "rc"
            result["rcPreCorrectionApplied"] = bool((rc_outcome or {}).get("applied"))
            result["rcRecommendations"] = plan.get("recommendations", [])
        return result

    except FFmpegError as exc:
        # Log full developer detail, surface Korean message to caller
        log("ERROR", f"FFmpegError in master_file:\n{traceback.format_exc()}")
        if exc.stderr:
            log("ERROR", f"ffmpeg stderr:\n{exc.stderr[-4000:]}")
        raise RuntimeError(exc.user_msg) from exc

    except Exception as exc:
        log("ERROR", f"Unexpected error in master_file:\n{traceback.format_exc()}")
        raise RuntimeError(
            f"마스터링 중 예상치 못한 오류가 발생했습니다: {type(exc).__name__}"
        ) from exc

    finally:
        # RC writes its pre-corrected copy to a temp dir; the original input is
        # never touched, so this only ever removes RC's own scratch space.
        temp_dir = (rc_outcome or {}).get("temp_dir")
        if temp_dir:
            shutil.rmtree(temp_dir, ignore_errors=True)


def master_with_reference(
    params: dict[str, Any],
    job_id: str,
    send_progress: Callable[[str, int, str], None],
) -> dict[str, Any]:
    """
    JSON-RPC 'master_with_reference' handler — Ozone-style iterative
    reference-matching mastering.

    Required params:
      input_path, output_path, reference_path

    Optional params:
      style, target_lufs (override reference LUFS), target_tp,
      max_iterations (default 3), accept_threshold (default 90.0),
      safe_modes, sample_rate, bit_depth, etc.  All other params follow
      the same shape as 'master'.
    """
    input_path     = params["input_path"]
    output_path    = params["output_path"]
    reference_path = params.get("reference_path")
    target_profile = params.get("target_profile")  # alternative to reference_path

    if not reference_path and not target_profile:
        raise ValueError(
            "params.reference_path or params.target_profile is required"
        )

    # What the caller asked for, and the DSP key the engine's own tables know.
    #
    # The six genres are the user-facing choice; the EQ overlay, compressor,
    # effects and dynamic-EQ tables are still keyed by the seven shipped style
    # names.  Each of those tables falls back to "balanced" for a name it does
    # not have, SILENTLY -- so passing "kpop" straight through made every
    # genre sound identical, which is how this was found: pop and kpop
    # produced the same five band deltas to the last 0.01 dB.
    #
    # `dsp_character` is that translation, and it is a bridge rather than the
    # destination: the tables keep their names until they are re-tuned per
    # genre, and re-tuning them in the same change that renamed them would
    # make it impossible to tell which half altered the sound.
    requested_style = str(params.get("style", "balanced"))
    _genre = resolve_genre(requested_style)
    style = _genre.dsp_character
    target_lufs_override = params.get("target_lufs")  # caps reference LUFS if set
    # Same rule as the default path.  Applied here too so the two handlers
    # cannot drift apart again: an override is what decides the ceiling, and
    # without one the reference's own loudness does, resolved inside the loop.
    target_tp, _tp_ceiling, _tp_tightened = apply_tp_ceiling(
        params.get("target_tp", TP_CEILING_DBTP),
        (float(target_lufs_override) if target_lufs_override is not None else None),
        style,
    )
    sample_rate = int(params.get("sample_rate", 44100))
    bit_depth   = int(params.get("bit_depth", 24))
    apply_ai    = bool(params.get("apply_ai_corrections", True))
    ai_dets     = params.get("ai_detections") or {}
    limiter_strength  = str(params.get("limiter_strength", "medium")).lower()
    saturation_amount = params.get("saturation_amount")
    stereo_width      = params.get("stereo_width")
    output_gain_db    = float(params.get("output_gain_db", 0.0))
    dyn_eq_intensity  = float(params.get("dynamic_eq_intensity", 1.0))
    gen_waveforms     = bool(params.get("generate_waveforms", True))
    max_iters         = int(params.get("max_iterations", 3))
    accept_threshold  = float(params.get("accept_threshold", 90.0))

    safe_modes_raw = params.get("safe_modes") or []
    if isinstance(safe_modes_raw, str):
        safe_modes_raw = [safe_modes_raw]

    pipeline_kwargs: dict[str, Any] = {
        "style": style,
        "target_tp": target_tp,
        "sample_rate": sample_rate,
        "bit_depth": bit_depth,
        "apply_ai_corrections": apply_ai,
        "ai_detections": ai_dets,
        "limiter_strength": limiter_strength,
        "saturation_amount": (float(saturation_amount) if saturation_amount is not None else None),
        "stereo_width": (float(stereo_width) if stereo_width is not None else None),
        "output_gain_db": output_gain_db,
        "dynamic_eq_intensity": dyn_eq_intensity,
        "generate_waveforms": gen_waveforms,
    }
    if target_lufs_override is not None:
        pipeline_kwargs["target_lufs"] = float(target_lufs_override)

    overrides = build_safe_mode_overrides(list(safe_modes_raw))
    apply_overrides_to_pipeline_args(pipeline_kwargs, overrides)

    log("INFO",
        f"master_with_reference: style={style}, ref={reference_path}, "
        f"max_iters={max_iters}, threshold={accept_threshold}, "
        f"safe_modes={safe_modes_raw}")

    try:
        result = run_iterative_mastering(
            input_path, output_path,
            reference_path=reference_path,
            target_profile_override=target_profile,
            target_lufs_override=(
                float(target_lufs_override) if target_lufs_override is not None else None
            ),
            max_iterations=max_iters,
            accept_threshold=accept_threshold,
            job_id=job_id,
            progress=send_progress,
            **pipeline_kwargs,
        )
        if safe_modes_raw:
            result["appliedSafeModes"] = list(safe_modes_raw)
        return result

    except FFmpegError as exc:
        log("ERROR", f"FFmpegError in master_with_reference:\n{traceback.format_exc()}")
        if exc.stderr:
            log("ERROR", f"ffmpeg stderr:\n{exc.stderr[-4000:]}")
        raise RuntimeError(exc.user_msg) from exc

    except Exception as exc:
        log("ERROR", f"Unexpected error in master_with_reference:\n{traceback.format_exc()}")
        raise RuntimeError(
            f"레퍼런스 매칭 마스터링 중 오류 발생: {type(exc).__name__}: {exc}"
        ) from exc
