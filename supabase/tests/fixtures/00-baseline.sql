-- 운영 DB 의 "고치기 전" 상태를 로컬에 복제한다.
--
-- audio_qc_reports 와 그 리더들을 2026-12-09 운영 상태 그대로 만든다.
-- 마이그레이션 0580/0581 을 이 위에 올려서, 고치기 전과 후를 같은 검사로
-- 돌려 보는 것이 목적이다.  운영의 10개 함수 중 이 파일에 담은 것은
-- 세대를 보지 않던 리더 3개와 쓰는 쪽 2개 -- 나머지 5개는 이미
-- model_version 을 가리므로 이 결함과 무관하다.
--
-- 이 파일은 로컬 검사용이며 운영에 적용하지 않는다.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Supabase 가 만들어 두는 롤.  마이그레이션의 GRANT/REVOKE 문을 한 글자도
-- 고치지 않고 돌리기 위해 로컬에도 같은 이름으로 만든다.
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- auth.uid() 스텁.  운영에서는 Supabase 가 제공한다.
-- ---------------------------------------------------------------------------
create schema if not exists auth;

create table if not exists auth._test_current_user (uid uuid);

create or replace function auth.uid() returns uuid
language sql stable as $$
  select uid from auth._test_current_user limit 1;
$$;

-- ---------------------------------------------------------------------------
-- 의존 테이블 (검사에 필요한 컬럼만)
-- ---------------------------------------------------------------------------
create table if not exists public.users (
  id   uuid primary key,
  role text
);

create table if not exists public.tracks (
  id             uuid primary key,
  owner_user_id  uuid,
  title          text,
  artist         text,
  cover_url      text,
  audio_url      text,
  release_status text,
  submitted_at   timestamptz,
  removed_at     timestamptz,
  duration       numeric,
  created_at     timestamptz not null default now()
);

create table if not exists public.audio_fingerprints (
  track_id                 uuid primary key,
  fingerprint_status       text,
  fingerprint_error        text,
  retry_count              integer default 0,
  fingerprint_attempted_at timestamptz,
  download_size_bytes      bigint,
  download_content_type    text
);

-- ---------------------------------------------------------------------------
-- audio_qc_reports — 운영 DDL 그대로.
-- model_version 의 DEFAULT 'qc-v1' 에 주의: 세대를 적지 않은 INSERT 는
-- 은퇴한 세대로 들어간다.  0580 이 이 기본값을 없앤다.
-- ---------------------------------------------------------------------------
create table if not exists public.audio_qc_reports (
  id               uuid primary key default gen_random_uuid(),
  track_id         uuid not null,
  integrated_lufs  numeric,
  true_peak_db     numeric,
  dynamic_range    numeric,
  stereo_width     numeric,
  noise_floor_db   numeric,
  silence_ratio    numeric,
  clipping_count   integer,
  distortion_score numeric,
  sample_rate      integer,
  bit_depth        integer,
  duration         numeric,
  qc_score         numeric,
  qc_grade         text,
  risk_level       text,
  issues_json      jsonb not null default '[]'::jsonb,
  model_version    text  not null default 'qc-v1',
  created_at       timestamptz not null default now(),
  constraint audio_qc_reports_track_id_model_version_key unique (track_id, model_version)
);

create index if not exists audio_qc_track_idx on public.audio_qc_reports (track_id);

-- RLS — 운영 그대로.  정책은 SELECT 를 관리자에게만 허용한다.
-- 0580 의 뷰가 security_invoker 없이 만들어지면 이 정책이 우회된다.
alter table public.audio_qc_reports enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policy where polrelid = 'public.audio_qc_reports'::regclass
      and polname = 'audio_qc_admin_read'
  ) then
    create policy audio_qc_admin_read on public.audio_qc_reports
      for select
      using (exists (select 1 from public.users u
                      where u.id = auth.uid() and u.role = 'admin'));
  end if;
end $$;

grant select, insert, update on public.audio_qc_reports to authenticated, anon, service_role;

