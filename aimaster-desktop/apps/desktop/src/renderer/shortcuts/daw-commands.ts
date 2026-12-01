// DAW command implementations for the keyboard layer.
//
// Two exports:
//   • buildDawCommands   — the DAW-only verbs (separate, heal, comp, bounce…)
//   • buildDawOverrides  — existing shortcuts that must mean something
//                          different while the DAW workspace is on screen
//                          (Space plays the session, not the master preview;
//                          Mod+Z undoes an edit, not a slider move).
//
// Both take the same deps as the mastering commands plus a live accessor for
// the DAW store, so the selftest can drive them against the real store with
// fake IPC.

import type { DawState } from '../stores/dawStore.js';
import { nudgeContext, snapToGrid, targetTrackIds } from '../stores/dawStore.js';
import { MEM_DIGITS, ZOOM_DIGITS, type MemDigit, type ZoomDigit } from './definitions.js';
import { clearFades, countSelectedClips } from '../daw/edit/batch-fade.js';
import { setTrackNote, trackNote } from '../daw/model/track-header.js';
import { describeSnapshot, diffSnapshot, takeSnapshot } from '../daw/model/mix-snapshot.js';
import { buildPool, describePool, summarisePool } from '../daw/model/clip-pool.js';
import { nextId } from '../daw/model/ids.js';
// Electron's window.prompt throws; see ui/text-prompt.ts.
import { askText } from '../ui/text-prompt.js';
import { deleteTracks } from '../ui/delete-tracks.js';
import { describeZoom, recallZoom } from '../daw/model/workspace-view.js';
import { describeLayoutDiff, nextLayout } from '../daw/edit/layout-ops.js';
import {
  clearLocation, describeLocation, locationAt, memoryLocations, recallLocation,
  slotForKey, storeLocation,
} from '../daw/model/memory-locations.js';
import { SNAP_LABELS, describeSnap } from '../daw/model/snap-modes.js';
import { describeFill, repeatFill } from '../daw/edit/repeat-fill.js';
import {
  clearRange, crossfadeAt, duplicateSelection, fadeToCursor, healSeparation,
  nudgeClipGain, nudgeSelection, overlapsSelection, selectionLength, separateAt,
  trimToSelection, hasRange,
  type TimeSelection,
} from '../daw/edit/clip-edit.js';
import {
  addPlaylist, compRange, cyclePlaylist, duplicatePlaylist, flattenComp,
} from '../daw/edit/comping.js';
import { nudgeClipPitch, resetClipPitch } from '../daw/edit/clip-edit.js';
import {
  formatNudgeAmount, nudgeAmountSec, nudgeProblem,
} from '../daw/model/nudge.js';
import { clipPitch, describePitch } from '../daw/model/clip-pitch.js';
import { fitRange } from '../daw/model/viewport.js';
import { describeGroup, editGroupsOf } from '../daw/edit/edit-groups.js';
import { hiddenCount, setTracksHidden, showAllTracks } from '../daw/model/stacks.js';
import {
  channelSettings, describeChannel, pasteChannelSettings,
} from '../daw/edit/channel-ops.js';
import { addGroup, createGroup, removeGroup } from '../daw/model/session-ops.js';
import { duplicateTrack } from '../daw/edit/track-ops.js';
import { formatLabel, TIME_FORMATS } from '../daw/model/spot-time.js';
import { alignClipToGuide, describeAlign } from '../daw/edit/align-actions.js';
import { consolidationSpans, describeOutcome, outcomeOf } from '../daw/edit/consolidate.js';
import { editPoints, tabBackward, tabForward } from '../daw/edit/navigation.js';
import { findTrack, renameSession, sessionEndSec } from '../daw/model/session-ops.js';
import { matchTrackToTrack } from '../daw/edit/match-between-tracks.js';
import { slotLetter } from '../daw/edit/match-from-reference.js';
import {
  clearAllMute, clearAllSolo, setSoloSafe, soloSafeCount, toggleMute, toggleSolo,
} from '../daw/model/mixer-math.js';
import { createSession } from '../daw/model/session-ops.js';
import {
  deserializeDawSession, importSessionData, serializeDawSession,
} from '../daw/model/session-io.js';
import { autosaveDriver } from '../daw/engine/autosave-driver.js';
import { isEmptyPlan, planDrop } from '../daw/model/drop-target.js';
import { describeImport, importIntoSession } from '../daw/edit/session-import.js';
import { describeFailure, exportAaf, importAaf } from '../daw/io/aaf-actions.js';
import {
  bounceSelection, bounceSession, commitTrack, consolidateSelection, freezeTrack,
  renderSession, sessionRange,
  stageForMastering, unfreezeTrack,
} from '../daw/engine/offline-render.js';
import {
  handoffFileName, handoffProblem, stageMessage,
} from '../daw/edit/master-handoff.js';
import { useAudioStore } from '../stores/audioStore.js';
import { useAppStore } from '../stores/appStore.js';
import { useWorkspaceStore } from '../stores/workspaceStore.js';
import { useReferenceStore } from '../stores/referenceStore.js';
import {
  autoWarpClip, setWarpEnabled, unwarpClip, warpClipToTempo,
} from '../daw/edit/warp-actions.js';
import { clipWarp } from '../daw/model/warp.js';
import { declickClip } from '../daw/edit/restore-actions.js';
import { useRecordingStore } from '../stores/recordingStore.js';
import { canRecord } from '../daw/model/recording.js';
import {
  addSection, createSection, nextSectionStart, previousSectionStart, rangeOf, sectionAt,
  sectionLabel, sectionsOf, withSections,
} from '../daw/model/arrangement.js';
import {
  describeOrder, nudgeSection, selectionForSection, songEnd,
} from '../daw/edit/arrange-ops.js';
import { applySlides, arpeggiate, clearSlides, flam, strum } from '../daw/edit/note-tools.js';
import { captureAsPattern } from '../daw/model/patterns.js';
import { useIntelStore } from '../stores/intelStore.js';
import { summarise as summariseFindings } from '../daw/ai/diagnose.js';
import { transientsFor } from '../daw/engine/audio-cache.js';
import {
  applyGrooveToPart, extractClipGroove, matchSessionTempo,
} from '../daw/edit/tempo-groove-actions.js';
import { describeGroove } from '../daw/model/groove.js';
import { trackDelayMs } from '../daw/model/track-delay.js';
import {
  describeVideoPosition, moveVideoTo, nudgeVideoFrames,
} from '../daw/edit/video-move.js';
import {
  clearTrackDelay, describeDelay, nudgeTrackDelay,
} from '../daw/edit/track-delay-ops.js';
import { useMidiEditorStore, currentGridBeat } from '../stores/midiEditorStore.js';
import { updateClip, trackClips, updateTrack } from '../daw/model/session-ops.js';
import { visibleTracks } from '../daw/model/stacks.js';
import { findLane } from '../daw/model/automation.js';
import {
  addTempoEvent, barBeatAt, beatsPerBar, meterAtBeat, secToBeat, tempoAtBeat,
  tempoMapOf, updateTempoEvent,
} from '../daw/model/tempo-map.js';
import { withTempoMap } from '../daw/model/tempo-reanchor.js';
import {
  availableTargets, ensureLane, setLaneVisible, visibleLanes,
} from '../daw/edit/automation-lanes.js';
import type { AutomationMode, Clip, DawSession, Track, TrackId } from '../daw/model/types.js';
import {
  quantizeNotes, humanizeNotes, transposeNotes, nudgeVelocity, applyLegato, deleteNotes,
} from '../daw/edit/midi-edit.js';
import { noteEndBeat, type MidiNote } from '../daw/model/midi.js';
import { detectChordTrack } from '../daw/edit/chord-detect.js';
import { beatsToSecAt, partClock, secToBeatsAt, type PartClock } from '../daw/model/note-time.js';
import { describePlan, exportStems, planStems } from '../daw/engine/stem-export.js';
import { setChordTrack } from '../daw/model/session-ops.js';
import { reharmonize, formatProgression, makeChord } from '../daw/model/chords.js';
import { addChord, sortedChords, withChords } from '../daw/edit/chord-edit.js';
import { useVocalEditorStore } from '../stores/vocalEditorStore.js';
import { useVideoStore } from '../stores/videoStore.js';
import {
  copyRange, cutRange, describeClipboard, insertSilence, isEmptyClipboard, pasteAt,
  type PasteMode,
} from '../daw/edit/clipboard.js';
import { snapDistanceMs, snapSecToZero } from '../daw/edit/zero-cross.js';

import { getCached, monoSum } from '../daw/engine/audio-cache.js';
import {
  applyNormalize, cleanClipName, describeNormalize, measureClip, normalizePlan,
  renameClip, renameSelection, selectedAudioClips,
} from '../daw/edit/clip-dsp.js';
import { reverseClip } from '../daw/edit/clip-dsp-actions.js';
import {
  cleanTrackName, describeHeight, renameTrack, setHeights, stepTrackHeight,
} from '../daw/model/track-header.js';
import { frameSec, videoOf } from '../daw/model/video.js';
import {
  analyzeClipPitch, applyCorrection, guideNotesFor, renderClipPitch, tuningSummary,
} from '../daw/audio/varia-actions.js';
import { clipEnd } from '../daw/model/session-ops.js';
import { createStack, unpackStack, toggleCollapsed, stackAncestors } from '../daw/model/stacks.js';
import { dawRuntime as runtime } from '../daw/engine/daw-runtime.js';
import { dawRuntime } from '../daw/engine/daw-runtime.js';
import type { CommandFn, NotifyType } from './commands.js';
import type { CommandId } from './definitions.js';
import { chordNow } from './command-title.js';
import { demoModeOn, setDemoMode } from './demo-mode.js';
import { buildCheatSheet } from './cheat-sheet.js';
import { findLesson } from './lesson-plan.js';
import { useShortcutStore } from '../stores/shortcutStore.js';
import { SHORTCUTS } from './definitions.js';
import { loadOverrides } from './key-overrides.js';
import { detectPlatform } from './keys.js';

export type DawCommandId =
  | 'daw.open' | 'daw.toggleWindow'
  | 'daw.tabNext' | 'daw.tabPrev' | 'daw.toggleTabToTransient'
  | 'daw.separate' | 'daw.heal' | 'daw.trimToSelection' | 'daw.consolidate'
  | 'daw.bounceSelection' | 'daw.clearRange'
  | 'daw.clipGainUp' | 'daw.clipGainDown'
  | 'daw.clipPitchUp' | 'daw.clipPitchDown' | 'daw.clipPitchReset'
  | 'daw.createEditGroup' | 'daw.dissolveEditGroup' | 'daw.toggleGroupsEnabled'
  | 'daw.quantizeAudio' | 'daw.hideTracks' | 'daw.showAllTracks'
  | 'daw.copyChannel' | 'daw.pasteChannel'
  | 'daw.matchPickModel' | 'daw.matchToModel'
  | 'daw.zoomToSelection' | 'daw.toggleFollowPlayhead' | 'daw.playFromSelection'
  | 'daw.duplicateTrack' | 'daw.cycleRulerFormat'
  | 'daw.nudgeForward' | 'daw.nudgeBack'
  | 'daw.fadeIn' | 'daw.fadeOut' | 'daw.crossfade'
  | 'daw.newTrack' | 'daw.playlistNext' | 'daw.playlistPrev' | 'daw.compSelection'
  | 'daw.takeAdd' | 'daw.takeDuplicate' | 'daw.takeFlatten'
  | 'daw.freeze' | 'daw.commit' | 'daw.bounce' | 'daw.sendToMastering' | 'daw.exportStems'
  | 'daw.importAudio' | 'daw.importSession' | 'daw.importMidi'
  | 'daw.importAaf' | 'daw.exportAaf' | 'daw.templates'
  | 'daw.addAux' | 'daw.addVca'
  | 'daw.zoomIn' | 'daw.zoomOut'
  | 'daw.quantize' | 'daw.humanize' | 'daw.selectAllNotes' | 'daw.legatoNotes'
  | 'daw.transposeUp' | 'daw.transposeDown'
  | 'daw.octaveUp' | 'daw.octaveDown'
  | 'daw.velocityUp' | 'daw.velocityDown'
  | 'daw.detectChords' | 'daw.reharmonize'
  | 'daw.analyzeVocal' | 'daw.tuneVocal'
  | 'daw.smartControls' | 'daw.createStack' | 'daw.unpackStack' | 'daw.toggleStack'
  | 'daw.toggleAutomation' | 'daw.automationMode'
  | 'daw.tempoChange' | 'daw.tempoRamp'
  | 'daw.sectionNext' | 'daw.sectionPrev' | 'daw.sectionSelect' | 'daw.sectionAdd'
  | 'daw.sectionMoveBack' | 'daw.sectionMoveForward'
  | 'daw.showChain' | 'daw.showSession' | 'daw.launchScene' | 'daw.stopAllClips'
  | 'daw.showSpectral' | 'daw.showReference' | 'daw.analyzeMix'
  | 'daw.showWarp' | 'daw.autoWarp' | 'daw.toggleWarp'
  | 'daw.detectTempo' | 'daw.extractGroove' | 'daw.applyGroove'
  | 'daw.trackDelayEarlier' | 'daw.trackDelayLater' | 'daw.trackDelayClear'
  | 'daw.pictureBack' | 'daw.pictureForward' | 'daw.pictureToPlayhead'
  | 'daw.spotClip'
  | 'daw.showRestore' | 'daw.declick' | 'daw.showStems' | 'daw.palette' | 'daw.demoMode' | 'daw.cheatSheet'
  | 'daw.toggleArm' | 'daw.record' | 'daw.punchFromSelection'
  | 'daw.showSteps' | 'daw.arpeggiate' | 'daw.strum' | 'daw.slide' | 'daw.capturePattern'
  | 'daw.clearSlide' | 'daw.flam'
  | 'daw.showIntel' | 'daw.analyzeMixAi' | 'daw.aiCommand'
  | 'daw.tuneToGuide' | 'daw.riff'
  | 'daw.addChord' | 'daw.openVocalEditor'
  | 'daw.togglePicture' | 'daw.nudgeFrameBack' | 'daw.nudgeFrameForward'
  | 'daw.copy' | 'daw.cut' | 'daw.cutRipple' | 'daw.paste' | 'daw.pasteInsert'
  | 'daw.insertSilence' | 'daw.stripSilence' | 'daw.alignToGuide' | 'daw.snapZeroCross'
  | 'daw.normalizeClip' | 'daw.reverseClip' | 'daw.renameClip'
  | 'daw.renameTrack' | 'daw.trackHeightUp' | 'daw.trackHeightDown'
  | MemCommandId
  | 'daw.clearMemory' | 'daw.cycleSnapMode' | 'daw.fillSelection'
  | 'daw.batchRename' | 'daw.historyPanel' | 'daw.toggleSoloSafe'
  | 'daw.openPool' | 'daw.batchFade' | 'daw.clearFades' | 'daw.trackNote'
  | 'daw.toggleLinkSelection' | 'daw.mixSnapshot' | 'daw.mixSnapshotPanel'
  | 'daw.layoutMenu' | 'daw.layoutSave' | 'daw.layoutCycle'
  | 'daw.deleteTracks'
  | ZoomCommandId;

/** One store and one recall verb per zoom preset. */
export type ZoomCommandId = `daw.zoomStore.${ZoomDigit}` | `daw.zoomRecall.${ZoomDigit}`;

/** One store and one recall verb per memory slot. */
export type MemCommandId = `daw.memStore.${MemDigit}` | `daw.memRecall.${MemDigit}`;

