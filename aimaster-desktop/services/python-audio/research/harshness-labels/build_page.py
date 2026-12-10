"""Build the pair list and the single-file listening page.

PAIR STRUCTURE, and why it is this.  24 artists x 4 tracks, with a full
round-robin inside each artist: 6 pairs per artist, 144 pairs, every track in
3 of them.  That fully orders each artist's four tracks, and the top two
against the bottom two give 48 "harsher" and 48 "cleaner" with ARTIST MATCHED
rather than confounded -- which is the thing the database's own NOISE_HIGH
label got wrong (22 artists, 2.3% of the catalogue, so a detector would learn
the generator instead of the defect).

The remaining 48 of the 192 budget are not more coverage.  They are:
  · 24 repeats of a pair the judge already did, on a DIFFERENT excerpt --
    within-judge reliability.  A judge who disagrees with themselves sets the
    ceiling on what any feature can be expected to predict.
  · 24 pairs reserved for a second judge to repeat verbatim -- between-judge
    agreement, the other half of that ceiling.

Blinding: the page never shows which track is which, randomises which side
plays first, and the saved row records that order so a first-played bias is
measurable instead of baked in.
"""
import csv
import hashlib
import json
import random
import sys
from itertools import combinations
from pathlib import Path

PREFIX = ("https://nsoesrvwkxqifjcxzvol.supabase.co/storage/v1/object/public/"
          "audio/artist_uploads/")
TSV, OUT_HTML, OUT_PAIRS = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])

EXCERPT_LEN = 20.0
EXCERPT_STARTS = [45.0, 75.0, 105.0]     # avoid intros; three options
REPEATS = 24
RESERVED = 24

rows = []
with TSV.open(encoding="utf-8") as fh:
    for artist, track_id, suffix in csv.reader(fh, delimiter="\t"):
        rows.append({"artist": artist, "track_id": track_id,
                     "url": PREFIX + suffix + ".mp3"})

by_artist: dict[str, list[dict]] = {}
for r in rows:
    by_artist.setdefault(r["artist"], []).append(r)
assert all(len(v) == 4 for v in by_artist.values()), "every artist needs 4 tracks"

rng = random.Random(20261209)


def ordered(a: str, b: str) -> tuple[str, str]:
    return (a, b) if a < b else (b, a)


def excerpt_for(pair_key: str, offset: int = 0) -> float:
    h = int(hashlib.sha256(pair_key.encode()).hexdigest()[:8], 16)
    return EXCERPT_STARTS[(h + offset) % len(EXCERPT_STARTS)]


pairs = []
for artist, tracks in by_artist.items():
    for x, y in combinations(tracks, 2):
        lo_id, hi_id = ordered(x["track_id"], y["track_id"])
        lo = x if x["track_id"] == lo_id else y
        hi = y if y["track_id"] == hi_id else x
        key = f"{lo_id}|{hi_id}"
        pairs.append({
            "kind": "primary",
            "artist": artist,
            "lo": {"track_id": lo["track_id"], "url": lo["url"]},
            "hi": {"track_id": hi["track_id"], "url": hi["url"]},
            "excerpt_start_sec": excerpt_for(key),
            "excerpt_length_sec": EXCERPT_LEN,
            "lo_played_first": rng.random() < 0.5,
        })

assert len(pairs) == 144, len(pairs)

# Reliability: the same pair, a different excerpt.
for p in rng.sample(pairs, REPEATS):
    key = f"{p['lo']['track_id']}|{p['hi']['track_id']}"
    q = json.loads(json.dumps(p))
    q["kind"] = "repeat"
    q["excerpt_start_sec"] = excerpt_for(key, offset=1)
    q["lo_played_first"] = not p["lo_played_first"]
    pairs.append(q)

# Agreement: pairs a second judge repeats verbatim.
for p in rng.sample([q for q in pairs if q["kind"] == "primary"], RESERVED):
    q = json.loads(json.dumps(p))
    q["kind"] = "agreement"
    pairs.append(q)

rng.shuffle(pairs)
for i, p in enumerate(pairs):
    p["seq"] = i + 1

