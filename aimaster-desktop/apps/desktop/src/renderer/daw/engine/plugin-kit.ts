// The parts every device is built from.
//
// Split out of the registry so the device list can grow without the file that
// holds it turning into something nobody can read.  Nothing here knows which
// plugins exist; everything here is what they are made of.
//
// The rule that shapes all of it: NATIVE WEB AUDIO NODES ONLY.  A live channel
// and an offline bounce must be the same graph, so a device that cannot be
// expressed as filters, gains, delays and shapers does not belong in the
// realtime chain — it belongs in the render path, flagged `offline`.

export interface PluginParamDef {
  id: string;
  name: string;
  min: number;
  max: number;
  default: number;
  unit: string;
  /**
   * A list to pick from rather than a range to sweep.
   *
   * The value is still a number — the index — because a session stores
   * parameters as numbers and always has.  What changes is the control: a
   * thirty-one-position knob is unusable, and a list is not.
   */
  choices?: readonly string[];
  /** One line per choice, shown under the picker.  Same length as `choices`. */
  choiceNotes?: readonly string[];
  /**
   * A number the device STORES rather than a knob anyone turns.
   *
   * The match EQ keeps its measured curve as thirty-two band gains, because a
   * session stores parameters as numbers and a curve has to survive being
   * saved.  Thirty-two knobs in the panel would be unusable and would also be
   * a lie about how the value is set — it is measured, not dialled — so the
   * panel draws the curve and skips these.  Everything else still applies:
   * they are read by `create`, written by `setParam`, and saved.
   */
  curve?: boolean;
}

/** The parameters a panel should show as controls. */
export function knobParams(
  params: readonly PluginParamDef[],
): readonly PluginParamDef[] {
  return params.filter((p) => !p.curve);
}

/**
 * A parameter that is ONE AudioParam, so it can be automated.
 *
 * This is the whole basis of plugin automation here.  `setParam` sets a value
 * now; an AudioParam can be given a ramp that the audio thread walks sample by
 * sample — which means a filter sweep is smooth instead of stepped, and, far
 * more importantly, that the SAME schedule renders in an OfflineAudioContext.
 * Anything driven by timers would be live-only, and a bounce that does not
 * reproduce what you monitored is not a bounce.
 *
 * `map` converts the lane's units into the AudioParam's: a volume lane is in
 * decibels and a GainNode is linear, so the ramp has to be built from mapped
 * values rather than from the raw ones.
 */
export interface AutomatableParam {
  param: AudioParam;
  /** Lane value → AudioParam value.  Identity when absent. */
  map?: (value: number) => number;
}

/** Build an `automatable` lookup from a plain table of the device's params. */
export function automatableFrom(
  table: Record<string, AudioParam | AutomatableParam>,
): (id: string) => AutomatableParam | null {
  return (id: string): AutomatableParam | null => {
    const entry = table[id];
    if (!entry) return null;
    return 'param' in entry ? entry : { param: entry };
  };
}

/**
 * The AudioParams a knob moves, whether the device couples any or not.
 *
 * One place, so a caller never has to know which devices bothered to
 * declare a coupling.
 */
export function paramsDrivenBy(
  instance: Pick<PluginInstance, 'automatable' | 'drives'>, paramId: string,
): AutomatableParam[] {
  const coupled = instance.drives?.(paramId);
  if (coupled && coupled.length > 0) return coupled;
  const single = instance.automatable?.(paramId);
  return single ? [single] : [];
}

export interface PluginInstance {
  input: AudioNode;
  output: AudioNode;
  /** Key input, for plugins that have one. */
  sidechain: AudioNode | null;
  latencySamples: number;
  setParam: (id: string, value: number) => void;
  /**
   * How far the DRY path is delayed while this device is bypassed.
   *
   * Set by the host from the descriptor, so the number the compensation
   * believes and the number the graph delivers are the same number.  A
   * bypassed device keeps its latency here, the way a console keeps a card in
   * circuit: switching a look-ahead limiter in and out compares processing,
   * not timing.  Freeing the latency is what removing the device is for.
   */
  setBypassLatency?: (samples: number) => void;
  /**
   * The AudioParam behind one parameter, when there is exactly one.
   *
   * Absent, or returning null, means the parameter cannot be automated — the
   * device rebuilds a curve, splits the value across two nodes, or picks an
   * impulse response.  The UI reads `PluginDescriptor.automatableParams` and
   * only offers lanes for the ones that answer.
   */
  automatable?: (id: string) => AutomatableParam | null;
  /**
   * EVERY AudioParam one knob moves, for callers driving the device from a
   * single scalar.
   *
   * `automatable` answers "is this knob one parameter a lane can ride", and
   * some knobs are not: the compressor's threshold also moves its makeup
   * compensation, and the saturation's drive also moves its level trim.  A
   * lane on one of those alone would leave the other behind, which is why
   * they are not offered as insert lanes.
   *
   * A MACRO is different.  It computes every parameter of the rack from one
   * value, so it can move a coupled pair in step and stay consistent — the
   * coupling is not a problem when one number decides both.  This is how it
   * asks what to move.
   *
   * Absent means "the same as `automatable`" — see `paramsDrivenBy`.
   */
  drives?: (id: string) => AutomatableParam[] | null;
  setBypass: (bypassed: boolean) => void;
  /** Tell the plugin an external key is (or is not) feeding its sidechain. */
  setSidechainActive: (active: boolean) => void;
  /**
   * Gain reduction right now, in dB (0 = none, negative = pulling down).
   * Present only on devices that actually know — a meter that guesses is
   * worse than no meter.
   */
  reduction?: () => number;
  /**
   * A measurement the device takes of the signal passing through it, for
   * devices whose whole job is to measure.  Present only where it is real.
   */
  analyse?: () => { lufs: number; peakDb: number };
  /**
   * The two channels as they are RIGHT NOW, for a device that draws the
   * stereo picture.
   *
   * Separate from `analyse` because it is not a number, it is a block: a
   * goniometer is a plot of left against right sample by sample, and there is
   * no summary of it that is still a goniometer.  Fills the caller's arrays
   * and returns false when there is nothing to read, so a panel can hold the
   * last frame rather than flashing an empty scope between blocks.
   */
  scope?: (left: Float32Array, right: Float32Array) => boolean;
  dispose: () => void;
}

/**
 * How the picker groups devices.
 *
 * Grouped the way a chain is built, not the way the code is organised: an
 * engineer reaches for "something to control dynamics", not for "something
 * implemented with a DynamicsCompressorNode".
 */
export type PluginCategory =
  | 'eq' | 'dynamics' | 'saturation' | 'modulation' | 'delay' | 'reverb'
  | 'imaging' | 'restore' | 'pitch' | 'utility' | 'master'
  // Installed on the machine rather than defined here.
  | 'external';

export interface PluginDescriptor {
  id: string;
  name: string;
  category: PluginCategory;
  /**
   * Devices that cannot run in the realtime graph (they need to look at the
   * whole file).  They stay visible in the chain — greyed, badged OFFLINE —
   * and are applied by the render path instead of silently doing nothing.
   */
  offline?: boolean;
  /**
   * The device runs an LFO whose phase follows the audio context rather than
   * the song position, so a bounce will not reproduce the phase you monitored.
   * True of unsynced modulation everywhere; said out loud here because live
   * and offline are otherwise identical in this engine.
   */
  freeRunning?: boolean;
  params: PluginParamDef[];
  /**
   * Which of `params` can carry an automation lane.
   *
   * Declared on the descriptor because the UI has to build the lane menu
   * without an AudioContext.  The selftest creates every device and checks
   * this list against what the instance actually hands back, so the two
   * cannot drift into offering a lane that does nothing.
   */
  automatableParams?: readonly string[];
  /**
   * Params that move only when ONE SCALAR decides them all — the descriptor
   * side of `PluginInstance.drives`.
   *
   * Declared here for the same reason as `automatableParams`: the UI works
   * out what a macro can do without an AudioContext.  These are deliberately
   * NOT lane targets; they are coupled, and a lane on one alone would leave
   * its partner behind.  The selftest checks this list against what an
   * instance actually hands back.
   */
  drivenParams?: readonly string[];
  hasSidechain: boolean;
  /** Reported latency, in samples at the context rate — drives ADC. */
  latencyFor: (params: Record<string, number>, sampleRate: number) => number;
  create: (ctx: BaseAudioContext, params: Record<string, number>) => PluginInstance;
}

