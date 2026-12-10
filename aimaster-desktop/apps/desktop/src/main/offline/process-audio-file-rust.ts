// Rust offline file render (RUST-OFFLINE-RENDER-1).
//
// Decode → run the Rust MasteringChain over the whole file → encode WAV.
// ffmpeg does the DECODE and the MP3 preview; the WAV is written by this
// app's own encoder.  Additive + experimental: callers fall back to the
// Python `audio:master` on any failure.
//
// The encoder is deliberately the SAME module the DAW's bounce uses
// (renderer/daw/engine/wav.ts).  Handing float samples to ffmpeg and letting
// it choose the 16-bit rounding meant the two ways out of this app could
// quantise differently — the mastered file and a bounce of the same audio
// would not match, and neither would be the one that had been listened to.
// One encoder, one dither, one answer.
//
// NOTE: this runs in the Electron MAIN process and needs ffmpeg + the
// node-target WASM build; it is exercised on-device (the parity harness
// validates the DSP core headlessly).

import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { resolveFFmpegPath } from '@aimaster/audio-engine';
import { encodeWav as encodeWavBytes } from '../../renderer/daw/engine/wav.js';
import type { DitherMode } from '../../renderer/daw/audio/dither.js';
import { chainDithersOutput, type ChainConfigWire } from '../../renderer/audio/chain-config.js';
import {
  renderStereoBuffer, renderStereoBufferNormalized, deinterleave, interleave,
  type RenderMetrics, type NormalizedRenderMetrics,
} from './rust-offline-render-core.js';
import { loadWasmModule, type OfflineChainConfig } from './load-mastering-chain-node.js';
import { applyTpCeiling, tpCeilingFor } from '@aimaster/shared-types';

export interface RustRenderOptions {
  sampleRate: number;
  bitDepth: 16 | 24;
  /** How the word length is reduced.  Defaults to TPDF. */
  dither?: DitherMode;
  outputPath: string;
  /** When set, two-pass loudness-normalize toward this target (LUFS). */
  targetLufs?: number;
  /** True-peak ceiling (dBTP) — enforced by the chain limiter. */
  targetTp?: number;
  /**
   * The mastering style, for the ceiling rule's waiver list ONLY.
   *
   * Nothing else in this function reads it, which is why it is documented as
   * narrowly as it is: it exists because the clamp below is the last thing
   * that touches `targetTp` before the limiter sees it, and a clamp that does
   * not know about the waiver silently overrides it.  Omitting it means "no
   * waiver" — the safe direction.
   */
  style?: string;
  /** Max upward loudness gain (dB).  Default +12. */
  maxBoostDb?: number;
  onProgress?: (frac: number) => void;
}

export interface RustRenderFileResult {
  outputPath: string;
  metrics: RenderMetrics | NormalizedRenderMetrics;
  backend: 'rust';
  loudnessNormalized: boolean;
  /**
   * True when the chain's dither stage quantised this render to
   * `options.bitDepth`.
   *
   * Callers MUST forward it to `file:save-audio` as `sourceAlreadyDithered`
   * — otherwise the file writer dithers a second time and the master ends
   * up with two uncorrelated noise floors.
   */
  dithered: boolean;
}

/** Whether the Rust offline backend is usable (node WASM present). */
export function isRustOfflineAvailable(): boolean {
  return loadWasmModule() !== null;
}

