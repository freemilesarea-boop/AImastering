// DawRuntime — the live audio side of the DAW workspace.
//
// Owns the AudioContext, the mixer graph, the clip scheduler and the
// transport loop.  The store drives it; it reports position and meter levels
// back through callbacks so the store never has to poll the graph.
//
// Only ONE AudioContext is created, and only on the first real transport
// gesture — browsers refuse to start one without a user gesture, and a
// suspended context that nobody resumed is the classic "no sound" bug.

import type { Clip, DawSession, TrackId } from '../model/types.js';
import { MixerEngine } from './mixer-engine.js';
import type { ChannelMeterReading } from '../model/channel-meter.js';
import { LoudnessStream, type LiveLoudnessMetrics } from '../../audio/loudnessStream.js';
import { trackClips } from '../model/session-ops.js';
import { ClipPlayer, FIRST_WINDOW_SEC, reapFinished } from './clip-player.js';
import { ControlRoomNode } from './control-room-node.js';
import { DEFAULT_CONTROL_ROOM, type ControlRoomState } from '../model/control-room.js';
import {
  arpStepsDue, arpStepsFor, liveNotes, stepSeconds, timedInsert,
  type ArpeggiatorInsert,
} from '../model/midi-insert.js';
import { midiInsertsOf } from '../model/midi-insert-track.js';
import { getCached, pinFiles, preloadAll } from './audio-cache.js';
import { findInstrument, type InstrumentVoice } from './instruments.js';
import { ensureDetectorWorklet } from './plugin-kit.js';
import { InputCapture, openCapture } from './recorder.js';
import { Metronome } from './metronome.js';
import { SlotPlayer, type SlotVoice } from './slot-player.js';
import { tempoMapOf } from '../model/tempo-map.js';
import { noteSpan, partClock } from '../model/note-time.js';
import {
  MidiInputHandle, anchorTimebase, midiFailureReason, openMidiInputs,
} from './midi-input.js';
import type { CaptureEvent } from '../model/midi-capture.js';
import { MidiHolds, type MidiHolder } from '../model/midi-hold.js';
import { createNote, type MidiNote } from '../model/midi.js';
import type { RecordPlan } from '../model/recording.js';

export interface LoopState {
  enabled: boolean;
  startSec: number;
  endSec: number;
}

const TICK_MS = 50;
const LOOKAHEAD_SEC = 1.0;

/**
 * The fastest step a live arpeggiator will run, in seconds.
 *
 * Inherited from the `Math.max(20, …)` the old timer-period clamp applied, so
 * no setting changes behaviour by moving to the audio clock.
 */
const ARP_MIN_STEP_SEC = 0.02;

/**
 * How far behind the audio clock an arp may fall before it gives up catching up.
 *
 * A suspended tab or a sleeping laptop stops the poll while the audio clock
 * keeps its own count, so `nextSec` can come back minutes behind.  Walking
 * forward a step at a time from there fires every missed step at once, which
 * is a burst of several hundred notes.  Past this, the run resumes from now.
 */
const ARP_RESYNC_SEC = 0.5;

/**
 * How long after a one-shot voice ends before something comes back for it.
 *
 * A timer that fires exactly at `endsAt` tends to arrive a quantum early and
 * find nothing finished, which costs a whole extra round trip.
 */
const ONE_SHOT_REAP_MARGIN_MS = 30;
/** How long a live voice is scheduled for before the key comes up. */
const LIVE_HOLD_SEC = 30;
/** The same ceiling in beats — long enough that no curve ever reaches it. */
const LIVE_HOLD_BEATS = 64;
/** Fallback release when the instrument has no release parameter. */
const LIVE_RELEASE_SEC = 0.12;
/**
 * How long an auditioned note sounds.
 *
 * Long enough to hear what an instrument DOES — a Rhodes' bell, a pad's
 * opening — and short enough that running a finger down the keyboard does not
 * leave a chord behind.
 */
const PREVIEW_SEC = 0.7;

/**
 * One pass of the transport, as captured.
 *
 * Both halves come back together because they were recorded together: the
 * microphones and the keyboard rode the same transport from the same tape
 * zero, and committing them as one edit is the only way the takes line up in
 * the undo history as well as on the timeline.
 */
export interface CapturedPass {
  audio: Map<TrackId, { channels: Float32Array[]; sampleRate: number }>;
  /** Null when no instrument track was armed. */
  midi: { events: CaptureEvent[]; trackIds: TrackId[] } | null;
  /** Seconds of transport that actually rolled. */
  tapeSec: number;
}

interface LiveVoice {
  gate: GainNode;
  voice: { stop: (at: number) => void };
  releaseSec: number;
}

class DawRuntime {
  private ctx: AudioContext | null = null;
  private engine: MixerEngine | null = null;
  private player: ClipPlayer | null = null;
  /**
   * The monitor path, between the mix and the speakers.
   *
   * Built HERE and nowhere else.  `offline-render.ts` hands the mixer the
   * render destination directly, so a bounce cannot carry the monitor level:
   * not because a flag is checked, but because in that path this object is
   * never constructed.
   */
  private controlRoom: ControlRoomNode | null = null;
  /** BS.1770 metering on the master bus.  Null until the context exists. */
  private loudness: LoudnessStream | null = null;
  private loudnessMetrics: LiveLoudnessMetrics | null = null;
  private loudnessState: 'off' | 'starting' | 'on' | 'failed' = 'off';
  private controlRoomState: ControlRoomState = DEFAULT_CONTROL_ROOM;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Animation-frame handle for the cursor — see `startPositionFrames`. */
  private raf: number | null = null;
  /** The click.  Not in the mix — see engine/metronome.ts. */
  readonly metronome = new Metronome();
  private session: DawSession | null = null;
  private loop: LoopState = { enabled: false, startSec: 0, endSec: 0 };

  // ── Session View ────────────────────────────────────────────────────────
  /**
   * The Session clock runs independently of the arrangement transport, so
   * clips can be jammed with the timeline stopped — which is the entire point
   * of a clip launcher.
   */
  private sessionOrigin: number | null = null;
  private sessionBarSec = 2;
  /**
   * Session View slots.  The repeat is the SlotPlayer's; the sounds are made
   * here and handed to it — see `slot-player.ts` for why a slot cannot lean
   * on the transport's tick.
   */
  private slotPlayer = new SlotPlayer(() => this.ctx?.currentTime ?? 0, LOOKAHEAD_SEC);
  /** Runs only while a slot is live; the transport's own timer may be off. */
  private slotTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * How far ahead the scheduler is currently asked to reach.
   *
   * It starts small when playback begins and grows to `LOOKAHEAD_SEC` — see
   * `fillLookahead`.  The transport's timer reads the SAME number, or it
   * would race the staged fill and do the whole remaining second in one
   * block, which is the thing being avoided.
   */
  private reachSec = LOOKAHEAD_SEC;

  /** Position updates while the transport runs (seconds). */
  onPosition: ((sec: number) => void) | null = null;
  /** Fired when playback stops on its own (end of session). */
  onStopped: (() => void) | null = null;
  /** Fired when a punch-out ends a recording by itself. */
  onPunchOut: (() => void) | null = null;