/**
 * Butterworth, and why it is not 0.707.
 *
 * Web Audio reads `Q` on a LOWPASS or HIGHPASS in DECIBELS, not as a Q
 * factor: alpha = sin(w0) / (2 · 10^(Q/20)).  So the 0.707 that everybody
 * types, meaning maximally flat, is 10^(0.707/20) = 1.085 — a small
 * resonant peak just under the corner.  Measured, a lowpass at 15 kHz
 * written that way reads +0.71 dB AT its own corner where Butterworth is
 * −3.01, and is still +1.5 dB an octave into its own stopband.
 *
 * Harmless in most places and not in two: inside a feedback loop it
 * multiplies the loop gain at one frequency (the plate reverb found this
 * first — a 0.99 loop with a 1 dB peak has a loop gain of 1.11 there, which
 * is an oscillator), and in any device whose whole claim is where its
 * response ends.
 *
 * Peaking, notch, bandpass and allpass take a real Q factor; only lowpass
 * and highpass are in decibels.  Shelves ignore Q entirely.
 */
export const BUTTERWORTH_Q = -3.0103;
/**
 * What a `WaveShaper`'s oversampling and a compressor's look-ahead cost in
 * time — and the answer is a property of the RENDERER, not of the standard.
 *
 * The Web Audio spec says a shaper may oversample and says nothing about
 * latency, and says a compressor has look-ahead without saying how much.  So
 * both were measured, in both renderers this code runs in, by
 * cross-correlating broadband noise against the same noise through an
 * IDENTITY curve.  They do not agree:
 *
 *                        Chromium            node-web-audio-api
 *                        (the app)           (the offline suite)
 *   WaveShaper '4x'      192                 128
 *   WaveShaper '2x'      128                 128
 *   DynamicsCompressor   264 / 288 /         384 / 384 /
 *     at 44.1/48/88.2/96   529 / 576           640 / 640
 *
 * Chromium truncates six milliseconds to whole samples; node rounds the same
 * six milliseconds UP to whole render quanta.  Correlation at the compressor's
 * answer is 1.000 under node and 0.994 under Chromium, so it is a pure delay
 * in one and a delay plus a little filtering in the other — either way it is
 * a delay, measured with the threshold at 0 and the ratio at 1, which is no
 * compression at all.
 *
 * The method is the finding as much as the numbers are.  An IMPULSE through
 * the same shaper peaks at sample 108 under node, and 108 is not the delay:
 * the up and down filters are minimum-phase, so the peak of their response
 * arrives ahead of the group delay.  Aligning a dry path to 108 left twenty
 * samples of error and made a fifty-per-cent blend read 13 dB DOWN — worse
 * than not aligning it at all.
 *
 * It matters in two places and is invisible everywhere else:
 *
 *   · a device that blends a DRY path around an oversampled shaper combs,
 *     because the two sides arrive milliseconds apart
 *   · a device that declares zero latency puts its whole track that far
 *     behind the others, and the DAW's delay compensation believes it
 *
 * The defaults below are CHROMIUM's, because that is what the product runs:
 * the preview and the bounce are both the renderer process, so they agree
 * with each other whether or not anything ever probes.  `probeRendererLatency`
 * measures the host and installs what it finds, and `renderSession` awaits it
 * — which is how the offline suite, running on the other renderer, aligns to
 * its own 128 instead of to Chromium's 192.
 */
const CHROMIUM_OVERSAMPLE_4X = 192;
const CHROMIUM_OVERSAMPLE_2X = 128;

/** The look-ahead a `DynamicsCompressorNode` costs, in seconds. */
export const DYNAMICS_LOOKAHEAD_SEC = 0.006;

/** What the host actually measured, per sample rate; empty until probed. */
const measured = new Map<number,
  { oversample4x: number; oversample2x: number; dynamics: number }>();

/**
 * A delay in seconds that is a WHOLE number of samples at this rate.
 *
 * A device whose latency is a parameter has to delay by exactly what
 * `latencyFor` rounds to, or the difference comes back as a comb: the
 * compensation lines the other paths up against the declared integer while
 * the delay line interpolates to the fraction it was given.
 */
export function wholeSamplesSec(ctx: BaseAudioContext, ms: number): number {
  return Math.round((ms / 1000) * ctx.sampleRate) / ctx.sampleRate;
}

/** How late an oversampled (`4x`) shaper is, in this renderer. */
export function oversampleLatencySamples(sampleRate: number): number {
  return measured.get(sampleRate)?.oversample4x ?? CHROMIUM_OVERSAMPLE_4X;
}

/**
 * How late a `2x` shaper is — which is NOT the `4x` number.
 *
 * The table above has said 128 against 192 all along, and there was no way to
 * ask for it: a device with a `2x` shaper declared the `4x` figure because
 * that was the only function there was.  Under the offline renderer the two
 * are both 128 and the mistake is invisible; in Chromium, which is what the
 * product runs, it is 64 samples of latency a device claims and does not
 * have, and the compensation believes it and plays that track early.
 */
export function oversample2xLatencySamples(sampleRate: number): number {
  return measured.get(sampleRate)?.oversample2x ?? CHROMIUM_OVERSAMPLE_2X;
}

/** How late a `DynamicsCompressorNode` is, in this renderer, at a rate. */
export function dynamicsLatencySamples(sampleRate: number): number {
  return measured.get(sampleRate)?.dynamics
    ?? Math.floor(DYNAMICS_LOOKAHEAD_SEC * sampleRate);
}

/** What a probe found, for a check that wants to state it. */
export function probedLatency(
  sampleRate: number,
): { oversample4x: number; oversample2x: number; dynamics: number } | null {
  return measured.get(sampleRate) ?? null;
}

const inFlight = new Map<number, Promise<void>>();

/**
 * How well a wet path has to line up with its dry before the lag is believed.
 *
 * A 4x shaper reads 0.94 and a compressor 1.00, so this is not close to
 * anything real.  What it rejects is a correlation that peaked on noise: the
 * search takes the best lag over a thousand of them and, with nothing to
 * beat, "best" is wherever the rubbish happened to line up.
 */
const MIN_PROBE_CORRELATION = 0.75;

/**
 * Whether a set of probe readings is worth installing.
 *
 * Its own function so the rule can be asked directly: the condition it
 * replaces was an inline `some(...)` that no check could reach, because with
 * the measurement fixed every real reading sails past it.  What it guards
 * against is the reading that does not — a best-of-a-thousand-lags search
 * with nothing to find, which is what an eighth of a second of noise gives
 * you when the reference has moved.
 */
export function probeIsTrustworthy(readings: readonly { r: number }[]): boolean {
  return readings.length > 0 && readings.every((m) => m.r >= MIN_PROBE_CORRELATION);
}

/**
 * Measure this renderer's shaper and compressor latency, once per rate.
 *
 * Cheap enough to await before a render — three offline passes over an eighth
 * of a second — and cached, so a session pays for it once.  A renderer with
 * no `OfflineAudioContext` (a test that only touches the model) leaves the
 * defaults in place rather than throwing.
 *
 * ── Why the dry is a CHANNEL and not its own render ───────────────────
 *
 * It used to render the dry signal in a context of its own and correlate the
 * three wet renders against it.  About one run in forty-five, under the
 * offline renderer, that dry render came back three render quanta late — the
 * source started 384 samples in — and every lag was then measured against a
 * reference that had moved.  Caught and measured:
 *
 *     dry render late by            384
 *     lags against that dry         586, 586, 0
 *     lags against the signal fed in 128, 128, 384
 *
 * The right answers were in the room the whole time; the reference was the
 * thing that slipped.  So dry and wet now come out of ONE render, as two
 * channels: whatever the source does at the start it does to both, and a
 * shift they share cancels in the correlation instead of becoming the
 * answer.
 */
