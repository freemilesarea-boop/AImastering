/**
 * tp-ceiling-selftest — how much true-peak headroom a loud master needs.
 *
 * Spotify documents three sentences; the app implemented the first two:
 *
 *     target -14 LUFS integrated          ... honoured
 *     keep below -1 dBTP                  ... honoured
 *     if LOUDER than -14, keep below -2dB ... nothing read this
 *
 * So the app shipped `kpop_loud` at -9 LUFS with a -0.8 dBTP ceiling: five
 * loudness units past the normalisation target, with LESS headroom than the
 * baseline Spotify asks of a quiet master, delivered as lossy audio.  The
 * cases below are the shipped style table, arithmetic included, because the
 * +1 LU Strong bump landed AFTER the ceiling was chosen and pushed Balanced
 * over the line too.
 *
 * THEN THE SPEC LOST AN ARGUMENT WITH A MEASUREMENT.  100 lossless Billboard
 * Hot 100 masters put the market at p50 +0.30 dBTP (p10 -0.06, p90 +0.96): the
 * median chart record is over zero, through the same codecs the -2.0 figure
 * protects against.  Holding -9 LUFS under -2.0 instead of -0.8 costs 1.2 dB
 * of extra limiting (PLR 8.2 -> 7.0), so `kpop_loud` — the one style whose
 * promise IS the loudness — is waived.  The rule stays the default for
 * everything else, and the waiver is tested here as carefully as the rule,
 * because an exception nobody tests is just a hole.
 *
 * Deliberately broken to confirm these fail rather than decorate — run, not
 * estimated: flipping `tpCeilingFor`'s comparison from `>` to `<` fails 11 of
 * 17, replacing the whole derivation with `return TP_CEILING_DBTP` fails 10,
 * and emptying `TP_CEILING_WAIVED_STYLES` fails 3.  All restore to 17/17.
 *
 * That last number is the one worth reading.  Three is how much of this file
 * is about the exception, and it is small on purpose: the waiver is four lines
 * of behaviour, and the other fourteen checks are the rule it is an exception
 * to.  If a later change makes the waiver load-bearing in more than three
 * places, it has stopped being an exception.
 */
import {
  NORMALISATION_TARGET_LUFS,
  TP_CEILING_DBTP,
  TP_CEILING_HOT_DBTP,
  TP_CEILING_WAIVED_STYLES,
  tpCeilingFor,
  isTpCeilingWaived,
  applyTpCeiling,
  describeTpCeiling,
  describeTpWaiver,
} from '@aimaster/shared-types';

interface T { name: string; pass: boolean; detail: string }
const results: T[] = [];
function check(name: string, fn: () => void): void {
  try { fn(); results.push({ name, pass: true, detail: '' }); }
  catch (e) { results.push({ name, pass: false, detail: e instanceof Error ? e.message : String(e) }); }
}
function assert(cond: unknown, detail: string): void { if (!cond) throw new Error(detail); }

// ── the boundary, which is exclusive because the sentence says "louder than"
check('exactly the normalisation target is not hot', () => {
  assert(tpCeilingFor(-14) === TP_CEILING_DBTP,
    `-14 LUFS got ${tpCeilingFor(-14)}, expected ${TP_CEILING_DBTP}`);
});

check('a tenth of a LU over the target is hot', () => {
  assert(tpCeilingFor(-13.9) === TP_CEILING_HOT_DBTP,
    `-13.9 LUFS got ${tpCeilingFor(-13.9)}, expected ${TP_CEILING_HOT_DBTP}`);
});

check('quieter than the target keeps the baseline ceiling', () => {
  assert(tpCeilingFor(-16) === TP_CEILING_DBTP, 'Apple -16 LUFS should not be tightened');
  assert(tpCeilingFor(-23) === TP_CEILING_DBTP, 'EBU -23 LUFS should not be tightened');
});

check('an unreadable target takes the strict ceiling, not the loose one', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert(tpCeilingFor(bad) === TP_CEILING_HOT_DBTP,
      `${String(bad)} got ${tpCeilingFor(bad)} — an unknown target must not buy headroom`);
  }
});

