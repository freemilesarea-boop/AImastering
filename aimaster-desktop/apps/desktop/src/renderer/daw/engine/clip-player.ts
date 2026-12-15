// ClipPlayer — schedules clips and automation onto the mixer graph.
//
// Timeline time `t` maps to context time `origin + t`.  Everything is
// scheduled against that mapping with AudioParam automation, so playback is
// sample-accurate and identical under an OfflineAudioContext (where the whole
// session is scheduled in one pass instead of in look-ahead windows).
//
// Clip gain and fades live on a per-voice GainNode: base gain from the clip's
// gainDb, fade curves ramped at the clip edges.  That is exactly the
// pre-fader, pre-insert position clip gain occupies in Pro Tools.

import { clipEnd, trackClips } from '../model/session-ops.js';
import { scheduleShiftSec } from '../model/track-delay.js';
import { laneKey, pluginParamKey, pointValueAt } from '../model/automation.js';
import { isLiveAutomation } from './automation-live.js';
import { dbToGain, effectiveFaderDb, isAudible } from '../model/mixer-math.js';
import type {
  AutomationTarget, Clip, DawSession, Fade, Track,
} from '../model/types.js';
import type { ExpressionPoint, MidiNote } from '../model/midi.js';
import { getCached, loadAudio, preloadAll, noteLoadFailure } from './audio-cache.js';
import { getSource } from './pcm-store.js';
import {
  createStreamVoice, ensureStreamRuntime, streamRuntimeReady, type StreamVoice,
} from './stream-voice.js';
import { SUSTAIN_CC, sustainedNotes } from '../edit/sustain.js';
import { playbackLatency } from '../model/input-latency.js';
import { targetKey } from '../model/midi.js';
import { ensureWarpedBufferForSession, prepareWarpsForSession } from './warp-render.js';

import { needsRender } from './warp-render.js';
import { clipNotes } from '../model/patterns.js';
import { drumMapFor } from '../model/drum-map-session.js';
import { playedNotes } from '../model/drum-map-play.js';
import { insertedNotes, midiInsertsOf } from '../model/midi-insert-track.js';
import { findCoverage } from '../model/macro-automation.js';
import type { MacroId } from '../model/macros.js';
import { noteSpan, partClock, secToBeatsAt } from '../model/note-time.js';
import { tempoMapOf } from '../model/tempo-map.js';
import { findInstrument } from './instruments.js';
import { makeRng } from '../edit/midi-edit.js';
import type { MixerEngine } from './mixer-engine.js';

const FADE_STEPS = 64;

/**
 * How finely a plugin lane is sampled onto its AudioParam.
 *
 * A host hands a plugin one parameter value per processing block; 20 ms is
 * coarser than most, but each step here is itself a linear RAMP rather than a
 * jump, so what the audio thread walks is a piecewise-linear approximation of
 * the drawn curve — smooth, and with no zipper.  Fine enough that a two-second
 * sweep is a hundred events, cheap enough that a one-second look-ahead window
 * with a dozen lanes is still nothing.
 */
export const AUTOMATION_BLOCK_SEC = 0.02;

/** Fade curve samples for a shape, from 0 → 1. */
export function fadeCurve(shape: Fade['shape'], steps = FADE_STEPS): Float32Array {
  const curve = new Float32Array(steps);
  for (let i = 0; i < steps; i++) {
    const x = i / (steps - 1);
    curve[i] = shape === 'linear' ? x
      : shape === 'equalPower' ? Math.sin((x * Math.PI) / 2)
      : x * x * (3 - 2 * x);                     // sCurve — smoothstep
  }
  return curve;
}

/** A span of timeline the transport repeats. */
export interface LoopSpan {
  startSec: number;
  endSec: number;
}

/**
 * How much is scheduled by `start`, before the first sound.
 *
 * `start` runs on the thread that pressed PLAY, and the lead before the
 * first sample is 60 ms — so whatever it schedules has to fit inside that.
 * A full look-ahead second does not: measured in the app on a 48-track
 * session, `play()` took 82.6 ms and fourteen notes were handed to the graph
 * with a moment already behind the clock, which Web Audio clamps to "now" —
 * a flam on the first beat.  A sixth of a second of the same material costs
 * about a tenth of that, and the look-ahead is filled right after, off the
 * critical path.
 */
export const FIRST_WINDOW_SEC = 0.15;

/**
 * One look-ahead window, in the pass it belongs to.
 *
 * Inside a loop the look-ahead is not one window but several: cut at the loop
 * end, continued from the loop start, each with its own context-time origin.
 * The list is published (`lastWindows`) because the CLICK has to be scheduled
 * into exactly the same windows with exactly the same origins — that is what
 * "a beat and a kick on that beat sound together" means, and a second copy of
 * this arithmetic in the transport would be a second chance to get it wrong.
 */
export interface PassWindow {
  /** Timeline seconds, half-open: `[fromSec, toSec)`. */
  fromSec: number;
  toSec: number;
  /** The context time that timeline zero maps to for this pass. */
  originSec: number;
  /** Which pass of the loop this is; 0 outside one. */
  pass: number;
}

interface Voice {
  /** Where the samples come from: a resident buffer or a stream off disk. */
  source: AudioBufferSourceNode | StreamVoice;
  gain: GainNode;
  clipId: string;
  /**
   * The key this voice is registered under in `scheduled` — which pass of the
   * loop placed it, not just which clip it is.  Kept ON the voice because the
   * pass has moved on by the time the voice is reaped, and deleting
   * `${pass}:${clipId}` computed THEN would clear a key nobody wrote.
   */
  key: string;
  endsAtCtxTime: number;
}