export function probeRendererLatency(sampleRate: number): Promise<void> {
  const already = inFlight.get(sampleRate);
  if (already) return already;
  const run = (async (): Promise<void> => {
    const Offline = (globalThis as { OfflineAudioContext?: typeof OfflineAudioContext })
      .OfflineAudioContext;
    if (!Offline) return;
    const n = Math.round(sampleRate / 8);
    /** One render, two channels: the signal untouched, and the signal through
     *  whatever is being measured. */
    const renderPair = async (
      build: (ctx: BaseAudioContext, src: AudioBufferSourceNode) => AudioNode,
    ): Promise<{ dry: Float32Array; wet: Float32Array }> => {
      const ctx = new Offline(2, n, sampleRate);
      const buffer = ctx.createBuffer(1, n, sampleRate);
      const data = buffer.getChannelData(0);
      // Deterministic, so a probe is the same measurement every time.
      let seed = 12345;
      for (let i = 0; i < n; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        data[i] = (seed / 0x7fffffff) * 2 - 1;
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const merge = ctx.createChannelMerger(2);
      const bypass = ctx.createGain();
      src.connect(bypass);
      bypass.connect(merge, 0, 0);
      build(ctx, src).connect(merge, 0, 1);
      merge.connect(ctx.destination);
      src.start();
      const out = await ctx.startRendering();
      return { dry: out.getChannelData(0), wet: out.getChannelData(1) };
    };
    const lagOf = (dry: Float32Array, wet: Float32Array): { lag: number; r: number } => {
      let best = { lag: 0, r: -2 };
      const from = Math.round(n * 0.1);
      const to = n - 1600;
      for (let lag = 0; lag <= 1024; lag++) {
        let num = 0, da = 0, db = 0;
        for (let i = from; i < to; i++) {
          const x = dry[i] ?? 0;
          const y = wet[i + lag] ?? 0;
          num += x * y; da += x * x; db += y * y;
        }
        const r = num / Math.sqrt(Math.max(1e-30, da * db));
        if (r > best.r) best = { lag, r };
      }
      return best;
    };
    try {
      const identityShaper = (
        ctx: BaseAudioContext, src: AudioBufferSourceNode, oversample: OverSampleType,
      ): AudioNode => {
        const w = ctx.createWaveShaper();
        const size = 4096;
        const curve = new Float32Array(size);
        for (let i = 0; i < size; i++) curve[i] = (i / (size - 1)) * 2 - 1;
        w.curve = curve;
        w.oversample = oversample;
        src.connect(w);
        return w;
      };
      const measure = async (
        build: (ctx: BaseAudioContext, src: AudioBufferSourceNode) => AudioNode,
      ): Promise<{ lag: number; r: number }> => {
        const { dry, wet } = await renderPair(build);
        return lagOf(dry, wet);
      };
      const shaped = await measure((ctx, src) => identityShaper(ctx, src, '4x'));
      const shapedTwice = await measure((ctx, src) => identityShaper(ctx, src, '2x'));
      const squeezed = await measure((ctx, src) => {
        const c = ctx.createDynamicsCompressor();
        c.threshold.value = 0;
        c.ratio.value = 1;
        c.knee.value = 0;
        src.connect(c);
        return c;
      });

      // A lag is only worth installing if the two paths are recognisably the
      // same signal.  Anything else is the search's best guess at noise, and
      // installing one of those is how a wrong number gets believed by every
      // dry path in the rack.  Left uninstalled, the documented defaults
      // stand and the next caller measures again.
      if (!probeIsTrustworthy([shaped, shapedTwice, squeezed])) {
        inFlight.delete(sampleRate);
        return;
      }
      measured.set(sampleRate, {
        oversample4x: shaped.lag,
        oversample2x: shapedTwice.lag,
        dynamics: squeezed.lag,
      });
    } catch {
      // A renderer that cannot do this keeps the documented defaults, and is
      // allowed to be asked again rather than remembered as a failure.
      inFlight.delete(sampleRate);
    }
  })();
  inFlight.set(sampleRate, run);
  return run;
}

/**
 * A delay that puts a dry path level with a wet one that has been through an
 * oversampled shaper.
 *
 * Without it a blend is a comb filter with a percentage on it: the two sides
 * arrive milliseconds apart, and at fifty per cent they cancel rather than
 * sum.  Every parallel saturator in this rack had that, and none of them
 * looked wrong.
 */
export function oversampleAlign(ctx: BaseAudioContext): DelayNode {
  const d = ctx.createDelay(0.05);
  d.delayTime.value = oversampleLatencySamples(ctx.sampleRate) / ctx.sampleRate;
  return d;
}

/**
 * One side of a crossover that will be SUMMED BACK, as Linkwitz-Riley.
 *
 * Two cascaded Butterworth sections, which is the only arrangement that adds
 * up to one — and the reason is worth keeping, because the obvious choice is
 * wrong in a way that does not look wrong.
 *
 * A single Butterworth lowpass and highpass at the same corner do NOT sum
 * flat.  Their sum is (s² + ω0²)/(s² + ω0 s/Q + ω0²), whose numerator is zero
 * at the corner FOR ANY Q: the two halves arrive ninety degrees either side
 * of the input and cancel completely.  Measured across a pair at 2 kHz, the
 * sum reads −157 dB at the corner and is still 10 dB down half an octave
 * away — and it is the same hole at every Q, so no amount of tuning closes
 * it.  Cascaded, the same measurement reads 0.0 dB everywhere.
 *
 * `order` is how many sections a side gets: 2 is Linkwitz-Riley and sums
 * flat, 1 is the single pair and does not.
 */
export function crossoverSide(
  ctx: BaseAudioContext, kind: 'lowpass' | 'highpass', hz: number, order = 2,
): { input: BiquadFilterNode; output: BiquadFilterNode; setHz: (v: number) => void } {
  const sections: BiquadFilterNode[] = [];
  for (let i = 0; i < Math.max(1, order); i++) {
    const f = ctx.createBiquadFilter();
    f.type = kind;
    f.frequency.value = hz;
    f.Q.value = BUTTERWORTH_Q;
    if (sections.length > 0) sections[sections.length - 1]!.connect(f);
    sections.push(f);
  }
  return {
    input: sections[0]!,
    output: sections[sections.length - 1]!,
    setHz: (v) => { for (const f of sections) f.frequency.value = v; },
  };
}

/**
 * A `ChannelSplitter` that does not throw half a mono signal away.
 *
 * A splitter's `channelInterpretation` is fixed at `discrete` and cannot be
 * set — assigning to it throws — so a MONO source reaching one fills channel
 * 0 and leaves channel 1 silent.  Every mid/side device here is built on a
 * splitter, and on a mono track each of them answered with a left-only
 * signal: the side comes out as half the input instead of zero, and
 * L = M + S is the whole thing while R = M − S is nothing.
 *
 * Measured in Chromium, a mono tone through a bare splitter with channel 1
 * taken out: left −0.00 dB, right −230.97 dB.  Through this one: both −0.00.
 *
 * The offline renderer these tests run in up-mixes on its own and shows none
 * of it, which is why the check that guards this is structural.
 */
export function stereoSplit(
  ctx: BaseAudioContext,
): { input: GainNode; splitter: ChannelSplitterNode } {
  const input = ctx.createGain();
  input.channelCount = 2;
  input.channelCountMode = 'explicit';
  input.channelInterpretation = 'speakers';
  const splitter = ctx.createChannelSplitter(2);
  input.connect(splitter);
  return { input, splitter };
}

export const dbToGain = (db: number): number => (db <= -144 ? 0 : Math.pow(10, db / 20));

/** Wrap a processing chain with a bypass path that keeps latency identical. */
/** Longest bypass alignment this kit will hold — well past the rack's worst. */
const BYPASS_DELAY_MAX_SEC = 0.05;

/**
 * Fade before the wet path is cut loose, so bypassing is not a click.
 *
 * 20 ms is long enough that the step is inaudible and short enough that the
 * button still feels immediate.  The disconnect waits for it plus a margin,
 * because a `setTimeout` in a busy renderer runs late and cutting the path
 * while the ramp is still running is the click this exists to avoid.
 */
const BYPASS_FADE_SEC = 0.02;
const BYPASS_DISCONNECT_MARGIN_MS = 30;

/**
 * True for an `OfflineAudioContext`.
 *
 * `startRendering` is what makes a context offline, and an `AudioContext` does
 * not have it.  The distinction matters because an offline render has no wall
 * clock: a `setTimeout` scheduled during one fires after the render has already
 * finished, so the fade-then-disconnect dance has to collapse into a single
 * step there.
 */
function isOffline(ctx: BaseAudioContext): boolean {
  return typeof (ctx as OfflineAudioContext).startRendering === 'function';
}

export function withBypass(
  ctx: BaseAudioContext,
  build: (input: GainNode, output: GainNode) => {
    setParam: (id: string, v: number) => void;
    automatable?: (id: string) => AutomatableParam | null;
    drives?: (id: string) => AutomatableParam[] | null;
    dispose?: () => void;
    sidechain?: AudioNode | null;
    setSidechainActive?: (a: boolean) => void;
    reduction?: () => number;
    analyse?: () => { lufs: number; peakDb: number };
    scope?: (left: Float32Array, right: Float32Array) => boolean;
    latencySamples?: number;
  },
): PluginInstance {
  const input  = ctx.createGain();
  const output = ctx.createGain();
  const wet    = ctx.createGain();
  const dry    = ctx.createGain();
  dry.gain.value = 0;

  // THE DEVICE IS NOT GIVEN THE NODE THE DRY PATH TAPS.
  //
  // `build` used to receive `input` itself, and `input` is also where the
  // bypass delay line below taps the dry signal.  So a device that tidied its
  // own wiring with a bare `input.disconnect()` — `amp` does, every time its
  // stage count changes — severed the dry path as collateral, and bypassing it
  // afterwards made the channel silent.  Handing `build` a separate node makes
  // that unreachable: a device can disconnect everything it was given and the
  // dry path is still there.
  //
  // It is also the switch for the second half of the bypass saving.  See
  // `disconnectFeed`.
  const feed = ctx.createGain();
  const built = build(feed, wet);
  input.connect(feed);
  let feedConnected = true;
  wet.connect(output);
  let wetConnected = true;
  let pendingDisconnect: ReturnType<typeof setTimeout> | null = null;
  // The host calls `setBypass` once at creation, to put a device into the
  // state the session saved.  That call is not a button press and must not
  // fade: a device built bypassed would otherwise be briefly audible at full
  // level while the ramp ran, which on session load is 20 ms of a reverb
  // nobody asked to hear.
  let bypassInitialised = false;

  // A BYPASSED DEVICE USED TO COST EXACTLY WHAT AN ACTIVE ONE COSTS.
  //
  // `setBypass` set `wet.gain.value = 0` and left `wet.connect(output)` in
  // place.  A gain of zero does not stop the nodes upstream of it from being
  // rendered: Web Audio skips a subgraph when it cannot reach the
  // destination, not when it is quiet.  Measured, rendering 4 s of audio
  // through one device (median of 7, this container):
  //
  //     device        no device   active   gain bypass   output disconnected
  //     shimmer            7.3     582.5         617.2                   6.5
  //     reverb             4.0     168.2         140.2                   4.0
  //     amp                4.4     209.4         238.0                   6.7
  //     mbcomp             4.1     102.0          98.0                   5.1
  //
  // So a rack of devices the user had switched off was still eating the whole
  // budget, and `offline: true` devices — which the host bypasses
  // unconditionally because they cannot run live at all — were paying full
  // price to do nothing.
  //
  // Disconnecting the INPUT INSTEAD does not work and is worse: the nodes
  // still reach the destination, so they still render, and shimmer measured
  // 705.7 ms that way.  The output side is the one that has to go — and then,
  // for the devices `disconnectFeed` is about, the input side as well.
  const connectWet = (): void => {
    if (wetConnected) return;
    wet.connect(output);
    wetConnected = true;
  };
  const disconnectWet = (): void => {
    if (!wetConnected) return;
    try {
      wet.disconnect(output);
    } catch {
      // Already gone — disconnecting twice is not an error worth raising.
    }
    wetConnected = false;
  };

  // CUTTING THE OUTPUT IS ONLY HALF OF IT.
  //
  // Unreachable nodes are not rendered, which is what `disconnectWet` buys.
  // But Chromium does not prune an `IIRFilterNode`: its tail time is infinite,
  // so it renders whether or not it can be heard AND whether or not it is fed.
  // `detectorLag` is built from six of them, which means every device with an
  // attack or a release knob keeps a live detector — eight of them here: gate,
  // upward, ducker, limiter, transient, denoise, deesser, dyneq.
  //
  // Measured in Electron's Chromium 120, ms per 4 s of audio:
  //
  //     device      active   output cut   input cut   built, unwired
  //     gate         119.9         92.0        38.4             30.0
  //     upward       128.0         95.2        42.1             28.9
  //     transient    124.4         88.1        39.7             27.9
  //     limiter       63.2         44.7        23.3             17.6
  //
  // Cutting the output alone left a bypassed gate at 92 ms — three quarters of
  // its active cost — because the signal still ran through the detector on its
  // way to nothing.  Cutting the feed as well takes it to the floor.  The floor
  // is not zero and no bypass can reach it: the nodes exist, so they render.
  // Only not building them, or tearing them down, gets below it.
  const connectFeed = (): void => {
    if (feedConnected) return;
    input.connect(feed);
    feedConnected = true;
  };
  const disconnectFeed = (): void => {
    if (!feedConnected) return;
    try {
      input.disconnect(feed);
    } catch {
      // Already gone.
    }
    feedConnected = false;
  };

  // Bypass must not change alignment: the dry signal goes through a delay
  // line the HOST sets to whatever this device declares, so bypassing a
  // look-ahead limiter does not shift the channel forward by four
  // milliseconds.
  //
  // The host sets it because the host is where the declaration lives.  Three
  // devices used to build this delay themselves out of their own arithmetic,
  // which is a second copy of a number that is already in `latencyFor` — and
  // the copies had already drifted: `rotary` delayed its rotors' four
  // milliseconds on bypass and forgot the shaper's quantum, so bypassing it
  // moved the track by the part it forgot.  Nine other latent devices had no
  // bypass delay at all.
  const bypassLine = ctx.createDelay(BYPASS_DELAY_MAX_SEC);
  input.connect(bypassLine).connect(dry);
  dry.connect(output);

  return {
    input,
    output,
    sidechain: built.sidechain ?? null,
    latencySamples: built.latencySamples ?? 0,
    setParam: built.setParam,
    ...(built.automatable ? { automatable: built.automatable } : {}),
    ...(built.drives ? { drives: built.drives } : {}),
    setBypass: (bypassed) => {
      if (pendingDisconnect !== null) {
        clearTimeout(pendingDisconnect);
        pendingDisconnect = null;
      }

      // Offline has no wall clock to fade against and nobody listening; the
      // first call is initialisation rather than a button press.  Both are one
      // step.
      const snap = isOffline(ctx) || !bypassInitialised;
      bypassInitialised = true;
      if (snap) {
        wet.gain.value = bypassed ? 0 : 1;
        dry.gain.value = bypassed ? 1 : 0;
        if (bypassed) { disconnectWet(); disconnectFeed(); } else { connectFeed(); connectWet(); }
        return;
      }

      // Reconnect BEFORE ramping up, or the first 20 ms of the device is
      // missing; ramp down BEFORE disconnecting, or the cut is a click.  The
      // feed goes back first: a device fed one quantum late starts its fade-in
      // from whatever was in its delay lines, which on a reverb is the tail it
      // had when it was switched off.
      if (!bypassed) { connectFeed(); connectWet(); }

      const now = ctx.currentTime;
      const to = (p: AudioParam, target: number): void => {
        p.cancelScheduledValues(now);
        p.setValueAtTime(p.value, now);
        p.linearRampToValueAtTime(target, now + BYPASS_FADE_SEC);
      };
      to(wet.gain, bypassed ? 0 : 1);
      to(dry.gain, bypassed ? 1 : 0);

      if (bypassed) {
        pendingDisconnect = setTimeout(() => {
          pendingDisconnect = null;
          // Both at the same moment: cutting the feed first would silence a
          // reverb's tail mid-fade, which is the click the fade exists to
          // avoid.
          disconnectWet();
          disconnectFeed();
        }, BYPASS_FADE_SEC * 1000 + BYPASS_DISCONNECT_MARGIN_MS);
      }
    },
    setBypassLatency: (samples) => {
      bypassLine.delayTime.value =
        Math.min(BYPASS_DELAY_MAX_SEC, Math.max(0, samples) / ctx.sampleRate);
    },
    setSidechainActive: built.setSidechainActive ?? (() => { /* no key input */ }),
    // Forwarded explicitly, and every one of these has to be listed here or
    // it is silently dropped: the meter reads null forever and looks like a
    // device that is not working hard, or a scope stays empty and looks like
    // silence.  TypeScript does not catch the omission, because a builder
    // returning an extra key through a conditional spread is not an object
    // literal and so escapes the excess-property check.  `plugin-rack` has a
    // check that every optional member a builder returns survives this.
    ...(built.reduction ? { reduction: built.reduction } : {}),
    ...(built.analyse ? { analyse: built.analyse } : {}),
    ...(built.scope ? { scope: built.scope } : {}),
    dispose: () => {
      // A pending disconnect holds this closure, and the closure holds the
      // whole device.  Leaving it armed keeps a disposed rack alive until it
      // fires.
      if (pendingDisconnect !== null) {
        clearTimeout(pendingDisconnect);
        pendingDisconnect = null;
      }
      built.dispose?.();
    },
  };
}

/** |x| shaper — the first stage of every detector here. */
export function absShaper(ctx: BaseAudioContext, points = 1025): WaveShaperNode {
  // ODD, and that is the whole of it.  A WaveShaper interpolates linearly
  // between curve points, and |x| is piecewise linear — so a curve with a
  // point exactly AT zero reproduces it exactly, at every level, forever.
  // A curve with an even number of points has no such point: the two either
  // side of zero hold the same value, interpolation between them is flat, and
  // the rectifier reports that value for everything quieter than it.
  //
  // At the 1024 points this used to have, that floor was 2/1023 → 9.77e-4,
  // and measured it is exactly what every detector in this app was doing:
  //
  //     tone at  -40 dBFS   detector read -43.9 dBFS   (2A/π, correct)
  //     tone at  -60 dBFS   detector read -60.2 dBFS
  //     tone at  -70 dBFS   detector read -60.2 dBFS
  //     tone at  -80 dBFS   detector read -60.2 dBFS
  //
  // Every dynamics device here shares this rectifier, so below −60 dBFS all
  // of them were looking at a constant — a gate with its threshold at −70 dB
  // could never close, and an upward compressor, whose entire job is down
  // there, could not work at all.
  const n = Math.max(3, points % 2 === 0 ? points + 1 : points);
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) curve[i] = Math.abs((i / (n - 1)) * 2 - 1);
  const shaper = ctx.createWaveShaper();
  shaper.curve = curve;
  shaper.oversample = 'none';
  return shaper;
}

