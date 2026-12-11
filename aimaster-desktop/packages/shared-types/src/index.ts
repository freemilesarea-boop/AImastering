// ── Audio ─────────────────────────────────────────────────────────────────────

/**
 * 장르. 사용자가 고르는 것은 "어떤 성격으로 마스터링할까"가 아니라
 * "이 곡이 무엇인가"다.
 *
 * 이유는 취향이 아니라 측정에 있다. 이전에는 어떤 모드를 골라도 밴드 타깃이
 * 항상 빌보드 차트 중위값이었다 (`default_band_match.DEFAULT_PRESET`).
 * 팝에는 맞지만, AI 로파이 49곡을 측정해보니 그 타깃은 로파이에게
 * 프레즌스 +8 dB, 에어 +14 dB 를 요구한다 — 기본 경로가 장르를 지우고 있었다.
 *
 * 각 장르가 무엇에 근거하는지는 엔진의 `app/mastering/genres.py` 에 장르별로
 * 적혀 있다. 측정된 것은 POP(상업 마스터 95곡)과 LOFI(AI 로파이 49곡)뿐이고,
 * KPOP/JPOP 은 차트 타깃을 빌려 쓰며, JAZZ/AMBIENT 는 코퍼스가 없어서
 * 밴드 밸런스를 아예 건드리지 않는다.
 */
export type MasteringGenre =
  | 'pop'
  | 'kpop'
  | 'jpop'
  | 'jazz'
  | 'lofi'
  | 'ambient';

/**
 * 은퇴한 모드 이름들. UI 에서는 사라졌지만 저장된 프로젝트와 설정이 아직
 * 들고 있어서 타입으로 받아준다 — `resolveGenre` 가 장르로 변환한다.
 *
 * 그냥 지우면 조용히 깨진다: 엔진의 스타일 테이블 여덟 개가 모르는 이름에
 * 대해 전부 말없이 'balanced' 로 떨어지기 때문에, 변환되지 않은 이름은
 * 오류가 아니라 "전부 같은 소리"로 나타난다.
 */
export type LegacyMasteringStyle =
  | 'natural'
  | 'balanced'
  | 'bright'
  | 'loud'
  | 'kpop_loud'
  | 'warm'
  | 'punch';

/** 엔진이 받아들이는 값: 장르, 또는 변환 대상인 은퇴한 이름. */
export type MasteringStyle = MasteringGenre | LegacyMasteringStyle;

/** 은퇴한 이름 → 장르. 엔진의 genres.py `legacy_styles` 와 같아야 한다. */
export const LEGACY_STYLE_TO_GENRE: Record<LegacyMasteringStyle, MasteringGenre> = {
  balanced:  'pop',
  natural:   'pop',
  kpop_loud: 'kpop',
  loud:      'kpop',
  punch:     'kpop',
  bright:    'jpop',
  warm:      'lofi',
};

export const MASTERING_GENRES: MasteringGenre[] =
  ['pop', 'kpop', 'jpop', 'jazz', 'lofi', 'ambient'];

export const DEFAULT_MASTERING_GENRE: MasteringGenre = 'pop';

/** 어떤 이름이든 장르로. 모르는 값은 기본 장르로 떨어진다. */
export function resolveGenre(name: string | null | undefined): MasteringGenre {
  if (!name) return DEFAULT_MASTERING_GENRE;
  const key = name.trim().toLowerCase();
  if ((MASTERING_GENRES as string[]).includes(key)) return key as MasteringGenre;
  const mapped = LEGACY_STYLE_TO_GENRE[key as LegacyMasteringStyle];
  return mapped ?? DEFAULT_MASTERING_GENRE;
}

/** 저장된 값이 은퇴한 이름인가 (변환이 일어났는지 알려주기 위해). */
export function isLegacyStyle(name: string | null | undefined): boolean {
  if (!name) return false;
  const key = name.trim().toLowerCase();
  return !(MASTERING_GENRES as string[]).includes(key)
    && key in LEGACY_STYLE_TO_GENRE;
}

/** Brickwall limiter 입력 게인 강도. */
export type LimiterStrength = 'low' | 'medium' | 'high';

/** UI 모드 카드 데이터. */
export interface MasteringModePreset {
  id: MasteringGenre;
  name: string;
  hint: string;
  detail: string;
  targetLufs: number;
  targetTp: number;
  limiterStrength: LimiterStrength;
  legacy?: boolean;
}

export const MASTERING_MODES: MasteringModePreset[] = [
  {
    id: 'pop', name: 'Pop', hint: '차트 밸런스',
    detail: '상업 마스터 95곡의 밴드 중위값을 타깃으로 맞춥니다. 보컬 코덱 아티팩트를 감시합니다.',
    targetLufs: -14, targetTp: -1.0, limiterStrength: 'medium',
  },
  {
    id: 'kpop', name: 'K-Pop', hint: '체감 볼륨',
    detail: '차트 밸런스 + 강한 리미터. 타깃 -9 LUFS, true-peak 실링 면제.',
    targetLufs: -9, targetTp: -1.0, limiterStrength: 'high',
  },
  {
    id: 'jpop', name: 'J-Pop', hint: '선명한',
    detail: '고역 선명도 + 차트 밸런스. -11 LUFS 는 측정값이 아니라 팝과 케이팝 사이의 선택입니다.',
    targetLufs: -11, targetTp: -1.0, limiterStrength: 'medium',
  },
  {
    id: 'jazz', name: 'Jazz', hint: '심벌 보호',
    detail: '하이햇·심벌 대역(9–20 kHz)을 올리지 않습니다. 밴드 밸런스는 건드리지 않습니다 — 재즈 레퍼런스 코퍼스가 없습니다.',
    targetLufs: -14, targetTp: -1.0, limiterStrength: 'low',
  },
  {
    id: 'lofi', name: 'Lo-Fi', hint: '어두운 톤 유지',
    detail: 'AI 로파이 49곡의 측정된 밸런스를 타깃으로 씁니다. 고역과 저역을 올리지 않아 노이즈를 키우지 않습니다.',
    targetLufs: -14, targetTp: -1.0, limiterStrength: 'low',
  },
  {
    id: 'ambient', name: 'Ambient', hint: '최소 개입',
    detail: '고역·저역을 올리지 않고 밴드 밸런스를 건드리지 않습니다. -16 LUFS 는 측정값이 아닙니다.',
    targetLufs: -16, targetTp: -1.0, limiterStrength: 'low',
  },
];

/** YouTube/Streaming/KPOP/EDM 등 빠른 프리셋. */
export interface MasteringQuickPreset {
  id: string;
  name: string;
  description: string;
  style: MasteringStyle;
  targetLufs: number;
  targetTp: number;
  limiterStrength: LimiterStrength;
}

