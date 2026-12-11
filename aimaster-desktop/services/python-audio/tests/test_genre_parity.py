"""The genre list exists twice, so it is checked against itself.

`packages/shared-types/src/index.ts` carries the genres, their loudness
defaults and the retired-name map for the UI; `app/mastering/genres.py`
carries the same facts for the engine.  Neither can import the other.

The failure this prevents is not hypothetical in this repo: the engine's
`codecArtifacts` key reached CI undeclared on the TypeScript side, and the
retired style names fall back to `balanced` SILENTLY in eight engine tables,
so a name the UI offers but the engine does not know would not raise -- it
would just sound like pop.

This reads the TypeScript SOURCE rather than importing it, the same way
tests/test_tp_ceiling_parity.py does.
"""
from __future__ import annotations

import json
import os
import re

import pytest

from app.mastering.genres import (
    DEFAULT_GENRE,
    GENRE_KEYS,
    GENRES,
    legacy_migration_map,
)


def _shared_types_source() -> str:
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.normpath(os.path.join(
        here, "..", "..", "..", "packages", "shared-types", "src", "index.ts",
    ))
    if not os.path.isfile(path):
        pytest.skip(f"shared-types source not found at {path}")
    with open(path, encoding="utf-8") as handle:
        return handle.read()


@pytest.fixture(scope="module")
def ts() -> str:
    return _shared_types_source()


def _ts_union(source: str, name: str) -> list[str]:
    match = re.search(
        rf"export type {name} =\s*(.*?);", source, re.S,
    )
    assert match, f"{name} not found in shared-types"
    return re.findall(r"'([a-z_]+)'", match.group(1))


def _ts_genre_list(source: str) -> list[str]:
    match = re.search(
        r"export const MASTERING_GENRES: MasteringGenre\[\] =\s*(\[.*?\]);",
        source, re.S,
    )
    assert match, "MASTERING_GENRES not found"
    return re.findall(r"'([a-z_]+)'", match.group(1))


def _ts_legacy_map(source: str) -> dict[str, str]:
    match = re.search(
        r"LEGACY_STYLE_TO_GENRE: Record<LegacyMasteringStyle, MasteringGenre> = \{(.*?)\};",
        source, re.S,
    )
    assert match, "LEGACY_STYLE_TO_GENRE not found"
    return dict(re.findall(r"(\w+):\s*'([a-z_]+)'", match.group(1)))


def _ts_modes(source: str) -> list[dict]:
    match = re.search(
        r"export const MASTERING_MODES: MasteringModePreset\[\] = \[(.*?)\n\];",
        source, re.S,
    )
    assert match, "MASTERING_MODES not found"
    modes = []
    for block in re.finditer(r"\{(.*?)\}", match.group(1), re.S):
        body = block.group(1)
        mode_id = re.search(r"id:\s*'([a-z_]+)'", body)
        lufs = re.search(r"targetLufs:\s*(-?[\d.]+)", body)
        if mode_id and lufs:
            modes.append({"id": mode_id.group(1),
                          "targetLufs": float(lufs.group(1))})
    return modes


# ── the genres themselves ──────────────────────────────────────────────────

def test_the_genre_union_matches_the_engine(ts):
    assert _ts_union(ts, "MasteringGenre") == list(GENRE_KEYS)


def test_the_genre_list_matches_the_union_and_the_engine(ts):
    assert _ts_genre_list(ts) == list(GENRE_KEYS)


def test_the_ui_offers_every_genre_and_invents_none(ts):
    offered = [mode["id"] for mode in _ts_modes(ts)]
    assert offered == list(GENRE_KEYS), (
        "a genre the UI offers but the engine does not know would not raise: "
        "the engine's style tables fall back to 'balanced' in silence"
    )


def test_the_default_genre_matches(ts):
    match = re.search(
        r"DEFAULT_MASTERING_GENRE: MasteringGenre = '([a-z_]+)'", ts,
    )
    assert match, "DEFAULT_MASTERING_GENRE not found"
    assert match.group(1) == DEFAULT_GENRE


# ── the retired names ──────────────────────────────────────────────────────

def test_the_legacy_map_matches_the_engine(ts):
    assert _ts_legacy_map(ts) == legacy_migration_map()


def test_the_legacy_union_covers_exactly_the_mapped_names(ts):
    assert set(_ts_union(ts, "LegacyMasteringStyle")) == set(
        legacy_migration_map()
    )


def test_no_retired_name_is_offered_in_the_ui(ts):
    offered = {mode["id"] for mode in _ts_modes(ts)}
    retired = set(legacy_migration_map())
    assert not (offered & retired), (
        f"the UI still offers retired names: {sorted(offered & retired)}"
    )


# ── the loudness defaults ──────────────────────────────────────────────────

def test_the_ui_loudness_defaults_match_the_engine(ts):
    for mode in _ts_modes(ts):
        genre = GENRES[mode["id"]]
        assert mode["targetLufs"] == pytest.approx(genre.target_lufs), (
            f"{mode['id']}: UI offers {mode['targetLufs']} LUFS, engine "
            f"defaults to {genre.target_lufs}"
        )


def test_the_limiter_strengths_match_the_engine(ts):
    match = re.search(
        r"export const MASTERING_MODES: MasteringModePreset\[\] = \[(.*?)\n\];",
        ts, re.S,
    )
    assert match
    for block in re.finditer(r"\{(.*?)\}", match.group(1), re.S):
        body = block.group(1)
        mode_id = re.search(r"id:\s*'([a-z_]+)'", body)
        strength = re.search(r"limiterStrength:\s*'(\w+)'", body)
        assert mode_id and strength, body
        assert strength.group(1) == GENRES[mode_id.group(1)].limiter_strength, (
            f"{mode_id.group(1)}: UI says {strength.group(1)}, engine says "
            f"{GENRES[mode_id.group(1)].limiter_strength}"
        )


def test_the_parser_actually_parses(ts):
    # A regex that silently matched nothing would make every test above pass
    # by comparing two empty lists.
    assert len(_ts_modes(ts)) == len(GENRE_KEYS) >= 6
    assert len(_ts_legacy_map(ts)) >= 7
    assert json.dumps(_ts_modes(ts))  # serialisable, non-empty
