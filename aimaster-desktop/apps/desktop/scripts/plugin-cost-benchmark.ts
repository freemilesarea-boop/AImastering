// What each device costs, measured in the Chromium that actually ships.
//
//   pnpm --filter @aimaster/desktop benchmark:plugins
//   pnpm --filter @aimaster/desktop benchmark:plugins --bypass --strategy
//   pnpm --filter @aimaster/desktop benchmark:plugins --seconds=8 --reps=9
//   pnpm --filter @aimaster/desktop benchmark:plugins --ids=shimmer,reverb
//   pnpm --filter @aimaster/desktop benchmark:plugins --instruments --poly=6
//
// ── Why this exists ──────────────────────────────────────────────────────────
//
// "The DAW stutters with a lot of plugins loaded" is not a number, and until it
// is one, every optimisation is a guess about which of fifty devices is the
// problem.  This renders audio through one device at a time and times the
// render, which turns the complaint into a sorted list.
//
// ── Why Electron and not a Chromium somebody downloaded ──────────────────────
//
// The first run of this measurement used Playwright's Chromium, because it was
// already installed.  The numbers were real and they measured something — just
// not this app.  Electron 28 ships Chrome 120; Playwright's is years newer, and
// Web Audio's rendering is exactly the kind of thing that changes between them.
// So the benchmark launches the project's own Electron, prints the Chromium
// version it got, and the version belongs next to any number quoted from it.
//
// On Linux that needs a display; `xvfb-run` is used automatically when $DISPLAY
// is empty and it is installed.  On macOS and Windows it just runs.
//
// ── What it measures ─────────────────────────────────────────────────────────
//
// COST (default).  Every device, one at a time, against an empty render.  The
// number is ms of CPU per `--seconds` of audio, so 1000 ms for 4 s of audio
// means a quarter of one core — and a rack of four such devices means a stall.
//
// BYPASS (`--bypass`).  The same device active and bypassed.  This is the
// regression guard for the bypass fix: the saving should be most of the cost.
//
// PLAYING (`--instruments`).  Every instrument, holding `--poly` notes for the
// whole render.  A device is built once per channel; an instrument builds a
// voice PER NOTE, so this is the other half of the budget and the half nothing
// here had measured.  Held rather than played as a stream, for the reason the
// probe gives: a stream measured a leak instead of a cost.
//
// STRATEGY (`--strategy`).  Six wirings of the same graph, one edge different.
// It exists to re-check the claim the fix rests on — that Web Audio skips a
// subgraph when it cannot reach the destination, not when it is quiet — and to
// show the floor: what a device costs when it is built and then left alone.
//
// ── Nothing leaves the machine ───────────────────────────────────────────────
//
// The input is noise generated from a fixed seed inside the renderer.  No file
// is read, no audio is written, and the output is a table of milliseconds.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');
const REPO = path.resolve(DESKTOP, '../..');

// ── Arguments ────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const flag = (name: string): boolean => argv.includes(`--${name}`);
const opt = (name: string, fallback: string): string => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const SECONDS = Number(opt('seconds', '4'));
const REPS = Number(opt('reps', '7'));
const IDS = opt('ids', '').split(',').map((s) => s.trim()).filter(Boolean);
const JSON_OUT = opt('json', '');
const WANT_BYPASS = flag('bypass');
const WANT_STRATEGY = flag('strategy');
const WANT_INSTRUMENTS = flag('instruments');
const NOTES_PER_SEC = Number(opt('notes', '4'));
const POLY = Number(opt('poly', '4'));
// With no mode asked for, run the one that answers "which device is the
// problem" — that is what somebody typing this with no arguments wants.
const WANT_ALL = flag('all')
  || (!WANT_BYPASS && !WANT_STRATEGY && !WANT_INSTRUMENTS);

if (!Number.isFinite(SECONDS) || SECONDS <= 0) {
  console.error(`--seconds must be a positive number, got ${opt('seconds', '')}`);
  process.exit(2);
}
if (!Number.isFinite(REPS) || REPS < 1) {
  console.error(`--reps must be at least 1, got ${opt('reps', '')}`);
  process.exit(2);
}

// ── Shapes, mirrored from the probe ──────────────────────────────────────────

