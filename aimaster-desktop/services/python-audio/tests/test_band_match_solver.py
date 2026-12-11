"""The band matcher asks for a move; this is what makes the move happen.

Measured on a real master, through the whole `master` path, the sum of
|asked - delivered| over the four asked bands was:

    one filter per ask, no loop     7.14 dB
    measured and corrected         1.51 dB

Two independent errors were eating the asks, and the one-filter version could
see neither:

1.  The style preset's EQ runs in the same chain and lands on the same bands.
    On an R&B master the matcher asked low -1.22 and the style gave +1.46, so
    the band came out +0.07 -- the wrong way round.

2.  A filter does not deliver its own number.  Asked for its band's full move,
    one filter delivered mid 90%, pres 81%, low 63%, air 48%.

The tests here hold down the loop, the level/shape split it needs to be
stable, and the air band's filter shape.  Each one is written so that undoing
the thing it guards makes it fail -- see the module docstring of
app/mastering/band_match_solver.py for what the first, modelled version got
wrong and why measurement replaced it.
"""
from __future__ import annotations

import os
import subprocess

import pytest

from app.mastering.band_match_solver import (
    CONVERGED_DB,
    MAX_FILTER_DB,
    SOLVER_ROUNDS,
    BandSolve,
    describe,
    level_component_db,
    measure_chain_bands,
    solve_band_eq,
)
from app.mastering.multiband import (
    BAND_DEFINITIONS,
    BAND_FILTER_SHAPE,
    build_multiband_eq_chain,
)

from .conftest import ffmpeg_bin

# A style chain in the shape the presets really emit, so the test exercises the
# cancellation the loop exists to undo rather than an empty string.
STYLE_CHAIN = (
    "equalizer=f=80:t=o:w=2.0:g=+2.0,"
    "equalizer=f=250:t=o:w=1.2:g=-3.0,"
    "highshelf=f=12000:g=+2.0"
)

ASK = {"low": -1.5, "mid": 2.0, "pres": 2.0, "air": -2.0}


# ── the filter shape table ─────────────────────────────────────────────────

def test_every_shape_entry_names_a_real_band():
    # A key that is not a band does nothing at all: build_multiband_eq_chain
    # looks the shape up by band key, so a typo silently leaves that band on
    # the default peak and the table would still read as if it were applied.
    unknown = set(BAND_FILTER_SHAPE) - set(BAND_DEFINITIONS)
    assert not unknown, f"BAND_FILTER_SHAPE names non-bands: {sorted(unknown)}"


def test_every_shape_entry_is_a_shape_the_builder_emits():
    assert set(BAND_FILTER_SHAPE.values()) <= {"highshelf", "lowshelf"}, (
        "a shape the builder does not recognise falls through to the peak "
        "branch, so the table would claim a filter that never got emitted"
    )


def test_the_air_band_is_built_as_a_shelf_hinged_at_its_lower_edge():
    chain, applied = build_multiband_eq_chain({"air": -2.5})
    lo = BAND_DEFINITIONS["air"][0]
    assert chain == f"highshelf=f={lo:.0f}:g=-2.50", chain
    assert applied[0]["shape"] == "highshelf"


def test_the_sub_band_is_still_built_as_a_peak():
    # Deliberately NOT a shelf: measured, the peak moved sub 73% of the ask and
    # a lowshelf at 45 Hz only 57%, while spilling +0.26 dB into mid and pres.
    chain, applied = build_multiband_eq_chain({"sub": -2.5})
    _lo, _hi, centre, q = BAND_DEFINITIONS["sub"]
    assert chain == f"equalizer=f={centre:.0f}:t=q:w={q:.2f}:g=-2.50", chain
    assert applied[0]["shape"] == "peak"


# ── the level / shape split ────────────────────────────────────────────────

def test_level_component_is_the_power_weighted_mean():
    # Two bands, one carrying 10x the power of the other.  The common part is
    # dominated by the loud one, which is the whole point: the overall level a
    # chain delivers is set by where the energy is, not by how many bands moved.
    weights = {"a": 10.0, "b": 1.0}
    assert level_component_db({"a": 2.0, "b": -2.0}, weights) == pytest.approx(
        (2.0 * 10.0 + -2.0 * 1.0) / 11.0
    )


def test_level_component_divides_by_the_whole_signal_not_the_asked_bands():
    # A residual on one band out of four is a SMALL part of the whole signal's
    # level, not all of it.  Dividing by the asked band's own weight returns
    # the full residual, which reads as "this is all level, there is nothing to
    # correct" -- measured, that made a lone presence ask converge at round 1
    # with the filter still on the raw ask and the band 1.22 dB short.
    weights = {"a": 1.0, "b": 1.0, "c": 1.0, "d": 1.0}
    one_band = level_component_db({"b": 2.0}, weights)
    assert one_band == pytest.approx(0.5)
    assert one_band < 2.0