export const MASTERING_QUICK_PRESETS: MasteringQuickPreset[] = [
  { id: 'youtube_safe',   name: 'YouTube Safe',   description: '-14 LUFS / -1.0 dBTP',
    style: 'balanced',  targetLufs: -14, targetTp: -1.0, limiterStrength: 'low'    },
  { id: 'streaming_loud', name: 'Streaming Loud', description: '-11 LUFS / -1.0 dBTP',
    style: 'balanced',  targetLufs: -11, targetTp: -1.0, limiterStrength: 'medium' },
  { id: 'kpop_loud',      name: 'KPOP Loud',      description: '-9 LUFS / -0.8 dBTP',
    style: 'kpop_loud', targetLufs: -9,  targetTp: -0.8, limiterStrength: 'high'   },
  { id: 'edm_loud',       name: 'EDM Loud',       description: '-8 LUFS / -0.5 dBTP',
    style: 'loud',      targetLufs: -8,  targetTp: -0.5, limiterStrength: 'high'   },
];

export const LIMITER_STRENGTH_LABELS: Record<LimiterStrength, string> = {
  low:    'Low',
  medium: 'Medium',
  high:   'High',
};

export interface AudioFileInfo {
  path: string;
  name: string;
  sizeBytes: number;
  durationSec: number;
  sampleRate: number;
  bitDepth: number;
  channels: number;
  format: string;
}

export interface LoudnessStats {
  integratedLufs: number;
  truePeakDbtp: number;
  /**
   * Loudness range, or null when the path that produced this master did not
   * measure one.
   *
   * The offline chain renderer (`audio:master-rust-experimental`, which the
   * Studio path uses) measures integrated LUFS and true peak on its second
   * pass and nothing else.  It used to hand its own metrics object straight
   * across as a `LoudnessStats`, so `lra` was undefined while this type said
   * it was a number, and `lra.toFixed(1)` in the queue row took the whole app
   * to the error boundary.  Null says "not measured" — the one thing a UI can
   * render honestly without inventing a 0 dB range.
   */
  lra: number | null;
  /**
   * Maximum short-term loudness, when the path measured one.
   *
   * Optional because no path ever has: the Python engine's `loudnessAfter`
   * carries integratedLufs / truePeakDbtp / lra / durationSec, and the Rust
   * renderer carries neither.  It was declared required and nothing read it,
   * which is the same lie as `lra` with nobody to notice it.
   */
  shortTermMax?: number;
}

export interface AIDetectionResult {
  harshHighMid: boolean;
  boomyLowEnd: boolean;
  brickwallCompression: boolean;
  stereoImbalance: boolean;
  silenceAtStart: boolean;
  silenceAtEnd: boolean;
  intersampleRisk: boolean;
  upsampleSuspected: boolean;
}

/** One thing the engine noticed about a file, in words meant for the user. */
/**
 * What the engine says about itself — the slice the app reads.
 *
 * `waveform` is the one that matters and the one nothing could see: every
 * number the app shows that is not a loudness figure (band levels, stereo
 * width, crest factor, duration) comes from numpy + soundfile inside the
 * engine, and when those cannot be imported `app/utils/audio_io.py` falls
 * back and the engine KEEPS ANSWERING — `available: false`, every band at
 * -120 dB, which the app reports as a damaged file.  Two PyInstaller specs
 * shipped exactly that, both reached READY, and the only thing that noticed
 * was a packaging smoke step added afterwards.  The app itself could not ask.
 */
export interface EngineEnvInfo {
  environment?: {
    waveform?: {
      available: boolean;
      numpy: string | null;
      soundfile: string | null;
      reason: string | null;
    };
    appVersion?: string;
    ffmpeg?: string | null;
  };
}

export interface EngineWarning {
  /** Machine-readable: NON_STANDARD_SAMPLE_RATE, MONO_INPUT, CLIPPING_DETECTED… */
  code: string;
  level: 'info' | 'warning' | 'error' | string;
  /** Korean, ready to show. */
  userMessage: string;
  /** English detail for the log — never shown to the user. */
  devDetail?: string;
}

/** Measured state of one audio file, as the engine reports it. */
export interface WaveformStats {
  sampleRate: number;
  channels: number;
  durationSec: number;
  rmsDb: { l: number; r: number; overall: number };
  samplePeakDb: { l: number; r: number; overall: number };
  dcOffset: { dbL: number; dbR: number; detected: boolean };
  /** null when the file is mono, or the correlation is not a number. */
  stereoCorrelation: number | null;
  lrBalanceDb: number;
  lrImbalanceDetected: boolean;
  silenceStartMs: number;
  silenceEndMs: number;
  clippingDetected: boolean;
  clippingSamples: number;
  spectralBalance: { lowToMidDb: number; highToMidDb: number } | null;
  warnings: EngineWarning[];
}

export interface AudioAnalysisResult {
  fileInfo: AudioFileInfo;
  loudness: LoudnessStats;
  aiDetection: AIDetectionResult;
  dcOffsetDb: number;
  silenceStartMs: number;
  silenceEndMs: number;
  /**
   * What the engine noticed about this file, in Korean, ready to show.
   *
   * The engine has always sent this — `analyzer.py` computes it next to the
   * loudness measurement — and this type did not declare it, so no code could
   * read it and nothing did.  Measured on a mono 22.05 kHz file: three
   * warnings crossed the wire ("샘플레이트 22050 Hz는 비권장 값입니다…",
   * "모노 파일이 입력되었습니다…", WAVEFORM_DETAIL) and the user was told
   * none of them.  Empty array on a file with nothing worth saying.
   */
  warnings: EngineWarning[];
  /**
   * The full measured picture of the input, which `dcOffsetDb`,
   * `silenceStartMs` and `silenceEndMs` above are three fields of.  Also
   * always sent, also undeclared until now.
   */
  waveform?: WaveformStats;
  /**
   * Lossy-codec damage on the SOURCE, or `null` when it could not be judged.
   *
   * Thresholds were fitted on 20 lossless commercial masters and scored on 20
   * held out: `cutoff < 17_100 Hz` catches MP3 128k 20/20, and the looser
   * `cutoff < 19_104 Hz` adds MP3 192k 20/20 and AAC 128k 19/20 at a 15% false
   * alarm rate on lossless.  Above 192 kbps there is no signal at all — MP3
   * 320k and AAC 256k were flagged at exactly the lossless rate — so the
   * engine returns `damaged: null` rather than claiming a file is clean.
   */
  codecArtifacts?: CodecArtifactVerdict | null;
}

/** The five measured numbers behind a `CodecArtifactVerdict`. */
export interface CodecArtifactFeatures {
  /** Highest frequency still above peak-70 dB. The only one that decides. */
  cutoffHz: number;
  slopeTopDbPerOct: number;
  /**
   * Spectral flatness above 10 kHz.  Reported, NOT thresholded: alone it was
   * the best single feature (98% against MP3 128k) and in combination it adds
   * nothing — a sweep over AND/OR rules at a 90% recall floor landed on the
   * cutoff every time.  An earlier build thresholded it anyway and flagged 7
   * of 40 lossless masters.
   */
  hfFlatness: number;
  dropoutRate: number;
  cutoffSdHz: number;
  sampleRate: number;
  /** A file whose own Nyquist sits under the threshold cannot be judged. */
  bandwidthLimited: boolean;
}

