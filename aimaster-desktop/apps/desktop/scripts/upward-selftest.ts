/**
 * upward-selftest — the compressor that pushes the other way.
 *
 * Every other dynamics device in this app pushes DOWN.  `comp`, `mbcomp` and
 * `limiter` all start their ratio at 1:1, `gate` and `dyneq` only cut, and
 * nothing at all lifts what is quiet.  This one does, which puts it in a part
 * of the level range nothing else here had to work in — −20 to −60 dBFS —
 * and that turned out to be where the shared machinery was broken.
 *
 * So these checks are in two halves.  The first half is the DETECTOR, which
 * everything downstream rests on and which nothing was watching:
 *
 *   · the rectifier answers the same thing at −80 dBFS as at −60      (it did)
 *   · a detector's attack and release are one control                 (they were)
 *   · a knob marked 30 ms takes 30 ms                                 (it took 101)
 *
 * The second half is the device: that its transfer curve is the curve it
 * advertises, that its defaults do nothing, and that both of the things that
 * stop it eating a noise floor — the depth ceiling and the floor — actually
 * stop it.
 *
 * Run via:  pnpm --filter @aimaster/desktop test:upward
 */

import { existsSync, readFileSync } from 'node:fs';

import { OfflineAudioContext } from './lib/offline-audio-context.js';
(globalThis as unknown as { OfflineAudioContext: unknown }).OfflineAudioContext = OfflineAudioContext;
// The detector's worklet path asks for the global the browser has and Node
// does not.  Installed here rather than inside the engine, because the engine
// checking for a global it then has to be handed is how a capability check
// turns into a lie.
import { AudioWorkletNode as NodeAudioWorkletNode } from 'node-web-audio-api';
(globalThis as unknown as { AudioWorkletNode: unknown }).AudioWorkletNode =
  NodeAudioWorkletNode;

import {
  DETECTOR_MIN_MS, DETECTOR_POLES, DETECTOR_SETTLE,
  absShaper, detectorLag, detectorTau, ensureDetectorWorklet, envelopeFollower,
  smoother,
} from '../src/renderer/daw/engine/plugin-kit.js';
import { findPlugin } from '../src/renderer/daw/engine/plugins.js';
import { PLUGIN_PRESETS } from '../src/renderer/daw/engine/plugin-presets.js';
import {
  UPWARD_CURVE_POINTS, UPWARD_KNEE_DB, upwardCurve, upwardGainDb, upwardOutputDb,
  upwardPeakGainDb,
} from '../src/renderer/daw/engine/upward.js';
import { detectorFor, readCurve } from '../src/renderer/daw/model/plugin-shapes.js';

interface T { name: string; pass: boolean; detail: string }
const results: T[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); results.push({ name, pass: true, detail: '' }); }
  catch (e) { results.push({ name, pass: false, detail: e instanceof Error ? e.message : String(e) }); }
}
function assert(c: unknown, m: string): void { if (!c) throw new Error(m); }
function close(a: number, b: number, tol: number, m: string): void {
  if (!(Math.abs(a - b) <= tol)) throw new Error(`${m} — got ${a.toFixed(3)}, want ${b.toFixed(3)} ±${tol}`);
}

const SR = 48_000;

/**
 * How far the worklet detector may differ from the node one.
 *
 * SET FROM THE MEASUREMENT, not from an argument about it.  The expectation
 * was that the 32,769-point curve the node version reads |a − b| from would
 * interpolate its way to a visible difference, so this started at 1e-3; the
 * two actually agree to 1.2e-7 and 6.0e-8, which is float32's own epsilon.  A
 * tolerance of 1e-3 would have let a real disagreement through — it let the
 * first draft's factor-of-two error through in rehearsal — so it is 1e-6,
 * which is above what was measured and far below anything audible.
 */
const WORKLET_TOLERANCE = 1e-6;
const desc = findPlugin('upward')!;
const defaults = (): Record<string, number> => {
  const q: Record<string, number> = {};
  for (const d of desc.params) q[d.id] = d.default;
  return q;
};