def test_level_component_is_not_the_plain_mean():
    # The plain mean of +2 / -2 is zero.  A power-weighted mean is not, and
    # using the plain one would leave a level component in the step for the
    # loop to chase.
    weights = {"a": 10.0, "b": 1.0}
    assert abs(level_component_db({"a": 2.0, "b": -2.0}, weights)) > 1.0


def test_level_component_of_a_uniform_shift_is_the_shift():
    weights = {k: 3.0 for k in ("a", "b", "c")}
    assert level_component_db({k: 1.7 for k in weights}, weights) == (
        pytest.approx(1.7)
    )


def test_shape_residual_removes_the_level_component_from_every_band():
    solve = BandSolve(
        chain="x", asked={"a": 0.0, "b": 0.0},
        residual={"a": 1.0, "b": 2.0},
        level_component_db=0.5, measured=True,
    )
    assert solve.shape_residual == {"a": 0.5, "b": 1.5}
    assert solve.worst_shape_residual == pytest.approx(1.5)
    # And convergence is judged on the balance, not on the raw residual:
    # otherwise a track whose asks imply a level change can never converge.
    assert solve.worst_residual == pytest.approx(2.0)


def test_convergence_is_judged_on_shape_not_on_the_raw_residual():
    solve = BandSolve(
        chain="x", asked={"a": 0.0},
        residual={"a": 2.0}, level_component_db=2.0, measured=True,
    )
    assert solve.worst_residual == pytest.approx(2.0)
    assert solve.worst_residual > CONVERGED_DB
    assert solve.converged, (
        "the whole residual here is overall level, which the loudness stage "
        "delivers; judging on it would make the loop chase its own gain"
    )


def test_achieved_is_put_on_the_asks_footing_by_ADDING_the_level():
    # The sign here is the whole thing.  `shape_residual == residual - level`
    # and `residual == asked - achieved`, so the achieved value comparable to
    # its ask is `achieved + level`.  Subtracting instead moves every band the
    # wrong way by twice the level: measured, a solve whose balance matched its
    # asks to 0.12 dB printed as having missed every band by about 1.5 dB.
    solve = BandSolve(
        chain="x", asked={"mid": 2.0},
        achieved={"mid": 0.5, "air": -2.0},
        residual={"mid": 1.5}, level_component_db=1.5, measured=True,
    )
    assert solve.worst_shape_residual == pytest.approx(0.0)
    on_footing = solve.achieved["mid"] + solve.level_component_db
    assert on_footing == pytest.approx(solve.asked["mid"])
    # ...and drift, which describes the same measurement for unasked bands,
    # has to use the same sign.  -2.0 + 1.5 = -0.5, past the 0.3 dB at which
    # drift is worth reporting; with the sign flipped it would read -3.5.
    assert solve.drift == {"air": pytest.approx(-0.5)}


def test_an_unmeasured_solve_never_counts_as_converged():
    solve = BandSolve(chain="x", asked={"a": 0.0}, residual={}, measured=False)
    assert not solve.converged


# ── the probe ──────────────────────────────────────────────────────────────

@pytest.fixture(scope="module")
def pink(tmp_path_factory) -> str:
    """30 s of pink noise — band energy slopes inside every band, like music.

    White noise is flat and would hide the whole effect: a filter's band
    delivery depends on where the energy sits inside the band, and on flat
    noise it sits everywhere.  The first version of this fix probed with white
    noise and measured the style chain's air contribution as +1.3 dB when on
    the real track it was -0.11 dB -- opposite in sign.
    """
    path = tmp_path_factory.mktemp("bandsolve") / "pink30.wav"
    subprocess.run(
        [ffmpeg_bin(), "-y", "-f", "lavfi",
         "-i", "anoisesrc=color=pink:duration=30",
         "-ar", "44100", "-acodec", "pcm_s24le", "-ac", "2", str(path)],
        check=True, capture_output=True,
    )
    return str(path)


def test_probe_reports_balance_not_level(pink):
    # A chain that lifts everything equally changes no band's BALANCE.  Without
    # the offset subtraction this would read +4 dB in all five bands and the
    # loop would immediately start cutting to undo a gain change that is the
    # loudness stage's business.
    bands = measure_chain_bands(pink, "volume=4dB")
    assert bands, "the probe failed to measure a trivial chain"
    assert set(bands) == set(BAND_DEFINITIONS)
    for key, value in bands.items():
        assert abs(value) < 0.25, f"{key} read {value:+.2f} dB for pure gain"


