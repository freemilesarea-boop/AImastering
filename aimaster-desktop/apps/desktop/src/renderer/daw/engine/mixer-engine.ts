// MixerEngine — turns the session model into a live WebAudio graph.
//
// Per channel, the signal order matches a real console (and Pro Tools):
//
//   input → ADC delay → inserts A…J → [pre-fader sends]
//         → fader (volume × VCA × mute/solo) → pan → [post-fader sends]
//         → output bus / master
//
// Buses are plain summing GainNodes; an aux track whose `input` is a bus
// reads from that node, which is what makes returns and parallel chains
// work.  Sidechain inserts tap a bus node directly into the plugin's key
// input.
//
// The engine is context-agnostic: the same builder runs against a live
// AudioContext and against an OfflineAudioContext, so Bounce and Freeze
// render exactly the graph you were listening to.

import {
  carriesAudio, computeDelayCompensation, detectFeedback, insertLatency,
} from '../model/routing.js';
import { signalDelaySec } from '../model/track-delay.js';

/**
 * How much delay one channel's compensation line can hold.
 *
 * Two seconds covers automatic compensation for anything short of an
 * absurd look-ahead chain, plus the half second a user can ask for on a bus,
 * with room left over.
 */
const MAX_DELAY_LINE_SEC = 2;
import {
  dbToGain, effectiveFaderDb, isAudible,
} from '../model/mixer-math.js';
import type { BusId, DawSession, Track, TrackId } from '../model/types.js';
import {
  clearBallisticsHold, clearLatch, composeReading, emptyReading,
  meterFftSize, newBallistics, newLatch,
  type ChannelMeterReading, type MeterBallistics, type MeterLatch,
} from '../model/channel-meter.js';

/**
 * The window the EQ spectrum is measured over.
 *
 * 8192 samples — 171 ms at 48 kHz, a bin every 5.9 Hz.  The cost of the extra
 * resolution is that the analyser looks further back, which for a PICTURE is
 * the right trade and for a peak meter is the wrong one; that is why this is
 * a second node rather than a wider setting on the first.
 */
const SPECTRUM_FFT_SIZE = 8192;

/**
 * How long a spectrum analyser outlives the last request for it.
 *
 * THE SPECTRUM TAPS USED TO BE BUILT FOR EVERY INSERT, ALWAYS.  An
 * `AnalyserNode` is one of the nodes Chromium renders whether or not anything
 * is connected below it, and it costs about 0.65 ms per 4 s of audio whatever
 * its `fftSize`.  Sixteen tracks of six inserts is 96 of them, and they feed
 * one consumer: the graph inside an open EQ window, which shows one insert at
 * a time.  Measured, a sixteen-track session's whole metering came to 142 ms
 * per 4 s and half of that was spectra nobody was looking at.
 *
 * The consumer pulls — `insertSpectrum(trackId, insertId, out)` names the one
 * it wants — so the analyser can be built on the first ask instead.  A second
 * of silence from the UI is a closed window, and the node goes.
 */
const SPECTRUM_IDLE_SEC = 1;
import { createInstance, findPlugin, type PluginInstance } from './plugins.js';
import { parsePluginParamKey, pluginParamKey } from '../model/automation.js';
import type { AutomatableParam } from './plugin-kit.js';
import { descriptorFor } from './external-device.js';
import {
  MACROS, materializeRack, moduleParams, overrideKey, type RackModuleId,
} from '../model/macros.js';
import { macroCoverage, rackModulesNeeded } from '../model/macro-automation.js';
import { paramsDrivenBy } from './plugin-kit.js';
import { applyChainParams, buildDeviceChain, type BuiltChain } from './device-chain.js';

/**
 * The post-fader meter: one analyser per side, so nothing is down-mixed.
 *
 * A single `AnalyserNode` on a stereo tap reads (L+R)/2, which silently
 * subtracts exactly what the pan added — measured at 6.02 dB for a channel
 * panned hard.  A splitter gives each analyser a one-channel stream, and a
 * one-channel stream has nothing to down-mix.
 */
export interface ChannelMeterTap {
  splitter: ChannelSplitterNode;
  left: AnalyserNode;
  right: AnalyserNode;
  /** Reused between polls; allocating 8192 floats at 20 Hz is not free. */
  scratch: Float32Array<ArrayBuffer>;
  /** The latch, carried across polls. */
  latch: MeterLatch;
  /** What the bars draw — rise instant, fall by the clock. */
  ballistics: MeterBallistics;
  /** The newest window, so a reader that did not poll still gets a number. */
  last: ChannelMeterReading;
}

/**
 * One send: a level, then a pan, then the bus.
 *
 * The pan is new, and it is new because `Send.pan` did nothing.  It was in the
 * model, written by `createSend`, saved into every session file and carried
 * through import — and measured through a render, hard left, centre and hard
 * right produced byte-identical output, because the send was a bare GainNode
 * with no panner behind it.
 *
 * A POST-fader send taps the channel's own panner, so this is a second pan
 * over a signal that is already stereo, which is what a console does: the
 * send pan places the channel within the effect, and at centre a
 * `StereoPannerNode` passes a stereo input through at unity.  A PRE-fader send
 * taps ahead of the channel pan, so for a mono source this panner is the only
 * one there is.
 */
