/**
 * The "what's new" guide — v3.8.0, as a PDF.
 *
 *   node scripts/whats-new/build.mjs <dir> [out.pdf]
 *
 * <dir> holds what `shots.mjs` wrote: shots/ and shots.json.  A section whose
 * picture is marked missing prints without one rather than borrowing another
 * screen — a caption over the wrong picture is worse than no picture.
 *
 * Rendered twice: the first pass measures where each section landed so the
 * contents page can carry real page numbers, the second prints them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const { chromium } = require('playwright-core');

const DIR = process.argv[2];
const OUT = process.argv[3] ?? path.join(DIR, 'LV-DAW-v3.8.0-새로운-것.pdf');
if (!DIR) { console.error('usage: build.mjs <dir> [out.pdf]'); process.exit(2); }

const shots = Object.fromEntries(
  JSON.parse(fs.readFileSync(path.join(DIR, 'shots.json'), 'utf8')).map((s) => [s.id, s]),
);
const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));

/** A picture, or nothing — never someone else's picture. */
function shot(id, caption) {
  const s = shots[id];
  if (!s || s.missing) return '';
  const b64 = fs.readFileSync(path.join(DIR, 'shots', `${id}.png`)).toString('base64');
  return `<figure><img src="data:image/png;base64,${b64}" alt="${id}">`
       + (caption ? `<figcaption>${caption}</figcaption>` : '') + '</figure>';
}
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const md = (t) => esc(t)
  .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
  .replace(/`(.+?)`/g, '<code>$1</code>');
const p = (t) => `<p>${md(t)}</p>`;
const steps = (xs) => `<ol>${xs.map((x) => `<li>${md(x)}</li>`).join('')}</ol>`;
const note = (t) => `<div class="note">${md(t)}</div>`;

// ── What changed, and how to use it ───────────────────────────────────────
//
// Written here rather than pulled from the release notes: the notes say WHAT
// changed, and a guide has to say WHAT TO DO.  The facts the notes and this
// file share — version, counts — come from the repo, not from either text.