def test_probe_sees_a_real_band_move(pink):
    bands = measure_chain_bands(pink, "highshelf=f=9000:g=-6.0")
    # Asserted as a SPREAD between bands, not as an absolute per band.  The
    # probe reports each band against the chain's own overall level change, so
    # cutting air drags that reference with it and every untouched band reads
    # slightly positive -- measured, low and sub both read +0.58 dB for a
    # filter that does not reach them.  A difference between two bands is free
    # of that common term, and "the shelf hit air and left the rest alone" is
    # exactly a statement about the difference.
    others = [v for k, v in bands.items() if k != "air"]
    assert bands["air"] < min(others) - 3.0, bands
    assert max(others) - min(others) < 1.0, (
        f"the shelf disturbed the other bands unevenly: {bands}"
    )


def test_probe_returns_empty_rather_than_zeroes_when_it_cannot_measure(pink):
    # "{}" and "every band moved 0 dB" must not be the same answer: the second
    # would tell the loop the chain does nothing and send the gains to the
    # ceiling.
    assert measure_chain_bands(pink, "") == {}
    assert measure_chain_bands("/nonexistent/file.wav", "volume=1dB") == {}


def test_probe_cleans_up_after_itself(pink):
    before = set(os.listdir("/tmp"))
    measure_chain_bands(pink, "volume=1dB")
    leaked = {d for d in set(os.listdir("/tmp")) - before
              if d.startswith("aimaster_bandsolve_")}
    assert not leaked, f"probe left {leaked} behind"


# ── the loop ───────────────────────────────────────────────────────────────

@pytest.fixture(scope="module")
def solved(pink) -> BandSolve:
    return solve_band_eq(pink, ASK, style_eq_chain=STYLE_CHAIN)


def test_the_loop_delivers_the_asked_balance(solved):
    assert solved.measured
    assert solved.converged, solved.report()
    assert solved.worst_shape_residual <= CONVERGED_DB, solved.report()


def test_the_loop_beats_applying_the_asks_as_one_filter_each(pink, solved):
    # This is the comparison the change is for.  The un-looped chain is exactly
    # what shipped: one filter per ask, chained ahead of the style's EQ.
    oneshot_chain, _ = build_multiband_eq_chain(ASK)
    combined = f"{oneshot_chain},{STYLE_CHAIN}"
    got = measure_chain_bands(pink, combined)
    assert got, "could not measure the un-looped chain"
    level = level_component_db(
        {k: ASK[k] - got.get(k, 0.0) for k in ASK},
        {k: 1.0 for k in ASK},
    )
    oneshot_worst = max(abs(ASK[k] - got.get(k, 0.0) - level) for k in ASK)
    assert solved.worst_shape_residual < oneshot_worst - 0.5, (
        f"loop {solved.worst_shape_residual:.2f} dB vs "
        f"one filter each {oneshot_worst:.2f} dB — the loop is not earning "
        "its renders"
    )


def test_extra_rounds_buy_nothing_and_are_not_taken(pink):
    # Three guards keep the gains from walking: the round cap, the stop when a
    # round fails to improve, and MAX_FILTER_DB.  Offered eight rounds, the
    # loop must take only what it uses and land in the same place as three.
    #
    # Measured, with a broken level component dividing by the asked bands'
    # power, rounds 4-8 left the worst band at 0.82 / 0.82 / 0.81 dB while
    # low's gain walked from -1.53 dB to +0.01 and mid's climbed to +7.45 on
    # its way to the 7.5 dB ceiling.  That is what this is holding shut.
    short = solve_band_eq(pink, ASK, style_eq_chain=STYLE_CHAIN, rounds=3)
    long = solve_band_eq(pink, ASK, style_eq_chain=STYLE_CHAIN, rounds=8)
    assert long.rounds <= SOLVER_ROUNDS, (
        f"ran {long.rounds} rounds when {SOLVER_ROUNDS} already converged"
    )
    assert long.gains == short.gains
    for key, gain in long.gains.items():
        assert abs(gain) < MAX_FILTER_DB, f"{key} reached the filter ceiling"