export interface CodecArtifactVerdict {
  /**
   * `true` = damaged, `null` = could not be placed.  Never `false`: nothing in
   * the corpus supports asserting a file is clean, and saying so would repeat
   * the defect that made the database's own NOISE_HIGH label worthless.
   */
  damaged: boolean | null;
  /** Korean, ready to show. The loose tier says not to act on it unattended. */
  label: string;
  reason: string;
  features: CodecArtifactFeatures;
}

export interface MasteringOptions {
  style: MasteringStyle;
  targetLufs: number;
  targetTp: number;
  sampleRate: number;
  bitDepth: number;
  /**
   * How the word length is reduced on export.
   *
   * Written out rather than imported from the renderer's dither module: this
   * package is the boundary between processes and must not depend on either
   * side of it.  The renderer's `DitherMode` is the same four names.
   */
  dither?: 'none' | 'tpdf' | 'shaped' | 'shaped-strong';
  applyAiCorrections: boolean;
  /** v3 — limiter 강도 (low/medium/high). 누락 시 medium. */
  limiterStrength?: LimiterStrength;
  /** v3 — saturation 강도 (0~1). undefined = 모드 기본값. */
  saturationAmount?: number;
  /** v3 — stereo width (1.0 = 그대로). undefined = 모드 기본값. */
  stereoWidth?: number;
  /** v3 — output gain dB (-6~+6). 누락 시 0. */
  outputGainDb?: number;
  /** v3 — dynamic EQ intensity (0=off, 1=full). 누락 시 1.0. */
  dynamicEqIntensity?: number;
  /**
   * RC — mastering engine 선택.
   *   'stable' (기본) : 기존 파이프라인 그대로.
   *   'rc'            : Decision Engine 자문 pre-correction 1패스를 입력 사본에
   *                     적용한 뒤 기존 파이프라인을 그대로 실행 (A/B 청취용).
   * 누락 시 Python 쪽에서 'stable' 로 처리된다.
   */
  engineMode?: MasteringEngineMode;
}

/** RC — 마스터링 엔진 모드. */
export type MasteringEngineMode = 'stable' | 'rc';

export interface EqMoveReport {
  band: string;
  freqHz: number;
  gainDb: number;
  gainStr: string;
  filter: 'bell' | 'highshelf' | 'lowshelf';
  adaptive: boolean;
}

/** v3 — 마스터링 메타 (목표값/적용 게인/리미터 압축 등). */
export interface MasteringMeta {
  mode: MasteringStyle | string;
  targetLufs: number;
  targetTruePeak: number;
  limiterStrength: LimiterStrength;
  appliedGainDb: number;
  limiterReductionDb: number;
  correctionApplied: boolean;
  correctionGainDb: number;
  /**
   * v3.2 — Inter-Sample Peak safety post-processor 가 적용한 정적 down-gain (dB).
   * 0 = 적용 없음. 음수 값 = ceiling 초과 ISP 를 잡기 위해 적용된 게인 감소.
   */
  ispCorrectionDb?: number;
  /**
   * v3.2 — high-LUFS 모드 (loud, kpop_loud) 에서 dynamic loudnorm 의 envelope
   * 출렁임을 막기 위해 사용한 정적 체인 (volume= 정적 게인 매칭) 여부.
   * true 이면 loudnorm pass2 가 사용되지 않고, pre_lufs 측정값 + volume 노드로
   * 정적 매칭이 적용됨. false 이면 기존 loudnorm 2-pass.
   */
  staticChain?: boolean;
  useLinearLoudnorm: boolean;
  targetReached: boolean;
}

export interface AnalysisReport {
  /** v3 — Mastering 모드/목표/실제 결과 메타. */
  mastering?: MasteringMeta;
  eqMoves: EqMoveReport[];
  compressor: {
    style: string;
    thresholdDb: number;
    ratio: number;
    attackMs: number;
    releaseMs: number;
    makeupDb: number;
    estimatedGrDb: number;
  };
  limiter: {
    ceilingDbtp: number;
    preGainDbtp: number;
    appliedGrDb: number;
    preLimLufs: number;
  };
  loudnorm: {
    targetLufs: number;
    measuredBefore: number;
    gainAppliedDb: number;
  };
  spectralBefore: { lowToMidDb: number; highToMidDb: number } | null;
  spectralAfter:  { lowToMidDb: number; highToMidDb: number } | null;
  loudnessBefore: { integratedLufs: number; truePeakDbtp: number; lra: number };
  loudnessAfter:  { integratedLufs: number; truePeakDbtp: number; lra: number };
}

/**
 * v3.2 P2 — before/after metric 비교 row.  UI 가 표 형태로 표시.
 * status: ok = 안전 / warn = 주의 / danger = 재마스터링 권장
 */
export interface MetricComparisonRow {
  key: string;
  label: string;
  unit: string;
  before: number | string | null;
  after:  number | string | null;
  delta:  number | null;
  status: 'ok' | 'warn' | 'danger';
  hint:   string;
}

/** v3.2 P2 — 마스터링 결과 자동 품질 검사 한 항목. */
export interface QualityCheckItem {
  name:    string;
  status:  'ok' | 'warn' | 'danger';
  message: string;
  value?:  number | string | Record<string, unknown> | null;
}

/** v3.2 P2 — 마스터링 결과 자동 품질 검사 리포트. */
export interface QualityCheckReport {
  overall: 'ok' | 'warn' | 'danger';
  summary: string;
  items:   QualityCheckItem[];
}

/** v3.2 P3 — 적용된 Dynamic EQ 한 밴드. */
export interface DynamicEqBand {
  name:      string;
  label:     string;
  freq:      number;
  q:         number;
  threshold: number;
  reduction: number;
  mode:      'cut' | 'boost';
  engine:    'adynamicequalizer' | 'fallback';
}

/** v3.2 P3 — Dynamic EQ 리포트. */
export interface DynamicEqReport {
  preset: string | null;
  engine: 'adynamicequalizer' | 'fallback' | 'none';
  bands:  DynamicEqBand[];
}

export interface MasteringResult {
  /** Absolute path to the master WAV. */
  outputPath: string;
  /** Absolute path to the MP3 preview. Always populated on success. */
  previewPath: string;
  appliedCorrections: string[];
  loudnessBefore: { integratedLufs: number; truePeakDbtp: number; lra: number | null };
  /**
   * What the OUTPUT measured, or null when the render path measured nothing.
   *
   * Null rather than zeros: a master whose loudness was not measured and a
   * master measured at 0 LUFS are different facts, and only one of them is
   * worth showing a user.
   */
  loudnessAfter: LoudnessStats | null;
  spectralBalance: { lowToMidDb: number; highToMidDb: number } | null;
  analysisReport: AnalysisReport | null;
  pipelineWarnings: Array<{ code: string; level: string; userMessage: string }>;
  processingTimeSec: number;
  /**
   * v3.2 P2 — before/after waveform PNG 절대 경로.
   * 생성 실패 / generate_waveforms=false 일 때는 누락.
   */
  beforeWaveformPath?:  string;
  afterWaveformPath?:   string;
  compareWaveformPath?: string;
  /**
   * v3.2 P2 — before/after metric 비교 (UI 표 직접 렌더링).
   */
  metricComparison?: MetricComparisonRow[];
  /**
   * v3.2 P2 — 마스터링 결과 자동 품질 검사 (TP / pumping / clipping / 과압축 / drop).
   */
  qualityCheck?: QualityCheckReport;
  /**
   * v3.2 P3 — 적용된 Dynamic EQ 리포트.
   */
  dynamicEq?: DynamicEqReport;