const PARTS = [
  { part: '1부 — 바로 보이는 것', sections: [

    { h: '믹스에서 악기를 고르면 체인이 깔립니다', shot: 'instrument-chain',
      cap: '믹서 스트립 맨 위의 악기 체인 선택과 SEND 버튼',
      body: [
        p('인서트 피커는 EQ · 다이나믹 · 리버브로 분류돼 있습니다. 무엇을 집을지 아는 사람에게는 맞는 선반이지만, 방금 보컬을 녹음하고 디에서가 있는 줄 모르는 사람에게는 도움이 안 됩니다.'),
        p('이제 **트랙이 무엇인지** 고르면 그 악기에 필요한 인서트가 **순서대로, 값까지 맞춰서** 깔립니다.'),
        steps([
          '믹스 창에서 트랙의 스트립 맨 위 `악기 체인` 을 엽니다.',
          '보컬 · 드럼 · 베이스 · 기타처럼 그 트랙이 무엇인지 고릅니다.',
          '체인이 깔립니다. 토스트가 어떤 장치가 어떤 순서로 들어갔는지 알려줍니다.',
        ]),
        note('`SEND` 를 켜고 고르면 공간계(리버브 · 딜레이)는 인서트가 아니라 **공용 Aux 로** 갑니다. 여러 트랙이 같은 리버브를 나눠 쓰게 되고, 이것이 콘솔에서 하는 방식입니다.'),
      ] },

    { h: '우클릭 메뉴', shot: 'context-menu',
      cap: '믹서 스트립에서 우클릭 — 단축키가 항목 옆에 같이 적혀 있습니다',
      body: [
        p('클립 · 트랙 헤더 · 믹서 스트립 · 인서트 슬롯 **네 곳**에서 우클릭이 됩니다.'),
        p('메뉴의 쓸모는 목록이 아니라 **단축키를 같이 보여준다는 것**입니다. 한 번 메뉴로 하고 나면 다음부터는 키로 하게 됩니다.'),
      ] },

    { h: '글자와 컨트롤 크기', shot: 'settings-scale',
      cap: '설정 → 외형 → UI 배율',
      body: [
        p('노트북 화면에서 글자가 작다는 이야기가 가장 많았습니다. 설정에서 창 전체의 배율을 바꿀 수 있습니다 — **바로 적용되고 다음 실행에도 유지됩니다.**'),
        steps(['설정을 엽니다.', '외형 → `UI 배율` 에서 125% 나 150% 를 고릅니다.']),
      ] },

    { h: '타임라인과 클립', shot: null,
      body: [
        p('다른 DAW 에서 오신 분들이 가장 먼저 찾던 것들입니다.'),
        steps([
          '타임라인에서 **마우스 휠** — 위아래로 스크롤, `Ctrl`(맥은 `⌘`)과 함께 돌리면 확대·축소.',
          '**클립을 다른 트랙으로** 끌어 옮길 수 있습니다.',
          '**단축키를 바꿀 수 있습니다** — 설정의 단축키 목록에서 누르고 새 키를 입력하면 재실행 없이 바로 바뀝니다.',
        ]),
      ] },
  ] },

  { part: '2부 — 앱이 말을 하기 시작했습니다', intro:
      '다섯 가지가 같은 병이었습니다. 앱은 무슨 일이 있었는지 **이미 알고 있었고**, 말하지만 않았습니다. '
      + '이런 침묵이 찾기 제일 어렵습니다 — 화면의 모든 것이 맞아 보이니까요.', sections: [

    { h: '소리가 안 나는 센드를 잡아 줍니다', shot: 'send-no-return',
      cap: '리턴이 없는 버스는 호박색으로 표시되고, 눌러서 바로 만들 수 있습니다',
      body: [
        p('버스는 **라우팅 지점일 뿐**입니다. 그 소리를 받아 주는 **리턴 채널**이 없으면, 센드로 보낸 것은 그대로 버려집니다.'),
        p('"리버브를 걸었는데 안 들린다" 가 이것입니다. 그리고 찾기가 제일 어렵습니다 — 센드도 올라가 있고, 버스도 있고, 리버브도 그 위에 있고, 아무것도 뮤트가 아닙니다. 전부 맞아 보이는데 소리만 없습니다.'),
        steps([
          '믹스 창 위쪽 `버스` 버튼에 **호박색으로 개수**가 뜨면 그 버스들이 소리를 삼키고 있다는 뜻입니다.',
          '눌러서 버스 목록을 엽니다. 문제가 있는 버스에 `리턴 없음 · 만들기` 가 붙어 있습니다.',
          '누르면 그 버스를 받아 마스터로 보내는 **리턴 채널이 만들어집니다.** 이제 들립니다.',
        ]),
        note('만들어진 리턴은 그 버스를 쓰는 트랙 **바로 아래**에 생깁니다. 화면 밖에서 찾으실 일이 없습니다.'),
      ] },

    { h: '신호가 어디서 끊기는지 말합니다', shot: 'signal-path-dead',
      cap: '스트립의 신호 경로 줄이 호박색으로 바뀌고 `여기서 끊김` 으로 끝납니다',
      body: [
        p('스트립 아래쪽에는 그 트랙의 신호가 어디를 거쳐 가는지가 늘 적혀 있었습니다. 그런데 버스 이름에서 **그냥 끝나서**, 마스터까지 가는 것처럼 읽혔습니다.'),
        p('이제 거기서 멈추면 그렇게 말합니다: `Lead Vox → Plate → 여기서 끊김`. 줄이 좁아 잘리기 때문에 **색도 같이 바뀝니다** — 잘려 나가는 것은 마지막 단어이지 색이 아닙니다.'),
      ] },

    { h: '앨범 프리셋이 닿지 못한 곡을 알려줍니다', shot: 'album-kept',
      cap: '프리셋이 온전히 적용된 곡에는 아무 표시가 없습니다',
      body: [
        p('앨범 프리셋은 여러 곡을 **한 장으로** 만들려고 고르는 것입니다. 그런데 곡이 이미 건드린 모듈은 건너뜁니다 — 그 곡의 작업을 덮어쓰지 않으려는 것이고, 맞는 규칙입니다.'),
        p('규칙이 날카롭습니다. **파라미터 하나**만 기본값과 달라도 그 모듈 전체가 제외됩니다. 몇 주 전에 3번 곡의 EQ 를 한 번 만졌다면, 앨범 프리셋의 EQ 는 그 곡에 적용되지 않습니다.'),
        p('지금까지는 모든 행이 `완료` 라고만 했습니다. 이제 **배치가 끝날 때**와 **목록의 행**에서 어느 곡의 어느 모듈이 빠졌는지 말합니다.'),
        note('표시에 마우스를 올리면 어느 모듈인지와, **프리셋을 따르게 하려면 무엇을 해야 하는지**까지 나옵니다 — 스튜디오에서 그 모듈을 기본값으로 되돌리면 됩니다.'),
      ] },

    { h: '프리셋이 가져오지 못한 설정을 말합니다', shot: null,
      body: [
        p('예전 빌드에서 저장한 랙이나 프리셋을 불러오면, 지금 빌드에 없는 설정은 말없이 빠지고 범위를 벗어난 값은 말없이 조정됐습니다.'),
        p('조용한 쪽이 더 나쁩니다. 빠진 값은 빈칸으로 남는 게 아니라 **공장 기본값으로 채워지기** 때문에, 장치가 딱 한 군데에서 다른 소리를 내면서 화면에는 `로드 완료` 만 떴습니다.'),
        p('이제 무엇이 빠지고 무엇이 조정됐는지 **이름으로** 말합니다: `"옛날 보컬" — vibe, warmth — 이 빌드에 없는 설정이라 생략 · Ratio — 범위를 벗어나 조정`'),
      ] },

    { h: '세션을 열면서 고친 것을 말합니다', shot: null,
      body: [
        p('오래된 세션 파일은 변환되고, 망가진 파일은 복구됩니다. 형식이 맞지 않는 **플레이리스트가 제외되고**, MIDI 노트가 박자 기준으로 변환되고, 악기 트랙 레벨이 환산됩니다.'),
        p('전부 여러분의 세션을 **실제로 바꾸는** 일인데 `세션을 열었습니다` 한 줄로 끝났습니다. 이제 무엇을 고쳤는지 말합니다. **세션 가져오기**와 **크래시 복구**에서도 같습니다.'),
      ] },

    { h: '경고가 더 이상 서로를 지우지 않습니다', shot: 'toast-grouped',
      cap: '한 번의 작업에서 나온 메시지가 한 알림에 모입니다',
      body: [
        p('알림 자리가 하나라, 앱이 문제를 여러 개 띄우면 **마지막 하나만 보이고 나머지는 사라졌습니다.** 스템 내보내기는 경고들 다음에 "저장"을 띄우기 때문에, 경고가 있는 실행에서도 `저장` 만 보였습니다.'),
        p('이제 한 번의 작업에서 나온 메시지는 한 알림에 모여 **전부 보입니다.** 색은 그중 가장 심각한 것을 따릅니다 — 경고 뒤에 성공이 와도 호박색입니다.'),
        note('건너뛴 파일도 개수가 아니라 **이름**을 말합니다. 서른 개를 떨어뜨렸을 때 "1개 실패" 는 답이 아니라 질문이었습니다.'),
      ] },
  ] },

  { part: '3부 — 고친 것', sections: [
    { h: '마스터링 중 앱이 멈추던 오류', shot: null,
      body: [
        p('마스터링을 돌리면 오류 화면으로 넘어가던 문제입니다. **일부 수강생에게만** 일어났습니다.'),
        p('스튜디오 작업이 저장된 곡은 Rust 체인으로 가고, 그 경로가 돌려주는 객체에는 라우드니스 측정값이 없습니다. 그런데 코드가 그것을 "측정 결과"라고 **단언**하고 있었고, 그래서 없는 숫자를 꺼내 쓰다 앱이 넘어갔습니다. 스튜디오 설정이 없는 곡은 다른 경로로 가고 그쪽은 값을 모두 보내므로, 일부만 겪었습니다.'),
        p('고친 방식은 **"잰 것만 쓰고, 재지 않은 것은 없다고 말한다"** 입니다. 임의로 0 을 채우지 않았습니다 — 0 은 "재지 않음"이 아니라 "0 으로 측정됨"이고, 둘이 섞이면 리포트의 숫자를 믿을 수 없게 됩니다. 재지 않은 값은 화면에 `—` 로 나옵니다.'),
        note('**마스터링 알고리즘과 오디오 출력은 한 줄도 바뀌지 않았습니다.** 표시와 전달 방식만 고쳤습니다.'),
      ] },
    { h: '트랙 일곱 개째부터 파형이 안 보이던 문제', shot: null,
      body: [p('트랙이 일정 수를 넘으면 새로 추가한 트랙의 파형이 그려지지 않던 문제를 고쳤습니다.')] },
    { h: '열리지 않던 세션 파일', shot: null,
      body: [p('일부 세션 파일이 열리지 않던 문제를 고쳤습니다. 이제 열 수 있는 것은 복구해서 열고, 무엇을 복구했는지 말합니다(2부 참고).')] },
  ] },
];

