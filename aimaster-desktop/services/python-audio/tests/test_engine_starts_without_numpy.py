"""The engine must still START when numpy and soundfile are not installed.

It is built to degrade: `extract.py` guards its own import and the startup log
says "soundfile/numpy unavailable -- waveform analysis will be skipped".  That
promise is only worth anything if the import graph keeps it, and it stopped
keeping it silently.  `app.mastering.multiband` began reading three band
constants from `app.profiling.schema`, which runs `app/profiling/__init__.py`,
which re-exported `extract` eagerly -- so importing a numpy-free constants
module pulled numpy in, and `app.main` died at import with `exit 1` before
answering anything.

Nothing in the 818-test suite saw it, because the suite runs where numpy IS
installed.  CI's app smoke saw it: there `python3` is the runner's interpreter
rather than the venv the requirements went into, and the engine never reported
READY.  These tests reproduce that interpreter instead of that machine, by
blocking the two modules in a subprocess.

A unit test cannot assert this in-process: numpy is already imported by the
time the test runs, so the import would be served from `sys.modules`.
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

ENGINE_ROOT = Path(__file__).resolve().parents[1]

BLOCKER = """
import sys

BLOCKED = {"numpy", "soundfile"}


class Blocker:
    def find_spec(self, name, path=None, target=None):
        if name.split(".")[0] in BLOCKED:
            raise ImportError("blocked for this test: " + name)
        return None


sys.meta_path.insert(0, Blocker())
for mod in [m for m in sys.modules if m.split(".")[0] in BLOCKED]:
    del sys.modules[mod]
"""


def _run(body: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", BLOCKER + body],
        capture_output=True, text=True, cwd=str(ENGINE_ROOT), timeout=180,
    )


def test_the_blocker_actually_blocks():
    # Without this, every test below would pass on a machine that simply has
    # numpy -- the guard has to be shown to bite before it is trusted.
    r = _run("import numpy\n")
    assert r.returncode != 0
    assert "blocked for this test" in r.stderr


def test_importing_the_band_constants_does_not_need_numpy():
    r = _run(
        "import app.profiling.schema as s\n"
        "assert s.HARSH_BAND and s.HARSH_NEIGHBOUR_L and s.HARSH_NEIGHBOUR_H\n"
        "import sys\n"
        "assert 'numpy' not in sys.modules, 'schema pulled numpy in'\n"
        "print('ok')\n"
    )
    assert r.returncode == 0, f"stderr:\n{r.stderr}"
    assert "ok" in r.stdout


def test_multiband_imports_without_numpy():
    r = _run("import app.mastering.multiband\nprint('ok')\n")
    assert r.returncode == 0, f"stderr:\n{r.stderr}"
    assert "ok" in r.stdout


def test_the_engine_entry_point_imports_without_numpy():
    # The exact failure CI hit: app/main.py line 53 reaching multiband
    # through mastering -> iterative -> reference_matching.
    r = _run("import app.main\nprint('ok')\n")
    assert r.returncode == 0, f"stderr:\n{r.stderr}"
    assert "ok" in r.stdout


def test_the_lazy_re_export_still_serves_its_names():
    # Laziness must not quietly shrink the package's surface.
    r = _run(
        "import app.profiling as p\n"
        "missing = [n for n in p.__all__ if n not in p._LAZY "
        "            and not hasattr(p, n)]\n"
        "assert not missing, missing\n"
        "assert set(p.__all__) >= set(p._LAZY), 'a lazy name left __all__'\n"
        "print('ok')\n"
    )
    assert r.returncode == 0, f"stderr:\n{r.stderr}"
    assert "ok" in r.stdout


def test_a_name_that_needs_numpy_still_fails_loudly_when_asked_for():
    # Degrading is not pretending: asking for the extractor without numpy must
    # raise, not hand back a stub.
    r = _run(
        "import app.profiling as p\n"
        "try:\n"
        "    p.extract_profile\n"
        "except ImportError as exc:\n"
        "    print('raised', type(exc).__name__)\n"
        "else:\n"
        "    raise AssertionError('extract_profile resolved without numpy')\n"
    )
    assert r.returncode == 0, f"stderr:\n{r.stderr}"
    assert "raised ImportError" in r.stdout


def test_an_unknown_attribute_is_an_attribute_error():
    r = _run(
        "import app.profiling as p\n"
        "try:\n"
        "    p.no_such_name\n"
        "except AttributeError:\n"
        "    print('ok')\n"
        "else:\n"
        "    raise AssertionError('a typo resolved to something')\n"
    )
    assert r.returncode == 0, f"stderr:\n{r.stderr}"
    assert "ok" in r.stdout


@pytest.mark.parametrize("name", ["extract_profile", "builtin_target_profile",
                                  "recommend_preset", "compare_profiles",
                                  "validate_reference_profile"])
def test_every_lazy_name_resolves_where_numpy_is_installed(name):
    # The other half: with numpy present the package behaves exactly as the
    # eager version did, so callers cannot tell the difference.
    import app.profiling as profiling
    assert hasattr(profiling, name)
    assert getattr(profiling, name) is getattr(profiling, name)
