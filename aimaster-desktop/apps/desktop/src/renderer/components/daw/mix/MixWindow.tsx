// MixWindow — the console.
//
// One strip per channel, in console order: inserts → sends → I/O →
// automation mode → group/VCA → pan → solo/mute → fader + meter.  Editing
// anything here writes to the same session the Edit window shows, and the
// mixer engine re-syncs on every change, so a fader move is audible on the
// next block.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useDawStore } from '../../../stores/dawStore.js';
import { useAppStore } from '../../../stores/appStore.js';
import {
  createBus, createInsert, createSend, removeInsert, removeSend, setInsert, setOutput, setSend,
  updateTrack,
} from '../../../daw/model/session-ops.js';
import {
  busUsage, busUsageCount, nextBusName, removeBus, renameBus, setBusChannels,
} from '../../../daw/model/buses.js';
import {
  effectiveFaderDb, toggleMute, toggleSolo, toggleSoloSafe, vcaChainDb,
} from '../../../daw/model/mixer-math.js';
import {
  PATH_DEAD_END, addReturnChannel, computeDelayCompensation, deadEndBuses,
  describePath, insertLatencySamples, wouldFeedback,
} from '../../../daw/model/routing.js';
import type { DeadEndBus } from '../../../daw/model/routing.js';
import {
  INSTRUMENT_CHAINS, chainSource, findInstrumentChain, rackFromChain,
} from '../../../daw/model/instrument-chains.js';
import { loadChainWithSends } from '../../../daw/model/chain-sends.js';
import { describeSharing, reverbSharingPlan, shareReverbs } from '../../../daw/model/reverb-sharing.js';
import { loadRack } from '../../../daw/model/rack-preset.js';
import { PLUGINS, defaultParams, pluginLatencySamples } from '../../../daw/engine/plugins.js';
import { dawRuntime } from '../../../daw/engine/daw-runtime.js';
import type { LiveLoudnessMetrics } from '../../../audio/loudnessStream.js';
import {
  METER_POLL_MS, emptyReading, meterDb, meterFraction,
  type ChannelMeterReading,
} from '../../../daw/model/channel-meter.js';

import { SEND_LEVEL_MAX_DB, SEND_LEVEL_MIN_DB } from '../../../daw/model/types.js';
import type {
  AutomationMode, AutomationTarget, DawSession, Track,
} from '../../../daw/model/types.js';
import { useAutomationStore } from '../../../stores/automationStore.js';
import { useWorkspaceStore } from '../../../stores/workspaceStore.js';
import { usePluginWindowStore } from '../../../stores/pluginWindowStore.js';
import { openContextMenu } from '../../../stores/contextMenuStore.js';
import { insertMenu, mixerMenu } from '../surface-menus.js';
import { findLane, isWritingMode, pointValueAt } from '../../../daw/model/automation.js';
import { ensureLane } from '../../../daw/edit/automation-lanes.js';
import { stackDepth, isSummingStack } from '../../../daw/model/stacks.js';
import { activeMacros } from '../../../daw/model/macros.js';
import { stripWindow } from '../../../daw/model/strip-window.js';
import { premium } from '../../../theme/premium.js';
import { slotLetter, slotsToShow } from '../../../daw/model/strip-slots.js';
import { MAX_TRACK_DELAY_MS, delayMechanism, trackDelayMs } from '../../../daw/model/track-delay.js';
import { describeDelay, setTrackDelay } from '../../../daw/edit/track-delay-ops.js';
import SnapshotPanel from './SnapshotPanel.js';
import { deleteTracks } from '../../../ui/delete-tracks.js';
import { commandTitle } from '../../../shortcuts/command-title.js';
import { detectPlatform } from '../../../shortcuts/keys.js';
import { useShortcutStore } from '../../../stores/shortcutStore.js';

const AUTOMATION_MODES: AutomationMode[] = ['off', 'read', 'touch', 'latch', 'write', 'trim'];