function isBufferSource(source: Voice['source']): source is AudioBufferSourceNode {
  return 'buffer' in source;
}

/** Stop a voice's source, whichever kind it is. */
function stopSource(source: Voice['source'], at: number): void {
  if (isBufferSource(source)) {
    try { source.stop(at); } catch { /* already stopped */ }
    try { source.disconnect(); } catch { /* already disconnected */ }
  } else {
    source.stop();
  }
}

/**
 * The part's sustain lane, or nothing.
 *
 * `clip.controllers` is where an imported .mid puts its CC64, and matching on
 * `targetKey` rather than on `target.controller` keeps this agreeing with the
 * rest of the codebase about what counts as the same target.
 */
function pedalPoints(clip: Clip): ExpressionPoint[] {
  const key = targetKey({ kind: 'cc', controller: SUSTAIN_CC });
  const lane = clip.controllers.find((l) => targetKey(l.target) === key);
  return lane?.points ?? [];
}

/** A sounding MIDI note — owned by the instrument that created it. */
interface NoteVoice {
  stop: (at: number) => void;
  endsAtCtxTime: number;
}

/**
 * Drop the voices that are done, AND tell each of them to stop on the way out.
 *
 * A voice whose `stop` is never called is still connected, and a connected
 * voice is still processed — so forgetting one costs the rest of the render.
 * Pulled out of the player because that is the whole of the decision, and
 * because the player's own list is private: here it can be handed two voices
 * and asked which one was stopped.
 */
export function reapFinished<V extends NoteVoice>(
  voices: readonly V[], now: number,
): V[] {
  const alive: V[] = [];
  for (const v of voices) {
    if (v.endsAtCtxTime < now) {
      try { v.stop(now); } catch { /* already stopped */ }
      continue;
    }
    alive.push(v);
  }
  return alive;
}

/**
 * How many note voices one tick may BUILD, and how late is too late to wait.
 *
 * Starting a note is node construction on the MAIN thread, and that is where
 * it hurts.  Measured in Electron's Chromium 120, per note, p50 → max:
 *
 *     polysynth  2.7 → 3.5 ms    organ  3.5 → 11.1 ms
 *     piano      2.4 → 4.2 ms    bass   3.3 →  8.0 ms
 *     drumkit    2.8 → 4.3 ms
 *
 * A four-note chord is 10–14 ms of a frame.  Sixteen tracks landing on the
 * same downbeat is sixty-four notes in one tick — 170 ms of main thread, which
 * is exactly the block that was measured to swing a 125 ms arpeggiator step
 * between 23 and 244 ms.  The scheduler was building every note that entered
 * the window, however many that was.
 *
 * It does not have to.  A note is scheduled at an ABSOLUTE audio time, so when
 * its graph is built changes nothing about when it sounds, as long as it is
 * built before then.  The lookahead is a second and a tick is fifty
 * milliseconds, so a note usually has twenty ticks of slack — and the work can
 * be spread over them instead of spent at once.
 *
 * Six, because six notes is about 16 ms and 16 ms is one frame at 60 Hz: the
 * budget is set so a tick costs at most one frame, not so it costs little.
 *
 * The budget NEVER drops a note.  Past the margin a note is built whatever the
 * budget says, so the worst case is what it was before and the typical case is
 * spread out.
 */
export const NOTE_BUILD_BUDGET = 6;
export const NOTE_DEFER_MARGIN_SEC = 0.1;

/**
 * Whether this note has to be built now, or can wait for the next tick.
 *
 * Pure, because it is the whole of the decision and the whole of what can go
 * wrong with it: a note deferred past its own start time is a note that plays
 * late or not at all.
 */
export function shouldBuildNote(
  budgetLeft: number, dueInSec: number, marginSec = NOTE_DEFER_MARGIN_SEC,
): boolean {
  if (budgetLeft > 0) return true;
  // Out of budget: only the ones that cannot wait.
  return dueInSec <= marginSec;
}

export interface PlayerState {
  playing: boolean;
  /** Timeline position in seconds. */
  positionSec: number;
}

export class ClipPlayer {
  private engine: MixerEngine;
  private voices: Voice[] = [];
  private noteVoices: NoteVoice[] = [];
  private scheduled = new Set<string>();
  /** Files this pass has already asked the cache for, so it asks once. */
  private requested = new Set<string>();
  /**
   * Notes this tick may still build, or Infinity outside a tick.
   *
   * `scheduleWindow` is public and `start` calls it directly to prime the
   * first window; that path is deliberately unbudgeted, because a transport
   * that starts has nothing yet and `FIRST_WINDOW_SEC` already keeps that
   * first build small.
   */
  private noteBudget = Number.POSITIVE_INFINITY;

  private origin = 0;
  /**
   * Context time timeline zero maps to for the pass being SCHEDULED.
   *
   * The same as `origin` outside a loop.  Inside one the look-ahead runs past
   * the loop end and keeps going from the loop start, and that later material
   * belongs to the NEXT pass — one loop length further along the context
   * clock.  Placement reads this; `position()` and the metronome read
   * `origin`, which is the pass being heard.
   */
  private placeOrigin = 0;
  /** Which pass the scheduler is placing, so a clip can be placed once per pass. */
  private pass = 0;
  private loop: LoopSpan | null = null;