  // ────────────────────────────────────────────────────────────────────────
  // v3.3 — Debug-quality system (vocal-mush / radio-quality / over-limiting).
  // ────────────────────────────────────────────────────────────────────────
  /** Limiter 과다 적용 자동 검사 결과. */
  limiterCheck?: LimiterCheckReport;
  /** 시간대별 의심 구간 (excessive_limiter_reduction / brickwall_flat / sudden_rms_drop). */
  suspectSegments?: SuspectSegment[];
  /** 시간 시리즈 분석 요약 (per-window 데이터는 debug bundle 에만). */
  segmentAnalysis?: { windowSec: number; summary: SegmentSummary | null; windowCount: number };
  /** 위험 신호에 따른 모드 추천 — UI banner / chip 으로 노출. */
  modeRecommendations?: ModeRecommendation[];
  /** 입력 파일 메타데이터 (codec / sampleRate / VBR-CBR 등). */
  inputFileInfo?: InputFileInfo;
  /** DebugRecorder summary — debug bundle export 시 그대로 전달. */
  debugSummary?: DebugSummary;
  /** Safe-mode 가 적용된 경우 사용자가 선택한 모드 키 echo. */
  appliedSafeModes?: string[];
  /**
   * v3.3 — gain-staging report.  매 단계 적용된 dB 와 vocal/background
   * band 변화를 추적해 "메인 멜로디 눌리고 배경 커진" 문제를 자동 진단.
   */
  gainStaging?: GainStagingReport;
  /**
   * v3.3.1 — vocal-protection 엔진 가드 결과.
   * 항상 활성이며, 모드 무관 보컬 명료도 우선.
   */
  vocalProtection?: VocalProtectionReport;

  /**
   * The style the engine actually applied, echoed back.
   *
   * The UI reads its own request (`options.style`) today, which is the same
   * value whenever nothing overrode it — this is the authoritative answer,
   * and it was being sent and dropped.
   */
  style?: MasteringStyle | string;
  /**
   * Measured state of the file that was written — the same shape `analyze`
   * reports for the input, so before and after can be compared field by
   * field.  `spectralBalance` above is derived from it.  Sent on every
   * master, undeclared until now.
   */
  postWaveform?: WaveformStats | null;

  /** v3.4 — Ozone-style reference matching result */
  referenceMatch?:    ReferenceMatchReport;
  referenceProfile?:  ReferenceProfile;
  targetProfile?:     TargetProfile;
  appliedBandCorrections?: AppliedBandCorrection[];
  /** v3.4.1 — reference validation + genre-mismatch warnings */
  referenceWarnings?: ReferenceWarning[];

  // ────────────────────────────────────────────────────────────────────────
  // Phase-D — Song-level intelligence (read-only metadata for the UI).
  // All fields are OPTIONAL: the UI must render even when none are present.
  // ────────────────────────────────────────────────────────────────────────
  /** Verse / chorus / bridge timeline + dynamic-range / alternation metrics. */
  sectionAnalysis?:   SectionAnalysis;
  /** Heuristic AI-artifact findings (phase / metallic / sub-rumble). */
  aiArtifactCheck?:   AIArtifactCheck;
  /** Vocal mood + clarity intelligence. */
  vocalIntelligence?: VocalIntelligence;
  /** Predicted translation across phone / laptop / club. */
  translationCheck?:  TranslationCheck;
  /** Best-fit mastering mode suggestion based on the song itself. */
  modeSuggestion?:    ModeSuggestion;
}

export interface ReferenceWarning {
  code: string;
  severity: 'info' | 'warn' | 'danger';
  userMessage: string;
}

export interface ReferencePreset {
  key: string;
  label: string;
  description: string;
  bestFor: string;
  targetLufs: number;
  targetLra: number;
}

export interface ReferencePresetRecommendation {
  key: string;
  label: string;
  reason: string;
  targetLufs: number;
}

// ── v3.4 Reference matching shared types ────────────────────────────────────

export interface BandEnergies {
  low:   number;
  mid:   number;
  vocal: number;
  high:  number;
}

export interface ReferenceProfile {
  path:           string;
  durationSec:    number;
  integratedLufs: number;
  truePeakDbtp:   number;
  lra:            number;
  samplePeakDb:   number;
  rmsDb:          number;
  crestDb:        number;
  bands:          BandEnergies;
  stereoWidth:    number | null;
  lrCorrelation:  number | null;
  available:      boolean;
}

export interface TargetProfile {
  targetLufs:        number;
  targetTruePeak:    number;
  targetLra:         number;
  targetBands:       BandEnergies;
  targetStereoWidth: number | null;
  targetCrestDb:     number;
  sourceReferencePath: string;
}

export interface AppliedBandCorrection {
  band:        'sub' | 'low' | 'mid' | 'pres' | 'air';
  rangeHz:     [number, number];
  centreHz:    number;
  q:           number;
  requestedDb: number;
  appliedDb:   number;
}

export interface ReferenceMatchReport {
  /** 0–100 weighted overall match score */
  overall: number | null;
  perAxis: {
    lufs:     number | null;
    lra:      number | null;
    truePeak: number | null;
    bands: {
      low:   number | null;
      mid:   number | null;
      vocal: number | null;
      high:  number | null;
    };
    stereoWidth: number | null;
    weakestAxis: string | null;
  };
  weakestAxis:     string | null;
  iterations:      number;
  maxIterations:   number;
  perIteration: Array<{
    iteration:    number;
    scoreOverall: number | null;
    outputLufs:   number;
    outputLra:    number;
    elapsedSec:   number;
  }>;
  acceptThreshold: number;
  stoppedReason:   'accept_threshold_met' | 'no_significant_improvement' | 'max_iterations_reached' | 'no_iterations';
}

export interface VocalProtectionClamp {
  where:    string;
  original: unknown;
  clamped:  unknown;
  reason:   string;
}

export interface VocalProtectionReport {
  enabled:               boolean;
  active:                boolean;     // true if any clamp was applied
  appliedClamps:         VocalProtectionClamp[];
  vocalLossDb:           number | null;
  vocalLossSeverity:     'ok' | 'warn' | 'danger';
  autoFallbackTriggered: boolean;
  autoFallbackReason:    string;
  userMessage:           string;
  config: {
    vocalBandHz:           [number, number];
    maxVocalBandCutDb:     number;
    maxRatio:              number;
    minAttackMs:           number;
    maxMakeupDb:           number;
    maxEntryGainDb:        number;
    maxLimiterInputGainDb: number;
  };
}