  /**
   * Live inputs, one per armed audio track.
   *
   * A band take is several microphones at once, so this is a map rather than a
   * single capture: each armed track opens its OWN `getUserMedia` stream with
   * its own device and channel count, monitors through its own channel strip,
   * and hands back its own tape.  Nothing is shared between them but the
   * transport.
   */
  private captures = new Map<TrackId, InputCapture>();
  /** Tracks whose input is currently routed to their channel input. */
  private monitored = new Set<TrackId>();
  private punchOutAtSec: number | null = null;

  // ── MIDI input ──────────────────────────────────────────────────────────
  private midi: MidiInputHandle | null = null;
  /**
   * Every armed instrument track.
   *
   * One keyboard, several tracks: the same performance sounds through each
   * armed instrument and is committed to each of them.  That is what layering
   * a pad under a piano means, and it is what every DAW does with more than
   * one MIDI track armed.
   */
  private midiTrackIds: TrackId[] = [];
  private midiMonitor = false;
  private midiEvents: CaptureEvent[] = [];
  private midiRecording = false;
  private midiTapeZeroSec = 0;
  /** One live voice per sounding key, so a note-off finds exactly its own. */
  private liveVoices = new Map<string, LiveVoice>();
  /**
   * One running arpeggiator per track, while keys are held.
   *
   * Its own clock rather than the transport's, because somebody trying out a
   * patch is usually not rolling — a hardware arp behaves the same way.  The
   * STEPS themselves come from `arpStepsFor`, which is the function the
   * rendered part uses, so what is heard live and what plays back cannot
   * disagree.
   *
   * `nextSec` is an AUDIO-clock time, and that is the whole of this block's
   * history.  The timer used to be a `setInterval` whose period WAS the
   * musical step, with each note played at `currentTime` when the callback
   * arrived.  The timer runs on the main thread, which is also where React
   * renders, the waveform is drawn and the GC runs, so what arrived was not a
   * step.  Measured in Electron's Chromium 120, a 125 ms step (16ths at 120
   * BPM), read on the audio clock:
   *
   *     main thread           shortest   median   longest   spread
   *     idle                     119.0    124.8     127.7      8.7
   *     40 ms frames / 100 ms     98.7    127.7     162.5     63.9
   *     120 ms blocks / 200 ms     29.0    171.2     200.3    171.2
   *
   * Under load a step that should be 125 ms arrived 29 ms after the one
   * before it, and then 200 ms after that — which is "the song speeds up,
   * then slows down, then stutters" said in milliseconds.  Drift was never
   * the problem: over six seconds it came to 5.5 ms.  The jitter was.
   *
   * So the timer is no longer the clock.  It is a poll at half a step, and
   * every note is scheduled at an absolute audio time computed by adding step
   * lengths — the audio thread then plays it exactly there no matter when the
   * poll arrived.  Under 40 ms UI frames nothing was late at all; under the
   * pathological 120-every-200 it was late once in fifty by 46 ms.
   */
  private liveArps = new Map<TrackId, {
    /** Null only between the state being made and the first pump arming it. */
    timer: ReturnType<typeof setTimeout> | null;
    step: number;
    /** When the next step sounds, on the audio clock. */
    nextSec: number;
    held: Map<string, { pitch: number; velocity: number; channel: number }>;
    insert: ArpeggiatorInsert;
  }>();

  /**
   * Voices nobody holds: an arp step, a preview click.
   *
   * THEY USED TO BE DROPPED ON THE FLOOR.  `playNote` hands back a voice whose
   * `stop` disconnects everything it built, and two call sites threw that away
   * — `previewNote` and the arp's step.  A voice that is never stopped is
   * still connected, and a connected voice is still rendered, forever.  The
   * cost is not theoretical and it is not small; measured in Chromium 120 with
   * one polysynth note of 0.1 s, net of an empty render:
   *
   *     render length      1 s     2 s     4 s
   *     never stopped      8.6    10.0    18.4
   *     stopped            2.5     1.7     3.4
   *
   * Stopped, a finished note costs the same whatever the render; unstopped, it
   * costs more the longer the context runs, because it never stops rendering.
   * An arp at eight steps a second leaves 480 of them behind in a minute, and
   * the room this app puts every instrument in — `dcCoupled`'s DC blocker — is
   * an `IIRFilterNode`, which Chromium renders whether or not it can be heard.
   *
   * `reapFinished` rather than a second answer to "is this voice done": the
   * clip player already had the only one.
   */
  private oneShots: { stop: (at: number) => void; endsAtCtxTime: number }[] = [];
  private oneShotTimer: ReturnType<typeof setTimeout> | null = null;

  /** Every MIDI message that arrives, for the activity light and the pitch. */
  onMidiActivity: ((event: CaptureEvent) => void) | null = null;
  /**
   * Anything else that wants the raw stream — the control surface, MIDI learn.
   *
   * A registry rather than one more callback slot, because these listeners
   * outlive each other: a surface stays mapped while tracks are armed and
   * disarmed underneath it, and learn is a listener that removes itself.
   */
  private midiListeners = new Set<(event: CaptureEvent) => void>();
  /**
   * Who, other than a track, wants the port kept open.
   *
   * The rule lives in `MidiHolds` rather than here because this class cannot
   * be imported into a test (it builds an AudioContext) and the rule is the
   * part that was wrong: one shared flag meant turning audition off closed
   * the port out from under a mapped control surface.
   */
  private midiHolds = new MidiHolds();

  get isReady(): boolean { return this.ctx !== null; }
  get isPlaying(): boolean { return this.player?.isPlaying ?? false; }
  get sampleRate(): number { return this.ctx?.sampleRate ?? 48_000; }
  get mixer(): MixerEngine | null { return this.engine; }
  get context(): AudioContext | null { return this.ctx; }
  /** The capture open for one track, if any. */
  inputFor(trackId: TrackId): InputCapture | null {
    return this.captures.get(trackId) ?? null;
  }
  /** Every track with an audio input open — what `canRecord` checks against. */
  get openInputTracks(): TrackId[] { return [...this.captures.keys()]; }
  get midiInput(): MidiInputHandle | null { return this.midi; }
  get isMidiOpen(): boolean { return this.midi !== null; }

  // ── Input ───────────────────────────────────────────────────────────────

  /**
   * Open (or re-open) the audio input.  Monitoring is a separate decision from
   * capturing: the input is routed into the armed track's channel only when
   * asked, so the player hears themselves through their own inserts.
   */
  async openInput(
    session: DawSession, trackId: TrackId,
    options: {
      deviceId?: string | null; channels?: 1 | 2; monitor?: boolean;
      /** Zero-based first device channel — which socket of the interface. */
      firstChannel?: number;
    } = {},
  ): Promise<InputCapture | null> {
    if (!this.ensure(session.sampleRate)) return null;
    const ctx = this.ctx;
    if (!ctx) return null;
    await ctx.resume();
    // Only THIS track's input is replaced.  Re-opening one track's device in
    // the middle of arming five would otherwise silence the other four.
    this.closeInput(trackId);
    this.sync(session);

    const channels = options.channels ?? 1;
    const capture = await openCapture(ctx, {
      deviceId: options.deviceId ?? null,
      channels,
      patch: { firstChannel: Math.max(0, options.firstChannel ?? 0), channels },
    });
    this.captures.set(trackId, capture);
    if (options.monitor) this.setMonitoring(trackId, true);
    return capture;
  }

  // ── Control room ────────────────────────────────────────────────────────

  /** What the monitor path is set to.  Never part of a render. */
  get controlRoomSettings(): ControlRoomState { return this.controlRoomState; }