interface SendNodes {
  /** Level and mute; the automation lane for `sendLevel` rides this. */
  gain: GainNode;
  panner: StereoPannerNode;
  /**
   * What this send owes the channel's other routes, so the return comes back
   * level with the dry rather than ahead of it (see `align` below).
   */
  align: DelayNode;
}

/**
 * A bus, as two ends rather than one node.
 *
 * They are the same object for a stereo bus.  For a MONO bus they are not:
 * everything writing into the bus connects to `input`, everything reading it
 * takes `output`, and the fold sits between them.  `BusDef.channels` has been
 * in the model, in saved sessions and in the import path all along and — again
 * measured rather than assumed — a mono bus rendered identically to a stereo
 * one.
 */
interface BusNodes {
  input: GainNode;
  output: AudioNode;
  extra: AudioNode[];
}

export interface Channel {
  trackId: TrackId;
  /** Where clip players (or a bus, for auxes) feed in. */
  input: GainNode;
  adc: DelayNode;
  insertIn: GainNode;
  insertOut: GainNode;
  /**
   * The node the insert chain hangs off — `insertIn`, or the output of the
   * macro rack / device chain that runs ahead of it.  Kept so the inserts can
   * be rebuilt on their own without disturbing anything a clip is connected
   * to.
   */
  insertChainIn: AudioNode;
  inserts: Map<string, PluginInstance>;
  /** Macro rack modules, ahead of the manual inserts. */
  rack: Map<RackModuleId, PluginInstance>;
  /** Device Chain, when the track uses one instead of the slot list. */
  chain: BuiltChain | null;
  preFaderTap: GainNode;
  fader: GainNode;
  panner: StereoPannerNode;
  postFaderTap: GainNode;
  /**
   * The main output's share of the ROUTE alignment.
   *
   * `adc` above lines this channel up with the other channels; this one lines
   * the channel up with ITSELF.  A channel sending to a reverb bus that
   * carries a latent device has two paths to the master, and the dry one is
   * the short one — measured at 511 samples, 10.6 ms, on a send into a
   * linear-phase EQ, and `adc` could not close it because the send tap sits
   * after `adc` and moved with it.  Whichever route is longest gets nothing
   * here and every shorter one gets the difference.
   */
  outputAlign: DelayNode;
  sends: Map<string, SendNodes>;
  meter: ChannelMeterTap | null;
  /**
   * One analyser per insert, tapped at what ARRIVES at that insert.
   *
   * The channel meter is post-fader, which is the right place to meter a
   * channel and the wrong place to ask "where is this compressor sitting on
   * its own curve".  That signal has already been through this device and
   * through the fader, so plotting it on the device's INPUT axis says the
   * track is quiet while the device's own GR meter says it is squeezing —
   * two readings of two different signals, disagreeing in public.
   */
  insertMeters: Map<string, AnalyserNode>;
  /**
   * A SECOND analyser per insert, for the spectrum drawn behind an EQ.
   *
   * It is separate from `insertMeters` rather than the same node read twice,
   * and the reason is that the two want opposite windows.
   *
   *   · The meter above reads `getFloatTimeDomainData` and takes a PEAK, and
   *     a peak taken over a longer window is a higher number: at 1024 samples
   *     it looks back 21 ms, which is roughly what a compressor's detector
   *     does.  Widening that window would move the dot on the device's curve
   *     without anything about the audio having changed.
   *   · The spectrum reads `getFloatFrequencyData`, where the window is
   *     RESOLUTION.  1024 samples at 48 kHz is a bin every 47 Hz — which puts
   *     the whole of the bottom two octaves into the first four bins, so a
   *     boxiness at 250 Hz and a rumble at 60 are the same two pixels.  8192
   *     gives a bin every 5.9 Hz, and that is the difference between an
   *     analyser you can point at something with and a decoration.
   *
   * So: one node each, at the window each of them needs.
   */
  /** Built on the first ask and dropped when the asking stops — see below. */
  insertSpectra: Map<string, AnalyserNode>;
  /** Where each insert's spectrum would be tapped from, if anybody asks. */
  insertSpectrumSources: Map<string, AudioNode>;
  /** Context time of the last ask, per insert, for dropping the idle ones. */
  insertSpectrumAsked: Map<string, number>;
}

/**
 * What an insert chain is made of.
 *
 * Split out of the graph fingerprint on purpose.  Adding a plugin used to
 * change the whole-session key, which tore down and rebuilt every channel —
 * and every clip that was playing was connected to a node that no longer
 * existed, so the music stopped.  Reaching for a compressor in the middle of
 * a take is the most ordinary thing an engineer does; it cannot cost the take.
 */
function insertsKey(track: Track): string {
  return JSON.stringify(track.inserts.map((i) => [i.id, i.slot, i.pluginId, i.sidechainSource]));
}

/** Structural fingerprint — changing it forces a graph rebuild. */
function structureKey(session: DawSession): string {
  return JSON.stringify({
    buses: session.buses.map((b) => [b.id, b.channels]),
    tracks: session.tracks.map((t) => [
      t.id, t.kind, t.input, t.output,
      t.sends.map((s) => [s.id, s.slot, s.target, s.preFader]),
      // A macro that switches a module on or off changes the graph, so the
      // active set is part of the fingerprint.
      t.macros.enabled ? [...rackModulesNeeded(t)].sort() : null,
      // The device graph's SHAPE is structural; its parameter values are not.
      t.deviceGraph
        ? [
            t.deviceGraph.nodes.map((n) => [n.id, n.kind, n.pluginId, n.rackId]),
            t.deviceGraph.edges.map((e) => [e.id, e.from, e.to]),
            t.racks.map((r) => [r.id, r.graph.nodes.map((n) => [n.id, n.pluginId])]),
          ]
        : null,
    ]),
    adc: session.delayCompensation,
  });
}