export interface DawCommandDeps {
  notify: (message: string, type?: NotifyType) => void;
  /** Bring the DAW workspace on screen. */
  openWorkspace: () => void;
  daw: () => DawState;
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  /** Transients per file — injectable so the selftest can supply its own. */
  transients?: (fileId: string) => readonly number[];
}

const CLIP_GAIN_STEP_DB = 0.5;

function currentSelection(daw: DawState): TimeSelection {
  const sel = daw.selection;
  if (sel.trackIds.length > 0) return sel;
  return { ...sel, trackIds: targetTrackIds() };
}

/** Selection if there is one, else a zero-length range at the play head. */
function selectionOrPlayhead(daw: DawState): TimeSelection {
  const sel = currentSelection(daw);
  if (hasRange(sel)) return sel;
  return { startSec: daw.playheadSec, endSec: daw.playheadSec, trackIds: targetTrackIds() };
}

export function buildDawCommands(deps: DawCommandDeps): Record<DawCommandId, CommandFn> {
  const { notify, daw, invoke, openWorkspace } = deps;
  const marks = deps.transients ?? transientsFor;

  /**
   * The ten zoom-preset verbs, generated the same way as the memory ones and
   * for the same reason: a store key with no matching recall key is a bug you
   * only find when you need the view back.
   */
  const zoomCommands = (): Record<ZoomCommandId, CommandFn> => {
    const out = {} as Record<ZoomCommandId, CommandFn>;
    for (const digit of ZOOM_DIGITS) {
      const slot = Number(digit);
      out[`daw.zoomStore.${digit}`] = () => {
        const state = daw();
        state.storeZoomSlot(slot);
        notify(`줌 프리셋 ${slot} 저장 — ${describeZoom({
          pxPerSec: state.pxPerSec, scrollSec: state.scrollSec,
        })}`);
      };
      out[`daw.zoomRecall.${digit}`] = () => {
        const state = daw();
        const view = recallZoom(state.zoomSlots, slot);
        if (!view) {
          notify(`줌 프리셋 ${slot} 이 비어 있습니다 — Shift+F${slot + 5} 로 저장`, 'warning');
          return;
        }
        state.recallZoomSlot(slot);
        notify(`줌 프리셋 ${slot} — ${describeZoom(view)}`);
      };
    }
    return out;
  };

  /**
   * The twenty memory-location verbs, generated from the digit list.
   *
   * Generated rather than written out because a store key with no matching
   * recall key is a bug you only find when you need the location back, and
   * forty near-identical hand-written entries is exactly where that happens.
   */
  const memoryCommands = (): Record<MemCommandId, CommandFn> => {
    // The cast is on an EMPTY object that the loop below then fills for every
    // digit in MEM_DIGITS — the same list the id type is built from, so the
    // record cannot come out with a key missing.
    const out = {} as Record<MemCommandId, CommandFn>;
    for (const digit of MEM_DIGITS) {
      const slot = slotForKey(digit) as number;
      out[`daw.memStore.${digit}`] = () => {
        const state = daw();
        const sel = currentSelection(state);
        const req = hasRange(sel) && sel.trackIds.length > 0
          ? { timeSec: sel.startSec, endSec: sel.endSec, trackIds: sel.trackIds }
          : { timeSec: state.playheadSec };
        state.apply((s) => storeLocation(s, slot, req));
        const stored = locationAt(daw().session, slot);
        notify(stored ? `저장 — ${describeLocation(stored)}` : `메모리 위치 ${slot} 저장`);
      };
      out[`daw.memRecall.${digit}`] = () => {
        const state = daw();
        const recall = recallLocation(state.session, slot);
        if (!recall) {
          notify(`메모리 위치 ${slot} 이 비어 있습니다 — ${chordNow(`daw.memStore.${digit}`) ?? ''} 로 저장`, 'warning');
          return;
        }
        state.seek(recall.playheadSec);
        if (recall.selection) state.setSelection(recall.selection);
        notify(describeLocation(locationAt(state.session, slot) as NonNullable<ReturnType<typeof locationAt>>));
      };
    }
    return out;
  };

  // ── Key Editor helpers ──────────────────────────────────────────────────

  /** The part the Key Editor has open, plus the notes it should act on. */
  const midiContext = (): {
    trackId: string; clipId: string; notes: MidiNote[]; ids: Set<string>;
    /** The open part's time frame — every beat↔second conversion goes here. */
    clock: PartClock;
  } | null => {
    const editor = useMidiEditorStore.getState();
    const open = editor.open;
    if (!open) { notify('Key Editor 에서 MIDI 파트를 먼저 여세요', 'warning'); return null; }
    const track = findTrack(daw().session, open.trackId);
    const part = track ? trackClips(track).find((c) => c.id === open.clipId) : undefined;
    if (!part) { notify('열린 MIDI 파트를 찾을 수 없습니다', 'warning'); return null; }
    const selected = editor.selectedNoteIds;
    const ids = new Set(selected.length > 0 ? selected : part.notes.map((n) => n.id));
    const clock = partClock(tempoMapOf(daw().session), part.startSec);
    return { trackId: open.trackId, clipId: open.clipId, notes: part.notes, ids, clock };
  };

  /** Write notes back, keeping the part long enough to contain them. */
  const writeNotes = (trackId: string, clipId: string, notes: MidiNote[]): void => {
    daw().apply((s) => updateClip(s, trackId, clipId, (c) => {
      // The part's box is in seconds and its notes are in beats, so "long
      // enough" is a measurement against the tempo map, not an addition.
      const clock = partClock(tempoMapOf(s), c.startSec);
      const lastBeat = notes.reduce((m, n) => Math.max(m, noteEndBeat(n)), 0);
      return {
        ...c,
        notes,
        durationSec: Math.max(c.durationSec, beatsToSecAt(clock, lastBeat)),
      };
    }));
  };

  /**
   * Reorder the section under the playhead, and follow it.
   *
   * Where it landed is read back as the whole running order: a reorder is
   * invisible until the playhead gets there.
   */
  const moveSectionUnderPlayhead = (direction: -1 | 1): void => {
    const state = daw();
    const here = sectionAt(sectionsOf(state.session), state.playheadSec);
    if (!here) { notify('재생헤드에 구간이 없습니다', 'warning'); return; }
    // Where the playhead sits INSIDE the section, so it can be put back there.
    const before = rangeOf(sectionsOf(state.session), here.id, songEnd(state.session));
    const offset = before ? state.playheadSec - before.startSec : 0;

    let problems: string[] = [];
    let landedAt: number | null = null;
    let order = '';
    state.apply((s) => {
      const result = nudgeSection(s, here.id, direction);
      problems = result.problems;
      order = describeOrder(result.session);
      const after = rangeOf(sectionsOf(result.session), here.id, songEnd(result.session));
      landedAt = after ? after.startSec : null;
      return result.session;
    });
    if (problems.length > 0) { notify(problems[0]!, 'warning'); return; }
    if (landedAt !== null) state.seek(landedAt + offset);
    notify(order, 'success');
  };

  /**
   * Nudge the focused track's delay by a millisecond.
   *
   * The refusal comes back from the model with its reason — a bus cannot be
   * pulled early and says so, rather than the key doing nothing.
   */
  const shiftTrackDelay = (deltaMs: number): void => {
    const state = daw();
    const trackId = targetTrackIds()[0];
    if (!trackId) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
    const result = nudgeTrackDelay(state.session, trackId, deltaMs);
    if (!result.applied) {
      notify(result.reason ?? '더 이상 옮길 수 없습니다', 'warning');
      return;
    }
    state.apply(() => result.session);
    const track = findTrack(result.session, trackId);
    notify(`${track?.name ?? '트랙'} · ${describeDelay(trackDelayMs(track!))}`);
  };

  /**
   * Move the picture, and say where it landed.
   *
   * The read-out is not decoration: nudging the film by a frame produces no
   * visible change on the timeline at most zoom levels, and a key that
   * silently does nothing is indistinguishable from a key that is broken.
   */
  const movePicture = (fn: (s: DawSession) => { session: DawSession; applied: boolean; reason: string | null }): void => {
    const state = daw();
    let reason: string | null = null;
    let applied = false;
    state.apply((s) => {
      const r = fn(s);
      reason = r.reason;
      applied = r.applied;
      return r.applied ? r.session : s;
    });
    if (reason) { notify(reason, 'warning'); return; }
    if (!applied) return;
    notify(describeVideoPosition(daw().session));
  };

  const transposeBy = (semitones: number): void => {
    const context = midiContext();
    if (!context) return;
    const editor = useMidiEditorStore.getState();
    writeNotes(context.trackId, context.clipId, transposeNotes(context.notes, context.ids, {
      semitones,
      scale: editor.scaleCorrection ? editor.scale : null,
    }));
    notify(`${semitones > 0 ? '+' : ''}${semitones} 반음`);
  };

  /**
   * Transpose the clips under the cursor.
   *
   * Audio only, and it says so: pressing it on a MIDI part would otherwise
   * look broken next to `daw.transposeUp`, which is the MIDI one.
   */
  const clipPitchBy = (semitones: number): void => {
    const sel = selectionOrPlayhead(daw());
    const range = hasRange(sel) ? sel : clipRangeAtPlayhead(daw());
    if (!range) { notify('클립 위에 커서를 두세요', 'warning'); return; }
    let landed = 0;
    daw().apply((s) => {
      const next = nudgeClipPitch(s, range, semitones);
      for (const trackId of range.trackIds) {
        const track = findTrack(next, trackId);
        if (!track) continue;
        for (const c of trackClips(track)) {
          if (c.kind === 'audio' && overlapsSelection(c, range)) landed = clipPitch(c);
        }
      }
      return next;
    });
    notify(`클립 피치 ${describePitch(landed)}`);
  };

  const needSelection = (): TimeSelection | null => {
    const sel = currentSelection(daw());
    if (!hasRange(sel)) { notify('편집할 구간을 먼저 선택하세요', 'warning'); return null; }
    return sel;
  };

  /**
   * Move the selection by one nudge.
   *
   * The distance is resolved at the selection START, so inside a ritardando
   * one press is one grid line of the bar being edited rather than of the
   * tempo the song opened at.  The toast says the resolved time because the
   * chosen unit may be musical: "+125ms 넛지" is checkable against the ruler,
   * "+1/16 넛지" is not.
   */
  const nudgeBy = (direction: 1 | -1): void => {
    const sel = needSelection();
    if (!sel) return;
    const state = daw();
    const ctx = nudgeContext(sel.startSec);
    const amount = nudgeAmountSec(state.nudge, ctx);
    if (amount === null) {
      notify(nudgeProblem(state.nudge, ctx) ?? '넛지 거리를 알 수 없습니다', 'warning');
      return;
    }
    state.apply((s) => nudgeSelection(s, sel, direction * amount));
    notify(`${direction > 0 ? '+' : '−'}${formatNudgeAmount(amount)} 넛지`);
  };

  const tab = (direction: 1 | -1): void => {
    const state = daw();
    const tracks = targetTrackIds();
    const scope = tracks.length > 0
      ? tracks
      : state.session.tracks.filter((t) => t.kind === 'audio').map((t) => t.id);
    const points = editPoints(state.session, scope, state.tabToTransient, marks);
    const result = direction === 1
      ? tabForward(points, state.playheadSec, sessionEndSec(state.session))
      : tabBackward(points, state.playheadSec);
    state.seek(result.timeSec);
    // Tabbing with a range selected extends it, like the real thing.
    if (hasRange(state.selection)) {
      state.setSelection(direction === 1
        ? { ...state.selection, endSec: result.timeSec }
        : { ...state.selection, startSec: result.timeSec });
    }
  };

  return {
    'daw.open': () => { openWorkspace(); },

    'daw.toggleWindow': () => {
      daw().toggleWindow();
      notify(`${daw().window === 'edit' ? 'Edit' : 'Mix'} 윈도우`);
    },

    'daw.tabNext': () => tab(1),
    'daw.tabPrev': () => tab(-1),

    'daw.toggleTabToTransient': () => {
      daw().toggleTabToTransient();
      notify(`Tab to Transient ${daw().tabToTransient ? 'ON' : 'OFF'}`);
    },

    'daw.separate': () => {
      const state = daw();
      const tracks = targetTrackIds();
      if (tracks.length === 0) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      const at = snapToGrid(state.playheadSec);
      state.apply((s) => separateAt(s, tracks, at));
      notify('클립을 분리했습니다');
    },

    'daw.heal': () => {
      const sel = needSelection();
      if (!sel) return;
      daw().apply((s) => healSeparation(s, sel));
      notify('분리를 복구했습니다');
    },

    'daw.trimToSelection': () => {
      const sel = needSelection();
      if (!sel) return;
      daw().apply((s) => trimToSelection(s, sel));
      notify('선택 구간으로 트림했습니다');
    },

    'daw.clearRange': () => {
      // Delete means "get rid of what is selected", and with the Key Editor
      // open what is selected is notes.
      //
      // This chord only ever reached `clearRange`, which wants a TIMELINE
      // range.  In the Key Editor there is none, so `needSelection()` handed
      // back null and the command returned without a word — the one gesture
      // every editor in the world shares did nothing and did not say why.
      // Meanwhile `deleteNotes` had sat in midi-edit.ts since it was written
      // with no caller at all: the verb existed, the route to it did not.
      //
      // Only an EXPLICIT selection counts.  `midiContext` helpfully falls
      // back to every note in the part when nothing is picked, which is right
      // for quantize and catastrophic here — one keypress would empty the
      // part.  So the store is asked directly, and an empty selection falls
      // through to the timeline meaning rather than guessing.
      const editor = useMidiEditorStore.getState();
      if (editor.open && editor.selectedNoteIds.length > 0) {
        const context = midiContext();
        if (!context) return;
        const doomed = new Set(editor.selectedNoteIds);
        writeNotes(context.trackId, context.clipId, deleteNotes(context.notes, doomed));
        editor.setSelection([]);
        notify(`노트 ${doomed.size}개 삭제`);
        return;
      }

      const sel = needSelection();
      if (!sel) return;
      const ripple = daw().editMode === 'shuffle';
      daw().apply((s) => clearRange(s, sel, ripple));
      notify(ripple ? '구간 삭제 (뒤 클립 당김)' : '구간 삭제');
    },

    'daw.consolidate': async () => {
      const sel = needSelection();
      if (!sel) return;
      const trackId = sel.trackIds[0];
      if (!trackId) return;
      notify('컨솔리데이트 렌더링 중…');
      try {
        const next = await consolidateSelection(daw().session, trackId, sel);
        daw().apply(() => next);
        notify('컨솔리데이트 완료', 'success');
      } catch (err) {
        notify(`컨솔리데이트 실패: ${(err as Error).message}`, 'error');
      }
    },

    'daw.bounceSelection': async () => {
      const sel = needSelection();
      if (!sel) return;
      const spans = consolidationSpans(daw().session, sel);
      if (spans.length === 0) { notify('선택 안에 오디오 클립이 없습니다', 'warning'); return; }
      notify(`바운스 렌더링 중… (${describeOutcome(outcomeOf(spans))})`);
      try {
        const result = await bounceSelection(daw().session, sel);
        daw().apply(() => result.session);
        notify(`바운스 완료 — ${describeOutcome(result.outcome)}`, 'success');
      } catch (err) {
        notify(`바운스 실패: ${(err as Error).message}`, 'error');
      }
    },

    'daw.clipGainUp':   () => {
      const sel = selectionOrPlayhead(daw());
      const range = hasRange(sel) ? sel : clipRangeAtPlayhead(daw());
      if (!range) { notify('클립 위에 커서를 두세요', 'warning'); return; }
      daw().apply((s) => nudgeClipGain(s, range, CLIP_GAIN_STEP_DB));
      notify(`클립 게인 +${CLIP_GAIN_STEP_DB} dB`);
    },

    'daw.clipGainDown': () => {
      const sel = selectionOrPlayhead(daw());
      const range = hasRange(sel) ? sel : clipRangeAtPlayhead(daw());
      if (!range) { notify('클립 위에 커서를 두세요', 'warning'); return; }
      daw().apply((s) => nudgeClipGain(s, range, -CLIP_GAIN_STEP_DB));
      notify(`클립 게인 −${CLIP_GAIN_STEP_DB} dB`);
    },

    /**
     * Frame the selection, or the whole session when there is none.
     *
     * Both DAWs have this on one key because it is the gesture you make
     * between every other gesture — the zoom you set to do one edit is never
     * the zoom for the next one.
     */
    /**
     * Make an edit group from the selected tracks.
     *
     * Named by what is in it, not "Group 1": a session with three of those
     * is a session where nobody remembers which is the drums.
     */
    /**
     * Open audio quantize on the selection.
     *
     * A separate verb from Auto-Warp rather than a replacement for it.  They
     * answer different questions: Auto-Warp asks "what tempo is this loop and
     * put it on the grid", quantize asks "this take is at the session's tempo
     * and some hits are late".  Collapsing them would mean estimating a tempo
     * for material whose tempo is already known.
     */
    /** Hide the selected tracks from the arrange window — they still play. */
    'daw.hideTracks': () => {
      const state = daw();
      const ids = currentSelection(state).trackIds.length > 0
        ? currentSelection(state).trackIds : targetTrackIds();
      const hideable = ids.filter((id) => findTrack(state.session, id)?.kind !== 'master');
      if (hideable.length === 0) { notify('숨길 트랙을 고르세요', 'warning'); return; }
      state.apply((s) => setTracksHidden(s, hideable, true));
      notify(`${hideable.length}개 트랙 숨김 — 소리는 그대로 납니다 (${chordNow('daw.showAllTracks') ?? ''} 로 복구)`);
    },

    'daw.showAllTracks': () => {
      const state = daw();
      const count = hiddenCount(state.session);
      if (count === 0) { notify('숨겨진 트랙이 없습니다'); return; }
      state.apply((s) => showAllTracks(s));
      notify(`${count}개 트랙 다시 표시`);
    },

    'daw.copyChannel': () => {
      const state = daw();
      const trackId = targetTrackIds()[0] ?? state.focusedTrackId;
      if (!trackId) { notify('트랙을 먼저 고르세요', 'warning'); return; }
      const settings = channelSettings(state.session, trackId);
      if (!settings) return;
      state.setChannelClipboard(settings);
      notify(`채널 복사 — ${describeChannel(settings)}`);
    },

    /**
     * Paste onto every selected track, not just one.
     *
     * The reason to copy a channel is almost always that several channels
     * need it, and pasting one at a time is the work the command exists to
     * remove.
     */
    'daw.pasteChannel': () => {
      const state = daw();
      const settings = state.channelClipboard;
      if (!settings) { notify(`복사한 채널이 없습니다 — 먼저 ${chordNow('daw.copyChannel') ?? '채널 설정 복사'}`, 'warning'); return; }
      const ids = currentSelection(state).trackIds.length > 0
        ? currentSelection(state).trackIds : targetTrackIds();
      const targets = ids.filter((id) => findTrack(state.session, id)?.kind !== 'master');
      if (targets.length === 0) { notify('붙여넣을 트랙을 고르세요', 'warning'); return; }
      state.apply((s) => {
        let out = s;
        for (const id of targets) out = pasteChannelSettings(out, id, settings);
        return out;
      });
      notify(`${targets.length}개 채널에 붙여넣기 — ${describeChannel(settings)}`, 'success');
    },

    /**
     * Remember which track a match should copy the tone of.
     *
     * Two commands rather than one because a match needs two tracks and a
     * single selection only names one — the same shape as copy/paste channel
     * above, so the gesture is already learned.
     */
    'daw.matchPickModel': () => {
      const state = daw();
      const trackId = targetTrackIds()[0] ?? state.focusedTrackId;
      if (!trackId) { notify('트랙을 먼저 고르세요', 'warning'); return; }
      const track = findTrack(state.session, trackId);
      if (!track) return;
      if (trackClips(track).length === 0) {
        notify(`${track.name} 에는 잴 오디오가 없습니다`, 'warning');
        return;
      }
      state.setMatchModelTrackId(trackId);
      notify(`매치 기준 — ${track.name}`);
    },

    'daw.matchToModel': async () => {
      const state = daw();
      const modelId = state.matchModelTrackId;
      if (!modelId) {
        notify(`기준 트랙이 없습니다 — 먼저 ${chordNow('daw.matchPickModel') ?? '매치 기준 트랙 지정'}`, 'warning');
        return;
      }
      const model = findTrack(state.session, modelId);
      if (!model) {
        state.setMatchModelTrackId(null);
        notify('기준 트랙이 사라졌습니다 — 다시 지정하세요', 'warning');
        return;
      }
      const targetId = targetTrackIds()[0] ?? state.focusedTrackId;
      if (!targetId) { notify('맞출 트랙을 고르세요', 'warning'); return; }
      const target = findTrack(state.session, targetId);
      if (!target) return;
      notify(`${model.name} 과 ${target.name} 를 재는 중…`);
      const outcome = await matchTrackToTrack(state.session, modelId, targetId);
      if (!outcome.ok) { notify(outcome.reason, 'error'); return; }
      state.apply(() => outcome.session);
      notify(
        `${target.name} → ${model.name} 음색에 맞춤 — ${slotLetter(outcome.slot)} 슬롯`
        + `${outcome.replaced ? ' 재측정' : ''}, 최대 ${outcome.peakDb.toFixed(1)} dB`,
        'success',
      );
    },

    'daw.quantizeAudio': () => {
      const state = daw();
      const sel = currentSelection(state);
      if (hasRange(sel) && sel.trackIds.length > 0) { state.setQuantizeTarget(sel); return; }
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('클립을 선택하거나 오디오 클립 위에 커서를 두세요', 'warning'); return; }
      const clip = findClip(state.session, target.trackId, target.clipId);
      if (!clip) return;
      state.setQuantizeTarget({
        startSec: clip.startSec,
        endSec: clip.startSec + clip.durationSec,
        trackIds: [target.trackId],
      });
    },

    'daw.createEditGroup': () => {
      const state = daw();
      const sel = currentSelection(state);
      const ids = sel.trackIds.length > 1 ? sel.trackIds : targetTrackIds();
      const members = ids.filter((id) => {
        const t = findTrack(state.session, id);
        return t !== undefined && t.kind !== 'master';
      });
      if (members.length < 2) { notify('트랙을 두 개 이상 선택하세요', 'warning'); return; }
      const first = findTrack(state.session, members[0]!);
      const name = `${first?.name ?? '그룹'} 외 ${members.length - 1}`;
      const symbol = String.fromCharCode(97 + (state.session.groups.length % 26));
      let made = '';
      state.apply((s) => {
        const group = { ...createGroup(name, symbol, members), linkEdit: true };
        made = describeGroup(group);
        return addGroup(s, group);
      });
      notify(`편집 그룹 — ${made}`, 'success');
    },

    /**
     * Drop the edit groups the selected tracks are in.
     *
     * The mixer half goes with it.  A group is one thing in the session file
     * and pretending it is two — an edit group and a fader group at the same
     * ids — is a distinction nobody asked for.
     */
    'daw.dissolveEditGroup': () => {
      const state = daw();
      const ids = currentSelection(state).trackIds.length > 0
        ? currentSelection(state).trackIds
        : targetTrackIds();
      const groups = new Set<string>();
      for (const id of ids) for (const g of editGroupsOf(state.session, id)) groups.add(g.id);
      if (groups.size === 0) { notify('선택한 트랙에 편집 그룹이 없습니다', 'warning'); return; }
      state.apply((s) => {
        let out = s;
        for (const id of groups) out = removeGroup(out, id);
        return out;
      });
      notify(`편집 그룹 ${groups.size}개 해제`);
    },

    /**
     * Suspend every group, or bring them all back.
     *
     * Pro Tools' escape hatch, and the reason groups are usable at all: the
     * one edit you need to make on a single member should not cost you the
     * group you spent the session building.
     */
    'daw.toggleGroupsEnabled': () => {
      const state = daw();
      const any = state.session.groups.some((g) => g.enabled);
      state.apply((s) => ({
        ...s,
        groups: s.groups.map((g) => ({ ...g, enabled: !any })),
      }));
      notify(any ? '그룹 일시 정지 — 개별 편집' : '그룹 다시 켬');
    },

    'daw.zoomToSelection': () => {
      const state = daw();
      const sel = currentSelection(state);
      const range = hasRange(sel)
        ? { startSec: sel.startSec, endSec: sel.endSec }
        : { startSec: 0, endSec: sessionEndSec(state.session) };
      const view = fitRange(range.startSec, range.endSec, state.laneWidthPx);
      if (!view) { notify('맞출 구간이 없습니다', 'warning'); return; }
      state.setPxPerSec(view.pxPerSec);
      state.setScrollSec(view.scrollSec);
      notify(hasRange(sel) ? '선택 구간에 맞춤' : '세션 전체에 맞춤');
    },

    'daw.toggleFollowPlayhead': () => {
      const state = daw();
      const next = !state.followPlayhead;
      state.setFollowPlayhead(next);
      notify(next ? '재생헤드 따라가기 켬' : '재생헤드 따라가기 끔');
    },

    /**
     * Play from where the selection starts.
     *
     * Space is left alone.  It plays from the play head in both DAWs and in
     * every muscle memory built on them; quietly redefining it would be the
     * kind of "improvement" that makes an app feel unpredictable.
     */
    'daw.playFromSelection': () => {
      const state = daw();
      const sel = currentSelection(state);
      const from = hasRange(sel) ? sel.startSec : state.playheadSec;
      state.seek(from);
      if (!state.isPlaying) state.togglePlay();
    },

    'daw.duplicateTrack': () => {
      const state = daw();
      const trackId = targetTrackIds()[0] ?? state.focusedTrackId;
      if (!trackId) { notify('트랙을 먼저 고르세요', 'warning'); return; }
      const source = findTrack(state.session, trackId);
      if (!source) return;
      let name = source.name;
      state.apply((s) => {
        const next = duplicateTrack(s, trackId);
        const made = next.tracks.find((t) => !s.tracks.some((o) => o.id === t.id));
        if (made) name = made.name;
        return next;
      });
      notify(`트랙 복제 — ${name}`, 'success');
    },

    'daw.cycleRulerFormat': () => {
      const state = daw();
      const at = TIME_FORMATS.indexOf(state.rulerFormat);
      const next = TIME_FORMATS[(at + 1) % TIME_FORMATS.length] ?? 'barsBeats';
      state.setRulerFormat(next);
      notify(`눈금자 — ${formatLabel(next)}`);
    },

    'daw.clipPitchUp':   () => clipPitchBy(1),
    'daw.clipPitchDown': () => clipPitchBy(-1),
    'daw.clipPitchReset': () => {
      const sel = selectionOrPlayhead(daw());
      const range = hasRange(sel) ? sel : clipRangeAtPlayhead(daw());
      if (!range) { notify('클립 위에 커서를 두세요', 'warning'); return; }
      daw().apply((s) => resetClipPitch(s, range));
      notify('클립 피치 원음');
    },

    'daw.nudgeForward': () => nudgeBy(1),
    'daw.nudgeBack': () => nudgeBy(-1),

    'daw.fadeIn': () => {
      const state = daw();
      const tracks = targetTrackIds();
      state.apply((s) => fadeToCursor(s, tracks, state.playheadSec, 'in'));
      notify('커서까지 페이드 인');
    },

    'daw.fadeOut': () => {
      const state = daw();
      const tracks = targetTrackIds();
      state.apply((s) => fadeToCursor(s, tracks, state.playheadSec, 'out'));
      notify('커서부터 페이드 아웃');
    },

    'daw.crossfade': () => {
      const state = daw();
      const sel = currentSelection(state);
      const length = hasRange(sel) ? sel.endSec - sel.startSec : 0.02;
      const at = hasRange(sel) ? (sel.startSec + sel.endSec) / 2 : state.playheadSec;
      state.apply((s) => crossfadeAt(s, targetTrackIds(), at, length));
      notify(`크로스페이드 ${(length * 1000).toFixed(0)} ms`);
    },

    'daw.newTrack': () => {
      // The same action the toolbar button runs — it used to be a second copy
      // of the body, which is how the two drifted on where the track lands.
      daw().addTrackHere('audio');
      notify('트랙을 추가했습니다');
    },

    'daw.playlistNext': () => cyclePlaylistOn(daw(), 1, notify),
    'daw.playlistPrev': () => cyclePlaylistOn(daw(), -1, notify),

    'daw.compSelection': () => {
      const state = daw();
      const sel = needSelection();
      if (!sel) return;
      const trackId = sel.trackIds[0];
      const track = trackId ? findTrack(state.session, trackId) : undefined;
      if (!track) return;
      // Comp from the lane just below the active one — the usual workflow is
      // stepping through alternates and grabbing the good bits.
      const index = track.playlists.findIndex((p) => p.id === track.activePlaylistId);
      const source = track.playlists[(index + 1) % track.playlists.length];
      if (!source || source.id === track.activePlaylistId) {
        notify('가져올 다른 테이크가 없습니다', 'warning');
        return;
      }
      state.apply((s) => compRange(s, track.id, source.id, sel));
      notify(`${source.name} 구간을 메인에 반영했습니다`, 'success');
    },

    // Takes.  Cycling and comping were the only two of these the app could
    // reach; adding a lane, duplicating one and committing the comp were
    // written and tested and had no caller at all, so a comp could be built
    // and never finished.
    'daw.takeAdd': () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      if (!trackId) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      state.apply((s) => addPlaylist(s, trackId));
      const track = findTrack(daw().session, trackId);
      notify(`새 테이크: ${activeTakeName(track)}`, 'success');
    },

    'daw.takeDuplicate': () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      if (!trackId) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      state.apply((s) => duplicatePlaylist(s, trackId));
      const track = findTrack(daw().session, trackId);
      notify(`복제한 테이크: ${activeTakeName(track)}`, 'success');
    },

    'daw.takeFlatten': () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      if (!trackId) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      const track = findTrack(state.session, trackId);
      if (!track) return;
      const dropped = track.playlists.length - 1;
      if (dropped <= 0) { notify('버릴 다른 테이크가 없습니다', 'warning'); return; }
      state.apply((s) => flattenComp(s, trackId));
      notify(`${activeTakeName(track)}만 남기고 ${dropped}개 테이크를 버렸습니다`, 'success');
    },

    'daw.freeze': async () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      if (!trackId) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      const track = findTrack(state.session, trackId);
      if (!track) return;
      if (track.frozen) {
        state.apply((s) => unfreezeTrack(s, trackId));
        notify('프리즈 해제');
        return;
      }
      state.setBusy('프리즈 렌더링 중…');
      try {
        const result = await freezeTrack(state.session, trackId);
        state.apply(() => result.session);
        notify(`${track.name} 프리즈 완료`, 'success');
      } catch (err) {
        notify(`프리즈 실패: ${(err as Error).message}`, 'error');
      } finally { daw().setBusy(null); }
    },

    'daw.commit': async () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      if (!trackId) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      state.setBusy('커밋 렌더링 중…');
      try {
        const next = await commitTrack(state.session, trackId);
        state.apply(() => next);
        // What it did, not that it did something: a commit renders the
        // inserts into the audio and that is the part worth saying.
        notify('커밋 완료 — 인서트를 오디오에 렌더링했습니다', 'success');
      } catch (err) {
        notify(`커밋 실패: ${(err as Error).message}`, 'error');
      } finally { daw().setBusy(null); }
    },

    'daw.bounce': async () => {
      const state = daw();
      if (sessionEndSec(state.session) <= 0) { notify('바운스할 오디오가 없습니다', 'warning'); return; }
      const sel = state.selection;
      // The chrome label, not a toast: a render takes long enough that the
      // toast is gone before it finishes, and the button beside this key was
      // already using the label.  One surface for both doorways.
      state.setBusy('바운스 렌더링 중…');
      try {
        const range = sel.endSec > sel.startSec
          ? { startSec: sel.startSec, endSec: sel.endSec }
          : undefined;
        const dest = await bounceSession(state.session, range);
        // Named, not just "done" — the folder is the person's choice and the
        // file name is how they find it again.
        notify(dest ? `바운스 완료 — ${dest.split(/[\\/]/).pop()}` : '바운스를 취소했습니다',
          dest ? 'success' : 'info');
      } catch (err) {
        notify(`바운스 실패: ${(err as Error).message}`, 'error');
      } finally { daw().setBusy(null); }
    },

    'daw.sendToMastering': async () => {
      const state = daw();
      const audio = useAudioStore.getState();
      // Asked before the render, not after: every reason this could fail is
      // knowable now, and spending ten seconds to report one of them reads as
      // a broken button rather than a careful one.
      const problem = handoffProblem(state.session, {
        queued: audio.queue.length,
        replacesExisting: audio.hasReplaceableRow(state.session.id),
      });
      if (problem) { notify(problem, 'warning'); return; }

      state.setBusy('믹스를 렌더링하는 중…');
      try {
        const path = await stageForMastering(state.session);
        // The same staging the toolbar button does.  This used to append, so
        // the shortcut quietly grew the list one row per press while the
        // button next to it replaced — two ways to do one thing, disagreeing.
        const staged = useAudioStore.getState().stageSessionInQueue(state.session.id, path);
        if (staged.outcome === 'full') {
          // Checked above, so getting here means something else filled the
          // queue in the seconds the render took.  Rare, and worth saying out
          // loud rather than leaving the person looking at a list their mix is
          // not in — and the render it produced has nowhere to go.
          void invoke('daw:discard-staged', { path }).catch(() => undefined);
          notify('대기열에 넣지 못했습니다 — 홈에서 자리를 만든 뒤 다시 보내세요', 'error');
          return;
        }
        if (staged.replacedPath) {
          void invoke('daw:discard-staged', { path: staged.replacedPath }).catch(() => undefined);
        }
        useAppStore.getState().setPage('home');
        notify(stageMessage(handoffFileName(state.session.name), staged.outcome, staged.queued), 'success');
      } catch (err) {
        notify(`마스터링으로 보내지 못했습니다: ${(err as Error).message}`, 'error');
      } finally { daw().setBusy(null); }
    },

    'daw.exportStems': async () => {
      const state = daw();
      const plan = planStems(state.session);
      if (plan.items.length === 0) {
        notify('내보낼 스템이 없습니다 — 들리는 오디오 트랙이 없습니다', 'warning');
        return;
      }
      notify(`${describePlan(plan)} — 폴더를 선택하세요`);
      // Per-stem progress on the label.  It used to be a toast per stem, and
      // the notifier has ONE slot: twelve stems meant eleven messages cut
      // short and no way to read any of them.
      state.setBusy('스템 렌더링 준비 중…');
      try {
        const result = await exportStems(state.session, {}, (p) => {
          daw().setBusy(`스템 ${p.index}/${p.total} — ${p.trackName}`);
        });
        if (!result.directory) { notify('스템 내보내기를 취소했습니다', 'info'); return; }
        for (const w of result.warnings) notify(w, 'warning');
        // Skipped tracks are named, not counted: "3 skipped" sends you hunting.
        for (const s of result.skipped) notify(`${s.trackName} 제외 — ${s.reason}`, 'info');
        notify(`스템 ${result.written.length}개 저장 — ${result.directory}`, 'success');
      } catch (err) {
        notify(`스템 내보내기 실패: ${(err as Error).message}`, 'error');
      } finally { daw().setBusy(null); }
    },

    'daw.importAudio': () => importAtPlayhead(deps),

    // ── The chrome row's far end ────────────────────────────────────────
    //
    // These six are the toolbar's own buttons, and they live HERE rather than
    // in DawPage because the page was the only doorway: the row they sit in
    // scrolls past the right edge of a 1520 px window, so a user without a
    // horizontal scroll had no way to run them.  The buttons now call these
    // by id through `runCommand`, which is the whole point of that module —
    // one command, three doorways (key, menu, button).  A second copy in the
    // page is what `daw.importSession` and its button already drifted into:
    // the page reports the import's warnings and the command drops them.

    'daw.importMidi': async () => {
      // The MIDI picker, not the audio one — the audio filter hid every .mid.
      const paths = await invoke('file:open-dialog-midi') as string[] | null;
      const first = paths?.[0];
      if (!first) return;
      daw().setBusy('MIDI 읽는 중…');
      try {
        // At 0, not at the play head: a MIDI file carries its own timeline and
        // dropping it at the cursor silently shifts every bar in it.
        const report = await importIntoSession([], [first], 0);
        if (report.midiParts === 0) { notify('노트가 있는 트랙이 없습니다', 'warning'); return; }
        if (report.firstMidiPart) {
          useMidiEditorStore.getState().openPart(report.firstMidiPart);
          daw().setWindow('midi');
        }
        notify(describeImport(report), 'success');
      } catch (err) {
        notify(`MIDI 가져오기 실패: ${(err as Error).message}`, 'error');
      } finally { daw().setBusy(null); }
    },

    'daw.importAaf': async () => {
      const loaded = await invoke('daw:aaf-open') as { path: string; bytes: number[] } | null;
      if (!loaded) return;
      try {
        const result = importAaf(Uint8Array.from(loaded.bytes));
        daw().loadSession(result.session);
        for (const problem of result.problems.slice(0, 5)) notify(problem, 'warning');
        if (result.problems.length > 5) {
          notify(`… 그리고 ${result.problems.length - 5}가지 더`, 'warning');
        }
        notify(`${result.summary} · 미디어는 다시 연결해야 합니다`, 'success');
      } catch (err) {
        notify(describeFailure(err), 'error');
      }
    },

    'daw.exportAaf': async () => {
      const current = daw().session;
      try {
        const result = exportAaf(current);
        for (const problem of result.problems.slice(0, 5)) notify(problem, 'warning');
        if (result.problems.length > 5) {
          notify(`… 그리고 ${result.problems.length - 5}가지 더`, 'warning');
        }
        const dest = await invoke('daw:aaf-save', {
          name: current.name, bytes: Array.from(result.bytes),
        }) as string | null;
        if (!dest) { notify('AAF 내보내기를 취소했습니다', 'info'); return; }
        notify(`AAF 저장 — ${result.summary}`, 'success');
      } catch (err) {
        notify(describeFailure(err), 'error');
      }
    },

    'daw.templates': () => {
      const state = daw();
      state.setTemplatesOpen(!state.templatesOpen);
    },

    'daw.addAux': () => { daw().addTrackHere('aux'); },
    'daw.addVca': () => { daw().addTrackHere('vca'); },

    'daw.importSession': async () => {
      const loaded = await invoke('session:load') as { path: string; data: string } | null;
      if (!loaded) return;
      const parsed = deserializeDawSession(loaded.data);
      if (!parsed.ok) { notify(parsed.error, 'error'); return; }
      const result = importSessionData(daw().session, parsed.session, {
        includeAlternatePlaylists: true, includeAutomation: true,
      });
      daw().apply(() => result.session);
      notify(`${result.importedTrackIds.length}개 트랙을 가져왔습니다`, 'success');
      // The button beside this reported these and the key did not, so the same
      // import told two different stories depending on how it was started.
      for (const warning of result.warnings) notify(warning, 'warning');
      // And the file's OWN notes, which are a different list: `result` says
      // what the import did to this session, `parsed` says what reading the
      // file did to the file.  Only the first was ever reported, so a track
      // that arrived repaired arrived silently.
      for (const warning of parsed.warnings) notify(warning, 'warning');
    },

    'daw.zoomIn':  () => { daw().setPxPerSec(daw().pxPerSec * 1.5); },
    'daw.zoomOut': () => { daw().setPxPerSec(daw().pxPerSec / 1.5); },

    // ── Key Editor ────────────────────────────────────────────────────────
    'daw.quantize': () => {
      const context = midiContext();
      if (!context) return;
      const editor = useMidiEditorStore.getState();
      const gridBeat = currentGridBeat();
      writeNotes(context.trackId, context.clipId,
        quantizeNotes(context.notes, context.ids, { ...editor.quantize, gridBeat }));
      notify(`퀀타이즈 (강도 ${editor.quantize.strengthPercent ?? 100}%)`);
    },

    'daw.humanize': () => {
      const context = midiContext();
      if (!context) return;
      const editor = useMidiEditorStore.getState();
      writeNotes(context.trackId, context.clipId, humanizeNotes(context.notes, context.ids, {
        // Humanize is a millisecond feel, so it crosses into beats here.
        timingBeat: secToBeatsAt(context.clock, editor.humanizeTimingMs / 1000),
        velocity: editor.humanizeVelocity,
        gridBeat: currentGridBeat(),
        seed: editor.humanizeSeed,
      }));
      notify('휴머나이즈 (시드 고정)');
    },

    'daw.selectAllNotes': () => {
      const context = midiContext();
      if (!context) return;
      useMidiEditorStore.getState().setSelection(context.notes.map((n) => n.id));
      notify(`${context.notes.length}개 노트 선택`);
    },

    'daw.legatoNotes': () => {
      const context = midiContext();
      if (!context) return;
      const editor = useMidiEditorStore.getState();
      writeNotes(context.trackId, context.clipId,
        applyLegato(context.notes, context.ids, editor.overlapMs / 1000));
      notify('레가토');
    },

    'daw.transposeUp':   () => transposeBy(1),
    'daw.transposeDown': () => transposeBy(-1),
    'daw.octaveUp':      () => transposeBy(12),
    'daw.octaveDown':    () => transposeBy(-12),

    'daw.velocityUp': () => {
      const context = midiContext();
      if (!context) return;
      writeNotes(context.trackId, context.clipId, nudgeVelocity(context.notes, context.ids, 5 / 127));
      notify('벨로시티 +5');
    },
    'daw.velocityDown': () => {
      const context = midiContext();
      if (!context) return;
      writeNotes(context.trackId, context.clipId, nudgeVelocity(context.notes, context.ids, -5 / 127));
      notify('벨로시티 −5');
    },

    // ── Clipboard ─────────────────────────────────────────────────────────
    // Copy and cut read the time selection; paste lands at the PLAYHEAD, on
    // the tracks the selection names (or the focused one).  That split is what
    // makes "copy this bar, move there, paste" work without a second gesture
    // to say where.

    'daw.copy': () => {
      const state = daw();
      const board = copyRange(state.session, state.selection);
      if (!board) { notify('구간을 먼저 선택하세요 (2번 툴)', 'warning'); return; }
      state.setClipboard(board);
      notify(`복사했습니다 — ${describeClipboard(board)}`);
    },

    'daw.cut': () => cutInto(daw(), false, notify),
    'daw.cutRipple': () => cutInto(daw(), true, notify),

    'daw.paste': () => pasteInto(daw(), 'overwrite', notify),
    'daw.pasteInsert': () => pasteInto(daw(), 'insert', notify),

    /**
     * Open a gap as long as the selection.
     *
     * The selection is the LENGTH, not the place — the gap opens at the
     * playhead.  Asking for a length in a dialog when the user has just drawn
     * one on the timeline would be asking twice.
     */
    'daw.insertSilence': () => {
      const state = daw();
      const length = selectionLength(state.selection);
      if (length <= 0) { notify('넣을 길이만큼 구간을 선택하세요', 'warning'); return; }
      const tracks = state.selection.trackIds.length > 0
        ? state.selection.trackIds : targetTrackIds();
      if (tracks.length === 0) { notify('트랙을 먼저 고르세요', 'warning'); return; }
      state.apply((s) => insertSilence(s, tracks, state.playheadSec, length));
      notify(`${length.toFixed(1)}초를 넣었습니다 — 뒤의 모든 것이 밀렸습니다`);
    },

    /**
     * Move the selection's edges to the nearest zero crossing.
     *
     * Needs the decoded audio, so it refuses when the file has not been read
     * yet rather than silently doing nothing — "I pressed it and the edit
     * still clicks" is the worst outcome for a command whose whole job is
     * invisible.
     */
    'daw.snapZeroCross': () => {
      const state = daw();
      const sel = state.selection;
      if (sel.endSec - sel.startSec <= 0) { notify('구간을 먼저 선택하세요', 'warning'); return; }
      const source = firstAudioUnder(state, sel);
      if (!source) { notify('구간 안에 오디오 클립이 없습니다', 'warning'); return; }
      const cached = getCached(source.clip.fileId);
      if (!cached) { notify('오디오가 아직 읽히지 않았습니다 — 잠시 후 다시 시도하세요', 'warning'); return; }

      const mono = monoSum(cached.buffer);
      const rate = cached.buffer.sampleRate;
      // Selection time → file time, snap there, and back again.
      const toFile = (t: number): number => t - source.clip.startSec + source.clip.offsetSec;
      const fromFile = (t: number): number => t + source.clip.startSec - source.clip.offsetSec;
      const startSec = fromFile(snapSecToZero(mono, toFile(sel.startSec), rate));
      const endSec = fromFile(snapSecToZero(mono, toFile(sel.endSec), rate));
      if (endSec - startSec <= 0) { notify('영교차를 찾지 못했습니다', 'warning'); return; }

      state.setSelection({ ...sel, startSec, endSec });
      const moved = Math.abs(snapDistanceMs(sel.startSec, startSec))
        + Math.abs(snapDistanceMs(sel.endSec, endSec));
      notify(moved < 0.001
        ? '이미 영교차에 있습니다'
        : `영교차로 옮겼습니다 — 합계 ${moved.toFixed(2)} ms`);
    },

    /**
     * Open Detect Silence on the selection.
     *
     * It used to cut immediately, on four numbers nobody could reach.  Both
     * halves were wrong for this job: a threshold that suits a close vocal
     * shreds a room mic, and a strip is destructive enough that "show me how
     * much that takes out" is the first thing anyone asks.  The dialog
     * answers both before anything is cut.
     *
     * The selection, not the clip under the play head — the routine this
     * belongs to is "clean the take, then bounce it", and one clip at a time
     * is the hand editing the command replaces.  With no range selected it
     * still falls back to the clip under the cursor, so the old gesture keeps
     * working.
     */
    /**
     * Align every other selected track to the topmost one.
     *
     * The guide is the top row on purpose: a lead sits above its doubles in
     * every session anyone has ever built, and a rule you can see beats a
     * dialog asking which of two identical-looking takes is the reference.
     *
     * Clips are paired by overlap.  A double that runs under two phrases of
     * the lead is aligned to the phrase it actually sits on, not to whichever
     * one happens to be first in the list.
     */
    'daw.alignToGuide': () => {
      const state = daw();
      const sel = currentSelection(state);
      const order = visibleTracks(state.session).map((t) => t.id);
      const rows = order.filter((id) => sel.trackIds.includes(id));
      if (rows.length < 2) {
        notify('가이드 트랙과 맞출 트랙을 함께 선택하세요 — 맨 위가 가이드입니다', 'warning');
        return;
      }
      const guideTrack = findTrack(state.session, rows[0]!);
      if (!guideTrack) return;
      const guideClips = trackClips(guideTrack).filter(
        (c) => c.kind === 'audio' && overlapsSelection(c, sel));
      if (guideClips.length === 0) { notify('가이드 트랙에 오디오가 없습니다', 'warning'); return; }

      let done = 0;
      let failed = 0;
      let last = '';
      let firstError = '';
      let next = state.session;
      for (const trackId of rows.slice(1)) {
        const track = findTrack(next, trackId);
        if (!track) continue;
        for (const clip of trackClips(track)) {
          if (clip.kind !== 'audio' || !overlapsSelection(clip, sel)) continue;
          const guide = guideClips.find(
            (g) => g.startSec < clip.startSec + clip.durationSec && g.startSec + g.durationSec > clip.startSec);
          if (!guide) continue;
          try {
            const result = alignClipToGuide(
              next,
              { trackId: guideTrack.id, clipId: guide.id },
              { trackId, clipId: clip.id },
            );
            next = result.session;
            last = describeAlign(result);
            done += 1;
          } catch (err) {
            failed += 1;
            if (!firstError) firstError = (err as Error).message;
          }
        }
      }
      if (done === 0) { notify(`정렬 실패: ${firstError || '맞출 클립을 찾지 못했습니다'}`, 'error'); return; }
      state.apply(() => next);
      notify(
        `${done}개 클립 정렬 — ${last}${failed > 0 ? ` · ${failed}개 실패 (${firstError})` : ''}`,
        'success',
      );
    },

    'daw.stripSilence': () => {
      const state = daw();
      const sel = currentSelection(state);
      if (hasRange(sel) && sel.trackIds.length > 0) { state.setStripTarget(sel); return; }

      const target = audioClipAtPlayhead(state);
      if (!target) { notify('클립을 선택하거나 오디오 클립 위에 커서를 두세요', 'warning'); return; }
      const clip = findClip(state.session, target.trackId, target.clipId);
      if (!clip) return;
      state.setStripTarget({
        startSec: clip.startSec,
        endSec: clip.startSec + clip.durationSec,
        trackIds: [target.trackId],
      });
    },

    // ── Track header ──────────────────────────────────────────────────────

    /**
     * Store the play head — or the selection, when there is one — in a slot.
     *
     * A selection is stored WITH its tracks, so recalling it puts you back on
     * the same three tracks in the same eight bars.  Storing a bare play head
     * deliberately does NOT store an empty selection: recalling it would then
     * wipe whatever range you had, which is not what "go to the chorus" means.
     */
    ...memoryCommands(),

    'daw.clearMemory': () => {
      const state = daw();
      const count = memoryLocations(state.session).length;
      if (count === 0) { notify('저장된 메모리 위치가 없습니다'); return; }
      state.apply((s) => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].reduce((acc, n) => clearLocation(acc, n), s));
      notify(`메모리 위치 ${count}개 삭제`);
    },

    'daw.cycleSnapMode': () => {
      const state = daw();
      state.cycleSnapMode();
      const next = daw().snapMode;
      notify(`${SNAP_LABELS[next]} — ${describeSnap(next, state.gridDivision)}`);
    },

    /**
     * Repeat the clipboard until the selected range is full.
     *
     * The selection's own tracks are the targets; `currentSelection` fills in
     * the focused track when the range was made without one, which is the case
     * after a ruler drag.
     */
    'daw.fillSelection': () => {
      const state = daw();
      const board = state.clipboard;
      if (!board) { notify(`먼저 복사하세요 (${chordNow('edit.copy') ?? ''})`, 'warning'); return; }
      const sel = currentSelection(state);
      if (!hasRange(sel) || sel.trackIds.length === 0) {
        notify('채울 구간을 먼저 선택하세요', 'warning');
        return;
      }
      const result = repeatFill(state.session, board, sel);
      if (result.session === state.session) {
        notify(result.problems[0] ?? '채울 것이 없습니다', 'warning');
        return;
      }
      state.apply(() => result.session);
      for (const problem of result.problems) notify(problem, 'warning');
      notify(describeFill(result.plan));
    },

    /**
     * Open the rename dialog on the selected tracks, or on the selected clips
     * when the selection is a range.
     *
     * Clips first: a range selection on three tracks is far more likely to
     * mean "rename these takes" than "rename these three tracks", and the
     * tracks are one Escape and a header click away either way.
     */
    'daw.batchRename': () => {
      const state = daw();
      const sel = currentSelection(state);
      if (hasRange(sel) && sel.trackIds.length > 0) {
        const items = sel.trackIds.flatMap((trackId) => {
          const track = findTrack(state.session, trackId);
          return (track ? trackClips(track) : [])
            .filter((c) => overlapsSelection(c, sel))
            .map((c) => ({ id: c.id, name: c.name, trackId }));
        });
        if (items.length > 0) { state.setRenameTarget({ kind: 'clip', items }); return; }
      }
      const trackIds = targetTrackIds();
      const tracks = trackIds
        .map((id) => findTrack(state.session, id))
        .filter((t): t is NonNullable<typeof t> => !!t)
        .map((t) => ({ id: t.id, name: t.name }));
      if (tracks.length === 0) { notify('이름을 바꿀 트랙이나 클립을 고르세요', 'warning'); return; }
      state.setRenameTarget({ kind: 'track', items: tracks });
    },

    /**
     * Mark the selected channels solo-safe, or clear them.
     *
     * Set rather than toggle across a selection: toggling four tracks where
     * two are already safe leaves you with two safe and two not, which is
     * never what selecting four and pressing one key meant.  The majority
     * decides the direction.
     */
    'daw.toggleSoloSafe': () => {
      const state = daw();
      const ids = targetTrackIds();
      if (ids.length === 0) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      const tracks = ids
        .map((id: TrackId) => findTrack(state.session, id))
        .filter((t): t is Track => !!t && t.kind !== 'master');
      if (tracks.length === 0) { notify('마스터는 솔로 세이프가 필요 없습니다'); return; }
      const safe = !(tracks.filter((t) => t.soloSafe).length > tracks.length / 2);
      state.apply((s) => setSoloSafe(s, tracks.map((t) => t.id), safe));
      const total = soloSafeCount(daw().session);
      notify(safe
        ? `솔로 세이프 ${tracks.length}개 — 다른 트랙 솔로에도 소리가 납니다 (전체 ${total}개)`
        : `솔로 세이프 해제 ${tracks.length}개 (남은 ${total}개)`);
    },

    ...zoomCommands(),

    'daw.openPool': () => {
      const state = daw();
      state.setPoolOpen(!state.poolOpen);
      if (!state.poolOpen) {
        notify(describePool(summarisePool(buildPool(state.session))));
      }
    },

    /**
     * Batch fade over the selection.
     *
     * Opens the dialog rather than applying straight away: the fade length and
     * which edges are the whole decision, and a key that silently puts 5 ms on
     * forty clips is one nobody will press twice.
     */
    'daw.batchFade': () => {
      const state = daw();
      const sel = currentSelection(state);
      if (!hasRange(sel) || sel.trackIds.length === 0) {
        notify('페이드를 넣을 구간을 선택하세요', 'warning');
        return;
      }
      if (countSelectedClips(state.session, sel) === 0) {
        notify('선택 구간에 클립이 없습니다', 'warning');
        return;
      }
      state.setFadeTarget(sel);
    },

    'daw.clearFades': () => {
      const state = daw();
      const sel = currentSelection(state);
      if (!hasRange(sel) || sel.trackIds.length === 0) {
        notify('페이드를 지울 구간을 선택하세요', 'warning');
        return;
      }
      const before = state.session;
      state.apply((s) => clearFades(s, sel));
      notify(daw().session === before ? '지울 페이드가 없습니다' : '페이드 제거');
    },

    'daw.trackNote': () => {
      const state = daw();
      const trackId = targetTrackIds()[0] ?? state.focusedTrackId;
      if (!trackId) { notify('트랙을 먼저 고르세요', 'warning'); return; }
      const track = findTrack(state.session, trackId);
      if (!track) return;
      void askText(`${track.name} 메모`, trackNote(track)).then((typed) => {
        if (typed === null) return;
        // Re-read the store: the dialog was on screen while the user could
        // still undo, so the state captured before it opened may be stale.
        daw().apply((s) => setTrackNote(s, trackId, typed));
        notify(typed.trim() === '' ? '메모 삭제' : `메모 저장 — ${track.name}`);
      });
    },

    'daw.toggleLinkSelection': () => {
      const state = daw();
      const next = !state.linkSelection;
      state.setLinkSelection(next);
      notify(next
        ? '선택 ↔ 루프 연동 켬 — 편집 선택이 루프 구간을 따라갑니다'
        : '선택 ↔ 루프 연동 끔');
    },

    'daw.mixSnapshot': () => {
      const state = daw();
      void askText('스냅샷 이름', `믹스 ${state.snapshots.length + 1}`).then((name) => {
        if (name === null) return;
        const live = daw();
        const snapshot = takeSnapshot(live.session, name, nextId('snap'));
        live.addSnapshot(snapshot);
        notify(`스냅샷 저장 — ${snapshot.name} (채널 ${snapshot.channels.length}개)`);
      });
    },

    'daw.mixSnapshotPanel': () => {
      const state = daw();
      // Closing needs no mixer and no snapshots; only opening does.
      if (state.snapshotsOpen) { state.setSnapshotsOpen(false); return; }
      state.setSnapshotsOpen(true);
      state.setWindow('mix');
      if (state.snapshots.length === 0) {
        notify(`저장된 스냅샷이 없습니다 — ${chordNow('daw.mixSnapshot') ?? ''} 으로 찍으세요`, 'warning');
        return;
      }
      // The list is on screen now, so this only has to say where to look.
      const latest = state.snapshots[state.snapshots.length - 1] as NonNullable<
        (typeof state.snapshots)[number]>;
      notify(`스냅샷 ${state.snapshots.length}개 — 최근 ${latest.name}: `
        + describeSnapshot(diffSnapshot(state.session, latest)));
    },

    'daw.layoutMenu': () => {
      const state = daw();
      state.setLayoutsOpen(!state.layoutsOpen);
      if (state.layoutsOpen) return;
      if (state.layouts.length === 0) {
        notify(`저장된 작업 화면이 없습니다 — ${chordNow('daw.layoutSave') ?? ''} 로 지금 화면을 저장하세요`, 'warning');
      }
    },

    'daw.layoutSave': () => {
      const state = daw();
      void askText('레이아웃 이름', state.currentLayout ?? `작업 ${state.layouts.length + 1}`)
        .then((name) => {
          if (name === null) return;
          if (name.trim() === '') { notify('이름은 비울 수 없습니다', 'warning'); return; }
          const live = daw();
          const replacing = live.layouts.some((l) => l.name === name.trim());
          live.saveWindowLayout(name);
          notify(replacing ? `${name.trim()} 덮어씀` : `${name.trim()} 저장`);
        });
    },

    'daw.layoutCycle': () => {
      const state = daw();
      const target = nextLayout(state.layouts, state.currentLayout);
      if (!target) {
        notify(state.layouts.length === 0
          ? '저장된 작업 화면이 없습니다 — Mod+Alt+Shift+J 로 저장하세요'
          : '저장된 화면이 하나뿐입니다 — 이미 그 화면입니다', 'warning');
        return;
      }
      const diff = state.recallWindowLayout(target.name);
      notify(diff && !diff.same
        ? `${target.name} — ${describeLayoutDiff(diff)}`
        : `${target.name} — 화면은 이미 그대로입니다`);
    },

    'daw.historyPanel': () => {
      const state = daw();
      state.setHistoryOpen(!state.historyOpen);
    },

    'daw.deleteTracks': () => {
      // Every selected track, not just the focused one: selecting eight lanes
      // and pressing delete meaning one of them is not a mistake anybody
      // makes, and the dialog names what it is about to take either way.
      void deleteTracks(targetTrackIds());
    },

    'daw.renameTrack': () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      if (!trackId) { notify('트랙을 먼저 고르세요', 'warning'); return; }
      const track = findTrack(state.session, trackId);
      void askText('트랙 이름', track?.name ?? '').then((typed) => {
        if (typed === null) return;
        if (cleanTrackName(typed).length === 0) { notify('이름은 비울 수 없습니다', 'warning'); return; }
        daw().apply((s: DawSession) => renameTrack(s, trackId, typed));
        notify(`${cleanTrackName(typed)}`);
      });
    },

    /**
     * Step every selected track's height.
     *
     * Stepping rather than adding pixels: "make this big enough to edit in" is
     * a repeated action, and hunting for the same pixel height by hand every
     * time is not editing.
     */
    'daw.trackHeightUp': () => stepHeights(daw(), 1, notify),
    'daw.trackHeightDown': () => stepHeights(daw(), -1, notify),

    // ── Clip processing ───────────────────────────────────────────────────

    /**
     * Normalize the clip under the playhead to −1 dBTP.
     *
     * Sets CLIP GAIN rather than rendering: instant, one undo step, no disk,
     * and pressing it twice does the same thing as pressing it once.  A baked
     * render could not have that last property.
     */
    'daw.normalizeClip': () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      const clip = findClip(state.session, target.trackId, target.clipId);
      if (!clip) return;
      const cached = getCached(clip.fileId);
      if (!cached) { notify('오디오가 아직 읽히지 않았습니다', 'warning'); return; }

      const measure = measureClip(cached.buffer, clip);
      const plan = normalizePlan(measure);
      if (plan.refused) { notify(plan.refused, 'warning'); return; }
      state.apply((s: DawSession) => applyNormalize(s, target.trackId, target.clipId, plan));
      notify(describeNormalize(measure, plan), plan.clamped ? 'warning' : 'success');
    },

    /**
     * Reverse the clip under the playhead.
     *
     * The one clip operation that has to make new audio — the original file is
     * never touched, so undo restores the take exactly.
     */
    'daw.reverseClip': async () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      notify('뒤집는 중…');
      try {
        const result = await reverseClip(state.session, target.trackId, target.clipId);
        if (result.error) { notify(result.error, 'error'); return; }
        state.apply(() => result.session);
        notify('클립을 뒤집었습니다 — 페이드도 반대쪽으로 옮겼습니다', 'success');
      } catch (err) {
        notify(`뒤집지 못했습니다: ${(err as Error).message}`, 'error');
      }
    },

    /** Rename the clip under the playhead, or every clip in the selection. */
    'daw.renameClip': () => {
      const state = daw();
      const sel = state.selection;
      const many = hasRange(sel) && selectedAudioClips(state.session, sel).length > 1;
      const target = many ? null : audioClipAtPlayhead(state);
      if (!many && !target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }

      const current = target
        ? findClip(state.session, target.trackId, target.clipId)?.name ?? ''
        : '';
      const question = many ? '선택한 클립들의 이름 (뒤에 번호가 붙습니다)' : '클립 이름';
      void askText(question, current).then((typed) => {
        if (typed === null) return;
        if (cleanClipName(typed).length === 0) { notify('이름은 비울 수 없습니다', 'warning'); return; }

        const live = daw();
        if (many) {
          live.apply((s: DawSession) => renameSelection(s, sel, typed));
          notify(`${selectedAudioClips(live.session, sel).length}개 클립의 이름을 바꿨습니다`);
        } else {
          live.apply((s: DawSession) => renameClip(s, target!.trackId, target!.clipId, typed));
          notify(`이름을 ${cleanClipName(typed)} 로 바꿨습니다`);
        }
      });
    },

    // ── Chord Track ───────────────────────────────────────────────────────
    'daw.detectChords': () => {
      const context = midiContext();
      if (!context) return;
      const state = daw();
      const track = findTrack(state.session, context.trackId);
      const part = track ? trackClips(track).find((c) => c.id === context.clipId) : undefined;
      const map = tempoMapOf(state.session);
      const events = detectChordTrack(context.notes, {
        intervalBeat: beatsPerBar(meterAtBeat(map, 0)),
        clock: partClock(map, part?.startSec ?? 0),
      });
      if (events.length === 0) { notify('화성을 읽을 만한 노트가 없습니다', 'warning'); return; }
      state.apply((s) => setChordTrack(s, events));
      notify(`코드 트랙: ${formatProgression(events)}`, 'success');
    },

    /**
     * Drop a chord at the playhead.
     *
     * Always a C, and that is on purpose: the block is a placeholder you
     * double-click and type over, so asking which chord BEFORE there is
     * anywhere to put it would be a dialog in the way of a keystroke.
     */
    'daw.addChord': () => {
      const state = daw();
      const at = state.playheadSec;
      const result = addChord(sortedChords(state.session), at, makeChord(0));
      if (!result.ok) { notify(result.reason, 'warning'); return; }
      state.apply((s) => withChords(s, result.events));
      notify('코드를 놓았습니다 — 블록을 더블클릭해서 고쳐 쓰세요');
    },

    // ── Vocal pitch editing ───────────────────────────────────────────────
    'daw.analyzeVocal': async () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      notify('보컬 피치 분석 중…');
      try {
        const result = await analyzeClipPitch(state.session, target.trackId, target.clipId);
        state.apply(() => result.session);
        const clip = findClip(result.session, target.trackId, target.clipId);
        notify(`피치 분석 완료 — ${tuningSummary(clip?.pitchSegments ?? [])}`, 'success');
      } catch (err) {
        notify(`분석 실패: ${(err as Error).message}`, 'error');
      }
    },

    'daw.tuneVocal': async () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      const clip = findClip(state.session, target.trackId, target.clipId);
      if (!clip || clip.pitchSegments.length === 0) {
        notify(`먼저 피치 분석을 실행하세요 (${chordNow('daw.analyzeVocal') ?? ''})`, 'warning');
        return;
      }
      const scale = useMidiEditorStore.getState().scale;
      notify('피치 보정 렌더링 중…');
      try {
        const corrected = applyCorrection(state.session, target.trackId, target.clipId, {
          kind: 'toScale', scale, amount: 1,
        });
        const rendered = await renderClipPitch(corrected, target.trackId, target.clipId);
        state.apply(() => rendered);
        notify(`${clip.pitchSegments.length}개 구간을 스케일에 맞춰 보정했습니다`, 'success');
      } catch (err) {
        notify(`피치 보정 실패: ${(err as Error).message}`, 'error');
      }
    },

    /**
     * Tune a vocal to a GUIDE MELODY rather than to a scale.
     *
     * The guide is the MIDI part open in the Key Editor.  Tuning to a scale
     * can only ask "what is the nearest legal note to what was sung"; a guide
     * says which note was meant, so a phrase sung a whole tone flat lands
     * where it belongs instead of on the wrong scale degree it was closest to.
     */
    'daw.tuneToGuide': async () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      const clip = findClip(state.session, target.trackId, target.clipId);
      if (!clip || clip.pitchSegments.length === 0) {
        notify(`먼저 피치 분석을 실행하세요 (${chordNow('daw.analyzeVocal') ?? ''})`, 'warning');
        return;
      }
      const guide = useMidiEditorStore.getState().open;
      if (!guide) {
        notify('Key Editor 에서 가이드 멜로디 파트를 여세요', 'warning');
        return;
      }
      const notes = guideNotesFor(state.session, clip, guide.trackId, guide.clipId);
      if (notes.length === 0) {
        notify('가이드 파트에 노트가 없습니다', 'warning');
        return;
      }
      notify('가이드 멜로디로 보정 중…');
      try {
        const corrected = applyCorrection(state.session, target.trackId, target.clipId, {
          kind: 'toMidi', notes, amount: 1,
          clock: partClock(tempoMapOf(state.session), clip.startSec),
        });
        const rendered = await renderClipPitch(corrected, target.trackId, target.clipId);
        state.apply(() => rendered);
        notify(`가이드 노트 ${notes.length}개에 맞춰 보정했습니다`
          + ' — 3반음 넘게 떨어진 구간은 정렬 오류로 보고 건너뜁니다', 'success');
      } catch (err) {
        notify(`피치 보정 실패: ${(err as Error).message}`, 'error');
      }
    },

    /** Open the clip under the playhead in the blob editor. */
    'daw.openVocalEditor': () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      useVocalEditorStore.getState().openTake({
        trackId: target.trackId, clipId: target.clipId,
      });
      state.setWindow('vocal');
      const clip = findClip(state.session, target.trackId, target.clipId);
      if (!clip || clip.pitchSegments.length === 0) {
        notify('아직 분석되지 않은 테이크입니다 — 에디터에서 피치 분석을 누르세요');
      }
    },

    // ── Picture ───────────────────────────────────────────────────────────
    'daw.togglePicture': () => {
      useVideoStore.getState().toggle();
    },

    /**
     * Move the PLAY HEAD by a frame — the nudge commands move the selection.
     *
     * This comment used to say 41.7 ms was "a number nobody would ever set
     * the nudge to", which was true only because the nudge amount could not
     * be set at all.  It can now, and `1 Frame` is one of the choices, so
     * the two are no longer distinguished by the distance: these two step
     * the cursor against picture, `daw.nudgeForward/Back` move the audio.
     *
     * With no picture loaded there is no frame rate to step by, so it says
     * so rather than inventing 25 — the same refusal the nudge resolver
     * makes for the same reason.
     */
    'daw.nudgeFrameBack': () => stepFramesWith(daw(), -1, notify),
    'daw.nudgeFrameForward': () => stepFramesWith(daw(), 1, notify),

    // ── Smart Controls / Track Stacks ─────────────────────────────────────
    'daw.tempoChange': () => {
      const state = daw();
      const map = tempoMapOf(state.session);
      const beat = secToBeat(map, state.playheadSec);
      // At the tempo already in force, so dropping one does not move the
      // music — it gives you a handle to move it with.
      const bpm = tempoAtBeat(map, beat);
      state.apply((s) => withTempoMap(s, addTempoEvent(tempoMapOf(s), beat, bpm)));
      const where = barBeatAt(map, beat);
      notify(`${where.bar}마디 — 템포 이벤트 ${bpm.toFixed(1)} BPM`, 'info');
    },

    'daw.tempoRamp': () => {
      const state = daw();
      const map = tempoMapOf(state.session);
      const beat = secToBeat(map, state.playheadSec);
      // The event at or before the playhead: the one whose curve reaches here.
      const event = [...map.tempos].reverse().find((e) => e.beat <= beat + 1e-6);
      if (!event) { notify('템포 이벤트가 없습니다', 'warning'); return; }
      const next = event.curve === 'ramp' ? 'jump' : 'ramp';
      state.apply((s) => withTempoMap(s, updateTempoEvent(tempoMapOf(s), event.id, { curve: next })));
      notify(next === 'ramp'
        ? `${barBeatAt(map, event.beat).bar}마디부터 다음 이벤트까지 템포가 이어집니다`
        : `${barBeatAt(map, event.beat).bar}마디 템포 고정`, 'info');
    },

    'daw.toggleAutomation': () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      const track = trackId ? state.session.tracks.find((t) => t.id === trackId) : undefined;
      if (!track) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      const open = visibleLanes(track).length > 0;
      state.apply((s) => {
        if (open) {
          let next = s;
          for (const lane of track.automation) {
            next = setLaneVisible(next, track.id, lane.target, false);
          }
          return next;
        }
        const first = availableTargets(track)[0];
        return first ? setLaneVisible(s, track.id, first, true) : s;
      });
      notify(open ? '오토메이션 레인을 접었습니다' : `${track.name} — 오토메이션 레인`, 'info');
    },

    'daw.automationMode': () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      const track = trackId ? state.session.tracks.find((t) => t.id === trackId) : undefined;
      if (!track) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      const current = findLane(track.automation, { kind: 'volume' })?.mode
        ?? track.automation[0]?.mode ?? 'read';
      const order: AutomationMode[] = ['read', 'touch', 'latch', 'write', 'trim'];
      const next = order[(order.indexOf(current) + 1) % order.length] ?? 'read';
      state.apply((s) => {
        // Setting a mode on a track with no lanes has to make one, or the
        // selector would say "touch" with nothing able to record.
        const withLane = ensureLane(s, track.id, { kind: 'volume' }, next).session;
        return updateTrack(withLane, track.id, (t) => ({
          ...t,
          automation: t.automation.map((lane) => ({ ...lane, mode: next })),
        }));
      });
      notify(`${track.name} — 오토메이션 ${next}`,
        next === 'write' ? 'warning' : 'info');
    },

    'daw.smartControls': () => {
      const state = daw();
      const trackId = targetTrackIds()[0] ?? state.session.tracks.find((t) => t.kind !== 'master')?.id;
      if (!trackId) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      state.openSmartControls(trackId);
    },

    'daw.createStack': () => {
      const state = daw();
      const ids = state.selectedTrackIds.length > 0 ? state.selectedTrackIds : targetTrackIds();
      if (ids.length === 0) { notify('스택으로 묶을 트랙을 선택하세요', 'warning'); return; }
      let folderId = '';
      state.apply((s) => {
        const result = createStack(
          s, `STACK ${s.tracks.filter((t) => t.kind === 'folder').length + 1}`, ids, 'summing',
        );
        folderId = result.folderId;
        return result.session;
      });
      if (folderId) state.setFocusedTrack(folderId);
      notify(`${ids.length}개 트랙을 스택으로 묶었습니다`, 'success');
    },

    'daw.unpackStack': () => {
      const state = daw();
      const folderId = folderForSelection(state);
      if (!folderId) { notify('스택을 선택하세요', 'warning'); return; }
      state.apply((s) => unpackStack(s, folderId));
      notify('스택을 해제했습니다');
    },

    'daw.toggleStack': () => {
      const state = daw();
      const folderId = folderForSelection(state);
      if (!folderId) { notify('스택을 선택하세요', 'warning'); return; }
      state.apply((s) => toggleCollapsed(s, folderId));
    },

    // ── Device Chain / Session View ───────────────────────────────────────
    'daw.showChain': () => {
      const state = daw();
      state.setWindow('chain');
      notify('Device Chain');
    },

    'daw.showSession': () => {
      daw().setWindow('session');
      notify('Session View');
    },

    // ── Warp ──────────────────────────────────────────────────────────────
    'daw.showWarp': () => {
      daw().setWindow('warp');
      notify('Warp');
    },

    'daw.autoWarp': () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      try {
        const result = autoWarpClip(state.session, target.trackId, target.clipId);
        state.apply(() => result.session);
        state.setWindow('warp');
        notify(`Auto-Warp · ${result.sourceBpm.toFixed(1)} BPM · 마커 ${result.markerCount}개`, 'success');
      } catch (err) {
        notify((err as Error).message, 'warning');
      }
    },

    /**
     * Spot the clip under the play head.
     *
     * The dialog is opened by putting the target in the store rather than by
     * moving anything: the keyboard's job here is to ask the question, and
     * the answer is typed.
     */
    'daw.spotClip': () => {
      const state = daw();
      const target = clipAtPlayhead(state);
      if (!target) { notify('재생헤드 아래에 클립이 없습니다', 'warning'); return; }
      state.setWindow('edit');
      state.setSpotTarget({ trackId: target.trackId, clipId: target.clipId });
    },

    // ── 픽처 ─────────────────────────────────────────────────────────────
    'daw.pictureBack':    () => movePicture((s) => nudgeVideoFrames(s, -1)),
    'daw.pictureForward': () => movePicture((s) => nudgeVideoFrames(s, 1)),
    'daw.pictureToPlayhead': () => movePicture((s) => moveVideoTo(s, daw().playheadSec)),

    // ── 트랙 딜레이 ──────────────────────────────────────────────────────
    'daw.trackDelayEarlier': () => shiftTrackDelay(-1),
    'daw.trackDelayLater':   () => shiftTrackDelay(1),
    'daw.trackDelayClear': () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      if (!trackId) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      const track = findTrack(state.session, trackId);
      if (track && trackDelayMs(track) === 0) { notify('트랙 딜레이가 이미 0 입니다'); return; }
      const result = clearTrackDelay(state.session, trackId);
      if (!result.applied) { notify(result.reason ?? '바꿀 수 없습니다', 'warning'); return; }
      state.apply(() => result.session);
      notify(`${track?.name ?? '트랙'} 딜레이 0`, 'success');
    },

    // ── 템포 검출 · 그루브 ────────────────────────────────────────────────
    'daw.detectTempo': () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      const result = matchSessionTempo(state.session, target.trackId, target.clipId);
      if (!result.applied) { notify(result.message, 'warning'); return; }
      state.apply(() => result.session);
      notify(result.message, 'success');
    },

    'daw.extractGroove': () => {
      const state = daw();
      // The open MIDI part wins: if the Key Editor has one up, that is what
      // the user is looking at.  Otherwise the clip under the play head.
      const open = useMidiEditorStore.getState().open;
      const target = open
        ? { trackId: open.trackId, clipId: open.clipId }
        : audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두거나 MIDI 파트를 여세요', 'warning'); return; }
      const result = extractClipGroove(state.session, target.trackId, target.clipId);
      if (!result.groove) { notify(result.reason ?? '그루브를 추출할 수 없습니다', 'warning'); return; }
      state.setGroove(result.groove);
      notify(`그루브 추출 — ${describeGroove(result.groove)}`, 'success');
    },

    'daw.applyGroove': () => {
      const state = daw();
      const groove = state.groove;
      if (!groove) { notify('먼저 그루브를 추출하세요', 'warning'); return; }
      const context = midiContext();
      if (!context) return;
      const result = applyGrooveToPart(
        state.session, context.trackId, context.clipId, groove, context.ids,
        { strength: 1 });
      state.apply(() => result.session);
      notify(result.message, result.movedCount > 0 ? 'success' : 'warning');
    },

    'daw.toggleWarp': () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      const clip = findClip(state.session, target.trackId, target.clipId);
      if (!clip) return;
      const on = clipWarp(clip) !== null;
      if (on) {
        state.apply((s) => unwarpClip(s, target.trackId, target.clipId));
        notify('Warp 끔');
        return;
      }
      if ((clip.warp?.markers.length ?? 0) >= 2) {
        state.apply((s) => setWarpEnabled(s, target.trackId, target.clipId, true));
        notify('Warp 켬');
        return;
      }
      try {
        const result = warpClipToTempo(state.session, target.trackId, target.clipId);
        state.apply(() => result.session);
        notify(`Warp 켬 · ${result.sourceBpm.toFixed(1)} BPM${result.estimated ? ' (추정)' : ''}`, 'success');
      } catch (err) {
        notify((err as Error).message, 'warning');
      }
    },

    // ── Intelligence ──────────────────────────────────────────────────────
    'daw.showIntel': () => {
      daw().setWindow('intel');
      notify('Intelligence');
    },

    'daw.analyzeMixAi': () => {
      daw().setWindow('intel');
      useIntelStore.getState().setTab('analyze');
      notify('믹스 분석 중…');
      void useIntelStore.getState().analyze().then(() => {
        const { findings, error } = useIntelStore.getState();
        if (error) { notify(error, 'warning'); return; }
        notify(summariseFindings(findings), findings.length > 0 ? 'warning' : 'success');
      });
    },

    'daw.riff': () => {
      const state = daw();
      if (!useMidiEditorStore.getState().open) {
        notify('Key Editor 에서 MIDI 파트를 먼저 여세요', 'warning');
        return;
      }
      state.setWindow('intel');
      const intel = useIntelStore.getState();
      intel.setTab('riff');
      intel.runRiff(false);
      const { riffSuggestions, error } = useIntelStore.getState();
      notify(error ?? (riffSuggestions[0]?.title ?? '리프를 만들지 못했습니다'),
        error ? 'warning' : 'success');
    },

    'daw.aiCommand': () => {
      daw().setWindow('intel');
      useIntelStore.getState().setTab('command');
      notify('말로 지시하세요 — 예: "보컬 2dB 올려"');
    },

    // ── Arrangement sections ──────────────────────────────────────────────
    'daw.sectionAdd': () => {
      const state = daw();
      const at = snapToGrid(state.playheadSec);
      const result = addSection(sectionsOf(state.session), createSection('verse', at));
      if (!result.ok) { notify(result.reason, 'warning'); return; }
      state.apply((s) => withSections(s, result.sections));
      notify('구간 경계 추가');
    },

    'daw.sectionNext': () => {
      const state = daw();
      const at = nextSectionStart(sectionsOf(state.session), state.playheadSec);
      if (at === null) { notify('다음 구간이 없습니다', 'warning'); return; }
      state.seek(at);
    },

    'daw.sectionPrev': () => {
      const state = daw();
      const at = previousSectionStart(sectionsOf(state.session), state.playheadSec);
      if (at === null) { notify('이전 구간이 없습니다', 'warning'); return; }
      state.seek(at);
    },

    'daw.sectionSelect': () => {
      const state = daw();
      const here = sectionAt(sectionsOf(state.session), state.playheadSec);
      if (!here) { notify('재생헤드에 구간이 없습니다', 'warning'); return; }
      const selection = selectionForSection(state.session, here.id);
      if (!selection) return;
      state.setSelection(selection);
      notify(`${sectionLabel(here)} 선택`);
    },

    /**
     * Move the section the playhead is in, one place along the running order.
     *
     * The playhead follows it: after "put this chorus before the bridge" the
     * thing you were listening to is somewhere else, and being left where it
     * used to be means hunting for it.
     */
    'daw.sectionMoveBack': () => moveSectionUnderPlayhead(-1),
    'daw.sectionMoveForward': () => moveSectionUnderPlayhead(1),

    // ── FL: step sequencer · patterns · note tools ─────────────────────────
    'daw.showSteps': () => {
      daw().setWindow('steps');
      notify('Channel Rack');
    },

    'daw.arpeggiate': () => {
      const context = midiContext();
      if (!context) return;
      const selected = context.notes.filter((n) => context.ids.has(n.id));
      if (selected.length === 0) { notify('노트를 선택하세요', 'warning'); return; }
      const rate = currentGridBeat();
      const arped = arpeggiate(selected, { rateBeat: rate, direction: 'up' });
      writeNotes(context.trackId, context.clipId, [
        ...context.notes.filter((n) => !context.ids.has(n.id)),
        ...arped,
      ]);
      notify(`아르페지오 ${arped.length}노트 · ${rate.toFixed(3)}박 간격`, 'success');
    },

    'daw.strum': () => {
      const context = midiContext();
      if (!context) return;
      const selected = context.notes.filter((n) => context.ids.has(n.id));
      if (selected.length === 0) { notify('노트를 선택하세요', 'warning'); return; }
      // 22 ms of hand travel, expressed in the beats the notes live in.
      const strummed = strum(selected, {
        spreadBeat: secToBeatsAt(context.clock, 0.022), direction: 'up',
      });
      writeNotes(context.trackId, context.clipId, [
        ...context.notes.filter((n) => !context.ids.has(n.id)),
        ...strummed,
      ]);
      notify('스트럼 — 끝은 함께 끝납니다', 'success');
    },

    'daw.slide': () => {
      const context = midiContext();
      if (!context) return;
      const selected = context.notes.filter((n) => context.ids.has(n.id));
      if (selected.length < 2) { notify('두 개 이상의 노트를 선택하세요', 'warning'); return; }
      const slid = applySlides(selected, { bendRangeSemitones: 2 });
      const changed = slid.filter((n) => n.expression.length > 0).length;
      writeNotes(context.trackId, context.clipId, [
        ...context.notes.filter((n) => !context.ids.has(n.id)),
        ...slid,
      ]);
      notify(changed > 0
        ? `슬라이드 ${changed}개 — 피치벤드로 기록`
        : '붙일 만한 간격이 없습니다 (7반음 초과는 건너뜁니다)', changed > 0 ? 'success' : 'warning');
    },

    // The way back out of `daw.slide`.  Portamento could be applied and not
    // taken off: `clearSlides` was written and tested and had no route.
    'daw.clearSlide': () => {
      const context = midiContext();
      if (!context) return;
      const selected = context.notes.filter((n) => context.ids.has(n.id));
      if (selected.length === 0) { notify('노트를 먼저 선택하세요', 'warning'); return; }
      const had = selected.filter((n) =>
        n.expression.some((e) => e.target.kind === 'pitchBend')).length;
      if (had === 0) { notify('걷어낼 슬라이드가 없습니다', 'warning'); return; }
      writeNotes(context.trackId, context.clipId, [
        ...context.notes.filter((n) => !context.ids.has(n.id)),
        ...clearSlides(selected),
      ]);
      notify(`슬라이드 ${had}개를 걷어냈습니다`, 'success');
    },

    'daw.flam': () => {
      const context = midiContext();
      if (!context) return;
      const selected = context.notes.filter((n) => context.ids.has(n.id));
      if (selected.length === 0) { notify('노트를 먼저 선택하세요', 'warning'); return; }
      const flammed = flam(selected);
      const added = flammed.length - selected.length;
      if (added === 0) { notify('파트 앞이라 꾸밈음을 넣을 자리가 없습니다', 'warning'); return; }
      writeNotes(context.trackId, context.clipId, [
        ...context.notes.filter((n) => !context.ids.has(n.id)),
        ...flammed,
      ]);
      notify(`꾸밈음 ${added}개를 붙였습니다`, 'success');
    },

    'daw.capturePattern': () => {
      const state = daw();
      const open = useMidiEditorStore.getState().open;
      if (!open) { notify('Key Editor 에서 파트를 여세요', 'warning'); return; }
      const captured = captureAsPattern(
        state.session, open.trackId, open.clipId,
        findClip(state.session, open.trackId, open.clipId)?.name ?? 'Pattern',
        state.session.tempoBpm);
      if (!captured) { notify('이미 패턴에 링크된 클립입니다', 'warning'); return; }
      state.apply(() => captured.session);
      notify(`${captured.pattern.name} 패턴으로 저장 — 이 클립은 이제 링크입니다`, 'success');
    },

    // ── Recording ─────────────────────────────────────────────────────────
    /**
     * Arm, and then say what arming did.
     *
     * It used to say what arming was ABOUT to do, from the flag's value
     * before the call, and drop the promise on the floor.  Opening the input
     * can fail — no interface, permission refused, a saved device that is
     * not plugged in — and the failure puts the flag back.  So the toast
     * read "녹음 무장" over a track that was not armed, and the only
     * thing correcting it was an effect watching the error string, which
     * stays the same when the same interface is unplugged twice.  Measured
     * in the app: first press reported "Requested device not found", every
     * press after it reported success for 3.5 seconds.
     */
    'daw.toggleArm': async () => {
      const state = daw();
      const trackId = state.focusedTrackId
        ?? state.session.tracks.find((t) => t.kind === 'audio')?.id ?? null;
      if (!trackId) { notify('오디오 트랙이 없습니다', 'warning'); return; }
      const track = findTrack(state.session, trackId);
      if (!track) return;
      const outcome = await useRecordingStore.getState().toggleArm(trackId);
      if (outcome.error) { notify(outcome.error, 'warning'); return; }
      notify(outcome.armed ? `${track.name} 녹음 무장` : `${track.name} 무장 해제`);
    },

    'daw.record': () => {
      const recorder = useRecordingStore.getState();
      if (recorder.status === 'recording' || recorder.status === 'countIn') {
        void recorder.stop();
        notify('녹음 정지');
        return;
      }
      // The armed tracks decide which inputs have to be open, so the shortcut
      // refuses for the same reason the button does instead of saying
      // "녹음 시작" and having the store quietly bail.
      const readiness = canRecord(daw().session, recorder.settings, {
        audioOpen: dawRuntime.openInputTracks,
        midiOpen: recorder.midiOpen,
      });
      if (!readiness.ok) { notify(readiness.reason ?? '녹음할 수 없습니다', 'warning'); return; }
      void recorder.start();
      notify('녹음 시작');
    },

    'daw.punchFromSelection': () => {
      const state = daw();
      const sel = state.selection;
      const length = Math.abs(sel.endSec - sel.startSec);
      if (length < 0.05) { notify('구간을 먼저 선택하세요', 'warning'); return; }
      useRecordingStore.getState().setSettings({
        punchEnabled: true,
        punchStartSec: Math.min(sel.startSec, sel.endSec),
        punchEndSec: Math.max(sel.startSec, sel.endSec),
      });
      notify(`펀치 ${Math.min(sel.startSec, sel.endSec).toFixed(3)}–${Math.max(sel.startSec, sel.endSec).toFixed(3)}s`);
    },

    // ── Restoration ───────────────────────────────────────────────────────
    'daw.showRestore': () => {
      daw().setWindow('restore');
      notify('Restoration');
    },

    'daw.showStems': () => {
      daw().setWindow('stems');
      notify('스템 분리');
    },

    // No toast: the palette appearing IS the feedback, and a message about it
    // would be the first thing the palette covers.
    'daw.palette': () => {
      useWorkspaceStore.getState().togglePanel('palette');
    },

    'daw.cheatSheet': async () => {
      // What the overlay is showing, which is why the stage lives in the
      // store: a sheet that printed a different page from the screen would be
      // worse than no sheet.
      const stage = useShortcutStore.getState().stage;
      const lesson = stage === null ? undefined : findLesson(stage);
      const html = buildCheatSheet({
        title: lesson?.title ?? 'LV DAW 단축키 전체',
        commands: lesson?.commands ?? SHORTCUTS.map((s) => s.id),
        overrides: loadOverrides(),
        platform: detectPlatform(),
        printedAt: new Date(),
      });
      try {
        const dest = await invoke('daw:cheatsheet-export', html) as string | null;
        if (!dest) return;                    // the dialog was cancelled
        notify(`치트시트 저장 — ${dest.split(/[\\/]/).pop()} (브라우저에서 열어 인쇄하세요)`, 'success');
      } catch (err) {
        notify(`치트시트를 저장하지 못했습니다 — ${(err as Error).message}`, 'error');
      }
    },

    'daw.demoMode': () => {
      const on = setDemoMode(!demoModeOn());
      // Said out loud, because the only other evidence is the next keystroke —
      // and if it is off, there is no evidence at all.
      notify(on
        ? '시연 모드 켜짐 — 누르는 키가 화면 위에 표시됩니다'
        : '시연 모드 꺼짐', 'success');
    },

    'daw.declick': async () => {
      const state = daw();
      const target = audioClipAtPlayhead(state);
      if (!target) { notify('오디오 클립 위에 커서를 두세요', 'warning'); return; }
      notify('클릭 검사 중…');
      try {
        const result = await declickClip(state.session, target.trackId, target.clipId);
        if (result.detected > 0) state.apply(() => result.session);
        notify(result.message, result.detected > 0 ? 'success' : 'info');
      } catch (err) {
        notify(`디클릭 실패: ${(err as Error).message}`, 'error');
      }
    },

    // ── Spectral Repair / Mastering Reference ─────────────────────────────
    'daw.showSpectral': () => {
      daw().setWindow('spectral');
      notify('Spectral Repair');
    },

    'daw.showReference': () => {
      daw().setWindow('reference');
      notify('Mastering Reference');
    },

    'daw.analyzeMix': () => {
      const state = daw();
      state.setWindow('reference');
      void (async () => {
        try {
          const rendered = await renderSession(state.session, sessionRange(state.session));
          useReferenceStore.getState().setMix(rendered, state.session.name || 'YOUR MIX');
          notify('현재 믹스를 분석했습니다', 'success');
        } catch (err) {
          notify(`믹스 분석 실패: ${(err as Error).message}`, 'error');
        }
      })();
    },

    'daw.launchScene': () => {
      const state = daw();
      const grid = state.session.sessionGrid;
      if (grid.scenes.length === 0) { notify('씬이 없습니다', 'warning'); return; }
      state.setWindow('session');
      notify('Session View 에서 씬을 실행하세요');
    },

    'daw.stopAllClips': () => {
      runtime.stopAllSlots();
      notify('모든 클립 정지');
    },

    'daw.reharmonize': () => {
      const state = daw();
      if (state.session.chordTrack.length === 0) {
        notify(`먼저 코드를 감지하세요 (${chordNow('daw.detectChords') ?? ''})`, 'warning');
        return;
      }
      const next = reharmonize(state.session.chordTrack, { extend: true, insertTwoFive: true });
      state.apply((s) => setChordTrack(s, next));
      notify(`리하모나이즈: ${formatProgression(next)}`, 'success');
    },
  };
}