  /**
   * Push monitor settings onto the graph.
   *
   * Kept even when the context does not exist yet, so a level set before the
   * first transport gesture is applied the moment the engine comes up rather
   * than being silently dropped.
   */
  setControlRoom(state: ControlRoomState): void {
    this.controlRoomState = state;
    this.controlRoom?.apply(state);
  }

  /** Route (or unroute) one track's live input through its own channel. */
  setMonitoring(trackId: TrackId, on: boolean): void {
    const capture = this.captures.get(trackId);
    if (!capture) return;
    if (this.monitored.has(trackId)) {
      try { capture.monitorNode.disconnect(); } catch { /* not connected */ }
      this.monitored.delete(trackId);
    }
    if (!on) return;
    const channel = this.engine?.channel(trackId);
    if (!channel) return;
    capture.monitorNode.connect(channel.input);
    this.monitored.add(trackId);
  }

  /** Turn monitoring on or off for everything that is open. */
  setAllMonitoring(on: boolean): void {
    for (const trackId of this.captures.keys()) this.setMonitoring(trackId, on);
  }

  // ── MIDI ────────────────────────────────────────────────────────────────

  /**
   * Open a keyboard for an instrument track.
   *
   * Monitoring is the default and not really optional in practice: a keyboard
   * you cannot hear is a keyboard you cannot play.  It is still a flag, because
   * a player using their hardware synth's own sound wants the DAW silent.
   */
  async openMidiInput(
    session: DawSession, trackIds: readonly TrackId[],
    options: { deviceId?: string | null; monitor?: boolean } = {},
  ): Promise<MidiInputHandle> {
    this.ensure(session.sampleRate);
    // A re-open really does replace the port, hold or no hold — the holders
    // keep their claim on the NEW port, which is what they actually wanted.
    this.detachMidi();
    this.midi?.close();
    this.midi = null;
    this.sync(session);

    const handle = await openMidiInputs(options.deviceId ?? null);
    this.midi = handle;
    this.midiTrackIds = [...trackIds];
    this.midiMonitor = options.monitor ?? true;
    // Not recording yet, so a message stamped now belongs at the playhead.
    handle.fallbackSec = () => this.midiTapeZeroSec;
    handle.onMessage((event) => this.receiveMidi(event));
    return handle;
  }

  /**
   * Close the port — unless something else is holding it open, in which case
   * only the tracks are detached and the surface keeps hearing the desk.
   */
  closeMidiInput(): void {
    this.detachMidi();
    if (!this.midiHolds.shouldClose(this.midiTrackIds.length)) return;
    this.midi?.close();
    this.midi = null;
  }

  /** Let go of the tracks without deciding the port's fate. */
  private detachMidi(): void {
    this.allNotesOff();
    this.midiTrackIds = [];
    this.midiRecording = false;
    this.midiEvents = [];
  }

  setMidiMonitoring(on: boolean): void {
    this.midiMonitor = on;
    if (!on) this.allNotesOff();
  }

  /** Which tracks the keyboard plays into.  Changing them silences what is held. */
  setMidiTracks(trackIds: readonly TrackId[]): void {
    const same = trackIds.length === this.midiTrackIds.length
      && trackIds.every((id, i) => this.midiTrackIds[i] === id);
    if (same) return;
    this.allNotesOff();
    this.midiTrackIds = [...trackIds];
  }

  /**
   * Listen to every incoming MIDI message.
   *
   * Returns the unsubscribe.  Independent of arming: a control surface has to
   * work with nothing armed at all, which is most of the time.
   */
  addMidiListener(listener: (event: CaptureEvent) => void): () => void {
    this.midiListeners.add(listener);
    return () => this.midiListeners.delete(listener);
  }

  /**
   * Open the MIDI port for something that is not a track, and keep it open.
   *
   * Arming opens the port too, and disarming closes it — which would take the
   * control surface down with it.  The holder set is what stops that: while
   * anyone is holding the port, `closeMidiInput` only detaches the tracks.
   */
  async holdMidiOpen(
    session: DawSession, deviceId: string | null, holder: MidiHolder,
  ): Promise<boolean> {
    this.midiHolds.hold(holder);
    if (this.midi) return this.midi.deviceCount > 0;
    try {
      const handle = await this.openMidiInput(session, [], { deviceId, monitor: false });
      return handle.deviceCount > 0;
    } catch {
      this.midiHolds.release(holder);
      throw new Error(midiFailureReason() ?? 'MIDI 입력을 열 수 없습니다');
    }
  }

  /** Whether this holder currently has a claim — for reporting, not deciding. */
  hasMidiHold(holder: MidiHolder): boolean { return this.midiHolds.has(holder); }

  /** Names of the inputs currently open — how feedback finds the matching output. */
  midiDeviceNames(): string[] {
    return this.midi?.deviceNames ?? [];
  }

  /**
   * Let go of ONE holder's claim.
   *
   * The port closes only when nobody else is holding it and no track wants it,
   * so switching audition off never takes a mapped control surface with it.
   */
  releaseMidiHold(holder: MidiHolder): void {
    this.midiHolds.release(holder);
    if (this.midiHolds.shouldClose(this.midiTrackIds.length)) this.closeMidiInput();
  }

  /**
   * Sound one note now, on a track's own instrument.
   *
   * The audition a piano roll's keyboard owes you: press a key, hear what
   * that track will play there.
   *
   * It takes the session because an audition is very often the FIRST sound
   * the app makes.  The context is created on a user gesture and the channels
   * are built by `sync`, so a preview that merely looked both up would return
   * false on a freshly opened project — and from the user's side a key that
   * silently does nothing is the same key we already had.
   *
   * The LITERAL pitch is played, not the pitch a MIDI insert would shape it
   * into.  A transpose in the chain would answer the C key with a D, and the
   * question this gesture asks is which sound sits on this key.
   *
   * Finite: the instrument descriptors schedule attack through release from a
   * duration known up front, so unlike a held key this needs no gate and
   * cannot be left hanging by a note-off that never comes.
   *
   * Returns whether anything sounded, so a caller can say so when nothing did.
   */
  previewNote(
    session: DawSession, trackId: TrackId, pitch: number,
    velocity = 0.8, durationSec = PREVIEW_SEC,
  ): boolean {
    if (!this.ensure()) return false;
    const ctx = this.ctx;
    if (!ctx) return false;
    // Only when the channel is missing.  `sync` rebuilds the whole graph, and
    // doing that on every keypress would tear down voices still ringing from
    // the key before it.
    if (!this.engine?.channel(trackId)) this.sync(session);
    const channel = this.engine?.channel(trackId);
    if (!channel) return false;
    const track = session.tracks.find((t) => t.id === trackId);
    const instrument = findInstrument(track?.instrumentId ?? 'polysynth');
    if (!instrument) return false;
    this.keepOneShot(instrument.playNote({
      ctx,
      destination: channel.input,
      note: createLiveNote(pitch, Math.max(0, Math.min(1, velocity))),
      config: { bendRangeSemitones: 2, mpe: false },
      when: ctx.currentTime,
      durationSec,
      params: { ...(track?.instrumentParams ?? {}) },
    }));
    return true;
  }

  private receiveMidi(event: CaptureEvent): void {
    if (this.midiRecording) this.midiEvents.push(event);
    if (this.midiMonitor) this.playLive(event);
    this.onMidiActivity?.(event);
    for (const listener of this.midiListeners) listener(event);
  }

