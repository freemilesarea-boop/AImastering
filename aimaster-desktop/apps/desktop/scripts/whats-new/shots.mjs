/**
 * Screens for the "what's new" guide — photographed, not drawn.
 *
 *   node scripts/whats-new/shots.mjs <outdir> [cdp-port]
 *
 * Every shot READS BACK where the app actually is before the shutter.  The
 * feature book learned this the expensive way: `setPage` can decline, the
 * store's field is `currentPage` and not `page`, and a capture that does not
 * check photographs the wrong screen under the right caption and looks
 * perfect doing it.  Three chapters shipped that way before anyone noticed.
 *
 * A scene that cannot be set up is RECORDED AS MISSING rather than faked, and
 * one failure does not stop the others.  The guide then prints that section
 * without a picture, which is honest; a picture of the wrong thing is not.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const { chromium } = require('playwright-core');

const OUT = process.argv[2];
const PORT = process.argv[3] ?? '9333';
if (!OUT) { console.error('usage: shots.mjs <outdir> [port]'); process.exit(2); }
fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
const page = browser.contexts()[0].pages()[0];
await page.waitForLoadState('domcontentloaded');
await page.setViewportSize({ width: 1440, height: 900 });
await page.keyboard.press('Shift');          // setPage is refused before one
await sleep(250);

const manifest = [];

async function where() {
  return page.evaluate(async () => {
    const app = await import('/stores/appStore.ts');
    const daw = await import('/stores/dawStore.ts');
    return `${app.useAppStore.getState().currentPage}/${daw.useDawStore.getState().window ?? '-'}`;
  });
}

async function shoot(id, clip) {
  const file = path.join(OUT, 'shots', `${id}.png`);
  await page.screenshot(clip ? { path: file, clip } : { path: file });
  const at = await where();
  const { size } = fs.statSync(file);
  manifest.push({ id, at, bytes: size });
  console.log(`  ok    ${id.padEnd(24)} ${at.padEnd(12)} ${(size / 1024).toFixed(0)}KB`);
}

async function goPage(id) {
  await page.evaluate((p) => import('/stores/appStore.ts')
    .then((m) => m.useAppStore.getState().setPage(p)), id);
  await sleep(900);
  const at = await page.evaluate(() => import('/stores/appStore.ts')
    .then((m) => m.useAppStore.getState().currentPage));
  if (at !== id) throw new Error(`asked for page '${id}', app is on '${at}'`);
}
async function goWindow(mode) {
  await page.evaluate((w) => import('/stores/dawStore.ts')
    .then((m) => m.useDawStore.getState().setWindow(w)), mode);
  await sleep(800);
  const at = await page.evaluate(() => import('/stores/dawStore.ts')
    .then((m) => m.useDawStore.getState().window));
  if (at !== mode) throw new Error(`asked for window '${mode}', DAW is on '${at}'`);
}

/** The box a node occupies, padded, clamped to the viewport. */
async function box(fn, pad = 16) {
  const r = await page.evaluate(fn);
  if (!r) return undefined;
  const x = Math.max(0, r.x - pad), y = Math.max(0, r.y - pad);
  return { x, y,
    width: Math.min(1440 - x, r.width + pad * 2),
    height: Math.min(900 - y, r.height + pad * 2) };
}

/**
 * Run one scene; a failure is recorded, not thrown.
 *
 * Each one starts from a cleared screen.  The app outlives this script, so an
 * overlay left open by the previous run — or by a probe someone ran by hand —
 * sits on top of the next scene and is photographed with it.  That happened:
 * a context menu from an earlier right-click covered the mixer strip this
 * script was trying to show, and the shot looked deliberate.
 */
async function scene(id, fn) {
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await sleep(200);
  try { await fn(); }
  catch (err) {
    manifest.push({ id, missing: String(err?.message ?? err).slice(0, 180) });
    console.log(`  MISS  ${id.padEnd(24)} ${String(err?.message ?? err).slice(0, 90)}`);
  }
}



// ── Scenes ────────────────────────────────────────────────────────────────

