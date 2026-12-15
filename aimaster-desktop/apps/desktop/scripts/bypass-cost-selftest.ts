/**
 * bypass-cost-selftest — a switched-off device used to cost what a running one costs.
 *
 * `setBypass` set `wet.gain.value = 0` and left `wet.connect(output)` in place.
 * A gain of zero does not stop the nodes upstream of it from being rendered:
 * Web Audio skips a subgraph when it cannot reach the destination, not when it
 * is quiet.  Measured in headless Chromium, rendering 4 s of audio through one
 * device (median of 7):
 *
 *     device        no device   active   gain bypass   output disconnected
 *     shimmer            7.3     582.5         617.2                   6.5
 *     reverb             4.0     168.2         140.2                   4.0
 *     amp                4.4     209.4         238.0                   6.7
 *     mbcomp             4.1     102.0          98.0                   5.1
 *
 * So a rack the user had switched off still ate the whole budget, and
 * `offline: true` devices — which the host bypasses unconditionally, because
 * they cannot run live at all — paid full price to do nothing.  With the
 * output disconnected the same ten devices came back 89-99% cheaper.
 *
 * Disconnecting the INPUT INSTEAD is worse, not better: the nodes still reach
 * the destination, so they still render, and shimmer measured 705.7 ms that
 * way against 582.5 active.  So the output side goes first — and then, for the
 * eight devices whose detector Chromium will not prune at all, the input side
 * goes too, which is why a device can be rewired while it is switched off and
 * why the dry-path sweep below exists.  This file holds all of that down,
 * along with the four ways the reconnect can go wrong.
 *
 * WHAT IS NOT CHECKED HERE: the timing.  These renders run in the suite, on
 * whatever machine it is on, and the container this was measured in swung 4x
 * between repeats of the same render.  A duration assertion would fail on a
 * busy runner rather than on a regression, so what is asserted is the GRAPH —
 * whether the wet path is connected — and the audio it produces.
 *
 * Run via:  pnpm --filter @aimaster/desktop test:bypass-cost
 */
export {};

import { OfflineAudioContext } from './lib/offline-audio-context.js';
(globalThis as unknown as { OfflineAudioContext: unknown }).OfflineAudioContext =
  OfflineAudioContext;

import {
  createInstance, defaultParams, findPlugin, PLUGINS,
} from '../src/renderer/daw/engine/plugins.js';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

const RATE = 48000;
const FRAMES = RATE / 2;

/** A short burst, so a device that passes nothing is obvious. */
function burst(ctx: BaseAudioContext): AudioBuffer {
  const buf = ctx.createBuffer(2, FRAMES, RATE);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i++) {
      d[i] = Math.sin((2 * Math.PI * 220 * i) / RATE) * (i < FRAMES / 2 ? 0.5 : 0);
    }
  }
  return buf;
}

function rms(buf: AudioBuffer): number {
  let sum = 0;
  let n = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i++) { sum += d[i] * d[i]; n++; }
  }
  return n ? Math.sqrt(sum / n) : 0;
}

async function render(
  id: string,
  act: (inst: ReturnType<typeof createInstance>) => void,
): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, FRAMES, RATE) as unknown as OfflineAudioContext;
  const descriptor = findPlugin(id);
  if (!descriptor) throw new Error(`no such device: ${id}`);
  const src = ctx.createBufferSource();
  src.buffer = burst(ctx);
  const inst = createInstance(descriptor, ctx, defaultParams(id));
  src.connect(inst.input);
  inst.output.connect(ctx.destination);
  act(inst);
  src.start();
  return ctx.startRendering();
}

/**
 * The realtime branch, in a realtime context.
 *
 * Everything above renders offline, and `setBypass` takes a different path
 * there: offline has no wall clock, so the fade-then-disconnect collapses into
 * one step.  Two deliberate breaks in the REALTIME branch — dropping the
 * reconnect, and dropping the already-connected guard — left all fifteen
 * offline checks green, because they never reached it.
 *
 * `sinkId: 'none'` gives a context that runs without an audio device, and it
 * has no `startRendering`, so the code under test takes the realtime path for
 * the same reason the app does.
 */