def test_the_loop_refuses_a_round_that_does_not_improve(pink, monkeypatch):
    # The no-improvement stop is one of the three guards, so it gets its own
    # test rather than being inferred from a loop that happens to converge.
    # A probe that reports the same thing every round means every correction
    # after the first is wasted.
    import app.mastering.band_match_solver as solver

    frozen = {k: 0.0 for k in BAND_DEFINITIONS}
    monkeypatch.setattr(solver, "measure_chain_bands", lambda *a, **k: frozen)
    solve = solver.solve_band_eq(
        pink, ASK, style_eq_chain=STYLE_CHAIN, rounds=8,
    )
    assert solve.measured
    assert solve.rounds == 1, (
        f"took {solve.rounds} rounds against a probe whose answer never "
        "changed; every round after the first corrects by the same step"
    )
    assert "did not improve" in solve.reason
    assert solve.gains == ASK, (
        "the chain it kept must be the one it measured, not a stepped-on "
        "version it never checked"
    )


def test_one_round_is_the_un_looped_behaviour_and_is_worse(pink, solved):
    first = solve_band_eq(pink, ASK, style_eq_chain=STYLE_CHAIN, rounds=1)
    assert first.rounds == 1
    assert first.gains == ASK, (
        "round 1 must apply the asks unchanged — it is the before picture"
    )
    assert first.worst_shape_residual > solved.worst_shape_residual


def test_the_presence_limit_binds_the_band_not_the_filter(pink):
    # The limit has to be big enough that the filter must be driven PAST it to
    # reach it.  With a 0.5 dB limit the first round already lands inside
    # tolerance and the loop stops with the filter still at 0.5 -- which tests
    # nothing about the clamp.
    limit = 2.0
    solve = solve_band_eq(
        pink, {"pres": 3.0}, style_eq_chain=STYLE_CHAIN,
        presence_boost_limit=limit,
    )
    assert solve.asked["pres"] == pytest.approx(limit), (
        "the limit is a promise about the band, so it belongs on the ask"
    )
    achieved = solve.achieved.get("pres", 0.0) + solve.level_component_db
    assert achieved <= limit + CONVERGED_DB, (
        f"presence reached {achieved:+.2f} dB against a {limit} dB limit"
    )
    # ...and the FILTER was allowed past the limit to get there, which is the
    # half that was missing: clamping the filter at the band number is how
    # presence ended up delivering 81% of a cap that read as not binding.
    assert solve.gains["pres"] > limit, solve.report()


def test_a_filter_at_the_ceiling_is_reported_not_swallowed(pink):
    # An ask no filter can reach: the loop must say the ceiling bound it.
    solve = solve_band_eq(
        pink, {"air": -2.0}, style_eq_chain=STYLE_CHAIN,
        rounds=SOLVER_ROUNDS,
    )
    assert solve.measured
    if abs(solve.gains.get("air", 0.0)) >= MAX_FILTER_DB:
        assert "air" in solve.clamped_bands
    else:
        assert "air" not in solve.clamped_bands


def test_unasked_bands_that_got_pulled_are_reported(pink):
    solve = solve_band_eq(pink, ASK, style_eq_chain=STYLE_CHAIN)
    for key in solve.drift:
        assert key not in solve.asked
        assert abs(solve.drift[key]) >= 0.3
    assert set(solve.report()["drift"]) == set(solve.drift)


def test_nothing_asked_is_not_an_error(pink):
    solve = solve_band_eq(pink, {})
    assert solve.chain == ""
    assert not solve.measured
    assert solve.reason


def test_bands_that_are_not_bands_are_dropped(pink):
    solve = solve_band_eq(pink, {"not_a_band": 3.0})
    assert solve.chain == ""
    assert "not_a_band" not in solve.asked


def test_it_falls_back_to_the_un_looped_chain_when_it_cannot_measure(
    pink, monkeypatch
):
    import app.mastering.band_match_solver as solver

    monkeypatch.setattr(solver, "measure_chain_bands", lambda *a, **k: {})
    solve = solver.solve_band_eq(pink, ASK, style_eq_chain=STYLE_CHAIN)
    expected, _ = build_multiband_eq_chain(ASK)
    assert solve.chain == expected, (
        "with no measurement the asks must still be applied — a master that "
        "silently drops its band shaping is worse than an uncorrected one"
    )
    assert solve.measured is False
    assert not solve.converged
    assert "could not measure" in solve.reason


def test_a_probe_that_dies_mid_loop_keeps_the_best_chain_so_far(
    pink, monkeypatch
):
    import app.mastering.band_match_solver as solver

    real = solver.measure_chain_bands
    calls = {"n": 0}

    def flaky(*args, **kwargs):
        calls["n"] += 1
        return real(*args, **kwargs) if calls["n"] == 1 else {}

    monkeypatch.setattr(solver, "measure_chain_bands", flaky)
    solve = solver.solve_band_eq(pink, ASK, style_eq_chain=STYLE_CHAIN)
    assert solve.measured is True, "round 1 did measure; that is not nothing"
    assert solve.rounds == 1
    assert "stopped measuring" in solve.reason