// ── the shipped style table, with ChooseView's own arithmetic ───────────────
//
// Standard, then Strong (+1 LU for every style except kpop_loud).
const STYLES: Array<{ name: string; lufs: number; shippedTp: number; strongBump: boolean }> = [
  { name: 'kpop_loud', lufs: -9,  shippedTp: -0.8, strongBump: false },
  { name: 'loud',      lufs: -10, shippedTp: -1.0, strongBump: true },
  { name: 'balanced/Spotify', lufs: -14, shippedTp: -1.0, strongBump: true },
  { name: 'balanced/Apple',   lufs: -16, shippedTp: -1.0, strongBump: true },
];

// Deliberately called WITHOUT a style, so this checks the rule rather than
// what any one style ends up with.  In production `kpop_loud` is waived and
// keeps its -0.8; that is tested separately, at the bottom.
check('every hot style in the shipped table needed a stricter ceiling', () => {
  const hot = STYLES.filter((s) => s.lufs > NORMALISATION_TARGET_LUFS);
  assert(hot.length === 2, `expected kpop_loud and loud to be hot, got ${hot.length}`);
  for (const s of hot) {
    const d = applyTpCeiling(s.shippedTp, s.lufs);
    assert(d.tp === TP_CEILING_HOT_DBTP, `${s.name} ended at ${d.tp}`);
    assert(d.tightenedFrom === s.shippedTp,
      `${s.name} did not report what it changed (${String(d.tightenedFrom)})`);
  }
});

check('the Strong bump pushes Balanced over the line', () => {
  const b = STYLES.find((s) => s.name === 'balanced/Spotify')!;
  // Standard: on the line, untouched.
  const std = applyTpCeiling(b.shippedTp, b.lufs);
  assert(std.tp === TP_CEILING_DBTP && std.tightenedFrom === null,
    'Balanced at -14 should keep -1.0');
  // Strong: +1 LU -> -13, which is hot.  This is the case the old code missed,
  // because it picked the ceiling before adding the bump.
  const strong = applyTpCeiling(b.shippedTp, b.lufs + 1);
  assert(strong.tp === TP_CEILING_HOT_DBTP,
    `Balanced+Strong (-13 LUFS) got ${strong.tp}, expected ${TP_CEILING_HOT_DBTP}`);
  assert(strong.tightenedFrom === -1.0, 'Balanced+Strong did not report the change');
});

check('Apple stays untouched even with the Strong bump', () => {
  const a = STYLES.find((s) => s.name === 'balanced/Apple')!;
  const strong = applyTpCeiling(a.shippedTp, a.lufs + 1);  // -15 LUFS
  assert(strong.tp === TP_CEILING_DBTP && strong.tightenedFrom === null,
    'a -15 LUFS master must not be tightened');
});

// ── clamping direction ──────────────────────────────────────────────────────
check('a stricter request is kept, not loosened to the ceiling', () => {
  const d = applyTpCeiling(-3.0, -9);
  assert(d.tp === -3.0, `asked for -3.0, got ${d.tp} — the rule loosened it`);
  assert(d.tightenedFrom === null, 'nothing was tightened, so nothing should be reported');
  assert(d.ceiling === TP_CEILING_HOT_DBTP, 'the ceiling should still be reported');
});

check('an already-compliant request is left alone', () => {
  const d = applyTpCeiling(-1.0, -14);
  assert(d.tp === -1.0 && d.tightenedFrom === null, 'a compliant value was altered');
});

check('an unreadable request falls back to the ceiling', () => {
  const d = applyTpCeiling(NaN, -14);
  assert(d.tp === TP_CEILING_DBTP, `NaN request gave ${d.tp}`);
});

// ── the part that makes it visible ──────────────────────────────────────────
check('a tightening is describable and a no-op is silent', () => {
  assert(describeTpCeiling(applyTpCeiling(-1.0, -14)) === null,
    'an untouched ceiling produced a message');
  const msg = describeTpCeiling(applyTpCeiling(-0.8, -9));
  assert(typeof msg === 'string' && msg.includes('-0.8') && msg.includes('-2.0'),
    `the message does not name both values: ${String(msg)}`);
});