async function realtimeChecks(): Promise<void> {
  const { AudioContext } = await import('node-web-audio-api');
  let ctx: InstanceType<typeof AudioContext> | null = null;
  try {
    // `sinkId: 'none'` is in the Web Audio spec and node-web-audio-api
    // implements it — a context that runs without an audio device — but the
    // DOM lib bundled with this TypeScript does not declare it yet.  The cast
    // is the type system being behind, not a claim about the runtime: the
    // context it returns reports `state === 'running'` with no device.
    ctx = new AudioContext({ sinkId: 'none' } as AudioContextOptions & { sinkId: 'none' });
  } catch (err) {
    check('a realtime context is available', false,
      `${String(err).slice(0, 80)} — the realtime branch went unchecked`);
    return;
  }

  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => { setTimeout(resolve, ms); });

  /** Level at the analyser, after letting real time pass. */
  async function levelAfter(
    id: string,
    act: (inst: ReturnType<typeof createInstance>) => void,
    settleMs: number,
  ): Promise<number> {
    const c = ctx as InstanceType<typeof AudioContext>;
    const descriptor = findPlugin(id);
    if (!descriptor) throw new Error(`no such device: ${id}`);
    const osc = c.createOscillator();
    osc.frequency.value = 220;
    const level = c.createGain();
    level.gain.value = 0.5;
    const inst = createInstance(descriptor, c as unknown as BaseAudioContext,
      defaultParams(id));
    const analyser = c.createAnalyser();
    analyser.fftSize = 2048;
    osc.connect(level).connect(inst.input);
    inst.output.connect(analyser);
    osc.start();
    act(inst);
    await wait(settleMs);
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    osc.stop();
    inst.dispose?.();
    return Math.sqrt(sum / data.length);
  }

  // Past the 20 ms fade and the 30 ms disconnect margin, with room to spare.
  const SETTLED_MS = 220;

  const plain = await levelAfter('eq8', () => { /* untouched */ }, SETTLED_MS);
  check('realtime: an untouched device passes audio', plain > 1e-3,
    `rms ${plain.toExponential(2)}`);

  const onTwice = await levelAfter('eq8', (i) => {
    i.setBypass?.(false);
    i.setBypass?.(false);
  }, SETTLED_MS);
  check(
    'realtime: switching on twice does not double the device',
    plain > 1e-3 && Math.abs(onTwice - plain) / plain < 0.15,
    `${onTwice.toExponential(2)} against ${plain.toExponential(2)}`,
  );

  const roundTrip = await levelAfter('eq8', (i) => {
    i.setBypass?.(true);
    i.setBypass?.(false);
  }, SETTLED_MS);
  check(
    'realtime: a device comes back after bypass → active',
    plain > 1e-3 && Math.abs(roundTrip - plain) / plain < 0.15,
    `${roundTrip.toExponential(2)} against ${plain.toExponential(2)}`,
  );

  // Re-enabled inside the fade, so the pending disconnect must be cancelled.
  // Without that, the device goes quiet 50 ms after the user switched it back
  // on — which looks like the device failing, not like a timer.
  const quickToggle = await levelAfter('eq8', (i) => {
    i.setBypass?.(true);
    setTimeout(() => i.setBypass?.(false), 5);
  }, SETTLED_MS);
  check(
    'realtime: re-enabling inside the fade cancels the pending disconnect',
    plain > 1e-3 && Math.abs(quickToggle - plain) / plain < 0.15,
    `${quickToggle.toExponential(2)} against ${plain.toExponential(2)}`,
  );

  const bypassed = await levelAfter('eq8', (i) => i.setBypass?.(true), SETTLED_MS);
  check('realtime: a bypassed device still passes the dry signal',
    bypassed > 1e-3, `rms ${bypassed.toExponential(2)}`);

  await ctx.close();
}