  /**
   * Sound one incoming message.
   *
   * The instrument descriptors schedule a whole note — attack, decay, release —
   * from a duration known up front, and a live note has no duration until the
   * key comes up.  So the voice is started with a long hold and routed through
   * a gate of our own; the note-off rides the gate down and then tears the
   * voice out.  Native nodes only, same as everywhere else.
   */
  private playLive(event: CaptureEvent): void {
    const ctx = this.ctx;
    if (!ctx) return;

    if (event.kind === 'noteOn') {
      // Every armed instrument track sounds it — the voice key carries the
      // track id so each one is released by its own note-off.
      for (const trackId of this.midiTrackIds) {
        const channel = this.engine?.channel(trackId);
        if (!channel) continue;
        const track = this.session?.tracks.find((t) => t.id === trackId);
        const instrument = findInstrument(track?.instrumentId ?? 'polysynth');
        if (!instrument) continue;

        const chain = midiInsertsOf(track);
        const arp = timedInsert(chain);
        if (arp?.kind === 'arpeggiator') {
          // The key joins the held chord instead of sounding; the arp's own
          // clock decides what is played and when.
          this.holdForArp(trackId, arp, event);
          continue;
        }

        // The stateless head of the chain — a transpose, a chorder, a split.
        // One key can turn into several notes or into none, and none is a
        // real answer: a split keyboard is silent above the split.
        const shaped = liveNotes(event.pitch, event.velocity, event.channel, chain);
        const params = { ...(track?.instrumentParams ?? {}) };
        for (const note of shaped) {
          // Keyed by the PLAYED pitch as well as the pressed one, so a chorder
          // that adds three notes has three voices to release.
          const key = `${trackId}:${event.channel}:${event.pitch}:${note.pitch}`;
          this.releaseLive(key, 0);
          const gate = ctx.createGain();
          gate.gain.value = 1;
          gate.connect(channel.input);
          const voice = instrument.playNote({
            ctx,
            destination: gate,
            note: { ...createLiveNote(note.pitch, note.velocity), channel: note.channel },
            config: { bendRangeSemitones: 2, mpe: false },
            when: ctx.currentTime,
            durationSec: LIVE_HOLD_SEC,
            params,
          });
          this.liveVoices.set(key, {
            gate, voice, releaseSec: Math.max(0.03, params['release'] ?? LIVE_RELEASE_SEC),
          });
        }
      }
      return;
    }

    if (event.kind === 'noteOff') {
      for (const trackId of this.midiTrackIds) {
        this.releaseArp(trackId, event.channel, event.pitch);
        // Release every voice this key started.  A chorder made several, and
        // a chain that made none leaves nothing to find, which is fine.
        const prefix = `${trackId}:${event.channel}:${event.pitch}:`;
        for (const key of [...this.liveVoices.keys()]) {
          if (key.startsWith(prefix)) this.releaseLive(key, undefined);
        }
      }
      return;
    }

    // 120 = all sound off, 123 = all notes off.  Both are what a controller
    // sends when it is unplugged mid-chord, and ignoring them is how a note
    // gets stuck on forever.
    if (event.kind === 'cc' && (event.controller === 120 || event.controller === 123)) {
      this.allNotesOff();
    }
  }

  /**
   * Add a key to a track's held chord, starting the arp if it was not running.
   *
   * The step counter is NOT reset when a key joins a chord already playing —
   * that is what makes adding a note to a held chord change the run rather
   * than restart it, which is what every hardware arp does and what anybody
   * playing one expects.
   */
  private holdForArp(
    trackId: TrackId, insert: ArpeggiatorInsert,
    event: { pitch: number; velocity: number; channel: number },
  ): void {
    const key = `${event.channel}:${event.pitch}`;
    const running = this.liveArps.get(trackId);
    if (running) {
      running.held.set(key, { pitch: event.pitch, velocity: event.velocity, channel: event.channel });
      // A changed setting takes effect on the next step rather than on the
      // next chord, so turning the rate knob is audible while holding.  That
      // is true of the RATE now too — `arpPump` reads the step length back out
      // of this on every poll, where the old timer baked it in at the press.
      running.insert = insert;
      return;
    }

    const held = new Map([[key,
      { pitch: event.pitch, velocity: event.velocity, channel: event.channel }]]);
    const state = {
      timer: null as ReturnType<typeof setTimeout> | null,
      step: 0,
      // The first step sounds at the first audio time there is, which is now:
      // a key press that makes no sound until 125 ms later reads as the arp
      // being broken.
      nextSec: this.ctx?.currentTime ?? 0,
      held,
      insert,
    };
    this.liveArps.set(trackId, state);
    this.arpPump(trackId);
  }

  /**
   * Schedule every step this track's arp owes inside the next step's worth of
   * time, then come back for the next ones.
   *
   * The poll rate and the step rate are different things now, and the poll is
   * recomputed from the CURRENT rate and tempo every time round — so turning
   * the rate knob or the tempo while holding a chord is heard.  It did not
   * used to be: the step length went into `setInterval` once, at the key
   * press, and nothing afterwards could change it.  The Rate knob moved the
   * gate length and the pattern and left the rate alone.
   */
  private arpPump(trackId: TrackId): void {
    const state = this.liveArps.get(trackId);
    const ctx = this.ctx;
    if (!state || !ctx) return;

    const stepSec = Math.max(
      ARP_MIN_STEP_SEC,
      stepSeconds(state.insert, this.session?.tempoBpm ?? 120),
    );
    // The arithmetic lives in `midi-insert.ts`, where it can be checked
    // against numbers rather than against an AudioContext.
    const due = arpStepsDue(state.nextSec, ctx.currentTime, stepSec, ARP_RESYNC_SEC);
    for (const whenSec of due.times) this.soundArpStep(trackId, state, whenSec, stepSec);
    state.nextSec = due.nextSec;

    // Half a step, capped: the cap is what makes a change from a slow rate to
    // a fast one take effect promptly rather than at the end of the slow poll
    // it was already waiting out.
    state.timer = globalThis.setTimeout(
      () => this.arpPump(trackId),
      Math.min(TICK_MS, Math.max(5, stepSec * 500)),
    );
  }

  /** Play one step of a running arp, at an absolute time on the audio clock. */
  private soundArpStep(
    trackId: TrackId,
    state: { step: number; held: Map<string, { pitch: number; velocity: number; channel: number }>;
      insert: ArpeggiatorInsert },
    whenSec: number,
    stepSec: number,
  ): void {
    const ctx = this.ctx;
    const channel = this.engine?.channel(trackId);
    const track = this.session?.tracks.find((t) => t.id === trackId);
    const instrument = findInstrument(track?.instrumentId ?? 'polysynth');
    if (!ctx || !channel || !instrument) return;

    const held = [...state.held.values()].map((k, i) => createNote({
      id: `arp-${i}`,
      pitch: k.pitch, velocity: k.velocity, channel: k.channel,
      startBeat: 0, durationBeat: 1,
    }));
    const steps = arpStepsFor(held, state.insert, state.step, state.step + 1);
    state.step += 1;

    const gateSec = stepSec * Math.max(0.05, Math.min(1, state.insert.gate));
    const params = { ...(track?.instrumentParams ?? {}) };
    for (const step of steps) {
      // Finite one-shots — an arp step has a length, unlike a held key, so it
      // needs no gate of its own and cannot be left hanging by a lost note-off.
      // Kept, because finite is not the same as free: see `oneShots`.
      this.keepOneShot(instrument.playNote({
        ctx,
        destination: channel.input,
        note: createLiveNote(step.pitch, step.velocity),
        config: { bendRangeSemitones: 2, mpe: false },
        when: whenSec,
        durationSec: gateSec,
        params,
      }));
    }
  }