export interface GainStagingReport {
  stages: {
    compressorMakeupDb: number;
    preGainDb:          number;     // entry-gain push in static chain
    limiterInputGainDb: number;
    correctionGainDb:   number;
    ispCorrectionDb:    number;
    totalAppliedGainDb: number;
  };
  bandsBefore:        Record<string, number>;
  bandsAfter:         Record<string, number>;
  bandDeltaDb:        Record<string, number>;
  vocalLossDb:        number | null;
  backgroundRiseDb:   number | null;
  crestFactorDropPct: number | null;
  lraDropPct:         number | null;
  verdict:            'ok' | 'warn' | 'danger';
  issues:             string[];
  recommendations:    string[];
  available:          boolean;
  /**
   * Why the loudness target ended up where it did — 'explicit_target',
   * 'loud_style', 'no_input_measurement' and so on.
   *
   * A string, so it is here and not in `stages`, which is a table of
   * decibels.  It was briefly written into `stages` instead, and since the
   * report turns every entry there into a float, that raised and the whole
   * report came back empty on every job.
   */
  loudnessPolicyReason?: string | null;
}

// ── Debug-quality system shared types ────────────────────────────────────────

export interface InputFileInfo {
  path: string | null;
  name: string | null;
  codec: string;
  codecLongName?: string | null;
  sampleRate: number;
  channels: number;
  channelLayout?: string | null;
  bitDepth: number;
  sampleFmt?: string | null;
  bitRateBps: number | null;
  sizeBytes: number | null;
  durationSec: number;
  containerFormat: string;
  containerLongName?: string;
  vbrCbr: 'CBR' | 'VBR' | 'VBR-suspected' | 'unknown' | null;
  encoderTag?: string | null;
}

export interface SuspectSegment {
  start: number;
  end: number;
  reason:
    | 'excessive_limiter_reduction'
    | 'brickwall_flat'
    | 'sudden_rms_drop'
    | 'tight_crest'
    | string;
  severity: 'info' | 'warn' | 'danger';
  details: string;
}

export interface SegmentSummary {
  rmsP05: number;
  rmsP50: number;
  rmsP95: number;
  rmsSpread: number;
  minCrestDb: number;
  ceilingAttachedFrac: number;
}

export interface LimiterCheckItem {
  name: string;
  status: 'ok' | 'warn' | 'danger';
  message: string;
  value: number | string | null;
}

export interface LimiterCheckReport {
  overall: 'ok' | 'warn' | 'danger';
  items: LimiterCheckItem[];
  metrics: {
    crestDelta?: number | null;
    lraReductionRatio?: number;
    ceilingAttachedFrac?: number;
    brickwallSampleRatio?: number;
    lufsOvershoot?: number;
    ispCorrectionDb?: number;
  };
  recommendations: string[];
}

export interface ModeRecommendation {
  mode: 'safe' | 'vocal_safe' | 'low_limit' | 'convert_to_wav' | string;
  reason: string;
  severity: 'info' | 'warn' | 'danger';
  evidence: string[];
}

export interface DebugSummary {
  jobId: string;
  debugMode: boolean;
  elapsedSec: number;
  ffmpegInvocations: number;
  stages: string[];
  warnings: Array<{ t: number; level: string; msg: string; data?: unknown }>;
  errors:   Array<{ t: number; level: string; msg: string; data?: unknown }>;
  filterChain: Record<string, unknown>;
  limiterQc:   Record<string, unknown>;
  suspectSegments: SuspectSegment[];
  recommendations: ModeRecommendation[];
  artifactDir: string | null;
}

// ── QC ────────────────────────────────────────────────────────────────────────

export type QCStatus = 'pass' | 'warning' | 'fail';

export interface QCItem {
  id: string;
  label: string;
  status: QCStatus;
  message: string;
  value?: string | number;
}

export interface QCResult {
  overall: QCStatus;
  passCount: number;
  totalCount: number;
  items: QCItem[];
  platforms: PlatformTarget[];
}

export interface PlatformTarget {
  name: string;
  targetLufs: number;
  targetTp: number;
  currentLufs: number;
  status: QCStatus;
}

// ── License ───────────────────────────────────────────────────────────────────

export type LicenseTier = 'free' | 'pro';

export interface LicenseInfo {
  tier: LicenseTier;
  trialUsed: number;
  trialMax: number;
  key?: string;
  activatedAt?: string;
  expiresAt?: string;
  canSaveMasterWav: boolean;
  canExportReport: boolean;
  canUseAllPresets: boolean;
}

/** Returned by the license:can-process IPC handler. */
export interface CanProcessResult {
  allowed: boolean;
  isPaid: boolean;
  /** Remaining free-tier uses (Infinity for paid). */
  remaining: number;
  /** Korean-language reason shown in the UI when allowed is false. */
  reason?: string;
}

// ── IPC Channels ──────────────────────────────────────────────────────────────

export const IPC = {
  // Audio
  ANALYZE:  'audio:analyze',
  MASTER:   'audio:master',
  QC:       'audio:qc',
  PROGRESS: 'audio:progress',
  // License
  LICENSE_STATUS:          'license:status',
  LICENSE_ACTIVATE:        'license:activate',
  LICENSE_DEACTIVATE:      'license:deactivate',
  LICENSE_CAN_PROCESS:     'license:can-process',
  LICENSE_DECREMENT_TRIAL: 'license:decrement-trial',
  LICENSE_GET_REMAINING:   'license:get-remaining',
  // Files
  FILE_OPEN:   'file:open-dialog',
  FILE_SAVE:   'file:save-dialog',
  FILE_INFO:   'file:get-info',
  FILE_RECENT: 'file:get-recent',
  FILE_REVEAL: 'file:open-in-finder',
  // Settings
  SETTINGS_GET:        'settings:get',
  SETTINGS_SET:        'settings:set',
  SETTINGS_OUTPUT_DIR: 'settings:choose-output-dir',
  // System
  FFMPEG_STATUS: 'system:ffmpeg-status',
  ENGINE_STATUS: 'system:engine-status',
} as const;

export type IPCChannel = typeof IPC[keyof typeof IPC];

// ── Python JSON-RPC ───────────────────────────────────────────────────────────

export interface RPCRequest {
  id: string;
  /**
   * The engine's dispatch table, all nine of it (app/main.py HANDLERS).
   *
   * This union named three for a long time, which is a stronger statement
   * than it looks: `bridge.call()` takes `RPCRequest['method']`, so the other
   * six were not merely uncalled — they were uncallable, and a compile error
   * was the only thing anyone would have met trying.  Measured by driving all
   * nine against the shipped binary: every one of them answers.
   *
   * `env_info` now has a caller (system:engine-status).  The reference
   * pipeline — `master_with_reference`, `analyze_reference`,
   * `list_reference_presets`, `recommend_reference_preset` — and
   * `export_debug_bundle` still have none; they are listed because being
   * reachable from the type system is the difference between "a feature that
   * needs wiring" and "a feature nobody can wire without editing this line".
   */
  method:
    | 'analyze'
    | 'master'
    | 'qc_check'
    | 'env_info'
    | 'master_with_reference'
    | 'analyze_reference'
    | 'list_reference_presets'
    | 'recommend_reference_preset'
    | 'export_debug_bundle';
  params: Record<string, unknown>;
}