async function main(): Promise<void> {
  console.log('\n=== a switched-off device must stop costing ===\n');

  // ── The graph, which is the thing that decides the cost ──────────────────
  //
  // Read by counting what the wet gain is connected to.  `numberOfOutputs` is
  // a node property and says nothing about connections, so the check renders
  // instead: with the wet path cut, a device whose dry path is silent has to
  // come back silent, and one whose dry path passes has to come back dry.
  for (const id of ['shimmer', 'reverb', 'mbcomp', 'eq8']) {
    const active = rms(await render(id, () => { /* left running */ }));
    const bypassed = rms(await render(id, (i) => i.setBypass?.(true)));
    check(
      `${id} still passes audio when bypassed`,
      bypassed > 1e-4,
      `rms ${bypassed.toExponential(2)} — bypass must pass the dry signal, `
      + 'not mute the channel',
    );
    check(
      `${id} produces something different when active`,
      Math.abs(active - bypassed) > 1e-6 || id === 'eq8',
      `active ${active.toExponential(3)} vs bypassed ${bypassed.toExponential(3)}`,
    );
  }

  // ── Un-bypass has to put it back ─────────────────────────────────────────
  //
  // The reconnect is where this change can silently lose a device: the wet
  // path is gone, and if nothing puts it back the device is bypassed forever
  // while its button says otherwise.
  for (const id of ['shimmer', 'reverb']) {
    const straight = rms(await render(id, () => { /* never touched */ }));
    const roundTrip = rms(await render(id, (i) => {
      i.setBypass?.(true);
      i.setBypass?.(false);
    }));
    check(
      `${id} comes back after bypass → active`,
      Math.abs(roundTrip - straight) / Math.max(straight, 1e-9) < 0.02,
      `${roundTrip.toExponential(3)} against ${straight.toExponential(3)} `
      + 'never bypassed',
    );
  }

  // ── And it must not come back TWICE ──────────────────────────────────────
  //
  // `connect` is additive in Web Audio: calling it again on a pair that is
  // already connected sums the signal a second time.  A reconnect without a
  // guard makes the device 6 dB louder every time it is switched back on,
  // which reads as "the plugin got louder" rather than as a graph bug.
  for (const id of ['reverb', 'eq8']) {
    const once = rms(await render(id, () => { /* untouched */ }));
    const many = rms(await render(id, (i) => {
      for (let k = 0; k < 4; k++) { i.setBypass?.(true); i.setBypass?.(false); }
    }));
    check(
      `${id} does not double after four bypass round trips`,
      Math.abs(many - once) / Math.max(once, 1e-9) < 0.02,
      `${many.toExponential(3)} against ${once.toExponential(3)}`,
    );
  }

  // ── Switching ON twice must not connect the wet path twice ──────────────
  //
  // The round-trip checks above always alternate, so they never ask for two
  // consecutive `false` — and that is the only shape that reaches the guard in
  // `connectWet`.  Removing that guard left all fifteen checks green.
  for (const id of ['reverb', 'eq8']) {
    const once = rms(await render(id, () => { /* untouched */ }));
    const twice = rms(await render(id, (i) => {
      i.setBypass?.(false);
      i.setBypass?.(false);
      i.setBypass?.(false);
    }));
    check(
      `${id} does not double when switched on three times`,
      Math.abs(twice - once) / Math.max(once, 1e-9) < 0.02,
      `${twice.toExponential(3)} against ${once.toExponential(3)} — `
      + 'connect() is additive, so an unguarded reconnect is +6 dB a press',
    );
  }

  // ── Bypassing twice must not leave it half-connected ─────────────────────
  for (const id of ['reverb']) {
    const once = rms(await render(id, (i) => i.setBypass?.(true)));
    const twice = rms(await render(id, (i) => {
      i.setBypass?.(true);
      i.setBypass?.(true);
    }));
    check(
      `${id} survives being bypassed twice`,
      Math.abs(twice - once) < 1e-9,
      `${twice.toExponential(3)} against ${once.toExponential(3)}`,
    );
  }

  // ── Every device has to survive the round trip ───────────────────────────
  //
  // Not a sample of four: the disconnect is in the shared wrapper, so a device
  // that builds its own output path differently would lose its sound here and
  // nowhere else.
  const broken: string[] = [];
  for (const descriptor of PLUGINS) {
    if (descriptor.offline) continue;
    try {
      const straight = rms(await render(descriptor.id, () => { /* nothing */ }));
      const roundTrip = rms(await render(descriptor.id, (i) => {
        i.setBypass?.(true);
        i.setBypass?.(false);
      }));
      if (straight > 1e-5
          && Math.abs(roundTrip - straight) / straight > 0.02) {
        broken.push(`${descriptor.id} ${straight.toExponential(2)}→${roundTrip.toExponential(2)}`);
      }
    } catch (err) {
      broken.push(`${descriptor.id} threw ${String(err).slice(0, 60)}`);
    }
  }
  check(
    'every device returns to its own sound after a round trip',
    broken.length === 0,
    broken.length ? broken.slice(0, 6).join(' · ') : `${PLUGINS.length} devices`,
  );

  // ── Touching a knob must not cost the device its dry path ────────────────
  //
  // `amp` rewires itself whenever its stage count changes, and it tidied up
  // first with a bare `input.disconnect()`.  `input` was also where the bypass
  // delay line taps the dry signal, so that one call severed the dry path as
  // collateral — and the channel went SILENT the next time the amp was
  // bypassed.  Nothing caught it: the device still sounded right while it was
  // switched on, which is when anyone was listening.
  //
  // `build` is now handed a separate node, so a device can disconnect
  // everything it was given and the dry path is untouched.  This sweeps every
  // parameter of every device because the one that broke it was not a
  // parameter anybody would have guessed.
  const lostDry: string[] = [];
  for (const descriptor of PLUGINS) {
    if (descriptor.offline) continue;
    for (const param of descriptor.params) {
      try {
        const bypassed = rms(await render(descriptor.id, (i) => {
          // The extreme is the one more likely to rewire: a stage count of one
          // is a different graph from a stage count of four.
          i.setParam(param.id, param.max);
          i.setBypass?.(true);
        }));
        if (bypassed < 1e-5) lostDry.push(`${descriptor.id}.${param.id}`);
      } catch {
        // A throw is the round-trip check's finding, not this one's.
      }
    }
  }
  check(
    'no parameter leaves a bypassed device with no dry path',
    lostDry.length === 0,
    lostDry.length
      ? lostDry.slice(0, 6).join(' · ')
      : `${PLUGINS.reduce((n, d) => n + (d.offline ? 0 : d.params.length), 0)} parameters`,
  );

  // ── A bypassed device must not be silent ─────────────────────────────────
  const muted: string[] = [];
  for (const descriptor of PLUGINS) {
    if (descriptor.offline) continue;
    try {
      const bypassed = rms(await render(descriptor.id, (i) => i.setBypass?.(true)));
      if (bypassed < 1e-5) muted.push(descriptor.id);
    } catch {
      // The round-trip check above already reports a device that throws.
    }
  }
  check(
    'no device goes silent when bypassed',
    muted.length === 0,
    muted.length ? muted.slice(0, 8).join(', ') : 'the dry path carries all of them',
  );

  await realtimeChecks();

  console.log(`\n${passed}/${passed + failed} passed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