  /**
   * Hold on to a voice nobody else will, and make sure something comes back
   * for it.
   *
   * The timer re-arms itself rather than being one per voice: an arp at a
   * sixteenth is eight voices a second and eight timers a second with it, and
   * the reap is one pass over a short list.
   */
  private keepOneShot(voice: InstrumentVoice): void {
    this.oneShots.push({ stop: voice.stop, endsAtCtxTime: voice.endsAt });
    this.scheduleOneShotReap();
  }

  private reapOneShots(): void {
    const ctx = this.ctx;
    if (!ctx || this.oneShots.length === 0) return;
    this.oneShots = reapFinished(this.oneShots, ctx.currentTime);
  }

  /**
   * Come back when the earliest of them is done.
   *
   * Not on the transport's tick: a preview click and a held arp both happen
   * with the transport stopped, which is most of the time somebody is trying
   * out a sound.
   */
  private scheduleOneShotReap(): void {
    if (this.oneShotTimer !== null || this.oneShots.length === 0) return;
    const now = this.ctx?.currentTime ?? 0;
    let earliest = Infinity;
    for (const v of this.oneShots) earliest = Math.min(earliest, v.endsAtCtxTime);
    const waitMs = Number.isFinite(earliest)
      ? Math.max(TICK_MS, (earliest - now) * 1000 + ONE_SHOT_REAP_MARGIN_MS)
      : TICK_MS;
    this.oneShotTimer = globalThis.setTimeout(() => {
      this.oneShotTimer = null;
      this.reapOneShots();
      this.scheduleOneShotReap();
    }, waitMs);
  }

  /** Take a key out of a track's held chord; stop the arp when none are left. */
  private releaseArp(trackId: TrackId, channel: number, pitch: number): void {
    const state = this.liveArps.get(trackId);
    if (!state) return;
    state.held.delete(`${channel}:${pitch}`);
    if (state.held.size > 0) return;
    if (state.timer !== null) clearTimeout(state.timer);
    this.liveArps.delete(trackId);
  }

  /** Stop every running arp — a panic, a disarm, or the context going away. */
  private stopAllArps(): void {
    for (const state of this.liveArps.values()) {
      if (state.timer !== null) clearTimeout(state.timer);
    }
    this.liveArps.clear();
  }

  private releaseLive(key: string, overrideRelease?: number): void {
    const live = this.liveVoices.get(key);
    if (!live) return;
    this.liveVoices.delete(key);
    const ctx = this.ctx;
    const now = ctx?.currentTime ?? 0;
    const release = overrideRelease ?? live.releaseSec;
    try {
      live.gate.gain.cancelScheduledValues(now);
      live.gate.gain.setValueAtTime(live.gate.gain.value, now);
      live.gate.gain.linearRampToValueAtTime(0, now + release);
    } catch { /* context gone */ }
    try { live.voice.stop(now + release + 0.01); } catch { /* already stopped */ }
    globalThis.setTimeout(() => {
      try { live.gate.disconnect(); } catch { /* already gone */ }
    }, (release + 0.1) * 1000);
  }

  /** Silence everything the keyboard is holding — panic, and every teardown. */
  allNotesOff(): void {
    // The arps go first: a running one would start new voices immediately
    // after the panic released the old ones.
    this.stopAllArps();
    for (const key of [...this.liveVoices.keys()]) this.releaseLive(key, 0.01);
    // And the ones nobody is holding: a panic that leaves an arp's last steps
    // ringing has not silenced anything.
    if (this.oneShotTimer !== null) {
      clearTimeout(this.oneShotTimer);
      this.oneShotTimer = null;
    }
    const now = this.ctx?.currentTime ?? 0;
    for (const voice of this.oneShots) {
      try { voice.stop(now); } catch { /* context gone */ }
    }
    this.oneShots = [];
  }

  /** Close one track's input, or every one of them. */
  closeInput(trackId?: TrackId): void {
    const ids = trackId === undefined ? [...this.captures.keys()] : [trackId];
    for (const id of ids) {
      const capture = this.captures.get(id);
      if (!capture) continue;
      this.setMonitoring(id, false);
      capture.close();
      this.captures.delete(id);
    }
    if (this.captures.size === 0) this.punchOutAtSec = null;
  }

  /**
   * Roll for a take.  Count-in clicks play over silence first, then the
   * transport starts at the plan's pre-roll point and capture begins with it —
   * the pre-roll is trimmed after the fact so it can be recovered if wanted.
   */
  async record(session: DawSession, plan: RecordPlan): Promise<void> {
    if (!this.ensure(session.sampleRate)) return;
    const ctx = this.ctx;
    if (!ctx) return;
    const captures = [...this.captures.values()];
    const midi = this.midi;
    if (captures.length === 0 && !midi) throw new Error('입력이 열려 있지 않습니다');
    await ctx.resume();
    await this.preload(session);
    this.sync(session);
    if (!this.player) return;

    let lead = 0.06;
    if (plan.countInSec > 0) {
      // Every number comes from the plan, which read them off the tempo map at
      // the record point.  Re-deriving any of them here is what counted a take
      // in at the session's opening tempo — see `RecordPlan.countInBeats`.
      this.metronome.countIn(
        ctx.currentTime + lead,
        plan.countInBeats, plan.countInBeatSec, plan.countInBeatsPerBar,
      );
      lead += plan.countInSec;
    }

    // Every tape starts on the SAME timer callback, so the takes line up with
    // each other as well as with the transport.  Starting them in a loop of
    // separate timers would spread them over several milliseconds.
    this.punchOutAtSec = plan.recordEndSec;
    const tapeZeroCtx = ctx.currentTime + lead;
    globalThis.setTimeout(() => {
      for (const capture of captures) capture.start();
    }, Math.max(0, (lead - 0.02) * 1000));

    // A MIDI track can be armed alongside the microphones; the keyboard rides
    // the same transport and the same tape zero.
    if (midi) {
      this.midiEvents = [];
      this.midiRecording = true;
      this.midiTapeZeroSec = 0;
      midi.timebase = anchorTimebase(ctx, tapeZeroCtx, 0);
      midi.fallbackSec = () => Math.max(0, ctx.currentTime - tapeZeroCtx);
    }

    this.player.start(session, plan.transportStartSec, lead);
    this.startTicking();
  }

  /**
   * Stop the transport and hand back every tape.
   *
   * Tracks whose tape came back empty are simply absent from the map — the
   * caller decides whether that is an error, because "one of six microphones
   * was unplugged" and "nothing recorded at all" are different situations.
   */
  stopRecording(): CapturedPass {
    this.punchOutAtSec = null;
    // Read the tape length BEFORE stopping the transport — afterwards the
    // player reports where it was parked, not how far it ran.
    const tapeSec = Math.max(0, this.player?.position() ?? 0);
    const wasMidiRecording = this.midiRecording;
    this.midiRecording = false;
    this.stop();

    const audio = new Map<TrackId, { channels: Float32Array[]; sampleRate: number }>();
    for (const [trackId, capture] of this.captures) {
      const buffer = capture.stop();
      if (buffer.isEmpty) continue;
      audio.set(trackId, { channels: buffer.toChannels(), sampleRate: buffer.sampleRate });
    }

    const handle = this.midi;
    if (handle) {
      handle.timebase = null;
      handle.fallbackSec = () => this.midiTapeZeroSec;
    }
    const events = wasMidiRecording ? this.midiEvents : null;
    this.midiEvents = [];

    return {
      audio,
      midi: events === null ? null : { events, trackIds: [...this.midiTrackIds] },
      tapeSec,
    };
  }

