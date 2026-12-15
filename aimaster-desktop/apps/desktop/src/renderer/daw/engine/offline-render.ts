// Offline rendering — Bounce, Freeze, Commit and Consolidate.
//
// All four are the same operation with different scopes and destinations:
// build the SAME mixer graph inside an OfflineAudioContext, schedule the
// clips and automation, render, encode.  Because the plugins are pure
// WebAudio nodes, the render is a faithful copy of the live signal path —
// no "offline sounds different" class of bug.
//
//   Bounce      — whole session → user-chosen WAV
//   Freeze      — one track through its inserts → temp file, inserts idle
//   Commit      — same render, but the inserts are removed for good
//   Consolidate — a time range of one track → one new clip

import {
  clipEnd, findTrack, trackClips, addFile, updateTrack, sessionEndSec,
} from '../model/session-ops.js';
import { applyConsolidation, type TimeSelection } from '../edit/clip-edit.js';
import {
  applyConsolidatedSpan, consolidationSpans, outcomeOf,
  type ConsolidationOutcome, type ConsolidationSpan,
} from '../edit/consolidate.js';
import type { AudioFileRef, DawSession, FileId, Track, TrackId } from '../model/types.js';
import { MixerEngine } from './mixer-engine.js';
import { ClipPlayer } from './clip-player.js';
import { analyzeBuffer, preloadAll } from './audio-cache.js';
import { applyExternalInserts, type ExternalRenderResult } from './external-render.js';
import { encodeAudioBuffer, encodeWav, type WavBitDepth, type WavMetadata } from './wav.js';
import { provenanceOf } from '../model/provenance-session.js';
import { nextId } from '../model/ids.js';
import { DEFAULT_MIDI_CONFIG } from '../model/midi.js';
import { ensureDetectorWorklet, probeRendererLatency } from './plugin-kit.js';
import { insertLatency } from '../model/routing.js';

export interface RenderRange {
  startSec: number;
  endSec: number;
}

export interface RenderOptions {
  sampleRate?: number;
  /** Tail rendered past the range so reverbs and delays are not cut off. */
  tailSec?: number;
}

/**
 * The natural bounce length: where the last sound stops.
 *
 * `sessionEndSec` rather than a second walk over the clips, because the two
 * are the same question and only one of them was getting the Track Delay
 * right.  A track pushed late sounds past the end of its own rectangle, and a
 * bounce that measured the rectangles would end before it — masked today only
 * because the render tail is four times the largest delay the control allows.
 * One copy of the maths cannot drift out of agreement with itself.
 */
export function sessionRange(session: DawSession): RenderRange {
  return { startSec: 0, endSec: sessionEndSec(session) };
}