/**
 * Static compressor transfer curve as a WaveShaper: envelope in → gain
 * multiplier out.  Only the positive half is ever exercised (the input is a
 * rectified envelope), and the negative half mirrors it so the shaper stays
 * well-defined.
 */
export function makeGainCurve(
  ctx: BaseAudioContext, thresholdDb: number, ratio: number, ceiling = false,
): WaveShaperNode {
  const n = 2048;
  const curve = new Float32Array(n);
  const thr = dbToGain(thresholdDb);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const env = Math.abs(x);
    let g = 1;
    if (env > thr && thr > 0) {
      g = ceiling
        ? thr / env                                  // hard ceiling (limiter)
        : Math.pow(env / thr, 1 / Math.max(1, ratio) - 1);
      g = Math.max(0, Math.min(1, g));
    }
    curve[i] = g;
  }
  const shaper = ctx.createWaveShaper();
  shaper.curve = curve;
  shaper.oversample = 'none';
  return shaper;
}

/**
 * Soft-saturation transfer curve: unity below the knee, tanh bend to full
 * scale above it, with an optional even-harmonic bias.
 *
 * `driveDb` is how far BELOW full scale the bend starts, which is what makes
 * it a drive in decibels: 0 passes everything straight through, 12 saturates
 * what is above −12 dBFS, 24 what is above −24.
 *
 * Why the drive is a property of the CURVE and not a gain in front of it.
 * This used to be `tanh(1.6·x) / tanh(1.6)`, a fixed array, and `saturation`
 * drove up to 24 dB of gain into it.  A WaveShaper's domain is [−1, 1] and it
 * CLAMPS outside that, so every sample past full scale landed on the last
 * entry — a flat top.  The device labelled Saturation became a hard clipper
 * as soon as the Drive knob left its floor, and a hard clip is the one thing
 * oversampling cannot save you from.  Measured at mix 1 on a 7 kHz tone, the
 * images folding back down read −145 dB at Drive 0 and 6, then −68.9, −58.8
 * and −37.2 dB at 12, 18 and 24.  Tube Drive, whose drive IS a curve
 * parameter, sits at −84 dB at full drive in the same renderer with the same
 * oversampling: the architecture was the difference, not the filter.
 *
 * The old normalisation was wrong in the same way the clipper's was: dividing
 * by `tanh(1.6)` makes the curve pass through 1 at x = 1, but leaves the slope
 * at the origin at 1.6/tanh(1.6) = 1.736, so the curve carried +4.79 dB of
 * gain.  At Drive 0 a −6 dBFS tone came out at −2.83 dBFS with 4.6 % THD: the
 * knob's minimum was already distorting.
 *
 * Unity below the knee and an asymptote at full scale cannot both hold for a
 * plain tanh — the slope at the origin and the value at 1 are one number —
 * which is why this is a knee family, the same one `clipCurve` uses.  It also
 * fixes what the drive can do: with the level preserved, only material ABOVE
 * the knee is coloured.  A −18 dBFS sine comes back at 0.03 % THD with Drive
 * at 24, while a full-scale one runs 0 % → 6.6 % across the range and its RMS
 * never moves more than 1.62 dB.  That is what level-preserving saturation
 * is: it works on what is loud, and a quiet track needs level into it rather
 * than more Drive.
 *
 * Odd length, which for this curve is load-bearing and for `clipCurve` is
 * not: a bias makes the shape ASYMMETRIC, and an even-length grid has no
 * entry at the origin, so silence comes back as the midpoint of the two
 * nearest.  Measured at bias 0.4, that midpoint is 5e-8 — small, and the
 * reason it is small is that this shape's slope is continuous at zero.  Where
 * the slope JUMPS it is not small: `pickupCurve` measured 4.48e-4, a constant
 * on the bus for as long as the voice stayed connected.
 */
