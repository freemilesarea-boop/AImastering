/**
 * Screen 1: Batch Queue Hub
 *
 * - Drag & drop or click to add up to 20 audio files at once
 * - Files appear in the queue with live status
 * - Single style selector applies to all files
 * - "모두 마스터링 시작" processes each file sequentially
 * - Per-item inline: progress bar, WAV download, MP3 download, preview player
 */
import { chainLabel, stampMaster, stampPreview } from '../daw/edit/master-stamp.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDropzone } from 'react-dropzone';
import TopBar from '../components/TopBar.js';
import { useAppStore } from '../stores/appStore.js';
import {
  useAudioStore,
  toStructuredError,
  MAX_QUEUE_SIZE,
} from '../stores/audioStore.js';
import type { QueueItem } from '../stores/audioStore.js';
import type {
  AudioAnalysisResult,
  MasteringStyle,
  LimiterStrength,
  MasteringQuickPreset,
} from '@aimaster/shared-types';
import {
  MASTERING_MODES,
  MASTERING_QUICK_PRESETS,
  LIMITER_STRENGTH_LABELS,
} from '@aimaster/shared-types';
// Hardened URL helper — escapes Korean, spaces, `#`, `?` per-segment so the
// main-side decoder receives the original path unmangled.
// Covered by `pnpm test:phase-e-paths`.
import { toFileUrl } from '../utils/fileUrl.js';
import { LouiPresetSlideOver } from '../components/product/LouiPresetSlideOver.js';
import { getPreset, DEFAULT_PRESET_ID } from '../audio/presets/loui-presets.js';
import { describeTpCeiling, describeTpWaiver } from '@aimaster/shared-types';
import { louiPresetToMasteringOptions, presetTpDecision } from '../audio/presets/preset-to-options.js';
import { getLastUsedPreset, setLastUsedPreset } from '../audio/presets/preset-storage.js';
import { LouiHomeHero } from '../components/home/LouiHomeHero.js';
import AlbumPanel from '../components/AlbumPanel.js';
import { LouiAlbumPresetBar } from '../components/product/LouiAlbumPresetBar.js';
import { loadSongSettings } from '../audio/session/song-settings.js';
import { renderSong } from '../audio/session/render-song.js';
import { parameterModuleName } from '../audio/modules/loui-module-suite.js';
import { loui, louiAlpha } from '../theme/loui-home.js';

// ── Constants ─────────────────────────────────────────────────────────────────

const ACCEPT = {
  'audio/wav':  ['.wav'],
  'audio/flac': ['.flac'],
  'audio/aiff': ['.aiff', '.aif'],
  'audio/mpeg': ['.mp3'],
  'audio/mp4':  ['.m4a'],
};

// ── Icons ─────────────────────────────────────────────────────────────────────

function UploadIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none"
         stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 16V4M8 8l4-4 4 4" />
      <path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
    </svg>
  );
}

function XIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none"
         stroke="currentColor" strokeWidth={1.75} strokeLinecap="round">
      <path d="M3 3l10 10M13 3L3 13" />
    </svg>
  );
}

// ── Mode selector (5 메인 + 2 legacy on Advanced) ────────────────────────────

function ModeSelector({
  selected,
  disabled,
  onChange,
  showLegacy,
}: {
  selected: MasteringStyle;
  disabled: boolean;
  onChange: (s: MasteringStyle) => void;
  showLegacy: boolean;
}) {
  const modes = showLegacy ? MASTERING_MODES : MASTERING_MODES.filter((m) => !m.legacy);
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {modes.map((m) => {
        const active = selected === m.id;
        return (
          <button
            key={m.id}
            disabled={disabled}
            onClick={() => onChange(m.id)}
            title={m.detail}
            className="no-drag py-2.5 px-2.5 rounded-xl text-xs font-medium transition-all text-left
                       disabled:opacity-40 disabled:cursor-not-allowed"
            style={{
              border: `1px solid ${active ? louiAlpha.lav(0.5) : loui.borderSubtle}`,
              background: active ? `linear-gradient(160deg, ${louiAlpha.lav(0.14)}, ${loui.panelElevated})` : loui.panelElevated,
              boxShadow: active ? `0 0 14px -3px ${loui.glowLavender}` : 'none',
              color: active ? '#fff' : '#a1a1aa',
            }}
            onMouseEnter={(e) => { if (!active) e.currentTarget.style.borderColor = louiAlpha.lav(0.28); }}
            onMouseLeave={(e) => { if (!active) e.currentTarget.style.borderColor = loui.borderSubtle; }}
          >
            <div className="flex items-center gap-1.5">
              <span>{m.name}</span>
              {m.legacy && (
                <span className="text-[8px] text-zinc-600 border border-zinc-700 rounded px-0.5">L</span>
              )}
            </div>
            <div className="text-[10px] font-normal mt-0.5" style={{ color: active ? loui.softLavender : '#71717a' }}>{m.hint}</div>
            <div className="text-[9px] font-mono mt-0.5" style={{ color: active ? '#c4b5fd99' : '#52525b' }}>
              {m.targetLufs} LUFS · {m.targetTp} dBTP
            </div>
          </button>
        );
      })}
    </div>
  );
}

// ── Quick preset bar (YouTube / Streaming / KPOP / EDM) ───────────────────────