function makeOfflineContext(channels: number, frames: number, sampleRate: number): OfflineAudioContext {
  const Ctor = (globalThis as unknown as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
  if (!Ctor) throw new Error('OfflineAudioContext를 사용할 수 없습니다');
  return new Ctor(channels, Math.max(1, frames), sampleRate);
}

/**
 * Decode everything the render needs, and REFUSE if any of it is unreadable.
 *
 * Measured before this existed: a session whose source had moved rendered
 * 96 000 frames at a peak of 0.0 and returned them without an error — a
 * silent master, written to disk, indistinguishable from a quiet mix until
 * somebody played it back somewhere else.  Playback can carry on with what it
 * has, because a missing stem is obvious the moment you press play; a file on
 * disk is not, and it is the one that gets sent to a client.
 *
 * Only the files the render will actually PLAY are decoded and judged.  A
 * session often carries sources no clip uses any more, and refusing over one
 * of those would block a bounce that was never going to touch it.
 */
async function preloadFiles(session: DawSession, ctx: BaseAudioContext): Promise<void> {
  const needed = neededFiles(session);
  const failures = await preloadAll(ctx, needed);
  if (failures.length === 0) return;
  const named = failures
    .map((f) => session.files.find((x) => x.id === f.id)?.name ?? f.path)
    .slice(0, 4);
  throw new Error(
    `오디오 파일 ${failures.length}개를 읽을 수 없어 렌더를 멈췄습니다 — `
    + `${named.join(', ')}${failures.length > named.length ? ' 외' : ''}. `
    + '파일을 제자리에 두거나 해당 클립을 지운 뒤 다시 시도하세요.');
}

/** The sources some non-muted audio clip in this session refers to. */
function neededFiles(session: DawSession): Array<{ id: string; path: string }> {
  const wanted = new Set<string>();
  for (const track of session.tracks) {
    if (track.mute) continue;
    for (const clip of trackClips(track)) {
      if (clip.kind === 'audio' && !clip.muted) wanted.add(clip.fileId);
    }
  }
  return session.files.filter((f) => wanted.has(f.id));
}

/**
 * Seconds of material scheduled between pauses in an offline render.
 *
 * Small enough that the voices of one chunk are reaped before the next is
 * placed, large enough that the pause bookkeeping is noise.
 */
const RENDER_CHUNK_SEC = 2;

/** What a pausable renderer has to offer, and all this needs of it. */
export interface RenderPausing {
  suspend: (atSec: number) => Promise<void>;
  resume: () => void;
}

/**
 * Walk a render in chunks, running `onPause` at every boundary.
 *
 * Separated out because the ORDER is the part that can be wrong and the part
 * no audio host is needed to check: the next pause has to be registered while
 * the clock is still stopped, or it can be run past before it exists, and
 * `onPause` has to happen between the two.  A host that cannot do this at all
 * is a different question — see `canPauseRenders`.
 */
export async function pauseEveryChunk(
  pausing: RenderPausing, lengthSec: number, chunkSec: number,
  onPause: () => void,
): Promise<void> {
  const step = Math.max(0.01, chunkSec);
  let next = step;
  let paused = next < lengthSec ? pausing.suspend(next) : null;
  while (paused) {
    await paused;
    onPause();
    next += step;
    // Registered BEFORE the resume, on purpose.
    paused = next < lengthSec ? pausing.suspend(next) : null;
    pausing.resume();
  }
}

/**
 * Can this renderer be paused mid-render, more than once, and carry on
 * correctly?
 *
 * Asked by doing exactly what the chunked render does — pause, register the
 * NEXT pause while stopped, resume, schedule into the last chunk, read the
 * output back — once per process, because asking less is not enough.  Two
 * weaker versions of this check both said yes and shipped a broken render:
 * one only waited for a pause to arrive, and the next did a single pause.
 * `node-web-audio-api` passes both and then panics on the SECOND pause,
 * which is what turned three stem-export checks red.  A host that cannot do
 * the whole dance gets the whole-session schedule instead.
 */
let suspendable: boolean | null = null;
async function canPauseRenders(sampleRate: number): Promise<boolean> {
  if (suspendable !== null) return suspendable;
  suspendable = false;
  try {
    const ctx = makeOfflineContext(1, Math.ceil(sampleRate * 0.3), sampleRate);
    const pausing = ctx as unknown as {
      suspend?: (t: number) => Promise<void>;
      resume?: () => Promise<void>;
    };
    if (typeof pausing.suspend !== 'function' || typeof pausing.resume !== 'function') {
      return false;
    }
    const ones = ctx.createBuffer(1, Math.ceil(sampleRate * 0.03), sampleRate);
    ones.getChannelData(0).fill(1);
    const tone = (at: number): void => {
      const src = ctx.createBufferSource();
      src.buffer = ones;
      src.connect(ctx.destination);
      src.start(at);
    };
    tone(0);

    const waitFor = async (paused: Promise<void>): Promise<boolean> => Promise.race([
      paused.then(() => true, () => false),
      new Promise<boolean>((done) => { globalThis.setTimeout(() => done(false), 1000); }),
    ]);

    let paused = pausing.suspend(0.1);
    const rendering = ctx.startRendering();
    if (!await waitFor(paused)) {
      await rendering.catch(() => undefined);
      return false;
    }
    // Register the second pause while stopped, exactly as the render does.
    paused = pausing.suspend(0.2);
    void pausing.resume();
    if (!await waitFor(paused)) {
      await rendering.catch(() => undefined);
      return false;
    }
    // Something scheduled in the LAST chunk has to be heard.
    tone(0.22);
    void pausing.resume();
    const out = await rendering;
    const ch = out.getChannelData(0);
    const energy = (fromSec: number, toSec: number): number => {
      let sum = 0;
      const a = Math.round(fromSec * sampleRate);
      const b = Math.min(ch.length, Math.round(toSec * sampleRate));
      for (let i = a; i < b; i += 1) sum += ch[i]! * ch[i]!;
      return sum;
    };
    suspendable = energy(0, 0.02) > 0 && energy(0.23, 0.25) > 0;
  } catch {
    suspendable = false;
  }
  return suspendable;
}

/**
 * Render a prepared graph, scheduling as it goes.
 *
 * Offline used to schedule EVERYTHING up front and render in one go, and that
 * left no moment for the player to reap a finished voice — so every note's
 * nodes stayed connected and were processed for the rest of the render.
 * Measured: 256 notes inside the first eight seconds cost 2459 ms to render
 * over eight seconds, 3269 over sixteen and 4654 over twenty-four, which is
 * 137 ms of work per second of silence.  A 24-track, 30-second bounce took
 * four and a quarter minutes — a tenth of real time.
 *
 * Pausing the render on a chunk boundary and ticking the player is the same
 * look-ahead the live transport walks, which is also why it reaps: the cost
 * stops growing with the length of the piece.  The same three renders then
 * cost 1353 / 1219 / 1279 ms and the bounce 18.8 s — 1.6x real time, with
 * the rendered peak unchanged.  Where a renderer cannot be paused, the old
 * whole-session schedule still runs.
 */
async function renderChunked(
  ctx: OfflineAudioContext, session: DawSession, player: ClipPlayer,
  fromSec: number, toSec: number, lengthSec: number, sampleRate: number,
): Promise<AudioBuffer> {
  player.useResidentBuffers();
  if (!await canPauseRenders(sampleRate)) {
    player.scheduleAll(session, fromSec, toSec);
    return ctx.startRendering();
  }

  const native = ctx as unknown as {
    suspend: (t: number) => Promise<void>; resume: () => Promise<void>;
  };
  const pausing: RenderPausing = {
    suspend: (at) => native.suspend(at),
    resume: () => { void native.resume(); },
  };
  // Lead zero: an offline render starts at its first sample, not 60 ms later.
  player.start(session, fromSec, 0);
  player.tick(session, RENDER_CHUNK_SEC * 2);

  const rendering = ctx.startRendering();
  await pauseEveryChunk(pausing, lengthSec, RENDER_CHUNK_SEC, () => {
    player.tick(session, RENDER_CHUNK_SEC * 2);
  });
  // No `player.stop()` here.  The render is over, its nodes are finished, and
  // stopping a source on a context that has completed panicked
  // `node-web-audio-api` — two stem-export checks went red before this line
  // came out.  The player is discarded with the context.
  return rendering;
}

/**
 * Render a session (or a slice of it) offline.  The graph, the automation and
 * the clip gain are exactly what the live engine builds.
 */
export async function renderSession(
  session: DawSession,
  range: RenderRange,
  options: RenderOptions = {},
): Promise<AudioBuffer> {
  const sampleRate = options.sampleRate ?? session.sampleRate;
  const tail = options.tailSec ?? 2;
  const lengthSec = Math.max(0.01, range.endSec - range.startSec + tail);
  // Before anything is BUILT: a shaper's oversampling and a compressor's
  // look-ahead are worth different numbers of samples in different renderers,
  // and the dry paths inside the devices are delayed to match.  Measured once
  // per rate and cached, so this is free after the first render.
  await probeRendererLatency(sampleRate);
  const ctx = makeOfflineContext(2, Math.ceil(lengthSec * sampleRate), sampleRate);

  await preloadFiles(session, ctx);
  // Here it CAN be awaited, unlike the live context, so a bounce never builds
  // the dear version of a detector: fourteen nodes against one, on every
  // dynamics device in the session, for the whole length of the render.
  await ensureDetectorWorklet(ctx);

  const engine = new MixerEngine(ctx, ctx.destination, { meters: false });
  engine.sync(session);
  const player = new ClipPlayer(engine);
  const rendered = await renderChunked(
    ctx, session, player, range.startSec, range.endSec + tail, lengthSec, sampleRate);
  engine.dispose();
  return rendered;
}

/**
 * Render one track through its own inserts, with everything else silent.
 * This is what Freeze and Commit bake into a file.
 */
export async function renderTrack(
  session: DawSession,
  trackId: TrackId,
  options: RenderOptions = {},
): Promise<AudioBuffer> {
  const track = findTrack(session, trackId);
  if (!track) throw new Error('트랙을 찾을 수 없습니다');

  // Solo the track and route it straight to a bare master so the render is
  // the channel itself — not the channel through the mix bus chain.
  const isolated: DawSession = {
    ...session,
    tracks: session.tracks.map((t): Track => {
      // `delayMs: 0` matters as much as the routing.  Freeze bakes the
      // PROCESSING of a channel, not its timing: the track keeps its Track
      // Delay and the frozen clip is shifted by it at playback, exactly as
      // the original clips were.  Rendering with the delay applied and then
      // leaving the delay on the track would move the audio twice.
      if (t.id === trackId) {
        return { ...t, mute: false, solo: false, output: { kind: 'master' }, delayMs: 0 };
      }
      if (t.kind === 'master') return { ...t, inserts: [], volumeDb: 0, pan: 0, mute: false, solo: false };
      return { ...t, mute: true, solo: false };
    }),
  };

  const end = trackClips(track).reduce((max, c) => Math.max(max, clipEnd(c)), 0);
  const sampleRate = options.sampleRate ?? session.sampleRate;
  const rendered = await renderSession(isolated, { startSec: 0, endSec: end }, options);
  // A latent channel renders its own latency into the FILE, and nothing
  // downstream knows to take it off again: the clip goes back at the same
  // start, the inserts that caused it are bypassed or gone, and the track
  // plays late by exactly that much.  Measured before this line existed, a
  // track frozen with a linear-phase EQ came out 511 samples — 10.6 ms —
  // behind a track next to it that had been level with it a moment earlier;
  // a compressor cost 384 and a saturator 128.  Freeze is meant to change
  // the CPU and nothing else.
  return trimLeading(rendered, insertLatency(track, sampleRate));
}

/**
 * Drop `samples` from the front of a buffer, keeping its length in time.
 *
 * The tail is not extended: a render already carries `tailSec` of it, so
 * taking the head off shortens the file by the latency and loses nothing but
 * silence.
 */
function trimLeading(buffer: AudioBuffer, samples: number): AudioBuffer {
  const drop = Math.max(0, Math.min(Math.round(samples), buffer.length - 1));
  if (drop === 0) return buffer;
  const ctx = makeOfflineContext(buffer.numberOfChannels, 1, buffer.sampleRate);
  const out = ctx.createBuffer(
    buffer.numberOfChannels, buffer.length - drop, buffer.sampleRate);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    out.getChannelData(c).set(buffer.getChannelData(c).subarray(drop));
  }
  return out as unknown as AudioBuffer;
}