  /** Create the context on a user gesture, then keep it. */
  ensure(sampleRate = 48_000): boolean {
    if (this.ctx) { void this.ctx.resume(); return true; }
    if (typeof AudioContext === 'undefined') return false;
    try {
      this.ctx = new AudioContext({ sampleRate, latencyHint: 'interactive' });
      this.controlRoom = new ControlRoomNode(this.ctx, this.ctx.destination);
      this.controlRoom.apply(this.controlRoomState);
      this.engine = new MixerEngine(this.ctx, this.controlRoom.input, { meters: true });
      this.player = new ClipPlayer(this.engine);
      // The locators are usually set before the first transport gesture — a
      // context only exists once the user has asked for sound — so the loop is
      // handed over here as well as in `setLoop`.
      this.setLoop(this.loop);
      // The click is heard in the room, so it goes through the room.  Attached
      // here rather than only in `setMetronome`, which never ran at all if the
      // click was switched on before there was a context to attach to.
      this.metronome.attach(this.ctx, this.controlRoom.input);
      this.startLoudness(this.ctx, this.controlRoom.input);
      // The detector worklet cannot be awaited here — `ensure` is synchronous
      // and every caller depends on that — so it is started and the graph is
      // rebuilt once it lands.  Until then every dynamics device builds the
      // native cascade, which sounds the same and costs 4.7–6.6× more.
      void ensureDetectorWorklet(this.ctx).then((ready) => {
        if (!ready) return;
        const session = this.session;
        // Nothing built yet: the first `sync` will pick the worklet by itself.
        if (!session) return;
        this.engine?.invalidate();
        this.sync(session);
      });
      return true;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[DawRuntime] AudioContext 생성 실패:', err);
      this.ctx = null;
      return false;
    }
  }

  /** Push the current session into the graph (structure + parameters). */
  sync(session: DawSession): void {
    this.session = session;
    // Every session change passes through here, so this is the one place that
    // always knows what audio is open.  Pinning it means the cache can never
    // evict a stem out from under the scheduler.
    pinFiles(session.files.map((f) => f.id));
    if (!this.engine) return;
    this.engine.sync(session);
  }

  setLoop(loop: LoopState): void {
    this.loop = loop;
    // The scheduler owns the repeat — see `ClipPlayer.setLoop` for the
    // measurements that moved it there.  This object keeps its copy because
    // the record path reads the locators.
    this.player?.setLoop(
      loop.enabled && loop.endSec > loop.startSec
        ? { startSec: loop.startSec, endSec: loop.endSec }
        : null,
    );
  }

  /**
   * Decode what the transport needs.
   *
   * Only files an unmuted clip actually plays — a session that has imported
   * ten takes and kept two should not decode the other eight to press play.
   * Anything already decoded is skipped, so on a warm session this returns
   * without doing any work at all.
   */
  async preload(session: DawSession): Promise<void> {
    if (!this.ctx) return;
    const failures = await preloadAll(this.ctx, playableFiles(session));
    void failures;
  }

  /**
   * Start playback.
   *
   * The transport does NOT wait for every stem to decode.  It starts with
   * whatever is ready and the look-ahead picks up each remaining stem as it
   * lands — a clip that arrives late is entered mid-way at the right offset,
   * which is what the scheduler already does for a clip you seek into.
   * Waiting instead meant pressing space on an eight-stem session and staring
   * at a still play head for seconds.
   *
   * On a warm session — which is every session that has been open long enough
   * to draw its waveforms — nothing is left to decode and this is immediate.
   */
  async play(session: DawSession, fromSec: number): Promise<void> {
    if (!this.ensure(session.sampleRate)) return;
    this.sync(session);
    await this.ctx?.resume();
    if (!this.player) return;

    this.player.start(session, fromSec);
    this.primeClick(session);
    this.startTicking();
    this.fillLookahead(session);

    // Fill in anything still missing behind the play head.
    // Failures are announced by the cache (`onMissingFile`); this catch is for the
    // context itself going away mid-preload.
    void this.preload(session).catch(() => { /* context gone */ });
  }

  stop(): void {
    // Whatever was scheduled ahead is no longer true.
    this.metronome.reset();
    this.player?.stop();
    this.stopTicking();
  }

  /** Move the play head; keeps playing if it was playing. */
  /** Turn the click on or off.  Persisted by the store, not here. */
  setMetronome(on: boolean): void {
    if (this.ctx) this.metronome.attach(this.ctx, this.controlRoom?.input ?? null);
    this.metronome.setEnabled(on);
  }

  get metronomeOn(): boolean { return this.metronome.enabled; }

  seek(session: DawSession, toSec: number): void {
    const wasPlaying = this.isPlaying;
    this.player?.stop();
    // A locate invalidates every click already scheduled into the future.
    this.metronome.reset();
    if (wasPlaying) {
      this.player?.start(session, Math.max(0, toSec));
      this.primeClick(session);
      this.startTicking();
      this.fillLookahead(session);
    } else {
      this.onPosition?.(Math.max(0, toSec));
    }
  }

  position(): number { return this.player?.position() ?? 0; }

  /**
   * Gain reduction an insert is applying right now, in dB, or null when the
   * device cannot say.  Measured by the device itself — a modelled meter would
   * drift from what is actually happening to the audio.
   */
  insertReduction(trackId: TrackId, insertId: string): number | null {
    return this.engine?.reduction(trackId, insertId) ?? null;
  }

  /** A metering insert's current reading, or null when it is not one. */
  insertAnalysis(trackId: TrackId, insertId: string): { lufs: number; peakDb: number } | null {
    return this.engine?.analyse(trackId, insertId) ?? null;
  }

  /** The stereo picture at one insert, for a device that draws a scope. */
  insertScope(
    trackId: TrackId, insertId: string, left: Float32Array, right: Float32Array,
  ): boolean {
    return this.engine?.insertScope(trackId, insertId, left, right) ?? false;
  }

  /** Peak arriving at one insert, linear.  Null when metering is off. */
  /**
   * The spectrum arriving at one insert, written into `out`.
   *
   * `out` has to be at least `spectrumBins()` long, and it is the caller's to
   * keep between frames — see the engine's note on why this does not return
   * a fresh array sixty times a second.
   */
  insertSpectrum(trackId: TrackId, insertId: string, out: Float32Array): boolean {
    return this.engine?.insertSpectrum(trackId, insertId, out) ?? false;
  }

  /** How long an array `insertSpectrum` will fill has to be. */
  spectrumBins(): number {
    return this.engine?.spectrumBins() ?? 0;
  }

  insertInputLevel(trackId: TrackId, insertId: string): number | null {
    return this.engine?.insertInputLevel(trackId, insertId) ?? null;
  }

  /**
   * Read the meters and advance every channel's over latch.
   *
   * Called from the transport tick as well as from the Mix window, so a take
   * that went over is still flagged when the console is opened afterwards —
   * a clip light that only exists while you are looking at it is not a clip
   * light.
   */
  pollMeters(): Map<TrackId, ChannelMeterReading> {
    return this.engine?.pollMeters() ?? new Map();
  }

