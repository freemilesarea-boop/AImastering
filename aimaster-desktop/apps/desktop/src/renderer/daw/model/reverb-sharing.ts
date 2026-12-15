// 이미 걸려 있는 리버브를 하나로 — the aux for the mix you already built.
//
// `chain-sends.ts` puts a chain's tail on an aux AS IT LOADS.  That only helps
// the person who had not loaded it yet.  This is the same move for the mix
// that is already there: six tracks each carrying their own copy of the same
// plate become six sends to one.
//
// ── Why it is worth doing ───────────────────────────────────────────────────
//
// Measured in Electron's Chromium 120, rendering 4 s of audio through N
// convolvers each holding the same 2 s impulse (median of 5, net of an empty
// render):
//
//     convolvers       1       2       4       8
//     net ms        59.4   132.8   281.4   632.3
//     per device    59.4    66.4    70.3    79.0
//
// Not merely linear: the eighth copy costs a third more than the first.  Eight
// tracks sharing one plate is 632 ms of a 4 s budget against 59 — and if they
// were all meant to be in the same room, nothing is lost by it.
//
// SHORTENING THE IMPULSE IS NOT THE ALTERNATIVE, and that was measured too.
// Every room's impulse already ends between −62 and −104 dB below its peak,
// because `irLengthSec` cuts at the room's RT60 and RT60 is the −60 dB point
// by definition.  There is no inaudible tail left to remove: at three quarters
// of its length a cathedral is still at −48.5 dB, which is a tail somebody
// would hear go missing.  The count is the lever, not the length.
//
// ── When two reverbs are the same reverb ────────────────────────────────────
//
// Only when the device and EVERY setting match, with the mix excluded — the
// mix becomes the send level, which is per track and is meant to differ.  A
// plate at 20 % on the lead and 35 % on a double is one plate and two sends.
// A plate whose decay was nudged on one track is two different rooms and is
// left alone: somebody moved that knob on purpose, and a tool that quietly
// averages it has taken a musical decision away.
//
// The send level is not typed here either.  It comes from the same conversion
// `chain-sends.ts` documents — an insert at mix m plays wet m against dry
// (1 − m), and a send into a fully-wet aux must carry the same ratio.

import { findPlugin } from '../engine/plugins.js';
import { fullyWet } from '../edit/region-live.js';
import { detectFeedback } from './routing.js';
import {
  REFUSED_KINDS, firstFreeSendSlot, freeBusName, indexAfter, isSendRoutable,
  sendLevelDbForWet, wetFraction,
} from './chain-sends.js';
import {
  addTrack, createBus, createSend, createTrack, findTrack, setSend, updateTrack,
} from './session-ops.js';
import type {
  BusId, DawSession, Insert, InsertId, Track, TrackId,
} from './types.js';

/** The parameters that become the send level rather than travelling to the aux. */
const MIX_PARAMS: readonly string[] = ['mix', 'mixPct'];

/** One track's share of a group. */
export interface SharedMember {
  trackId: TrackId;
  trackName: string;
  insertId: InsertId;
  /** The fraction the insert was running at. */
  wet: number;
  /** The send level that reproduces that fraction against a fully-wet aux. */
  levelDb: number;
}

/** One device, and every track carrying an identical copy of it. */
export interface SharedGroup {
  pluginId: string;
  /** The device's own name, which is what the aux and its bus are called. */
  name: string;
  /** What every member agrees on, mix excluded — what the aux will load. */
  params: Record<string, number>;
  members: readonly SharedMember[];
}

export interface ReverbSharingPlan {
  /** Groups worth sharing: the same device on two tracks or more. */
  groups: readonly SharedGroup[];
  /**
   * Copies left where they are, with the reason.
   *
   * Reported rather than dropped, because "it did not move my reverb" with no
   * reason given is the same bug as moving it wrongly.
   */
  skipped: readonly string[];
}

/**
 * A key two inserts share exactly when they are the same device, set the same
 * way, with the mix left out.
 *
 * The parameter names are sorted, because two racks that loaded the same
 * preset by different routes can hold the same settings in a different
 * insertion order, and `JSON.stringify` would call those different.
 */
function groupKey(insert: Insert): string {
  const params = Object.entries(insert.params)
    .filter(([id]) => !MIX_PARAMS.includes(id))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([insert.pluginId, insert.sidechainSource, params]);
}

