-- 0580 — audio_qc_reports 를 버전 무시하고 읽을 수 없게 만든다.
--
-- WHY.  `audio_qc_reports` 에는 두 세대의 측정이 필터 없이 섞여 있다.
-- 측정해서 확인한 것 (2026-12-09, 393행 / 353 트랙):
--
--   model_version  행    noise_floor_db 중앙값   risk_level HIGH
--   qc-v1          40    -23.95                  40 / 40
--   qc-v2          353   -61.14                  12 / 353
--
-- 같은 40 트랙을 짝지으면 noise_floor_db 차이(v2-v1) 평균 -35.74 dB,
-- 40곡 전부 v2 가 더 낮고, v1 이 HIGH 라 한 40곡 중 v2 도 HIGH 인 것은 1곡.
-- v1 의 노이즈 플로어 측정이 깨져 있었고 v2 가 같은 오디오를 다시 재서
-- 교정했다.  integrated_lufs / true_peak_db / clipping_count /
-- distortion_score 는 두 버전이 완전히 동일하다 -- 즉 결함은
-- noise_floor_db 와 거기서 파생된 qc_score / qc_grade / risk_level 에만 있다.
--
-- WHY THE READ SIDE AND NOT THE WRITE SIDE.  쓰는 쪽을 단속하는 방법
-- (컬럼 기본값을 'qc-v2' 로 바꾸기 등) 은 다음 세대에서 같은 함정을 다시
-- 만든다.  읽는 쪽에 명시적 우선순위를 두면 v1 행이 또 들어와도 v2 를
-- 이길 수 없다.  그래서 이 마이그레이션의 중심은 뷰와 세 개의 리더다.
--
-- WHAT WAS ALREADY SAFE.  열 개 함수 중 다섯 개는 이미 버전을 가린다
-- (get_track_qc_report, list_admin_qc_review_queue 는 v2 우선 정렬,
-- admin_qc_pipeline_status, list_tracks_needing_qc, admin_retry_pending_qc 는
-- model_version = 'qc-v2' 하드코딩).  이 마이그레이션은 그 다섯 개를
-- 건드리지 않고, 버전을 전혀 보지 않는 세 개만 바꾼다.
--
-- WHY A TABLE AND NOT A STRING COMPARISON.  'qc-v2' 를 함수마다 리터럴로
-- 박으면 v3 가 나올 때 고쳐야 할 곳이 다시 흩어진다.  우선순위를 행으로
-- 두면 v3 는 INSERT 한 줄이고, 등록되지 않은 버전은 뷰에서 빠지므로
-- 검증되지 않은 세대가 조용히 사용자 화면에 올라가는 일이 없다.
-- 등록을 잊은 채 v3 를 쓰기 시작하면 supabase/tests/qc_version_safety.test.sql
-- 의 CHECK 4 가 빨개진다 -- 그래서 "빠진다" 가 "조용히 사라진다" 가 되지 않는다.

begin;

-- ---------------------------------------------------------------------------
-- 1. 버전 우선순위를 데이터로 둔다.
-- ---------------------------------------------------------------------------
create table if not exists public.audio_qc_model_versions (
  model_version text primary key,
  precedence    integer not null,
  kind          text    not null,
  note          text,
  registered_at timestamptz not null default now(),
  constraint audio_qc_model_versions_kind_chk
    check (kind in ('measurement', 'marker'))
);

comment on table public.audio_qc_model_versions is
  'audio_qc_reports.model_version 의 우선순위 대장. kind = ''measurement'' 인 '
  '세대만 audio_qc_reports_current 에 오르고, 그중 precedence 가 큰 쪽이 '
  '같은 트랙에서 이긴다. kind = ''marker'' 는 측정이 아니므로 뷰에서 '
  '제외된다. 여기에 없는 버전도 제외된다 (검증되지 않은 세대가 사용자 '
  '화면에 올라가지 않게).';

comment on column public.audio_qc_model_versions.precedence is
  '같은 track_id 안에서 큰 값이 이긴다. 측정끼리의 서열에만 쓰인다 -- '
  '뷰에 오를 자격은 precedence 가 아니라 kind 가 정한다. precedence 로 '
  '자격을 판정하면 마커의 precedence 를 올리는 것만으로 측정을 가릴 수 '
  '있게 되고, 그 구멍은 검사에 걸리지 않았다.';