  /** Context time that timeline zero maps to — what the metronome anchors on. */
  get originSec(): number { return this.origin; }

  /**
   * The windows the last `tick` placed material in — see `PassWindow`.
   *
   * Empty until the first tick.  The transport reads this to schedule the
   * click, so the click cannot be planned from a different clock reading than
   * the clips were: the walk is done once, here.
   */
  private windows: PassWindow[] = [];
  get lastWindows(): readonly PassWindow[] { return this.windows; }

  /**
   * Repeat `[startSec, endSec)` until told otherwise, or null for straight
   * through.
   *
   * The scheduler owns the loop rather than the transport polling for it.  The
   * transport used to notice the end had passed on its 50 ms tick, stop every
   * voice at once and start again 60 ms later, and the loop came out about a
   * tenth of a second long every pass: measured in the app, a 1.000 s loop ran
   * 1.0999, a 2.000 s loop 2.0997 and a 4.000 s loop 4.0960 — a constant
   * ~99 ms, which is the 60 ms restart lead plus the average of the poll, and
   * not a rate error.  A loop that is 100 ms long at any length is not a loop:
   * it drifts against the click by that much every pass.
   */
  setLoop(loop: LoopSpan | null): void {
    this.loop = loop && loop.endSec > loop.startSec ? { ...loop } : null;
  }
  private playing = false;
  /**
   * Streaming is for the live transport only.  An offline render runs faster
   * than real time and cannot wait on a reader thread, so a bounce plays from
   * resident buffers — the same samples, delivered without a clock.
   */
  private streaming = false;
  private startedAtSec = 0;

  constructor(engine: MixerEngine) {
    this.engine = engine;
  }

  get isPlaying(): boolean { return this.playing; }

  /**
   * Timeline position on the WRITE clock — where the graph is filling to.
   *
   * This is the scheduler's clock and must stay that way.  The look-ahead
   * window, the loop wrap and the punch-out all decide what to hand the audio
   * thread NEXT, and they have to reason about the moment being written, not
   * the moment being heard.  Moving this would schedule everything late by the
   * output latency, which is the bug rather than the fix.
   */
  position(): number {
    if (!this.playing) return this.startedAtSec;
    return this.engine.ctx.currentTime - this.origin;
  }

  /**
   * Timeline position on the AUDIBLE clock — where the sound in the room is.
   *
   * What the cursor should be drawn at.  The two clocks differ by the output
   * latency, and a cursor drawn on the write clock sits slightly ahead of the
   * music: the waveform under it has already been heard.
   */
  audiblePosition(): number {
    if (!this.playing) return this.startedAtSec;
    // `BaseAudioContext` does not declare the latency fields — they belong to
    // AudioContext, and this player also runs inside an OfflineAudioContext
    // for a bounce.  That is the right answer there rather than a gap in the
    // types: an offline render has no speakers to be late to, reads no
    // `outputLatency`, and gets a correction of zero.
    const ctx = this.engine.ctx as BaseAudioContext & { outputLatency?: number };
    return Math.max(0, this.position() - playbackLatency(ctx));
  }

  /** Decode every file the session references (before playback or a bounce). */
  async prepare(session: DawSession): Promise<void> {
    // Bring up streaming if this context can have it.  When it can, no source
    // audio needs to be resident at all; when it cannot, fall back to loading
    // the files, which is what every context did before.
    this.streaming = await ensureStreamRuntime(this.engine.ctx);
    if (!this.streaming) await preloadAll(this.engine.ctx, session.files);
    // Warped clips are stretched into buffers up front — doing it inside the
    // scheduler would stall the audio thread's look-ahead.
    const clips = session.tracks.flatMap((t) => trackClips(t));
    prepareWarpsForSession(this.engine.ctx, clips, session);
  }

  /** Turn streaming off for this player — an offline render cannot wait. */
  useResidentBuffers(): void { this.streaming = false; }

  /** Frames the audio thread asked for and did not have this pass. */
  underruns(): number {
    let total = 0;
    for (const v of this.voices) {
      if (!isBufferSource(v.source)) total += v.source.underruns();
    }
    return total;
  }

  /**
   * Start playback at `fromSec`.  `leadSec` gives the scheduler a moment of
   * head-room so the first clip is not late.
   */
  start(session: DawSession, fromSec: number, leadSec = 0.06): void {
    this.stop();
    this.origin = this.engine.ctx.currentTime + leadSec - fromSec;
    this.placeOrigin = this.origin;
    this.pass = 0;
    this.playing = true;
    this.startedAtSec = fromSec;
    // Through the same window walk as the look-ahead, so the loop is honoured
    // from the first window.  Scheduling it straight let a loop shorter than
    // this window play material from past its own end — measured, a [0, 0.5)
    // loop sounded a note at 0.75 on the first pass and never again.
    //
    // Short on purpose: see `FIRST_WINDOW_SEC`.  The caller fills the rest of
    // the look-ahead as soon as the thread is free.
    this.tick(session, FIRST_WINDOW_SEC);
  }

  /**
   * What an audio clip is remembered by once it has been scheduled.
   *
   * The pass is IN the key: inside a loop the same clip is placed again on
   * every pass, and a key of the clip alone would mean it played once and
   * never came back.  The check in `scheduleWindow` and the add in
   * `scheduleClip` go through here so they cannot drift apart — they did
   * once, and the result was an audio clip restarted on every 50 ms tick,
   * 229 overlapping copies in seven seconds, measured in the app.
   */
  private audioKey(clipId: string): string { return `${this.pass}:${clipId}`; }

