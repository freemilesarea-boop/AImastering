"""
AIMASTER Python Audio Engine — JSON-RPC dispatcher

Protocol:
  stdin  → one JSON object per line: {"id":"<uuid>","method":"<m>","params":{}}
  stdout → responses:  {"id":"<uuid>","result":{}}
           or errors:  {"id":"<uuid>","error":{"code":<n>,"message":"<korean>"}}
           or progress: {"type":"progress","jobId":"<uuid>","percent":<n>,"stage":"<s>"}
  stderr → developer logs only (READY signal + structured log lines)

Error categories:
  -32700  Parse error (invalid JSON)
  -32601  Method not found
  -32602  Invalid params (missing required key)
  -32000  Application error (user-facing Korean message in .message)
"""
from __future__ import annotations

import io
import json
import sys
import traceback

# ── Windows UTF-8 I/O ─────────────────────────────────────────────────────────
# On Windows the default codec is cp949. Instead of reconfiguring or rewrapping
# sys.stdin/stdout (which can raise TypeError inside PyInstaller bundles), we
# work with the underlying binary buffers directly so encoding is always explicit.

def _get_stdin_binary() -> io.RawIOBase:
    """Return a binary-mode stdin reader."""
    if hasattr(sys.stdin, 'buffer'):
        return sys.stdin.buffer  # type: ignore[return-value]
    # PyInstaller fallback: stdin is already binary
    return sys.stdin  # type: ignore[return-value]

def _get_stdout_binary() -> io.RawIOBase:
    """Return a binary-mode stdout writer."""
    if hasattr(sys.stdout, 'buffer'):
        return sys.stdout.buffer  # type: ignore[return-value]
    return sys.stdout  # type: ignore[return-value]

def _get_stderr_binary() -> io.RawIOBase:
    """Return a binary-mode stderr writer."""
    if hasattr(sys.stderr, 'buffer'):
        return sys.stderr.buffer  # type: ignore[return-value]
    return sys.stderr  # type: ignore[return-value]

_stdin_bin  = _get_stdin_binary()
_stdout_bin = _get_stdout_binary()
_stderr_bin = _get_stderr_binary()

from app.analyzers.analyzer import analyze_file
from app.mastering.mastering import master_file, master_with_reference
from app.mastering.tp_ceiling import TP_CEILING_DBTP, apply_tp_ceiling
from app.mastering.reference_matching import (
    analyze_reference, compute_target_profile, validate_reference,
    compare_input_vs_reference,
)
from app.profiling.builtin import (
    builtin_target_profile, describe_builtin_references,
)
from app.profiling.validate import ProfileValidationError
from app.mastering.reference_presets import (
    list_reference_presets, get_reference_preset, recommend_preset_for_input,
)
from app.mastering.safe_modes import list_safe_modes
from app.qc.qc_checker import run_qc
from app.utils.debug_bundle import export_debug_bundle
from app.utils.env_info import collect_env_info
from app.utils.logger import log


# ── I/O helpers ───────────────────────────────────────────────────────────────

def _send(obj: dict) -> None:
    """Write a JSON line to stdout. ensure_ascii=True keeps output pure-ASCII
    so Windows cp949 stdout encoding never causes UnicodeEncodeError."""
    print(json.dumps(obj, ensure_ascii=True), flush=True)


def _send_progress(job_id: str, percent: int, stage: str) -> None:
    _send({"type": "progress", "jobId": job_id, "percent": percent, "stage": stage})


def _short(req_id: object) -> str:
    """The first 8 characters of an id, whatever shape the id arrived in.

    The log lines used to slice `req_id` directly.  The app always sends a
    uuid4 string, so that worked — but a request with a NUMERIC id (which
    JSON-RPC allows) made `req_id[:8]` raise TypeError inside the try, and the
    `except Exception` handler's own log line raised it again, this time with
    nothing to catch it: the engine process died and took every queued job
    with it.  Measured by sending `{"id": 1, ...}` to the shipped binary.
    """
    return str(req_id)[:8]


def _send_error(req_id: object, code: int, message: str) -> None:
    _send({"id": req_id, "error": {"code": code, "message": message}})


# ── Handlers ──────────────────────────────────────────────────────────────────

def _handle_analyze(params: dict, _job_id: str) -> dict:
    file_path = params.get("file_path")
    if not file_path:
        raise ValueError("params.file_path is required")
    return analyze_file(file_path)


def _handle_master(params: dict, job_id: str) -> dict:
    for key in ("input_path", "output_path"):
        if not params.get(key):
            raise ValueError(f"params.{key} is required")
    return master_file(params, job_id, _send_progress)