function runFfmpeg(args: string[], stdin?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const bin = resolveFFmpegPath();
    // shell:false (the spawn default, set explicitly to match audioTranscode):
    // the binary path + args go straight to CreateProcess/execvp, so paths
    // with spaces or non-ASCII (Korean) chars are never re-parsed by a shell.
    const child = spawn(bin, args, { shell: false, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(err).toString().slice(-400)}`));
    });
    if (stdin) { child.stdin.write(stdin); child.stdin.end(); }
  });
}

/** Decode any input → interleaved f32le stereo PCM at `sampleRate`. */
export async function decodeToFloatStereo(inputPath: string, sampleRate: number): Promise<Float32Array> {
  const buf = await runFfmpeg([
    '-hide_banner', '-loglevel', 'error',
    '-i', inputPath,
    '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '2', '-ar', String(sampleRate),
    'pipe:1',
  ]);
  // Buffer → Float32Array (handle non-aligned length defensively).
  const usable = buf.byteLength - (buf.byteLength % 4);
  return new Float32Array(buf.buffer, buf.byteOffset, usable / 4);
}

/** Encode interleaved f32le stereo → WAV at the target bit depth. */
/**
 * Write the render as a WAV, through the app's own dithered encoder.
 *
 * De-interleaved first because `encodeWavBytes` takes planar channels — and
 * because dither has to be independent per channel, which a single
 * interleaved stream cannot express.
 */
async function encodeWav(
  interleaved: Float32Array, sampleRate: number, bitDepth: 16 | 24, outputPath: string,
  dither?: DitherMode,
): Promise<void> {
  const { left, right } = deinterleave(interleaved, 2);
  const bytes = encodeWavBytes([left, right], sampleRate, bitDepth, dither);
  await writeFile(outputPath, bytes);
}

/** Encode a WAV → 320 kbps MP3 preview (reuses the bundled ffmpeg). */
export async function encodePreviewMp3(wavPath: string, mp3Path: string): Promise<void> {
  await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', wavPath, '-c:a', 'libmp3lame', '-b:a', '320k', mp3Path,
  ]);
}

/**
 * Render a file through the Rust MasteringChain offline.  Throws on any
 * failure (caller falls back to the Python engine).
 */
export async function processAudioFileRust(
  inputPath: string,
  config: OfflineChainConfig,
  options: RustRenderOptions,
): Promise<RustRenderFileResult> {
  if (!isRustOfflineAvailable()) throw new Error('rust offline backend unavailable (node WASM not built)');
  const interleavedIn = await decodeToFloatStereo(inputPath, options.sampleRate);
  const { left, right } = deinterleave(interleavedIn, 2);

  const normalized = typeof options.targetLufs === 'number';
  let outL: Float32Array, outR: Float32Array;
  let metrics: RenderMetrics | NormalizedRenderMetrics;
  if (normalized) {
    const r = renderStereoBufferNormalized(left, right, config, options.sampleRate, {
      targetLufs: options.targetLufs!,
      // Defence in depth: the renderer already applies this rule, but a bare
      // `?? -1` here would hand a hot target the baseline ceiling if anything
      // ever called this path directly.
      //
      // The style goes in because this clamp runs AFTER the renderer's, so
      // without it a waived style would be clamped here regardless of what
      // the UI decided and told the user — the screen would promise -0.8 and
      // the limiter would deliver -2.0, with nothing anywhere saying so.
      targetTp: applyTpCeiling(options.targetTp ?? tpCeilingFor(options.targetLufs!),
                               options.targetLufs!, options.style).tp,
      ...(options.maxBoostDb !== undefined ? { maxBoostDb: options.maxBoostDb } : {}),
    }, 512, options.onProgress);
    outL = r.left; outR = r.right; metrics = r.metrics;
  } else {
    const r = renderStereoBuffer(left, right, config, options.sampleRate, 512, options.onProgress);
    outL = r.left; outR = r.right; metrics = r.metrics;
  }

  const interleavedOut = interleave(outL, outR);

  // Whether the chain dithered depends on the suite config it was given —
  // the flat config has no dither stage at all.  Asked of the chain-config
  // module rather than re-derived here: two copies of this predicate is
  // exactly how a file ends up dithered twice or not at all.
  const suite = config.suiteConfig as ChainConfigWire | undefined;
  const dithered = suite ? chainDithersOutput(suite) : false;

  // Exactly one of the two reduces the word length.  `encodeWavBytes`
  // defaults its dither ON, so leaving the argument off after the chain has
  // already dithered would add a second, independent noise floor to a file
  // that was already at its final bit depth — audibly worse than either
  // alone, and invisible in a diff.  So the writer is told explicitly:
  // stand down when the chain did the job, do it when there was no dither
  // stage to do it.
  await encodeWav(
    interleavedOut, options.sampleRate, options.bitDepth, options.outputPath,
    dithered ? 'none' : options.dither,
  );

  return {
    outputPath: options.outputPath, metrics, backend: 'rust',
    loudnessNormalized: normalized, dithered,
  };
}

/** Split interleaved stereo into planar left/right.  Exported for the
 *  reference-curve measurement, which needs the same decode path the render
 *  uses so a reference is read exactly as a master would be. */
export function deinterleaveStereo(data: Float32Array): { left: Float32Array; right: Float32Array } {
  const n = Math.floor(data.length / 2);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) { left[i] = data[i * 2]!; right[i] = data[i * 2 + 1]!; }
  return { left, right };
}