  /**
   * Plan the look-ahead: which timeline windows, at which origins.
   *
   * Pure apart from reading the clock, so the transport can walk the same
   * list for the click without re-deriving any of it.
   */
  private planWindows(lookaheadSec: number): PassWindow[] {
    const now = this.position();
    const length = this.loop ? this.loop.endSec - this.loop.startSec : 0;
    if (!this.loop || length <= 0) {
      return [{ fromSec: now, toSec: now + lookaheadSec, originSec: this.origin, pass: this.pass }];
    }

    const { startSec, endSec } = this.loop;
    const out: PassWindow[] = [];
    let remaining = lookaheadSec;
    let passOrigin = this.origin;

    // Playing INTO the loop from before it: that stretch is played once, on
    // the way in, and only then does the repeat begin.  Clamping the first
    // window up to the loop start instead would silence everything between the
    // playhead and the locator.
    if (now < startSec) {
      const to = Math.min(now + remaining, startSec);
      out.push({ fromSec: now, toSec: to, originSec: passOrigin, pass: this.pass });
      remaining -= to - now;
      if (remaining <= 1e-9) return out;
    }

    // Inside the loop the window is cut at the loop end and continued from the
    // loop start, as many times as the look-ahead reaches — so the next pass
    // is already in the graph before the current one ends and nothing has to
    // be stopped and started at the boundary.
    let from = Math.max(now, startSec);
    for (let step = 0; remaining > 1e-9 && step < 64; step += 1) {
      const to = Math.min(from + remaining, endSec);
      out.push({ fromSec: from, toSec: to, originSec: passOrigin, pass: this.pass + step });
      remaining -= to - from;
      if (to < endSec) break;
      from = startSec;
      passOrigin += length;
    }
    return out;
  }

  /** Look-ahead tick — call every ~50 ms while playing. */
  tick(session: DawSession, lookaheadSec = 1.0): void {
    if (!this.playing) return;
    this.advancePass();
    this.noteBudget = NOTE_BUILD_BUDGET;
    const windows = this.planWindows(lookaheadSec);
    this.windows = windows;
    const basePass = this.pass;
    for (const w of windows) {
      this.placeOrigin = w.originSec;
      this.pass = w.pass;
      this.scheduleWindow(session, w.fromSec, w.toSec);
      this.scheduleAutomation(session, w.fromSec, w.toSec);
    }
    this.pass = basePass;
    this.placeOrigin = this.origin;
    this.noteBudget = Number.POSITIVE_INFINITY;
    this.reapVoices();
  }

  /**
   * Roll the heard origin forward for every pass that has finished.
   *
   * `position()` is measured from `origin`, so this is what makes the
   * transport report a position inside the loop rather than running off the
   * end of it.  A `while` and not an `if`: a stalled tab can leave several
   * passes behind, and reporting a position four loops past the end would be
   * a cursor nowhere near the music.
   */
  private advancePass(): void {
    if (!this.loop) return;
    const length = this.loop.endSec - this.loop.startSec;
    if (length <= 0) return;
    let guard = 0;
    while (this.position() >= this.loop.endSec && guard < 1024) {
      this.origin += length;
      this.pass += 1;
      guard += 1;
    }
  }

  stop(): void {
    const at = this.engine.ctx.currentTime;
    for (const v of this.voices) {
      stopSource(v.source, at);
      try { v.gain.disconnect(); } catch { /* ignore */ }
    }
    for (const v of this.noteVoices) {
      try { v.stop(at); } catch { /* already stopped */ }
    }
    if (this.playing) this.startedAtSec = this.position();
    this.voices = [];
    this.noteVoices = [];
    this.scheduled.clear();
    this.requested.clear();
    this.playing = false;
  }

  /** Schedule every clip (audio) and note (MIDI) inside [fromSec, toSec). */
  scheduleWindow(session: DawSession, fromSec: number, toSec: number): void {
    for (const track of session.tracks) {
      if (track.kind !== 'audio' && track.kind !== 'instrument') continue;
      const channel = this.engine.channel(track.id);
      if (!channel) continue;

      // Track Delay moves this track's events in time — negative plays early,
      // which is why it lives here and not in a delay line.  The window test
      // uses the SHIFTED position: a track pulled 30 ms early has to be
      // scheduled 30 ms before the look-ahead reaches its clip.
      const shift = scheduleShiftSec(track);

      for (const clip of trackClips(track)) {
        if (clip.muted) continue;
        const end = clipEnd(clip) + shift;
        if (end <= fromSec || clip.startSec + shift >= toSec) continue;

        if (clip.kind === 'midi') {
          this.scheduleMidi(session, track, clip, channel.input, fromSec, toSec, shift);
          continue;
        }
        if (this.scheduled.has(this.audioKey(clip.id))) continue;
        this.scheduleClip(
          session, clip, channel.input, Math.max(fromSec, clip.startSec + shift), shift);
      }
    }
  }