/** A session with one audio track, a send to a bus, and NO return channel. */
async function silentSendSession() {
  return page.evaluate(async () => {
    const daw = await import('/stores/dawStore.ts');
    const ops = await import('/daw/model/session-ops.ts');
    const vox = ops.createTrack('Lead Vox', 'audio');
    const plate = ops.createBus('Plate');
    let s = ops.addTrack(ops.createSession('guide'), vox);
    s = { ...s, buses: [plate] };
    s = ops.setSend(s, vox.id, ops.createSend(0, plate.id, { levelDb: -12 }));
    daw.useDawStore.getState().loadSession(s);
    return { trackId: vox.id, busId: plate.id };
  });
}

await scene('send-no-return', async () => {
  await goPage('daw');
  await silentSendSession();
  await goWindow('mix');
  // Open the bus panel — the warning count rides on the toggle, but the fix
  // button lives inside.
  const open = () => page.evaluate(() => [...document.querySelectorAll('button')]
    .some((b) => (b.textContent ?? '').trim() === '리턴 없음 · 만들기'));
  for (let i = 0; i < 3 && !(await open()); i++) {
    await page.evaluate(() => [...document.querySelectorAll('button')]
      .find((b) => (b.textContent ?? '').startsWith('버스 '))?.click());
    await sleep(400);
  }
  if (!(await open())) throw new Error('the bus panel never showed the fix button');
  await shoot('send-no-return', { x: 0, y: 92, width: 1200, height: 160 });
});

await scene('signal-path-dead', async () => {
  // The same session, with the TRACK's own output routed into the dead bus:
  // then the strip's own路 readout is the one that stops.
  const ids = await page.evaluate(async () => {
    const daw = await import('/stores/dawStore.ts');
    const ops = await import('/daw/model/session-ops.ts');
    const st = daw.useDawStore.getState();
    const s = st.session;
    const t = s.tracks.find((x) => x.kind === 'audio');
    st.loadSession(ops.setOutput(s, t.id, { kind: 'bus', busId: s.buses[0].id }));
    return { ok: true };
  });
  if (!ids.ok) throw new Error('could not route the track');
  await sleep(700);
  const b = await box(() => {
    const p = [...document.querySelectorAll('p.text-amber-400')]
      .find((x) => (x.textContent ?? '').includes('끊김'));
    if (!p) return null;
    // The whole channel strip, not the one line: at 8px the line alone is a
    // smudge, and what the reader needs to recognise is WHERE it sits.
    const strip = p.closest('div[class*="border-r"]') ?? p.parentElement;
    const r = (strip ?? p).getBoundingClientRect();
    return { x: r.x, y: Math.max(0, r.y), width: r.width, height: Math.min(520, r.height) };
  }, 12);
  if (!b) throw new Error('no amber signal-path readout on screen');
  await shoot('signal-path-dead', b);
});

await scene('album-kept', async () => {
  await goPage('home');
  await page.evaluate(async () => {
    const audio = await import('/stores/audioStore.ts');
    const rows = [
      { fileName: '01 Opening.wav', kept: [] },
      { fileName: '02 Chorus.wav',  kept: ['eq', 'multiband'] },
      { fileName: '03 Closing.wav', kept: ['limiter'] },
    ].map((r, i) => ({
      id: `g-${i}`, filePath: `/tmp/${r.fileName}`, fileName: r.fileName,
      status: 'done', progress: 100, progressStage: '', renderedPath: 'studio',
      masteringResult: { outputPath: `/tmp/o-${i}.wav` },
      layered: { applied: ['reverb'], kept: r.kept },
    }));
    audio.useAudioStore.setState({ queue: rows });
  });
  await sleep(900);
  const b = await box(() => {
    const marks = [...document.querySelectorAll('span')]
      .filter((e) => (e.textContent ?? '').trim().startsWith('앨범 '));
    if (marks.length === 0) return null;
    // From the FIRST queue row, not the first mark: a reader has to see the
    // song that came out clean beside the two that did not, or the picture
    // says "every row is marked", which is the opposite of the feature.
    const rows = [...document.querySelectorAll('div')]
      .filter((d) => /01 Opening\.wav/.test(d.textContent ?? '') && d.children.length > 0);
    const first = rows[rows.length - 1];
    const rs = marks.map((m) => m.getBoundingClientRect());
    const top = first ? first.getBoundingClientRect().y : Math.min(...rs.map((r) => r.y));
    const bot = Math.max(...rs.map((r) => r.y + r.height));
    return { x: 300, y: top - 16, width: 840, height: (bot - top) + 90 };
  }, 10);
  if (!b) throw new Error('no 앨범 … 미적용 mark on any row');
  await shoot('album-kept', b);
});