  /** The last poll's readings, without re-reading the analysers. */
  meterReadings(): Map<TrackId, ChannelMeterReading> {
    return this.engine?.meterReadings() ?? new Map();
  }

  /** Clear the over latch and peak hold — one channel, or all of them. */
  clearMeterHold(trackId?: TrackId): void {
    this.engine?.clearMeterHold(trackId);
  }

  /**
   * BS.1770 loudness on the master bus, or null until the first block lands.
   *
   * Tapped at the control room's INPUT, which is the mix — before the monitor
   * level, the DIM and the mono fold.  Those are things you do to your ears,
   * not to the record, and a loudness number that moved when you turned the
   * speakers down would be worse than none.
   */
  masterLoudness(): LiveLoudnessMetrics | null { return this.loudnessMetrics; }

  /** Whether the master meter is running, and if not, why not. */
  masterLoudnessState(): 'off' | 'starting' | 'on' | 'failed' { return this.loudnessState; }

  /**
   * Start the integration again from zero.
   *
   * Manual only — there is deliberately no reset on transport start.  Silence
   * is gated out of the integrated measurement by BS.1770's own -70 LUFS
   * absolute gate, so leaving the meter running between passes costs nothing,
   * while an automatic reset would throw away a measurement the moment
   * somebody pressed play to hear one more bar.
   */
  resetMasterLoudness(): void {
    this.loudness?.reset();
    this.loudnessMetrics = null;
  }

  private startLoudness(ctx: AudioContext, source: AudioNode): void {
    this.loudnessState = 'starting';
    const stream = new LoudnessStream();
    this.loudness = stream;
    stream.onMetrics = (m) => { this.loudnessMetrics = m; };
    // Fire and forget: `addModule` is a fetch, and a transport that waited for
    // it would be waiting on the network to play a note.  A failure downgrades
    // the panel to "unavailable" rather than taking the engine with it.
    void stream.attachNode(source, ctx).then(
      () => { this.loudnessState = 'on'; },
      (err: unknown) => {
        this.loudnessState = 'failed';
        // eslint-disable-next-line no-console
        console.error('[DawRuntime] 마스터 라우드니스 미터를 열지 못했습니다:', err);
      },
    );
  }

  /**
   * Fill the rest of the look-ahead after the sound has started, a slice at a
   * time.
   *
   * `player.start` schedules only `FIRST_WINDOW_SEC`, so the first sample is
   * not waiting on a second of work — measured, that took 82.6 ms on a
   * 48-track session against a 60 ms lead, and fourteen notes went into the
   * graph already behind the clock.  The rest of the second still has to be
   * scheduled, and doing it in one go simply moves an 80 ms block a few
   * milliseconds later, where it is a dropped frame instead of a flam.  So
   * it is extended in `FIRST_WINDOW_SEC` steps, one per timeout, each about
   * the cost of the first — small enough to sit inside a frame.
   *
   * It also closes a gap the 50 ms timer would leave on its own: a first
   * tick late enough that the play head is already past the short window
   * would SKIP the notes in between, because a note whose moment has passed
   * is dropped rather than fired late.
   */
  private fillLookahead(session: DawSession): void {
    this.reachSec = Math.min(LOOKAHEAD_SEC, FIRST_WINDOW_SEC);
    const step = (): void => {
      globalThis.setTimeout(() => {
        const player = this.player;
        // A stop, or a different session, and this fill is about the past.
        if (!player?.isPlaying || this.session !== session) return;
        this.reachSec = Math.min(LOOKAHEAD_SEC, this.reachSec + FIRST_WINDOW_SEC);
        player.tick(session, this.reachSec);
        this.primeClick(session);
        if (this.reachSec < LOOKAHEAD_SEC) step();
      }, 0);
    };
    step();
  }

  /**
   * Click the first window as soon as playback starts, not on the first tick.
   *
   * `player.start` places its first second of material synchronously, while
   * the transport's timer does not fire for at least TICK_MS — and the lead
   * is 60 ms, measured.  So by the time the first tick asked the metronome
   * for clicks, the click ON the play position was already in the past and
   * was dropped as late: measured in the app, nine notes out of ten shared
   * their moment with a click and the FIRST one had none.  The clips do not
   * have this problem because nothing waits for a timer to place them; this
   * gives the click the same head start, out of the same window list.
   */
  private primeClick(session: DawSession): void {
    const player = this.player;
    if (!player) return;
    this.metronome.tickWindows(tempoMapOf(session), player.lastWindows);
  }

  private startTicking(): void {
    this.startPositionFrames();
    if (this.timer) return;
    this.timer = setInterval(() => {
      const session = this.session;
      const player = this.player;
      if (!session || !player) return;

      const pos = player.position();

      // Punch-out ends the take on its own, sample-late by at most one tick —
      // the extra audio is trimmed against the plan when the take is committed.
      if (this.punchOutAtSec !== null && pos >= this.punchOutAtSec) {
        this.punchOutAtSec = null;
        this.onPunchOut?.();
        return;
      }

      // No wrap here.  This used to notice the loop end had gone by, stop every
      // voice and start again 60 ms later, and the loop came out about a tenth
      // of a second long every pass — measured in the app, a 1.000 s loop ran
      // 1.0999 and a 4.000 s one 4.0960, a constant ~99 ms rather than a rate
      // error.  The scheduler wraps its own look-ahead window now, so the next
      // pass is in the graph before the current one ends.

      // Meters ride the transport tick so the over latch is fed during
      // playback whether or not the Mix window is open.
      this.engine?.pollMeters();

      player.tick(session, this.reachSec);
      // The click rides the same tick and the same WINDOWS as the clips — the
      // list the player just walked, per-pass origins and all — so a beat and
      // a kick on that beat are scheduled to the same context time, and a
      // loop cannot leave the click behind.  It used to be handed the
      // position and a lookahead and work the rest out itself, which inside a
      // loop meant it stopped clicking altogether.
      this.metronome.tickWindows(tempoMapOf(session), player.lastWindows);
      // The cursor is NOT reported from here — see `startPositionFrames`.

      // Stop at the end of the last clip (plus a tail for effects).
      const end = sessionEnd(session);
      if (end > 0 && pos > end + 2) {
        this.stop();
        this.onStopped?.();
      }
    }, TICK_MS);
  }