export interface TrackWindowOptions extends RenderOptions {
  /**
   * Drop this insert and everything after it.
   *
   * What a device should be advised from is what ARRIVES at it, not what
   * leaves the channel: a compressor sitting third has already been EQ'd, and
   * measuring the finished channel would set it from audio it never sees.
   */
  beforeSlot?: number;
  startSec?: number;
  endSec?: number;
}

/**
 * A window of one track, isolated, optionally truncated at an insert.
 *
 * Bounded on purpose.  Measuring a four-minute track to set a knob costs
 * seconds of rendering for numbers that a well-chosen thirty seconds gives
 * just as well, and a button that takes ten seconds is a button nobody
 * presses twice.
 *
 * ── Isolated means their PROCESSING goes too, not only their sound ─────────
 *
 * Muting the other tracks stops them being heard.  It does not stop them
 * being compensated for: delay compensation shifts the whole render by the
 * deepest latency anywhere in the session, and a muted track is still in the
 * session.  So a linear-phase EQ sitting on a track nobody is looking at
 * moved this window by exactly its own 511 samples — cross-correlation 1.0000
 * against the unshifted render, which is what says it is a shift and not a
 * change of tone.
 *
 * 10.6 ms of window is not audible and it is not harmless.  It moved 63 of a
 * source profile's 129 fields, and it halved the attack the compressor advice
 * recommends — 56 ms against 28 ms, off the same audio, because the burst the
 * window starts on is a different part of the burst.  The advice cache could
 * not see it either: its key covers the measured track's clips and inserts,
 * so the same key held two different measurements and the user got whichever
 * was taken first.
 *
 * Both callers of this ask for one channel, on its own.  Neither wants
 * another channel's latency in the answer.
 */