OUT_PAIRS.write_text(json.dumps(pairs, indent=1), encoding="utf-8")
counts = {k: sum(1 for p in pairs if p["kind"] == k) for k in
          ("primary", "repeat", "agreement")}
print(f"pairs: {len(pairs)}  {counts}")
appear: dict[str, int] = {}
for p in pairs:
    if p["kind"] == "primary":
        for side in ("lo", "hi"):
            appear[p[side]["track_id"]] = appear.get(p[side]["track_id"], 0) + 1
print(f"tracks: {len(appear)}   primary appearances per track: "
      f"min {min(appear.values())} max {max(appear.values())}")

HTML = """<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Harshness Pairs</title>
<style>
  :root {
    --bg: #0f1117; --fg: #e8eaf0; --dim: #8b91a3; --line: #272b36;
    --a: #7dd3fc; --b: #fca5a5; --ok: #86efac;
  }
  :root:not([data-theme="light"]) { color-scheme: dark; }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) {
      --bg: #fbfbfd; --fg: #15171e; --dim: #5d6474; --line: #e2e5ec;
      --a: #0369a1; --b: #b91c1c; --ok: #15803d; color-scheme: light;
    }
  }
  :root[data-theme="dark"] {
    --bg: #0f1117; --fg: #e8eaf0; --dim: #8b91a3; --line: #272b36;
    --a: #7dd3fc; --b: #fca5a5; --ok: #86efac; color-scheme: dark;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 15px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    display: flex; flex-direction: column; min-height: 100vh;
  }
  main { flex: 1; width: 100%; max-width: 720px; margin: 0 auto; padding: 24px 16px 40px; }
  h1 { font-size: 19px; margin: 0 0 2px; letter-spacing: -0.01em; }
  .sub { color: var(--dim); font-size: 13px; margin: 0 0 22px; }
  .bar { height: 4px; background: var(--line); border-radius: 2px; overflow: hidden; margin-bottom: 26px; }
  .bar > i { display: block; height: 100%; background: var(--a); transition: width .2s; }
  .pads { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 0 0 14px; }
  button {
    font: inherit; color: var(--fg); background: transparent;
    border: 1px solid var(--line); border-radius: 10px; padding: 18px 12px;
    cursor: pointer; text-align: center;
  }
  button:hover:not(:disabled) { border-color: var(--a); }
  button:disabled { opacity: .45; cursor: default; }
  button .k { display: block; font-size: 22px; font-weight: 650; margin-bottom: 3px; }
  button .l { display: block; font-size: 12px; color: var(--dim); }
  .wide { grid-column: 1 / -1; padding: 13px 12px; }
  .now { font-variant-numeric: tabular-nums; color: var(--dim); font-size: 13px;
         min-height: 20px; margin: 0 0 16px; }
  .now b { color: var(--fg); font-weight: 600; }
  label { display: block; font-size: 12px; color: var(--dim); margin: 18px 0 5px; }
  input, select, textarea {
    font: inherit; width: 100%; color: var(--fg); background: transparent;
    border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px;
  }
  textarea { min-height: 54px; resize: vertical; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .done { text-align: center; padding: 40px 0; }
  .done b { color: var(--ok); }
  footer { border-top: 1px solid var(--line); padding: 14px 16px; color: var(--dim);
           font-size: 12px; text-align: center; }
  .hint { color: var(--dim); font-size: 12.5px; margin-top: 18px; line-height: 1.6; }
  @media (max-width: 480px) { .pads, .row { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main>
  <h1>어느 쪽이 더 거칠게(지지직) 들립니까</h1>
  <p class="sub">같은 아티스트의 두 곡입니다. 어느 쪽이 어떤 곡인지는 표시되지 않습니다.</p>
  <div class="bar"><i id="bar" style="width:0"></i></div>

  <div id="setup">
    <label for="judge">심사자 이름 또는 이니셜</label>
    <input id="judge" placeholder="예: SH">
    <div class="row">
      <div>
        <label for="device">청취 기기</label>
        <select id="device">
          <option value="headphones">헤드폰</option>
          <option value="monitors">모니터 스피커</option>
          <option value="laptop">노트북 스피커</option>
          <option value="phone">휴대폰</option>
          <option value="store_speaker">매장 스피커</option>
          <option value="other">기타</option>
        </select>
      </div>
      <div>
        <label for="start">시작 번호 (이어서 할 때)</label>
        <input id="start" type="number" min="1" value="1">
      </div>
    </div>
    <p class="hint">
      한 쌍마다 20초씩 두 번 재생됩니다. 거칠다는 건 지지직거림, 쇠소리,
      치찰음 같은 질감을 말합니다 — 음량이나 곡의 좋고 나쁨이 아닙니다.
      구분이 안 되면 망설이지 말고 <b>같다</b>를 누르세요. 그게 진짜 답입니다.
    </p>
    <div class="pads" style="margin-top:20px">
      <button class="wide" id="begin">시작</button>
    </div>
  </div>

  <div id="task" hidden>
    <p class="now" id="now"></p>
    <div class="pads">
      <button id="pa"><span class="k">A</span><span class="l">← 왼쪽이 더 거침</span></button>
      <button id="pb"><span class="k">B</span><span class="l">오른쪽이 더 거침 →</span></button>
      <button class="wide" id="psame"><span class="l">같다 / 구분 안 됨 &nbsp;(Space)</span></button>
      <button class="wide" id="replay"><span class="l">다시 듣기 &nbsp;(R)</span></button>
    </div>
    <div class="row">
      <div>
        <label for="conf">확신 (1 낮음 – 3 높음)</label>
        <select id="conf"><option>2</option><option>1</option><option>3</option></select>
      </div>
      <div>
        <label for="note">메모 (선택)</label>
        <input id="note" placeholder="예: 심벌에서 들림">
      </div>
    </div>
    <p class="hint">
      A / B 는 ← → 또는 A / B 키. 재생이 끝나기 전에도 누를 수 있습니다.
      진행 상황은 브라우저에 자동 저장되고, 끝나면 JSON 파일이 내려옵니다.
    </p>
  </div>

  <div id="fin" class="done" hidden>
    <p><b>끝났습니다.</b></p>
    <p class="sub" id="finline"></p>
    <div class="pads"><button class="wide" id="dl">결과 JSON 다시 내려받기</button></div>
  </div>
</main>
<footer>지지직 쌍비교 · 결과는 이 브라우저에만 저장됩니다</footer>

<script>
const PAIRS = __PAIRS__;
const KEY = "harshness-pairs-v1";
const $ = (id) => document.getElementById(id);

let judge = "", device = "", idx = 0;
let results = [];
let audio = [null, null], playing = false, leftIsLo = true;

try {
  const saved = JSON.parse(localStorage.getItem(KEY) || "null");
  if (saved && Array.isArray(saved.results)) {
    results = saved.results;
    judge = saved.judge || "";
    device = saved.device || "";
    if (judge) $("judge").value = judge;
    if (device) $("device").value = device;
    $("start").value = String(Math.min(results.length + 1, PAIRS.length));
  }
} catch (e) { /* private mode, blocked storage: start fresh */ }

function save() {
  try { localStorage.setItem(KEY, JSON.stringify({ judge, device, results })); }
  catch (e) { /* nothing to do; the download at the end is the real output */ }
}

function stopAll() {
  playing = false;
  for (const a of audio) { if (a) { a.pause(); a.src = ""; } }
  audio = [null, null];
}

function playClip(url, start, len) {
  return new Promise((resolve) => {
    const a = new Audio();
    a.preload = "auto";
    a.src = url;
    audio[0] = a;
    let stopper = null;
    const go = () => {
      try { a.currentTime = start; } catch (e) { /* seek before metadata */ }
      a.play().catch(() => resolve());
      stopper = setTimeout(() => { a.pause(); resolve(); }, len * 1000);
    };
    a.addEventListener("loadedmetadata", () => {
      // A track shorter than the excerpt window: take what there is.
      const s = a.duration && a.duration > start + 3 ? start : 0;
      try { a.currentTime = s; } catch (e) {}
      a.play().catch(() => resolve());
      if (stopper) clearTimeout(stopper);
      stopper = setTimeout(() => { a.pause(); resolve(); }, len * 1000);
    }, { once: true });
    a.addEventListener("error", () => resolve(), { once: true });
    setTimeout(() => { if (a.readyState === 0) go(); }, 4000);
  });
}

async function present() {
  const p = PAIRS[idx];
  if (!p) return finish();
  $("bar").style.width = ((idx / PAIRS.length) * 100).toFixed(1) + "%";
  leftIsLo = p.lo_played_first;
  const left = leftIsLo ? p.lo : p.hi;
  const right = leftIsLo ? p.hi : p.lo;
  setBusy(true);
  $("now").innerHTML = `<b>${idx + 1} / ${PAIRS.length}</b> · A 재생 중…`;
  await playClip(left.url, p.excerpt_start_sec, p.excerpt_length_sec);
  if (!PAIRS[idx]) return;
  $("now").innerHTML = `<b>${idx + 1} / ${PAIRS.length}</b> · B 재생 중…`;
  await playClip(right.url, p.excerpt_start_sec, p.excerpt_length_sec);
  $("now").innerHTML = `<b>${idx + 1} / ${PAIRS.length}</b> · 어느 쪽이 더 거칩니까`;
  setBusy(false);
}

function setBusy(b) {
  for (const id of ["pa", "pb", "psame"]) $(id).disabled = b;
}

function record(side) {
  const p = PAIRS[idx];
  if (!p) return;
  // `side` is which SPEAKER the judge chose; translate to lo/hi/same.
  let verdict = "same";
  if (side === "left") verdict = leftIsLo ? "lo" : "hi";
  else if (side === "right") verdict = leftIsLo ? "hi" : "lo";
  results.push({
    seq: p.seq, kind: p.kind, artist: p.artist,
    track_lo_id: p.lo.track_id, track_hi_id: p.hi.track_id,
    verdict,
    confidence: parseInt($("conf").value, 10) || 2,
    judge_id: judge, listening_device: device,
    excerpt_start_sec: p.excerpt_start_sec,
    excerpt_length_sec: p.excerpt_length_sec,
    lo_played_first: p.lo_played_first,
    note: $("note").value.trim() || null,
    decided_at: new Date().toISOString(),
  });
  $("note").value = "";
  save();
  stopAll();
  idx += 1;
  present();
}

function download() {
  const blob = new Blob([JSON.stringify(results, null, 1)],
                        { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `harshness-pairs-${judge || "judge"}-${results.length}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function finish() {
  stopAll();
  $("task").hidden = true;
  $("fin").hidden = false;
  $("bar").style.width = "100%";
  const same = results.filter((r) => r.verdict === "same").length;
  $("finline").textContent =
    `${results.length}개 판정 · "같다" ${same}개 (${(100 * same / Math.max(results.length, 1)).toFixed(0)}%)`;
  download();
}

$("begin").addEventListener("click", () => {
  judge = $("judge").value.trim();
  device = $("device").value;
  if (!judge) { $("judge").focus(); return; }
  idx = Math.max(0, Math.min(parseInt($("start").value, 10) - 1 || 0, PAIRS.length));
  results = results.slice(0, idx);
  save();
  $("setup").hidden = true;
  $("task").hidden = false;
  present();
});
$("pa").addEventListener("click", () => record("left"));
$("pb").addEventListener("click", () => record("right"));
$("psame").addEventListener("click", () => record("same"));
$("replay").addEventListener("click", () => { stopAll(); present(); });
$("dl").addEventListener("click", download);

addEventListener("keydown", (e) => {
  if ($("task").hidden) return;
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA")) return;
  const k = e.key.toLowerCase();
  if (k === "arrowleft" || k === "a") { e.preventDefault(); if (!$("pa").disabled) record("left"); }
  else if (k === "arrowright" || k === "b") { e.preventDefault(); if (!$("pb").disabled) record("right"); }
  else if (k === " ") { e.preventDefault(); if (!$("psame").disabled) record("same"); }
  else if (k === "r") { e.preventDefault(); stopAll(); present(); }
});
</script>
</body>
</html>
"""

OUT_HTML.write_text(
    HTML.replace("__PAIRS__", json.dumps(pairs, ensure_ascii=False)),
    encoding="utf-8")
print(f"wrote {OUT_HTML} ({OUT_HTML.stat().st_size // 1024} KB)")