/**
 * The stack a shortcut should act on: the selected folder, or the nearest
 * stack above the selected track.
 */
function folderForSelection(state: DawState): string | null {
  const trackId = targetTrackIds()[0];
  if (!trackId) return null;
  const track = findTrack(state.session, trackId);
  if (track?.kind === 'folder') return track.id;
  return stackAncestors(state.session, trackId)[0]?.id ?? null;
}

/** The audio clip under the play head on the focused track. */
/** Grow or shrink the height of whatever the keyboard is pointing at. */
function stepHeights(state: DawState, direction: 1 | -1, notify: DawCommandDeps['notify']): void {
  const ids = targetTrackIds();
  if (ids.length === 0) { notify('트랙을 먼저 고르세요', 'warning'); return; }
  const first = findTrack(state.session, ids[0]!);
  const next = stepTrackHeight(first?.height ?? 72, direction);
  state.apply((s: DawSession) => setHeights(s, ids, next));
  notify(describeHeight(next));
}

/** The first audio clip the selection touches, for a sample-level question. */
function firstAudioUnder(
  state: DawState, sel: TimeSelection,
): { trackId: string; clip: Clip } | null {
  for (const trackId of sel.trackIds) {
    const track = findTrack(state.session, trackId);
    if (!track) continue;
    const clip = trackClips(track).find((c) =>
      c.kind === 'audio' && clipEnd(c) > sel.startSec && c.startSec < sel.endSec);
    if (clip) return { trackId, clip };
  }
  return null;
}