function QuickPresetBar({
  current,
  disabled,
  onApply,
}: {
  current?: string | undefined;
  disabled: boolean;
  onApply: (p: MasteringQuickPreset) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {MASTERING_QUICK_PRESETS.map((p) => {
        const active = current === p.id;
        const streamingSafe = p.targetLufs <= -13;
        return (
          <button
            key={p.id}
            disabled={disabled}
            onClick={() => onApply(p)}
            className="no-drag py-2.5 px-2.5 rounded-xl text-left transition-all
                       disabled:opacity-40 disabled:cursor-not-allowed"
            style={{
              border: `1px solid ${active ? louiAlpha.lav(0.55) : loui.borderSubtle}`,
              background: active
                ? `linear-gradient(160deg, ${louiAlpha.lav(0.16)}, ${loui.panelElevated})`
                : loui.panelElevated,
              boxShadow: active ? `0 0 16px -3px ${loui.glowLavender}` : 'none',
            }}
            onMouseEnter={(e) => { if (!active) e.currentTarget.style.borderColor = louiAlpha.lav(0.3); }}
            onMouseLeave={(e) => { if (!active) e.currentTarget.style.borderColor = loui.borderSubtle; }}
          >
            <div className="flex items-center gap-1.5">
              <span style={{
                width: 6, height: 6, borderRadius: 999, flexShrink: 0,
                background: active ? loui.primaryLavender : '#3f3f46',
                boxShadow: active ? `0 0 6px ${loui.primaryLavender}` : 'none',
              }} />
              <span className="text-xs font-semibold" style={{ color: active ? '#fff' : '#d4d4d8' }}>{p.name}</span>
            </div>
            <div className="text-[10px] font-mono mt-1" style={{ color: active ? loui.softLavender : '#71717a' }}>
              {p.targetLufs} LUFS · {p.targetTp} dBTP
            </div>
            {streamingSafe && (
              <div className="mt-1 inline-flex text-[8px] font-semibold tracking-wide px-1 py-0.5 rounded"
                   style={{ color: loui.successMint, border: `1px solid ${loui.successMint}55` }}>
                STREAMING-SAFE
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

// ── Slider primitive ─────────────────────────────────────────────────────────

function Slider({
  label, value, min, max, step, unit, hint, disabled, onChange, format,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  hint?: string;
  disabled?: boolean;
  onChange: (v: number) => void;
  format?: (v: number) => string;
}) {
  const display = format ? format(value) : value.toFixed(step >= 1 ? 0 : 1);
  return (
    <div className={`space-y-1.5 ${disabled ? 'opacity-50' : ''}`}>
      <div className="flex justify-between items-baseline text-[11px]">
        <span className="text-zinc-400">{label}</span>
        <span className="font-mono text-sm tabular-nums" style={{ color: loui.softLavender }}>
          {display}<span className="text-[10px] text-zinc-500">{unit ? ` ${unit}` : ''}</span>
        </span>
      </div>
      <input
        type="range"
        min={min} max={max} step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="no-drag w-full h-1.5 cursor-pointer"
        style={{ accentColor: loui.primaryLavender }}
      />
      {hint && <p className="text-[10px] text-zinc-600">{hint}</p>}
    </div>
  );
}

// ── Limiter strength segmented control ───────────────────────────────────────

function LimiterStrengthCtl({
  value, disabled, onChange,
}: {
  value: LimiterStrength;
  disabled: boolean;
  onChange: (v: LimiterStrength) => void;
}) {
  const opts: LimiterStrength[] = ['low', 'medium', 'high'];
  return (
    <div className="space-y-1.5">
      <div className="flex justify-between text-[11px]">
        <span className="text-zinc-400">Limiter Strength</span>
        <span className="font-mono" style={{ color: loui.softLavender }}>{LIMITER_STRENGTH_LABELS[value]}</span>
      </div>
      <div className="grid grid-cols-3 gap-1.5">
        {opts.map((o) => {
          const active = value === o;
          return (
            <button
              key={o}
              disabled={disabled}
              onClick={() => onChange(o)}
              className="no-drag py-1.5 rounded-lg text-[11px] font-medium transition-all
                         disabled:opacity-40 disabled:cursor-not-allowed"
              style={{
                border: `1px solid ${active ? louiAlpha.lav(0.5) : loui.borderSubtle}`,
                background: active ? louiAlpha.lav(0.16) : loui.panelElevated,
                color: active ? '#fff' : '#a1a1aa',
                boxShadow: active ? `0 0 12px -4px ${loui.glowLavender}` : 'none',
              }}
            >
              {LIMITER_STRENGTH_LABELS[o]}
            </button>
          );
        })}
      </div>
      <p className="text-[10px] text-zinc-600">
        High = 음압 강함 + 다이나믹 손상 가능 / Low = 부드럽고 자연스러움
      </p>
    </div>
  );
}

// ── Advanced Settings panel ──────────────────────────────────────────────────

function AdvancedSettingsPanel({ disabled }: { disabled: boolean }) {
  const showAdvanced     = useAudioStore((s) => s.showAdvanced);
  const setShowAdvanced  = useAudioStore((s) => s.setShowAdvanced);
  const options          = useAudioStore((s) => s.options);
  const updateOptions    = useAudioStore((s) => s.updateOptions);

  return (
    <div className="rounded-2xl overflow-hidden" style={{ border: `1px solid ${loui.borderSubtle}`, background: loui.panelElevated }}>
      <button
        onClick={() => setShowAdvanced(!showAdvanced)}
        className="no-drag w-full flex items-center justify-between px-3.5 py-3 text-left
                   text-xs text-zinc-300 hover:text-white transition-colors"
      >
        <span className="flex items-center gap-2 min-w-0">
          <span className="text-[10px] uppercase tracking-[0.14em] font-medium" style={{ color: loui.softLavender }}>고급 설정</span>
          <span className="text-zinc-700">·</span>
          <span className="text-zinc-500 font-mono truncate">
            {options.targetLufs} LUFS · {options.targetTp} dBTP · {LIMITER_STRENGTH_LABELS[options.limiterStrength]}
          </span>
        </span>
        <span className="text-[10px] text-zinc-500 shrink-0">{showAdvanced ? '접기 ▲' : '펼치기 ▼'}</span>
      </button>

      {showAdvanced && (
        <div className="px-3.5 pb-3.5 pt-1 space-y-3.5" style={{ borderTop: `1px solid ${loui.borderSubtle}` }}>
          <Slider
            label="Target LUFS"
            value={options.targetLufs}
            min={-16} max={-7} step={0.5}
            unit="LUFS"
            disabled={disabled}
            hint="-14 = YouTube/Spotify · -11 = streaming loud · -9 = KPOP · -8 = EDM"
            onChange={(v) => updateOptions({ targetLufs: v, targetLufsExplicit: true, quickPreset: undefined })}
          />
          <Slider
            label="True Peak Ceiling"
            value={options.targetTp}
            min={-2.0} max={-0.3} step={0.1}
            unit="dBTP"
            disabled={disabled}
            hint="대부분 플랫폼은 -1.0 dBTP 이하 권장"
            onChange={(v) => updateOptions({ targetTp: v, quickPreset: undefined })}
          />
          <LimiterStrengthCtl
            value={options.limiterStrength}
            disabled={disabled}
            onChange={(v) => updateOptions({ limiterStrength: v, quickPreset: undefined })}
          />

          {/* RC — Decision Engine 자문 pre-correction. 기본은 Stable(기존 동작).
              A/B 청취 검증용이며, 켜도 기존 안전 단계는 그대로 적용된다. */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-zinc-400">Mastering Engine</span>
              <div className="flex gap-1">
                {(['stable', 'rc'] as const).map((mode) => {
                  const active = (options.engineMode ?? 'stable') === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={disabled}
                      aria-pressed={active}
                      onClick={() => updateOptions({ engineMode: mode })}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors
                        ${active
                          ? 'bg-zinc-700 text-zinc-100 border border-zinc-600'
                          : 'bg-[#13131A] text-zinc-500 border border-white/[0.06] hover:text-zinc-300'}
                        disabled:opacity-40 disabled:cursor-not-allowed`}
                    >
                      {mode === 'stable' ? 'Stable' : 'RC'}
                    </button>
                  );
                })}
              </div>
            </div>
            <p className="text-[10px] text-zinc-600 leading-relaxed">
              RC = Decision Engine 자문 보정을 1패스 적용한 뒤 기존 파이프라인 실행.
              안전 클램프·리미터는 그대로 유지됩니다. A/B 청취 검증용.
            </p>
          </div>

          <details className="rounded-lg bg-[#13131A] border border-white/[0.06]">
            <summary className="px-2.5 py-1.5 text-[11px] text-zinc-500 cursor-pointer hover:text-zinc-300 select-none">
              선택 옵션 — Output Gain · Stereo Width · Saturation
            </summary>
            <div className="px-2.5 pb-2.5 pt-1 space-y-2.5">
              <Slider
                label="Output Gain"
                value={options.outputGainDb ?? 0}
                min={-6} max={6} step={0.5}
                unit="dB"
                disabled={disabled}
                hint="limiter 직전 출력 게인"
                onChange={(v) => updateOptions({ outputGainDb: v })}
              />
              <Slider
                label="Stereo Width"
                value={options.stereoWidth ?? 1.0}
                min={0.8} max={1.5} step={0.05}
                unit="x"
                disabled={disabled}
                hint="1.0 = 그대로 / >1 = 더 넓게"
                format={(v) => v.toFixed(2)}
                onChange={(v) => updateOptions({ stereoWidth: v })}
              />
              <Slider
                label="Saturation"
                value={options.saturationAmount ?? 0.2}
                min={0} max={1} step={0.05}
                disabled={disabled}
                hint="고조파 saturation 강도 (0 = off)"
                format={(v) => v.toFixed(2)}
                onChange={(v) => updateOptions({ saturationAmount: v })}
              />
              <button
                disabled={disabled}
                onClick={() => updateOptions({
                  outputGainDb: undefined,
                  stereoWidth: undefined,
                  saturationAmount: undefined,
                })}
                className="no-drag text-[10px] text-zinc-600 hover:text-zinc-400 underline disabled:opacity-40"
              >
                선택 옵션 초기화
              </button>
            </div>
          </details>
        </div>
      )}
    </div>
  );
}

// ── Mini audio player ─────────────────────────────────────────────────────────

function MiniPlayer({
  src,
  isActive,
  onActivate,
}: {
  src: string;
  isActive: boolean;
  onActivate: () => void;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);

  // When another item becomes active, pause this one
  React.useEffect(() => {
    if (!isActive && audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
    }
  }, [isActive]);

  const toggle = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) {
      onActivate();
      void a.play();
    } else {
      a.pause();
    }
  }, [onActivate]);

  const handleSeek = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const a = audioRef.current;
    if (!a || !duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    a.currentTime = ((e.clientX - rect.left) / rect.width) * duration;
  }, [duration]);

  const fmt = (s: number) => `${Math.floor(s / 60)}:${Math.floor(s % 60).toString().padStart(2, '0')}`;

  return (
    <div className="flex items-center gap-2 mt-2 pt-2 border-t border-zinc-800/60">
      <audio
        ref={audioRef}
        src={src}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setProgress(0); }}
        onTimeUpdate={() => {
          const a = audioRef.current;
          if (a && a.duration) setProgress(a.currentTime / a.duration);
        }}
        onLoadedMetadata={() => {
          if (audioRef.current) setDuration(audioRef.current.duration);
        }}
      />

      <button
        onClick={toggle}
        className="no-drag w-7 h-7 flex items-center justify-center rounded-full
                   bg-zinc-700 hover:bg-zinc-600 text-zinc-200 shrink-0 transition-colors"
      >
        {playing ? (
          <svg className="w-3 h-3" viewBox="0 0 12 12" fill="currentColor">
            <rect x="2" y="1.5" width="2.5" height="9" rx="0.5" />
            <rect x="7.5" y="1.5" width="2.5" height="9" rx="0.5" />
          </svg>
        ) : (
          <svg className="w-3 h-3" viewBox="0 0 12 12" fill="currentColor">
            <path d="M3 2l7 4-7 4V2z" />
          </svg>
        )}
      </button>

      <div className="flex-1 space-y-0.5">
        <div
          className="h-1 rounded-full bg-zinc-800 cursor-pointer overflow-hidden"
          onClick={handleSeek}
        >
          <div
            className="h-full rounded-full bg-zinc-500 transition-none"
            style={{ width: `${progress * 100}%` }}
          />
        </div>
        <div className="flex justify-between">
          <span className="text-[9px] font-mono text-zinc-700">{fmt(progress * duration)}</span>
          <span className="text-[9px] font-mono text-zinc-700">{duration ? fmt(duration) : '--:--'}</span>
        </div>
      </div>
    </div>
  );
}

// ── Queue item row ────────────────────────────────────────────────────────────

/** A measured number, or a dash when the render path did not measure one. */
function metricText(v: number | null | undefined, d = 1): string {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—';
}

function QueueRow({
  item,
  activePlayerId,
  onSetActivePlayer,
  onRemove,
  onViewResult,
  onTweak,
  onStudio,
  onSetPreset,
  notify,
}: {
  item: QueueItem;
  activePlayerId: string | null;
  onSetActivePlayer: (id: string) => void;
  onRemove: (id: string) => void;
  onViewResult: (item: QueueItem) => void;
  onTweak: (item: QueueItem) => void;
  onStudio: (item: QueueItem) => void;
  onSetPreset: (id: string, presetId: string | undefined) => void;
  notify: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}) {
  const previewSrc = item.masteringResult?.previewPath
    ? toFileUrl(item.masteringResult.previewPath)
    : '';

  const handleSaveWav = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    const result = item.masteringResult;
    if (!result?.outputPath) return;
    try {
      // The master comes out of the Python engine with no metadata at all.
      // Stamp it on the way out: the record the mix carried in, plus the
      // chain that just ran and the loudness it actually measured.
      const options = useAudioStore.getState().options;
      const after = result.loudnessAfter;
      const bytes = await stampMaster({
        outputPath: result.outputPath,
        sourcePath: item.filePath,
        chain: chainLabel(options.style, options.targetLufs),
        // Stamped only when measured: an unmeasured value written as a
        // number is a number somebody will later read as a measurement.
        loudness: {
          ...(typeof after?.integratedLufs === 'number' ? { integratedLufs: after.integratedLufs } : {}),
          ...(typeof after?.lra === 'number' ? { lra: after.lra } : {}),
          ...(typeof after?.truePeakDbtp === 'number' ? { truePeakDbtp: after.truePeakDbtp } : {}),
        },
        fallbackTitle: item.fileName.replace(/\.[^.]+$/, ''),
        appVersion: __APP_VERSION__,
      });
      const dest = await window.electronAPI!.invoke('daw:bounce-audio', {
        name: item.fileName, data: bytes,
      }) as string | null;
      if (dest) notify('WAV 저장 완료 — 메타데이터 포함', 'success');
    } catch (err) {
      notify(`WAV 저장 실패: ${(err as Error).message}`, 'error');
    }
  }, [item, notify]);

  const handleSaveMp3 = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    const result = item.masteringResult;
    if (!result?.previewPath) return;
    try {
      const options = useAudioStore.getState().options;
      const bytes = await stampPreview({
        outputPath: result.previewPath,
        sourcePath: item.filePath,
        chain: chainLabel(options.style, options.targetLufs),
        fallbackTitle: item.fileName.replace(/\.[^.]+$/, ''),
        appVersion: __APP_VERSION__,
      });
      const dest = await window.electronAPI!.invoke('daw:bounce-audio', {
        name: item.fileName, data: bytes, format: 'mp3',
      }) as string | null;
      if (dest) notify('MP3 저장 완료 — 메타데이터 포함', 'success');
    } catch (err) {
      notify(`MP3 저장 실패: ${(err as Error).message}`, 'error');
    }
  }, [item, notify]);

  const statusDot = {
    pending:   'bg-zinc-700',
    analyzing: 'bg-amber-400 animate-pulse',
    mastering: 'bg-blue-400 animate-pulse',
    done:      'bg-emerald-400',
    error:     'bg-red-400',
  }[item.status];

  const statusLabel = {
    pending:   '대기',
    analyzing: '분석 중',
    mastering: item.progressStage || '처리 중',
    done:      '완료',
    error:     '오류',
  }[item.status];

  return (
    <div className={`rounded-xl border p-3 transition-colors
                     ${item.status === 'done'
                       ? 'border-white/[0.12] bg-surface-800/70'
                       : item.status === 'error'
                         ? 'border-red-900/40 bg-red-950/10'
                         : 'border-white/[0.08] bg-surface-800/50'
                     }`}
    >
      {/* Row 1: file name + status + tweak + remove */}
      <div className="flex items-center gap-2.5">
        <div className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDot}`} />
        <span className="text-xs text-zinc-300 truncate">{item.fileName}</span>
        {/* Which one is this?  Two rows can carry the same name — the song as
            delivered and the song as remixed — and the difference is the whole
            question when you are deciding what to release. */}
        <span
          className={`shrink-0 px-1.5 py-px rounded text-[9px] font-medium tracking-wide ${
            item.origin === 'mix'
              ? 'bg-violet-500/15 text-violet-300 border border-violet-500/30'
              : 'bg-zinc-700/40 text-zinc-500 border border-zinc-600/40'}`}
          title={item.origin === 'mix'
            ? 'DAW 에서 믹스한 것을 마스터링으로 보낸 결과입니다'
            : '홈 화면에서 불러온 원본 파일입니다'}
        >
          {item.origin === 'mix' ? 'DAW 믹스' : '원본'}
        </span>
        <span className="flex-1" />
        <span className="text-[10px] text-zinc-600 shrink-0">{statusLabel}</span>
        {/* Per-file preset selector (pending only) */}
        {item.status === 'pending' && (
          <select
            value={item.presetId ?? ''}
            onChange={(e) => onSetPreset(item.id, e.target.value || undefined)}
            onClick={(e) => e.stopPropagation()}
            className="no-drag shrink-0 text-[10px] rounded px-1 py-0.5 border appearance-none"
            style={{ maxWidth: 100, background: '#1c1c24', borderColor: 'rgba(167,139,250,0.25)', color: '#a1a1aa' }}
            title="이 파일에 적용할 프리셋 (비워두면 전역 설정 사용)"
          >
            <option value="">전역 설정</option>
            {[
              { id: 'ai-pop',           label: 'AI Pop' },
              { id: 'kpop-loud',        label: 'K-Pop Loud' },
              { id: 'streaming-pro',    label: 'Streaming' },
              { id: 'youtube-safe',     label: 'YouTube' },
              { id: 'lofi-warm',        label: 'Lo-Fi Warm' },
              { id: 'edm-wide',         label: 'EDM Wide' },
              { id: 'ballad-vocal',     label: 'Ballad' },
              { id: 'piano-natural',    label: 'Piano' },
              { id: 'vintage-soft',     label: 'Vintage' },
              { id: 'mono-safe-shorts', label: 'Mono Safe' },
            ].map(({ id, label }) => (
              <option key={id} value={id}>{label}</option>
            ))}
          </select>
        )}
        {(item.status === 'pending' || item.status === 'error') && (
          <button
            onClick={(e) => { e.stopPropagation(); onTweak(item); }}
            className="no-drag shrink-0 text-[11px] font-medium rounded-md px-2 py-1 transition-colors"
            style={{ color: loui.softLavender, border: `1px solid ${louiAlpha.lav(0.3)}`, background: louiAlpha.lav(0.08) }}
            title="원본을 들으며 설정을 조절하고 버전을 만듭니다"
          >
            조절하며 듣기
          </button>
        )}
        {item.status !== 'analyzing' && item.status !== 'mastering' && (
          <button
            onClick={(e) => { e.stopPropagation(); onStudio(item); }}
            className="no-drag shrink-0 text-[11px] font-medium rounded-md px-2 py-1 transition-colors"
            style={item.studioSavedAt !== undefined ? {
              color: loui.successMint,
              border: `1px solid ${loui.successMint}55`,
              background: `${loui.successMint}14`,
            } : {
              color: loui.softLavender,
              border: `1px solid ${louiAlpha.lav(0.3)}`,
              background: louiAlpha.lav(0.08),
            }}
            title={item.status === 'done' && item.renderedPath !== undefined
              // After a render the row reports what happened rather than
              // what was promised.  A finished row that says 'classic' had
              // no saved settings to use; one that says 'studio' proves
              // they were used.
              ? (item.renderedPath === 'studio'
                  ? '이 마스터는 저장된 스튜디오 설정으로 렌더링되었습니다.'
                  : '저장된 스튜디오 설정이 없어 기본 체인으로 렌더링되었습니다.')
              : item.studioSavedAt !== undefined
              // The whole point of saving is that the render will use it,
              // so the row says so rather than only marking the file.
              ? `저장된 스튜디오 설정이 있습니다 (${new Date(item.studioSavedAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}). 마스터링에 이 설정이 사용됩니다.`
              : '전체 모듈 랙에서 체인을 직접 구성합니다 (De-noise · Dynamic EQ · Multiband · Exciter · Tape …)'}
          >
            {item.status === 'done' && item.renderedPath === 'studio'
              ? '스튜디오 적용됨'
              : item.studioSavedAt !== undefined ? '스튜디오 ✓' : '스튜디오'}
          </button>
        )}
        {/* The toast at the end of the batch is gone in 3.5 s and the
            question comes back later — "why does track 3 sound different?"
            So the row keeps the answer.  It appears only when there IS one:
            a song the album preset reached completely has nothing to say. */}
        {item.status === 'done' && (item.layered?.kept.length ?? 0) > 0 && (
          <span
            className="no-drag shrink-0 text-[11px] font-medium rounded-md px-2 py-1"
            style={{
              color: loui.warningAmber,
              border: `1px solid ${loui.warningAmber}55`,
              background: `${loui.warningAmber}14`,
            }}
            title={`이 곡은 아래 모듈에서 앨범 프리셋 대신 곡 자신의 설정을 썼습니다.\n`
              + `${(item.layered?.kept ?? []).map(parameterModuleName).join(', ')}\n\n`
              + '모듈의 파라미터가 하나라도 기본값과 다르면 그 모듈은 곡이 차지한 것으로 보고, '
              + '앨범 프리셋은 그 모듈을 건너뜁니다. 앨범 프리셋을 따르게 하려면 '
              + '스튜디오에서 해당 모듈을 기본값으로 되돌리세요.'}
          >앨범 {item.layered?.kept.length}개 미적용</span>
        )}
        {(item.status === 'pending' || item.status === 'error') && (
          <button
            onClick={(e) => { e.stopPropagation(); onRemove(item.id); }}
            className="no-drag w-4 h-4 text-zinc-700 hover:text-zinc-400 transition-colors shrink-0"
          >
            <XIcon className="w-full h-full" />
          </button>
        )}
      </div>

      {/* Progress bar (mastering only) */}
      {item.status === 'mastering' && (
        <div className="mt-2">
          <div className="h-1 rounded-full bg-zinc-800 overflow-hidden">
            <div
              className="h-full rounded-full bg-blue-500/70 transition-all duration-300"
              style={{ width: `${item.progress}%` }}
            />
          </div>
        </div>
      )}

      {/* Error message */}
      {item.status === 'error' && item.error && (
        <p className="mt-1.5 text-[11px] text-red-400 leading-snug">
          {item.error.userMessage}
          {item.error.code === 'UNKNOWN' && item.error.devDetail !== item.error.userMessage && (
            <span className="block mt-0.5 text-red-500/70 break-all">[{item.error.devDetail}]</span>
          )}
        </p>
      )}

      {/* What the engine noticed about the FILE, as opposed to about the run.
          `analyze` has always returned these — Korean, written for the user —
          and until shared-types declared the field nothing could read them.
          Measured on a mono 22.05 kHz wav: three warnings crossed the wire and
          the user was told none of them.  Shown here because this is where the
          file is, and before the master is the only time they are useful. */}
      {(item.analysis?.warnings?.length ?? 0) > 0 && (
        <ul
          data-testid="analysis-warnings"
          className="mt-1.5 space-y-0.5 text-[11px] leading-snug list-disc pl-4 text-amber-200/80"
        >
          {item.analysis!.warnings.map((w) => (
            <li key={w.code} className={w.level === 'error' ? 'text-red-300' : ''}>
              {w.userMessage}
            </li>
          ))}
        </ul>
      )}

      {/* Done: LUFS info + download buttons + preview */}
      {item.status === 'done' && item.masteringResult && (
        <>
          {/* Stats.
              `loudnessAfter` is null when the render path measured nothing,
              and `lra` is null on the offline chain path, which measures
              loudness and true peak and not a range.  A dash says that; a
              0.0 would say the master has no dynamics. */}
          <div className="mt-2 flex gap-3 text-[10px] font-mono text-zinc-600">
            <span>
              {metricText(item.masteringResult.loudnessAfter?.integratedLufs)} LUFS
            </span>
            <span>
              TP {metricText(item.masteringResult.loudnessAfter?.truePeakDbtp)} dBTP
            </span>
            <span>
              LRA {metricText(item.masteringResult.loudnessAfter?.lra)} LU
            </span>
          </div>

          {/* Buttons */}
          <div className="mt-2 flex gap-2">
            <button
              onClick={handleSaveWav}
              className="no-drag flex-1 py-1.5 rounded-lg text-[11px] font-medium
                         bg-zinc-700 hover:bg-zinc-600 text-zinc-200 transition-colors"
            >
              WAV 저장
            </button>
            <button
              onClick={handleSaveMp3}
              disabled={!previewSrc}
              className="no-drag flex-1 py-1.5 rounded-lg text-[11px] font-medium
                         bg-zinc-800 hover:bg-zinc-700 text-zinc-400 transition-colors
                         disabled:opacity-40 disabled:cursor-not-allowed"
            >
              MP3 저장
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); onViewResult(item); }}
              className="no-drag px-3 py-1.5 rounded-lg text-[11px]
                         border border-zinc-700 text-zinc-500 hover:text-zinc-300
                         hover:border-zinc-600 transition-colors"
            >
              상세
            </button>
          </div>

          {/* Mini player */}
          {previewSrc && (
            <MiniPlayer
              src={previewSrc}
              isActive={activePlayerId === item.id}
              onActivate={() => onSetActivePlayer(item.id)}
            />
          )}
        </>
      )}
    </div>
  );
}

// ── Drop zone (used in both empty and queue states) ────────────────────────────

function DropZone({
  onFiles,
  isDisabled,
  compact,
}: {
  onFiles: (paths: string[]) => void;
  isDisabled: boolean;
  compact: boolean;
}) {
  const onDrop = useCallback(
    (accepted: File[]) => {
      const paths = accepted.map((f) => (f as File & { path: string }).path).filter(Boolean);
      if (paths.length) onFiles(paths);
    },
    [onFiles],
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: ACCEPT,
    maxFiles: MAX_QUEUE_SIZE,
    multiple: true,
    disabled: isDisabled,
    noClick: false,
  });

  if (compact) {
    return (
      <div
        {...getRootProps()}
        className="no-drag flex items-center justify-center gap-2 w-full py-3
                   rounded-xl border border-dashed cursor-pointer transition-all"
        style={{
          borderColor: isDragActive ? louiAlpha.lav(0.6) : loui.borderSubtle,
          background: isDragActive ? louiAlpha.lav(0.08) : 'transparent',
          opacity: isDisabled ? 0.4 : 1,
          cursor: isDisabled ? 'not-allowed' : 'pointer',
        }}
      >
        <input {...getInputProps()} />
        <UploadIcon className="w-4 h-4" />
        <span className="text-xs text-zinc-500">
          {isDragActive ? '파일을 놓으세요' : '파일 추가 (드래그 또는 클릭)'}
        </span>
      </div>
    );
  }

  return (
    <div
      {...getRootProps()}
      className="no-drag relative flex flex-col items-center justify-center
                 w-full rounded-2xl border-2 border-dashed transition-all duration-200
                 cursor-pointer select-none overflow-hidden"
      style={{
        minHeight: 230,
        borderColor: isDisabled ? loui.borderSubtle : isDragActive ? louiAlpha.lav(0.7) : louiAlpha.lav(0.25),
        background: isDragActive
          ? `radial-gradient(120% 120% at 50% 0%, ${louiAlpha.lav(0.16)}, ${loui.panelElevated})`
          : loui.panelElevated,
        transform: isDragActive ? 'scale(1.005)' : 'none',
        cursor: isDisabled ? 'not-allowed' : 'pointer',
        boxShadow: isDragActive ? `0 0 36px -8px ${loui.glowLavender}` : 'none',
      }}
    >
      <input {...getInputProps()} />
      {/* Ambient lavender glow */}
      <div aria-hidden style={{
        position: 'absolute', bottom: -50, left: '50%', transform: 'translateX(-50%)',
        width: 260, height: 120, background: loui.glowLavender, filter: 'blur(56px)',
        opacity: isDragActive ? 0.7 : 0.35, pointerEvents: 'none', transition: 'opacity 200ms',
      }} />
      {isDragActive ? (
        <div className="relative flex flex-col items-center gap-3">
          <svg className="w-10 h-10" style={{ color: loui.primaryLavender }} viewBox="0 0 24 24" fill="none"
               stroke="currentColor" strokeWidth={1.5} strokeLinecap="round">
            <path d="M2 12h2M20 12h2M6 8v8M18 8v8M10 5v14M14 5v14" />
          </svg>
          <p className="text-sm" style={{ color: loui.softLavender }}>파일을 놓으세요</p>
        </div>
      ) : (
        <div className="relative flex flex-col items-center gap-3 pointer-events-none">
          <span style={{
            width: 56, height: 56, borderRadius: 16,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            background: louiAlpha.lav(0.12), border: `1px solid ${louiAlpha.lav(0.28)}`,
            color: loui.primaryLavender,
          }}>
            <UploadIcon className="w-7 h-7" />
          </span>
          <div className="text-center">
            <p className="text-sm text-zinc-200">
              오디오 파일을 끌어다 놓거나&nbsp;
              <span style={{ color: loui.softLavender }} className="underline underline-offset-2">클릭해서 선택</span>
            </p>
            <p className="mt-1.5 text-xs text-zinc-500">
              WAV · FLAC · AIFF · MP3 · M4A &nbsp;·&nbsp; 최대 {MAX_QUEUE_SIZE}곡
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

// ── HomePage ──────────────────────────────────────────────────────────────────

export default function HomePage() {
  const setPage  = useAppStore((s) => s.setPage);
  const notify   = useAppStore((s) => s.notify);

  const {
    queue,
    isBatchRunning,
    options,
    showAdvanced,
    addFilesToQueue,
    removeFromQueue,
    clearQueue,
    updateQueueItem,
    setIsBatchRunning,
    albumPresetId,
    setAlbumPreset,
    refreshStudioSaved,
    setStyle,
    updateOptions,
    // single-file compat (for ResultPage navigation)
    setFile,
    setAnalysis,
    setMasteringResult,
  } = useAudioStore();

  const [activePlayerId, setActivePlayerId] = useState<string | null>(null);

  // Which queued songs carry saved Studio work.  Re-read on mount because
  // the Studio writes to storage, not to this store — coming back from it
  // is exactly when this display is stale.
  useEffect(() => { refreshStudioSaved(); }, [refreshStudioSaved, queue.length]);
  const savedCount = queue.filter((i) => i.studioSavedAt !== undefined).length;

  // Official Loui preset browser (quick style selection before mastering).
  const [presetBrowserOpen, setPresetBrowserOpen] = useState(false);
  const [activePresetId, setActivePresetId] = useState<string | undefined>(undefined);
  const [previousPresetId, setPreviousPresetId] = useState<string | undefined>(undefined);
  const [lastUsedPresetId] = useState<string | undefined>(() => getLastUsedPreset() ?? undefined);

  // Selecting a Loui preset maps its renderable params into the master
  // options (style / loudness / ceiling / width / limiter strength).  No
  // master is triggered — the user still presses Master to apply.
  const handlePresetSelect = useCallback((id: string) => {
    const preset = getPreset(id);
    if (!preset) return;
    setPreviousPresetId(activePresetId);
    setActivePresetId(id);
    setLastUsedPreset(id);
    const o = louiPresetToMasteringOptions(preset);
    // The preset's ceiling may have been held to what its own loudness
    // requires, or deliberately left loose because its style is waived.  Say
    // which rather than changing — or not changing — an export setting in
    // silence.
    const tp = presetTpDecision(preset);
    const note = describeTpCeiling(tp) ?? describeTpWaiver(tp);
    if (note) notify(note, tp.waivedCeiling === null ? 'info' : 'warning');
    updateOptions({
      style:           o.style,
      targetLufs:      o.targetLufs,
      targetTp:        o.targetTp,
      stereoWidth:     o.stereoWidth,
      limiterStrength: o.limiterStrength,
      quickPreset:     undefined,
    });
  }, [activePresetId, updateOptions, notify]);

  // ── Add files ─────────────────────────────────────────────────────────
  const handleFiles = useCallback((paths: string[]) => {
    addFilesToQueue(paths);
  }, [addFilesToQueue]);

  const handleOpenMulti = useCallback(async () => {
    const paths = await window.electronAPI!.invoke('file:open-dialog-multi') as string[] | null;
    if (paths?.length) addFilesToQueue(paths);
  }, [addFilesToQueue]);

  // ── Batch WAV/MP3 download ────────────────────────────────────────────
  const handleBatchSaveWav = useCallback(async () => {
    const wavPaths = queue
      .filter((i) => i.status === 'done' && i.masteringResult?.outputPath)
      .map((i) => i.masteringResult!.outputPath);
    if (!wavPaths.length) return;
    try {
      const res = await window.electronAPI!.invoke('file:batch-save-wav', wavPaths) as { destDir: string; saved: number } | null;
      if (res) notify(`WAV ${res.saved}곡 저장 완료`, 'success');
    } catch (err) {
      notify('WAV 저장 실패', 'error');
    }
  }, [queue, notify]);

  const handleBatchSaveMp3 = useCallback(async () => {
    const mp3Paths = queue
      .filter((i) => i.status === 'done' && i.masteringResult?.previewPath)
      .map((i) => i.masteringResult!.previewPath);
    if (!mp3Paths.length) return;
    const res = await window.electronAPI!.invoke('file:batch-save-wav', mp3Paths) as { destDir: string; saved: number } | null;
    if (res) notify(`MP3 ${res.saved}곡 저장 완료`, 'success');
  }, [queue, notify]);

  // ── Navigate to detail view ───────────────────────────────────────────
  const handleViewResult = useCallback((item: QueueItem) => {
    if (!item.analysis || !item.masteringResult?.outputPath) {
      // eslint-disable-next-line no-console
      console.warn('[HomePage] blocked result navigation: missing result', item.status);
      return;
    }
    // eslint-disable-next-line no-console
    console.log('[HomePage] result navigation allowed — viewResult');
    setFile(item.filePath);
    setAnalysis(item.analysis);
    setMasteringResult(item.masteringResult);
    setPage('result');
  }, [setFile, setAnalysis, setMasteringResult, setPage]);

  // ── Tweak & Listen — open the workspace BEFORE mastering (source preview).
  // Navigates to 'tweak' (NOT 'result') so result page stays exclusively for
  // completed mastering sessions.  masteringResult is NOT required here.
  const handleTweakListen = useCallback((item: QueueItem) => {
    if (!item.filePath) {
      // eslint-disable-next-line no-console
      console.warn('[HomePage] blocked tweak navigation: missing filePath');
      return;
    }
    // eslint-disable-next-line no-console
    console.log('[HomePage] tweak listen allowed -> setPage(\'tweak\')');
    setFile(item.filePath);
    setAnalysis(item.analysis ?? null);
    setMasteringResult(item.masteringResult ?? null);
    setPage('tweak');
  }, [setFile, setAnalysis, setMasteringResult, setPage]);

  // ── Studio — the full module rack.  Same file plumbing as tweak; the
  // difference is the destination, which is a chain editor rather than a
  // source-preview player.
  const handleStudio = useCallback((item: QueueItem) => {
    if (item.filePath) {
      setFile(item.filePath);
      setAnalysis(item.analysis ?? null);
      setMasteringResult(item.masteringResult ?? null);
    }
    setPage('studio');
  }, [setFile, setAnalysis, setMasteringResult, setPage]);

  // ── Batch processing ──────────────────────────────────────────────────
  const handleStartBatch = useCallback(async () => {
    const pending = queue.filter((i) => i.status === 'pending' || i.status === 'error');
    if (!pending.length || isBatchRunning) return;

    setIsBatchRunning(true);

    const albumPreset = albumPresetId ? getPreset(albumPresetId) ?? null : null;

    for (const item of pending) {
      // Declared out here so the catch can release it — see below.
      let cleanupProgress: (() => void) | undefined;
      try {
        // Step 1: Analyze
        updateQueueItem(item.id, { status: 'analyzing' });
        const analysis = await window.electronAPI!.invoke('audio:analyze', item.filePath) as AudioAnalysisResult;
        updateQueueItem(item.id, { analysis, status: 'mastering', progress: 0 });

        // Step 2: Progress listener for this item
        cleanupProgress = window.electronAPI!.on('audio:progress', (msg: unknown) => {
          const m = msg as { percent: number; stage: string };
          updateQueueItem(item.id, { progress: m.percent, progressStage: m.stage });
        });

        // Step 3: Master.
        //
        // Three inputs decide what this song becomes, in priority order:
        // its own saved Studio work, then the album preset chosen for the
        // whole queue, then the per-file preset override, then the global
        // options. `renderSong` settles the first two; the rest is the
        // baseline it starts from.
        const settings = loadSongSettings(item.filePath);
        const presetOverride = item.presetId
          ? louiPresetToMasteringOptions(getPreset(item.presetId)!)
          : null;
        const itemOptions = presetOverride ? { ...options, ...presetOverride } : options;
        const rendered = await renderSong({
          filePath: item.filePath,
          analysis,
          options: itemOptions,
          settings,
          // A per-file override is a deliberate choice for that song, so it
          // outranks the album pick rather than fighting it.
          albumPreset: presetOverride ? null : albumPreset,
        });

        cleanupProgress();
        updateQueueItem(item.id, {
          masteringResult: rendered.result, status: 'done', progress: 100,
          // So the row can say the saved settings actually reached the
          // render, which is the only way a user can tell.
          renderedPath: rendered.path,
          // And the same for the album preset: which of its modules this
          // song took, and which it kept its own.  Only the studio path
          // layers anything, so `layered` is absent on the classic one.
          ...(rendered.layered ? { layered: rendered.layered } : {}),
        });

      } catch (err) {
        // Cleanup on the failure path too. `audio:progress` is one global
        // channel with no request id, so a leaked listener from a failed
        // song keeps writing its progress into that song's row for the rest
        // of the batch.
        cleanupProgress?.();
        updateQueueItem(item.id, { error: toStructuredError(err), status: 'error', progress: 0 });
      }
    }

    setIsBatchRunning(false);
    const finished = useAudioStore.getState().queue.filter((i) => i.status === 'done');
    if (finished.length > 0) notify(`${finished.length}곡 마스터링 완료`, 'success');
    // An album preset is chosen to make one record out of several songs, so
    // the songs it could NOT reach are the thing worth saying at the end —
    // and the end is where the user is looking.  One line each, in the same
    // turn, which is one toast.
    for (const row of finished) {
      const kept = row.layered?.kept ?? [];
      if (kept.length === 0) continue;
      notify(`${row.fileName} — 앨범 프리셋 미적용: ${kept.map(parameterModuleName).join(', ')}`,
        'warning');
    }
  }, [queue, isBatchRunning, options, albumPresetId, updateQueueItem, setIsBatchRunning, notify]);

  // Whether the album panel is open.  Local rather than in the store: it is a
  // view of the queue, and nothing outside this page needs to ask about it.
  const [albumOpen, setAlbumOpen] = useState(false);

  // ── Derived state ─────────────────────────────────────────────────────
  const pendingCount  = queue.filter((i) => i.status === 'pending' || i.status === 'error').length;
  const doneCount     = queue.filter((i) => i.status === 'done').length;
  const hasQueue      = queue.length > 0;

  // ── Render ────────────────────────────────────────────────────────────
  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <TopBar />

      {/* Official Loui preset browser — quick style selection (pre-master). */}
      <LouiPresetSlideOver
        open={presetBrowserOpen}
        onClose={() => setPresetBrowserOpen(false)}
        recommendedId={DEFAULT_PRESET_ID}
        {...(activePresetId ? { activeId: activePresetId } : {})}
        {...(previousPresetId ? { previousId: previousPresetId } : {})}
        {...(lastUsedPresetId ? { lastUsedId: lastUsedPresetId } : {})}
        onSelect={handlePresetSelect}
      />

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-2xl mx-auto px-6 py-6 space-y-5 animate-in">

          {/* ── Hero — always visible brand + engine status ───── */}
          <LouiHomeHero engineReady />

          {/* ── Empty state ───────────────────────────────────── */}
          {!hasQueue && (
            <>
              <DropZone onFiles={handleFiles} isDisabled={false} compact={false} />
              <div className="flex items-center gap-3">
                <div className="flex-1 h-px bg-white/5" />
                <button
                  onClick={handleOpenMulti}
                  className="no-drag text-xs text-zinc-500 hover:text-zinc-200 transition-colors"
                >
                  파일 탐색기로 열기
                </button>
                <div className="flex-1 h-px bg-white/5" />
              </div>

              {/* Capability teaser — hints at the AI preset library before upload */}
              <button
                type="button"
                onClick={() => setPresetBrowserOpen(true)}
                className="no-drag w-full flex items-center justify-between gap-3 rounded-2xl px-4 py-3.5 text-left transition-all"
                style={{
                  border: `1px solid ${loui.borderSubtle}`,
                  background: `radial-gradient(120% 140% at 100% 0%, ${louiAlpha.lav(0.10)} 0%, ${loui.panelElevated} 60%)`,
                }}
              >
                <span className="flex items-center gap-3 min-w-0">
                  <span aria-hidden style={{
                    width: 34, height: 34, borderRadius: 10, flexShrink: 0,
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    background: louiAlpha.lav(0.14), border: `1px solid ${louiAlpha.lav(0.3)}`,
                    color: loui.primaryLavender,
                  }}>
                    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
                      <rect x="2" y="2.5" width="5" height="5" rx="1" /><rect x="9" y="2.5" width="5" height="5" rx="1" />
                      <rect x="2" y="8.5" width="5" height="5" rx="1" /><rect x="9" y="8.5" width="5" height="5" rx="1" />
                    </svg>
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-zinc-100">전체 프리셋 둘러보기</span>
                    <span className="block text-[11px] text-zinc-500 truncate">
                      AI Pop · KPOP Loud · AI Vocal Cleaner 등 13개 공식 프리셋 · AI Special 포함
                    </span>
                  </span>
                </span>
                <span style={{ color: loui.softLavender }} className="text-lg shrink-0">›</span>
              </button>
            </>
          )}

          {/* ── Queue view ────────────────────────────────────── */}
          {hasQueue && (
            <>
              {/* Compact drop zone + add more button */}
              <div className="flex gap-2">
                <div className="flex-1">
                  <DropZone
                    onFiles={handleFiles}
                    isDisabled={isBatchRunning || queue.length >= MAX_QUEUE_SIZE}
                    compact
                  />
                </div>
                <button
                  onClick={handleOpenMulti}
                  disabled={isBatchRunning || queue.length >= MAX_QUEUE_SIZE}
                  title={queue.length >= MAX_QUEUE_SIZE
                    ? `큐가 가득 찼습니다 — 한 번에 최대 ${MAX_QUEUE_SIZE}곡`
                    : isBatchRunning ? '처리 중에는 추가할 수 없습니다' : '파일 열기'}
                  className="no-drag px-3 rounded-xl border border-zinc-800 text-xs text-zinc-600
                             hover:border-zinc-700 hover:text-zinc-400 transition-colors
                             disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  열기
                </button>
              </div>

              {/* Queue summary */}
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-zinc-600">
                  {queue.length}곡
                  {/* The two controls above go dead at the limit.  Greyed-out
                      with no reason is the thing that makes people click
                      twice and then wonder; this is the reason. */}
                  {queue.length >= MAX_QUEUE_SIZE && (
                    <span className="text-amber-600 ml-1.5">· 큐가 찼습니다 (최대 {MAX_QUEUE_SIZE}곡)</span>
                  )}
                  {doneCount > 0 && (
                    <span className="text-emerald-500 ml-1.5">· {doneCount}곡 완료</span>
                  )}
                </span>
                <button
                  onClick={clearQueue}
                  disabled={isBatchRunning}
                  className="no-drag text-zinc-700 hover:text-zinc-500 transition-colors
                             disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  전체 삭제
                </button>
              </div>

              {/* File list */}
              <div className="space-y-2">
                {queue.map((item) => (
                  <QueueRow
                    key={item.id}
                    item={item}
                    activePlayerId={activePlayerId}
                    onSetActivePlayer={setActivePlayerId}
                    onRemove={removeFromQueue}
                    onViewResult={handleViewResult}
                    onTweak={handleTweakListen}
                    onStudio={handleStudio}
                    onSetPreset={(id, presetId) => updateQueueItem(id, { presetId })}
                    notify={notify}
                  />
                ))}
              </div>

              {/* Quick presets — YouTube / Streaming / KPOP / EDM */}
              <div>
                <div className="flex items-center justify-between mb-2.5">
                  <p className="text-[10px] uppercase tracking-[0.16em] font-medium" style={{ color: loui.softLavender }}>
                    빠른 프리셋
                  </p>
                  <button
                    type="button"
                    onClick={() => setPresetBrowserOpen(true)}
                    className="no-drag flex items-center gap-1.5 text-[11px] font-medium rounded-lg px-2.5 py-1.5 transition-all"
                    style={{ color: loui.softLavender, border: `1px solid ${louiAlpha.lav(0.3)}`, background: louiAlpha.lav(0.08) }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = louiAlpha.lav(0.16); e.currentTarget.style.color = '#fff'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = louiAlpha.lav(0.08); e.currentTarget.style.color = loui.softLavender; }}
                  >
                    <svg width={11} height={11} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
                      <rect x="2" y="2.5" width="5" height="5" rx="1" />
                      <rect x="9" y="2.5" width="5" height="5" rx="1" />
                      <rect x="2" y="8.5" width="5" height="5" rx="1" />
                      <rect x="9" y="8.5" width="5" height="5" rx="1" />
                    </svg>
                    전체 프리셋 · AI Special
                  </button>
                </div>
                <QuickPresetBar
                  current={options.quickPreset}
                  disabled={isBatchRunning}
                  onApply={(p) => updateOptions({
                    quickPreset:     p.id,
                    style:           p.style,
                    targetLufs:      p.targetLufs,
                    targetLufsExplicit: true,
                    targetTp:        p.targetTp,
                    limiterStrength: p.limiterStrength,
                  })}
                />
              </div>

              {/* Mode selector — 5 메인 + 2 legacy(Advanced 펼침 시) */}
              <div>
                <p className="text-[10px] uppercase tracking-[0.16em] font-medium mb-2.5" style={{ color: loui.softLavender }}>
                  빠른 모드
                </p>
                <ModeSelector
                  selected={options.style}
                  disabled={isBatchRunning}
                  showLegacy={showAdvanced}
                  onChange={(s) => {
                    // 모드 선택 시 권장 LUFS / TP / limiter 동기화
                    const m = MASTERING_MODES.find((x) => x.id === s);
                    if (m) {
                      updateOptions({
                        style:           s,
                        targetLufs:      m.targetLufs,
                        targetTp:        m.targetTp,
                        limiterStrength: m.limiterStrength,
                        quickPreset:     undefined,
                      });
                    } else {
                      setStyle(s);
                    }
                  }}
                />
              </div>

              {/* Advanced sliders — LUFS / TP / Limiter / 선택 옵션 */}
              <AdvancedSettingsPanel disabled={isBatchRunning} />

              {/* The finishing pass for the whole queue.  Sits directly
                  above the start button because it is the last thing
                  decided before the render runs. */}
              {queue.length > 0 && (
                <LouiAlbumPresetBar
                  selectedId={albumPresetId}
                  onSelect={setAlbumPreset}
                  savedCount={savedCount}
                  totalCount={queue.length}
                  disabled={isBatchRunning}
                />
              )}

              {/* Start button — primary lavender CTA */}
              {pendingCount > 0 && (
                <button
                  onClick={handleStartBatch}
                  disabled={isBatchRunning}
                  className="no-drag w-full py-3.5 rounded-2xl text-sm font-semibold transition-all
                             flex items-center justify-center gap-2
                             disabled:cursor-not-allowed"
                  style={isBatchRunning ? {
                    background: loui.panelElevated,
                    color: loui.softLavender,
                    border: `1px solid ${louiAlpha.lav(0.3)}`,
                  } : {
                    background: `linear-gradient(135deg, ${loui.activeViolet}, ${loui.primaryLavender})`,
                    color: '#0E0E14',
                    boxShadow: `0 6px 20px -6px ${loui.glowLavender}, 0 0 0 1px ${louiAlpha.lav(0.4)}`,
                  }}
                  onMouseEnter={(e) => { if (!isBatchRunning) e.currentTarget.style.filter = 'brightness(1.08)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.filter = 'none'; }}
                >
                  {isBatchRunning ? (
                    <>
                      <span aria-hidden className="animate-spin" style={{
                        width: 13, height: 13, borderRadius: 999,
                        border: `2px solid ${louiAlpha.lav(0.3)}`, borderTopColor: loui.primaryLavender,
                        display: 'inline-block',
                      }} />
                      마스터링 처리 중…
                    </>
                  ) : (
                    <>
                      <svg width={15} height={15} viewBox="0 0 16 16" fill="currentColor"><path d="M4 2.5l9 5.5-9 5.5V2.5z" /></svg>
                      마스터링 시작 ({pendingCount}곡)
                    </>
                  )}
                </button>
              )}

              {/* Batch download — shown as soon as ≥1 item is done */}
              {doneCount > 0 && !isBatchRunning && (
                <div className="space-y-2">
                  <p className="text-[10px] text-zinc-600 uppercase tracking-wider">일괄 저장</p>
                  <div className="flex gap-2">
                    <button
                      onClick={handleBatchSaveWav}
                      className="no-drag flex-1 py-2 rounded-xl text-xs font-medium
                                 bg-zinc-700 hover:bg-zinc-600 text-zinc-200 transition-colors"
                    >
                      전체 WAV 저장 ({doneCount}곡)
                    </button>
                    <button
                      onClick={handleBatchSaveMp3}
                      className="no-drag flex-1 py-2 rounded-xl text-xs font-medium
                                 bg-zinc-800 hover:bg-zinc-700 text-zinc-400 transition-colors"
                    >
                      전체 MP3 저장 ({doneCount}곡)
                    </button>
                  </div>
                </div>
              )}

              {/* Two or more finished masters is an album's worth — offer it
                  there rather than making anyone go looking for the feature. */}
              {doneCount >= 2 && !isBatchRunning && (
                <button
                  onClick={() => setAlbumOpen(true)}
                  className="no-drag w-full py-2.5 rounded-xl text-xs font-medium
                             border border-indigo-500/40 text-indigo-300
                             hover:border-indigo-400 hover:text-indigo-200 transition-colors"
                  data-testid="open-album"
                >
                  앨범으로 묶기 ({doneCount}곡) · 순서 · 간격 · 레벨 · 큐시트
                </button>
              )}

              {/* All done CTA */}
              {doneCount > 0 && pendingCount === 0 && !isBatchRunning && (
                <button
                  onClick={clearQueue}
                  className="no-drag w-full py-2.5 rounded-xl text-xs font-medium
                             border border-zinc-800 text-zinc-600
                             hover:border-zinc-700 hover:text-zinc-400 transition-colors"
                >
                  큐 비우기 · 새 파일 추가
                </button>
              )}
            </>
          )}

        </div>
      </div>

      {albumOpen && <AlbumPanel onClose={() => setAlbumOpen(false)} />}
    </div>
  );
}