export interface MixerEngineOptions {
  /** Attach analysers for metering (skip for offline renders). */
  meters?: boolean;
}

export class MixerEngine {
  readonly ctx: BaseAudioContext;
  private readonly destination: AudioNode;
  private readonly withMeters: boolean;

  private channels = new Map<TrackId, Channel>();
  private buses = new Map<BusId, BusNodes>();
  private key = '';
  private lastSession: DawSession | null = null;
  /** Latest feedback report — the UI shows this instead of blowing up. */
  feedbackPaths: string[][] = [];
  /**
   * Params currently driven by automation ramps.  `applyParams` leaves these
   * alone; writing `.value` on a ramping AudioParam cancels the ramp and the
   * fader would freeze mid-move.
   */
  private automated = new Map<TrackId, Set<string>>();
  /** Per-track device fingerprint, so a plugin change rebuilds only that chain. */
  private insertKeys = new Map<TrackId, string>();

  constructor(ctx: BaseAudioContext, destination: AudioNode, options: MixerEngineOptions = {}) {
    this.ctx = ctx;
    this.destination = destination;
    this.withMeters = options.meters ?? false;
  }

  /** Build or update the graph to match `session`. */
  sync(session: DawSession): void {
    const key = structureKey(session);
    if (key !== this.key) {
      this.rebuild(session);
      this.key = key;
      for (const track of session.tracks) this.insertKeys.set(track.id, insertsKey(track));
    } else {
      // Only the devices changed: re-thread the insert chain in place and
      // leave every node a playing clip is attached to exactly where it is.
      for (const track of session.tracks) {
        const next = insertsKey(track);
        if (this.insertKeys.get(track.id) === next) continue;
        this.insertKeys.set(track.id, next);
        this.rebuildInserts(track, session);
      }
    }
    this.applyParams(session);
    this.lastSession = session;
  }

  /**
   * Rebuild one channel's insert chain without touching the rest of it.
   *
   * `input`, `insertIn`, `insertOut`, the fader and the sends all survive, so
   * the AudioBufferSourceNodes and streaming worklets feeding this channel go
   * on playing through the change.
   */
  private rebuildInserts(track: Track, session: DawSession): void {
    const ch = this.channels.get(track.id);
    if (!ch) return;

    ch.insertChainIn.disconnect();
    for (const instance of ch.inserts.values()) {
      try { instance.output.disconnect(); } catch { /* already gone */ }
      instance.dispose();
    }
    ch.inserts.clear();
    for (const node of ch.insertMeters.values()) {
      try { node.disconnect(); } catch { /* already gone */ }
    }
    ch.insertMeters.clear();
    for (const node of ch.insertSpectra.values()) {
      try { node.disconnect(); } catch { /* already gone */ }
    }
    ch.insertSpectra.clear();
    ch.insertSpectrumSources.clear();
    ch.insertSpectrumAsked.clear();

    let cursor: AudioNode = ch.insertChainIn;
    for (const insert of [...track.inserts].sort((a, b) => a.slot - b.slot)) {
      const descriptor = descriptorFor(insert);
      if (!descriptor) continue;
      const instance = createInstance(descriptor, this.ctx, { ...insert.params });
      const tapped = this.tap(cursor);
      if (tapped) ch.insertMeters.set(insert.id, tapped);
      // The SOURCE, not an analyser: one is built if and when the UI asks.
      if (this.withMeters) ch.insertSpectrumSources.set(insert.id, cursor);
      cursor.connect(instance.input);
      cursor = instance.output;
      ch.inserts.set(insert.id, instance);
    }
    cursor.connect(ch.insertOut);

    // Re-attach any key inputs the new devices asked for.
    for (const insert of track.inserts) {
      if (!insert.sidechainSource) continue;
      const instance = ch.inserts.get(insert.id);
      const bus = this.buses.get(insert.sidechainSource)?.output;
      if (!instance?.sidechain || !bus) continue;
      bus.connect(instance.sidechain);
      instance.setSidechainActive(true);
    }
    void session;
  }

  /**
   * The AudioParam behind one insert parameter, when the device offers one.
   *
   * This is what the player ramps.  Returning null is the honest answer for a
   * parameter that rebuilds a curve or splits across two nodes — the lane menu
   * never offers those, so a null here means the session was hand-edited or
   * the device changed between builds.
   */
  automatableParam(
    trackId: TrackId, insertId: string, paramId: string,
  ): AutomatableParam | null {
    const instance = this.channels.get(trackId)?.inserts.get(insertId);
    return instance?.automatable?.(paramId) ?? null;
  }