/**
 * Cut into the clipboard.
 *
 * `ripple` closes the gap, which is what turns cut-then-paste into a MOVE
 * rather than a copy plus a hole.
 */
function cutInto(state: DawState, ripple: boolean, notify: DawCommandDeps['notify']): void {
  const result = cutRange(state.session, state.selection, ripple);
  if (!result.clipboard) { notify('구간을 먼저 선택하세요 (2번 툴)', 'warning'); return; }
  state.setClipboard(result.clipboard);
  state.apply(() => result.session);
  notify(`잘라냈습니다 — ${describeClipboard(result.clipboard)}${ripple ? ' (뒤를 당김)' : ''}`);
}

/**
 * Paste at the playhead.
 *
 * Targets are the selection's tracks when there are any, else whatever the
 * keyboard is pointing at — the same rule every other edit command here uses,
 * so paste does not need its own idea of "where".
 */
function pasteInto(state: DawState, mode: PasteMode, notify: DawCommandDeps['notify']): void {
  const board = state.clipboard;
  if (isEmptyClipboard(board)) { notify('복사된 것이 없습니다', 'warning'); return; }
  const tracks = state.selection.trackIds.length > 0
    ? state.selection.trackIds : targetTrackIds();
  if (tracks.length === 0) { notify('붙여넣을 트랙을 고르세요', 'warning'); return; }

  let problems: string[] = [];
  let landed = state.selection;
  state.apply((s: DawSession) => {
    const result = pasteAt(s, board!, state.playheadSec, tracks, mode);
    problems = result.problems;
    landed = result.selection;
    return result.session;
  });
  // The pasted material becomes the selection, so the next edit acts on what
  // was just put down rather than on where it came from.
  if (landed.endSec > landed.startSec) state.setSelection(landed);
  if (problems.length > 0) for (const p of problems.slice(0, 2)) notify(p, 'warning');
  else notify(mode === 'insert' ? '끼워 넣었습니다 — 뒤가 밀렸습니다' : '붙여넣었습니다');
}