  /**
   * Schedule the notes of a MIDI part.
   *
   * Notes are placed individually (not as a block) so the look-ahead window
   * works the same as it does for audio, and each one becomes its own voice —
   * which is what lets per-note expression bend a single note.
   */
  private scheduleMidi(
    session: DawSession, track: Track, clip: Clip, destination: AudioNode,
    fromSec: number, toSec: number, shiftSec: number,
  ): void {
    const instrument = findInstrument(track.instrumentId ?? 'polysynth');
    if (!instrument) return;
    const params = { ...track.instrumentParams };
    // Notes live in beats; the clock turns them into the seconds the graph
    // schedules on.  Built once per part, not once per note.
    const clock = partClock(tempoMapOf(session), clip.startSec);

    // Pattern-backed clips carry no notes of their own — resolve the link so
    // every placement of a pattern plays the one copy of the phrase.
    //
    // The part goes through the track's MIDI inserts, then its drum kit.
    //
    // Inserts first because they are ABOUT the notes as written — an arp is
    // arpeggiating what the player wrote — while the kit is about which sound
    // each pitch reaches.  Both leave the stored part alone, which is what
    // lets the editor keep showing what was actually played.
    // The pedal, before anything else looks at the part.
    //
    // A sustain lane reached the session three ways and sounded from none of
    // them: `midi-file.ts` reads CC64 out of an imported .mid into
    // `clip.controllers`, session-migrate carries it, the List Editor shows
    // it and MIDI export writes it back — and no engine code had ever read
    // `clip.controllers` at all.  A pedalled piano part survived a full round
    // trip through this app in silence.
    //
    // Applied first, and as LENGTH, for the reason `midi-capture.ts` gives
    // for folding a recorded pedal the same way: the pedal is part of the
    // note.  Once it is length, every instrument honours it — which an
    // envelope-level pedal would not have done, since only two of the
    // built-ins use the shared `adsr()` helper.
    const written = sustainedNotes(
      clipNotes(session, clip), pedalPoints(clip), secToBeatsAt(clock, clip.durationSec));
    const inserted = insertedNotes(midiInsertsOf(track), written);
    for (const note of playedNotes(drumMapFor(session, track), inserted.notes)) {
      if (note.muted) continue;
      const span = noteSpan(clock, note);
      // The clock reads the tempo map at the note's REAL position, and the
      // shift is added afterwards.  Track Delay is a physical offset in
      // milliseconds, not a musical one: it must not change which beat a note
      // was written on, only when that beat reaches the ear.
      const absoluteStart = span.startSec + shiftSec;
      const absoluteEnd = span.endSec + shiftSec;
      // Skip notes that finished before the window and ones not reached yet.
      if (absoluteEnd <= fromSec || absoluteStart >= toSec) continue;
      // A note that is already sounding cannot be started mid-way by a
      // one-shot voice, so it is skipped rather than retriggered late.
      if (absoluteStart < fromSec - 1e-6) continue;

      const key = `${this.pass}:${clip.id}:${note.id}`;
      if (this.scheduled.has(key)) continue;
      if (!this.passesProbability(note)) { this.scheduled.add(key); continue; }

      // Deliberately NOT marked scheduled: a deferred note is one the next
      // tick has to look at again, and it will, with less of a queue in front
      // of it.  See `NOTE_BUILD_BUDGET`.
      const dueInSec = this.placeOrigin + absoluteStart - this.engine.ctx.currentTime;
      if (!shouldBuildNote(this.noteBudget, dueInSec)) continue;
      this.noteBudget -= 1;

      const voice = instrument.playNote({
        ctx: this.engine.ctx,
        destination,
        note,
        config: clip.midiConfig,
        when: this.placeOrigin + absoluteStart,
        durationSec: span.durationSec,
        params,
      });
      this.scheduled.add(key);
      this.noteVoices.push({ stop: voice.stop, endsAtCtxTime: voice.endsAt });
    }
  }

  /**
   * Play probability, decided deterministically from the note id so a bounce
   * reproduces exactly the pass you approved.
   */
  private passesProbability(note: MidiNote): boolean {
    if (note.playProbability >= 1) return true;
    if (note.playProbability <= 0) return false;
    let hash = 0;
    for (let i = 0; i < note.id.length; i++) hash = (hash * 31 + note.id.charCodeAt(i)) | 0;
    return makeRng(hash)() < note.playProbability;
  }

  /**
   * Fetch a buffer the scheduler wanted and did not have, without blocking the
   * look-ahead.  One request per file per playback pass — a file that will not
   * decode must not be re-attempted fifty times a second.
   */
  private requestDecode(session: DawSession, fileId: string): void {
    if (this.requested.has(fileId)) return;
    const file = session.files.find((f) => f.id === fileId);
    if (!file) return;
    this.requested.add(fileId);
    void loadAudio(this.engine.ctx, file.id, file.path).catch((err: unknown) => {
      // The SECOND place a missing file used to disappear.  The scheduler
      // reaches a clip the preload had not got to yet and asks for it here,
      // and a console.warn is not a report: measured in the packaged app,
      // this line was the only trace a session whose source had moved left
      // behind, while the screen showed a clip playing silence.
      //
      // Recorded in the cache, so the pool and the warning bar see it through
      // the same door as a preload failure, and reported once per file per
      // pass — `requested` already guarantees that.
      noteLoadFailure(file.id, file.path, err);
      // eslint-disable-next-line no-console
      console.warn('[ClipPlayer] 재생 중 디코딩 실패:', file.path, err);
    });
  }

  /** Schedule the WHOLE session — used by offline bounce. */
  scheduleAll(session: DawSession, fromSec: number, toSec: number): void {
    // A bounce renders faster than real time, so nothing may depend on a
    // reader thread keeping up: an offline pass always plays resident buffers.
    this.streaming = false;
    this.origin = -fromSec;
    this.placeOrigin = this.origin;
    this.pass = 0;
    this.scheduleWindow(session, fromSec, toSec);
    this.scheduleAutomation(session, fromSec, toSec);
  }

