// Map a Loui preset → the HomePage MasteringOptions (M2-PRESET-NEXT-1
// follow-up).
//
// HomePage masters via the legacy options model (style / targetLufs /
// targetTp / stereoWidth / limiterStrength).  This bridges the official
// LouiPreset lineup into that flow so users can pick a Loui preset BEFORE
// mastering.  Only the export-renderable params are mapped (loudness /
// ceiling / width / limiter strength) — the same subset the export honours
// — plus a best-fit MasteringStyle, so there is no preview/export drift.

import type { MasteringStyle, LimiterStrength } from '@aimaster/shared-types';
import { applyTpCeiling } from '@aimaster/shared-types';
import type { TpCeilingDecision } from '@aimaster/shared-types';
import type { LouiPreset } from './loui-presets.js';

/** Best-fit legacy MasteringStyle per preset id. */
const STYLE_BY_ID: Record<string, MasteringStyle> = {
  'ai-pop': 'bright',
  'kpop-loud': 'kpop_loud',
  'streaming-pro': 'balanced',
  'youtube-safe': 'balanced',
  'lofi-warm': 'warm',
  'edm-wide': 'loud',
  'ballad-vocal': 'bright',
  'piano-natural': 'natural',
  'vintage-soft': 'warm',
  'ai-vocal-cleaner': 'balanced',
  'cymbal-smooth': 'warm',
  'stereo-repair': 'balanced',
  'mono-safe-shorts': 'punch',
};

function num(p: LouiPreset, mod: 'eq' | 'imager' | 'limiter', id: string, d: number): number {
  const v = p.tuning[mod]?.parameters?.[id];
  return typeof v === 'number' ? v : d;
}

/** Derive limiter strength from the preset's loudness + limiter character. */
function limiterStrength(p: LouiPreset): LimiterStrength {
  const lufs = num(p, 'limiter', 'targetLufs', -14);
  const character = p.tuning.limiter?.parameters?.['character'];
  if (character === 'transparent' || lufs <= -16) return 'low';
  if (character === 'aggressive' || lufs >= -10) return 'high';
  return 'medium';
}

export interface PresetMasteringOptions {
  style: MasteringStyle;
  targetLufs: number;
  targetTp: number;
  stereoWidth: number;
  limiterStrength: LimiterStrength;
}

/**
 * Convert a Loui preset into the renderable MasteringOptions subset
 * HomePage uses.  `stereoWidth` is engine-space (1.0 = passthrough),
 * matching how the export reads width.
 */
/**
 * What the ceiling rule decided for this preset — tightened, waived, or no
 * change.
 *
 * `louiPresetToMasteringOptions` applies the rule unconditionally, because a
 * safety default that depends on a caller remembering to ask is not a default.
 * But deciding in silence is the bug this codebase keeps finding in itself, so
 * the decision is available separately and the screen that applies a preset
 * reports it.
 *
 * Six shipped presets are tightened: targets from -13 down to -8 LUFS, every
 * one carrying a -1.0 dBTP ceiling.  At -8 LUFS that is six loudness units
 * past the point where Spotify's own document asks for -2.0.  `kpop-loud` is
 * the one that is waived instead — see TP_CEILING_WAIVED_STYLES.
 *
 * This returns the whole decision rather than only the tightening it used to,
 * because both outcomes now need saying, and because the export and the UI
 * read the SAME call: a second derivation is how the screen ends up reporting
 * a ceiling the limiter was never given.
 */
export function presetTpDecision(p: LouiPreset): TpCeilingDecision {
  return applyTpCeiling(num(p, 'limiter', 'ceilingDbtp', -1),
                        num(p, 'limiter', 'targetLufs', -14),
                        STYLE_BY_ID[p.id]);
}

export function louiPresetToMasteringOptions(p: LouiPreset): PresetMasteringOptions {
  const targetLufs = num(p, 'limiter', 'targetLufs', -14);
  // A preset carries its own ceiling, and a preset is just data — nothing
  // stopped one pairing a hot target with a loose ceiling.  The rule holds it
  // to whichever is stricter, so the louder presets cannot opt out of the
  // headroom their own loudness requires — except the one style whose whole
  // point is the loudness, which `presetTpDecision` waives by name.
  const targetTp = presetTpDecision(p).tp;
  return {
    style: STYLE_BY_ID[p.id] ?? 'balanced',
    targetLufs,
    targetTp,
    stereoWidth: num(p, 'imager', 'widthPct', 100) / 100,
    limiterStrength: limiterStrength(p),
  };
}