def _handle_master_with_reference(params: dict, job_id: str) -> dict:
    for key in ("input_path", "output_path"):
        if not params.get(key):
            raise ValueError(f"params.{key} is required")

    # Accept `reference_preset` as a built-in alternative to a reference file.
    # The preset is expanded into a full target_profile dict before delegating.
    preset_key = params.get("reference_preset")
    if preset_key and not params.get("target_profile"):
        preset_target = get_reference_preset(preset_key)
        if preset_target is None:
            raise ValueError(
                f"Unknown reference_preset: {preset_key!r}. "
                f"Use list_reference_presets to see available keys."
            )
        params = dict(params)  # don't mutate caller's dict
        params["target_profile"] = preset_target

    # And `builtin_reference` as a MEASURED alternative to both — the aggregate
    # of real commercial masters rather than a hand-tuned genre curve.  It
    # carries no `targetBands`: see TRANSFERABLE_TARGET_AXES in
    # app/profiling/builtin.py, where the profile's spectrum and the loop's
    # band measurement are shown to disagree about shape by up to 28 dB, and
    # `derive_eq_correction` skips bands a target does not name.  So this
    # matches loudness, true peak, range, width and crest, and leaves the
    # spectrum alone rather than moving it by a number it cannot justify.
    builtin_id = params.get("builtin_reference")
    if builtin_id and not params.get("target_profile"):
        try:
            builtin_target = builtin_target_profile(builtin_id)
        except (FileNotFoundError, ProfileValidationError) as exc:
            raise ValueError(
                f"Unknown or invalid builtin_reference: {builtin_id!r} ({exc}). "
                f"Use list_builtin_references to see available ids."
            ) from exc
        params = dict(params)
        params["target_profile"] = builtin_target

    if not params.get("reference_path") and not params.get("target_profile"):
        raise ValueError(
            "params.reference_path, params.target_profile, "
            "params.reference_preset, or params.builtin_reference is required"
        )
    return master_with_reference(params, job_id, _send_progress)


def _handle_analyze_reference(params: dict, _job_id: str) -> dict:
    """Analyze a reference track without mastering — used by the UI to
    preview a reference's profile before kicking off iterative mastering.

    Optionally accepts an `input_path` so the UI can show a compatibility
    check (e.g. "이 reference 는 입력 곡과 잘 안 맞습니다") in real time.
    """
    file_path  = params.get("file_path")
    input_path = params.get("input_path")
    if not file_path:
        raise ValueError("params.file_path is required")
    profile = analyze_reference(file_path)
    target  = compute_target_profile(profile)
    warnings = validate_reference(profile)
    if input_path:
        from app.mastering.reference_matching import analyze_reference as _ar
        in_profile = _ar(input_path)
        warnings.extend(compare_input_vs_reference(in_profile, profile))
    return {
        "profile": {
            "path":           profile.path,
            "durationSec":    profile.durationSec,
            "integratedLufs": profile.integratedLufs,
            "truePeakDbtp":   profile.truePeakDbtp,
            "lra":            profile.lra,
            "samplePeakDb":   profile.samplePeakDb,
            "rmsDb":          profile.rmsDb,
            "crestDb":        profile.crestDb,
            "bands":          profile.bands,
            "stereoWidth":    profile.stereoWidth,
            "lrCorrelation":  profile.lrCorrelation,
            "available":      profile.available,
        },
        "targetProfile": target,
        "warnings":      warnings,
    }


def _handle_list_reference_presets(_params: dict, _job_id: str) -> dict:
    """Return all built-in reference presets (no audio analysis required)."""
    return {"presets": list_reference_presets()}


def _handle_list_builtin_references(_params: dict, _job_id: str) -> dict:
    """
    Return the MEASURED reference profiles the engine ships.

    Different thing from `list_reference_presets`, which returns the eight
    hand-tuned genre targets.  These are aggregate measurements of real
    commercial masters, fingerprint-checked on load, and they are what
    `master_with_reference`'s `builtin_reference` parameter accepts.

    This handler is why `app.profiling.builtin` exists in a reachable form at
    all.  `extract_profile` could write a profile and nothing could read one
    back, so a measured target could be produced and then not consumed -- and
    the loader I wrote for that had the same defect one level up: it shipped
    with no caller, which `tests/test_engine_module_reach.py` refused.
    """
    return {"references": describe_builtin_references()}


def _handle_recommend_reference_preset(params: dict, _job_id: str) -> dict:
    """
    Auto-recommend a preset for a given input file.  Used by the UI to
    show "이 곡엔 ___ 프리셋이 어울려요" when no reference is selected.
    """
    file_path = params.get("file_path")
    if not file_path:
        raise ValueError("params.file_path is required")
    profile = analyze_reference(file_path)
    if not profile.available:
        return {"recommendation": None, "reason": "input file unanalyzable"}
    rec = recommend_preset_for_input(profile)
    return {"recommendation": rec, "inputProfile": {
        "integratedLufs": profile.integratedLufs,
        "lra":            profile.lra,
        "crestDb":        profile.crestDb,
        "bands":          profile.bands,
    }}


def _handle_qc(params: dict, _job_id: str) -> dict:
    file_path = params.get("file_path")
    if not file_path:
        raise ValueError("params.file_path is required")
    # QC has to judge against the ceiling the render rule would impose, or it
    # passes a file the pipeline should never have produced.  Before this it
    # defaulted to -1.0 regardless of the target loudness, which is the same
    # gap that let a -11.38 LUFS master ship at -1.10 dBTP.
    qc_target_lufs = float(params.get("target_lufs", -14.0))
    qc_target_tp, _, _ = apply_tp_ceiling(
        params.get("target_tp", TP_CEILING_DBTP),
        qc_target_lufs,
        params.get("style"),
    )
    return run_qc(file_path, qc_target_lufs, qc_target_tp)