comment on column public.audio_qc_model_versions.kind is
  'measurement = 오디오를 실제로 잰 세대. marker = 측정 없이 상태만 '
  '기록하는 행 (디코딩 실패 등). marker 는 audio_qc_reports_current 에 '
  '오르지 않는다.';

insert into public.audio_qc_model_versions (model_version, precedence, kind, note)
values
  ('qc-v1', 1, 'measurement',
   '노이즈 플로어 측정 결함. 40행 전부 risk_level=HIGH, noise_floor_db 중앙값 '
   '-23.95 dB -- v2 가 같은 오디오를 다시 재서 평균 35.74 dB 낮게 교정했다. '
   '행은 남아 있지만 precedence 가 낮아 qc-v2 를 이기지 못한다. 0581 이 '
   'superseded_at 으로 은퇴 표시를 하는데, 2026-12-09 기준 아직 미적용이다.'),
  ('qc-v2', 2, 'measurement',
   '현행 측정. 353 트랙, noise_floor_db 중앙값 -61.14 dB.'),
  ('fingerprint-failed', 0, 'marker',
   'admin_mark_fingerprint_qc_risk 가 넣는 디코딩 실패 마커. qc_score=0 / '
   'qc_grade=D / risk_level=HIGH 이지만 noise_floor_db 등 측정값이 없다. '
   'precedence=0 이라 실제 측정을 가리지 않는다. 2026-12-09 기준 0행이지만 '
   '함수는 살아 있다.')
on conflict (model_version) do nothing;

-- ---------------------------------------------------------------------------
-- 2. 은퇴 표시 컬럼.  행은 지우지 않는다 -- 측정이 한 번 36 dB 틀렸던
--    기록 자체가 남아야 한다.
-- ---------------------------------------------------------------------------
alter table public.audio_qc_reports
  add column if not exists superseded_at timestamptz;

comment on column public.audio_qc_reports.superseded_at is
  '이 행이 더 나은 측정으로 대체된 시각. NULL 이 아니면 '
  'audio_qc_reports_current 에서 제외된다. 행을 지우는 대신 표시하는 이유는 '
  '틀린 측정이 있었다는 사실 자체가 기록이기 때문.';

create index if not exists audio_qc_reports_live_idx
  on public.audio_qc_reports (track_id)
  where superseded_at is null;

-- ---------------------------------------------------------------------------
-- 3. model_version 의 컬럼 기본값을 없앤다.
--
--    기본값이 'qc-v1' 이었다 -- 즉 model_version 을 적지 않은 raw INSERT 는
--    은퇴한 세대로 조용히 들어갔다.  알려진 쓰는 쪽 두 곳
--    (store_track_qc_report, admin_mark_fingerprint_qc_risk) 은 둘 다
--    model_version 을 명시하므로 기본값을 없애도 깨지지 않는다.
--    앞으로 raw INSERT 는 세대를 밝혀야 한다.
-- ---------------------------------------------------------------------------
alter table public.audio_qc_reports
  alter column model_version drop default;

-- ---------------------------------------------------------------------------
-- 4. 트랙당 한 행만 내보내는 뷰.  읽는 쪽은 이것만 본다.
-- ---------------------------------------------------------------------------
-- security_invoker = true 가 반드시 필요하다.  audio_qc_reports 는 RLS 가
-- 켜져 있고 정책(audio_qc_admin_read)은 SELECT 를 관리자에게만 허용한다.
-- 뷰는 기본적으로 소유자 권한으로 돌아 RLS 를 **우회**하므로, 이것을 빼면
-- 뷰에 SELECT 권한을 받은 모든 로그인 사용자가 남의 트랙 QC 까지 전부
-- 읽게 된다.  security_invoker 를 켜면 RLS 가 호출자 기준으로 그대로
-- 적용되고, 리더 함수들은 SECURITY DEFINER 라 지금처럼 동작한다.
create or replace view public.audio_qc_reports_current
with (security_invoker = true) as
select
  s.id, s.track_id,
  s.integrated_lufs, s.true_peak_db, s.dynamic_range, s.stereo_width,
  s.noise_floor_db, s.silence_ratio, s.clipping_count, s.distortion_score,
  s.sample_rate, s.bit_depth, s.duration,
  s.qc_score, s.qc_grade, s.risk_level, s.issues_json,
  s.model_version, s.created_at
from (
  select r.*,
         row_number() over (
           partition by r.track_id
           order by v.precedence desc, r.created_at desc, r.id
         ) as rn
  from public.audio_qc_reports r
  join public.audio_qc_model_versions v on v.model_version = r.model_version
  where r.superseded_at is null
    and v.kind = 'measurement'
) s
where s.rn = 1;