await scene('toast-grouped', async () => {
  await page.evaluate(async () => {
    const app = await import('/stores/appStore.ts');
    const n = app.useAppStore.getState().notify;
    n('1개 추가 · 2개 건너뜀 · 1개는 설정 일부가 빠진 채로', 'info');
    n('"둘" — 이 빌드에 없는 장치(tape-machine-9000)', 'warning');
    n('"셋" — 프리셋 한도(200개)를 넘었습니다', 'warning');
    n('하나 — warmth, vibe — 이 빌드에 없는 설정이라 생략 · Ratio — 범위를 벗어나 조정', 'warning');
  });
  await sleep(500);
  const b = await box(() => {
    const el = [...document.querySelectorAll('div')]
      .find((d) => /bottom-4 left-4 right-4/.test(d.className) && /rounded-xl/.test(d.className));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, 20);
  if (!b) throw new Error('the toast was not on screen');
  await shoot('toast-grouped', b);
});

await scene('instrument-chain', async () => {
  await goPage('daw');
  await page.evaluate(async () => {
    const daw = await import('/stores/dawStore.ts');
    const ops = await import('/daw/model/session-ops.ts');
    const vox = ops.createTrack('Lead Vox', 'audio');
    daw.useDawStore.getState().loadSession(ops.addTrack(ops.createSession('chain'), vox));
  });
  await goWindow('mix');
  const picker = await box(() => {
    const el = [...document.querySelectorAll('select')]
      .find((s) => (s.getAttribute('title') ?? '').startsWith('악기를 고르면'));
    if (!el) return null;
    // The top of the strip only: SMART · INSERTS · the picker · SEND.  The
    // whole strip is a column of faders the reader is not being told about.
    const strip = el.closest('div[class*="border-r"]') ?? el.parentElement;
    const r = (strip ?? el).getBoundingClientRect();
    const e = el.getBoundingClientRect();
    return { x: r.x, y: Math.max(0, r.y), width: r.width, height: (e.y - r.y) + e.height + 26 };
  }, 12);
  if (!picker) throw new Error('the instrument-chain picker is not in the mixer strip');
  await shoot('instrument-chain', picker);
});

await scene('context-menu', async () => {
  // The handler is on the MIXER STRIP (MixWindow.tsx), not the edit window's
  // track header — found by reading the code after a synthetic `contextmenu`
  // on the header changed nothing.  A real right-click, because React's
  // handler wants a real one: the dispatched event bubbled and did nothing.
  await goWindow('mix');
  await sleep(500);
  await page.mouse.click(60, 400, { button: 'right' });
  await sleep(600);
  const menu = await box(() => {
    const m = [...document.querySelectorAll('div')]
      .find((d) => /fixed/.test(d.className) && /min-w-\[220px\]/.test(d.className));
    if (!m) return null;
    const r = m.getBoundingClientRect();
    return { x: r.x, y: Math.max(0, r.y), width: r.width, height: Math.min(560, r.height) };
  }, 10);
  if (!menu) throw new Error('the strip context menu did not open');
  await shoot('context-menu', menu);
  await page.keyboard.press('Escape');
  await sleep(300);
});

await scene('settings-scale', async () => {
  await goPage('settings');
  await sleep(600);
  const b = await box(() => {
    const label = [...document.querySelectorAll('*')]
      .find((e) => /글자 크기|화면 배율|UI 배율/.test(e.textContent ?? '')
                   && e.children.length === 0);
    if (!label) return null;
    const card = label.closest('div')?.parentElement?.parentElement
      ?? label.closest('div')?.parentElement ?? label.parentElement;
    const r = (card ?? label).getBoundingClientRect();
    return { x: r.x, y: Math.max(0, r.y), width: Math.min(900, r.width), height: Math.min(300, r.height) };
  }, 16);
  if (!b) throw new Error('no UI-scale control found on the settings page');
  await shoot('settings-scale', b);
});

fs.writeFileSync(path.join(OUT, 'shots.json'), JSON.stringify(manifest, null, 1));
const ok = manifest.filter((m) => !m.missing).length;
console.log(`\n  ${ok}/${manifest.length} scenes captured`);
await browser.close();
process.exit(0);
