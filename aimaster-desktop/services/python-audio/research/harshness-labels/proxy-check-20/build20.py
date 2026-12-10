"""Build the 20-pair validation page.

What the page is NOT given: the predictions.  They live in pairs20.json, which
stays here; the page carries only the audio, the excerpt window, the playback
gain and which side is which.  A judge who reads the page source still cannot
read the answer off it.

Playback is level-matched to the quieter side of each pair, because a 4.2 dB
level difference reads as "harsher" on its own and would be scored as if the
spectrum had caused it.
"""
import json
import sys
from pathlib import Path

PAIRS, OUT = Path(sys.argv[1]), Path(sys.argv[2])
pairs = json.loads(PAIRS.read_text())

blind = [{
    "seq": p["seq"],
    "artist": p["artist"],
    "kind": p["role"],
    "lo": p["lo"],
    "hi": p["hi"],
    "lo_played_first": p["lo_played_first"],
    "len": p["excerpt_length_sec"],
} for p in pairs]

HTML = """<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Harshness Check</title>
<style>
  :root {
    --bg:#0f1117; --fg:#e8eaf0; --dim:#8b91a3; --line:#272b36;
    --a:#7dd3fc; --b:#fca5a5; --ok:#86efac; color-scheme:dark;
  }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) {
      --bg:#fbfbfd; --fg:#15171e; --dim:#5d6474; --line:#e2e5ec;
      --a:#0369a1; --b:#b91c1c; --ok:#15803d; color-scheme:light;
    }
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);
    font:15px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
  main{max-width:640px;margin:0 auto;padding:28px 16px 48px}
  h1{font-size:20px;margin:0 0 4px}
  .sub{color:var(--dim);font-size:13px;margin:0 0 24px}
  .card{border:1px solid var(--line);border-radius:12px;padding:20px;margin:16px 0}
  label{display:block;font-size:13px;color:var(--dim);margin:12px 0 4px}
  input,select{width:100%;padding:9px 11px;border:1px solid var(--line);
    border-radius:8px;background:transparent;color:var(--fg);font:inherit}
  button{font:inherit;padding:11px 16px;border:1px solid var(--line);
    border-radius:9px;background:transparent;color:var(--fg);cursor:pointer}
  button:hover:not(:disabled){border-color:var(--fg)}
  button:disabled{opacity:.38;cursor:default}
  .primary{background:var(--fg);color:var(--bg);border-color:var(--fg);font-weight:600}
  .row{display:flex;gap:10px;flex-wrap:wrap}
  .row>button{flex:1;min-width:120px}
  .big{font-size:17px;padding:20px 16px;font-weight:600}
  #ba{border-color:var(--a)} #bb{border-color:var(--b)}
  .bar{height:5px;background:var(--line);border-radius:3px;overflow:hidden;margin:4px 0 20px}
  .bar>i{display:block;height:100%;background:var(--ok);transition:width .25s}
  .now{text-align:center;font-size:44px;font-weight:700;letter-spacing:.04em;
    margin:18px 0 6px;min-height:56px}
  .nowsub{text-align:center;color:var(--dim);font-size:13px;min-height:20px}
  .keys{color:var(--dim);font-size:12px;margin-top:14px;text-align:center}
  .seq{color:var(--dim);font-size:13px}
  ul{padding-left:20px;color:var(--dim);font-size:13px}
  li{margin:5px 0}
  @media (max-width:420px){ .row>button{min-width:100%} }
</style>
</head>
<body>
<main>
<h1>지지직 판정 — 20쌍</h1>
<p class="sub">두 음원 중 <strong>어느 쪽이 더 거친가</strong> 한 가지만 봅니다.
한 쌍에 10초씩 두 번, 전체 약 10분.</p>

<section id="setup" class="card">
  <ul>
    <li>더 <strong>좋은</strong> 곡, 더 <strong>시원한</strong> 곡이 아니라 <strong>더 지지직한</strong> 쪽입니다</li>
    <li>두 음원은 같은 라우드니스로 맞춰져 재생됩니다 — 큰 쪽이 거칠게 들리는 착각을 막으려고</li>
    <li>구분이 안 되면 <strong>같음</strong>을 누르세요. 억지로 가르면 그게 잡음이 됩니다</li>
    <li>중간에 기기나 볼륨을 바꾸지 마세요</li>
  </ul>
  <label for="judge">이름 또는 이니셜</label>
  <input id="judge" placeholder="예: SH" autocomplete="off">
  <label for="device">청취 기기</label>
  <select id="device">
    <option value="">선택</option>
    <option>스튜디오 모니터</option>
    <option>헤드폰</option>
    <option>이어폰</option>
    <option>노트북 스피커</option>
    <option>기타</option>
  </select>
  <label for="start">시작 번호 (중단한 지점부터 다시 할 때)</label>
  <input id="start" type="number" min="1" max="20" value="1">
  <p></p>
  <button id="begin" class="primary">시작</button>
</section>

<section id="task" class="card" hidden>
  <div class="seq"><span id="seq"></span> / 20</div>
  <div class="bar"><i id="fill" style="width:0"></i></div>
  <div class="now" id="now">&nbsp;</div>
  <div class="nowsub" id="nowsub">&nbsp;</div>
  <p></p>
  <div class="row">
    <button id="ba" class="big" disabled>A 가 더 거침</button>
    <button id="bb" class="big" disabled>B 가 더 거침</button>
  </div>
  <div class="row" style="margin-top:10px">
    <button id="bsame" disabled>같음 / 구분 안 됨</button>
    <button id="replay" disabled>다시 듣기</button>
  </div>
  <label for="conf">확신</label>
  <select id="conf">
    <option value="2" selected>보통</option>
    <option value="3">확실</option>
    <option value="1">애매</option>
  </select>
  <p class="keys">← A &nbsp;·&nbsp; → B &nbsp;·&nbsp; Space 같음 &nbsp;·&nbsp; R 다시듣기</p>
</section>

<section id="done" class="card" hidden>
  <h1>끝났습니다</h1>
  <p class="sub" id="donesub"></p>
  <button id="dl" class="primary">결과 JSON 받기</button>
</section>

<section class="card" style="border-style:dashed">
  <p class="sub" style="margin:0">
    진행은 브라우저에 저장됩니다. Safari 에서는 저장이 조용히 실패할 수 있으니
    <strong>Chrome</strong> 을 쓰시고, 중간에 한 번쯤 아래 버튼으로 받아두세요.
  </p>
  <p></p>
  <button id="dl2">지금까지 받기</button>
</section>
</main>

<script>
const PAIRS = __PAIRS__;
const KEY = "harshness-proxy-v1";
const $ = id => document.getElementById(id);
let judge = "", device = "", idx = 0, results = [], busy = false, shownAt = 0;

const A = new Audio(), B = new Audio();
[A, B].forEach(el => { el.preload = "auto"; el.crossOrigin = "anonymous"; });

try {
  const s = JSON.parse(localStorage.getItem(KEY) || "null");
  if (s && Array.isArray(s.results)) {
    results = s.results; judge = s.judge || ""; device = s.device || "";
    if (judge) $("judge").value = judge;
    if (device) $("device").value = device;
    $("start").value = Math.min(PAIRS.length, results.length + 1);
  }
} catch (e) { /* storage unavailable; the download is the real output */ }

function save() {
  try { localStorage.setItem(KEY, JSON.stringify({ judge, device, results })); }
  catch (e) { /* see above */ }
}

function seek(el, src, start, gain) {
  return new Promise(res => {
    const go = () => {
      try { el.currentTime = start; } catch (e) {}
      el.volume = Math.max(0, Math.min(1, gain));
      el.play().then(res, res);
    };
    if (el.src !== src) {
      el.src = src;
      el.addEventListener("loadedmetadata", go, { once: true });
      el.addEventListener("error", res, { once: true });
      el.load();
    } else go();
  });
}

function hold(el, sec) {
  return new Promise(res => {
    const t = setTimeout(() => { el.pause(); res(); }, sec * 1000);
    el.addEventListener("ended", () => { clearTimeout(t); res(); }, { once: true });
  });
}

async function playPair() {
  const p = PAIRS[idx];
  busy = true; setButtons(false);
  const first = p.lo_played_first ? "lo" : "hi";
  const order = [first, first === "lo" ? "hi" : "lo"];
  for (let i = 0; i < 2; i++) {
    const side = order[i], t = p[side], el = i === 0 ? A : B;
    $("now").textContent = i === 0 ? "A" : "B";
    $("nowsub").textContent = `${p.len} 초 재생 중`;
    await seek(el, t.url, t.excerpt_start_sec, t.gain);
    await hold(el, p.len);
    if (i === 0) {
      $("now").textContent = "·";
      $("nowsub").textContent = "";
      await new Promise(r => setTimeout(r, 450));
    }
  }
  $("now").textContent = "?";
  $("nowsub").textContent = "어느 쪽이 더 거칠었나요";
  busy = false; setButtons(true);
  shownAt = Date.now();
}

function setButtons(on) {
  ["ba", "bb", "bsame", "replay"].forEach(id => { $(id).disabled = !on; });
}

function show() {
  if (idx >= PAIRS.length) return finish();
  $("seq").textContent = PAIRS[idx].seq;
  $("fill").style.width = (idx / PAIRS.length * 100) + "%";
  playPair();
}

// `side` is the SPEAKER the judge picked.  Translate to lo/hi, which is what
// the analysis reads; getting this backwards would invert every verdict.
function record(side) {
  if (busy) return;
  const p = PAIRS[idx];
  const first = p.lo_played_first ? "lo" : "hi";
  const second = first === "lo" ? "hi" : "lo";
  const verdict = side === "same" ? "same" : (side === "A" ? first : second);
  results.push({
    track_lo_id: p.lo.track_id, track_hi_id: p.hi.track_id,
    artist: p.artist, verdict, judge_id: judge, listening_device: device,
    confidence: parseInt($("conf").value, 10), kind: p.kind, seq: p.seq,
    chose_side: side, lo_played_first: p.lo_played_first,
    decision_ms: shownAt ? Date.now() - shownAt : null,
    recorded_at: new Date().toISOString()
  });
  save();
  idx++;
  show();
}

function finish() {
  [A, B].forEach(el => el.pause());
  $("task").hidden = true;
  $("done").hidden = false;
  $("fill").style.width = "100%";
  const same = results.filter(r => r.verdict === "same").length;
  $("donesub").textContent =
    `${results.length} 쌍 기록, 그중 ${same} 쌍은 같음. JSON 을 받아서 보내주세요.`;
  download();
}

function download() {
  const blob = new Blob([JSON.stringify(results, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `harshness-proxy-${judge || "judge"}-${results.length}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

$("begin").addEventListener("click", () => {
  judge = $("judge").value.trim();
  device = $("device").value;
  if (!judge) { $("judge").focus(); return; }
  if (!device) { $("device").focus(); return; }
  idx = Math.max(0, Math.min(PAIRS.length, parseInt($("start").value, 10) || 1) - 1);
  results = results.slice(0, idx);
  save();
  $("setup").hidden = true;
  $("task").hidden = false;
  show();
});
$("ba").addEventListener("click", () => record("A"));
$("bb").addEventListener("click", () => record("B"));
$("bsame").addEventListener("click", () => record("same"));
$("replay").addEventListener("click", () => { if (!busy) playPair(); });
$("dl").addEventListener("click", download);
$("dl2").addEventListener("click", download);
document.addEventListener("keydown", e => {
  if ($("task").hidden || busy) return;
  if (e.key === "ArrowLeft") { e.preventDefault(); record("A"); }
  else if (e.key === "ArrowRight") { e.preventDefault(); record("B"); }
  else if (e.key === " ") { e.preventDefault(); record("same"); }
  else if (e.key === "r" || e.key === "R") { e.preventDefault(); playPair(); }
});
</script>
</body>
</html>
"""

OUT.write_text(HTML.replace("__PAIRS__", json.dumps(blind, ensure_ascii=False)),
                encoding="utf-8")
peek = OUT.read_text(encoding="utf-8")
for forbidden in ("predictions", "harshness_index", "treble_delta", "measured"):
    assert forbidden not in peek, f"the page must not carry {forbidden!r}"
print(f"wrote {OUT}  ({OUT.stat().st_size // 1024} KB)")
print(f"pairs embedded: {len(blind)}   predictions withheld: ok")
print(f"listening time: {sum(p['len'] * 2 for p in blind) / 60:.1f} min")