export function tanhCurve(bias = 0, driveDb = 0): Float32Array<ArrayBuffer> {
  const n = 4097;
  const curve = new Float32Array(n);
  const knee = Math.min(1, dbToGain(-Math.max(0, driveDb)));
  const soft = 1 - knee;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const biased = x + bias * x * x * 0.5;
    const u = Math.abs(biased);
    const shaped = u <= knee ? u
      : soft < 1e-6 ? Math.min(u, 1)
      : knee + soft * Math.tanh((u - knee) / soft);
    curve[i] = Math.sign(biased) * Math.min(1, shaped);
  }
  return curve;
}

/**
 * Map a detector signal to a GAIN DELTA, reacting to only one polarity.
 * The transient designer uses two of these — one for attacks (positive
 * difference) and one for sustain (negative) — summed onto the same gain.
 */
export function halfWaveGainCurve(amount: number, side: 'positive' | 'negative'): Float32Array<ArrayBuffer> {
  const n = 2048;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const active = side === 'positive' ? Math.max(0, x) : Math.max(0, -x);
    curve[i] = active * amount;
  }
  return curve;
}

/**
 * Downward-expansion curve: unity above the threshold, falling away below it.
 * This is what a broadband denoiser actually is — the noise floor sits under
 * the threshold and gets pushed down, the performance sits above it and is
 * untouched.
 */
export function makeExpanderCurve(
  thresholdDb: number, ratio: number, floorGain = 0.05,
): Float32Array<ArrayBuffer> {
  const n = 2048;
  const curve = new Float32Array(n);
  const thr = dbToGain(thresholdDb);
  for (let i = 0; i < n; i++) {
    const env = Math.abs((i / (n - 1)) * 2 - 1);
    let g = 1;
    if (env < thr && thr > 0) {
      g = Math.pow(Math.max(env, 1e-5) / thr, Math.max(0, ratio - 1));
      g = Math.max(floorGain, Math.min(1, g));
    }
    curve[i] = g;
  }
  return curve;
}

/**
 * Envelope → dB REDUCTION curve, for a device that drives a filter's gain
 * (which is expressed in dB) rather than a linear VCA.
 */
export function makeDbReductionCurve(
  thresholdDb: number, ratio: number, maxCutDb: number,
): Float32Array<ArrayBuffer> {
  const n = 2048;
  const curve = new Float32Array(n);
  const thr = dbToGain(thresholdDb);
  for (let i = 0; i < n; i++) {
    const env = Math.abs((i / (n - 1)) * 2 - 1);
    let cut = 0;
    if (env > thr && thr > 0) {
      const overDb = 20 * Math.log10(env / thr);
      cut = -overDb * (1 - 1 / Math.max(1, ratio));
      cut = Math.max(maxCutDb, cut);
    }
    // Normalised so the caller can scale it back up to dB with a gain node.
    curve[i] = cut / Math.max(1, Math.abs(maxCutDb));
  }
  return curve;
}

/**
 * Where a saturator's output is coupled, in hertz.
 *
 * Low on purpose.  The job is to remove a CONSTANT, and a highpass has no
 * gain at zero whatever its corner, so the corner is chosen for what it does
 * to the music instead: at 5 Hz a 30 Hz fundamental loses 0.0003 dB, and the
 * phase rotation that would otherwise reshape a waveform's crest stays below
 * the audible band.  Measured elsewhere in this repo, a 20 Hz second-order
 * corner moved one instrument patch's TRUE PEAK by 1.33 dB while leaving its
 * loudness exactly where it was.
 */