  private scheduleClip(
    session: DawSession, clip: Clip, destination: AudioNode, notBeforeSec: number,
    shiftSec = 0,
  ): void {
    const ctx = this.engine.ctx;

    // Where the clip SOUNDS, which is where it sits plus the track's delay.
    // Everything below reads this instead of `clip.startSec`, so entering a
    // clip mid-way — after a seek, or because a negative delay pushed its
    // head off the front of the timeline — takes the same path and cuts the
    // same amount off the front of the material.
    const soundsAt = clip.startSec + shiftSec;

    // A clip already under way when playback starts is entered mid-way.
    const enterSec  = Math.max(soundsAt, notBeforeSec);
    const skipSec   = enterSec - soundsAt;
    const remaining = clip.durationSec - skipSec;
    if (remaining <= 0.001) return;

    const startAt = this.placeOrigin + enterSec;
    // A clip that would ring past the loop end is cut there: the next pass
    // starts it again from the top, and two copies overlapping is not what a
    // loop sounds like.
    const naturalEnd = this.placeOrigin + soundsAt + clip.durationSec;
    const stopAt = Math.min(
      naturalEnd,
      this.loop ? this.placeOrigin + this.loop.endSec : Number.POSITIVE_INFINITY,
    );
    // The LENGTH handed to the source, which is what actually cuts it off.
    // Computing `stopAt` and then starting the source for the clip's whole
    // length cuts nothing: the first version of this did exactly that, and an
    // eight-second clip in a 1.5 s loop rang over its own next pass until the
    // voice was reaped 200 ms later.  Rendered, the level after the wrap came
    // out HIGHER than before it.
    const playSec = stopAt - startAt;
    if (playSec <= 0.001) return;

    // A warped clip plays its rendered buffer, which already starts at the
    // clip's first sample — so the read offset is the skip alone.  Warping
    // produces the buffer up front, so those clips are never streamed.
    const warped = needsRender(clip) ? ensureWarpedBufferForSession(ctx, clip, session) : null;

    // Prefer streaming: a track that plays off disk costs a two-second ring
    // instead of its whole length in memory, which is the difference between
    // eight tracks and forty.  Everything below this point is identical for
    // either kind of source.
    const store = warped ? undefined : getSource(clip.fileId);
    const streamed = store && this.streaming && streamRuntimeReady()
      ? createStreamVoice(ctx, store, {
          startAtSec: Math.max(0, startAt),
          offsetFrames: Math.round((clip.offsetSec + skipSec) * store.sampleRate),
          durationFrames: Math.round(playSec * store.sampleRate),
        })
      : null;

    let source: Voice['source'];
    if (streamed) {
      source = streamed;
    } else {
      const cached = getCached(clip.fileId);
      if (!cached) {
        // Returning here silently is how a whole stem goes missing from a
        // take: a clip skipped once stays skipped for good, and the mix plays
        // back without its vocal saying nothing.  Ask for the file instead —
        // the next look-ahead tick enters the clip mid-way at the right
        // offset, exactly as seeking into it would.
        this.requestDecode(session, clip.fileId);
        return;
      }
      const buffered = ctx.createBufferSource();
      buffered.buffer = warped ?? cached.buffer;
      source = buffered;
    }

    const gain = ctx.createGain();
    const base = dbToGain(clip.gainDb);

    gain.gain.cancelScheduledValues(0);
    gain.gain.setValueAtTime(base, Math.max(0, startAt));

    // Fade in — skipped when we entered the clip past its fade.
    const fadeIn = clip.fadeIn.durationSec;
    if (fadeIn > 0 && skipSec < fadeIn) {
      const remainingFade = fadeIn - skipSec;
      const curve = fadeCurve(clip.fadeIn.shape);
      const scaled = new Float32Array(curve.length);
      // Continue the curve from where we entered it.
      const enterRatio = skipSec / fadeIn;
      for (let i = 0; i < curve.length; i++) {
        const x = enterRatio + (1 - enterRatio) * (i / (curve.length - 1));
        const idx = Math.min(curve.length - 1, Math.round(x * (curve.length - 1)));
        scaled[i] = (curve[idx] ?? 1) * base;
      }
      gain.gain.setValueCurveAtTime(scaled, Math.max(0, startAt), remainingFade);
    }

    // Fade out.
    const fadeOut = clip.fadeOut.durationSec;
    if (fadeOut > 0) {
      const curve = fadeCurve(clip.fadeOut.shape);
      const reversed = new Float32Array(curve.length);
      for (let i = 0; i < curve.length; i++) {
        reversed[i] = (curve[curve.length - 1 - i] ?? 0) * base;
      }
      // Anchored at the clip's OWN end, not at `stopAt`.  A clip longer than
      // the loop is cut at the loop end, and reading the cut as the end of
      // the clip would put a fade the user never drew across the seam on
      // every pass — a six-second fade on an eight-second clip in a 1.5 s
      // loop faded the whole loop out.  The tail is simply never reached.
      const fadeStart = Math.max(startAt, naturalEnd - fadeOut);
      gain.gain.setValueCurveAtTime(reversed, fadeStart, Math.min(fadeOut, naturalEnd - fadeStart));
    }

    if (isBufferSource(source)) {
      source.connect(gain).connect(destination);
      const offset = warped ? skipSec : clip.offsetSec + skipSec;
      source.start(Math.max(0, startAt), Math.max(0, offset), playSec);
    } else {
      // The worklet holds its own start frame and length; it emits silence
      // until then, so there is nothing to schedule here.
      source.node.connect(gain).connect(destination);
    }

    const key = this.audioKey(clip.id);
    this.scheduled.add(key);
    this.voices.push({ source, gain, clipId: clip.id, key, endsAtCtxTime: stopAt });
  }

