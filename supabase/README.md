# `supabase/` — 스키마 변경과 그 검증

이 디렉터리는 **아직 운영에 적용되지 않은** 마이그레이션과, 그것이 실제로
무언가를 지키는지 확인하는 검사를 담는다.

이 프로젝트의 DB 변경은 지금까지 Supabase MCP (`apply_migration`) 로만
적용되어 왔고 저장소에는 흔적이 없었다. 그래서 "어떤 SQL 이 운영에 올라갔나"
를 코드 리뷰로 볼 수 없었다. 이 디렉터리는 그걸 바꾸려는 것이 아니라,
적어도 **이번 변경은** 적용 전에 읽고 깨뜨려 볼 수 있게 두려는 것이다.

## 지금 들어 있는 것 — `audio_qc_reports` 버전 안전성

| 파일 | 하는 일 | 운영 적용 |
|---|---|---|
| `migrations/0580_qc_version_safety.sql` | 버전 우선순위 대장 + `superseded_at` + `audio_qc_reports_current` 뷰 + 리더 3개를 뷰로 돌림 | ❌ 미적용 (승인 대기) |
| `migrations/0581_qc_retire_v1_rows.sql` | `qc-v1` 40행 은퇴 표시 (지우지 않음) | ❌ 미적용 (승인 대기) |
| `migrations/0582_qc_deprecate_distortion_score.sql` | `distortion_score` 를 DEAD 로 명시 (컬럼은 유지) | ❌ 미적용 (승인 대기) |
| `tests/qc_version_safety.test.sql` | 검사 8개. 끝에서 ROLLBACK 하므로 운영에 돌려도 데이터가 안 바뀜 | — |
| `tests/run-qc-version-safety.sh` | 로컬 Postgres 에 복제본을 만들어 검사하고, `--prove` 로 일부러 깨뜨려 빨개지는지 확인 | — |
| `tests/fixtures/` | 운영 "고치기 전" 상태의 복제본 + 실제 측정값 40 트랙 | — |

## 무엇이 문제였나

`audio_qc_reports` 에 두 세대의 측정이 필터 없이 섞여 있다 (2026-12-09 측정):

| `model_version` | 행 | `noise_floor_db` 중앙값 | `risk_level` HIGH |
|---|---|---|---|
| `qc-v1` | 40 | −23.95 | **40 / 40** |
| `qc-v2` | 353 | −61.14 | 12 / 353 |

겹치는 40 트랙을 짝지으면 `noise_floor_db` 차이(v2−v1) 평균 **−35.74 dB**,
40곡 전부 v2 가 더 낮고, v1 이 HIGH 라 한 40곡 중 v2 도 HIGH 인 것은 1곡.
`integrated_lufs` / `true_peak_db` / `clipping_count` / `distortion_score` 는
두 세대가 **완전히 동일**하다 — 결함은 노이즈 플로어와 거기서 파생된
`qc_score` / `qc_grade` / `risk_level` 에만 있다.

## 왜 "지금은 괜찮아 보이는데" 가 함정인가

운영의 리더 10개 중 3개가 세대를 전혀 보지 않고 `order by created_at desc
limit 1` 로 트랙당 한 행을 고른다. 그런데 v2 행이 v1 보다 10분 늦게
들어왔으므로 **지금 데이터에서는 우연히 맞는 답이 나온다.** 현재 상태만
보는 검사로는 이 결함을 잡을 수 없다.

로컬 복제본에서 재현한 것 — `store_track_qc_report` 를 `model_version` 을
적지 않고 부르면 (이 파라미터의 기본값이 `'qc-v1'` 이었다) `ON CONFLICT` 가
`created_at = now()` 로 갱신하므로 깨진 세대가 가장 최신이 된다:

```
고치기 전, v1 재실행 전:  사용자가 보는 HIGH  1 / LOW 39
고치기 전, v1 재실행 후:  사용자가 보는 HIGH 40 / LOW  0
                          보이는 노이즈 플로어: −60.78 → −23.95
고친 후,   v1 재실행 후:  사용자가 보는 HIGH  1 / LOW 39   (움직이지 않음)
```

## 쓰는 법

```bash
bash supabase/tests/run-qc-version-safety.sh            # 검사만
bash supabase/tests/run-qc-version-safety.sh --prove    # 깨뜨려서 빨개지는지까지
```

운영 DB 에 직접 (읽기만 — 검사 파일은 끝에서 ROLLBACK 한다):

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/qc_version_safety.test.sql
```

## 이 검사는 CI 에 없다

`pnpm test` 도 `pytest` 도 Postgres 를 띄우지 않고, `python-audio` 에는
DB 드라이버 의존성이 없다. 그래서 이 검사는 **사람이 돌려야 한다.**
CI 에 넣으려면 워크플로에 Postgres 서비스가 필요하다 — 그건 이 변경의
범위를 넘으므로 하지 않았다. 지금 상태를 정확히 말하면: 검사는 돌리는
곳에서는 확실히 빨개지지만, 아무도 돌리지 않으면 아무것도 지키지 않는다.

## 설계에서 한 선택

- **읽는 쪽을 고쳤다, 쓰는 쪽이 아니라.** 컬럼 기본값을 `'qc-v2'` 로
  바꾸는 식의 수정은 v3 에서 같은 함정을 다시 만든다. 읽는 쪽에 명시적
  우선순위를 두면 v1 행이 또 들어와도 이길 수 없다.
- **우선순위를 코드가 아니라 행으로 뒀다.** `'qc-v2'` 를 함수마다
  리터럴로 박으면 v3 때 고칠 곳이 흩어진다. `audio_qc_model_versions`
  한 줄 INSERT 로 끝나게 했다.
- **등록되지 않은 세대는 뷰에서 빠진다** (fail-closed). 검증되지 않은
  세대가 조용히 사용자 화면에 오르는 것보다 안 보이는 게 낫다. 다만
  "안 보인다" 가 "조용히 사라진다" 가 되지 않도록 CHECK 4 가 등록 안 된
  세대를 잡는다.
- **뷰에 오를 자격은 `precedence` 가 아니라 `kind` 가 정한다.** 처음에는
  `precedence > 0` 으로 판정했는데, 마커의 `precedence` 를 올리는
  깨뜨리기에 검사가 **통과해 버렸다** — 조건이 "마커인가" 가 아니라
  "0인가" 였기 때문이다. 깨뜨려 보지 않았으면 못 찾았을 구멍이다.
- **행을 지우지 않는다.** 측정이 한 번 평균 35.74 dB 틀렸다는 기록 자체가
  남아야 한다. `superseded_at` 과 `issues_json` 의
  `MODEL_VERSION_SUPERSEDED` 항목으로 남긴다.

## 이미 안전했던 것 (건드리지 않음)

- `get_track_qc_report`, `list_admin_qc_review_queue` — v2 우선 정렬
- `admin_qc_pipeline_status`, `list_tracks_needing_qc`,
  `admin_retry_pending_qc` — `model_version = 'qc-v2'` 하드코딩