def _handle_env_info(_params: dict, _job_id: str) -> dict:
    """Return host / runtime info — used by the UI's debug panel."""
    return {
        "environment": collect_env_info(),
        "safeModes":   list_safe_modes(),
    }


def _handle_export_debug_bundle(params: dict, _job_id: str) -> dict:
    """
    Export a debug bundle zip from a previous mastering result.

    Expected params:
      output_path             — where to write the .zip
      debug_summary           — value of result.debugSummary (recorder summary)
      mastering_result        — full result dict (used for inputFileInfo, etc.)
      include_audio           — bool (default False)
      user_consent_audio      — bool (default False) — must be true to bundle audio
    """
    output_zip = params.get("output_path")
    if not output_zip:
        raise ValueError("params.output_path is required")
    summary = params.get("debug_summary") or {}
    full    = params.get("mastering_result") or {}

    # Build a recorder-equivalent dict from the result (for callers who only
    # have the JSON-RPC response, not the in-process recorder).
    recorder_dict = {
        "jobId":             summary.get("jobId") or full.get("jobId") or "unknown",
        "environment":       (summary.get("environment") or {}) or collect_env_info(),
        "input":             full.get("inputFileInfo") or {},
        "masteringSettings": full.get("analysisReport", {}).get("mastering") or {},
        "filterChain":       summary.get("filterChain") or {},
        "stages":            summary.get("stages") or [],
        "events":            (summary.get("warnings") or []) + (summary.get("errors") or []),
        "ffmpegInvocations": [],
        "metricsBefore":     full.get("metricComparison") and {} or {},
        "metricsAfter":      {},
        "limiterQc":         full.get("limiterCheck") or {},
        "suspectSegments":   full.get("suspectSegments") or [],
        "recommendations":   full.get("modeRecommendations") or [],
        "outputPath":        full.get("outputPath", ""),
        "artifactDir":       summary.get("artifactDir"),
    }
    return export_debug_bundle(
        recorder_dict,
        output_zip,
        quality_check         = full.get("qualityCheck"),
        limiter_check         = full.get("limiterCheck"),
        waveform_after_path   = full.get("afterWaveformPath", ""),
        waveform_before_path  = full.get("beforeWaveformPath", ""),
        include_audio         = bool(params.get("include_audio", False)),
        user_consent_audio    = bool(params.get("user_consent_audio", False)),
    )


HANDLERS = {
    "analyze":                   _handle_analyze,
    "master":                    _handle_master,
    "master_with_reference":     _handle_master_with_reference,
    "analyze_reference":         _handle_analyze_reference,
    "list_reference_presets":    _handle_list_reference_presets,
    "list_builtin_references":   _handle_list_builtin_references,
    "recommend_reference_preset": _handle_recommend_reference_preset,
    "qc_check":                  _handle_qc,
    "env_info":                  _handle_env_info,
    "export_debug_bundle":       _handle_export_debug_bundle,
}


# ── Main loop ─────────────────────────────────────────────────────────────────

def main() -> None:
    print("READY", file=sys.stderr, flush=True)
    log("INFO", "AIMASTER Python audio engine started")

    for raw_bytes in _stdin_bin:
        raw_line = raw_bytes.decode('utf-8', errors='replace') if isinstance(raw_bytes, (bytes, bytearray)) else raw_bytes
        raw = raw_line.strip()
        if not raw:
            continue

        req_id: object = "unknown"
        try:
            req = json.loads(raw)
            req_id = req.get("id", "unknown")
            method = req.get("method", "")
            params = req.get("params") or {}

            if method not in HANDLERS:
                _send_error(req_id, -32601, f"Unknown method: {method}")
                continue

            log("DEBUG", f"→ {method} [{_short(req_id)}]")
            result = HANDLERS[method](params, req_id)
            _send({"id": req_id, "result": result})
            log("DEBUG", f"← {method} [{_short(req_id)}] OK")

        except json.JSONDecodeError as exc:
            log("ERROR", f"JSON parse error: {exc}")
            _send_error(req_id, -32700, "잘못된 JSON 형식입니다.")

        except ValueError as exc:
            # Missing required params
            log("ERROR", f"Invalid params: {exc}")
            _send_error(req_id, -32602, str(exc))

        except RuntimeError as exc:
            # User-facing errors raised by handlers (already Korean)
            log("ERROR", f"RuntimeError [{_short(req_id)}]: {exc}\n{traceback.format_exc()}")
            _send_error(req_id, -32000, str(exc))

        except Exception as exc:
            # Unexpected errors — log full trace, send detailed message
            tb = traceback.format_exc()
            log("ERROR", f"Unexpected error [{_short(req_id)}]: {exc}\n{tb}")
            _send_error(
                req_id, -32000,
                f"{type(exc).__name__}: {exc}",
            )


if __name__ == "__main__":
    main()