  // ── Automation playback ─────────────────────────────────────────────────

  /**
   * What the engine calls the AudioParam behind a target.
   *
   * The same three strings `markAutomated` uses; kept in one function so the
   * flag that is set and the flag that is cleared cannot drift apart.
   */
  private paramNameOf(target: AutomationTarget): string {
    if (target.kind === 'sendLevel') return `send:${target.sendId}`;
    if (target.kind === 'sendPan') return `sendPan:${target.sendId}`;
    if (target.kind === 'plugin') return pluginParamKey(target.insertId, target.paramId);
    if (target.kind === 'macro') return `macro:${target.macroId}`;
    return target.kind;
  }

  /**
   * Ramp fader, pan, send and plugin parameters through their breakpoints
   * over the window.  Tracks with a live lane are flagged on the engine so
   * `applyParams` stops fighting the ramps.
   */
  scheduleAutomation(session: DawSession, fromSec: number, toSec: number): void {
    for (const track of session.tracks) {
      const channel = this.engine.channel(track.id);
      if (!channel) continue;
      const audible = isAudible(session, track);

      for (const lane of track.automation) {
        if (lane.mode === 'off' || lane.points.length === 0) continue;
        // A lane being recorded is not played: the hand on the control is the
        // authority for this pass, and scheduling the old move underneath it
        // would drag the fader back on every window.
        if (isLiveAutomation(laneKey(track.id, lane.target))) {
          this.engine.clearAutomatedParam(track.id, this.paramNameOf(lane.target));
          continue;
        }

        if (lane.target.kind === 'volume') {
          this.engine.markAutomated(track.id, 'volume');
          // Subdivided, because the lane is drawn in DECIBELS and a plain
          // `linearRamp` is linear in the AudioParam's units — gain.  A line
          // drawn from −24 dB to 0 dB is a constant number of dB per second
          // to whoever drew it, and a single gain ramp is not that curve: it
          // hugs the quiet end and then rushes.  The two interpretations
          // agree only at the breakpoints, which is why a whole-session
          // render and the live preview of the same fade did not match —
          // measured, a worst sample difference of 0.031 against an RMS of
          // 0.028.  Sampling the lane makes both follow the drawing.
          this.rampParam(channel.fader.gain, lane.points, fromSec, toSec, (db) =>
            (audible ? dbToGain(db + effectiveFaderDb(session, track) - track.volumeDb) : 0),
          AUTOMATION_BLOCK_SEC);
        } else if (lane.target.kind === 'pan') {
          this.engine.markAutomated(track.id, 'pan');
          this.rampParam(channel.panner.pan, lane.points, fromSec, toSec,
            (v) => Math.max(-1, Math.min(1, v)));
        } else if (lane.target.kind === 'sendLevel') {
          const node = channel.sends.get(lane.target.sendId);
          if (!node) continue;
          this.engine.markAutomated(track.id, `send:${lane.target.sendId}`);
          // Decibels again — same reason as the fader above.
          this.rampParam(node.gain.gain, lane.points, fromSec, toSec,
            (db) => dbToGain(db), AUTOMATION_BLOCK_SEC);
        } else if (lane.target.kind === 'sendPan') {
          // New here only because the send had nowhere to put a pan until it
          // grew a panner.  Same ramp, same clock, same code as the channel
          // pan, so a bounce reproduces the sweep that was monitored.
          const node = channel.sends.get(lane.target.sendId);
          if (!node) continue;
          this.engine.markAutomated(track.id, `sendPan:${lane.target.sendId}`);
          this.rampParam(node.panner.pan, lane.points, fromSec, toSec,
            (v) => Math.max(-1, Math.min(1, v)));
        } else if (lane.target.kind === 'plugin') {
          // A plugin parameter is not a fader, but the ones offered as lanes
          // ARE single AudioParams — so they take the same ramp, on the same
          // clock, through the same code.  That is what makes a bounce
          // reproduce the sweep you monitored: an OfflineAudioContext walks a
          // scheduled ramp exactly as the live one does, while anything driven
          // by a timer would be live-only.
          const insert = lane.target.insertId;
          const automatable = this.engine.automatableParam(
            track.id, insert, lane.target.paramId);
          if (!automatable) continue;
          this.engine.markAutomated(
            track.id, pluginParamKey(insert, lane.target.paramId));
          const map = automatable.map;
          this.rampParam(
            automatable.param, lane.points, fromSec, toSec,
            map ? (v) => map(v) : (v) => v, AUTOMATION_BLOCK_SEC);
        } else if (lane.target.kind === 'macro') {
          // One lane, MANY ramps.  A macro is a pure function from its own
          // value to every parameter of the rack, so each parameter it can
          // reach gets its own ramp — sampled from the same lane, mapped
          // through the macro's curve, on the same clock as the fader.  That
          // is what puts the move in the bounce as well as the monitor.
          if (!track.macros.enabled) continue;
          const coverage = findCoverage(track.macros, lane.target.macroId as MacroId);
          if (!coverage || coverage.moving.length === 0) continue;
          this.engine.markAutomated(track.id, `macro:${lane.target.macroId}`);
          for (const moving of coverage.moving) {
            // A knob may move a coupled pair — the compressor's threshold
            // carries its makeup compensation with it — which is legitimate
            // here precisely because one number decides both.
            for (const driven of this.engine.rackParams(track.id, moving.module, moving.param)) {
              const inner = driven.map;
              this.rampParam(
                driven.param, lane.points, fromSec, toSec,
                inner ? (v) => inner(moving.at(v)) : (v) => moving.at(v),
                AUTOMATION_BLOCK_SEC);
            }
          }
        }
      }
    }
  }