interface CostRow {
  id: string; name: string; category: string;
  ms?: number; factor?: number; offline?: boolean; error?: string;
}
interface BypassRow {
  id: string; activeMs: number; bypassedMs: number;
  savedPct: number | null; activeSpread: [number, number];
}
interface StrategyRow { id: string; byStrategy: Record<string, number> }
interface VoiceRow {
  id: string; name: string; voices: number; ms: number; msPerVoice: number;
  error?: string;
}
interface Result {
  chromium: string;
  seconds: number;
  reps: number;
  pluginCount: number;
  instrumentCount: number;
  /** Which detector the numbers describe — one worklet node, or fourteen. */
  detectorWorklet: boolean;
  strategyNames: string[];
  all?: { baselineMs: number; rows: CostRow[] };
  bypass?: { baselineMs: number; rows: BypassRow[] };
  strategy?: StrategyRow[];
  instruments?: { baselineMs: number; rows: VoiceRow[] };
}

// ── Build the bundle the renderer will run ───────────────────────────────────

async function bundleProbe(outFile: string): Promise<void> {
  await esbuild.build({
    entryPoints: [path.join(HERE, 'lib/plugin-cost-probe.ts')],
    outfile: outFile,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    // The engine is written with `.js` specifiers on `.ts` files, the way the
    // app's own build resolves them.
    resolveExtensions: ['.ts', '.tsx', '.js'],
    logLevel: 'warning',
  });
}

// ── The Electron side ────────────────────────────────────────────────────────

const MARKER = '__PLUGIN_COST_JSON__';

/**
 * A main process whose only job is to open one invisible window, run the
 * bundle in it, and print one line of JSON.
 *
 * It is glue, not measurement: everything that decides a number lives in
 * `lib/plugin-cost-probe.ts`, which typechecks against the engine.
 */
function mainScript(pagePath: string, plan: {
  all: boolean; bypass: boolean; strategy: boolean; instruments: boolean;
  seconds: number; reps: number; ids: string[];
  notesPerSec: number; poly: number;
}): string {
  return `
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const PLAN = ${JSON.stringify(plan)};
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 320, height: 240 });
  let code = 0;
  try {
    // A real directory, not a data: URL.  The detector worklet is loaded by a
    // RELATIVE path — the same one the packaged app uses — and nothing
    // relative resolves against data:.  Without this the benchmark would
    // silently measure the fourteen-node fallback.
    await win.loadFile(${JSON.stringify(pagePath)});
    const out = await win.webContents.executeJavaScript(\`(async () => {
      const p = globalThis.__pluginCost;
      const detectorWorklet = await p.detectorWorklet();
      const plan = \${JSON.stringify(PLAN)};
      const ids = plan.ids.length ? plan.ids : p.EXPENSIVE_IDS;
      const r = {
        chromium: '\${process.versions.chrome}',
        seconds: plan.seconds, reps: plan.reps,
        pluginCount: p.pluginCount, instrumentCount: p.instrumentCount,
        strategyNames: p.STRATEGY_NAMES, detectorWorklet,
      };
      if (plan.all) r.all = await p.measureAll(plan.seconds, plan.reps);
      if (plan.bypass) r.bypass = await p.measureBypass(ids, plan.seconds, plan.reps);
      if (plan.strategy) r.strategy = await p.measureStrategies(ids, plan.seconds, plan.reps);
      if (plan.instruments) {
        r.instruments = await p.measureInstruments(
          plan.seconds, plan.reps, plan.notesPerSec, plan.poly);
      }
      return r;
    })()\`);
    process.stdout.write('\\n${MARKER}' + JSON.stringify(out) + '\\n');
  } catch (err) {
    process.stderr.write('BENCH FAILED: ' + (err && err.stack || String(err)) + '\\n');
    code = 1;
  }
  app.exit(code);
});
`;
}

function electronBinary(): string {
  // The package exports the path to the binary it downloaded.
  const stub = path.join(REPO, 'node_modules/electron/path.txt');
  const dist = path.join(REPO, 'node_modules/electron/dist');
  if (fs.existsSync(stub)) {
    const rel = fs.readFileSync(stub, 'utf8').trim();
    const abs = path.join(dist, rel);
    if (fs.existsSync(abs)) return abs;
  }
  const shim = path.join(REPO, 'node_modules/.bin/electron');
  if (fs.existsSync(shim)) return shim;
  throw new Error(
    'electron is not installed in this workspace — run `pnpm install` at the repo root',
  );
}

function needsXvfb(): boolean {
  if (process.platform !== 'linux') return false;
  if (process.env.DISPLAY) return false;
  return fs.existsSync('/usr/bin/xvfb-run');
}