export default function MixWindow() {
  // A tooltip asks the keymap rather than spelling a chord out, so it
  // follows a remap and shows the key this platform prints.
  const chordOverrides = useShortcutStore((s) => s.overrides);
  const chordPlatform = useMemo(() => detectPlatform(), []);
  const session = useDawStore((s) => s.session);
  const apply   = useDawStore((s) => s.apply);
  const notify  = useAppStore((s) => s.notify);
  const [levels, setLevels] = useState<Map<string, ChannelMeterReading>>(new Map());
  const [busesOpen, setBusesOpen] = useState(false);
  // In the store rather than local state, because Mod+Alt+Shift+K opens this
  // panel from a keyboard layer that cannot reach a component's useState.
  const snapshots = useDawStore((s) => s.snapshots);
  const snapshotsOpen = useDawStore((s) => s.snapshotsOpen);
  const setSnapshotsOpen = useDawStore((s) => s.setSnapshotsOpen);
  const scroller = useRef<HTMLDivElement>(null);

  // Meter poll — cheap enough at 20 Hz and only while the window is open.
  // The interval comes from the same constant the analyser window is sized
  // from: shorten one without the other and the meter starts reading a gap.
  useEffect(() => {
    const timer = setInterval(() => setLevels(dawRuntime.pollMeters()), METER_POLL_MS);
    return () => clearInterval(timer);
  }, []);

  const compensation = computeDelayCompensation(session);

  // Where the strip row is scrolled to, read from the element rather than
  // held in the store: it is view state, it changes on every scroll frame,
  // and nothing outside this window has any use for it.  The starting
  // viewport is a guess, because the first paint is the expensive one and an
  // unmeasured scroller would otherwise build either nothing or everything.
  const [port, setPort] = useState({ left: 0, width: 1280 });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return undefined;
    const read = (): void => setPort({ left: el.scrollLeft, width: el.clientWidth });
    read();
    el.addEventListener('scroll', read, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);
    observer?.observe(el);
    return () => {
      el.removeEventListener('scroll', read);
      observer?.disconnect();
    };
  }, []);
  const view = stripWindow(session.tracks.length, port.left, port.width);
  // Once for the toggle and the panel both: it walks the routing graph, and
  // the panel used to be the only one asking.
  const deadEnds = deadEndBuses(session);
  // Once for the button's label, its tooltip and whether it is live at all.
  const sharing = reverbSharingPlan(session);

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-[#0e0e15] text-zinc-200">
      <div className="flex items-center gap-3 px-3 py-1.5 border-b border-zinc-800 bg-[#15151d]">
        <span className="text-[10px] uppercase tracking-[0.16em] text-zinc-500">Mix</span>
        <span className="text-[10px] font-mono text-zinc-600">
          ADC {session.delayCompensation ? 'ON' : 'OFF'} · {compensation.maxSamples} smp
        </span>
        <button
          onClick={() => apply((s) => ({ ...s, delayCompensation: !s.delayCompensation }))}
          className="px-2 py-0.5 rounded text-[10px] border border-zinc-700 bg-zinc-900 text-zinc-400"
        >지연 보정 {session.delayCompensation ? '끄기' : '켜기'}</button>
        <button
          onClick={() => apply((s) => ({ ...s, buses: [...s.buses, createBus(nextBusName(s))] }))}
          className="px-2 py-0.5 rounded text-[10px] border border-zinc-700 bg-zinc-900 text-zinc-400"
        >+ 버스</button>
        {/* The same aux the chain picker builds as it loads, for the mix that
            is already there.  Measured: eight tracks each holding their own
            copy of one 2 s plate cost 632 ms per 4 s of audio against 59 for
            one shared — and the eighth copy costs a third more than the first,
            so it is worse than merely eight times.  Shortening the impulses
            instead is not the alternative and that was measured too: every
            room already ends between −62 and −104 dB below its peak, because
            the length is cut at the room's RT60 and RT60 is the −60 dB point.
            The count is the lever, not the length.
            Disabled rather than hidden when there is nothing to share, with
            the reason in the tooltip: a button that silently does nothing is
            the one that gets pressed twice. */}
        <button
          onClick={() => {
            let message = '';
            const problems: string[] = [];
            apply((s) => {
              const result = shareReverbs(s);
              message = result.message;
              problems.push(...result.problems);
              return result.session;
            });
            for (const problem of problems.slice(0, 3)) notify(problem, 'warning');
            if (message) notify(message);
          }}
          disabled={sharing.groups.length === 0}
          title={describeSharing(sharing)}
          className={`px-2 py-0.5 rounded text-[10px] border ${sharing.groups.length > 0
            ? 'border-amber-700/60 bg-amber-950/40 text-amber-300'
            : 'border-zinc-800 bg-zinc-900 text-zinc-600'}`}
        >공간계 공유{sharing.groups.length > 0
          ? ` (${sharing.groups.reduce((n, g) => n + g.members.length, 0)})`
          : ''}</button>
        {/* The count of buses that swallow audio rides on the TOGGLE, not
            only on the panel behind it.
            Found by driving the app rather than by reading it: the panel is
            collapsed by default, and a warning inside a collapsed panel is
            addressed to someone who already suspects there is something to
            look for.  The whole premise here is that the symptom — silence —
            tells the user nothing about where to look. */}
        <button
          onClick={() => setBusesOpen((v) => !v)}
          title={deadEnds.length > 0
            ? `${deadEnds.length}개 버스에 들어온 소리가 마스터까지 가지 않습니다 — 열어서 리턴 채널을 만드세요`
            : '버스 이름 바꾸기 · 모노 · 삭제'}
          className={`px-2 py-0.5 rounded text-[10px] border ${deadEnds.length > 0
            ? 'border-amber-600/60 bg-amber-950/40 text-amber-300'
            : busesOpen
              ? 'border-zinc-600 bg-zinc-800 text-zinc-200'
              : 'border-zinc-700 bg-zinc-900 text-zinc-400'}`}
        >버스 {session.buses.length}{deadEnds.length > 0 ? ` · 리턴 없음 ${deadEnds.length}` : ''}</button>
        <button
          onClick={() => setSnapshotsOpen(!snapshotsOpen)}
          title={commandTitle('daw.mixSnapshotPanel', chordOverrides, chordPlatform, '저장해 둔 믹스로 되돌리기')}
          className={`px-2 py-0.5 rounded text-[10px] border ${snapshotsOpen
            ? 'border-zinc-600 bg-zinc-800 text-zinc-200'
            : 'border-zinc-700 bg-zinc-900 text-zinc-400'}`}
        >스냅샷 {snapshots.length}</button>
        <div className="flex-1" />
        <span className="text-[10px] font-mono text-zinc-600">{session.tracks.length} ch</span>
      </div>

      {busesOpen && (
        <BusPanel session={session} deadEnds={deadEnds} onApply={apply} onNotify={notify} />
      )}
      {snapshotsOpen && <SnapshotPanel session={session} onApply={apply} onNotify={notify} />}

      {/* Only the strips in the scroller are built — see `strip-window.ts`
          for what that is worth and why the spacers are there. */}
      <div ref={scroller} className="flex-1 flex overflow-x-auto">
        {view.padLeft > 0 && (
          <div style={{ width: view.padLeft }} className="shrink-0" aria-hidden />
        )}
        {session.tracks.slice(view.first, view.last).map((track) => (
          <ChannelStrip
            key={track.id}
            session={session}
            track={track}
            depth={stackDepth(session, track.id)}
            level={levels.get(track.id) ?? emptyReading()}
            compensationSamples={compensation.perTrack.get(track.id) ?? 0}
            onApply={apply}
            onNotify={notify}
            onSmart={() => useDawStore.getState().openSmartControls(track.id)}
          />
        ))}
        {view.padRight > 0 && (
          <div style={{ width: view.padRight }} className="shrink-0" aria-hidden />
        )}
      </div>
    </div>
  );
}


/**
 * A `<select>` whose options are built when somebody reaches for it.
 *
 * The insert slot picker lists every device in the rack — fifty-one options —
 * and the console draws one per strip.  Counted in the running app, a channel
 * strip is 113 DOM nodes and SIXTY of them are `<option>`: more than half the
 * strip is a list nobody is looking at until they open it.  Thirteen strips
 * on screen is 650 nodes of closed dropdown.
 *
 * Closed, it holds exactly one option — the current value, so the select
 * still shows what it is set to; a `<select>` whose value matches none of its
 * options renders blank, which is the way this goes wrong.  The full list
 * arrives on the first mousedown, focus or key, which is before the popup has
 * anything to show.
 */
