"""
Reference profiling system (M1.75).

Extracts characteristic features (loudness, dynamics, tonal balance, stereo)
from audio buffers — strictly aggregate, no reconstruction-enabling data.

Reference docs:
  docs/redesign/loui-mastering-v2/m1.75/00-REFERENCE-PROFILING-OVERVIEW.md
  docs/redesign/loui-mastering-v2/m1.75/06-REFERENCE-SAFE-LEGAL-GUIDELINE.md

WHY THE RE-EXPORTS ARE LAZY
---------------------------
`schema.py` holds plain constants and dataclasses and needs nothing installed.
`extract.py` needs numpy and soundfile.  While this module imported `extract`
eagerly, ANY import that touched `app.profiling.schema` dragged numpy in with
it -- and `app.mastering.multiband` reads three band constants from there, so
the whole engine refused to start on an install without numpy.

The engine is built to degrade instead ("soundfile/numpy unavailable --
waveform analysis will be skipped"), and it logged exactly that one line
before dying on the import two frames later.  An eager re-export turned a
designed degradation into `exit 1` at startup, which is how it reached CI's
app smoke: there `python3` is the runner's interpreter, not the venv the
requirements went into.

So names resolve on first access (PEP 562).  `from app.profiling import
extract_profile` still works and still needs numpy; `import
app.profiling.schema` no longer does.
"""
from __future__ import annotations

from typing import TYPE_CHECKING

# Eager: no third-party imports behind any of these.
from .schema import (
    ReferenceProfile,
    ReferenceProfileProvenance,
    ReferenceProfileFeatures,
    ReferenceProfileLoudness,
    ReferenceProfileDynamics,
    ReferenceProfileTonal,
    ReferenceProfileStereo,
    REFERENCE_PROFILE_SCHEMA_ID,
    EXTRACTOR_VERSION,
)

# Lazy: exported name -> the submodule that defines it.
_LAZY: dict[str, str] = {
    "validate_reference_profile": "validate",
    "ProfileValidationError": "validate",
    "extract_profile": "extract",
    "ExtractionOptions": "extract",
    "compare_profiles": "compare",
    "ProfileComparison": "compare",
    "AxisDelta": "compare",
    "recommend_preset": "recommend",
    "PresetRecommendation": "recommend",
    "derive_adaptive_overrides": "recommend",
    "AdaptiveOverrides": "recommend",
    "load_builtin_reference": "builtin",
    "list_builtin_references": "builtin",
    "describe_builtin_references": "builtin",
    "builtin_target_profile": "builtin",
    "profile_from_dict": "builtin",
    "feature_fingerprint": "builtin",
    "TRANSFERABLE_TARGET_AXES": "builtin",
    "BUILTIN_DIR": "builtin",
}

if TYPE_CHECKING:                                   # pragma: no cover
    # So a type checker still sees the same surface a caller imports.
    from .builtin import (                          # noqa: F401
        BUILTIN_DIR,
        TRANSFERABLE_TARGET_AXES,
        builtin_target_profile,
        describe_builtin_references,
        feature_fingerprint,
        list_builtin_references,
        load_builtin_reference,
        profile_from_dict,
    )
    from .compare import AxisDelta, ProfileComparison, compare_profiles   # noqa: F401
    from .extract import ExtractionOptions, extract_profile              # noqa: F401
    from .recommend import (                        # noqa: F401
        AdaptiveOverrides,
        PresetRecommendation,
        derive_adaptive_overrides,
        recommend_preset,
    )
    from .validate import (                         # noqa: F401
        ProfileValidationError,
        validate_reference_profile,
    )


def __getattr__(name: str) -> object:
    """Resolve a lazily re-exported name, caching it on the module."""
    module = _LAZY.get(name)
    if module is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    from importlib import import_module
    value = getattr(import_module(f".{module}", __name__), name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return sorted(__all__)


__all__ = [
    "ReferenceProfile",
    "ReferenceProfileProvenance",
    "ReferenceProfileFeatures",
    "ReferenceProfileLoudness",
    "ReferenceProfileDynamics",
    "ReferenceProfileTonal",
    "ReferenceProfileStereo",
    "REFERENCE_PROFILE_SCHEMA_ID",
    "EXTRACTOR_VERSION",
    "load_builtin_reference",
    "list_builtin_references",
    "describe_builtin_references",
    "builtin_target_profile",
    "TRANSFERABLE_TARGET_AXES",
    "profile_from_dict",
    "feature_fingerprint",
    "BUILTIN_DIR",
    "validate_reference_profile",
    "ProfileValidationError",
    "extract_profile",
    "ExtractionOptions",
    "compare_profiles",
    "ProfileComparison",
    "AxisDelta",
    "recommend_preset",
    "PresetRecommendation",
    "derive_adaptive_overrides",
    "AdaptiveOverrides",
]
