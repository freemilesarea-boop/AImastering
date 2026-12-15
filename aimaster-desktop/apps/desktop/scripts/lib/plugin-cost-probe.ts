// The measurement itself, which runs INSIDE the renderer.
//
// It is a separate file from the benchmark that drives it because the thing
// being measured is the real plugin graph: this imports `plugins.ts` the way
// the app does, gets bundled, and is evaluated in a browser context.  Keeping
// it in TypeScript rather than a string inside the driver means it typechecks
// against the engine it measures, so a renamed export breaks the benchmark at
// `pnpm typecheck:scripts` instead of at midnight with a stack trace in a
// window nobody can see.
//
// Nothing here reads a file, and nothing leaves the machine: the input is
// pseudo-random noise generated from a fixed seed, and the output is numbers.

import {
  PLUGINS, createInstance, defaultParams, findPlugin,
  type PluginDescriptor, type PluginInstance,
} from '../../src/renderer/daw/engine/plugins.js';
import {
  INSTRUMENTS, defaultInstrumentParams,
} from '../../src/renderer/daw/engine/instruments.js';
import { createNote } from '../../src/renderer/daw/model/midi.js';
import {
  detectorWorkletReady, ensureDetectorWorklet,
} from '../../src/renderer/daw/engine/plugin-kit.js';

const RATE = 48000;

/** Cost of one device, in ms of CPU per `seconds` of audio. */
export interface CostRow {
  id: string;
  name: string;
  category: string;
  /** Absent when the device could not be built — see `error`. */
  ms?: number;
  /** Seconds of audio rendered per second of wall clock. */
  factor?: number;
  /** Devices the host never runs live; they are built but not measured. */
  offline?: boolean;
  error?: string;
}

export interface BypassRow {
  id: string;
  activeMs: number;
  bypassedMs: number;
  /** Percentage of the active cost that bypassing removes. */
  savedPct: number | null;
  activeSpread: [number, number];
}

export interface StrategyRow {
  id: string;
  /** Strategy name → median ms for the whole render, baseline included. */
  byStrategy: Record<string, number>;
}

export interface ProbeEnv {
  chromium: string;
  sampleRate: number;
  seconds: number;
  reps: number;
}

// ── The signal ───────────────────────────────────────────────────────────────
//
// A reverb costs what it costs whatever you feed it.  A compressor does not:
// its cost depends on how often it is above threshold, and a gate's depends on
// how often it opens.  Feeding `Math.random()` would therefore add variance
// that reads as a difference between two states when it is only a difference
// between two noise sequences.  So: one fixed sequence, regenerated identically
// for every context.

function makeNoise(ctx: BaseAudioContext, frames: number): AudioBuffer {
  let seed = 12345;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed / 0x7fffffff) * 2 - 1;
  };
  const buf = ctx.createBuffer(2, frames, RATE);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    let v = 0;
    for (let i = 0; i < d.length; i++) {
      // One-pole lowpass, then gained hard: pink-ish noise that drives a
      // compressor and a gate rather than sitting politely below both.
      v = 0.98 * v + 0.02 * rnd();
      d[i] = Math.max(-1, Math.min(1, v * 8));
    }
  }
  return buf;
}

/** How the instance is attached. Each strategy is the SAME graph, one edge changed. */
type Wiring = (
  src: AudioBufferSourceNode,
  inst: PluginInstance | null,
  sink: GainNode,
) => void;