const DC_BLOCK_HZ = 5;

/**
 * An output coupling: the thing a saturator needs and a WaveShaper has not
 * got.
 *
 * A curve that is asymmetric on purpose — which is what makes the even
 * harmonics these devices exist for — is asymmetric about zero, so it has a
 * mean.  Measured on a 220 Hz tone at 0.3 through each device's own graph,
 * DC against the output's own RMS:
 *
 *     tube          -5.3 dB at its DEFAULTS, -4.5 at full drive
 *     amp           -9.2 dB with the cabinet switched off
 *     tapedelay    -18.7 dB, and inside its feedback loop
 *     saturation   -20.5 dB with Bias at either end
 *
 * Constant offset eats headroom where no meter shows it, biases the peak a
 * limiter sees — an asymmetric waveform reaches its ceiling on one side
 * first — and in a feedback loop it accumulates.  Real valve and tape
 * circuits are capacitor-coupled at every stage for exactly this reason.
 */
export function dcBlock(ctx: BaseAudioContext, hz = DC_BLOCK_HZ): IIRFilterNode {
  // A one-pole `y = x - x[-1] + r * y[-1]`, and NOT a biquad highpass.
  //
  // Measured in the renderer the user actually hears, a constant of 0.5 under
  // a tone, through nothing but the filter:
  //
  //                      5 Hz      10 Hz     20 Hz
  //     biquad         -55.6 dB   -95.8 dB  -92.2 dB
  //     one pole      -196.9 dB  -216.7 dB -192.9 dB
  //
  // A biquad at 5 Hz puts its poles so close to z = 1 that Chromium cannot
  // hold them: it rejects a constant by 56 dB and no more, which is a tenth
  // of the job.  `node-web-audio-api` removes the same constant completely,
  // so a Node-only test would have called this fixed — the same shape of
  // mistake as a WebAudio cycle's extra render quantum, which also only
  // appears in one implementation.
  const r = 1 - (2 * Math.PI * hz) / Math.max(1, ctx.sampleRate);
  return ctx.createIIRFilter([1, -1], [1, -Math.min(0.999999, Math.max(0, r))]);
}

/**
 * A WaveShaper's curve may only be assigned once, so a parameter change that
 * reshapes the transfer function has to REPLACE the node.  This helper keeps
 * that swap in one place instead of scattering rewiring through every plugin.
 */
export function makeShaper(
  ctx: BaseAudioContext, curve: Float32Array<ArrayBuffer>,
  oversample: OverSampleType = 'none',
): WaveShaperNode {
  const shaper = ctx.createWaveShaper();
  shaper.curve = curve;
  shaper.oversample = oversample;
  return shaper;
}

// ── Wet / dry ─────────────────────────────────────────────────────────────────

/**
 * A wet/dry blend whose control is ONE AudioParam, so a lane can ride it.
 *
 * The obvious way — `wet.gain.value = m; dry.gain.value = 1 - m` — writes two
 * parameters from one knob, and there is no way to hand an automation lane
 * "both of those".  So the knob becomes a signal instead: a DC source scaled
 * by `mix`, fed into `wet.gain`, and subtracted from a second DC of 1 into
 * `dry.gain`.  One AudioParam (`mix`) now moves both sides at audio rate, in
 * the offline render exactly as live.
 *
 * The DC is a looping buffer of ones rather than a `ConstantSourceNode`, for
 * the same reason the reverbs use one: the buffer source exists in every
 * implementation this engine renders in, including the self-tests'.
 *
 * The blend is LINEAR, matching what these devices did before — this exists
 * to make the existing control automatable, not to change how it sounds.
 */
export interface WetDry {
  /** Wet path in.  Its gain is driven by the control; do not write it. */
  wet: GainNode;
  /** Dry path in.  Its gain is `1 - mix`; do not write it. */
  dry: GainNode;
  /** The single automatable control, 0 = dry, 1 = wet. */
  mix: AudioParam;
  setMix: (value01: number) => void;
  dispose: () => void;
}

export interface WetDryOptions {
  /**
   * How far the dry side falls as the wet side rises: `dry = 1 - mix × slope`.
   *
   * 1 is a true crossfade.  The chorus uses 0.5, so a fully wet setting still
   * carries half the original — without it the body drops out of the sound
   * at the top of the knob.
   */
  drySlope?: number;
}

export function wetDry(
  ctx: BaseAudioContext, mix01: number, options: WetDryOptions = {},
): WetDry {
  const dc = (value: number): GainNode => {
    const buffer = ctx.createBuffer(1, 128, ctx.sampleRate);
    buffer.getChannelData(0).fill(1);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = value;
    source.connect(gain);
    source.start(0);
    sources.push(source);
    return gain;
  };
  const sources: AudioBufferSourceNode[] = [];

  const clamped = Math.max(0, Math.min(1, mix01));
  const control = dc(clamped);            // carries `mix`
  const unity = dc(1);                    // carries 1
  const invert = ctx.createGain();
  invert.gain.value = -(options.drySlope ?? 1);

  const wet = ctx.createGain();
  const dry = ctx.createGain();
  // Both start at zero: the value arrives entirely through the control
  // signals, so there is never a moment where the knob and the graph disagree.
  wet.gain.value = 0;
  dry.gain.value = 0;

  control.connect(wet.gain);
  unity.connect(dry.gain);
  control.connect(invert).connect(dry.gain);

  return {
    wet,
    dry,
    mix: control.gain,
    setMix: (value) => { control.gain.value = Math.max(0, Math.min(1, value)); },
    dispose: () => {
      for (const source of sources) { try { source.stop(); } catch { /* already stopped */ } }
    },
  };
}

export interface Smoother {
  input: AudioNode;
  output: AudioNode;
  setTimeMs: (timeMs: number) => void;
}

/**
 * The envelope follower behind a level detector.
 *
 * Four poles, not one, and never faster than `DETECTOR_MIN_MS`.
 *
 * A single pole at the requested time constant is what a detector "should" be,
 * and it is why the compressor screamed: ask for a 0.1 ms attack and the
 * filter sits at 1591 Hz, so the ripple of the rectified waveform itself walks
 * straight into the gain stage.  That is not compression, it is ring
 * modulation, and on a vocal it is unlistenable.
 *
 * A rectified 100 Hz tone ripples at 200 Hz.  Four poles at the 60 Hz ceiling
 * put that 45 dB down, measured, while still settling in 8.96 ms — and 8.96 ms
 * is therefore the fastest any knob here can honestly offer.  Every device's
 * own minimum is at or above it, so nothing is clamped behind the user's back.
 *
 * The lag is rebuilt rather than retuned because its coefficients are fixed
 * when it is made; the input and output gains stay put so callers never have
 * to re-wire.
 *
 * The output carries π/2, and that is the calibration.  A rectified sine
 * averages to 2A/π, so a detector that stops there reports every sine
 * 3.92 dB under its own amplitude — and every device that compares this
 * against a threshold marked in decibels is wrong by that much.  Measured,
 * before this:
 *
 *     ducker set to −24 dB      started ducking at −20.1 dB
 *     limiter set to −6 dB      let a 0 dBFS sine out at −2.07 dB
 *
 * The limiter is the one that makes it a defect rather than an offset: a
 * ceiling is a promise, and it was passing min(3.92, input − ceiling) over
 * the number on the panel.  π/2 puts a sine back where the meter says it is.
 *
 * Anything with a different crest factor lands somewhere else — a square
 * reads 1.96 dB high — and that is what an average-responding detector IS.
 * It is the right kind here: these devices act on how loud a passage is, and
 * the limiter has a `lookaheadMs` and a true-peak stage for what peaks do.
 */
/**
 * Where the detector's worklet lives, and whether a context has it.
 *
 * Relative, like the recorder and stream worklets, because the renderer is
 * served from a dev server in development and from file:// in a packaged
 * build and only a relative URL resolves under both.
 */
export const DETECTOR_WORKLET_URL = './daw-detector.worklet.js';

const detectorReady = new WeakSet<BaseAudioContext>();
const detectorPending = new WeakMap<BaseAudioContext, Promise<boolean>>();

/**
 * Register the detector worklet on this context, once.
 *
 * Resolves false where worklets are unavailable or the module will not load,
 * and that is not an error — `envelopeFollower` and `smoother` then build the
 * native cascade they always did.  The worklet is 4.7–6.6× cheaper (the
 * numbers are in the worklet file), so this is worth calling; nothing is worth
 * breaking over it not being called.
 */