export interface RPCResponse<T = unknown> {
  id: string;
  result?: T;
  error?: { code: number; message: string };
}

export interface RPCProgress {
  type: 'progress';
  jobId: string;
  percent: number;
  stage: string;
}

// ── Phase-D — Song-level intelligence ────────────────────────────────────────
//
// These types describe *analysis* results, not DSP actions.  They are
// produced by Phase-D analyzers (no new DSP) and consumed by the Phase-E
// UI layer.  Every field is optional so a partially-populated result still
// renders cleanly.  Severities use a conservative vocabulary
// ('possible', 'detected pattern', 'may') — the UI layer must not promise
// detection it has not actually performed.

export type SectionKind = 'verse' | 'chorus' | 'bridge' | 'intro' | 'outro' | 'drop' | 'breakdown' | 'unknown';

/** Energy bucket assigned by the section analyzer. */
export type SectionEnergy = 'low' | 'mid' | 'high';

export interface SectionSegment {
  /** Section start in seconds from the beginning of the track. */
  start:  number;
  /** Section end in seconds. */
  end:    number;
  /** Detected role (verse / chorus / bridge…). */
  kind:   SectionKind;
  /** Coarse energy bucket relative to the track. */
  energy: SectionEnergy;
  /** Optional human label, e.g. "Chorus 2". */
  label?: string;
}

export interface SectionAnalysis {
  /** Detected sections in chronological order.  Empty = analysis ran but found nothing. */
  sections:        SectionSegment[];
  /** Track-level dynamic range across sections, in LU. */
  dynamicRangeLu:  number | null;
  /**
   * 0–1 score for verse/chorus alternation.
   * Higher = stronger contrast between sections.
   */
  alternationScore: number | null;
  /** Counts derived from `sections`, exposed for cheap UI rendering. */
  sectionCounts: {
    high: number;
    mid:  number;
    low:  number;
  };
  /**
   * If the analyzer believes a different mastering mode would suit the song
   * better than the user's current selection, this is populated.  The UI
   * shows it ONLY when it differs from `currentMode`.
   */
  modeSuggestion?: ModeSuggestion;
}

export type AIArtifactSeverity = 'info' | 'warn' | 'danger';

/**
 * One artifact finding.  `present === false` means the analyzer ran and
 * found no anomaly — the UI should hide such entries instead of showing
 * an "all good" check (we only surface possible issues).
 */
export interface AIArtifactFinding {
  present:    boolean;
  severity:   AIArtifactSeverity;
  /** Human-readable Korean explanation, conservative wording. */
  message:    string;
  /** Optional confidence 0–1.  UI must NOT fabricate this. */
  confidence?: number;
}

export interface AIArtifactCheck {
  /** L/R phase anomaly (collapse on mono playback, mirrored content, …). */
  phaseAnomaly?:       AIArtifactFinding;
  /** Metallic high-frequency artifact (typical 4–7 kHz AI signature). */
  metallicHighFreq?:   AIArtifactFinding;
  /** Sub-bass rumble below ~30 Hz that translates poorly. */
  subRumble?:          AIArtifactFinding;
  /** Optional analyzer build / version tag, useful for the export report. */
  analyzerVersion?:    string;
}

/** Vocal-track intelligence (instrument-aware; safe-no-op for instrumentals). */
export interface VocalIntelligence {
  /** True if the analyzer is confident a vocal is present. */
  vocalPresent:    boolean;
  /** 0–1 clarity / intelligibility estimate. */
  clarityScore:    number | null;
  /** Mood label, e.g. 'warm', 'aggressive', 'breathy'. */
  mood?:           string;
  /** Sibilance hot-spot frequency (Hz) if detected. */
  sibilanceHz?:    number | null;
  /** Conservative Korean note shown beneath the score. */
  note?:           string;
}

/** Predicted translation across reference playback systems. */
export interface TranslationCheck {
  /** 0–1 score per device.  null = not analyzed. */
  phone:    number | null;
  laptop:   number | null;
  club:     number | null;
  /** Korean note, e.g. "전화기 스피커에서 저역이 약하게 들릴 수 있습니다." */
  notes?:   string[];
}

/** Best-fit mastering-mode suggestion produced by the song-intelligence layer. */
export interface ModeSuggestion {
  /** Mode the analyzer thinks fits the song best. */
  suggestedMode: MasteringStyle | string;
  /** Mode the user is currently mastering with (echoed for UI comparison). */
  currentMode:   MasteringStyle | string;
  /** Conservative Korean reason. */
  reason:        string;
  /** 0–1 confidence (optional). */
  confidence?:   number;
}

// ── Preview re-render IPC contract (M3-P-NEXT-5C) ─────────────────────────
//
// The product layout stages UI parameter changes into a render override.
// When the user clicks "Update Preview", the renderer sends a
// PreviewRenderRequest; the main process re-runs the EXISTING Python
// preview render with the merged options and returns a new preview path.
// No Python pipeline change — this reuses the same `masterFile` path the
// initial master uses.

/** Request to re-render the preview with an options override. */
export interface PreviewRenderRequest {
  /** Monotonic id for latest-wins / stale-response rejection. */
  requestId: number;
  /** Original source audio path (the file the master was made from). */
  sourceAudioPath: string;
  /** Full mastering options to render with (base merged with the override). */
  options: MasteringOptions;
  /**
   * The subset of `options` that changed vs the last render — informational,
   * surfaced in logs so the handler / dev UI can see what drove the render.
   */
  changedKeys: string[];
  /** Deterministic hash of the renderable override (dedup / stale checks). */
  patchHash?: string;
  /** MasteringOptions keys actually applied as overrides this render. */
  appliedOverrideKeys?: string[];
  /** UI parameter ids staged but NOT applied (no renderable mapping). */
  skippedParameterIds?: string[];
  /** Short human summary of the target (e.g. "−10 LUFS · −1.0 dBTP"). */
  targetSummary?: string;
}

/** Successful preview re-render. */
export interface PreviewRenderSuccess {
  requestId: number;
  ok: true;
  /** Path to the freshly-rendered preview audio (MP3). */
  previewPath: string;
  /** Optional post-render loudness metrics. */
  metrics?: {
    integratedLufs?: number;
    truePeakDbtp?: number;
  };
  /** Wall-clock render duration (ms). */
  durationMs: number;
  /** Echo of the override keys applied (mirrors the request). */
  appliedOverrideKeys?: string[];
  /** Echo of the patch hash (for stale matching alongside requestId). */
  patchHash?: string;
}

/** Failed preview re-render. */
export interface PreviewRenderFailure {
  requestId: number;
  ok: false;
  error: string;
}

export type PreviewRenderResponse = PreviewRenderSuccess | PreviewRenderFailure;