check('the hot ceiling really is stricter than the baseline', () => {
  assert(TP_CEILING_HOT_DBTP < TP_CEILING_DBTP,
    'the hot ceiling must be the lower (safer) number — dBTP is negative-is-safer');
});

// ── the waiver ──────────────────────────────────────────────────────────────
//
// Every check above calls `applyTpCeiling` with no style, which is the
// no-waiver path, so they keep testing the rule itself.  These test the hole
// that was deliberately cut in it.

check('the waived style keeps the ceiling the rule would have taken away', () => {
  const d = applyTpCeiling(-0.8, -9, 'kpop_loud');
  assert(d.tp === -0.8, `kpop_loud ended at ${d.tp}, expected the shipped -0.8`);
  assert(d.waivedCeiling === TP_CEILING_HOT_DBTP,
    `the waived ceiling was not reported (${String(d.waivedCeiling)})`);
  assert(d.tightenedFrom === null,
    'a waived decision must not also claim it tightened something');
});

check('the waiver is one style, not the loud ones generally', () => {
  // `loud` at -10 LUFS is hot too and is NOT waived.  If this ever passes,
  // the waiver has spread past the style it was argued for.
  const d = applyTpCeiling(-1.0, -10, 'loud');
  assert(d.tp === TP_CEILING_HOT_DBTP, `loud ended at ${d.tp} — it is not waived`);
  assert(d.tightenedFrom === -1.0, 'loud should report a tightening');
  assert(d.waivedCeiling === null, 'loud is not in the waiver list');
  assert(TP_CEILING_WAIVED_STYLES.length === 1,
    `${TP_CEILING_WAIVED_STYLES.length} styles are waived — the list grew without an argument`);
});

check('a forgotten style argument gets the SAFE answer, not the loose one', () => {
  // This is the direction that matters: `process-audio-file-rust.ts` clamps
  // again after the renderer, and a call site that does not thread the style
  // through must produce a compliant master rather than a waived one.
  for (const missing of [undefined, null, '']) {
    const d = applyTpCeiling(-0.8, -9, missing);
    assert(d.tp === TP_CEILING_HOT_DBTP,
      `style ${JSON.stringify(missing)} produced ${d.tp} — a missing style bought headroom`);
    assert(d.waivedCeiling === null, 'nothing was waived, so nothing should be reported');
  }
  assert(!isTpCeilingWaived('KPOP_LOUD'), 'the waiver must not match case-insensitively');
  assert(!isTpCeilingWaived('kpop_loud_v2'), 'the waiver must not match by prefix');
});

check('a waiver is describable, and the two messages never both fire', () => {
  const waived = applyTpCeiling(-0.8, -9, 'kpop_loud');
  assert(describeTpCeiling(waived) === null,
    'a waived decision produced a tightening message');
  const msg = describeTpWaiver(waived);
  assert(typeof msg === 'string' && msg.includes('-0.8') && msg.includes('-2.0'),
    `the waiver message does not name both values: ${String(msg)}`);

  // And the other way round: a tightened decision has no waiver message.
  const tightened = applyTpCeiling(-0.8, -9);
  assert(describeTpWaiver(tightened) === null,
    'a tightened decision produced a waiver message');

  // A compliant decision is silent either way.
  const quiet = applyTpCeiling(-1.0, -14, 'kpop_loud');
  assert(describeTpCeiling(quiet) === null && describeTpWaiver(quiet) === null,
    'a decision that changed nothing produced a message');
});

check('the waiver cannot loosen a ceiling the caller never asked for', () => {
  // Waived or not, -3.0 means -3.0.  The waiver declines to TIGHTEN; it must
  // never raise a value toward the ceiling.
  const d = applyTpCeiling(-3.0, -9, 'kpop_loud');
  assert(d.tp === -3.0, `asked for -3.0 on a waived style, got ${d.tp}`);
  assert(d.waivedCeiling === null, 'nothing needed waiving — the request was already stricter');
});

console.log('');
for (const r of results) console.log(`[${r.pass ? 'PASS' : 'FAIL'}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
const bad = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - bad}/${results.length} passed${bad ? `, ${bad} FAILED` : ''}`);
if (bad) process.exit(1);