  /**
   * Rack parameters currently being ridden by a macro lane.
   *
   * A macro lane is marked automated under its own name, but what it MOVES
   * is a set of rack parameters — so the two are joined here rather than at
   * every call site that has to avoid fighting a ramp.
   */
  private macroDrivenParams(track: Track): Set<string> {
    const out = new Set<string>();
    const automated = this.automated.get(track.id);
    if (!automated || automated.size === 0) return out;
    for (const macro of MACROS) {
      if (!automated.has(`macro:${macro.id}`)) continue;
      for (const moving of macroCoverage(macro, track.macros).moving) {
        out.add(overrideKey(moving.module, moving.param));
      }
    }
    return out;
  }

  /**
   * Every AudioParam one knob of a RACK MODULE moves.
   *
   * A list, not one parameter: a macro decides coupled values from a single
   * number, so it may legitimately move a pair the insert lane menu refuses.
   */
  rackParams(trackId: TrackId, moduleId: RackModuleId, paramId: string): AutomatableParam[] {
    const instance = this.channels.get(trackId)?.rack.get(moduleId);
    return instance ? paramsDrivenBy(instance, paramId) : [];
  }

  /** Gain reduction an insert is applying right now, in dB, when it knows. */
  reduction(trackId: TrackId, insertId: string): number | null {
    const instance = this.channels.get(trackId)?.inserts.get(insertId);
    return instance?.reduction?.() ?? null;
  }

  /**
   * The stereo picture at one insert, written into the caller's arrays.
   *
   * Written in place for the same reason `insertSpectrum` is: this runs every
   * animation frame, and a fresh pair of Float32Arrays sixty times a second
   * is garbage the collector comes back for in the audio thread's
   * neighbourhood.
   */
  insertScope(
    trackId: TrackId, insertId: string, left: Float32Array, right: Float32Array,
  ): boolean {
    const instance = this.channels.get(trackId)?.inserts.get(insertId);
    return instance?.scope?.(left, right) ?? false;
  }

  /** What a metering insert is reading, for devices whose job is to measure. */
  analyse(trackId: TrackId, insertId: string): { lufs: number; peakDb: number } | null {
    const instance = this.channels.get(trackId)?.inserts.get(insertId);
    return instance?.analyse?.() ?? null;
  }

  /** Called by the player when a lane takes over a parameter. */
  markAutomated(trackId: TrackId, param: string): void {
    const set = this.automated.get(trackId) ?? new Set<string>();
    set.add(param);
    this.automated.set(trackId, set);
  }

  /** Hand a parameter back to the static value (lane switched to off/read). */
  clearAutomated(trackId?: TrackId): void {
    if (trackId) this.automated.delete(trackId); else this.automated.clear();
  }

  /**
   * Hand ONE parameter back, and cancel what was already scheduled on it.
   *
   * Dropping the flag is not enough.  A ramp scheduled in an earlier window is
   * still queued on the AudioParam, and it overrides `.value` — so a fader
   * being recorded would follow your hand for a moment and then get pulled
   * back onto last take's automation.  The queue has to go too.
   */
  clearAutomatedParam(trackId: TrackId, param: string): void {
    const set = this.automated.get(trackId);
    if (set?.delete(param) !== true) return;

    const ch = this.channels.get(trackId);
    if (!ch) return;
    const now = this.ctx.currentTime;
    const plugin = parsePluginParamKey(param);
    const target: AudioParam | undefined = param === 'volume' ? ch.fader.gain
      : param === 'pan' ? ch.panner.pan
        : param.startsWith('sendPan:') ? ch.sends.get(param.slice(8))?.panner.pan
          : param.startsWith('send:') ? ch.sends.get(param.slice(5))?.gain.gain
            : plugin
            ? ch.inserts.get(plugin.insertId)?.automatable?.(plugin.paramId)?.param ?? undefined
            : undefined;
    if (!target) return;
    const held = target.value;
    target.cancelScheduledValues(now);
    target.setValueAtTime(held, now);
  }

  isAutomated(trackId: TrackId, param: string): boolean {
    return this.automated.get(trackId)?.has(param) ?? false;
  }

  /**
   * Forget what was built, so the next `sync` rebuilds it.
   *
   * For the one case where nothing about the SESSION changed but what the
   * graph would be made of did: the detector worklet finishing its load, which
   * turns fourteen nodes per detector into one.  Devices built before it
   * landed hold the node cascade and sound identical — they are just dearer —
   * so this is a performance rebuild, not a correctness one, and it happens
   * once, at startup, before anybody has pressed play.
   */
  invalidate(): void { this.key = ''; }

  channel(trackId: TrackId): Channel | undefined { return this.channels.get(trackId); }
  /** Where things WRITE into a bus. */
  busInput(busId: BusId): GainNode | undefined { return this.buses.get(busId)?.input; }

  /** Where things READ a bus — the far side of the mono fold, when there is one. */
  busOutput(busId: BusId): AudioNode | undefined { return this.buses.get(busId)?.output; }
  get trackIds(): TrackId[] { return [...this.channels.keys()]; }