  private rampParam(
    param: AudioParam,
    points: readonly { timeSec: number; value: number }[],
    fromSec: number,
    toSec: number,
    map: (value: number) => number,
    subdivideSec = 0,
  ): void {
    const startCtx = this.placeOrigin + fromSec;
    // Anchor at the window start so the first ramp has a defined origin.
    const startValue = map(pointValueAt(points, fromSec, points[0]?.value ?? 0));
    param.cancelScheduledValues(Math.max(0, startCtx));
    param.setValueAtTime(startValue, Math.max(0, startCtx));

    if (subdivideSec > 0) {
      // Walk the lane in blocks, reading it in ITS OWN units and mapping each
      // step.  Between two breakpoints on a straight line, `linearRamp` alone
      // is linear in the AudioParam's units — which for a decibel lane means
      // gain, and for a frequency lane means hertz.  A line drawn from 20 kHz
      // to 400 Hz would then spend most of its length up in the treble and
      // fall off a cliff at the end, which is not the shape that was drawn.
      // Sampling the lane instead makes the AudioParam follow the drawing.
      const fallback = points[0]?.value ?? 0;
      let last = startValue;
      // Where the value was last seen to be unchanged.  A flat stretch emits
      // nothing until something moves; then the value is PINNED at the end of
      // the flat stretch first, because `linearRamp` interpolates from the
      // previous event — without the pin, a lane that sits still for a minute
      // and then rises would ramp across the whole minute.
      let flatAt = -1;
      for (let t = fromSec + subdivideSec; t <= toSec + 1e-9; t += subdivideSec) {
        const value = map(pointValueAt(points, t, fallback));
        if (value === last) { flatAt = t; continue; }
        if (flatAt >= 0) {
          param.setValueAtTime(last, Math.max(0, this.placeOrigin + flatAt));
          flatAt = -1;
        }
        param.linearRampToValueAtTime(value, Math.max(0, this.placeOrigin + t));
        last = value;
      }
      return;
    }

    // Every breakpoint inside the window, and then the FIRST ONE PAST IT.
    //
    // That last ramp is what makes the result independent of how big the
    // window is.  Without it the value holds at the window's start value
    // until some later window happens to contain the next breakpoint, so a
    // lane that rises over six seconds came out as a staircase whose tread
    // was the window size — 50 ms live, and one whole chunk in a render.
    // Measured between a chunked render and a whole-session one of the same
    // six-second sweep: a worst sample difference of 0.033 against an RMS of
    // 0.028, which is the shape of the automation, not noise.
    //
    // Scheduling past the window is safe because the next window begins with
    // `cancelScheduledValues` at its own start and re-issues from there: the
    // ramp is always replaced before its far end is reached, and what is
    // heard is the straight line between the two breakpoints either way.
    let next: { timeSec: number; value: number } | null = null;
    for (const p of points) {
      if (p.timeSec <= fromSec) continue;
      if (p.timeSec > toSec) { next = next ?? p; continue; }
      param.linearRampToValueAtTime(map(p.value), Math.max(0, this.placeOrigin + p.timeSec));
    }
    if (next) {
      param.linearRampToValueAtTime(map(next.value), Math.max(0, this.placeOrigin + next.timeSec));
    }
  }

  private reapVoices(): void {
    const now = this.engine.ctx.currentTime;
    const alive: Voice[] = [];
    for (const v of this.voices) {
      if (v.endsAtCtxTime < now - 0.2) {
        stopSource(v.source, now);
        try { v.gain.disconnect(); } catch { /* ignore */ }
        this.scheduled.delete(v.key);
      } else {
        alive.push(v);
      }
    }
    this.voices = alive;

    // A finished note is told to stop, not merely forgotten.
    //
    // This used to drop the voice from the list with the comment "its nodes
    // already stopped", and the sources had — each one was given its own
    // `stop(end)`.  What had NOT happened is the disconnection: an
    // instrument's voice is a source into a filter into a gain, and a
    // connected filter has a tail, so the graph goes on processing it for
    // every block of the rest of the session.  The instruments do the
    // disconnecting in their own `stop`, and nothing was calling it.
    //
    // Measured on an offline render, which is the same graph with the clock
    // off the leash: 256 notes inside the first eight seconds cost 2459 ms to
    // render over eight seconds and 4654 ms over twenty-four — 137 ms of work
    // per second of SILENCE, because two hundred and fifty-six dead voices
    // were still being processed.  Reaped, the same three renders cost
    // 1353 / 1219 / 1279 ms: the silence is free.
    //
    // The mark is the voice's OWN end, which it declares, not a margin past
    // the written end of the note: measured across the nineteen instruments
    // with every tail knob at its maximum, the longest ran 4.02 s past the
    // note and the shortest 0.03 s, and a sampler zone states its release in
    // its own file and can outlast both.
    this.noteVoices = reapFinished(this.noteVoices, now);
  }
}