/** One frame at the picture's own rate, or a complaint when there is none. */
function stepFramesWith(
  state: DawState, frames: number, notify: DawCommandDeps['notify'],
): void {
  const video = videoOf(state.session);
  if (!video) { notify('픽처가 없습니다 — 영상을 먼저 불러오세요', 'warning'); return; }
  state.seek(Math.max(0, state.playheadSec + frames * frameSec(video.fps)));
}

/**
 * The clip under the play head, of any kind.
 *
 * `audioClipAtPlayhead` exists because most clip commands are DSP and only
 * mean something on audio.  Spot is not one of those: putting a cue at an
 * exact timecode is as ordinary for a MIDI part as for a sound effect, and
 * a Spot that silently ignored parts would be a Spot that does nothing on
 * half a scoring session.
 */
function clipAtPlayhead(state: DawState): { trackId: string; clipId: string } | null {
  for (const trackId of targetTrackIds()) {
    const track = findTrack(state.session, trackId);
    if (!track) continue;
    const clip = trackClips(track).find((c) =>
      state.playheadSec >= c.startSec && state.playheadSec < clipEnd(c));
    if (clip) return { trackId, clipId: clip.id };
  }
  return null;
}

function audioClipAtPlayhead(state: DawState): { trackId: string; clipId: string } | null {
  for (const trackId of targetTrackIds()) {
    const track = findTrack(state.session, trackId);
    if (!track) continue;
    const clip = trackClips(track).find((c) =>
      c.kind === 'audio' && state.playheadSec >= c.startSec && state.playheadSec < clipEnd(c));
    if (clip) return { trackId, clipId: clip.id };
  }
  return null;
}