const WIRINGS: Record<string, Wiring> = {
  'no device': (src, _i, sink) => { src.connect(sink); },
  active: (src, i, sink) => { src.connect(i!.input); i!.output.connect(sink); },
  setBypass: (src, i, sink) => {
    src.connect(i!.input); i!.output.connect(sink); i!.setBypass?.(true);
  },
  // Half of what `setBypass` does: the device exists and is still fed, but its
  // output cannot reach the destination.  Kept as its own column because for
  // eight devices here it is NOT enough — see `built, unwired`.
  'output cut': (src, i, sink) => { src.connect(i!.input); src.connect(sink); },
  // The tempting alternative, and the wrong one: the device still reaches the
  // destination, so it still renders — and it renders silence, which some
  // nodes are no faster at.
  'input cut': (src, i, sink) => { i!.output.connect(sink); src.connect(sink); },
  // THE FLOOR.  The device is constructed in the context and then left alone:
  // nothing feeds it and nothing can hear it.  Anything above `no device` here
  // is cost that no amount of bypassing, disconnecting or muting can reach,
  // because the only cure is not building the nodes at all.
  //
  // It is not zero.  Chromium does not prune an `IIRFilterNode`: its tail time
  // is infinite, so it renders whether or not it is fed and whether or not it
  // can be heard.  Every device whose detector is built from `detectorLag` —
  // which is every device with an attack or a release knob — pays its
  // detector's cost from the moment it is created.
  'built, unwired': (src, _i, sink) => { src.connect(sink); },
};

export const STRATEGY_NAMES = Object.keys(WIRINGS);

/**
 * A context with the detector worklet on it, where that is possible.
 *
 * WITHOUT THIS THE BENCHMARK MEASURES THE FALLBACK.  Eight of the ten dearest
 * devices build a detector, and a detector is one worklet node when the module
 * has loaded and fourteen native ones when it has not.  A page served from a
 * `data:` URL cannot resolve the module's relative path, so the driver serves
 * a real directory — and this waits for it.
 */
async function freshContext(frames: number): Promise<OfflineAudioContext> {
  const ctx = new OfflineAudioContext(2, frames, RATE);
  await ensureDetectorWorklet(ctx as unknown as BaseAudioContext);
  return ctx;
}

async function renderOnce(
  frames: number,
  build: (ctx: OfflineAudioContext) => PluginInstance[],
): Promise<number> {
  const ctx = await freshContext(frames);
  const src = ctx.createBufferSource();
  src.buffer = makeNoise(ctx, frames);
  let tail: AudioNode = src;
  const made = build(ctx);
  for (const inst of made) {
    tail.connect(inst.input);
    tail = inst.output;
  }
  tail.connect(ctx.destination);
  src.start();
  const t0 = performance.now();
  await ctx.startRendering();
  const ms = performance.now() - t0;
  for (const inst of made) inst.dispose?.();
  return ms;
}

/** Median, min and max of `reps` renders. The median is what gets reported. */
async function stat(
  frames: number, reps: number,
  build: (ctx: OfflineAudioContext) => PluginInstance[],
): Promise<{ min: number; med: number; max: number }> {
  const xs: number[] = [];
  for (let i = 0; i < reps; i++) xs.push(await renderOnce(frames, build));
  xs.sort((a, b) => a - b);
  return {
    min: +xs[0].toFixed(1),
    med: +xs[Math.floor(xs.length / 2)].toFixed(1),
    max: +xs[xs.length - 1].toFixed(1),
  };
}

const build1 = (d: PluginDescriptor, params: Record<string, number>) =>
  (ctx: OfflineAudioContext): PluginInstance[] => [createInstance(d, ctx, params)];

// ── The three measurements ───────────────────────────────────────────────────

/** Every device, one at a time, cost above an empty render. */
export async function measureAll(seconds: number, reps: number): Promise<{
  baselineMs: number; rows: CostRow[];
}> {
  const frames = Math.round(seconds * RATE);
  const base = await stat(frames, reps, () => []);
  const rows: CostRow[] = [];
  for (const d of PLUGINS) {
    const row: CostRow = { id: d.id, name: d.name, category: d.category };
    if (d.offline) {
      // The host bypasses these unconditionally — they cannot run live at all
      // — so their live cost is not a number this benchmark should invent.
      rows.push({ ...row, offline: true });
      continue;
    }
    try {
      const s = await stat(frames, reps, build1(d, defaultParams(d.id)));
      row.ms = +(s.med - base.med).toFixed(2);
      row.factor = +((seconds * 1000) / s.med).toFixed(1);
    } catch (err) {
      row.error = String(err).slice(0, 120);
    }
    rows.push(row);
  }
  return { baselineMs: base.med, rows };
}