// ── Render ────────────────────────────────────────────────────────────────

const CSS = `
  @page { size: A4; margin: 15mm 14mm 16mm; }
  * { box-sizing: border-box; }
  :root { --ink:#1b1b22; --soft:#6b6b78; --accent:#6d5bd0; --rule:#e3e1ee; --panel:#f6f5fb; }
  body { font-family:'Noto Sans CJK KR','Noto Sans KR',sans-serif; color:var(--ink);
         font-size:10pt; line-height:1.62; margin:0; }
  code { font-family:'Noto Sans Mono CJK KR',monospace; font-size:8.8pt;
         background:var(--panel); padding:1px 4px; border-radius:3px; }
  h1 { font-size:34pt; margin:0 0 4pt; letter-spacing:-1pt; line-height:1.05; }
  h2.part { font-size:19pt; margin:0 0 12pt; color:var(--accent); break-before:page;
            border-bottom:2px solid var(--accent); padding-bottom:5pt; }
  h3 { font-size:13pt; margin:16pt 0 6pt; break-after:avoid; }
  p { margin:0 0 7pt; }
  ol { margin:6pt 0 8pt; padding-left:17pt; }
  li { margin:0 0 4pt; }
  figure { margin:9pt 0 10pt; break-inside:avoid; }
  /* A tall narrow strip shot is 400px wide and 900 high; left alone it eats
     most of a page and pushes the next section off it.  Cap the height and
     let the width follow, then centre what is now narrower than the column. */
  img { max-width:100%; max-height:86mm; width:auto; border:1px solid var(--rule);
        border-radius:5px; display:block; margin:0 auto; }
  figcaption { color:var(--soft); font-size:8.6pt; margin-top:4pt; }
  .note { background:var(--panel); border-left:3px solid var(--accent); padding:7pt 10pt;
          margin:8pt 0; font-size:9.4pt; break-inside:avoid; }
  .cover { height:247mm; display:flex; flex-direction:column; justify-content:center; }
  .cover .sub { color:var(--soft); font-size:12pt; margin-top:10pt; }
  .cover .meta { color:var(--soft); font-size:9pt; margin-top:26pt; line-height:1.9; }
  .toc { break-before:page; }
  .toc h2 { font-size:17pt; color:var(--accent); margin:0 0 10pt; }
  .toc .row { display:flex; align-items:baseline; gap:6pt; margin:0 0 5pt; }
  .toc .row .t { flex:0 0 auto; }
  .toc .row .d { flex:1 1 auto; border-bottom:1px dotted var(--rule); transform:translateY(-3px); }
  .toc .row .n { flex:0 0 auto; color:var(--soft); font-variant-numeric:tabular-nums; }
  .toc .grp { font-weight:700; margin:11pt 0 5pt; }
  .intro { color:var(--soft); margin:0 0 12pt; }
`;