export async function ensureDetectorWorklet(
  ctx: BaseAudioContext,
  // Overridable for the selftests, which run in `node-web-audio-api` and
  // resolve the module from the filesystem rather than from the page.  The
  // default is the only URL the app itself ever uses.
  url: string = DETECTOR_WORKLET_URL,
): Promise<boolean> {
  if (detectorReady.has(ctx)) return true;
  const pending = detectorPending.get(ctx);
  if (pending) return await pending;
  if (typeof AudioWorkletNode === 'undefined' || !('audioWorklet' in ctx)) return false;
  const attempt = (async (): Promise<boolean> => {
    try {
      await (ctx as AudioContext).audioWorklet.addModule(url);
      detectorReady.add(ctx);
      return true;
    } catch {
      // A packaged build that did not ship the file, a renderer without
      // worklets, a context closed mid-load: all of them mean "use the nodes".
      return false;
    }
  })();
  detectorPending.set(ctx, attempt);
  return await attempt;
}

/** True when `envelopeFollower` and `smoother` will build the worklet here. */
export function detectorWorkletReady(ctx: BaseAudioContext): boolean {
  return detectorReady.has(ctx);
}

/** The one-pole coefficient a detector asked to settle in `timeMs` runs at. */
function detectorCoefficient(ctx: BaseAudioContext, timeMs: number): number {
  return 1 - Math.exp(-1 / (detectorTau(timeMs) * ctx.sampleRate));
}

/** The calibration a rectified sine needs; see `smoother`'s own comment. */
const SMOOTHER_SCALE = Math.PI / 2;
const ENVELOPE_SCALE = Math.PI / 4;

function detectorNode(
  ctx: BaseAudioContext,
  mode: 'smoother' | 'envelope',
  aFast: number,
  aSlow: number,
): AudioWorkletNode {
  return new AudioWorkletNode(ctx, 'daw-detector', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    processorOptions: {
      mode,
      poles: DETECTOR_POLES,
      aFast,
      aSlow,
      scale: mode === 'smoother' ? SMOOTHER_SCALE : ENVELOPE_SCALE,
    },
  });
}

export function smoother(ctx: BaseAudioContext, timeMs: number): Smoother {
  if (detectorWorkletReady(ctx)) {
    const node = detectorNode(ctx, 'smoother', detectorCoefficient(ctx, timeMs), 0);
    return {
      input: node,
      output: node,
      // A message rather than a rebuilt filter, and that is a repair as well
      // as a saving: the node version builds a NEW cascade for a new time, so
      // its state restarts from zero and the envelope drops out from under
      // whatever was sounding.  Here the coefficient changes and the state
      // stays where the signal left it.
      setTimeMs: (ms) => { node.port.postMessage({ aFast: detectorCoefficient(ctx, ms) }); },
    };
  }
  const input = ctx.createGain();
  const output = ctx.createGain();
  output.gain.value = Math.PI / 2;
  let lag = detectorLag(ctx, timeMs);
  input.connect(lag.input);
  lag.output.connect(output);

  return {
    input,
    output,
    setTimeMs: (ms) => {
      try { input.disconnect(lag.input); lag.output.disconnect(); } catch { /* gone */ }
      lag = detectorLag(ctx, ms);
      input.connect(lag.input);
      lag.output.connect(output);
    },
  };
}

/**
 * Poles in the detector, all of them real.
 *
 * Not a Butterworth cascade, and the difference is the whole of this block.
 * A Butterworth's poles are complex, so its step response OVERSHOOTS — about
 * 11% for four poles, which is unremarkable in a filter and ruinous in an
 * envelope.  Measured, a step from 1 down to 0.01 through the four-pole
 * Butterworth this used to be:
 *
 *     the envelope went NEGATIVE and climbed back to 0.01 from underneath
 *
 * An envelope that goes negative is not a level, and everything downstream
 * reads it as one.  On the way back up it crosses a gate's ramp from below,
 * and the gate re-opens on a signal that has already stopped: measured on a
 * burst ending into a quiet tone, the gate shut, then opened again 180 ms
 * later to −8 dB for 50 ms.  A compressor does the same thing with its gain.
 *
 * Identical real poles cannot overshoot a monotone input, ever, at any count.
 * What they cost is skirt: for the same settling time their corner sits
 * higher, so there is less rejection of the ripple the rectifier leaves.
 * Measured, a 100 Hz tone rectified (so ripple at 200 Hz) at the fastest
 * setting this allows:
 *
 *     2 real poles  −32.3 dB      6 real poles  −39.8 dB
 *     4 real poles  −39.0 dB      8 real poles  −38.2 dB
 *     the four-pole Butterworth that rang:  −45.4 dB
 *
 * Six is the best of them — more poles push the corner up faster than the
 * extra slope buys back — and it gives away 5.6 dB against a filter that
 * cannot be used as an envelope.  At any setting slower than about 50 ms the
 * ripple is below −85 dB either way.
 */
export const DETECTOR_POLES = 6;

/**
 * How long a cascade of `poles` identical one-poles takes to reach 63.2%, in
 * units of one pole's time constant.
 *
 * Solved rather than looked up: the step response of N identical poles is
 * 1 − e^(−u)·Σ u^k/k!, and this is the u where that reaches 0.632.  One pole
 * gives 1, two give 2.1456, six give 6.507 — roughly N + ½, which is not a
 * rule worth relying on, which is why it is solved.
 */
function settleFactor(poles: number): number {
  const missing = (u: number): number => {
    let sum = 0, term = 1;
    for (let k = 0; k < poles; k++) { sum += term; term *= u / (k + 1); }
    return 1 - Math.exp(-u) * sum - 0.632;
  };
  let low = 0, high = 60;
  for (let i = 0; i < 200; i++) {
    const mid = (low + high) / 2;
    if (missing(mid) < 0) low = mid; else high = mid;
  }
  return (low + high) / 2;
}

export const DETECTOR_SETTLE = settleFactor(DETECTOR_POLES);

/**
 * The fastest a detector here can honestly be asked to be.
 *
 * The ripple ceiling, and the number is inherited rather than rederived: it
 * is what the previous detector's 60 Hz corner amounted to, every device's
 * parameter minimum was moved to it, and the measurement above is taken at
 * it.  Below it the detector starts reading the rectified waveform instead of
 * its level.
 */
export const DETECTOR_MIN_MS = 8.96;

/** One pole's time constant, for a detector asked to settle in `timeMs`. */
export function detectorTau(timeMs: number): number {
  return Math.max(DETECTOR_MIN_MS, timeMs) / 1000 / DETECTOR_SETTLE;
}

/**
 * The lag every level detector in this app is built from.
 *
 * `IIRFilterNode` rather than `BiquadFilterNode`, and that is the second half
 * of this block's history.  A biquad derives its coefficients from cos(ω₀),
 * and as ω₀ goes to zero that cosine goes to one — so a detector's corner,
 * which is a fraction of a hertz, lands where the arithmetic has nothing
 * left.  Measured in Chromium, the DC gain of ONE lowpass `BiquadFilterNode`:
 *
 *     0.5 Hz  ×5.49      2 Hz  ×1.87       13.4 Hz  ×0.99
 *       1 Hz  ×12.66     3 Hz  ×1.39         20 Hz  ×1.00
 *    1.34 Hz  ×18.49     5 Hz  ×1.14         40 Hz  ×1.00
 *
 * A detector passes DC untouched or it is not a detector; at 1.34 Hz, which
 * is what a 400 ms release asks for, it multiplied it by eighteen.  The
 * offline renderer these tests run in computes the same coefficients in wider
 * arithmetic and shows none of it.  A one-pole handed its coefficient
 * directly has no cosine to lose, and both renderers agree to every digit.
 *
 * The coefficients are fixed when the node is made, so changing the time
 * means building a new lag — which is what `smoother` does.
 */
export interface DetectorLag {
  input: AudioNode;
  output: AudioNode;
}