/** Active against bypassed, for the devices worth switching off. */
export async function measureBypass(
  ids: string[], seconds: number, reps: number,
): Promise<{ baselineMs: number; rows: BypassRow[] }> {
  const frames = Math.round(seconds * RATE);
  const base = await stat(frames, reps, () => []);
  const rows: BypassRow[] = [];
  for (const id of ids) {
    const d = findPlugin(id);
    if (!d || d.offline) continue;
    const params = defaultParams(id);
    const active = await stat(frames, reps, build1(d, params));
    const bypassed = await stat(frames, reps, (ctx) => {
      const i = createInstance(d, ctx, params);
      i.setBypass?.(true);
      return [i];
    });
    const activeNet = +(active.med - base.med).toFixed(1);
    const bypassedNet = +(bypassed.med - base.med).toFixed(1);
    rows.push({
      id,
      activeMs: activeNet,
      bypassedMs: bypassedNet,
      savedPct: activeNet > 0
        ? +((100 * (activeNet - bypassedNet)) / activeNet).toFixed(0)
        : null,
      activeSpread: [active.min, active.max],
    });
  }
  return { baselineMs: base.med, rows };
}

/**
 * The five wirings, so the claim behind the bypass fix can be re-checked.
 *
 * `setBypass` should sit with `built, unwired`: a bypassed device should cost
 * what a device nobody wired up costs, and no more.  `output cut` and
 * `input cut` are the two halves it is built from, and the gap between either
 * of them and `built, unwired` is what the other half buys.  `built, unwired`
 * itself is not zero, and that strategy's comment says why.
 */
export async function measureStrategies(
  ids: string[], seconds: number, reps: number,
): Promise<StrategyRow[]> {
  const frames = Math.round(seconds * RATE);
  const rows: StrategyRow[] = [];
  for (const id of ids) {
    const d = findPlugin(id);
    if (!d || d.offline) continue;
    const params = defaultParams(id);
    const byStrategy: Record<string, number> = {};
    for (const [name, wire] of Object.entries(WIRINGS)) {
      const xs: number[] = [];
      for (let r = 0; r < reps; r++) {
        const ctx = await freshContext(frames);
        const src = ctx.createBufferSource();
        src.buffer = makeNoise(ctx, frames);
        const sink = ctx.createGain();
        sink.connect(ctx.destination);
        // 'built, unwired' still constructs the device; its wiring just ignores
      // it.  'no device' is the only strategy that builds nothing.
      const inst = name === 'no device' ? null : createInstance(d, ctx, params);
        wire(src, inst, sink);
        src.start();
        const t0 = performance.now();
        await ctx.startRendering();
        xs.push(performance.now() - t0);
        inst?.dispose?.();
      }
      xs.sort((a, b) => a - b);
      byStrategy[name] = +xs[Math.floor(xs.length / 2)].toFixed(1);
    }
    rows.push({ id, byStrategy });
  }
  return rows;
}

/** What one instrument costs to play, in ms per `seconds` of audio. */
export interface VoiceRow {
  id: string;
  name: string;
  /** Voices scheduled over the render. */
  voices: number;
  ms: number;
  /** Cost of one voice, which is the number a part's density multiplies. */
  msPerVoice: number;
  error?: string;
}