function LazySelect({
  value, label, onChange, className, title, children,
}: {
  value: string;
  /** What to show while the list is not built. */
  label: string;
  onChange: (e: React.ChangeEvent<HTMLSelectElement>) => void;
  className?: string;
  title?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const [ready, setReady] = useState(false);
  const fill = (): void => setReady(true);
  return (
    <select
      value={value}
      onChange={onChange}
      onMouseDown={fill}
      onFocus={fill}
      onKeyDown={fill}
      className={className}
      {...(title === undefined ? {} : { title })}
    >
      {ready ? children : <option value={value}>{label}</option>}
    </select>
  );
}

function ChannelStrip({
  session, track, depth, level, compensationSamples, onApply, onNotify, onSmart,
}: {
  session: DawSession;
  track: Track;
  depth: number;
  level: ChannelMeterReading;
  compensationSamples: number;
  onApply: (fn: (s: DawSession) => DawSession) => void;
  onNotify: (m: string, t?: 'info' | 'success' | 'warning' | 'error') => void;
  onSmart: () => void;
}) {
  const [insertsOpen, setInsertsOpen] = useState(false);
  const [sendsOpen, setSendsOpen] = useState(false);
  const sendRouted = useWorkspaceStore((s) => s.chainSendRouting);
  const toggleSendRouted = useWorkspaceStore((s) => s.toggleChainSendRouting);
  const isMaster = track.kind === 'master';
  const isVca    = track.kind === 'vca';
  const isFolder = track.kind === 'folder';
  const macros   = activeMacros(track.macros);
  const signalPath = describePath(session, track.id);
  const faderDb  = effectiveFaderDb(session, track);
  const vcaDb    = vcaChainDb(session, track);
  // Bypassed inserts count, because in the graph they still delay — this read
  // `i.bypass ? 0 : …` and showed a number the mix was not using.
  const latency  = track.inserts.reduce(
    (sum, i) => sum + insertLatencySamples(i, session.sampleRate), 0);

  // ── Automation gestures ───────────────────────────────────────────────
  //
  // Every control that has a lane goes through the same three calls.  `grab`
  // decides whether this is a pass or an ordinary edit — it needs the
  // transport rolling and the lane in a writing mode — and `move` writes the
  // control either way, so a fader in read mode behaves exactly as it did.
  const gestureCount = useAutomationStore((s) => s.recordingCount());
  const grab = (target: AutomationTarget): void => {
    useAutomationStore.getState().grab(track.id, target);
  };
  const move = (target: AutomationTarget, value: number): void => {
    useAutomationStore.getState().move(track.id, target, value);
  };
  const release = (target: AutomationTarget): void => {
    useAutomationStore.getState().release(track.id, target);
  };
  // Track Delay.  The refusal comes back from the model with its reason, so
  // the strip never has to know why a bus cannot be pulled early.
  const delayMs = trackDelayMs(track);
  const applyDelay = (ms: number): void => {
    if (!Number.isFinite(ms)) return;
    let refusal: string | null = null;
    onApply((s) => {
      const r = setTrackDelay(s, track.id, ms);
      refusal = r.applied ? null : r.reason;
      return r.session;
    });
    if (refusal) onNotify(refusal, 'warning');
  };
  const nudgeDelay = (delta: number): void => applyDelay(delayMs + delta);

  const volumeLane = findLane(track.automation, { kind: 'volume' });
  const panLane = findLane(track.automation, { kind: 'pan' });
  const writingVolume = gestureCount > 0
    && useAutomationStore.getState().isRecording(track.id, { kind: 'volume' });

  /**
   * Where the fader sits on screen.
   *
   * While a lane is playing, that is the LANE's value, not the static one —
   * automation you cannot see moving is automation you do not believe is
   * running.  The playhead is read without subscribing to it: the meter poll
   * above already re-renders every strip twenty times a second, which is
   * exactly the rate a moving fader needs and a rate the transport's own
   * position updates would beat pointlessly.
   */
  const playing = useDawStore((s) => s.isPlaying);
  const nowSec = useDawStore.getState().playheadSec;
  const following = (lane: typeof volumeLane, target: AutomationTarget): boolean =>
    playing && lane !== undefined && lane.mode !== 'off' && lane.points.length > 0
    && !useAutomationStore.getState().isRecording(track.id, target);
  const shownVolumeDb = following(volumeLane, { kind: 'volume' })
    ? pointValueAt(volumeLane!.points, nowSec, track.volumeDb) : track.volumeDb;
  const shownPan = following(panLane, { kind: 'pan' })
    ? pointValueAt(panLane!.points, nowSec, track.pan) : track.pan;

  const stripColor = isMaster ? 'border-red-900/60'
    : isVca ? 'border-amber-900/60'
    : isFolder ? 'border-[rgba(198,167,104,0.4)]'
    : 'border-zinc-800';

  return (
    <div
      onContextMenu={(e) => openContextMenu(e, track.name, mixerMenu({
        onInserts: () => usePluginWindowStore.getState().toggleRack(track.id),
        isMaster,
      }))}
      className={`w-[124px] shrink-0 border-r ${stripColor} flex flex-col`}
      style={{
        background: isFolder ? 'rgba(198,167,104,0.06)' : '#12121a',
        // Nested stacks are stepped so the hierarchy reads at a glance.
        boxShadow: depth > 0 ? `inset ${depth * 3}px 0 0 rgba(198,167,104,0.25)` : undefined,
      }}
    >
      {/*
        Everything above the fader scrolls; the fader, the meter, solo/mute and
        the nameplate do not.  `min-h-0` is the load-bearing half: a flex item
        defaults to `min-height: auto`, which refuses to shrink below its
        content, so the strip did not overflow into a scrollbar — it overflowed
        past the bottom of the window.  Measured at a 720 px viewport, the
        track's own NAME sat 123 px below the screen with nothing to scroll and
        no way to reach it.

        The fader keeps `flex-1`, so a tall window still gives a long fader;
        this part simply gives back the space when there is none.
      */}
      <div className="min-h-0 overflow-y-auto overflow-x-hidden">
      {/* Smart Controls — the macro layer, always one click away */}
      <button
        onClick={onSmart}
        title="스마트 컨트롤 열기"
        className="mx-1.5 mt-1.5 h-6 rounded flex items-center justify-center gap-1"
        style={{
          border: `1px solid ${macros.length > 0 ? premium.accent.deep : 'rgba(255,255,255,0.10)'}`,
          background: macros.length > 0 ? 'rgba(198,167,104,0.12)' : 'transparent',
          color: macros.length > 0 ? premium.accent.light : premium.text.muted,
          fontFamily: premium.type.sans,
          fontSize: 9,
          letterSpacing: '0.14em',
        }}
      >
        SMART
        {macros.length > 0 && (
          <span style={{ fontFamily: premium.type.mono, opacity: 0.8 }}>{macros.length}</span>
        )}
      </button>
      {macros.length > 0 && (
        <div className="px-1.5 pt-1 flex flex-wrap gap-0.5">
          {macros.slice(0, 4).map(({ macro, value }) => (
            <span
              key={macro.id}
              title={`${macro.name} ${Math.round(value * 100)}%`}
              style={{
                fontFamily: premium.type.mono,
                fontSize: 8,
                padding: '0 3px',
                borderRadius: 3,
                color: premium.accent.light,
                background: 'rgba(198,167,104,0.14)',
              }}
            >{macro.name.slice(0, 3)}{Math.round(value * 100)}</span>
          ))}
        </div>
      )}
      {/* Inserts */}
      <Section
        label="INSERTS"
        expanded={insertsOpen}
        onToggle={() => setInsertsOpen((v) => !v)}
      >
        {/* The other door into the same devices.
            The slot pickers below list all fifty by name, which answers
            "which compressor" and not "does this need one".  Picking the
            instrument fills the chain that instrument always wants, in
            order, at settings that do something — see
            `daw/model/instrument-chains.ts`. */}
        {!isMaster && !isVca && (
          <div className="flex items-center gap-0.5">
          <LazySelect
            value=""
            label="악기 체인"
            title={sendRouted
              ? '악기를 고르면 공간계는 공용 Aux 로, 나머지는 인서트로 깔립니다 (기존 인서트는 교체)'
              : '악기를 고르면 그 악기에 꼭 필요한 인서트가 순서대로 깔립니다 (기존 인서트는 교체)'}
            onChange={(e) => {
              const chain = findInstrumentChain(e.target.value);
              if (!chain) return;
              const problems: string[] = [];
              // The SEND flag is the workspace's, not this strip's: the insert
              // rack sets the same one, so turning it on there and loading a
              // chain here routes rather than quietly building a second plate.
              if (sendRouted) {
                let message = '';
                onApply((s) => {
                  const result = loadChainWithSends(s, track.id, chain);
                  problems.push(...result.problems);
                  message = result.message;
                  return result.session;
                });
                for (const problem of problems.slice(0, 3)) onNotify(problem, 'warning');
                if (message) onNotify(`${message} · 설정은 ${chainSource(chain)}`);
                return;
              }
              onApply((s) => {
                const result = loadRack(s, track.id, rackFromChain(chain), 'replace');
                problems.push(...result.problems);
                return result.session;
              });
              for (const problem of problems.slice(0, 3)) onNotify(problem, 'warning');
              onNotify(`${chain.label} 기본 체인 — ${chain.devices
                .map((d) => pluginName(d.pluginId)).join(' → ')}`
                + ` · 설정은 ${chainSource(chain)}`);
            }}
            className="w-full h-5 rounded text-[9px] px-1 border bg-zinc-900 border-zinc-700 text-zinc-300"
          >
            <option value="">악기 체인</option>
            {INSTRUMENT_CHAINS.map((chain) => (
              <option key={chain.id} value={chain.id}>{chain.label} · {chain.english}</option>
            ))}
          </LazySelect>
          {/* The same workspace flag the insert rack sets.  Six voices sharing
              one plate is the reason it exists; six plates is what happens
              without it. */}
          <button
            onClick={toggleSendRouted}
            title={'공간계(리버브 · 딜레이)를 공용 Aux 로 보냅니다 — 같은 기기의 Aux 가 있으면 함께 씁니다.\n'
              + '센드 레벨은 프리셋의 mix 비율에서 계산합니다.'}
            className={`w-8 h-5 rounded text-[8px] border shrink-0 ${sendRouted
              ? 'bg-emerald-600/25 border-emerald-500/50 text-emerald-300'
              : 'bg-zinc-900 border-zinc-700 text-zinc-500'}`}
          >SEND</button>
          </div>
        )}
        {slotsToShow(track.inserts.map((i) => i.slot), insertsOpen).map((slot) => {
          const insert = track.inserts.find((i) => i.slot === slot);
          return (
            <div
              key={slot}
              onContextMenu={(e) => openContextMenu(e,
                insert ? `${slotLetter(slot)} · ${pluginName(insert.pluginId)}` : `${slotLetter(slot)} · 빈 슬롯`,
                insertMenu({
                  pluginName: insert ? pluginName(insert.pluginId) : null,
                  bypassed: insert?.bypass === true,
                  onOpen: () => usePluginWindowStore.getState().open(track.id, slot),
                  onToggleBypass: () => {
                    if (insert) onApply((s) => setInsert(s, track.id, { ...insert, bypass: !insert.bypass }));
                  },
                  onRemove: () => onApply((s) => removeInsert(s, track.id, slot)),
                  onInserts: () => usePluginWindowStore.getState().toggleRack(track.id),
                }))}
              className="flex items-center gap-0.5"
            >
              {/* The letter, because a collapsed list still has to say WHERE a
                  device sits — "the compressor is in C" is how an engineer
                  remembers a chain. */}
              <span className={`w-2 text-[8px] font-mono leading-5 ${insert ? 'text-zinc-500' : 'text-zinc-700'}`}>
                {slotLetter(slot)}
              </span>
              <LazySelect
                value={insert?.pluginId ?? ''}
                label={insert ? pluginName(insert.pluginId) : '—'}
                onChange={(e) => {
                  const id = e.target.value;
                  onApply((s) => (id
                    ? setInsert(s, track.id, createInsert(slot, id, pluginName(id), {
                        params: defaultParams(id),
                        latencySamples: pluginLatencySamples(id, defaultParams(id), s.sampleRate),
                      }))
                    : removeInsert(s, track.id, slot)));
                }}
                className={`flex-1 min-w-0 h-5 rounded text-[9px] px-1 border bg-zinc-900 ${
                  insert ? (insert.bypass ? 'border-amber-600/50 text-amber-400' : 'border-zinc-600 text-zinc-200')
                         : 'border-zinc-800 text-zinc-600'}`}
              >
                <option value="">—</option>
                {PLUGINS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </LazySelect>
              {insert && (
                <button
                  title="바이패스"
                  onClick={() => onApply((s) => setInsert(s, track.id, { ...insert, bypass: !insert.bypass }))}
                  className={`w-4 h-5 rounded text-[8px] border ${insert.bypass
                    ? 'bg-amber-600/30 border-amber-500/50 text-amber-300'
                    : 'bg-zinc-900 border-zinc-700 text-zinc-500'}`}
                >B</button>
              )}
            </div>
          );
        })}
        {latency > 0 && (
          <p className="text-[8px] font-mono text-amber-500/80">지연 {latency} smp</p>
        )}
      </Section>

      {/* Sends */}
      <Section
        label="SENDS"
        expanded={sendsOpen}
        onToggle={() => setSendsOpen((v) => !v)}
      >
        {slotsToShow(track.sends.map((x) => x.slot), sendsOpen).map((slot) => {
          const send = track.sends.find((s) => s.slot === slot);
          return (
            <div key={slot} className="space-y-0.5">
              <div className="flex items-center gap-0.5">
                <span className={`w-2 text-[8px] font-mono leading-5 ${send ? 'text-zinc-500' : 'text-zinc-700'}`}>
                  {slotLetter(slot)}
                </span>
                <select
                  value={send?.target ?? ''}
                  onChange={(e) => {
                    const busId = e.target.value;
                    onApply((s) => (busId
                      ? setSend(s, track.id, createSend(slot, busId, { levelDb: -12 }))
                      : removeSend(s, track.id, slot)));
                  }}
                  className={`flex-1 min-w-0 h-5 rounded text-[9px] px-1 border bg-zinc-900 ${
                    send ? 'border-zinc-600 text-emerald-300' : 'border-zinc-800 text-zinc-600'}`}
                >
                  <option value="">—</option>
                  {session.buses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                {send && (
                  <>
                    <button
                      title={send.preFader ? '프리 페이더' : '포스트 페이더'}
                      onClick={() => onApply((s) => setSend(s, track.id, { ...send, preFader: !send.preFader }))}
                      className={`w-6 h-5 rounded text-[8px] border ${send.preFader
                        ? 'bg-sky-600/30 border-sky-500/50 text-sky-300'
                        : 'bg-zinc-900 border-zinc-700 text-zinc-500'}`}
                    >{send.preFader ? 'PRE' : 'PST'}</button>
                    {/* `Send.mute` was honoured by the engine and had no
                        control anywhere — the only way to silence one send was
                        to pull its level to the bottom and lose the setting. */}
                    <button
                      title={send.mute ? '센드 뮤트 해제' : '이 센드만 뮤트'}
                      onClick={() => onApply((s) => setSend(s, track.id, { ...send, mute: !send.mute }))}
                      className={`w-4 h-5 rounded text-[8px] border ${send.mute
                        ? 'bg-red-600/30 border-red-500/50 text-red-300'
                        : 'bg-zinc-900 border-zinc-700 text-zinc-500'}`}
                    >M</button>
                  </>
                )}
              </div>
              {send && (
                <div className="flex items-center gap-1">
                  <input
                    type="range" min={SEND_LEVEL_MIN_DB} max={SEND_LEVEL_MAX_DB}
                    step={0.5} value={send.levelDb}
                    title={`레벨 ${send.levelDb.toFixed(1)} dB`}
                    onPointerDown={() => grab({ kind: 'sendLevel', sendId: send.id })}
                    onPointerUp={() => release({ kind: 'sendLevel', sendId: send.id })}
                    onLostPointerCapture={() => release({ kind: 'sendLevel', sendId: send.id })}
                    onKeyDown={() => grab({ kind: 'sendLevel', sendId: send.id })}
                    onKeyUp={() => release({ kind: 'sendLevel', sendId: send.id })}
                    onChange={(e) => move(
                      { kind: 'sendLevel', sendId: send.id }, parseFloat(e.target.value))}
                    className={`flex-1 min-w-0 h-1 ${send.mute ? 'accent-zinc-600' : 'accent-emerald-500'}`}
                  />
                  {/* Send pan.  Narrower than the level and centre-detented by
                      double-click, because it is the control you want at zero
                      almost always and somewhere else occasionally. */}
                  <input
                    type="range" min={-1} max={1} step={0.02} value={send.pan}
                    title={`센드 팬 ${send.pan === 0 ? 'C' : send.pan < 0 ? `L${Math.round(-send.pan * 100)}` : `R${Math.round(send.pan * 100)}`} (더블클릭 = 센터)`}
                    onDoubleClick={() => onApply((s) => setSend(s, track.id, { ...send, pan: 0 }))}
                    onPointerDown={() => grab({ kind: 'sendPan', sendId: send.id })}
                    onPointerUp={() => release({ kind: 'sendPan', sendId: send.id })}
                    onLostPointerCapture={() => release({ kind: 'sendPan', sendId: send.id })}
                    onKeyDown={() => grab({ kind: 'sendPan', sendId: send.id })}
                    onKeyUp={() => release({ kind: 'sendPan', sendId: send.id })}
                    onChange={(e) => move(
                      { kind: 'sendPan', sendId: send.id }, parseFloat(e.target.value))}
                    className="w-[34px] shrink-0 h-1 accent-sky-400"
                  />
                </div>
              )}
            </div>
          );
        })}
      </Section>

      {/* I/O */}
      <Section label="I/O">
        {!isMaster && !isVca && (
          <select
            value={track.output.kind === 'bus' ? track.output.busId : 'master'}
            onChange={(e) => {
              const value = e.target.value;
              if (value !== 'master' && wouldFeedback(session, track.id, value)) {
                onNotify('피드백 루프가 생겨 라우팅을 취소했습니다', 'error');
                return;
              }
              onApply((s) => setOutput(s, track.id,
                value === 'master' ? { kind: 'master' } : { kind: 'bus', busId: value }));
            }}
            className="w-full h-5 rounded text-[9px] px-1 bg-zinc-900 border border-zinc-700 text-zinc-300"
          >
            <option value="master">Master</option>
            {session.buses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        )}
        {isMaster && (
          /* The master has no output SELECTOR — it is the end of the chain —
             but it still needs the ROW, or every band under I/O drops by its
             height on this strip alone.  That is what left DLY 24 px out while
             INSERTS was 48.

             Text, not a disabled control: a dead dropdown invites a click that
             can never do anything.  `inline-block` on a baseline rather than a
             flex row, because the <select> it stands in for is inline-block
             and a block-level replacement measured this section 2 px shorter
             than the others — the same misalignment in miniature.  After:
             every band boundary matches and the row's own top is 1 px off,
             which is font metrics between a span and a select. */
          <span className="w-full h-5 rounded text-[9px] px-1 inline-block leading-5
                           bg-zinc-900/60 border border-zinc-800 text-zinc-500">
            마스터 출력
          </span>
        )}
        {track.kind === 'aux' && (
          <select
            value={track.input ?? ''}
            onChange={(e) => onApply((s) => updateTrack(s, track.id, (t) => ({
              ...t, input: e.target.value || null,
            })))}
            className="w-full h-5 rounded text-[9px] px-1 bg-zinc-900 border border-zinc-700 text-sky-300"
          >
            <option value="">입력 —</option>
            {session.buses.map((b) => <option key={b.id} value={b.id}>← {b.name}</option>)}
          </select>
        )}
        {/* Once, not twice: this walks the routing graph, and it was being
            walked a second time to fill the tooltip with the same string.

            Amber when it ends in `✕ 끊김`: at 8px and truncated, the one
            reading that matters has to survive being cut off, and a colour
            survives it where the last word does not. */}
        <p className={`text-[8px] font-mono truncate ${signalPath.endsWith(PATH_DEAD_END)
          ? 'text-amber-400'
          : 'text-zinc-700'}`}
           title={signalPath.endsWith(PATH_DEAD_END)
             ? `${signalPath}  —  이 버스를 읽는 리턴 채널이 없어 소리가 마스터까지 가지 않습니다`
             : signalPath}>
          {signalPath}
        </p>
        {compensationSamples > 0 && (
          <p className="text-[8px] font-mono text-sky-500/80">ADC +{compensationSamples}</p>
        )}
      </Section>

      {/* Automation + group/VCA */}
      <div className="px-1.5 py-1 border-b border-zinc-900 space-y-1">
        <select
          value={volumeLane?.mode ?? track.automation[0]?.mode ?? 'read'}
          onChange={(e) => {
            const mode = e.target.value as AutomationMode;
            onApply((s) => {
              // Setting the mode on a track with no lanes yet has to create
              // one, or the selector says "touch" and nothing can be written.
              const withLane = ensureLane(s, track.id, { kind: 'volume' }, mode).session;
              return updateTrack(withLane, track.id, (t) => ({
                ...t,
                automation: t.automation.map((l) => ({ ...l, mode })),
              }));
            });
          }}
          className={`w-full h-5 rounded text-[9px] px-1 bg-zinc-900 border ${
            writingVolume ? 'border-red-500/60 text-red-300'
              : (volumeLane?.mode === 'write' ? 'border-red-800 text-red-400'
                : 'border-zinc-700 text-zinc-400')}`}
          title={isWritingMode(volumeLane?.mode ?? 'read')
            ? '재생 중에 페이더를 잡으면 그 움직임이 레인에 기록됩니다'
            : '기록하려면 touch · latch · write · trim 중 하나로'}
        >
          {AUTOMATION_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <div className="flex items-center gap-1">
          <span className="text-[8px] font-mono text-zinc-600 truncate flex-1">
            {session.groups.filter((g) => g.memberIds.includes(track.id)).map((g) => g.symbol).join('') || '—'}
          </span>
          {!isVca && (
            <select
              value={track.vcaId ?? ''}
              onChange={(e) => onApply((s) => updateTrack(s, track.id, (t) => ({
                ...t, vcaId: e.target.value || null,
              })))}
              className="w-[52px] h-5 rounded text-[8px] px-0.5 bg-zinc-900 border border-zinc-700 text-amber-300"
            >
              <option value="">VCA —</option>
              {session.tracks.filter((t) => t.kind === 'vca').map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          )}
        </div>
      </div>

      {/* Track Delay — ± milliseconds.  Only shown where it can do
          something: a VCA and a folder carry no signal to delay. */}
      {delayMechanism(track) !== 'none' && (
        <div className="px-1.5 py-1 border-b border-zinc-900 flex items-center gap-1">
          <span className="text-[8px] tracking-[0.12em] text-zinc-600 shrink-0">DLY</span>
          <button
            title={delayMechanism(track) === 'signal'
              ? '버스는 앞당길 수 없습니다'
              : '1 ms 먼저'}
            onClick={() => nudgeDelay(-1)}
            className="w-4 h-4 rounded text-[9px] leading-none bg-zinc-900 border border-zinc-700
                       text-zinc-500 shrink-0"
          >◀</button>
          <input
            type="number" step={0.1}
            min={delayMechanism(track) === 'signal' ? 0 : -MAX_TRACK_DELAY_MS}
            max={MAX_TRACK_DELAY_MS}
            value={delayMs}
            onChange={(e) => applyDelay(parseFloat(e.target.value))}
            title={`트랙 딜레이 ${describeDelay(delayMs)}`
              + (delayMechanism(track) === 'signal'
                ? ' — 버스는 신호를 붙잡아 늦추기만 할 수 있습니다'
                : ' — 클립과 노트를 그만큼 옮겨 재생합니다. 오토메이션은 따라가지 않습니다')}
            className={`flex-1 min-w-0 h-5 rounded text-[9px] font-mono text-center bg-zinc-900
                        border ${delayMs === 0 ? 'border-zinc-700 text-zinc-500'
                          : 'border-amber-700/70 text-amber-300'}`}
          />
          <button
            title="1 ms 늦게"
            onClick={() => nudgeDelay(1)}
            className="w-4 h-4 rounded text-[9px] leading-none bg-zinc-900 border border-zinc-700
                       text-zinc-500 shrink-0"
          >▶</button>
        </div>
      )}

      {/* Pan */}
      {!isVca && (
        <div className="px-1.5 py-1 border-b border-zinc-900">
          <input
            type="range" min={-1} max={1} step={0.01} value={shownPan}
            onPointerDown={() => grab({ kind: 'pan' })}
            onPointerUp={() => release({ kind: 'pan' })}
            onLostPointerCapture={() => release({ kind: 'pan' })}
            onKeyDown={() => grab({ kind: 'pan' })}
            onKeyUp={() => release({ kind: 'pan' })}
            onChange={(e) => move({ kind: 'pan' }, parseFloat(e.target.value))}
            className="w-full h-4 accent-zinc-400 [&::-webkit-slider-runnable-track]:h-1"
          />
          <p className="text-[8px] font-mono text-zinc-600 text-center">
            {shownPan === 0 ? 'C' : shownPan < 0 ? `L${Math.round(-shownPan * 100)}` : `R${Math.round(shownPan * 100)}`}
          </p>
        </div>
      )}

      {/* The master's loudness readout.  It used to be the FIRST thing in
          this column, and only on the master, so every shared band below it —
          INSERTS, SENDS, I/O, DLY — sat 48 px lower than the same band on an
          audio strip, and 48 px was not even constant: the block is shorter
          while it says 재생하면 측정합니다 than when it is showing six numbers,
          so the offset moved as soon as playback started.  A mix console is
          read by scanning ACROSS strips, which that made impossible.

          Last in the scroll column it displaces nothing — there is no
          counterpart below it on any other strip to misalign with — and it
          ends up directly above the master fader, which is where a desk puts
          its master meter. */}
      {isMaster && <MasterLoudness />}

      {/* Fader + meter */}
      </div>

      <div className="flex-1 shrink-0 flex gap-1 px-1.5 py-2 min-h-[150px]">
        <input
          type="range" min={-60} max={12} step={0.1} value={shownVolumeDb}
          onPointerDown={() => grab({ kind: 'volume' })}
          onPointerUp={() => release({ kind: 'volume' })}
          onLostPointerCapture={() => release({ kind: 'volume' })}
          onKeyDown={() => grab({ kind: 'volume' })}
          onKeyUp={() => release({ kind: 'volume' })}
          onChange={(e) => move({ kind: 'volume' }, parseFloat(e.target.value))}
          className="daw-fader accent-zinc-300"
          style={{
            writingMode: 'vertical-lr', direction: 'rtl', width: 20, height: '100%',
            accentColor: writingVolume ? 'rgb(248,113,113)' : undefined,
          }}
          title={writingVolume ? '오토메이션 기록 중' : undefined}
        />
        <Meter level={level} onClearHold={() => dawRuntime.clearMeterHold(track.id)} />
        <div className="flex flex-col justify-end gap-1">
          {/* Alt-click is solo-safe, the way Pro Tools and Cubase both put it
              on the solo button — it belongs next to the thing it modifies,
              not in a menu three levels away. */}
          <button
            onClick={(e) => onApply((s) => (e.altKey
              ? toggleSoloSafe(s, track.id)
              : toggleSolo(s, track.id)))}
            title={track.soloSafe
              ? '솔로 세이프 — 다른 트랙 솔로에 뮤트되지 않습니다 (Alt+클릭으로 해제)'
              : '솔로 (Alt+클릭 = 솔로 세이프)'}
            className={`w-5 h-5 rounded text-[9px] ${track.solo
              ? 'bg-yellow-500/30 text-yellow-300'
              : track.soloSafe
                ? 'bg-zinc-900 text-sky-300'
                : 'bg-zinc-900 text-zinc-500'}`}
            style={{
              // A dashed ring rather than another colour: solo-safe is a
              // STANDING property of the channel, and it has to stay readable
              // while the button is also lit for an active solo.
              border: track.soloSafe
                ? '1px dashed rgb(56,189,248)'
                : `1px solid ${track.solo ? 'rgba(234,179,8,0.6)' : 'rgb(63,63,70)'}`,
            }}
          >S</button>
          <button
            onClick={() => onApply((s) => toggleMute(s, track.id))}
            className={`w-5 h-5 rounded text-[9px] border ${track.mute
              ? 'bg-red-600/30 border-red-500/60 text-red-300'
              : 'bg-zinc-900 border-zinc-700 text-zinc-500'}`}
          >M</button>
        </div>
      </div>

      {/* Name plate — pinned: it is how you tell which strip you are on. */}
      <div className="shrink-0 px-1.5 py-1 border-t border-zinc-800" style={{ background: `${track.color}22` }}>
        <div className="flex items-center gap-1 min-w-0">
          <p
            className="text-[10px] truncate flex-1"
            style={{
              color: isFolder ? premium.accent.light : 'rgb(228,228,231)',
              letterSpacing: isFolder ? '0.08em' : undefined,
              fontWeight: isFolder ? 600 : 400,
            }}
            title={isSummingStack(track) ? `${track.name} (합산 스택)` : track.name}
          >{isFolder ? track.name.toUpperCase() : track.name}</p>
          {/* The console needs the way out too: a channel you decided against
              while mixing is decided against here, not back in the arrangement. */}
          {track.kind !== 'master' && (
            <button
              onClick={() => void deleteTracks([track.id])}
              title={isFolder
                ? '이 스택을 지웁니다 — 안의 트랙은 남습니다'
                : '이 채널을 지웁니다'}
              className="shrink-0 w-3.5 h-3.5 rounded text-[10px] leading-none text-zinc-600
                         hover:text-red-300 transition-colors"
              data-testid={`strip-delete-${track.id}`}
            >×</button>
          )}
        </div>
        <p className="text-[9px] font-mono text-zinc-500">
          {shownVolumeDb >= 0 ? '+' : ''}{shownVolumeDb.toFixed(1)}
          {Math.abs(vcaDb) > 0.01 && (
            <span className="text-amber-400"> ({faderDb >= 0 ? '+' : ''}{faderDb.toFixed(1)})</span>
          )}
        </p>
      </div>
    </div>
  );
}

/**
 * BS.1770 on the master bus — momentary, short-term, integrated, true peak.
 *
 * The channel meters answer "will this survive being written to something".
 * This answers "how loud is the record", which is a different question with a
 * different unit, and until now the console could not answer it at all: the
 * numbers existed, in the mastering half of the app, and the mixer had no way
 * to see them while there was still something to do about them.
 *
 * Integrated and LRA are the slow ones and are shown to one decimal; M and S
 * move at 100 ms and are shown the same way so the column does not jitter in
 * width.
 */
function MasterLoudness() {
  const [m, setM] = useState<LiveLoudnessMetrics | null>(null);
  const [state, setState] = useState<'off' | 'starting' | 'on' | 'failed'>('off');
  useEffect(() => {
    const timer = setInterval(() => {
      setM(dawRuntime.masterLoudness());
      setState(dawRuntime.masterLoudnessState());
    }, 100);
    return () => clearInterval(timer);
  }, []);

  const lu = (v: number | undefined): string =>
    (v === undefined || !Number.isFinite(v) ? '−∞' : v.toFixed(1));

  if (state === 'failed') {
    return (
      <div className="mx-1.5 mt-1.5 px-1.5 py-1 rounded border border-red-900/60 bg-red-950/20">
        <p className="text-[8px] text-red-300/80">라우드니스 미터를 열지 못했습니다</p>
      </div>
    );
  }

  const overTp = m !== null && m.truePeakDbtp > -1;
  return (
    <div className="mx-1.5 mt-1.5 px-1.5 py-1 rounded border border-zinc-800 bg-black/30">
      <div className="flex items-baseline justify-between">
        <span className="text-[8px] tracking-[0.12em] text-zinc-600">LUFS</span>
        <button
          onClick={() => { dawRuntime.resetMasterLoudness(); setM(null); }}
          title="적분 라우드니스를 0에서 다시 시작합니다"
          className="relative text-[8px] px-1 rounded border border-zinc-700 text-zinc-500
            hover:text-zinc-300 before:absolute before:-inset-2 before:content-['']"
        >R</button>
      </div>
      {state !== 'on' && m === null ? (
        <p className="text-[9px] font-mono text-zinc-600 py-0.5">
          {state === 'starting' ? '여는 중…' : '재생하면 측정합니다'}
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-x-1 text-[9px] font-mono tabular-nums leading-[1.35]">
          <span className="text-zinc-600">M</span><span className="text-zinc-300 text-right">{lu(m?.momentaryLufs)}</span>
          <span className="text-zinc-600">S</span><span className="text-zinc-300 text-right">{lu(m?.shortTermLufs)}</span>
          <span className="text-zinc-600">I</span><span className="text-amber-300 text-right">{lu(m?.integratedLufs)}</span>
          <span className="text-zinc-600">LRA</span><span className="text-zinc-400 text-right">{lu(m?.loudnessRange)}</span>
          <span className="text-zinc-600">TP</span>
          <span className={`text-right ${overTp ? 'text-red-400' : 'text-zinc-300'}`}>{lu(m?.truePeakDbtp)}</span>
        </div>
      )}
    </div>
  );
}

/**
 * The bus list — the only place a bus can be anything but created.
 *
 * Before this, "+ 버스" was the entire bus interface: a session accumulated
 * `Bus 1`, `Bus 2`, `Bus 3` with no way to say what one was for and no way to
 * remove one.  Two of the three controls here are for fields that already
 * existed and did nothing — the NAME could only ever be the one it was born
 * with, and `channels` was stored, saved and imported while a mono bus
 * rendered identically to a stereo one.
 *
 * Delete says what it is about to disconnect BEFORE it does it.  A bus is
 * referenced from four directions, and the count is the only thing that makes
 * the choice an informed one.
 */
function BusPanel({ session, deadEnds, onApply, onNotify }: {
  session: DawSession;
  deadEnds: readonly DeadEndBus[];
  onApply: (fn: (s: DawSession) => DawSession) => void;
  onNotify: (m: string, t?: 'info' | 'success' | 'warning' | 'error') => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  if (session.buses.length === 0) {
    return (
      <div className="px-3 py-2 border-b border-zinc-800 bg-[#101018]">
        <p className="text-[10px] text-zinc-600">
          버스가 없습니다 — 센드와 서브믹스를 쓰려면 먼저 하나 만드세요.
        </p>
      </div>
    );
  }
  return (
    <div className="px-3 py-2 border-b border-zinc-800 bg-[#101018] flex flex-wrap gap-2">
      {session.buses.map((bus) => {
        const usage = busUsage(session, bus.id);
        const count = busUsageCount(usage);
        const armed = confirming === bus.id;
        // A bus is a routing node and nothing else: without a return channel
        // reading it, everything sent here is discarded.  The panel already
        // had both numbers and spent them on a delete tooltip.
        const dead = deadEnds.find((d) => d.busId === bus.id);
        return (
          <div key={bus.id}
               className={`flex items-center gap-1 rounded border pl-1.5 pr-1 py-1 ${dead
                 ? 'border-amber-600/60 bg-amber-950/30'
                 : 'border-zinc-800 bg-zinc-900/60'}`}>
            <input
              value={bus.name}
              onChange={(e) => onApply((s) => renameBus(s, bus.id, e.target.value))}
              className="w-[88px] h-5 rounded text-[10px] px-1 bg-zinc-950 border border-zinc-800 text-zinc-200"
            />
            <button
              onClick={() => onApply((s) => setBusChannels(s, bus.id, bus.channels === 1 ? 2 : 1))}
              title={bus.channels === 1
                ? '모노 버스 — L+R을 합쳐서 양쪽으로 보냅니다'
                : '스테레오 버스'}
              className={`px-1 h-5 rounded text-[9px] font-mono border ${bus.channels === 1
                ? 'bg-amber-600/25 border-amber-600/50 text-amber-300'
                : 'bg-zinc-900 border-zinc-700 text-zinc-500'}`}
            >{bus.channels === 1 ? 'MONO' : 'ST'}</button>
            {dead && (
              <button
                onClick={() => {
                  // Read back rather than assume: the bus can be gone by the
                  // time this is clicked, and `addReturnChannel` says so.
                  let made: string | null = null;
                  onApply((cur) => {
                    const fixed = addReturnChannel(cur, bus.id);
                    if (!fixed) return cur;
                    made = fixed.trackId;
                    return fixed.session;
                  });
                  onNotify(made === null
                    ? `${bus.name} 은(는) 이미 없습니다`
                    : `${bus.name} 리턴 채널을 만들었습니다 — 이제 마스터로 갑니다`,
                  made === null ? 'warning' : 'success');
                }}
                title={[
                  `${bus.name} 에 들어온 소리가 마스터까지 가지 않습니다.`,
                  '버스는 라우팅 지점일 뿐이어서, 그것을 읽는 리턴 채널이 없으면',
                  '보낸 소리는 그대로 버려집니다.',
                  '',
                  ...(dead.silenced.length > 0
                    ? [`· 들리지 않는 트랙 ${dead.silenced.length}개 — 출력이 이 버스입니다`]
                    : []),
                  ...(dead.deadSends.length > 0
                    ? [`· 아무 일도 하지 않는 센드 ${dead.deadSends.length}개`]
                    : []),
                  '',
                  '눌러서 리턴 채널을 만듭니다.',
                ].join('\n')}
                className="px-1 h-5 rounded text-[9px] border bg-amber-600/25 border-amber-600/60 text-amber-200"
              >리턴 없음 · 만들기</button>
            )}
            <span className="text-[9px] font-mono text-zinc-600 px-0.5" title="이 버스를 참조하는 곳">
              {count}
            </span>
            <button
              onClick={() => {
                if (!armed) { setConfirming(bus.id); return; }
                setConfirming(null);
                onApply((s) => removeBus(s, bus.id));
                onNotify(count > 0
                  ? `${bus.name} 삭제 — 연결 ${count}곳을 정리했습니다`
                  : `${bus.name} 삭제`, 'info');
              }}
              onBlur={() => setConfirming((c) => (c === bus.id ? null : c))}
              title={count > 0
                ? `출력 ${usage.outputs.length} · 입력 ${usage.inputs.length} · 센드 ${usage.sends.length} · 사이드체인 ${usage.sidechains.length}`
                : '아무것도 이 버스를 쓰고 있지 않습니다'}
              className={`px-1 h-5 rounded text-[9px] border ${armed
                ? 'bg-red-600/40 border-red-500/70 text-red-200'
                : 'bg-zinc-900 border-zinc-700 text-zinc-500'}`}
            >{armed ? (count > 0 ? `${count}곳 끊고 삭제?` : '삭제?') : '×'}</button>
          </div>
        );
      })}
    </div>
  );
}

function Section({ label, children, expanded, onToggle }: {
  label: string;
  children: React.ReactNode;
  /** Present only on the slot sections, which can show all five or not. */
  expanded?: boolean;
  onToggle?: () => void;
}) {
  return (
    <div className="px-1.5 py-1 border-b border-zinc-900 space-y-0.5">
      <div className="flex items-center justify-between">
        <p className="text-[8px] tracking-[0.12em] text-zinc-600">{label}</p>
        {onToggle && (
          <button
            onClick={onToggle}
            title={expanded ? '쓰는 슬롯만 보기' : '슬롯 A–E 전부 보기'}
            className={`relative text-[8px] leading-none px-1 rounded border
              before:absolute before:-inset-2 before:content-[''] ${expanded
              ? 'border-zinc-600 text-zinc-300'
              : 'border-zinc-800 text-zinc-600'}`}
          >A–E</button>
        )}
      </div>
      {children}
    </div>
  );
}

/**
 * Post-fader meter: peak and RMS, one bar per side, with an over latch.
 *
 * The bar is the PEAK and the darker fill inside it is the RMS, so the two
 * are readable at once without either pretending to be the other.  The line
 * across both bars is the peak hold; the block above them is the clip light,
 * which stays lit until it is clicked.
 *
 * The numbers under the strip are the hold, in dBFS, because a meter you can
 * only read by eye cannot answer "how much do I pull this down by".
 */
function Meter({ level, onClearHold }: { level: ChannelMeterReading; onClearHold: () => void }) {
  const holdDb = meterDb(level.holdPeak);
  return (
    <div className="flex flex-col items-stretch gap-0.5" style={{ width: 22 }}>
      <button
        onClick={onClearHold}
        title={level.clipped ? '0 dBFS를 넘었습니다 — 클릭해서 리셋' : '피크 홀드 리셋'}
        className={`relative h-1.5 rounded-sm border before:absolute before:-inset-y-2
          before:inset-x-0 before:content-[''] ${level.clipped
          ? 'bg-red-500 border-red-400'
          : 'bg-zinc-900 border-zinc-800'}`}
      />
      <div className="flex-1 flex gap-px">
        <MeterBar db={level.shownDbL} rms={level.rmsL} holdDb={level.shownHoldDb} />
        <MeterBar db={level.shownDbR} rms={level.rmsR} holdDb={level.shownHoldDb} />
      </div>
      <p
        className={`text-[8px] font-mono text-center tabular-nums ${level.clipped
          ? 'text-red-400'
          : 'text-zinc-500'}`}
        title="이 채널이 기록한 최대 피크 (dBFS)"
      >{level.holdPeak > 0 ? (holdDb > -60 ? holdDb.toFixed(1) : '−∞') : '−∞'}</p>
    </div>
  );
}

/**
 * One side of one channel.
 *
 * `db` is the BALLISTIC peak — instant rise, timed fall, computed in the
 * engine off a wall clock.  It used to be computed here, as a fixed decrement
 * per render, which made the fall rate a function of how often React happened
 * to redraw.  The RMS is the raw window value: measured at 0.44 dB of movement
 * between frames, it is already as steady as a smoother would make it.
 */
function MeterBar({ db, rms, holdDb }: { db: number; rms: number; holdDb: number }) {
  const peakPct = meterFraction(db);
  const rmsPct = meterFraction(meterDb(rms));
  const holdPct = meterFraction(holdDb);
  // Thresholds are on a PEAK reading now, so they mean what they say: red is
  // at or over full scale, amber is the last 6 dB of headroom.
  const color = db >= 0 ? 'bg-red-500' : db > -6 ? 'bg-amber-400' : 'bg-emerald-500';
  return (
    <div className="relative flex-1 rounded-sm bg-zinc-900 border border-zinc-800 overflow-hidden">
      <div className={`absolute bottom-0 left-0 right-0 ${color}`} style={{ height: `${peakPct * 100}%` }} />
      <div className="absolute bottom-0 left-0 right-0 bg-black/35" style={{ height: `${rmsPct * 100}%` }} />
      {holdPct > 0 && (
        <div className="absolute left-0 right-0 h-px bg-zinc-100/80" style={{ bottom: `${holdPct * 100}%` }} />
      )}
    </div>
  );
}

function pluginName(id: string): string {
  return PLUGINS.find((p) => p.id === id)?.name ?? id;
}