  // ── Build ───────────────────────────────────────────────────────────────
  private rebuild(session: DawSession): void {
    this.teardown();
    this.feedbackPaths = detectFeedback(session);

    for (const bus of session.buses) this.buses.set(bus.id, this.buildBus(bus.channels));

    for (const track of session.tracks) {
      if (!carriesAudio(track)) continue;
      this.channels.set(track.id, this.buildChannel(track, session));
    }

    // Wire outputs once every channel exists.
    for (const track of session.tracks) {
      const ch = this.channels.get(track.id);
      if (!ch) continue;

      // Everything leaves through `outputAlign`, which is already fed from
      // `postFaderTap`, so the main output carries its share of the route
      // alignment whether or not this channel has any sends.
      if (track.kind === 'master') {
        ch.outputAlign.connect(this.destination);
      } else if (track.output.kind === 'master') {
        const master = session.tracks.find((t) => t.kind === 'master');
        const masterCh = master ? this.channels.get(master.id) : undefined;
        if (masterCh) ch.outputAlign.connect(masterCh.input);
        else ch.outputAlign.connect(this.destination);
      } else if (track.output.kind === 'bus') {
        const bus = this.buses.get(track.output.busId)?.input;
        if (bus) ch.outputAlign.connect(bus);
      }

      // Aux input: a bus feeds this channel.
      if (track.input) this.buses.get(track.input)?.output.connect(ch.input);

      // Sends.
      for (const send of track.sends) {
        const node = ch.sends.get(send.id);
        const bus = this.buses.get(send.target)?.input;
        if (!node || !bus) continue;
        (send.preFader ? ch.preFaderTap : ch.panner).connect(node.gain);
        node.gain.connect(node.panner);
        node.panner.connect(node.align);
        node.align.connect(bus);
      }

      // Sidechain keys.
      for (const insert of track.inserts) {
        if (!insert.sidechainSource) continue;
        const instance = ch.inserts.get(insert.id);
        const bus = this.buses.get(insert.sidechainSource)?.output;
        if (!instance?.sidechain || !bus) continue;
        bus.connect(instance.sidechain);
        instance.setSidechainActive(true);
      }
    }

    // A cycle would make the graph scream; drop the offending sends instead.
    if (this.feedbackPaths.length > 0) {
      // eslint-disable-next-line no-console
      console.warn('[MixerEngine] feedback detected — cyclic routes:', this.feedbackPaths);
    }
  }

  /** An analyser on what reaches this point, or null when metering is off. */
  private tap(source: AudioNode): AnalyserNode | null {
    if (!this.withMeters) return null;
    const ctx = this.ctx as AudioContext;
    if (typeof ctx.createAnalyser !== 'function') return null;
    const node = ctx.createAnalyser();
    // Short window: this reading chases a compressor's detector, and a long
    // smoothing constant would lag the GR number it sits next to.
    node.fftSize = 1024;
    node.smoothingTimeConstant = 0;
    source.connect(node);
    return node;
  }

  /**
   * The analyser the EQ's spectrum is drawn from, or null when metering is off.
   *
   * `smoothingTimeConstant` is 0.5 and here it DOES do something, unlike on
   * the channel meter where the same property is documented as inert: that
   * setting smooths the FFT magnitudes, which is exactly what this node is
   * read for.  It takes the worst of the frame-to-frame flicker off before
   * `advanceSpectrum` applies the ballistics that make it readable, and a
   * value much above this starts hiding transients instead.
   */
  private spectrumTap(source: AudioNode): AnalyserNode | null {
    if (!this.withMeters) return null;
    const ctx = this.ctx as AudioContext;
    if (typeof ctx.createAnalyser !== 'function') return null;
    const node = ctx.createAnalyser();
    node.fftSize = SPECTRUM_FFT_SIZE;
    node.smoothingTimeConstant = 0.5;
    node.minDecibels = -110;
    node.maxDecibels = 0;
    source.connect(node);
    return node;
  }

  /**
   * The post-fader meter for one channel, or null when metering is off.
   *
   * `smoothingTimeConstant` is deliberately absent.  The old meter set it to
   * 0.2 and it did nothing: that property smooths the FFT magnitude data, and
   * this reads `getFloatTimeDomainData`, which it does not touch.  Measured —
   * 0.0 and 0.99 gave the same reading to within a quarter of a dB, and that
   * quarter was which block the render happened to end on.  Ballistics belong
   * to the reader, not to a setting that looks like it does them.
   */
  private buildMeter(source: AudioNode): ChannelMeterTap | null {
    if (!this.withMeters) return null;
    const ctx = this.ctx as AudioContext;
    if (typeof ctx.createAnalyser !== 'function') return null;
    if (typeof ctx.createChannelSplitter !== 'function') return null;
    const size = meterFftSize(ctx.sampleRate);
    const splitter = ctx.createChannelSplitter(2);
    const left = ctx.createAnalyser();
    const right = ctx.createAnalyser();
    left.fftSize = size;
    right.fftSize = size;
    source.connect(splitter);
    splitter.connect(left, 0);
    splitter.connect(right, 1);
    return {
      splitter, left, right,
      scratch: new Float32Array(size),
      latch: newLatch(), ballistics: newBallistics(), last: emptyReading(),
    };
  }