export async function renderTrackWindow(
  session: DawSession,
  trackId: TrackId,
  options: TrackWindowOptions = {},
): Promise<AudioBuffer> {
  const track = findTrack(session, trackId);
  if (!track) throw new Error('트랙을 찾을 수 없습니다');

  const isolated: DawSession = {
    ...session,
    tracks: session.tracks.map((t): Track => {
      if (t.id === trackId) {
        return {
          ...t,
          mute: false,
          solo: false,
          output: { kind: 'master' },
          // A device is set from the material, not from where the track sits
          // in time.  Track Delay would only move the window.
          delayMs: 0,
          // The fader is not part of what a device hears — it is after the
          // inserts — so the channel is measured at unity either way.
          volumeDb: 0,
          pan: 0,
          inserts: options.beforeSlot === undefined
            ? t.inserts
            : t.inserts.filter((i) => i.slot < options.beforeSlot!),
        };
      }
      if (t.kind === 'master') return { ...t, inserts: [], volumeDb: 0, pan: 0, mute: false, solo: false };
      // `inserts: []` is the line that keeps the answer about this track.
      // Their delay is what leaks, and a muted track has no sound for them to
      // be doing anything to.
      return { ...t, inserts: [], mute: true, solo: false };
    }),
  };

  const clips = trackClips(track);
  const first = clips.reduce((min, c) => Math.min(min, c.startSec), Infinity);
  const last = clips.reduce((max, c) => Math.max(max, clipEnd(c)), 0);
  const startSec = options.startSec ?? (Number.isFinite(first) ? first : 0);
  const endSec = options.endSec ?? last;
  if (!(endSec > startSec)) throw new Error('이 트랙에는 분석할 오디오가 없습니다');

  const { beforeSlot: _slot, startSec: _from, endSec: _to, ...render } = options;
  return renderSession(isolated, { startSec, endSec }, { ...render, tailSec: 0 });
}