function findClip(session: DawState['session'], trackId: string, clipId: string) {
  const track = findTrack(session, trackId);
  return track ? trackClips(track).find((c) => c.id === clipId) : undefined;
}

/** The name of the lane you are hearing, for a notification. */
function activeTakeName(track: Track | undefined): string {
  return track?.playlists.find((p) => p.id === track.activePlaylistId)?.name ?? '—';
}

function cyclePlaylistOn(state: DawState, direction: 1 | -1, notify: DawCommandDeps['notify']): void {
  const trackId = targetTrackIds()[0];
  if (!trackId) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
  state.apply((s) => cyclePlaylist(s, trackId, direction));
  const track = findTrack(state.session, trackId);
  const active = track?.playlists.find((p) => p.id === track.activePlaylistId);
  notify(`테이크: ${active?.name ?? '—'}`);
}

/** Zero-length play-head position widened to the clip under it. */
function clipRangeAtPlayhead(state: DawState): TimeSelection | null {
  const tracks = targetTrackIds();
  for (const trackId of tracks) {
    const track = findTrack(state.session, trackId);
    if (!track) continue;
    const playlist = track.playlists.find((p) => p.id === track.activePlaylistId);
    const clip = playlist?.clips.find((c) =>
      state.playheadSec >= c.startSec && state.playheadSec < c.startSec + c.durationSec);
    if (clip) {
      return { startSec: clip.startSec, endSec: clip.startSec + clip.durationSec, trackIds: [trackId] };
    }
  }
  return null;
}