-- ---------------------------------------------------------------------------
-- 쓰는 쪽 — 운영 그대로.
-- ---------------------------------------------------------------------------
create or replace function public.store_track_qc_report(
  p_track_id uuid, p_integrated_lufs numeric, p_true_peak_db numeric,
  p_dynamic_range numeric, p_stereo_width numeric, p_noise_floor_db numeric,
  p_silence_ratio numeric, p_clipping_count integer, p_distortion_score numeric,
  p_sample_rate integer, p_bit_depth integer, p_duration numeric,
  p_qc_score numeric, p_qc_grade text, p_risk_level text, p_issues_json jsonb,
  p_model_version text default 'qc-v1'
) returns void
language plpgsql security definer set search_path to 'public'
as $function$
begin
  insert into public.audio_qc_reports(
    track_id, integrated_lufs, true_peak_db, dynamic_range, stereo_width,
    noise_floor_db, silence_ratio, clipping_count, distortion_score,
    sample_rate, bit_depth, duration,
    qc_score, qc_grade, risk_level, issues_json, model_version
  ) values (
    p_track_id, p_integrated_lufs, p_true_peak_db, p_dynamic_range, p_stereo_width,
    p_noise_floor_db, p_silence_ratio, p_clipping_count, p_distortion_score,
    p_sample_rate, p_bit_depth, p_duration,
    p_qc_score, p_qc_grade, p_risk_level, coalesce(p_issues_json, '[]'::jsonb), p_model_version
  )
  on conflict (track_id, model_version) do update set
    noise_floor_db  = excluded.noise_floor_db,
    qc_score        = excluded.qc_score,
    qc_grade        = excluded.qc_grade,
    risk_level      = excluded.risk_level,
    issues_json     = excluded.issues_json,
    created_at      = now();
end;
$function$;

-- ---------------------------------------------------------------------------
-- 세대를 보지 않는 리더 3개 — 운영 그대로 (결함 포함).
-- ---------------------------------------------------------------------------
create or replace function public.get_my_track_qc_report(p_limit integer default 50)
returns table(
  track_id uuid, title text, release_status text, created_at timestamptz,
  qc_score numeric, qc_grade text, risk_level text,
  integrated_lufs numeric, true_peak_db numeric, clipping_count integer,
  has_report boolean
)
language plpgsql security definer set search_path to 'public'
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
  left join lateral (
    select * from public.audio_qc_reports r
    where r.track_id = t.id order by r.created_at desc limit 1
  ) q on true
  where t.owner_user_id = v_uid
  order by t.created_at desc
  limit greatest(1, p_limit);
end; $function$;

create or replace function public.validate_track_audio_qc(p_track_id uuid)
returns jsonb
language plpgsql stable security definer set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  v_track record;
  v_qc record;
begin
  select t.id, t.owner_user_id into v_track from public.tracks t where t.id = p_track_id;
  if v_track.id is null then raise exception 'track not found'; end if;
  if v_track.owner_user_id <> v_uid
     and not exists (select 1 from public.users u where u.id = v_uid and u.role = 'admin') then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select q.* into v_qc from public.audio_qc_reports q
  where q.track_id = p_track_id
  order by q.created_at desc limit 1;

  if v_qc.id is null then
    return jsonb_build_object('track_id', p_track_id, 'status', 'analyzing', 'analyzed', false);
  end if;

  return jsonb_build_object(
    'track_id', p_track_id,
    'status', 'analyzed',
    'analyzed', true,
    'qc_score', v_qc.qc_score,
    'qc_grade', v_qc.qc_grade,
    'risk_level', v_qc.risk_level,
    'metrics', jsonb_build_object('noise_floor_db', v_qc.noise_floor_db),
    'measured_at', v_qc.created_at
  );
end; $function$;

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
language sql security definer set search_path to 'public'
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
  left join lateral (
    select id, risk_level, qc_score, issues_json
    from public.audio_qc_reports
    where track_id = f.track_id
    order by created_at desc
    limit 1
  ) q on true
  where f.fingerprint_status = 'failed'
    and (not p_only_exhausted or f.retry_count >= 3)
  order by f.retry_count desc, f.fingerprint_attempted_at desc nulls last
  limit greatest(p_limit, 1);
$function$;