// ── Save-audio IPC contract (M3-P-NEXT-5D-2-d) ────────────────────────────
//
// A NEW channel separate from `file:save-wav` (which is unchanged).  It
// saves a source WAV to a user-chosen location, transcoding to the target
// format / quality / dither via ffmpeg when needed.  WAV-with-no-transcode
// falls back to a plain copy.

export type ExportFormat = 'wav' | 'flac' | 'mp3' | 'aiff' | 'ogg';
export type ExportDither = 'none' | 'tpdf' | 'shaped';

export interface SaveAudioRequest {
  /** Source audio file (a rendered master WAV). */
  sourcePath: string;
  /** Target container format. */
  format: ExportFormat;
  /** Optional target sample rate (Hz).  Omit to keep the source rate. */
  sampleRate?: number;
  /** Optional target bit depth (16/24/32).  Omit to keep the source depth. */
  bitDepth?: number;
  /** Dither applied on integer bit-depth reduction.  Default 'none'. */
  dither?: ExportDither;
  /**
   * True when the render engine already dithered and quantised the source
   * to `bitDepth`.  The file writer then skips its own dither — running two
   * dither stages leaves two uncorrelated noise floors and helps neither.
   */
  sourceAlreadyDithered?: boolean;
  /** Suggested filename (without path) for the save dialog. */
  suggestedName?: string;
}

export interface SaveAudioResponse {
  /** Saved file path, or null if the user cancelled the dialog. */
  savedPath: string | null;
  /** Echo of the format actually written. */
  format?: ExportFormat;
  /** Wall-clock duration (ms). */
  durationMs?: number;
  /** Whether ffmpeg transcoding ran (false = plain WAV copy). */
  transcoded?: boolean;
  /** Non-fatal note (e.g. "Dither ignored for MP3"). */
  warning?: string;
  /** Fatal error message (when the save failed). */
  error?: string;
}

// ── Importable file types ─────────────────────────────────────────────────────
//
// One list, two consumers that used to disagree.  Drag-and-drop read its own
// set in the renderer while the Open dialog carried a hand-written filter in
// the main process, and the dialog's was shorter: dropping an .ogg worked,
// but the same file was greyed out and unpickable in the file dialog.  A
// format is either supported or it is not — how you reached for it is not
// supposed to be part of the answer.
//
// Verified by decoding a real file of each in the running app (Chromium's
// decodeAudioData is what actually reads them), except the two marked below.

/** Audio containers the app accepts, WITHOUT the leading dot. */
export const AUDIO_IMPORT_EXTENSIONS: readonly string[] = [
  'wav', 'flac', 'aiff', 'aif', 'mp3', 'm4a',
  'ogg', 'oga', 'opus', 'aac', 'mp4', 'caf', 'w64',
  // Not decodable in every build — kept because they are decodable in some,
  // and an undecodable file fails visibly ("N개 실패") rather than silently.
  'wma', 'alac',
];

/** MIDI files the DAW imports as parts, WITHOUT the leading dot. */
export const MIDI_IMPORT_EXTENSIONS: readonly string[] = ['mid', 'midi', 'smf'];


// ── Licensing ─────────────────────────────────────────────────────────────────

/**
 * THE SWITCH.  False means this build is free: no trial counting, no export
 * paywall, no activation dialog.
 *
 * It lives HERE, in a package with no imports at all, because both sides need
 * it: the main process enforces with it and the renderer decides whether to
 * render a dialog with it.  It was briefly in `license-core`, which pulls in
 * node:crypto, child_process and electron-store — importing that from the
 * renderer put Node builtins in the browser bundle and the window came up
 * black.  A constant two processes share belongs in the package that costs
 * nothing to import.
 */
export const LICENSE_ENFORCED = false;

/**
 * The product's name, in one place.
 *
 * It was in seven: the builder config, the package description, the window
 * title, the wordmark, and three different metadata writers that stamp it
 * into every exported file.  A rename that misses one of those ships a build
 * whose window says one thing and whose files say another — and the file is
 * the half that outlives the app and gets sent to a distributor.
 *
 * The two that cannot import this (electron-builder.yml and package.json are
 * not TypeScript) are checked against it by `pnpm test:app-name`, so they
 * cannot drift either.
 */
export const APP_NAME = 'LV DAW';


// ── UI 배율 ───────────────────────────────────────────────────────────────────
//
// The console is dense on purpose — a mixer strip that says less is a mixer
// strip you have to open something to read — but density was bought in font
// size, and the bill came to 521 pieces of text under 11 px, 64 of them at
// 8 px.  At that size the strip is not dense, it is unreadable, and no amount
// of layout work fixes a glyph that is too small for the eye looking at it.
//
// The fix is not 521 edits.  Electron scales the whole renderer with one call,
// so the app gets what Cubase has and Logic inherits from the system: a
// number the user picks once.
//
// The steps are listed rather than a range because both ends of this live in
// different processes — the settings page offers them, the main process
// validates and applies them — and a range would let the two disagree about
// what 1.0001 means.  Listed, they cannot.
export const UI_SCALES: readonly number[] = [0.9, 1, 1.1, 1.25, 1.4, 1.6];

export const DEFAULT_UI_SCALE = 1;

/** Readable name for each step, because "1.25" is not what the user wants to read. */
export const UI_SCALE_LABELS: Readonly<Record<string, string>> = {
  '0.9':  '90% — 더 많이',
  '1':    '100% — 기본',
  '1.1':  '110%',
  '1.25': '125% — 권장',
  '1.4':  '140%',
  '1.6':  '160% — 가장 크게',
};

export function isUiScale(v: unknown): v is number {
  return typeof v === 'number' && UI_SCALES.includes(v);
}


// ── Delivery: true-peak headroom against how loud the master is ───────────────

/**
 * The playback loudness every major platform normalises toward, and the line
 * above which a master needs MORE true-peak headroom, not the same amount.
 *
 * Quoted from Spotify's own documentation rather than from the figure everyone
 * repeats (https://support.spotify.com/artists/article/loudness-normalization/):
 *
 *     "We adjust tracks to -14 dB LUFS, according to the ITU 1770 standard."
 *     "Target the loudness level of your master at -14dB integrated LUFS.
 *      Keep it below -1dB TP (True Peak) max."
 *     "If your master is louder than -14dB integrated LUFS, keep True Peak
 *      below -2dB to avoid extra distortion."
 *
 * That third sentence is the one no code in this app implemented.  EBU R 128
 * says the same thing from the other direction — "the True Peak Level of a
 * programme shall not exceed -1 dBTP", then "Permitted Maximum True Peak
 * Levels may be LOWER for different distribution systems and data reduction
 * rates" — and lossy delivery is the normal case, not the exception.
 *
 * WHY A PREDICATE AND NOT AN `if`.  Before this, three call sites each picked
 * a ceiling by hand and none of them looked at the target loudness:
 *
 *     ChooseView  kpop_loud   -9 LUFS   -0.8 dBTP   5 LU hot, ceiling LOOSER than -1
 *     ChooseView  loud       -10 LUFS   -1.0 dBTP   4 LU hot
 *     ChooseView  balanced   target     -1.0 dBTP
 *     ResultPage  (QC row)   -14.5      -1.0 dBTP   fixed, whatever the user chose
 *
 * Worse, `ChooseView` adds +1 LU for Strong intensity AFTER choosing the
 * ceiling, so Balanced on a -14 target became a -13 LUFS master — over the
 * line — still carrying a -1.0 ceiling.  A ceiling has to be derived from the
 * FINAL target, which is only possible if the derivation is a function.
 */
