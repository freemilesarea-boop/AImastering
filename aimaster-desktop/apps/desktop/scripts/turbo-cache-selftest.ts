/**
 * turbo-cache-selftest — the cache that reported green for a tree it had not tested.
 *
 * `pnpm test` answered with
 *
 *     ✓ 236/236 selftests passed in 1244.6s
 *      Tasks:    2 cached, 2 total
 *        Time:    121ms >>> FULL TURBO
 *
 * on a working tree whose mastering engine had just been rewritten.  The
 * giveaway was the duration: 1244.6s is how long the PREVIOUS run took, read
 * back out of the cache.
 *
 * Measured, before the fix: appending a line to
 * `services/python-audio/app/mastering/genres.py` left `@aimaster/desktop#test`
 * hashed at `708a4b95e7ee55b1` — byte-identical.  Turbo's default `inputs` are
 * the files inside the package plus its workspace dependencies' hashes, and
 * `services/python-audio` is neither: it has no `package.json`, so despite
 * `services/*` being a pnpm workspace glob, neither pnpm nor turbo sees the
 * directory at all.
 *
 * Two steps of this suite do depend on it — `python-suite-selftest` asks pytest
 * to plan the Python suite, and `python-rpc-selftest` spawns the engine — so a
 * Python change that broke either was reported as passing, from cache.
 *
 * THE OPPOSITE FAILURE IS AS BAD, and the first attempt at the fix had it:
 * `../../services/python-audio/**` on its own pulled in 178 files of
 * `__pycache__` and `.pytest_cache`, which the Python suite rewrites every run.
 * A hash that moves on its own never hits, so the cache stops working and
 * nobody can tell that from it working.  Both directions are checked below.
 */
export {};

import { readFileSync } from 'node:fs';
import path from 'node:path';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

const DESKTOP = path.resolve(__dirname, '..');
const ROOT = path.resolve(DESKTOP, '..', '..');