comment on view public.audio_qc_reports_current is
  '트랙당 현행 QC 측정 한 행. audio_qc_reports 를 직접 읽지 말고 이 뷰를 '
  '쓴다 -- 직접 읽으면 세대가 섞여서 같은 트랙이 HIGH 이면서 LOW 가 된다. '
  '우선순위는 audio_qc_model_versions.precedence, 동률이면 created_at. '
  'created_at 만으로 고르면 은퇴한 세대를 재실행하는 순간 그쪽이 이긴다.';

revoke all on public.audio_qc_reports_current from anon;
grant select on public.audio_qc_reports_current to authenticated, service_role;

-- 우선순위 대장은 민감한 데이터가 아니지만, public 스키마의 테이블이
-- RLS 없이 남으면 Supabase advisor 가 잡고 anon 에게도 열린다.
alter table public.audio_qc_model_versions enable row level security;

drop policy if exists audio_qc_model_versions_read on public.audio_qc_model_versions;
create policy audio_qc_model_versions_read
  on public.audio_qc_model_versions
  for select
  to authenticated
  using (true);

revoke all on public.audio_qc_model_versions from anon;
grant select on public.audio_qc_model_versions to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. 버전을 보지 않던 리더 세 개를 뷰로 돌린다.
--    반환 시그니처는 그대로 두므로 호출하는 쪽은 바뀌지 않는다.
-- ---------------------------------------------------------------------------

-- 5a. get_my_track_qc_report — 사용자 본인 트랙 목록.
--     기존: order by r.created_at desc limit 1 (세대 무시).
create or replace function public.get_my_track_qc_report(p_limit integer default 50)
returns table(
  track_id uuid, title text, release_status text, created_at timestamptz,
  qc_score numeric, qc_grade text, risk_level text,
  integrated_lufs numeric, true_peak_db numeric, clipping_count integer,
  has_report boolean
)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'login required'; end if;
  return query
  select t.id, t.title, t.release_status, t.created_at,
         q.qc_score, q.qc_grade, q.risk_level,
         q.integrated_lufs, q.true_peak_db, q.clipping_count,
         (q.id is not null) as has_report
  from public.tracks t
  left join public.audio_qc_reports_current q on q.track_id = t.id
  where t.owner_user_id = v_uid
  order by t.created_at desc
  limit greatest(1, p_limit);
end; $function$;