/** The settings that travel to the aux: everything but the mix. */
function paramsWithoutMix(insert: Insert): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, value] of Object.entries(insert.params)) {
    if (!MIX_PARAMS.includes(id)) out[id] = value;
  }
  return out;
}

/** A track whose inserts can be thrown to an aux at all. */
function routableTrack(track: Track): string | null {
  const refused = REFUSED_KINDS[track.kind];
  if (refused !== undefined) return refused;
  // An aux's own reverb IS the shared one; moving it to a second aux would
  // build a return for a return.
  if (track.kind === 'aux') return 'Aux 트랙의 공간계가 이미 공유본입니다';
  return null;
}

/**
 * What could be shared, without touching the session.
 *
 * Pure, because the caller has to be able to say what the button will do
 * before it is pressed — and because every claim worth testing is in here.
 */
export function reverbSharingPlan(session: DawSession): ReverbSharingPlan {
  const byKey = new Map<string, { group: SharedGroup; members: SharedMember[] }>();
  const skipped: string[] = [];
  const note = (name: string, why: string): void => { skipped.push(`${name} — ${why}`); };

  for (const track of session.tracks) {
    const refused = routableTrack(track);
    for (const insert of track.inserts) {
      const descriptor = findPlugin(insert.pluginId);
      const label = `${track.name} · ${descriptor?.name ?? insert.pluginId}`;
      if (!descriptor || !isSendRoutable(insert.pluginId)) continue;
      if (refused !== null) { note(label, refused); continue; }
      // A switched-off device that moved to an aux with an open send would
      // come back ON, which is the one change nobody asked for.
      if (insert.bypass) { note(label, '꺼져 있습니다'); continue; }
      if (insert.external) { note(label, '외부 플러그인입니다'); continue; }
      const wet = wetFraction(insert.pluginId, insert.params);
      if (wet === null) { note(label, '믹스 컨트롤이 없어 센드 레벨을 구할 수 없습니다'); continue; }

      const key = groupKey(insert);
      const member: SharedMember = {
        trackId: track.id,
        trackName: track.name,
        insertId: insert.id,
        wet,
        levelDb: sendLevelDbForWet(wet),
      };
      const hit = byKey.get(key);
      if (hit) { hit.members.push(member); continue; }
      byKey.set(key, {
        group: {
          pluginId: insert.pluginId,
          name: descriptor.name,
          params: paramsWithoutMix(insert),
          members: [],
        },
        members: [member],
      });
    }
  }

  const groups: SharedGroup[] = [];
  for (const { group, members } of byKey.values()) {
    // One copy shared with nobody saves nothing and costs a track.
    if (members.length < 2) continue;
    groups.push({ ...group, members });
  }
  return { groups, skipped };
}

/**
 * The aux already carrying exactly this device, set exactly this way.
 *
 * Matched STRUCTURALLY, the way `chain-sends.ts` matches its own — an aux fed
 * by a bus, carrying this one device — and then on the settings as well, which
 * that one does not need to check and this one does: joining a group to an aux
 * whose decay is different puts the group in a different room.  The aux's mix
 * is excluded because `fullyWet` pinned it on the way in.
 */