/** A steady tone through a detector, read once it has settled. */
async function detectorLevel(
  levelDb: number, build: (ctx: OfflineAudioContext, from: AudioNode) => AudioNode,
): Promise<number> {
  const ctx = new OfflineAudioContext(1, SR * 4, SR);
  const osc = ctx.createOscillator();
  osc.frequency.value = 220;
  const amp = ctx.createGain();
  amp.gain.value = Math.pow(10, levelDb / 20);
  osc.connect(amp);
  build(ctx, amp as unknown as AudioNode).connect(ctx.destination);
  osc.start(0);
  const out = (await ctx.startRendering()).getChannelData(0);
  let sum = 0;
  const a = Math.round(SR * 3.4), b = Math.round(SR * 3.9);
  for (let i = a; i < b; i++) sum += out[i]!;
  return 20 * Math.log10(Math.abs(sum / (b - a)));
}

/** A steady tone through the whole device, as decibels out. */
async function through(levelDb: number, over: Record<string, number>): Promise<number> {
  const ctx = new OfflineAudioContext(1, SR * 4, SR);
  const inst = desc.create(ctx as unknown as BaseAudioContext, { ...defaults(), ...over });
  const osc = ctx.createOscillator();
  osc.frequency.value = 220;
  const amp = ctx.createGain();
  amp.gain.value = Math.pow(10, levelDb / 20);
  osc.connect(amp).connect(inst.input);
  inst.output.connect(ctx.destination);
  osc.start(0);
  const out = (await ctx.startRendering()).getChannelData(0);
  let sum = 0;
  const a = Math.round(SR * 3.4), b = Math.round(SR * 3.9);
  for (let i = a; i < b; i++) sum += out[i]! * out[i]!;
  return 20 * Math.log10(Math.sqrt(sum / (b - a)) * Math.SQRT2);
}