async function runElectron(mainPath: string): Promise<Result> {
  const bin = electronBinary();
  const args = [mainPath];
  // The container this may run in has no user namespaces for the sandbox, and
  // the renderer here only ever loads a data: URL this script wrote.
  if (process.platform === 'linux') args.push('--no-sandbox');

  const [cmd, cmdArgs] = needsXvfb()
    ? ['/usr/bin/xvfb-run', ['-a', bin, ...args]]
    : [bin, args];

  return await new Promise<Result>((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // Electron rejects this one, and pnpm often sets it.
        NODE_OPTIONS: '',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => { stdout += b.toString(); });
    child.stderr.on('data', (b: Buffer) => { stderr += b.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      const line = stdout.split('\n').find((l) => l.startsWith(MARKER));
      if (!line) {
        const noise = stderr
          .split('\n')
          // Electron on a bare Linux box complains about dbus and the X server
          // it does not need; those lines are not the failure.
          .filter((l) => l.trim() && !/bus\.cc|NODE_OPTION|libva|dri3|Fontconfig/.test(l))
          .slice(-12)
          .join('\n');
        reject(new Error(
          `electron exited ${code} without a result.\n${noise || '(no stderr)'}`,
        ));
        return;
      }
      resolve(JSON.parse(line.slice(MARKER.length)) as Result);
    });
  });
}

// ── Printing ─────────────────────────────────────────────────────────────────

const pad = (s: string | number, n: number): string => String(s).padStart(n);

/** Below this a row is measurement noise, not a cheap device. */
const SILENT_MS = 1;

function printAll(r: Result): void {
  const a = r.all;
  if (!a) return;
  const measured = a.rows.filter((x) => typeof x.ms === 'number');
  const errors = a.rows.filter((x) => x.error);
  const offline = a.rows.filter((x) => x.offline);
  measured.sort((x, y) => (y.ms ?? 0) - (x.ms ?? 0));

  console.log(`\n── Cost of one device, ms per ${r.seconds}s of audio ───────────────────`);
  console.log(`   empty render ${a.baselineMs} ms · ${measured.length} measured`
    + `${offline.length ? ` · ${offline.length} offline-only, not measured` : ''}`
    + `${errors.length ? ` · ${errors.length} failed to build` : ''}\n`);
  console.log(`   ${'ms'.padStart(8)}  ${'×RT'.padStart(6)}  device`);
  for (const x of measured) {
    console.log(`   ${pad(x.ms!.toFixed(1), 8)}  ${pad(`${x.factor}×`, 6)}  ${x.category}/${x.id}`);
  }
  for (const x of errors) console.log(`   ${pad('—', 8)}  ${pad('—', 6)}  ${x.category}/${x.id}  ${x.error}`);

  const total = measured.reduce((s, x) => s + (x.ms ?? 0), 0);
  const budget = r.seconds * 1000;
  console.log(`\n   all ${measured.length} at once: ${total.toFixed(0)} ms per ${r.seconds}s`
    + ` → ${(budget / (total + a.baselineMs)).toFixed(2)}× realtime`);
  // Where the money actually goes, which is what decides what to optimise next.
  const byCat = new Map<string, number>();
  for (const x of measured) byCat.set(x.category, (byCat.get(x.category) ?? 0) + (x.ms ?? 0));
  const cats = [...byCat.entries()].sort((p, q) => q[1] - p[1]);
  console.log('   by category:  '
    + cats.map(([c, ms]) => `${c} ${((100 * ms) / total).toFixed(0)}%`).join(' · '));
}

function printBypass(r: Result): void {
  const b = r.bypass;
  if (!b) return;
  console.log(`\n── Active against bypassed, ms per ${r.seconds}s above an empty render ──\n`);
  console.log(`   ${'active'.padStart(9)}${'bypassed'.padStart(10)}${'saved'.padStart(8)}`
    + `   active spread   device`);
  for (const x of b.rows) {
    const saved = x.savedPct === null ? 'n/a' : `${x.savedPct}%`;
    console.log(`   ${pad(x.activeMs.toFixed(1), 9)}${pad(x.bypassedMs.toFixed(1), 10)}`
      + `${pad(saved, 8)}   ${pad(`${x.activeSpread[0]}–${x.activeSpread[1]}`, 13)}   ${x.id}`);
  }
  const weak = b.rows.filter((x) => x.savedPct !== null && x.savedPct < 50);
  if (weak.length) {
    console.log(`\n   ⚠ bypassing saves under half the cost on: ${weak.map((x) => x.id).join(', ')}`);
    console.log('     A bypassed device should cost about what no device costs.');
  }
}