function findSharedAux(
  session: DawSession, group: SharedGroup,
): { trackId: TrackId; busId: BusId } | null {
  for (const track of session.tracks) {
    if (track.kind !== 'aux' || track.input === null) continue;
    if (track.inserts.length !== 1) continue;
    const only = track.inserts[0];
    if (!only || only.pluginId !== group.pluginId || only.bypass) continue;
    if (!session.buses.some((b) => b.id === track.input)) continue;
    const mine = JSON.stringify(Object.entries(group.params).sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const theirs = JSON.stringify(Object.entries(paramsWithoutMix(only)).sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    if (mine !== theirs) continue;
    return { trackId: track.id, busId: track.input };
  }
  return null;
}

export interface ReverbSharingResult {
  session: DawSession;
  /** Every aux a group now feeds, whether this call built it or found it. */
  auxTrackIds: readonly TrackId[];
  /** How many insert copies went away. */
  removed: number;
  created: readonly string[];
  reused: readonly string[];
  problems: readonly string[];
  message: string;
}

/**
 * Move every sharable group onto one aux each.
 *
 * The device is carried WHOLE to the aux — the same insert object, with its
 * mix pinned open — rather than rebuilt from its plugin id.  A rebuilt one
 * would come back on factory defaults and put the group in a room nobody
 * chose, and it is exactly the kind of substitution that looks right in a
 * diff.
 */
export function shareReverbs(
  session: DawSession, plan: ReverbSharingPlan = reverbSharingPlan(session),
): ReverbSharingResult {
  let next = session;
  const auxTrackIds: TrackId[] = [];
  const created: string[] = [];
  const reused: string[] = [];
  const problems: string[] = [...plan.skipped];
  let removed = 0;
  let placed = 0;

  for (const group of plan.groups) {
    const source = findTrack(next, group.members[0]!.trackId);
    const template = source?.inserts.find((i) => i.id === group.members[0]!.insertId);
    if (!template) { problems.push(`${group.name} — 원본 인서트를 찾을 수 없습니다`); continue; }

    const existing = findSharedAux(next, group);
    let busId: BusId;
    let auxId: TrackId;
    if (existing) {
      busId = existing.busId;
      auxId = existing.trackId;
      reused.push(group.name);
    } else {
      const bus = createBus(freeBusName(next, group.name));
      const aux = createTrack(group.name, 'aux', { input: bus.id });
      next = addTrack({ ...next, buses: [...next.buses, bus] }, aux,
        indexAfter(next, group.members[0]!.trackId, placed));
      placed++;
      // Slot A, mix pinned open: a send into a device at 25 % mix returns
      // three quarters dry signal through a second path, which is a comb
      // filter rather than a reverb.
      next = updateTrack(next, aux.id, (t) => ({
        ...t, inserts: [fullyWet({ ...template, slot: 0 })],
      }));
      busId = bus.id;
      auxId = aux.id;
      created.push(group.name);
    }
    auxTrackIds.push(auxId);

    for (const member of group.members) {
      // Post-fader, so pulling the channel down pulls its reverb down with it.
      const already = findTrack(next, member.trackId)?.sends.find((s) => s.target === busId);
      let wired = next;
      if (already) {
        wired = setSend(next, member.trackId, {
          ...already, levelDb: member.levelDb, mute: false,
        });
      } else {
        const slot = firstFreeSendSlot(next, member.trackId);
        if (slot === null) {
          problems.push(`${member.trackName} · ${group.name} — 센드 슬롯이 모두 찼습니다`);
          continue;
        }
        wired = setSend(next, member.trackId, createSend(slot, busId, {
          levelDb: member.levelDb, preFader: false,
        }));
      }
      // Reusing an aux is reusing whatever it is already wired to, so the one
      // thing this cannot assume away is an aux that feeds this track back.
      if (detectFeedback(wired).length > 0) {
        problems.push(`${member.trackName} · ${group.name} — 이 Aux 로 보내면 피드백이 생깁니다`);
        continue;
      }
      // The insert goes only once the send is in and proven loop-free: the
      // other order leaves a track with no reverb and no send to one.
      next = updateTrack(wired, member.trackId, (t) => ({
        ...t, inserts: t.inserts.filter((i) => i.id !== member.insertId),
      }));
      removed++;
    }
  }

  return {
    session: next, auxTrackIds, removed, created, reused, problems,
    message: describeSharing(plan, created, reused, removed, problems),
  };
}

/** What the plan would do, in one line, for the button and for the result. */
export function describeSharing(
  plan: ReverbSharingPlan,
  created: readonly string[] = [],
  reused: readonly string[] = [],
  removed = 0,
  problems: readonly string[] = [],
): string {
  if (plan.groups.length === 0) {
    return plan.skipped.length > 0
      ? `공유할 공간계가 없습니다 · ${plan.skipped.join(' · ')}`
      : '같은 설정으로 두 트랙 이상에 걸린 공간계가 없습니다';
  }
  const parts = plan.groups.map((g) => {
    const how = created.includes(g.name) ? '새 Aux' : reused.includes(g.name) ? 'Aux 공유' : '';
    const levels = g.members.map((m) => m.levelDb.toFixed(1)).join('/');
    return `${g.name} ×${g.members.length} → ${levels} dB${how ? ` (${how})` : ''}`;
  });
  const head = removed > 0
    ? `인서트 ${removed}개를 Aux ${plan.groups.length}개로`
    : `${plan.groups.length}개 묶음을 Aux 로 보낼 수 있습니다`;
  const tail = problems.length > 0 ? ` · 남김: ${problems.join(' · ')}` : '';
  return `${head} · ${parts.join(' · ')}${tail}`;
}