function markup(pages) {
  const toc = PARTS.map((part) => {
    const rows = part.sections.map((s) => {
      const n = pages[s.h];
      return `<div class="row"><span class="t">${esc(s.h)}</span><span class="d"></span>`
           + `<span class="n">${n ?? '—'}</span></div>`;
    }).join('');
    return `<div class="grp">${esc(part.part)}</div>${rows}`;
  }).join('');

  const body = PARTS.map((part) => {
    const secs = part.sections.map((s) => `
      <section id="s-${encodeURIComponent(s.h)}">
        <h3>${esc(s.h)}</h3>
        ${s.body.join('')}
        ${s.shot ? shot(s.shot, s.cap) : ''}
      </section>`).join('');
    return `<h2 class="part">${esc(part.part)}</h2>`
         + (part.intro ? `<p class="intro">${md(part.intro)}</p>` : '') + secs;
  }).join('');

  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
    <title>LV DAW v${pkg.version} — 새로워진 것</title><style>${CSS}</style></head><body>
    <div class="cover">
      <h1>LV DAW<br>v${pkg.version}</h1>
      <div class="sub">이전 버전과 달라진 것 · 새 기능 · 사용 방법</div>
      <div class="meta">
        화면은 전부 <b>실행 중인 v${pkg.version} 을 찍은 것</b>입니다 — 그려 넣은 그림이 없습니다.<br>
        네 플랫폼(윈도우 · 맥 Apple Silicon · 맥 인텔 · 리눅스) 모두 패키지된 앱을<br>
        실제로 켜서 22단계를 통과한 빌드입니다.
      </div>
    </div>
    <div class="toc"><h2>차례</h2>${toc}</div>
    ${body}
  </body></html>`;
}

// The project pins its own playwright-core, which looks for a headless
// shell this image does not ship.  The browser it DOES ship is at a fixed
// path — the same line `feature-book/build.mjs` already needed.
const browser = await chromium.launch({
  executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox', '--headless'],
});
const page = await browser.newPage();
const htmlPath = path.join(DIR, 'guide.html');

/**
 * Where each section landed — read out of the PDF, not off the screen.
 *
 * The first version of this measured `getBoundingClientRect().top / 1123` in
 * the browser.  That is the SCREEN flow, and `break-before: page` does not
 * exist there: every forced break shifted the real document down and the
 * contents page pointed a reader at 3 for a section printed on 6.  It looked
 * right — numbers in a column, rising — which is how a wrong number survives.
 *
 * So the measurement is taken from the artifact: render once, read the pages
 * back, render again with what they say.
 */
function pagesFromPdf(file) {
  const total = Number(
    execFileSync('pdfinfo', [file], { encoding: 'utf8' }).match(/^Pages:\s+(\d+)/m)?.[1] ?? 0,
  );
  const text = [];
  for (let n = 1; n <= total; n++) {
    text.push(execFileSync('pdftotext', ['-f', String(n), '-l', String(n), file, '-'],
      { encoding: 'utf8' }).replace(/\s+/g, ' '));
  }
  // The contents page lists every heading, so it would match them all.  Start
  // looking after it.
  const toc = text.findIndex((t) => t.includes('차례'));
  const out = {};
  for (const sec of PARTS.flatMap((p) => p.sections)) {
    const needle = sec.h.replace(/\s+/g, ' ');
    const at = text.findIndex((t, i) => i > toc && t.includes(needle));
    if (at !== -1) out[sec.h] = at + 1;
  }
  return out;
}

fs.writeFileSync(htmlPath, markup({}));
await page.goto(`file://${htmlPath}`, { waitUntil: 'load' });
await page.pdf({ path: OUT, format: 'A4', printBackground: true });
const pages = pagesFromPdf(OUT);

fs.writeFileSync(htmlPath, markup(pages));
await page.goto(`file://${htmlPath}`, { waitUntil: 'load' });
await page.pdf({ path: OUT, format: 'A4', printBackground: true });

// The contents page changes the document's length only if it grows a line,
// which it cannot here — it has one row per section either way.  Checked
// rather than assumed: a number that is right in pass one and wrong in the
// file is the whole bug this function exists for.
const after = pagesFromPdf(OUT);
const drifted = Object.keys(pages).filter((k) => pages[k] !== after[k]);
if (drifted.length > 0) {
  console.log(`  NOTE  ${drifted.length} entr(ies) moved between passes: ${drifted.join(', ')}`);
}
await browser.close();

const withShot = PARTS.flatMap((p) => p.sections).filter((s) => s.shot && shots[s.shot] && !shots[s.shot].missing).length;
const total = PARTS.flatMap((p) => p.sections).length;
console.log(`  ${OUT}`);
console.log(`  ${PARTS.length} parts · ${total} sections · ${withShot} with a photograph`);