export const NORMALISATION_TARGET_LUFS = -14.0;

/** Ceiling for a master at or below the normalisation target. */
export const TP_CEILING_DBTP = -1.0;

/** Ceiling for a master louder than it — Spotify's "below -2dB". */
export const TP_CEILING_HOT_DBTP = -2.0;

/**
 * The strictest true peak a master at `targetLufs` should be allowed to reach.
 *
 * A non-finite target returns the HOT ceiling.  That is deliberate: a target
 * we cannot read is a target we cannot prove is quiet, and the cost of being
 * wrong in that direction is 1 dB of headroom rather than audible distortion
 * on a codec.
 */
export function tpCeilingFor(targetLufs: number): number {
  if (!Number.isFinite(targetLufs)) return TP_CEILING_HOT_DBTP;
  return targetLufs > NORMALISATION_TARGET_LUFS ? TP_CEILING_HOT_DBTP : TP_CEILING_DBTP;
}

/**
 * Styles the hot ceiling does NOT bind, because loudness is what they are for.
 *
 * THIS IS A DELIBERATE DEPARTURE FROM THE SPEC QUOTED ABOVE, and it is here
 * rather than inside `tpCeilingFor` so that it reads as the exception it is.
 * The spec is not wrong about the physics.  It is wrong about the market.
 *
 * Measured, not assumed.  100 lossless commercial masters — the Billboard
 * Hot 100 of 2026-03-28, the same set shipped as
 * `profiling/references/billboard-hot100-2026-03-28.reference.json` — give a
 * true-peak distribution of:
 *
 *     p10  -0.06 dBTP      p50  +0.30 dBTP      p90  +0.96 dBTP
 *
 * The median chart master is ABOVE zero.  Not near -1, not near -2: over.
 * More than half of the hundred records this product's users are placed next
 * to clip their true peak on purpose, and they are all running through the
 * same lossy codecs the -2.0 figure exists to protect.
 *
 * So the rule's cost at -9 LUFS is not theoretical.  Holding a -9 LUFS master
 * under -2.0 dBTP instead of -0.8 drops its peak-to-loudness ratio from 8.2 to
 * 7.0 dB, which is 1.2 dB more limiting on the same source — the product would
 * be trading audible density for an inaudible safety margin nobody the user
 * competes with is keeping.
 *
 * WHY ONLY THIS ONE STYLE.  Every other style's identity is something else
 * (transparency, warmth, width), so the headroom costs them nothing and the
 * default should be the safe one.  `kpop_loud` is the single style whose whole
 * promise is "as loud as the chart".  Keeping the rule on by default and
 * naming the one exception is the arrangement where adding a style cannot
 * accidentally opt out: a new id is bound until it is listed here.
 *
 * The user is told; see `describeTpWaiver`.  A waived ceiling is a thing the
 * app knows and the user does not, which is the bug class the block above was
 * written to kill — the waiver does not get to be silent just because it is
 * intentional.
 */
export const TP_CEILING_WAIVED_STYLES: readonly string[] = ['kpop_loud'];

/** Whether this style is exempt from the hot ceiling. */
export function isTpCeilingWaived(style: string | null | undefined): boolean {
  return typeof style === 'string' && TP_CEILING_WAIVED_STYLES.includes(style);
}

/** What `applyTpCeiling` decided, including what it changed and from what. */
export interface TpCeilingDecision {
  /** The ceiling to use. */
  tp: number;
  /** The rule's ceiling for this target, whether or not it bound. */
  ceiling: number;
  /**
   * The caller's value, when the rule made it stricter — otherwise null.
   *
   * It is returned rather than swallowed so a caller can SAY the ceiling
   * moved.  Quietly tightening someone's export setting is the same class of
   * bug as quietly dropping their preset: the app knows something and does
   * not mention it.
   */
  tightenedFrom: number | null;
  /**
   * The ceiling a waiver declined to apply — otherwise null.
   *
   * Set only when the rule WOULD have moved the caller's value and a style in
   * `TP_CEILING_WAIVED_STYLES` kept it.  `tightenedFrom` and this are
   * mutually exclusive by construction: either the rule bound or it was
   * waived, never both.
   */
  waivedCeiling: number | null;
}

/**
 * Hold a requested ceiling to the rule, keeping whichever is stricter.
 *
 * dBTP is negative-is-safer, so "stricter" is the lower number and a caller
 * who already asked for -3.0 keeps it.
 *
 * `style` is optional and omitting it means "no waiver", so a call site that
 * does not know the style gets the safe default rather than the loose one.
 * That is the direction the ambiguity has to fall: a forgotten argument must
 * not be a way to ship a hot master with no headroom.
 */
export function applyTpCeiling(
  requestedTp: number,
  targetLufs: number,
  style?: string | null,
): TpCeilingDecision {
  const ceiling = tpCeilingFor(targetLufs);
  if (!Number.isFinite(requestedTp)) {
    return { tp: ceiling, ceiling, tightenedFrom: null, waivedCeiling: null };
  }
  if (requestedTp <= ceiling) {
    return { tp: requestedTp, ceiling, tightenedFrom: null, waivedCeiling: null };
  }
  if (isTpCeilingWaived(style)) {
    return { tp: requestedTp, ceiling, tightenedFrom: null, waivedCeiling: ceiling };
  }
  return { tp: ceiling, ceiling, tightenedFrom: requestedTp, waivedCeiling: null };
}

/** One sentence for the user when the rule moved their ceiling, else null. */
export function describeTpCeiling(d: TpCeilingDecision): string | null {
  if (d.tightenedFrom === null) return null;
  return `트루피크 실링을 ${d.tightenedFrom.toFixed(1)} → ${d.tp.toFixed(1)} dBTP 로 내렸습니다 `
    + `— ${NORMALISATION_TARGET_LUFS.toFixed(0)} LUFS 보다 큰 마스터는 손실 압축에서 왜곡이 생깁니다`;
}

/**
 * One sentence for the user when a waiver kept their loose ceiling, else null.
 *
 * It names the risk rather than the rule, because the user who picked this
 * style already decided they want the loudness — what they have not been told
 * is what it costs on a lossy encode.  A waiver nobody mentions is the same
 * failure as a clamp nobody mentions, pointed the other way.
 */
export function describeTpWaiver(d: TpCeilingDecision): string | null {
  if (d.waivedCeiling === null) return null;
  return `트루피크 ${d.tp.toFixed(1)} dBTP 를 그대로 둡니다 `
    + `— 규격은 ${d.waivedCeiling.toFixed(1)} dBTP 이지만 차트 상위 100곡의 중앙값은 +0.3 dBTP 입니다. `
    + `음압은 지키고, 손실 압축 왜곡 위험은 감수합니다`;
}