/**
 * Open a file dialog and put whatever comes back into the open session, at the
 * play head.  Audio becomes tracks, MIDI becomes parts, and the Key Editor
 * opens on the first part so the notes are in front of you.
 */
async function importAtPlayhead(deps: DawCommandDeps): Promise<void> {
  const { notify, daw, invoke } = deps;
  const paths = await invoke('file:open-dialog-multi') as string[] | null;
  if (!paths?.length) return;

  const plan = planDrop(paths, 'daw', 0);
  if (isEmptyPlan(plan)) { notify('오디오나 MIDI 파일이 아닙니다', 'warning'); return; }

  try {
    const report = await importIntoSession(plan.audio, plan.midi, daw().playheadSec);
    notify(describeImport(report), report.failed.length ? 'warning' : 'success');
    if (report.firstMidiPart) {
      useMidiEditorStore.getState().openPart(report.firstMidiPart);
      daw().setWindow('midi');
    }
  } catch (err) {
    notify(`가져오기 실패: ${(err as Error).message}`, 'error');
  }
}

// ── Context-aware overrides ───────────────────────────────────────────────────

/**
 * While the DAW workspace is on screen these shared keys act on the session
 * instead of the mastering preview.  Everything not listed keeps its
 * mastering behaviour in both places.
 */