function printStrategy(r: Result): void {
  const s = r.strategy;
  if (!s) return;
  console.log(`\n── Six wirings of the same graph, median ms per ${r.seconds}s ───────────\n`);
  const cols = r.strategyNames;
  console.log(`   ${'device'.padEnd(14)}${cols.map((c) => pad(c, 14)).join('')}`);
  for (const row of s) {
    console.log(`   ${row.id.padEnd(14)}${cols.map((c) => pad(row.byStrategy[c] ?? '—', 14)).join('')}`);
  }
  console.log('\n   Expected: "setBypass" sits with "built, unwired" — a switched-off');
  console.log('   device should cost what an unwired one costs and no more.  "output cut"');
  console.log('   and "input cut" are the two halves it is built from; the gap from either');
  console.log('   to "built, unwired" is what the other half buys.  The floor is not zero:');
  console.log('   Chromium renders an IIRFilterNode fed or not, heard or not.');
}

function printInstruments(r: Result): void {
  const inst = r.instruments;
  if (!inst) return;
  const rows = inst.rows.filter((x) => !x.error);
  const broken = inst.rows.filter((x) => x.error);
  rows.sort((a, b) => b.msPerVoice - a.msPerVoice);
  const voices = rows[0]?.voices ?? 0;
  console.log(`\n── Cost of playing, ms per ${r.seconds}s of audio ─────────────────────`);
  console.log(`   ${voices} voices held throughout · empty render ${inst.baselineMs} ms`
    + ` · ${rows.length} instruments`
    + `${broken.length ? ` · ${broken.length} failed` : ''}\n`);
  console.log(`   ${'ms'.padStart(8)}  ${'per voice'.padStart(10)}  instrument`);
  for (const x of rows) {
    // A row at the noise floor is not a free instrument, it is an instrument
    // that made no sound — the sampler with no sample loaded reads this way,
    // and reporting it as cheap would be the benchmark lying by omission.
    const silent = x.ms < SILENT_MS;
    console.log(`   ${pad(x.ms.toFixed(1), 8)}  ${pad(x.msPerVoice.toFixed(3), 10)}  ${x.id}`
      + (silent ? '  (nothing sounded — needs something loaded to measure)' : ''));
  }
  for (const x of broken) console.log(`   ${pad('—', 8)}  ${pad('—', 10)}  ${x.id}  ${x.error}`);
  // A per-voice figure is only useful next to what a part asks for, so say it.
  const worst = rows.find((x) => x.ms >= SILENT_MS);
  if (worst) {
    const budget = r.seconds * 1000;
    const atBudget = Math.floor(budget / Math.max(1e-6, worst.msPerVoice));
    console.log(`\n   the dearest voice is ${worst.id} at ${worst.msPerVoice.toFixed(3)} ms`
      + ` — ${atBudget} of them fill ${r.seconds}s of budget on this machine`);
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cost-'));
  try {
    const bundle = path.join(tmp, 'probe.js');
    process.stdout.write('bundling the engine… ');
    await bundleProbe(bundle);
    console.log(`${(fs.statSync(bundle).size / 1024).toFixed(0)} KB`);

    // The page, its script and the worklet it loads, all in one directory so
    // the relative URL the engine uses resolves exactly as it does in a build.
    fs.writeFileSync(path.join(tmp, 'index.html'),
      '<!doctype html><meta charset="utf-8"><title>bench</title>'
      + '<script src="probe.js"></script>');
    fs.copyFileSync(
      path.join(DESKTOP, 'src/renderer/public/daw-detector.worklet.js'),
      path.join(tmp, 'daw-detector.worklet.js'));

    const mainPath = path.join(tmp, 'main.cjs');
    fs.writeFileSync(mainPath, mainScript(path.join(tmp, 'index.html'), {
      all: WANT_ALL, bypass: WANT_BYPASS, strategy: WANT_STRATEGY,
      instruments: WANT_INSTRUMENTS,
      seconds: SECONDS, reps: REPS, ids: IDS,
      notesPerSec: NOTES_PER_SEC, poly: POLY,
    }));

    console.log(`launching electron${needsXvfb() ? ' under xvfb' : ''}…`);
    const result = await runElectron(mainPath);

    console.log(`\nChromium ${result.chromium} · ${result.pluginCount} devices in the engine`
      + ` · median of ${result.reps} renders`);
    console.log(result.detectorWorklet
      ? 'Detector: the worklet — one node per detector, which is what ships.'
      : '⚠ Detector: the FOURTEEN-NODE fallback. The worklet did not load, so'
        + ' every dynamics device here is measured at its dearest.');
    console.log('Every number below belongs to THIS Chromium version and THIS machine.');

    printAll(result);
    printBypass(result);
    printStrategy(result);
    printInstruments(result);

    if (JSON_OUT) {
      fs.writeFileSync(JSON_OUT, JSON.stringify(result, null, 1));
      console.log(`\nwrote ${JSON_OUT}`);
    }
    console.log('');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(`\n${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