/**
 * How many of the six poles go into one `IIRFilterNode`.
 *
 * THIS IS THE MOST EXPENSIVE OBJECT IN THE APP, and it was six nodes.
 * Measured in Electron's Chromium 120, rendering 4 s of audio (median of 5,
 * net of an empty render):
 *
 *     absShaper(32769) alone                        1.6 ms
 *     detectorLag, six one-pole nodes              58.1 ms
 *     detectorLag, three two-pole nodes            35.8 ms
 *     envelopeFollower (two lags and the shapers)  122.5 ms
 *
 * The 32,769-point rectifier curve, which looks like the extravagant thing
 * here, is not the cost.  The node count is: `IIRFilterNode` is expensive per
 * node, Chromium will not prune it at any count, and every device with an
 * attack or a release knob builds one or two of these — which is eight of the
 * ten most expensive devices in the engine.
 *
 * Six identical one-poles and three identical two-poles are the same filter.
 * A section of `poles` coincident poles at z = 1−a is
 *
 *     H(z) = aᵖ / (1 − a z⁻¹)ᵖ
 *
 * so the only question is how far the pairing can go before float32 gives out,
 * and that is a measurement rather than an opinion.  Worst absolute error in
 * the step response against the shipped six-node cascade, over the whole
 * settling time, at every time constant a device can ask for:
 *
 *     asked    1-pole×6   2-pole×3   3-pole×2   6-pole×1
 *        9ms    0.0e+00    6.0e-08    6.0e-08    1.8e-04
 *       50ms    0.0e+00    6.0e-08    6.0e-08    8.9e+10
 *      200ms    0.0e+00    6.0e-08    1.5e-06   diverged
 *     1000ms    0.0e+00    6.0e-08    3.2e-04   diverged
 *     2000ms    0.0e+00    6.0e-08    4.1e-04   diverged
 *
 * (The 1-pole×6 column is this same code asked for one pole per section, and
 * it reproduces the cascade to the last bit, which is what says the expansion
 * below is right rather than merely cheap.)
 *
 * One node holding all six would have been 61 % cheaper and is unusable: six
 * coincident poles that close to z = 1 expand to coefficients near
 * [1, −6, 15, −20, 15, −6, 1], and subtracting those in float32 leaves
 * nothing of the signal — it is already wrong at the fastest setting and
 * explodes by 50 ms.  Three poles survive the fast end and come apart on long
 * releases, which is the setting a mix actually uses.  Two is the answer: the
 * same filter to within float32's own epsilon at every setting, in half the
 * nodes.
 */
export const DETECTOR_POLES_PER_SECTION = 2;

export function detectorLag(ctx: BaseAudioContext, timeMs: number): DetectorLag {
  const a = 1 - Math.exp(-1 / (detectorTau(timeMs) * ctx.sampleRate));
  const r = 1 - a;

  /** One section: `poles` coincident poles at z = r, as one node. */
  const section = (poles: number): AudioNode => {
    // (1 − r z⁻¹)ᵖ, straight off the binomial theorem:
    //
    //     (1 − r z⁻¹)ᵖ = Σ C(p,k) (−r)ᵏ z⁻ᵏ
    //
    // Written as the closed form rather than multiplied out term by term, so
    // nothing here reads a half-finished array — the version that did had to
    // walk the array backwards to stay correct, which is a subtlety the
    // coefficients do not actually need.
    const feedback: number[] = [];
    let binomial = 1;
    for (let k = 0; k <= poles; k++) {
      feedback.push(binomial * (-r) ** k);
      binomial = (binomial * (poles - k)) / (k + 1);
    }
    const feedforward = [a ** poles, ...new Array<number>(poles).fill(0)];
    return ctx.createIIRFilter(feedforward, feedback);
  };

  // An odd pole count leaves a one-pole section at the end rather than
  // rounding the filter to something else.
  let first: AudioNode | null = null;
  let last: AudioNode | null = null;
  for (let left = DETECTOR_POLES; left > 0;) {
    const poles = Math.min(DETECTOR_POLES_PER_SECTION, left);
    const node = section(poles);
    if (last === null) first = node; else last.connect(node);
    last = node;
    left -= poles;
  }
  return { input: first as AudioNode, output: last as AudioNode };
}

/**
 * A detector with a real attack and a real release.
 *
 * `smoother` has one time constant.  A device that wants two — fast to
 * follow the signal up, slow to let it back down — cannot get them from one
 * filter, and the two devices in this app that advertise both knobs
 * (`ducker`, `gate`) hand them to the same `setTimeMs`, so whichever the user
 * touched last is the only one that does anything.
 *
 * Two lags and a maximum gives both, and the maximum is native:
 *
 *     max(a, b) = (a + b + |a − b|) / 2
 *
 * — a sum, a difference and a `WaveShaper` holding |x|.  When the signal
 * rises the fast one is above, so the envelope rises at the attack; when it
 * falls the fast one drops below, so the envelope falls at the release.
 *
 * The absolute-value shaper is given far more points than `absShaper`'s
 * default for a reason particular to this use: the difference between two
 * envelopes of a quiet signal is itself tiny, and coarse steps there turn the
 * maximum back into an average exactly where an upward compressor works.
 *
 * Half, for the average in that maximum — and π/2 on top of it, which is the
 * calibration.  A rectified sine averages to 2A/π, so a detector that stops
 * there reports every sine 3.92 dB below its own amplitude and a threshold
 * knob marked in decibels is wrong by that much.  π/2 puts a sine back where
 * the meter says it is.  Anything with a different crest factor lands
 * somewhere else, which is what an average-responding detector IS — a square
 * reads 1.96 dB high — and it is the right kind for a device that acts on how
 * loud a passage is rather than on what its peaks do.
 */
export interface EnvelopeFollower {
  /** Rectified level in. */
  input: AudioNode;
  /** The envelope out. */
  output: AudioNode;
  setAttackMs: (ms: number) => void;
  setReleaseMs: (ms: number) => void;
  dispose: () => void;
}

export function envelopeFollower(
  ctx: BaseAudioContext, attackMs: number, releaseMs: number,
): EnvelopeFollower {
  if (detectorWorkletReady(ctx)) {
    const node = detectorNode(ctx, 'envelope',
      detectorCoefficient(ctx, attackMs), detectorCoefficient(ctx, releaseMs));
    return {
      input: node,
      output: node,
      setAttackMs: (ms) => { node.port.postMessage({ aFast: detectorCoefficient(ctx, ms) }); },
      setReleaseMs: (ms) => { node.port.postMessage({ aSlow: detectorCoefficient(ctx, ms) }); },
      dispose: () => { try { node.disconnect(); } catch { /* context gone */ } },
    };
  }
  const input = ctx.createGain();
  const sum = ctx.createGain();
  const difference = ctx.createGain();
  const negate = ctx.createGain();
  negate.gain.value = -1;
  const magnitude = absShaper(ctx, 32_769);
  difference.connect(magnitude).connect(sum);
  const half = ctx.createGain();
  // Half for the average in max(a,b), and π/2 for the calibration `smoother`
  // carries — see it for why a detector that reports 2A/π is wrong about
  // every threshold built on it.
  half.gain.value = Math.PI / 4;
  sum.connect(half);

  let fast = detectorLag(ctx, attackMs);
  let slow = detectorLag(ctx, releaseMs);
  const wire = (pair: DetectorLag, invert: boolean): void => {
    input.connect(pair.input);
    pair.output.connect(sum);
    if (invert) pair.output.connect(negate);
    else pair.output.connect(difference);
  };
  negate.connect(difference);
  wire(fast, false);
  wire(slow, true);

  // The coefficients are fixed when the node is made, so a new time means a
  // new pair — the same swap the transfer curves do, for the same reason.
  const replace = (which: 'fast' | 'slow', ms: number): void => {
    const old = which === 'fast' ? fast : slow;
    try { input.disconnect(old.input); old.output.disconnect(); } catch { /* already gone */ }
    const next = detectorLag(ctx, ms);
    if (which === 'fast') fast = next; else slow = next;
    wire(next, which === 'slow');
  };

  return {
    input,
    output: half,
    setAttackMs: (ms) => replace('fast', ms),
    setReleaseMs: (ms) => replace('slow', ms),
    dispose: () => {
      try { fast.output.disconnect(); slow.output.disconnect(); } catch { /* ignore */ }
      try { magnitude.disconnect(); negate.disconnect(); } catch { /* ignore */ }
    },
  };
}

// ── Registry ──────────────────────────────────────────────────────────────────


export function makeImpulse(ctx: BaseAudioContext, decaySec: number): AudioBuffer {
  const rate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(rate * decaySec));
  const buffer = ctx.createBuffer(2, length, rate);
  for (let c = 0; c < 2; c++) {
    const data = buffer.getChannelData(c);
    let seed = c === 0 ? 12345 : 67890;
    for (let i = 0; i < length; i++) {
      // Deterministic LCG — an offline bounce must match the live render.
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const noise = (seed / 0x3fffffff) - 1;
      data[i] = noise * Math.pow(1 - i / length, 2.5);
    }
  }
  return buffer;
}