async function main(): Promise<void> {
  // ── The detector ──────────────────────────────────────────────────────────

  await check('the rectifier can still tell quiet from quieter', async () => {
    // It could not.  `absShaper` held |x| at 1024 points, which is an EVEN
    // count, so there is no point at x = 0 — the two either side both hold
    // 9.77e-4 and a WaveShaper interpolates a flat line between them.  Every
    // detector in this app therefore reported −60.2 dBFS for anything
    // quieter than −60.2 dBFS, which is most of where an upward compressor
    // lives.  Measured before the fix: −60, −70 and −80 dBFS all read −60.2.
    const read = async (db: number): Promise<number> => detectorLevel(db, (ctx, from) => {
      const rect = absShaper(ctx as unknown as BaseAudioContext);
      const env = smoother(ctx as unknown as BaseAudioContext, 40);
      from.connect(rect).connect(env.input);
      return env.output;
    });
    // A rectified sine averages to 2A/π, and `smoother` multiplies that back
    // by π/2 — so a sine comes out reading its own amplitude, which is what a
    // threshold marked in decibels needs.  What is checked here is that it
    // does so at EVERY level: the defect was a floor, not an offset.
    for (const db of [-40, -60, -70, -80]) {
      close(await read(db), db, 0.1, `a ${db} dBFS tone reads its own level`);
    }
    const quiet = await read(-80), less = await read(-70);
    close(less - quiet, 10, 0.1, 'ten decibels apart stay ten decibels apart');
  });

  await check('the rectifier is exact, not merely finer', () => {
    // |x| is piecewise linear, so a curve with a point AT zero reproduces it
    // exactly at every level — there is no resolution left to buy.  The odd
    // count is the whole mechanism, so it is what gets asserted.
    const ctx = new OfflineAudioContext(1, 128, SR);
    for (const asked of [1024, 1025, 32_768]) {
      const shaper = absShaper(ctx as unknown as BaseAudioContext, asked);
      const curve = shaper.curve!;
      assert(curve.length % 2 === 1, `${asked} points came back even (${curve.length})`);
      const middle = curve[(curve.length - 1) / 2]!;
      assert(middle === 0, `the point at zero holds ${middle}, not 0`);
      for (const x of [1e-6, 1e-4, 0.01, 0.5, -0.3]) {
        close(readCurve(curve, x), Math.abs(x), 1e-7, `|${x}|`);
      }
    }
  });

  await check('attack and release are two controls, not one', async () => {
    // `smoother` has one time constant, and the two devices that advertise
    // both knobs hand them both to it — so whichever was touched last is the
    // only one doing anything.  A maximum of two smoothers gives both:
    // rising, the fast one is on top; falling, the slow one is.
    const step = async (attackMs: number, releaseMs: number): Promise<{ rise: number; fall: number }> => {
      const ctx = new OfflineAudioContext(1, SR * 4, SR);
      const buffer = ctx.createBuffer(1, SR * 4, SR);
      const d = buffer.getChannelData(0);
      for (let i = 0; i < d.length; i++) {
        const t = i / SR;
        d[i] = t >= 1 && t < 2.5 ? 1 : 0.01;
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const env = envelopeFollower(ctx as unknown as BaseAudioContext, attackMs, releaseMs);
      src.connect(env.input);
      env.output.connect(ctx.destination);
      src.start(0);
      const out = (await ctx.startRendering()).getChannelData(0);
      const at = (t: number): number => out[Math.round(t * SR)]!;
      const find = (fromSec: number, target: number, up: boolean): number => {
        for (let i = Math.round(fromSec * SR); i < out.length; i++) {
          if (up ? out[i]! >= target : out[i]! <= target) return (i / SR - fromSec) * 1000;
        }
        return Number.NaN;
      };
      const low = at(0.99), high = at(2.49), rest = at(3.99);
      return {
        rise: find(1, low + 0.632 * (high - low), true),
        fall: find(2.5, high - 0.632 * (high - rest), false),
      };
    };
    for (const [a, r] of [[10, 400], [100, 150]] as const) {
      const got = await step(a, r);
      // 12% because a step's 63.2% point is read off a rendered buffer at one
      // sample's resolution and the two poles are not quite a single
      // exponential; the point is that the two numbers are DIFFERENT and each
      // follows its own knob.
      close(got.rise, a, a * 0.12, `attack ${a} ms`);
      close(got.fall, r, r * 0.12, `release ${r} ms`);
    }
    const fastUp = await step(10, 400), slowUp = await step(100, 400);
    assert(slowUp.rise > fastUp.rise * 3,
      `moving attack from 10 to 100 ms moved the rise from ${fastUp.rise.toFixed(0)} to `
      + `${slowUp.rise.toFixed(0)} ms — the knob is not connected`);
    assert(Math.abs(slowUp.fall - fastUp.fall) < fastUp.fall * 0.25,
      'moving the attack moved the release too — they are still one control');
  });

  await check('a knob marked in milliseconds takes that many milliseconds', async () => {
    // Two lags reach 63.2% at 2.1456 τ rather than at τ, so a detector built
    // from two has to be given a τ that much shorter or its panel lies.  The
    // rest of this app's detectors are built on `timeConstantToHz`, which
    // does not do this, and are 3.379× slower than they say.
    const settle = async (ms: number): Promise<number> => {
      const n = Math.round(SR * Math.max(4, (ms / 1000) * 8));
      const ctx = new OfflineAudioContext(1, n, SR);
      const buffer = ctx.createBuffer(1, n, SR);
      buffer.getChannelData(0).fill(1);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const lag = detectorLag(ctx as unknown as BaseAudioContext, ms);
      src.connect(lag.input);
      lag.output.connect(ctx.destination);
      src.start(0);
      const out = (await ctx.startRendering()).getChannelData(0);
      for (let i = 0; i < n; i++) if (out[i]! >= 0.632) return (i / SR) * 1000;
      return Number.NaN;
    };
    // 1%, which is what a cascade of discrete one-poles lands within: the
    // 63.2% point of the continuous-time cascade is not exactly the 63.2%
    // point of its sampled version.
    for (const ms of [10, 40, 400, 1500]) {
      close(await settle(ms), ms, Math.max(0.05, ms * 0.01), `a ${ms} ms lag`);
    }
    // And it says no rather than pretending, below the ripple ceiling.
    close(await settle(1), DETECTOR_MIN_MS, 0.1,
      'a time under the ceiling comes back as the ceiling');
    // Not a written-down number any more: it is solved from the pole count,
    // so the two cannot drift apart.  Six poles come to 6.507.
    close(DETECTOR_SETTLE, 6.507, 0.005, `${DETECTOR_POLES} poles settle at`);
  });

  await check('the lag passes DC untouched at every speed it offers', async () => {
    // The reason this device's detector is an IIR filter and not a biquad.
    // Measured in the browser, ONE lowpass biquad's DC gain: ×18.49 at
    // 1.34 Hz, ×12.66 at 1 Hz, ×5.49 at 0.5 Hz — and a 400 ms release asks
    // for 1.34 Hz.  A detector that multiplies DC by eighteen is not a
    // detector.
    for (const ms of [10, 40, 400, 1500]) {
      const n = Math.round(SR * Math.max(4, (ms / 1000) * 10));
      const ctx = new OfflineAudioContext(1, n, SR);
      const buffer = ctx.createBuffer(1, n, SR);
      buffer.getChannelData(0).fill(0.25);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const lag = detectorLag(ctx as unknown as BaseAudioContext, ms);
      src.connect(lag.input);
      lag.output.connect(ctx.destination);
      src.start(0);
      const out = (await ctx.startRendering()).getChannelData(0);
      close(out[n - 1]! / 0.25, 1, 0.002, `a ${ms} ms lag's DC gain`);
    }
  });

  await check('the detector is built the way that survives the browser', () => {
    // This one is a structural check and it is deliberate, because the
    // behavioural check cannot be written here.  Putting a `BiquadFilterNode`
    // back in `detectorLag` and running this whole suite passes: the offline
    // renderer computes biquad coefficients in wide enough arithmetic that
    // the failure never appears.  In the browser the same filter at 1.34 Hz
    // has a DC gain of ×18.49, and a 400 ms release asks for 1.34 Hz.
    //
    // So what is held here is the CONSTRUCTION that avoids it — coefficients
    // computed in this file and handed over, rather than a corner frequency
    // handed to somebody else's cosine.
    const ctx = new OfflineAudioContext(1, 128, SR);
    const lag = detectorLag(ctx as unknown as BaseAudioContext, 400);
    const kind = lag.input.constructor.name;
    assert(/IIRFilter/.test(kind),
      `the detector is a ${kind} — a filter that derives its own coefficients `
      + 'from a corner cannot hold a detector\'s corner in the browser');

    // And it cannot overshoot, which is the other half of why it is built
    // this way.  A Butterworth cascade's poles are complex and its step
    // response overshoots by about 11% — fine in a filter, ruinous in an
    // envelope, because 11% of a fall from 1 to 0.01 takes it NEGATIVE.  It
    // then climbs back through a gate's ramp from underneath and re-opens the
    // gate on a signal that has already stopped.  Identical real poles cannot
    // do that at any count.
    assert(DETECTOR_POLES >= 4, `${DETECTOR_POLES} poles is not enough to reject the ripple`);
  });

  await check('pairing the poles into fewer nodes did not change the filter', async () => {
    // `detectorLag` holds six poles in three two-pole nodes rather than six
    // one-pole nodes, because the node count was the single most expensive
    // thing in the engine: six one-poles measured 58.1 ms per 4 s of audio in
    // Chromium 120, three two-poles 35.8 ms, and eight of the ten dearest
    // devices build one or two of these.
    //
    // The whole claim is that they are THE SAME FILTER.  So the reference
    // here is a one-pole cascade built in this file, from the same pole, with
    // no reference to how the engine chooses to group them.
    //
    // This one IS behavioural, unlike the construction check above it, and it
    // took a measurement to find that out.  The worry was that this renderer
    // computes in wider arithmetic than Chromium — which is exactly what hides
    // the biquad failure that check exists for — and so would pass at any
    // section size.  It does not.  Asked for three poles per node it reports
    // 3.72e-04 at a 1000 ms release, where Chromium measured 3.2e-04; asked
    // for six it reports 1.88e-04 at 9 ms against Chromium's 1.8e-04.  The two
    // renderers agree, so the ceiling of two needs no structural check to hold
    // it up: this one fires on three and on six, at the setting where each
    // gives out.
    const stepThrough = async (
      ms: number, wire: (ctx: OfflineAudioContext) => { input: AudioNode; output: AudioNode },
    ): Promise<Float32Array> => {
      const n = Math.round(SR * Math.min(14, Math.max(0.5, (ms / 1000) * 4 + 0.2)));
      const ctx = new OfflineAudioContext(1, n, SR);
      const buffer = ctx.createBuffer(1, n, SR);
      buffer.getChannelData(0).fill(1);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const { input, output } = wire(ctx);
      src.connect(input);
      output.connect(ctx.destination);
      src.start(0);
      return (await ctx.startRendering()).getChannelData(0);
    };
    for (const ms of [9, 50, 200, 1000, 2000]) {
      const shipped = await stepThrough(ms, (ctx) =>
        detectorLag(ctx as unknown as BaseAudioContext, ms));
      const reference = await stepThrough(ms, (ctx) => {
        const a = 1 - Math.exp(-1 / (detectorTau(ms) * SR));
        const nodes = Array.from({ length: DETECTOR_POLES }, () =>
          (ctx as unknown as BaseAudioContext).createIIRFilter([a, 0], [1, -(1 - a)]));
        for (let i = 1; i < nodes.length; i++) nodes[i - 1]!.connect(nodes[i]!);
        return { input: nodes[0]!, output: nodes[nodes.length - 1]! };
      });
      let worst = 0;
      for (let i = 0; i < reference.length; i++) {
        worst = Math.max(worst, Math.abs(shipped[i]! - reference[i]!));
      }
      assert(worst <= 1e-6,
        `a ${ms} ms lag differs from a one-pole cascade by ${worst.toExponential(2)} — `
        + 'the sections are not the same filter');
    }
  });

  await check('the worklet detector and the node detector are one filter', async () => {
    // Eight of the ten dearest devices in the engine build one or two
    // detectors, and a detector is fourteen native nodes.  Folded into one
    // `AudioWorkletProcessor` it measured 4.7–6.6× cheaper in Chromium 120 —
    // and getting cheaper per detector as the count rises, where the node
    // version gets dearer.  The worklet is what runs when its module loaded;
    // the nodes are what runs when it did not, and they have to be the same
    // filter or the device sounds different depending on a file.
    //
    // There is one place they could differ: the node version takes the |a − b|
    // inside max(a, b) from a 32,769-point `WaveShaper`, which interpolates
    // between its points, while the worklet uses `Math.abs`.  Measured, that
    // comes to 1.2e-7 — float32's own epsilon — so the worklet is very
    // slightly the more accurate of the two and the tolerance is set from the
    // measurement rather than from the argument.
    const URL_ON_DISK = 'src/renderer/public/daw-detector.worklet.js';
    const run = async (
      kind: 'envelope' | 'smoother', worklet: boolean,
    ): Promise<Float32Array> => {
      const n = SR * 2;
      const ctx = new OfflineAudioContext(1, n, SR);
      const base = ctx as unknown as BaseAudioContext;
      if (worklet) {
        const ok = await ensureDetectorWorklet(base, URL_ON_DISK);
        assert(ok, 'the detector worklet would not register in this renderer');
      }
      const buffer = ctx.createBuffer(1, n, SR);
      const d = buffer.getChannelData(0);
      // A step down, which is the shape that found every previous detector
      // bug: a fall is where an overshoot goes negative and where a
      // mis-scaled cascade lands somewhere other than the signal.
      for (let i = 0; i < n; i++) d[i] = i < n / 2 ? 0.5 : 0.02;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const rect = absShaper(base);
      src.connect(rect);
      if (kind === 'envelope') {
        const e = envelopeFollower(base, 9, 200);
        rect.connect(e.input);
        e.output.connect(ctx.destination);
      } else {
        const sm = smoother(base, 80);
        rect.connect(sm.input);
        sm.output.connect(ctx.destination);
      }
      src.start(0);
      return (await ctx.startRendering()).getChannelData(0);
    };
    for (const kind of ['envelope', 'smoother'] as const) {
      const nodes = await run(kind, false);
      const worklet = await run(kind, true);
      let worst = 0;
      for (let i = 0; i < nodes.length; i++) {
        worst = Math.max(worst, Math.abs(nodes[i]! - worklet[i]!));
      }
      // Reported either way, so the number is on the page rather than only in
      // somebody's memory of having checked once.
      assert(worst <= WORKLET_TOLERANCE,
        `${kind}: the two differ by ${worst.toExponential(3)}, over ${WORKLET_TOLERANCE}`);
      results.push({ name: `  ${kind}: nodes and worklet agree to ${worst.toExponential(2)}`,
        pass: true, detail: '' });
    }
  });

  await check('the app actually asks for the worklet', () => {
    // The failure this codebase keeps having: a module with its own selftest
    // that nothing in the app reaches.  Five times now.  The detector worklet
    // would be the easiest one yet to leave dangling, because the fallback
    // sounds identical — it is only dearer, and nothing would ever say so.
    const kit = readFileSync('src/renderer/daw/engine/plugin-kit.ts', 'utf8');
    const url = /DETECTOR_WORKLET_URL = '\.\/([^']+)'/.exec(kit);
    assert(url !== null, 'the engine no longer names a worklet URL');
    const onDisk = `src/renderer/public/${url![1]!}`;
    assert(existsSync(onDisk), `${onDisk} is missing — the URL points at nothing`);

    const runtime = readFileSync('src/renderer/daw/engine/daw-runtime.ts', 'utf8');
    assert(/ensureDetectorWorklet\(this\.ctx\)/.test(runtime),
      'the live context never registers the worklet');
    assert(/this\.engine\?\.invalidate\(\)/.test(runtime),
      'nothing rebuilds the graph once the worklet lands, so a session built '
      + 'before it keeps the fourteen-node detectors for the whole run');

    const offline = readFileSync('src/renderer/daw/engine/offline-render.ts', 'utf8');
    assert(/await ensureDetectorWorklet\(ctx\)/.test(offline),
      'a bounce builds the dear detector');
  });

  await check('the envelope never goes the wrong way', async () => {
    // The check the old detector could not pass.  A step DOWN has to arrive
    // from above and stay there: an envelope that undershoots is a level
    // reading that never happened, and every device downstream acts on it.
    const step = async (ms: number): Promise<{ lowest: number; settled: number }> => {
      const n = SR * 3;
      const ctx = new OfflineAudioContext(1, n, SR);
      const buffer = ctx.createBuffer(1, n, SR);
      const d = buffer.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = i / SR < 1 ? 1 : 0.01;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const lag = detectorLag(ctx as unknown as BaseAudioContext, ms);
      src.connect(lag.input);
      lag.output.connect(ctx.destination);
      src.start(0);
      const out = (await ctx.startRendering()).getChannelData(0);
      let lowest = Infinity;
      for (let i = Math.round(SR * 1); i < n; i++) lowest = Math.min(lowest, out[i]!);
      return { lowest, settled: out[n - 1]! };
    };
    for (const ms of [9, 40, 200, 600]) {
      const got = await step(ms);
      close(got.settled, 0.01, 1e-4, `a ${ms} ms lag settles where the signal went`);
      assert(got.lowest >= 0.01 - 1e-4,
        `a ${ms} ms lag dipped to ${got.lowest.toExponential(2)} on the way to 0.01 — `
        + 'an envelope that undershoots is a level that never happened');
    }
  });

  await check('the shared detector settles in the time its knob says', async () => {
    // `detectorLag` is checked above; this is `smoother`, which is what the
    // other seven dynamics devices actually hold, and which used to take
    // 3.379× the number it was given.
    const settle = async (ms: number): Promise<number> => {
      const n = Math.round(SR * Math.max(4, (ms / 1000) * 8));
      const ctx = new OfflineAudioContext(1, n, SR);
      const buffer = ctx.createBuffer(1, n, SR);
      buffer.getChannelData(0).fill(1);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const env = smoother(ctx as unknown as BaseAudioContext, ms);
      src.connect(env.input);
      env.output.connect(ctx.destination);
      src.start(0);
      const out = (await ctx.startRendering()).getChannelData(0);
      // Against its OWN settled value, because `smoother` carries the π/2
      // calibration — a step to 1 comes out at 1.571, and looking for 0.632
      // of an absolute one would find it at 40% of the way.
      const settled = out[n - 1]!;
      for (let i = 0; i < n; i++) if (out[i]! >= 0.632 * settled) return (i / SR) * 1000;
      return Number.NaN;
    };
    for (const ms of [10, 40, 304, 1000]) {
      close(await settle(ms), ms, Math.max(0.05, ms * 0.01), `smoother at ${ms} ms`);
    }
    // And `setTimeMs` rebuilds rather than leaving the old lag in the path —
    // the coefficients are fixed when the node is made.
    const ctx = new OfflineAudioContext(1, SR * 3, SR);
    const buffer = ctx.createBuffer(1, SR * 3, SR);
    buffer.getChannelData(0).fill(1);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const env = smoother(ctx as unknown as BaseAudioContext, 1000);
    env.setTimeMs(20);
    src.connect(env.input);
    env.output.connect(ctx.destination);
    src.start(0);
    const out = (await ctx.startRendering()).getChannelData(0);
    const settled = out[out.length - 1]!;
    let at = Number.NaN;
    for (let i = 0; i < out.length; i++) {
      if (out[i]! >= 0.632 * settled) { at = (i / SR) * 1000; break; }
    }
    close(at, 20, 0.5, 'after setTimeMs the detector is the new time, once');
  });

  await check('no device offers a detector time it cannot deliver', () => {
    // The guard that stops the lie coming back.  Named explicitly rather than
    // matched on `Ms$`, because `lookaheadMs` is a delay line and not a
    // detector time — it is exact at any value and has no floor.
    const DETECTOR_TIMES: Readonly<Record<string, readonly string[]>> = {
      ducker: ['attackMs', 'releaseMs'],
      limiter: ['releaseMs'],
      denoise: ['releaseMs'],
      gate: ['attackMs', 'releaseMs'],
      upward: ['attackMs', 'releaseMs'],
    };
    for (const [id, ids] of Object.entries(DETECTOR_TIMES)) {
      const plugin = findPlugin(id);
      assert(plugin !== undefined, `${id} is not a device`);
      for (const paramId of ids) {
        const def = plugin!.params.find((d) => d.id === paramId);
        assert(def !== undefined, `${id} has no ${paramId}`);
        assert(def!.min >= DETECTOR_MIN_MS - 1e-9,
          `${id}.${paramId} offers ${def!.min} ms, under the ${DETECTOR_MIN_MS.toFixed(2)} ms `
          + 'the detector can actually reach');
      }
    }
    // And no preset asks for one either — a range nobody can leave is only
    // half the promise if the factory settings walk straight past it.
    for (const preset of PLUGIN_PRESETS) {
      const ids = DETECTOR_TIMES[preset.pluginId];
      if (!ids) continue;
      for (const paramId of ids) {
        const value = preset.params[paramId];
        if (value === undefined) continue;
        assert(value >= DETECTOR_MIN_MS - 1e-9,
          `${preset.id} sets ${paramId} to ${value} ms, under the detector's floor`);
      }
    }
  });

  // ── The device ────────────────────────────────────────────────────────────

  await check('the curve it runs is the curve it advertises', async () => {
    const over = { depthDb: 12, thresholdDb: -20, ratio: 2, floorDb: -55 };
    for (const db of [-5, -20, -25, -30, -40, -50, -55, -60, -70]) {
      const out = await through(db, over);
      const want = upwardOutputDb(db, over.thresholdDb, over.ratio, over.depthDb, over.floorDb);
      close(out, want, 0.15, `a ${db} dBFS tone`);
    }
  });

  await check('at its defaults it does nothing at all', async () => {
    // Depth starts at zero, so an insert dropped on a playing track is
    // silent about it.  Checked at two levels because "does nothing" that is
    // only true at one level is a curve that happens to cross unity there.
    for (const db of [-10, -40]) {
      close(await through(db, {}), db, 0.01, `${db} dBFS through the defaults`);
    }
  });

  await check('the depth ceiling is a ceiling', () => {
    // Without it the lift grows without bound as the signal falls — and the
    // first thing it finds on the way down is the room.
    for (const depth of [3, 6, 12]) {
      const most = upwardPeakGainDb(-20, 8, depth, -80);
      assert(most <= depth + 0.01, `depth ${depth} reached ${most.toFixed(2)} dB`);
      assert(most > depth - 0.5, `depth ${depth} only ever reached ${most.toFixed(2)} dB`);
    }
    // A ratio of 1:1 is a straight line whatever else is set.
    assert(upwardPeakGainDb(-20, 1, 24, -80) === 0, '1:1 lifted something');
  });

  await check('the floor lets go, and the threshold cannot be crossed', () => {
    const [thr, ratio, depth, floor] = [-20, 3, 18, -50] as const;
    close(upwardGainDb(floor - UPWARD_KNEE_DB - 1, thr, ratio, depth, floor), 0, 1e-9,
      'below the knee the lift is gone');
    assert(upwardGainDb(floor, thr, ratio, depth, floor)
      > upwardGainDb(floor - UPWARD_KNEE_DB / 2, thr, ratio, depth, floor),
      'the floor does not fade — it is a step');
    close(upwardGainDb(thr, thr, ratio, depth, floor), 0, 1e-9, 'at the threshold, nothing');
    close(upwardGainDb(thr + 10, thr, ratio, depth, floor), 0, 1e-9, 'above it, nothing');

    // A floor set above the threshold leaves no region to work in.  It is
    // pushed back down rather than being allowed to cancel the device out.
    const crossed = upwardGainDb(-25, -20, 3, 12, -10);
    assert(crossed > 0, `a floor above the threshold silently disabled the device (${crossed})`);
  });

  await check('the picture is the engine\'s own curve, not a second copy', () => {
    const params = { thresholdDb: -22, ratio: 2.5, depthDb: 8, floorDb: -52 };
    const spec = detectorFor('upward', params);
    assert(spec !== null, 'the device draws nothing');
    const mine = upwardCurve(params.thresholdDb, params.ratio, params.depthDb, params.floorDb);
    assert(spec!.curve.length === mine.length, 'the drawn curve is a different size');
    for (let i = 0; i < mine.length; i += 97) {
      assert(spec!.curve[i] === mine[i], `the drawing and the engine part company at ${i}`);
    }
    assert(spec!.caption.includes('8.0') && spec!.caption.includes('-52'),
      `the caption does not say what it is doing: ${spec!.caption}`);
    // And at its defaults it says so rather than drawing a flat line with a
    // confident caption over it.
    const idle = detectorFor('upward', { ...params, depthDb: 0 })!;
    assert(idle.caption.includes('아무것도'), `an idle device claims ${idle.caption}`);
  });

  await check('the curve is fine enough where the device works', () => {
    // A WaveShaper's curve is indexed by amplitude, linearly, while this
    // device does its work at −20 to −60 dBFS where linear indexing is
    // sparse.  Measured worst error over −70…0 dBFS: 1.115 dB at 2048 points,
    // 0.061 dB at the 32768 it uses.
    const [thr, ratio, depth, floor] = [-20, 2, 12, -55] as const;
    const curve = upwardCurve(thr, ratio, depth, floor);
    assert(curve.length === UPWARD_CURVE_POINTS, 'the curve changed size');
    let worst = 0, worstAt = 0;
    for (let db = -70; db <= 0; db += 0.25) {
      const got = 20 * Math.log10(readCurve(curve, Math.pow(10, db / 20)));
      const err = Math.abs(got - upwardGainDb(db, thr, ratio, depth, floor));
      if (err > worst) { worst = err; worstAt = db; }
    }
    assert(worst < 0.1,
      `the curve is off by ${worst.toFixed(3)} dB at ${worstAt} dBFS`);

    // And the point of the size: a smaller one is genuinely worse, so this is
    // not 128 KiB spent on nothing.
    const small = new Float32Array(2048);
    for (let i = 0; i < 2048; i++) {
      const env = Math.abs((i / 2047) * 2 - 1);
      const level = 20 * Math.log10(env);
      small[i] = Math.pow(10, upwardGainDb(level, thr, ratio, depth, floor) / 20);
    }
    let coarse = 0;
    for (let db = -70; db <= 0; db += 0.25) {
      const got = 20 * Math.log10(readCurve(small, Math.pow(10, db / 20)));
      coarse = Math.max(coarse, Math.abs(got - upwardGainDb(db, thr, ratio, depth, floor)));
    }
    assert(coarse > worst * 5,
      `2048 points are only ${coarse.toFixed(3)} dB off against ${worst.toFixed(3)} — `
      + 'the extra 30720 are not buying anything');
  });

  await check('a quiet passage comes up and a loud one does not move', async () => {
    // The whole claim, on one signal rather than on the curve: a tone that
    // steps from loud to quiet comes out with the step smaller than it went
    // in, and the loud half is where it was.
    const over = { depthDb: 10, thresholdDb: -20, ratio: 3, floorDb: -60, attackMs: 20, releaseMs: 150 };
    const loudIn = -10, quietIn = -34;
    const loudOut = await through(loudIn, over);
    const quietOut = await through(quietIn, over);
    close(loudOut, loudIn, 0.05, 'the loud half is left alone');
    assert(quietOut > quietIn + 6,
      `the quiet half only came up ${(quietOut - quietIn).toFixed(1)} dB`);
    assert(loudOut - quietOut < (loudIn - quietIn) - 6,
      `the step went in at ${(loudIn - quietIn).toFixed(0)} dB and came out at `
      + `${(loudOut - quietOut).toFixed(0)} — nothing was evened out`);
  });

  console.log('\n=== Upward compression ===');
  for (const r of results) console.log(`[${r.pass ? 'PASS' : 'FAIL'}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  const bad = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - bad}/${results.length} passed${bad ? `, ${bad} FAILED` : ''}`);
  if (bad > 0) process.exit(1);
}

void main();