  /**
   * The cursor, on its own clock, at screen rate.
   *
   * Scheduling and drawing are different jobs and were sharing one 50 ms
   * timer.  That is the right cadence for handing the audio thread its next
   * window — a look-ahead does not need to be finer — and much too coarse for
   * a cursor: the position was sampled once per tick and drawn unchanged
   * until the next, so the cursor sat up to 50 ms behind the transport, 25 ms
   * on average, in a visible stair.
   *
   * It matters here because the two errors point OPPOSITE ways.  The cursor
   * was drawn from the WRITE clock, which runs `outputLatency` ahead of the
   * sound, and then held back by up to a tick.  Correcting the latency alone
   * removes the half that was pointing the right way and leaves the staleness
   * uncancelled — a real fix that can measure worse than the bug it fixes.
   * Both halves, or neither.
   *
   * The sizes are not symmetric and not fixed: `outputLatency` is whatever
   * the driver reports (30 ms on the machine this was measured on, and a
   * different number on any other), while the staleness is bounded by
   * TICK_MS.  Which is to say this is an argument about signs, not a claim
   * that the two used to cancel exactly.
   *
   * A frame is the finest a cursor can usefully be — nothing sees between two
   * paints — and it costs one clock read.
   */
  private startPositionFrames(): void {
    if (this.raf !== null || typeof requestAnimationFrame === 'undefined') return;
    const frame = (): void => {
      const player = this.player;
      if (player?.isPlaying) this.onPosition?.(player.audiblePosition());
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
  }

  private stopPositionFrames(): void {
    if (this.raf === null) return;
    if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(this.raf);
    this.raf = null;
  }

  private stopTicking(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.stopPositionFrames();
  }

  // ── Session clip launching ──────────────────────────────────────────────

  /** Start (or restart) the Session clock; bar length comes from the tempo. */
  startSessionClock(barSec: number): void {
    this.sessionBarSec = Math.max(0.05, barSec);
    if (this.sessionOrigin === null && this.ctx) this.sessionOrigin = this.ctx.currentTime;
  }

  /** Musical position of the Session clock, in bars. */
  sessionBar(): number {
    if (!this.ctx || this.sessionOrigin === null) return 0;
    return (this.ctx.currentTime - this.sessionOrigin) / this.sessionBarSec;
  }

  resetSessionClock(): void {
    this.sessionOrigin = this.ctx ? this.ctx.currentTime : null;
  }

  /**
   * Play a Session slot on a track, looping.
   *
   * Audio repeats inside the source node.  A MIDI part is topped up pass by
   * pass by `SlotPlayer` on a timer of its own — NOT by the transport's tick,
   * which only runs while the play head is moving and a slot is fired with it
   * parked.  This docblock used to say the tick did it; nothing did, and a
   * looping part stopped after four passes.  See `slot-player.ts`.
   */
  startSlot(session: DawSession, trackId: TrackId, clip: Clip, loop: boolean): void {
    if (!this.ensure(session.sampleRate)) return;
    const ctx = this.ctx;
    const channel = this.engine?.channel(trackId);
    if (!ctx || !channel) return;

    this.stopSlot(trackId);
    const startAt = ctx.currentTime + 0.03;

    if (clip.kind === 'audio') {
      const cached = getCached(clip.fileId);
      if (!cached) return;
      // Audio repeats in the source node, so there is one pass however long
      // the slot is held.
      this.slotPlayer.start(trackId, {
        lengthSec: clip.durationSec, loop: false, startAt,
        schedule: (at): SlotVoice[] => {
          const source = ctx.createBufferSource();
          source.buffer = cached.buffer;
          source.loop = loop;
          source.loopStart = clip.offsetSec;
          source.loopEnd = clip.offsetSec + clip.durationSec;
          const gain = ctx.createGain();
          gain.gain.value = Math.pow(10, clip.gainDb / 20);
          source.connect(gain).connect(channel.input);
          source.start(at, clip.offsetSec, loop ? undefined : clip.durationSec);
          return [{
            endsAt: loop ? Number.POSITIVE_INFINITY : at + clip.durationSec,
            stop: (stopAt: number) => {
              try { source.stop(stopAt); } catch { /* already stopped */ }
              try { source.disconnect(); gain.disconnect(); } catch { /* ignore */ }
            },
          }];
        },
      });
      this.startSlotTicking();
      return;
    }

    const track = session.tracks.find((t) => t.id === trackId);
    const instrument = findInstrument(track?.instrumentId ?? 'polysynth');
    if (!instrument) return;
    // A Session slot is fired by hand, not placed on the timeline, so its
    // notes are read against the tempo map from the clip's own start.
    const clock = partClock(tempoMapOf(session), clip.startSec);

    this.slotPlayer.start(trackId, {
      lengthSec: clip.durationSec, loop, startAt,
      schedule: (at): SlotVoice[] => {
        const made: SlotVoice[] = [];
        for (const note of clip.notes) {
          if (note.muted) continue;
          const span = noteSpan(clock, note);
          const when = at + (span.startSec - clip.startSec);
          const voice = instrument.playNote({
            ctx,
            destination: channel.input,
            note,
            config: clip.midiConfig,
            when,
            durationSec: span.durationSec,
            params: { ...(track?.instrumentParams ?? {}) },
          });
          // The voice's own end, not the note's plus a margin: a sampler
          // zone's release comes out of its library and can outlast any
          // margin, and a drum has finished long before one.
          made.push(voice);
        }
        return made;
      },
    });
    this.startSlotTicking();
  }

  /**
   * The slot timer: it exists because the transport's does not.
   *
   * A slot is played without the play head moving, so `startTicking` is not
   * running — which is exactly how a looping part came to be scheduled four
   * passes deep and then abandoned.  It stops itself as soon as the last slot
   * is released, so an idle window has no timer.
   */
  private startSlotTicking(): void {
    if (this.slotTimer !== null) return;
    this.slotTimer = setInterval(() => {
      if (this.slotPlayer.liveKeys.length === 0) { this.stopSlotTicking(); return; }
      this.slotPlayer.tick();
    }, TICK_MS);
  }

  private stopSlotTicking(): void {
    if (this.slotTimer === null) return;
    clearInterval(this.slotTimer);
    this.slotTimer = null;
  }

  stopSlot(trackId: TrackId): void {
    this.slotPlayer.stop(trackId, this.ctx?.currentTime ?? 0);
    if (this.slotPlayer.liveKeys.length === 0) this.stopSlotTicking();
  }

  stopAllSlots(): void {
    this.slotPlayer.stopAll(this.ctx?.currentTime ?? 0);
    this.stopSlotTicking();
  }

  dispose(): void {
    this.stopAllSlots();
    this.stop();
    this.closeInput();
    this.midiListeners.clear();
    this.midiHolds.clear();
    this.closeMidiInput();
    this.engine?.dispose();
    void this.loudness?.close();
    this.loudness = null;
    this.loudnessMetrics = null;
    this.loudnessState = 'off';
    void this.ctx?.close();
    this.ctx = null;
    this.engine = null;
    this.player = null;
    this.session = null;
  }
}

function sessionEnd(session: DawSession): number {
  let end = 0;
  for (const t of session.tracks) {
    const pl = t.playlists.find((p) => p.id === t.activePlaylistId);
    for (const c of pl?.clips ?? []) end = Math.max(end, c.startSec + c.durationSec);
  }
  return end;
}

/** Files an unmuted clip references — what playback actually needs decoded. */
function playableFiles(session: DawSession): Array<{ id: string; path: string }> {
  const needed = new Set<string>();
  for (const track of session.tracks) {
    for (const clip of trackClips(track)) {
      if (clip.kind === 'audio' && !clip.muted) needed.add(clip.fileId);
    }
  }
  return session.files.filter((f) => needed.has(f.id));
}

/**
 * A note for a key that is down and has not come up yet.
 *
 * A held key has no musical length — it lasts until the finger lifts — so
 * the hold is expressed in seconds at the voice (`durationSec`) and the beat
 * length is only the ceiling that keeps a stuck note from ringing forever.
 */
function createLiveNote(pitch: number, velocity: number): MidiNote {
  return {
    id: 'live',
    pitch,
    pitchOffsetSemitones: 0,
    startBeat: 0,
    durationBeat: LIVE_HOLD_BEATS,
    velocity,
    releaseVelocity: 0.5,
    channel: 0,
    muted: false,
    expression: [],
    playProbability: 1,
  };
}

export const dawRuntime = new DawRuntime();