export function buildDawOverrides(deps: DawCommandDeps): Partial<Record<CommandId, CommandFn>> {
  const { notify, daw, invoke } = deps;

  /**
   * Save the session to a file the person picks — ONE implementation.
   *
   * There were two, and each did half the job.  The toolbar button took the
   * name the person had just typed into the save dialog and made it the
   * session's name, because not doing that is why every row in the mastering
   * list read "Untitled Session.wav"; it never told the autosave driver, so
   * the recovery file stayed on disk.  The key told the driver — a save that
   * lands makes the recovery file unnecessary, and leaving it is the
   * difference between opening the project tomorrow and being offered an
   * older copy of it under a banner claiming a crash that never happened —
   * and never took the name.  Both halves are written down here, with the
   * reason each exists, and the button runs this by id.
   *
   * The time is recorded as well as the file deleted: if the delete does not
   * happen, the staleness rule still has something to compare the leftover
   * against.
   */
  const saveSessionByHand = async (): Promise<void> => {
    const session = daw().session;
    const dest = await invoke('session:save', serializeDawSession(session)) as string | null;
    if (!dest) return;
    const stem = (dest.split(/[\\/]/).pop() ?? '').replace(/\.[^.]+$/, '');
    if (stem.length > 0 && stem !== daw().session.name) {
      daw().apply((current) => renameSession(current, stem));
    }
    await autosaveDriver.savedByHand(session.id);
    notify('세션 저장 완료', 'success');
  };

  const soloMuteTargets = (): string[] => {
    const ids = targetTrackIds();
    return ids.length > 0 ? ids : [];
  };

  return {
    'transport.playPause': () => {
      dawRuntime.ensure(daw().session.sampleRate);
      daw().togglePlay();
    },
    'transport.returnToZero': () => {
      const state = daw();
      state.seek(state.loopEnabled ? state.loopStartSec : 0);
    },
    // Numpad * means nothing in the mastering app; in the DAW it is record.
    'transport.record': () => {
      const recorder = useRecordingStore.getState();
      if (recorder.status === 'recording' || recorder.status === 'countIn') {
        void recorder.stop();
        notify('녹음 정지');
        return;
      }
      // The armed tracks decide which inputs have to be open, so the shortcut
      // refuses for the same reason the button does instead of saying
      // "녹음 시작" and having the store quietly bail.
      const readiness = canRecord(daw().session, recorder.settings, {
        audioOpen: dawRuntime.openInputTracks,
        midiOpen: recorder.midiOpen,
      });
      if (!readiness.ok) { notify(readiness.reason ?? '녹음할 수 없습니다', 'warning'); return; }
      void recorder.start();
      notify('녹음 시작');
    },
    'transport.metronome': () => {
      daw().toggleMetronome();
      notify(daw().metronomeOn ? '메트로놈 ON' : '메트로놈 OFF');
    },
    'transport.toggleLoop': () => {
      daw().toggleLoop();
      notify(daw().loopEnabled ? '루프 ON' : '루프 OFF');
    },
    'transport.gotoLoopStart': () => { daw().seek(daw().loopStartSec); },
    'transport.gotoLoopEnd':   () => { daw().seek(daw().loopEndSec); },

    // F11 is Cubase's VST Instruments rack, and in the DAW that is what it
    // has to be.  On the mastering page the same key still opens the advanced
    // parameter panel — the two screens have different work, and the key
    // belongs to whichever one you are looking at.
    'window.vstEditor': () => {
      const ws = useWorkspaceStore.getState();
      ws.togglePanel('vstEditor');
      notify(ws.panels.vstEditor ? '인스트루먼트 랙 (F11)' : '인스트루먼트 랙 닫힘');
    },

    // F4 — every input and output in one window, and the reason the keyboard
    // is silent when it is.
    'window.deviceSetup': () => {
      const ws = useWorkspaceStore.getState();
      ws.togglePanel('deviceSetup');
      notify(ws.panels.deviceSetup ? '디바이스 셋업 (F4)' : '디바이스 셋업 닫힘');
    },

    'view.zoomInH':  () => { daw().setPxPerSec(daw().pxPerSec * 1.5); },
    'view.zoomOutH': () => { daw().setPxPerSec(daw().pxPerSec / 1.5); },

    // Cmd+C / Cmd+X / Cmd+V mean the TIMELINE while the DAW is on screen.
    //
    // One binding rather than a second chord nobody would guess: Cmd+C means
    // "copy what I am looking at", and in the DAW that is a range of audio,
    // not the mastering settings.  With nothing selected it says so rather
    // than quietly copying something else — a Cmd+C that silently did a
    // different thing is worse than one that asks for a selection.
    'edit.copy': () => {
      const state = daw();
      const board = copyRange(state.session, state.selection);
      if (!board) { notify('구간을 먼저 선택하세요 (2번 툴)', 'warning'); return; }
      state.setClipboard(board);
      notify(`복사했습니다 — ${describeClipboard(board)}`);
    },
    'edit.cut': () => cutInto(daw(), false, notify),
    'edit.paste': () => pasteInto(daw(), 'overwrite', notify),

    'edit.undo': () => {
      if (!daw().canUndo()) { notify('되돌릴 편집이 없습니다'); return; }
      daw().undo();
      notify('실행 취소');
    },
    'edit.redo': () => {
      if (!daw().canRedo()) { notify('다시 실행할 편집이 없습니다'); return; }
      daw().redo();
      notify('다시 실행');
    },

    'edit.duplicate': () => {
      const state = daw();
      const sel = currentSelection(state);
      if (!hasRange(sel)) { notify('복제할 구간을 선택하세요', 'warning'); return; }
      state.apply((s) => duplicateSelection(s, sel, 1));
      notify('선택 구간을 복제했습니다');
    },
    'edit.repeat': () => {
      const state = daw();
      const sel = currentSelection(state);
      if (!hasRange(sel)) { notify('반복할 구간을 선택하세요', 'warning'); return; }
      state.apply((s) => duplicateSelection(s, sel, 1));
      notify('선택 구간을 반복했습니다');
    },

    'edit.splitAtCursor': () => {
      const state = daw();
      const tracks = targetTrackIds();
      if (tracks.length === 0) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      state.apply((s) => separateAt(s, tracks, snapToGrid(state.playheadSec)));
      notify('커서에서 분리');
    },

    /**
     * Snap on / off.
     *
     * It used to flip `editMode` between Grid and Slip, because snapping was
     * a side effect of being in Grid mode.  Those are two different questions
     * — Slip says a drag leaves its neighbours alone, Grid said it also snaps
     * — and tying them together meant you could not have one without the
     * other.  Now J answers only the snap question; Alt+J picks WHICH snap.
     */
    'edit.toggleSnap': () => {
      const state = daw();
      const next = state.snapMode === 'off' ? 'grid' : 'off';
      state.setSnapMode(next);
      notify(next === 'off' ? '스냅 끔' : describeSnap(next, state.gridDivision));
    },

    'track.solo': () => {
      const ids = soloMuteTargets();
      if (ids.length === 0) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      daw().apply((s) => ids.reduce((acc, id) => toggleSolo(acc, id), s));
      notify('솔로 토글');
    },
    'track.mute': () => {
      const ids = soloMuteTargets();
      if (ids.length === 0) { notify('트랙을 먼저 선택하세요', 'warning'); return; }
      daw().apply((s) => ids.reduce((acc, id) => toggleMute(acc, id), s));
      notify('뮤트 토글');
    },
    'track.clearSoloMute': () => {
      daw().apply((s) => clearAllMute(clearAllSolo(s)));
      notify('모든 Solo / Mute 해제');
    },

    'window.keyEditor': () => {
      const state = daw();
      const trackId = targetTrackIds()[0];
      const track = trackId ? findTrack(state.session, trackId) : undefined;
      const part = track
        ? trackClips(track).find((c) => c.kind === 'midi'
            && state.playheadSec >= c.startSec && state.playheadSec < c.startSec + c.durationSec)
          ?? trackClips(track).find((c) => c.kind === 'midi')
        : undefined;
      if (!part || !trackId) { notify('MIDI 파트를 가진 트랙을 선택하세요', 'warning'); return; }
      useMidiEditorStore.getState().openPart({ trackId, clipId: part.id });
      state.setWindow('midi');
      notify(`Key Editor: ${part.name}`);
    },

    'loop.toSelection': () => {
      const state = daw();
      const sel = state.selection;
      if (sel.endSec <= sel.startSec) { notify('루프로 지정할 구간이 없습니다', 'warning'); return; }
      state.setLoop(sel.startSec, sel.endSec);
      if (!state.loopEnabled) state.toggleLoop();
      notify('선택 구간을 루프로 지정했습니다');
    },

    'file.new': () => {
      daw().loadSession(createSession());
      notify('새 세션', 'success');
    },
    // Mod+O in the mastering app fills the queue and jumps to the home screen.
    // In the DAW that would eject you from the session you are editing, so here
    // it adds tracks at the play head and you stay where you are.
    'file.open': () => importAtPlayhead(deps),
    'file.openSession': async () => {
      const loaded = await invoke('session:load') as { path: string; data: string } | null;
      if (!loaded) return;
      const parsed = deserializeDawSession(loaded.data);
      if (!parsed.ok) { notify(parsed.error, 'error'); return; }
      daw().loadSession(parsed.session);
      notify('세션을 열었습니다', 'success');
      // What opening it CHANGED.  `deserializeDawSession` migrates an older
      // file and repairs a malformed one — the repair exists because a file
      // whose tracks were not tracks used to parse `ok: true` and crash at
      // the first consumer — and it returns a note per change.  Dropping
      // those meant a session the app had quietly rewritten opened with the
      // same two words as one it had not touched.
      for (const warning of parsed.warnings) notify(warning, 'warning');
    },
    // A save that lands makes the recovery file unnecessary, and saying so is
    // the difference between opening the project tomorrow and being offered
    // an older copy of it, under a banner claiming a crash that never
    // happened.  The time is recorded as well as the file deleted: if the
    // delete does not happen, the staleness rule still has something to
    // compare the leftover against.
    'file.save': saveSessionByHand,
    'file.saveAs': saveSessionByHand,
    'file.export': async () => {
      const state = daw();
      if (sessionEndSec(state.session) <= 0) { notify('내보낼 오디오가 없습니다', 'warning'); return; }
      try {
        const dest = await bounceSession(state.session);
        notify(dest ? '바운스 완료' : '바운스를 취소했습니다', dest ? 'success' : 'info');
      } catch (err) {
        notify(`바운스 실패: ${(err as Error).message}`, 'error');
      }
    },
  };
}