// ── Destinations ──────────────────────────────────────────────────────────────

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

function invoker(): Invoke {
  const api = window.electronAPI;
  if (!api) throw new Error('electronAPI를 사용할 수 없습니다');
  return (channel, ...args) => api.invoke(channel as Parameters<typeof api.invoke>[0], ...args);
}

/** Write raw channel data to the scratch dir (used by the vocal editor). */
export async function writeTempChannels(
  channels: readonly Float32Array[], sampleRate: number, name: string,
  bitDepth: WavBitDepth = 32,
): Promise<string> {
  const bytes = encodeWav(channels, sampleRate, bitDepth);
  return await invoker()('daw:write-temp-audio', { name, data: bytes }) as string;
}

/** Write a rendered buffer to the session scratch dir; returns its path. */
export async function writeTempRender(
  buffer: AudioBuffer, name: string, bitDepth: WavBitDepth = 32,
): Promise<string> {
  const bytes = encodeAudioBuffer(buffer, bitDepth);
  const path = await invoker()('daw:write-temp-audio', { name, data: bytes }) as string;
  return path;
}

/**
 * Render the mix and hand it to the mastering queue.
 *
 * Not a bounce.  A bounce is an export — it asks where to put the file and it
 * goes through the paid-export gate, because the audio is leaving.  This is the
 * same audio moving from one screen of this app to another, so it does neither:
 * the person has not got a master yet, and charging them for carrying their own
 * mix across the app would be charging for the app's own seam.
 *
 * 32-bit float rather than the bounce's 24-bit int.  The file's only reader is
 * the mastering chain in the next room, which works in float; rounding it to 24
 * bits here would be a loss taken purely so the intermediate looked like a
 * deliverable.
 */
export async function stageForMastering(
  session: DawSession, range = sessionRange(session), bitDepth: WavBitDepth = 32,
): Promise<string> {
  const rendered = await renderSession(session, range);
  const bytes = encodeAudioBuffer(rendered, bitDepth, undefined, sessionMetadata(session));
  return await invoker()('daw:stage-for-mastering',
    { name: session.name, data: bytes }) as string;
}

/**
 * What to write into a delivered file besides the audio.
 *
 * Only the two DELIVERIES carry it — the mix on its way to mastering, and a
 * bounce.  Freezes, region renders and consolidations are intermediates that
 * get re-rendered on the next change, and stamping authorship on scratch
 * files just makes a stale record easier to believe.
 */
function sessionMetadata(session: DawSession): WavMetadata {
  return { provenance: provenanceOf(session), appVersion: __APP_VERSION__ };
}