def test_describe_names_the_level_it_is_not_delivering(solved):
    line = describe(solved)
    assert "band-solve" in line
    for key in ASK:
        assert key in line
    if abs(solved.level_component_db) >= 0.1:
        assert "loudness stage" in line


def test_describe_says_so_when_nothing_was_measured():
    solve = BandSolve(chain="x", measured=False, reason="probe refused")
    assert "not measured" in describe(solve)
    assert "probe refused" in describe(solve)


# ── the default path ───────────────────────────────────────────────────────

def test_the_default_master_path_actually_runs_the_loop(pink, monkeypatch):
    """The band work previously lived on a method the app never called.

    `master_with_reference` is not reachable from the app at all -- the engine
    only ever handles `analyze`, `master`, `qc_check` and `env_info` -- so a
    whole release of band re-anchoring changed nothing a user heard.  This
    asserts the loop is on the path `master` takes, with the style's own EQ
    handed to it, because a solver that never sees the style chain is back to
    the modelled version's blind spot.
    """
    import app.mastering.mastering as mastering_mod
    import app.mastering.pipeline as pipeline_mod

    # EVERY call, not the last one: the solver is used twice on this path now.
    # The band matcher solves over the SOURCE, and `band_verify` solves its
    # correction over the FINISHED MASTER.  Keeping only the last call made
    # this assert the master's path and fail.
    calls: list[dict] = []
    real = pipeline_mod.solve_band_eq

    def spy(input_path, asked, **kwargs):
        solve = real(input_path, asked, **kwargs)
        calls.append({
            "input_path": input_path,
            "asked": dict(asked),
            "style_eq_chain": kwargs.get("style_eq_chain"),
            "presence_boost_limit": kwargs.get("presence_boost_limit"),
            "solved_chain": solve.chain,
        })
        return solve

    monkeypatch.setattr(pipeline_mod, "solve_band_eq", spy)
    seen: dict = {}

    # Calling the solver is not the same as using its answer.  Deleting the two
    # lines that install `solve.chain` left all 31 other tests green -- the
    # same "it ran and changed nothing" shape as the band work that lived on a
    # method the app never called.  So the chain is caught where it reaches the
    # renderer: loudnorm pass 1 is handed the real pre-filter.
    real_pass1 = pipeline_mod.loudnorm_pass1

    def pass1_spy(*args, **kwargs):
        # pass 1 is also called WITHOUT a pre-filter, to measure the raw input.
        # Only the call that carries one is the rendered chain.
        pre = kwargs.get("pre_filter", args[4] if len(args) > 4 else "")
        if pre:
            seen.setdefault("pre_filters", []).append(pre)
        return real_pass1(*args, **kwargs)

    monkeypatch.setattr(pipeline_mod, "loudnorm_pass1", pass1_spy)
    out = str(pink).replace(".wav", "-mastered.wav")
    mastering_mod.master_file(
        {"input_path": pink, "output_path": out, "style": "balanced",
         "target_lufs": -12.0, "bit_depth": 24},
        "reachability", lambda *a: None,
    )
    assert calls, "master did not reach the band solver"
    first = calls[0]
    assert first["input_path"] == pink, (
        "the loop must measure over the real input; measuring over anything "
        "else is how the white-noise version got air's sign wrong"
    )
    assert first["asked"], "the solver was called with no asks"
    assert first["style_eq_chain"], (
        "the style's own EQ was not handed over, so the loop cannot see the "
        "chain it is being cancelled by"
    )
    assert first["solved_chain"], "the solver returned no chain to apply"
    # Any later call is band_verify correcting the finished master, and it must
    # be measuring THAT file rather than the source -- correcting a master
    # against a measurement of its own input would chase the wrong residual.
    for later in calls[1:]:
        assert later["input_path"] != pink, (
            "the correction solved over the source, not the master it is "
            "correcting"
        )
        assert later["style_eq_chain"] == "", (
            "the correction was handed a style EQ chain; the style's EQ is "
            "already baked into the master it is correcting"
        )
    seen["solved_chain"] = first["solved_chain"]
    rendered = seen.get("pre_filters") or []
    assert rendered, "loudnorm pass 1 never ran, so nothing was rendered"
    assert any(seen["solved_chain"] in pf for pf in rendered), (
        "the solved chain never reached the renderer:\n"
        f"  solved:   {seen['solved_chain']}\n"
        f"  rendered: {rendered}"
    )