-- 5b. validate_track_audio_qc — 사용자에게 보여주는 판정과 메시지.
--     기존: order by q.created_at desc limit 1 (세대 무시).
create or replace function public.validate_track_audio_qc(p_track_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  v_track record;
  v_qc record;
  v_lufs_verdict text; v_tp_verdict text;
  v_clip_verdict text; v_score_verdict text;
  v_overall text;
  v_messages text[] := '{}';
begin
  select t.id, t.owner_user_id, t.title, t.release_status, t.created_at
    into v_track from public.tracks t where t.id = p_track_id;
  if v_track.id is null then raise exception 'track not found'; end if;
  if v_track.owner_user_id <> v_uid
     and not exists (select 1 from public.users u where u.id = v_uid and u.role = 'admin') then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select q.* into v_qc from public.audio_qc_reports_current q
  where q.track_id = p_track_id;

  if v_qc.id is null then
    return jsonb_build_object(
      'track_id', p_track_id,
      'status', 'analyzing',
      'message', 'QC 분석이 아직 완료되지 않았습니다. 보통 업로드 후 5분 이내 완료됩니다.',
      'analyzed', false
    );
  end if;

  if v_qc.integrated_lufs is null then v_lufs_verdict := 'unknown';
  elsif v_qc.integrated_lufs < -20 then
    v_lufs_verdict := 'warning';
    v_messages := array_append(v_messages,
      format('LUFS %s — 음량이 권장 범위(-20 ~ -10)보다 작습니다. 마스터링에서 노멀라이즈 권장.',
             round(v_qc.integrated_lufs, 1)));
  elsif v_qc.integrated_lufs > -10 then
    v_lufs_verdict := 'warning';
    v_messages := array_append(v_messages,
      format('LUFS %s — 음량이 권장 범위(-20 ~ -10)보다 큽니다. 클리핑/왜곡 위험.',
             round(v_qc.integrated_lufs, 1)));
  else v_lufs_verdict := 'ok'; end if;

  if v_qc.true_peak_db is null then v_tp_verdict := 'unknown';
  elsif v_qc.true_peak_db > -1.0 then
    v_tp_verdict := 'warning';
    v_messages := array_append(v_messages,
      format('True Peak %s dBTP — 권장 -1 dBTP 초과. 리미터 강화 권장.',
             round(v_qc.true_peak_db, 2)));
  else v_tp_verdict := 'ok'; end if;

  if v_qc.clipping_count is null then v_clip_verdict := 'unknown';
  elsif v_qc.clipping_count >= 5 then
    v_clip_verdict := 'fail';
    v_messages := array_append(v_messages,
      format('클리핑 %s회 감지 — 마스터링 재작업 권장.', v_qc.clipping_count));
  elsif v_qc.clipping_count > 0 then
    v_clip_verdict := 'warning';
    v_messages := array_append(v_messages,
      format('클리핑 %s회 감지 — 0회 권장.', v_qc.clipping_count));
  else v_clip_verdict := 'ok'; end if;

  if v_qc.qc_score is null then v_score_verdict := 'unknown';
  elsif v_qc.qc_score < 70 then
    v_score_verdict := 'fail';
    v_messages := array_append(v_messages,
      format('종합 점수 %s/100 — 70 점 미만 (낮음).', round(v_qc.qc_score, 0)));
  elsif v_qc.qc_score < 80 then
    v_score_verdict := 'warning';
    v_messages := array_append(v_messages,
      format('종합 점수 %s/100 — 80 점 미만 권장.', round(v_qc.qc_score, 0)));
  else v_score_verdict := 'ok'; end if;

  if 'fail' = any(array[v_lufs_verdict, v_tp_verdict, v_clip_verdict, v_score_verdict]) then
    v_overall := 'fail';
  elsif 'warning' = any(array[v_lufs_verdict, v_tp_verdict, v_clip_verdict, v_score_verdict]) then
    v_overall := 'warning';
  else v_overall := 'ok'; end if;

  return jsonb_build_object(
    'track_id', p_track_id,
    'status', 'analyzed',
    'analyzed', true,
    'overall_verdict', v_overall,
    'qc_score', v_qc.qc_score,
    'qc_grade', v_qc.qc_grade,
    'risk_level', v_qc.risk_level,
    'model_version', v_qc.model_version,
    'metrics', jsonb_build_object(
      'integrated_lufs', v_qc.integrated_lufs,
      'true_peak_db', v_qc.true_peak_db,
      'clipping_count', v_qc.clipping_count,
      'noise_floor_db', v_qc.noise_floor_db,
      'dynamic_range', v_qc.dynamic_range,
      'duration', v_qc.duration
    ),
    'verdicts', jsonb_build_object(
      'lufs', v_lufs_verdict,
      'true_peak', v_tp_verdict,
      'clipping', v_clip_verdict,
      'qc_score', v_score_verdict
    ),
    'messages', array_to_json(v_messages),
    'measured_at', v_qc.created_at
  );
end; $function$;

-- 5c. admin_list_corruption_candidates — 관리자 손상 후보 목록.
--     기존: order by created_at desc limit 1 (세대 무시).
create or replace function public.admin_list_corruption_candidates(
  p_limit integer default 100,
  p_only_exhausted boolean default false
)
returns table(
  track_id uuid, title text, artist text, audio_url text,
  fingerprint_error text, retry_count integer, attempted_at timestamptz,
  download_size_bytes bigint, download_content_type text, track_duration numeric,
  qc_risk_level text, qc_score numeric, qc_issues_count integer,
  has_qc_report boolean
)
language sql
security definer
set search_path to 'public'
as $function$
  select t.id, t.title, t.artist, t.audio_url,
         f.fingerprint_error, f.retry_count, f.fingerprint_attempted_at,
         f.download_size_bytes, f.download_content_type,
         t.duration,
         q.risk_level, q.qc_score,
         coalesce(jsonb_array_length(q.issues_json), 0),
         q.id is not null
  from public.audio_fingerprints f
  join public.tracks t on t.id = f.track_id and t.removed_at is null
  left join public.audio_qc_reports_current q on q.track_id = f.track_id
  where f.fingerprint_status = 'failed'
    and (not p_only_exhausted or f.retry_count >= 3)
  order by f.retry_count desc, f.fingerprint_attempted_at desc nulls last
  limit greatest(p_limit, 1);
$function$;

commit;