/** Bounce to a user-chosen file.  Returns null when the dialog is cancelled. */
export async function bounceSession(
  session: DawSession, range = sessionRange(session), bitDepth: WavBitDepth = 24,
): Promise<string | null> {
  const rendered = await renderSession(session, range);
  const bytes = encodeAudioBuffer(rendered, bitDepth, undefined, sessionMetadata(session));
  return await invoker()('daw:bounce-audio', { name: session.name, data: bytes }) as string | null;
}

// ── Freeze / Commit ───────────────────────────────────────────────────────────

function fileRefFor(path: string, name: string, buffer: AudioBuffer): AudioFileRef {
  return {
    id: nextId('file'),
    path,
    name,
    durationSec: buffer.duration,
    sampleRate: buffer.sampleRate,
    channels: buffer.numberOfChannels,
  };
}

export interface FreezeResult {
  session: DawSession;
  fileId: FileId;
  path: string;
  /** What the external-plugin pass did, when the track had any. */
  external?: ExternalRenderResult;
}

/**
 * Freeze — render the track's inserts into a file, bypass them, and play the
 * rendered audio instead.  Reversible: `unfreezeTrack` restores the inserts
 * and the original clips.
 */
export async function freezeTrack(session: DawSession, trackId: TrackId): Promise<FreezeResult> {
  const track = findTrack(session, trackId);
  if (!track) throw new Error('트랙을 찾을 수 없습니다');
  if (track.frozen) return { session, fileId: track.frozen.fileId, path: '' };

  // External plugins cannot run in the realtime graph, so freezing is the
  // moment they are applied — which is exactly what freezing a heavy device is
  // for.  A host failure leaves the audio untouched and is reported; it never
  // costs the freeze.
  const raw = await renderTrack(session, trackId);
  const pass = await applyExternalInserts(raw, track);
  const rendered = pass.buffer;

  const path = await writeTempRender(rendered, `${track.name}-freeze`);
  const ref = fileRefFor(path, `${track.name} (frozen)`, rendered);
  analyzeBuffer(ref.id, rendered);

  let out = addFile(session, ref);
  out = updateTrack(out, trackId, (t) => ({
    ...t,
    inserts: t.inserts.map((i) => ({ ...i, bypass: true })),
    frozen: {
      fileId: ref.id,
      renderedInsertIds: t.inserts.map((i) => i.id),
      frozenAt: Date.now(),
    },
  }));
  return { session: out, fileId: ref.id, path, external: pass };
}

export function unfreezeTrack(session: DawSession, trackId: TrackId): DawSession {
  return updateTrack(session, trackId, (t) => {
    if (!t.frozen) return t;
    const rendered = new Set(t.frozen.renderedInsertIds);
    return {
      ...t,
      inserts: t.inserts.map((i) => (rendered.has(i.id) ? { ...i, bypass: false } : i)),
      frozen: null,
    };
  });
}

/**
 * Commit — like Freeze, but the inserts are removed and the rendered audio
 * replaces the clips.  There is no going back (that is the point: the CPU is
 * given back permanently).
 */
export async function commitTrack(session: DawSession, trackId: TrackId): Promise<DawSession> {
  const track = findTrack(session, trackId);
  if (!track) throw new Error('트랙을 찾을 수 없습니다');

  const raw = await renderTrack(session, trackId);
  const rendered = (await applyExternalInserts(raw, track)).buffer;
  const path = await writeTempRender(rendered, `${track.name}-commit`);
  const ref = fileRefFor(path, `${track.name} (committed)`, rendered);
  analyzeBuffer(ref.id, rendered);

  let out = addFile(session, ref);
  out = updateTrack(out, trackId, (t) => {
    const playlist = t.playlists.find((p) => p.id === t.activePlaylistId);
    if (!playlist) return t;
    const clip = {
      id: nextId('clip'),
      kind: 'audio' as const,
      fileId: ref.id,
      notes: [],
      controllers: [],
      pitchSegments: [],
      midiConfig: DEFAULT_MIDI_CONFIG,
      name: ref.name,
      startSec: 0,
      offsetSec: 0,
      durationSec: rendered.duration,
      gainDb: 0,
      fadeIn: { durationSec: 0, shape: 'equalPower' as const },
      fadeOut: { durationSec: 0, shape: 'equalPower' as const },
      muted: false,
    };
    return {
      ...t,
      inserts: [],
      frozen: null,
      playlists: t.playlists.map((p) => (p.id === playlist.id ? { ...p, clips: [clip] } : p)),
    };
  });
  return out;
}