type TurboTask = {
  inputs?: string[];
  dependsOn?: string[];
  outputs?: string[];
  cache?: boolean;
};
// turbo.json carries `//` comments — turbo's own parser accepts them, and the
// reasoning for this task's inputs lives in them, so they are stripped here
// rather than the file being flattened to plain JSON to suit this reader.
const turboSource = readFileSync(path.join(ROOT, 'turbo.json'), 'utf8');
const turbo = JSON.parse(
  turboSource.replace(/^\s*\/\/.*$/gm, ''),
) as { tasks: Record<string, TurboTask> };
const pkg = JSON.parse(
  readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'),
) as {
  name: string;
  scripts: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

console.log('\n=== the cache that reported green for an untested tree ===\n');

const TASK = '@aimaster/desktop#test';
const task = turbo.tasks[TASK];
check(
  'the suite task declares its own inputs',
  Boolean(task?.inputs?.length),
  task?.inputs
    ? `${task.inputs.length} patterns`
    : `turbo.json has no ${TASK} task, so the default inputs apply and they `
      + 'stop at the package boundary',
);

const inputs = task?.inputs ?? [];

// ── The default inputs must still be there ──────────────────────────────────
//
// Declaring `inputs` REPLACES the defaults.  Without the sentinel, the task
// would hash only what is listed and a change to the app's own source would
// not invalidate it -- the same defect, pointed the other way.
check(
  'the package\'s own files are still hashed',
  inputs.includes('$TURBO_DEFAULT$'),
  'without $TURBO_DEFAULT$ an explicit inputs list replaces the defaults, so '
  + 'the app\'s own source would stop invalidating the cache',
);

// ── Every out-of-package path the suite reads is accounted for ──────────────
//
// The general rule, not just the one case that was found: a `test:*` script
// that reaches outside `apps/desktop` is reaching for something turbo does not
// hash by default, and it has to be either a declared workspace dependency or
// a declared input.
const workspaceDeps = new Set(
  Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
    .filter(([, v]) => String(v).startsWith('workspace:'))
    .map(([k]) => k),
);
check(
  'the workspace dependencies are readable from the manifest',
  workspaceDeps.size > 0,
  [...workspaceDeps].join(', '),
);

/** Directory names under the repo root that a workspace dep already covers. */
const COVERED_BY_WORKSPACE = new Set(['packages', 'node_modules']);

const outOfPackage = new Set<string>();
for (const cmd of Object.values(pkg.scripts)) {
  for (const m of cmd.matchAll(/\.\.\/\.\.\/([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?)/g)) {
    outOfPackage.add(m[1]);
  }
}
check(
  'the manifest still reaches outside the package',
  outOfPackage.size > 0,
  [...outOfPackage].join(', ') || 'none found, so this check has gone blind',
);

for (const target of [...outOfPackage].sort()) {
  const top = target.split('/')[0];
  if (COVERED_BY_WORKSPACE.has(top)) {
    check(`${target} is covered`, true, 'workspace dependency or node_modules');
    continue;
  }
  const declared = inputs.some(
    (p) => !p.startsWith('!') && p.includes(`../../${target}`),
  );
  check(
    `${target} is declared as an input`,
    declared,
    declared
      ? 'listed in the task inputs'
      : `a test script reads ../../${target} and nothing hashes it, so a `
        + 'change there leaves the cache believing it is still valid',
  );
}

// ── The generated files are excluded, or the cache never hits ───────────────
//
// Each of these is rewritten by running the Python suite.  Measured: with
// `../../services/python-audio/**` alone, 178 of the 402 hashed files were
// these, so a run invalidated its own result.
const MUST_EXCLUDE: Array<[string, string]> = [
  ['__pycache__', 'pytest rewrites it on every run'],
  ['*.pyc', 'bytecode, rewritten with __pycache__'],
  ['.pytest_cache', 'pytest writes its own cache directory'],
];
check(
  'the inputs exclude nothing but generated files',
  inputs.filter((p) => p.startsWith('!')).every(
    (p) => MUST_EXCLUDE.some(([fragment]) => p.includes(fragment)),
  ),
  'an exclusion that is not a generated file is a real input being hidden — '
  + 'which is the defect this task\'s inputs exist to fix, pointed inward',
);
for (const [fragment, why] of MUST_EXCLUDE) {
  const excluded = inputs.some((p) => p.startsWith('!') && p.includes(fragment));
  check(
    `${fragment} is excluded`,
    excluded,
    excluded ? why : `${why}, so including it makes the hash move on its own `
      + 'and the cache stops hitting — which looks exactly like it working',
  );
}

// ── The two steps that gave this file its reason ────────────────────────────
//
// If either stops existing, the Python directory may no longer belong in this
// task's inputs, and a check that no longer has a reason should say so rather
// than pass quietly.
for (const name of ['test:python-suite', 'test:python-rpc']) {
  check(
    `${name} still exists`,
    typeof pkg.scripts[name] === 'string',
    pkg.scripts[name]
      ?? 'the step that makes this suite depend on the Python engine is gone; '
        + 'if nothing here reads it any more, drop the inputs too',
  );
}


// ── And the config is not the behaviour ─────────────────────────────────────
//
// Everything above reads turbo.json.  That catches the fix being deleted, and
// it would not catch turbo interpreting the patterns differently than intended
// -- `../../` in `inputs` is not something the documentation promises, and it
// worked when measured on 2.8.20.  So the hash itself is asked, twice, with a
// Python file changed in between.
//
// Skipped rather than failed when turbo cannot be run at all (no binary, no
// network for its telemetry, a sandbox that refuses the subprocess): this file
// is one step of a 237-step suite and a missing tool is not a broken cache.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync as readFile, writeFileSync } from 'node:fs';

const PROBE = path.join(
  ROOT, 'services', 'python-audio', 'app', 'mastering', 'genres.py',
);

function suiteHash(): string | null {
  const out = spawnSync(
    'pnpm', ['exec', 'turbo', 'run', 'test', '--dry=json', '--filter=@aimaster/desktop'],
    { cwd: ROOT, encoding: 'utf8', timeout: 180_000 },
  );
  if (out.status !== 0 || !out.stdout) return null;
  try {
    const parsed = JSON.parse(out.stdout) as {
      tasks: Array<{ taskId: string; hash: string }>;
    };
    return parsed.tasks.find((t) => t.taskId === TASK)?.hash ?? null;
  } catch {
    return null;
  }
}

const before = suiteHash();
if (before === null) {
  console.log('  skip turbo could not be asked for a hash — config checked, '
            + 'behaviour not');
} else {
  const original = readFile(PROBE, 'utf8');
  let changed: string | null = null;
  try {
    appendFileSync(PROBE, '\n# turbo-cache-selftest probe\n');
    changed = suiteHash();
  } finally {
    writeFileSync(PROBE, original);
  }
  const restored = suiteHash();

  check(
    'a Python engine change moves the suite hash',
    changed !== null && changed !== before,
    changed === before
      ? `both ${before} — this is the defect itself: the cache would serve a `
        + 'result from before the engine changed'
      : `${before} → ${changed}`,
  );
  check(
    'reverting the change restores the hash',
    restored === before,
    restored === before
      ? 'so the hash tracks content and not time'
      : `${before} → ${restored}, so something else moved it and the cache can `
        + 'never hit`',
  );
}

check(
  'turbo.json still explains why these inputs exist',
  /708a4b95e7ee55b1/.test(turboSource) && /__pycache__/.test(turboSource),
  'the measured hash and the reason for the exclusions are the only record of '
  + 'what this block is for; a later reader with neither will delete it',
);

console.log(`\n${passed}/${passed + failed} passed\n`);
if (failed > 0) process.exit(1);