/**
 * Every instrument, playing a part.
 *
 * THE PLUGIN TABLE MEASURES THE WRONG HALF ON ITS OWN.  A device is built once
 * per channel; an instrument builds a voice PER NOTE, so a four-note chord on
 * the beat is four graphs four times a second.  A part's cost is the per-voice
 * number multiplied by how busy the part is, and nothing in this app had ever
 * measured the per-voice number.
 *
 * THE NOTES ARE HELD FOR THE WHOLE RENDER, and that is not laziness.  The
 * first version of this played a stream of short notes, which is what a part
 * is — and it measured a bug instead of a cost.  Two call sites in the runtime
 * threw away the voice `playNote` hands back, so nothing ever stopped those
 * voices, so they rendered for the life of the context; this benchmark was
 * doing the same thing, and its per-voice figure was the leak rather than the
 * instrument.  There is no reaping inside an offline render to put that right
 * with, so the measurement is of the steady state instead: `poly` voices
 * sounding at once, which multiplies cleanly by however busy a part is and
 * cannot be confused with anything accumulating.
 *
 * The notes are a chord rather than one note at a time, because that is what a
 * keyboard part is and because some instruments share work across a chord
 * while others do not.
 */
export async function measureInstruments(
  seconds: number, reps: number, notesPerSec: number, poly: number,
): Promise<{ baselineMs: number; rows: VoiceRow[] }> {
  const frames = Math.round(seconds * RATE);
  const base = await stat(frames, reps, () => []);
  void notesPerSec;
  const pitches = [60, 64, 67, 71, 74, 77];

  const rows: VoiceRow[] = [];
  for (const instrument of INSTRUMENTS) {
    const params = defaultInstrumentParams(instrument.id);
    let voices = 0;
    const playInto = (ctx: OfflineAudioContext, into: GainNode): void => {
      voices = 0;
      for (let v = 0; v < poly; v++) {
        instrument.playNote({
          ctx: ctx as unknown as BaseAudioContext,
          destination: into,
          note: createNote({
            id: `bench-${v}`,
            pitch: pitches[v % pitches.length]!,
            velocity: 0.8, channel: 0, startBeat: 0, durationBeat: 1,
          }),
          config: { bendRangeSemitones: 2, mpe: false },
          when: 0,
          durationSec: seconds,
          params,
        });
        voices++;
      }
    };
    try {
      const xs: number[] = [];
      for (let r = 0; r < reps; r++) {
        const ctx = await freshContext(frames);
        const into = ctx.createGain();
        into.connect(ctx.destination);
        playInto(ctx, into);
        const t0 = performance.now();
        await ctx.startRendering();
        xs.push(performance.now() - t0);
      }
      xs.sort((a, b) => a - b);
      const ms = +(xs[Math.floor(xs.length / 2)]! - base.med).toFixed(2);
      rows.push({
        id: instrument.id, name: instrument.name, voices, ms,
        msPerVoice: +(ms / Math.max(1, voices)).toFixed(3),
      });
    } catch (err) {
      rows.push({
        id: instrument.id, name: instrument.name, voices: 0, ms: 0, msPerVoice: 0,
        error: String(err).slice(0, 120),
      });
    }
  }
  return { baselineMs: base.med, rows };
}

/** Default device list for the bypass and strategy tables: the expensive end. */
export const EXPENSIVE_IDS = [
  'shimmer', 'spacereverb', 'amp', 'reverb', 'rotary',
  'mbcomp', 'tape', 'eq8', 'gate', 'clipper',
];

// The driver reaches these through the page, so they have to be on the global.
(globalThis as unknown as Record<string, unknown>).__pluginCost = {
  measureAll, measureBypass, measureStrategies, measureInstruments,
  EXPENSIVE_IDS, STRATEGY_NAMES,
  pluginCount: PLUGINS.length,
  instrumentCount: INSTRUMENTS.length,
  // So a reader can tell which of the two detectors the numbers describe.
  detectorWorklet: async (): Promise<boolean> => {
    const ctx = new OfflineAudioContext(1, 128, RATE);
    await ensureDetectorWorklet(ctx as unknown as BaseAudioContext);
    return detectorWorkletReady(ctx as unknown as BaseAudioContext);
  },
};