/**
 * Consolidate — render a time range of one track down to a single clip.
 * The classic "make this pile of edits one file" cleanup.
 */
export async function consolidateSelection(
  session: DawSession, trackId: TrackId, sel: TimeSelection,
): Promise<DawSession> {
  const track = findTrack(session, trackId);
  if (!track) throw new Error('트랙을 찾을 수 없습니다');

  // Render the clips only — inserts stay live, exactly like the real thing.
  const dry: DawSession = {
    ...session,
    tracks: session.tracks.map((t): Track => {
      // `delayMs: 0` for the same reason Freeze zeroes it: the render is
      // the AUDIO, and the clip it becomes goes back on a track that still
      // carries the delay.  Rendering it shifted and then letting the track
      // shift it again moves it twice.
      if (t.id === trackId) return { ...t, inserts: [], mute: false, solo: false, volumeDb: 0, pan: 0, output: { kind: 'master' }, delayMs: 0 };
      if (t.kind === 'master') return { ...t, inserts: [], volumeDb: 0, pan: 0, mute: false, solo: false };
      return { ...t, mute: true, solo: false };
    }),
  };

  const rendered = await renderSession(dry, { startSec: sel.startSec, endSec: sel.endSec }, { tailSec: 0 });
  const path = await writeTempRender(rendered, `${track.name}-consolidated`);
  const ref = fileRefFor(path, `${track.name} (consolidated)`, rendered);
  analyzeBuffer(ref.id, rendered);

  const withFile = addFile(session, ref);
  return applyConsolidation(withFile, trackId, sel, ref.id, ref.name);
}

/**
 * Bounce Selection — merge the selected events on each track into one file.
 *
 * The gaps between events are the point.  Nothing schedules a source there,
 * so those frames are whatever the offline context was initialised to, and
 * WebAudio initialises a render buffer to zero: the silence is digital, not
 * a quiet copy of something.  That is the property the whole verb rests on,
 * so it is measured in the app rather than assumed here.
 *
 * The channel is bypassed on purpose — no inserts, unity fader, centre pan.
 * This merges events; it does not print the mix.  What DOES get baked is
 * what belongs to the clips themselves: their gain and their fades, because
 * those are properties of the events being merged, not of the channel.
 */
export async function bounceSelection(
  session: DawSession, sel: TimeSelection,
): Promise<{ session: DawSession; outcome: ConsolidationOutcome }> {
  const spans = consolidationSpans(session, sel);
  const outcome = outcomeOf(spans);
  let out = session;
  for (const span of spans) out = await bounceOneSpan(out, span);
  return { session: out, outcome };
}

async function bounceOneSpan(session: DawSession, span: ConsolidationSpan): Promise<DawSession> {
  const track = findTrack(session, span.trackId);
  if (!track) return session;
  const keep = new Set(span.clipIds);

  // Only the selected events play.  An unselected clip inside the span is a
  // take that was deliberately left out; rendering the whole track would sum
  // it back in, and the engineer would never see where it came from.
  const dry: DawSession = {
    ...session,
    tracks: session.tracks.map((t): Track => {
      if (t.id === span.trackId) {
        return {
          ...t,
          inserts: [], mute: false, solo: false, volumeDb: 0, pan: 0,
          output: { kind: 'master' },
          // Zeroed for the same reason Freeze zeroes it — see renderTrack.
          delayMs: 0,
          playlists: t.playlists.map((p) => (
            p.id === t.activePlaylistId ? { ...p, clips: p.clips.filter((c) => keep.has(c.id)) } : p
          )),
        };
      }
      if (t.kind === 'master') return { ...t, inserts: [], volumeDb: 0, pan: 0, mute: false, solo: false };
      return { ...t, mute: true, solo: false };
    }),
  };

  const rendered = await renderSession(
    dry, { startSec: span.startSec, endSec: span.endSec }, { tailSec: 0 },
  );
  const path = await writeTempRender(rendered, `${track.name}-consolidated`);
  const ref = fileRefFor(path, `${track.name} (consolidated)`, rendered);
  analyzeBuffer(ref.id, rendered);

  return applyConsolidatedSpan(addFile(session, ref), span, ref.id, ref.name);
}