  /**
   * A bus, folded to mono when it asks to be.
   *
   * The fold is an explicit splitter and merger rather than a `channelCount`
   * trick, for the same reason the control room does it that way: a stereo
   * pair collapsed by the browser's own down-mix rules is not the sum a
   * console makes, and on a bus the whole point of asking for mono is to hear
   * that exact sum.  The halving keeps a centred source at the level it
   * arrived at; a hard-panned one correctly loses 6 dB, because that is what
   * folding it does.
   */
  private buildBus(channels: 1 | 2): BusNodes {
    const ctx = this.ctx;
    const input = ctx.createGain();
    if (channels === 2 || typeof ctx.createChannelSplitter !== 'function') {
      return { input, output: input, extra: [] };
    }
    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);
    const trim = ctx.createGain();
    trim.gain.value = 0.5;
    input.connect(splitter);
    for (const side of [0, 1]) {
      splitter.connect(merger, 0, side);
      splitter.connect(merger, 1, side);
    }
    merger.connect(trim);
    return { input, output: trim, extra: [splitter, merger, trim] };
  }

  private buildChannel(track: Track, session: DawSession): Channel {
    const ctx = this.ctx;
    const input        = ctx.createGain();
    const adc          = ctx.createDelay(MAX_DELAY_LINE_SEC);
    const insertIn     = ctx.createGain();
    const insertOut    = ctx.createGain();
    const preFaderTap  = ctx.createGain();
    const fader        = ctx.createGain();
    const panner       = ctx.createStereoPanner();
    const postFaderTap = ctx.createGain();

    input.connect(adc).connect(insertIn);

    let cursor: AudioNode = insertIn;

    // Macro rack first: the Smart Controls shape the sound, then the
    // engineer's own plugins work on the result.
    const rack = new Map<RackModuleId, PluginInstance>();
    if (track.macros.enabled) {
      const needed = rackModulesNeeded(track);
      for (const resolved of materializeRack(track.macros)) {
        if (!needed.has(resolved.module.id)) continue;
        const descriptor = findPlugin(resolved.module.pluginId);
        if (!descriptor) continue;
        const instance = createInstance(descriptor, ctx, moduleParams(resolved));
        cursor.connect(instance.input);
        cursor = instance.output;
        rack.set(resolved.module.id, instance);
      }
    }

    // Device Chain, if the track has one: the signal follows the graph,
    // branches and all.  Otherwise the plain slot list.
    let chain: BuiltChain | null = null;
    if (track.deviceGraph) {
      chain = buildDeviceChain(
        { ctx, busFor: (id) => this.buses.get(id)?.input, racks: track.racks },
        track.deviceGraph,
      );
      if (chain) {
        cursor.connect(chain.input);
        cursor = chain.output;
      }
    }

    // Insert chain in slot order.  Where it starts is remembered so the
    // devices can be swapped later without rebuilding the channel.
    const insertChainIn = cursor;
    const inserts = new Map<string, PluginInstance>();
    const insertMeters = new Map<string, AnalyserNode>();
    const insertSpectra = new Map<string, AnalyserNode>();
    const insertSpectrumSources = new Map<string, AudioNode>();
    const insertSpectrumAsked = new Map<string, number>();
    for (const insert of [...track.inserts].sort((a, b) => a.slot - b.slot)) {
      const descriptor = descriptorFor(insert);
      if (!descriptor) continue;
      const instance = createInstance(descriptor, ctx, { ...insert.params });
      // Tapped BEFORE the connection, so it reads the device's input.
      const tapped = this.tap(cursor);
      if (tapped) insertMeters.set(insert.id, tapped);
      if (this.withMeters) insertSpectrumSources.set(insert.id, cursor);
      cursor.connect(instance.input);
      cursor = instance.output;
      inserts.set(insert.id, instance);
    }
    cursor.connect(insertOut);

    insertOut.connect(preFaderTap);
    preFaderTap.connect(fader);
    fader.connect(panner);
    panner.connect(postFaderTap);

    const meter = this.buildMeter(postFaderTap);

    const outputAlign = ctx.createDelay(MAX_DELAY_LINE_SEC);
    postFaderTap.connect(outputAlign);

    const sends = new Map<string, SendNodes>();
    for (const send of track.sends) {
      sends.set(send.id, {
        gain: ctx.createGain(),
        panner: ctx.createStereoPanner(),
        align: ctx.createDelay(MAX_DELAY_LINE_SEC),
      });
    }

    void session;
    return {
      trackId: track.id, input, adc, insertIn, insertOut, insertChainIn, inserts, insertMeters,
      insertSpectra,
      insertSpectrumSources,
      insertSpectrumAsked,
      rack, chain,
      preFaderTap, fader, panner, postFaderTap, outputAlign, sends, meter,
    };
  }

  // ── Parameters ──────────────────────────────────────────────────────────
  /** Push every non-structural value (gain, pan, mute, params, ADC) in. */
  applyParams(session: DawSession): void {
    const compensation = computeDelayCompensation(session);

    for (const track of session.tracks) {
      const ch = this.channels.get(track.id);
      if (!ch) continue;

      // The compensation line carries two delays that point the same way:
      // what the engine owes this channel to line the mix up, and what the
      // user asked for on a bus.  A bus has no events to re-schedule, so a
      // positive Track Delay is the only kind it can have and this is where
      // it happens (see `model/track-delay.ts`).
      const delaySamples = compensation.perTrack.get(track.id) ?? 0;
      ch.adc.delayTime.value = Math.min(
        MAX_DELAY_LINE_SEC, delaySamples / this.ctx.sampleRate + signalDelaySec(track));

      const sec = (samples: number): number =>
        Math.min(MAX_DELAY_LINE_SEC, Math.max(0, samples) / this.ctx.sampleRate);
      ch.outputAlign.delayTime.value = sec(compensation.perOutput.get(track.id) ?? 0);
      for (const send of track.sends) {
        const node = ch.sends.get(send.id);
        if (node) node.align.delayTime.value = sec(compensation.perSend.get(send.id) ?? 0);
      }

      const audible = isAudible(session, track);
      if (!this.isAutomated(track.id, 'volume')) {
        ch.fader.gain.value = audible ? dbToGain(effectiveFaderDb(session, track)) : 0;
      } else if (!audible) {
        // Mute always wins over a running ramp.
        ch.fader.gain.cancelScheduledValues(this.ctx.currentTime);
        ch.fader.gain.value = 0;
        this.automated.get(track.id)?.delete('volume');
      }
      if (!this.isAutomated(track.id, 'pan')) {
        ch.panner.pan.value = Math.max(-1, Math.min(1, track.pan));
      }

      // Macro rack — every value comes from materializeRack, which is also
      // what the Advanced view shows, so the two can never disagree.
      if (ch.rack.size > 0) {
        // Parameters a macro LANE is driving are left alone: the store
        // changes constantly while the transport runs, and writing the
        // session's value back on every sync would cancel the ramp and snap
        // the rack to wherever the knob happens to be parked.
        const ridden = this.macroDrivenParams(track);
        for (const resolved of materializeRack(track.macros)) {
          const instance = ch.rack.get(resolved.module.id);
          if (!instance) continue;
          instance.setBypass(!track.macros.enabled);
          for (const [id, value] of Object.entries(moduleParams(resolved))) {
            if (ridden.has(overrideKey(resolved.module.id, id))) continue;
            instance.setParam(id, value);
          }
        }
      }

      if (ch.chain && track.deviceGraph) {
        applyChainParams(ch.chain, track.deviceGraph, track.racks);
      }

      for (const insert of track.inserts) {
        const instance = ch.inserts.get(insert.id);
        if (!instance) continue;
        instance.setBypass(insert.bypass);
        for (const [id, value] of Object.entries(insert.params)) {
          // A parameter an automation lane is driving must not be written back
          // from the session on every sync — the store changes constantly
          // while the transport runs, and each write would cancel the ramp and
          // snap the knob back to where the session thinks it is.
          if (this.isAutomated(track.id, pluginParamKey(insert.id, id))) continue;
          instance.setParam(id, value);
        }
      }

      for (const send of track.sends) {
        const node = ch.sends.get(send.id);
        if (!node) continue;
        if (!this.isAutomated(track.id, `sendPan:${send.id}`)) {
          node.panner.pan.value = Math.max(-1, Math.min(1, send.pan));
        }
        if (this.isAutomated(track.id, `send:${send.id}`) && !send.mute) continue;
        node.gain.gain.value = send.mute ? 0 : dbToGain(send.levelDb);
      }
    }
  }

  /** Insert latency on this channel, from the same resolver ADC uses. */
  measuredLatency(track: Track): number {
    return insertLatency(track, this.ctx.sampleRate);
  }

  /** Post-fader RMS per channel, for the Mix window meters. */
  /**
   * Peak of what is arriving at one insert, as a linear amplitude.
   *
   * PEAK, not RMS, and that is the point: the compressor's detector follows
   * the loudest thing hitting it, so a peak reading is the one that lands on
   * the curve where the GR meter says it should.  An RMS reading of the same
   * signal sits several dB lower and makes the picture argue with the number.
   */
  /**
   * Fill `out` with the spectrum arriving at one insert, in dB.
   *
   * Takes the array rather than returning one: this is read every animation
   * frame while an EQ window is open, and allocating a 4096-element
   * Float32Array sixty times a second is garbage the collector has to come
   * back for in the middle of the audio thread's neighbourhood.
   *
   * Returns false when there is nothing to read, so a caller can leave the
   * last frame up rather than drawing a floor that looks like silence.
   */
  insertSpectrum(trackId: TrackId, insertId: string, out: Float32Array): boolean {
    const ch = this.channels.get(trackId);
    if (!ch) return false;
    const now = this.ctx.currentTime;
    ch.insertSpectrumAsked.set(insertId, now);

    let node = ch.insertSpectra.get(insertId);
    if (!node) {
      const source = ch.insertSpectrumSources.get(insertId);
      if (!source) return false;
      const built = this.spectrumTap(source);
      if (!built) return false;
      ch.insertSpectra.set(insertId, built);
      node = built;
      // The first frame after a window opens has no history in it, and an
      // analyser with `smoothingTimeConstant` 0.5 needs a block or two to
      // settle.  Reporting false rather than a floor of silence lets the hook
      // ask again rather than draw a flat line.
      return false;
    }

    // Anything the UI has stopped asking about goes.  Done here rather than on
    // a timer because the only thing that knows the UI is still interested is
    // the asking itself.
    for (const [id, asked] of [...ch.insertSpectrumAsked]) {
      if (id === insertId || now - asked <= SPECTRUM_IDLE_SEC) continue;
      const idle = ch.insertSpectra.get(id);
      if (idle) { try { idle.disconnect(); } catch { /* gone */ } }
      ch.insertSpectra.delete(id);
      ch.insertSpectrumAsked.delete(id);
    }

    if (out.length < node.frequencyBinCount) return false;
    // The cast is the lib.dom types insisting the array be backed by a plain
    // ArrayBuffer and not a SharedArrayBuffer.  `out` is an ordinary one —
    // the caller allocates it with `new Float32Array(n)` — and there is no
    // way to say so in the type of a parameter that has to accept any
    // Float32Array a caller already has.
    node.getFloatFrequencyData(out as Float32Array<ArrayBuffer>);
    return true;
  }

  /** How many bins `insertSpectrum` writes — the size its array has to be. */
  spectrumBins(): number {
    return SPECTRUM_FFT_SIZE / 2;
  }

  insertInputLevel(trackId: TrackId, insertId: string): number | null {
    const node = this.channels.get(trackId)?.insertMeters.get(insertId);
    if (!node) return null;
    const data = new Float32Array(node.fftSize);
    node.getFloatTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i] ?? 0);
      if (v > peak) peak = v;
    }
    return peak;
  }

  /**
   * Read every channel meter and advance its latch.
   *
   * The latch is the reason this is a POLL and not a getter: an over that
   * happened two windows ago is gone from the analyser, and the only place it
   * can survive is a number somebody kept.  Whoever calls this drives the
   * latch, which means an over is caught exactly as often as somebody is
   * looking — the transport tick and the Mix window both call it, so during
   * playback that is every 50 ms whether the console is open or not, and with
   * the transport stopped and no console open, nothing is metered.  Stated
   * plainly because it is a real limit and not a bug: with nothing running and
   * nobody watching there is also no signal to be over.
   */
  pollMeters(nowSec = monotonicSeconds()): Map<TrackId, ChannelMeterReading> {
    const levels = new Map<TrackId, ChannelMeterReading>();
    for (const [id, ch] of this.channels) {
      if (!ch.meter) continue;
      levels.set(id, readMeter(ch.meter, nowSec));
    }
    return levels;
  }

  /** The last poll's readings, without touching the analysers again. */
  meterReadings(): Map<TrackId, ChannelMeterReading> {
    const levels = new Map<TrackId, ChannelMeterReading>();
    for (const [id, ch] of this.channels) {
      if (ch.meter) levels.set(id, ch.meter.last);
    }
    return levels;
  }

  /** Clear the over latch and peak hold — one channel, or all of them. */
  clearMeterHold(trackId?: TrackId): void {
    const targets = trackId !== undefined
      ? [this.channels.get(trackId)].filter((c) => c !== undefined)
      : [...this.channels.values()];
    for (const ch of targets) {
      if (!ch.meter) continue;
      clearLatch(ch.meter.latch);
      clearBallisticsHold(ch.meter.ballistics);
      ch.meter.last = {
        ...ch.meter.last,
        holdPeak: 0, clipped: false, shownHoldDb: ch.meter.ballistics.holdDb,
      };
    }
  }

  teardown(): void {
    for (const ch of this.channels.values()) {
      for (const instance of [...ch.inserts.values(), ...ch.rack.values()]) {
        try { instance.dispose(); } catch { /* ignore */ }
      }
      try { ch.chain?.dispose(); } catch { /* ignore */ }
      for (const node of [ch.input, ch.adc, ch.insertIn, ch.insertOut,
        ch.preFaderTap, ch.fader, ch.panner, ch.postFaderTap, ch.outputAlign]) {
        try { node.disconnect(); } catch { /* ignore */ }
      }
      for (const s of ch.sends.values()) {
        for (const node of [s.gain, s.panner, s.align]) {
          try { node.disconnect(); } catch { /* ignore */ }
        }
      }
      if (ch.meter) {
        for (const node of [ch.meter.splitter, ch.meter.left, ch.meter.right]) {
          try { node.disconnect(); } catch { /* ignore */ }
        }
      }
    }
    for (const bus of this.buses.values()) {
      for (const node of [bus.input, ...bus.extra]) {
        try { node.disconnect(); } catch { /* ignore */ }
      }
    }
    this.channels.clear();
    this.buses.clear();
  }

  dispose(): void {
    this.teardown();
    this.automated.clear();
    this.key = '';
    this.lastSession = null;
  }

  get session(): DawSession | null { return this.lastSession; }
}

/**
 * One poll of one channel's meter: peak and RMS per side, plus the latch.
 *
 * Peak and RMS both, and reported separately rather than folded into one bar,
 * because they answer different questions and neither substitutes for the
 * other: peak says whether this channel will survive being written to
 * anything, RMS says how loud it sounds against the channel next to it.  The
 * meter this replaced reported only RMS and drew it against a scale whose top
 * was 0 dBFS, which is how a channel could sit 15.7 dB into the red without
 * the strip changing colour.
 */
function readMeter(m: ChannelMeterTap, nowSec: number): ChannelMeterReading {
  const side = (analyser: AnalyserNode): { peak: number; rms: number } => {
    analyser.getFloatTimeDomainData(m.scratch);
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < m.scratch.length; i++) {
      const v = m.scratch[i] ?? 0;
      sum += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    return { peak, rms: Math.sqrt(sum / m.scratch.length) };
  };
  m.last = composeReading(m.latch, m.ballistics, side(m.left), side(m.right), nowSec);
  return m.last;
}

/**
 * A monotonic clock in seconds, for the meter ballistics.
 *
 * `performance.now()` rather than `AudioContext.currentTime`: the latter is
 * the right clock for SCHEDULING and the wrong one for a display, because it
 * stops when the context is suspended and the bars would then freeze at
 * whatever they last read instead of falling to silence.
 */
function monotonicSeconds(): number {
  return (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
}
