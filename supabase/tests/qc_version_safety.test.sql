-- audio_qc_reports 의 버전 안전성 검사.
--
-- 전부 한 트랜잭션 안에서 돌고 끝에서 ROLLBACK 한다.  심는 행도 되돌려지므로
-- 운영 DB 에 그대로 돌려도 데이터가 바뀌지 않는다.  실패하면 RAISE EXCEPTION
-- 으로 psql 이 0 이 아닌 코드로 끝난다 (-v ON_ERROR_STOP=1 필요).
--
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/qc_version_safety.test.sql
--
-- CHECK 5 가 이 검사의 핵심이다.  사고를 일으킨 결함은 "트랙당 한 행을
-- created_at 만으로 고른다" 였고, 그것은 **지금 데이터에서는 우연히 맞다**
-- (v2 행이 v1 보다 10분 늦게 들어왔으므로).  그래서 현재 상태만 보는 검사는
-- 결함을 못 잡는다.  CHECK 5 는 은퇴한 세대를 지금 재실행하는 상황을 실제로
-- 만들어서, created_at 로 고르는 구현이면 반드시 빨개지게 한다.

\set ON_ERROR_STOP on
begin;

do $$
declare
  n integer;
  v_track uuid;
  v_before text;
  v_after  text;
  v_def    text;
  v_fn     text;
begin
  ------------------------------------------------------------------------
  -- CHECK 1 — 뷰는 트랙당 한 행만 낸다.
  ------------------------------------------------------------------------
  select count(*) into n from (
    select track_id from public.audio_qc_reports_current
    group by track_id having count(*) > 1
  ) d;
  if n > 0 then
    raise exception 'CHECK 1 실패: audio_qc_reports_current 에 트랙당 2행 이상인 트랙이 % 개', n;
  end if;
  raise notice 'CHECK 1 통과 — 뷰는 트랙당 한 행.';

  ------------------------------------------------------------------------
  -- CHECK 2 — 은퇴 표시된 행은 뷰에 없다.
  ------------------------------------------------------------------------
  select count(*) into n
    from public.audio_qc_reports_current c
    join public.audio_qc_reports r on r.id = c.id
   where r.superseded_at is not null;
  if n > 0 then
    raise exception 'CHECK 2 실패: superseded_at 이 찬 행 % 개가 뷰에 남아 있다', n;
  end if;
  raise notice 'CHECK 2 통과 — 은퇴 행은 뷰에서 빠진다.';

  ------------------------------------------------------------------------
  -- CHECK 3 — 측정이 아닌 마커는 뷰에 없다.
  --           디코딩 실패 마커가 실제 측정을 가리면 안 된다.
  --
  -- kind 로 판정한다. precedence = 0 으로 판정했더니, 마커의 precedence 를
  -- 9 로 올리는 깨뜨리기에 검사가 통과해 버렸다 -- 조건이 "마커인가" 가
  -- 아니라 "0인가" 였기 때문이다. 자격은 kind 가 정한다.
  ------------------------------------------------------------------------
  select count(*) into n
    from public.audio_qc_reports_current c
    join public.audio_qc_model_versions v on v.model_version = c.model_version
   where v.kind <> 'measurement';
  if n > 0 then
    raise exception
      'CHECK 3 실패: 측정이 아닌 행(kind=%) % 개가 뷰에 올라와 있다. '
      '마커는 noise_floor_db 같은 측정값이 없으므로 실제 측정을 가리면 '
      '사용자는 측정값 없는 HIGH 를 보게 된다.',
      (select string_agg(distinct v2.kind, ', ')
         from public.audio_qc_reports_current c2
         join public.audio_qc_model_versions v2 on v2.model_version = c2.model_version
        where v2.kind <> 'measurement'),
      n;
  end if;
  raise notice 'CHECK 3 통과 — 마커는 측정을 가리지 않는다.';

  ------------------------------------------------------------------------
  -- CHECK 4 — 표에 있는 모든 model_version 이 대장에 등록되어 있다.
  --           등록되지 않은 세대는 뷰에서 빠지므로, 등록을 잊고 v3 를
  --           쓰기 시작하면 데이터가 조용히 안 보이게 된다.  그걸 여기서
  --           잡는다 -- "빠진다" 가 "조용히 사라진다" 가 되지 않게.
  ------------------------------------------------------------------------
  select count(distinct r.model_version) into n
    from public.audio_qc_reports r
    left join public.audio_qc_model_versions v on v.model_version = r.model_version
   where v.model_version is null;
  if n > 0 then
    raise exception
      'CHECK 4 실패: audio_qc_model_versions 에 등록되지 않은 model_version % 종이 '
      '데이터에 있다. 등록하지 않으면 그 세대는 audio_qc_reports_current 에서 빠진다. '
      '등록되지 않은 값: %',
      n,
      (select string_agg(distinct r2.model_version, ', ')
         from public.audio_qc_reports r2
         left join public.audio_qc_model_versions v2 on v2.model_version = r2.model_version
        where v2.model_version is null);
  end if;
  raise notice 'CHECK 4 통과 — 모든 세대가 대장에 등록되어 있다.';

  ------------------------------------------------------------------------
  -- CHECK 5 — 핵심.  은퇴한 세대를 "지금" 재실행해도 읽는 쪽의 답이
  --           바뀌지 않는다.
  --
  -- created_at 만으로 고르는 구현에서는 방금 들어온 qc-v1 행이 가장
  -- 최신이므로 이깁니다.  실제 사고가 그 모양이었고, store_track_qc_report
  -- 의 ON CONFLICT 는 created_at = now() 로 갱신하므로 v1 재실행은
  -- 가상의 상황이 아니다.
  ------------------------------------------------------------------------
  select c.track_id into v_track
    from public.audio_qc_reports_current c
   where c.model_version = 'qc-v2'
     and c.risk_level is distinct from 'HIGH'
   limit 1;

  if v_track is null then
    raise exception
      'CHECK 5 실패: 검사에 쓸 트랙을 찾지 못했다 (qc-v2 이고 HIGH 가 아닌 트랙). '
      '데이터가 비어 있으면 이 검사는 아무것도 지키지 않으므로 통과시키지 않는다.';
  end if;

  select c.model_version || '/' || coalesce(c.risk_level, 'null')
    into v_before
    from public.audio_qc_reports_current c where c.track_id = v_track;

  -- 은퇴한 세대를 지금 다시 쓴다.
  insert into public.audio_qc_reports (
    track_id, model_version, created_at,
    risk_level, qc_score, qc_grade, noise_floor_db, issues_json
  ) values (
    v_track, 'qc-v1', now() + interval '1 hour',
    'HIGH', 70, 'B', -23.95, '[]'::jsonb
  )
  on conflict (track_id, model_version) do update
     set created_at = now() + interval '1 hour',
         superseded_at = null,
         risk_level = 'HIGH',
         qc_score = 70,
         noise_floor_db = -23.95;

  select c.model_version || '/' || coalesce(c.risk_level, 'null')
    into v_after
    from public.audio_qc_reports_current c where c.track_id = v_track;

  if v_after is distinct from v_before then
    raise exception
      'CHECK 5 실패: 은퇴한 qc-v1 을 재실행하자 읽는 쪽의 답이 "%" 에서 "%" 로 '
      '바뀌었다. 트랙당 한 행을 고르는 기준이 created_at 에 의존하고 있다 -- '
      '세대 우선순위(audio_qc_model_versions.precedence)를 먼저 보아야 한다. '
      '트랙: %',
      v_before, v_after, v_track;
  end if;
  raise notice 'CHECK 5 통과 — qc-v1 재실행이 답을 바꾸지 못한다 (%).', v_before;

  ------------------------------------------------------------------------
  -- CHECK 6 — 읽는 쪽 함수들이 표를 직접 세대 없이 읽지 않는다.
  --
  -- CHECK 5 는 뷰의 동작을 지킨다.  이 검사는 함수가 뷰를 우회해 표로
  -- 돌아가는 회귀를 지킨다 (둘 다 필요하다 -- 뷰가 옳아도 함수가 표를
  -- 직접 읽으면 사용자 화면은 다시 섞인다).
  ------------------------------------------------------------------------
  for v_fn in
    select unnest(array[
      'get_my_track_qc_report',
      'validate_track_audio_qc',
      'admin_list_corruption_candidates'
    ])
  loop
    select pg_get_functiondef(p.oid) into v_def
      from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
     where ns.nspname = 'public' and p.proname = v_fn and p.prokind = 'f'
     limit 1;

    if v_def is null then
      raise exception 'CHECK 6 실패: 함수 %() 를 찾을 수 없다', v_fn;
    end if;

    if v_def not like '%audio_qc_reports_current%' then
      raise exception
        'CHECK 6 실패: %() 가 audio_qc_reports_current 를 읽지 않는다. '
        'audio_qc_reports 를 직접 읽으면 qc-v1 과 qc-v2 가 섞인다.', v_fn;
    end if;
  end loop;
  raise notice 'CHECK 6 통과 — 리더 3개가 모두 뷰를 읽는다.';

  ------------------------------------------------------------------------
  -- CHECK 7 — 뷰가 security_invoker 로 돌고 있다.
  --
  -- audio_qc_reports 의 RLS 정책은 SELECT 를 관리자에게만 허용한다.
  -- 뷰는 기본적으로 소유자 권한으로 돌아 RLS 를 우회하므로, 이 옵션이
  -- 꺼지면 뷰에 SELECT 를 받은 모든 로그인 사용자가 남의 트랙 QC 를
  -- 전부 읽게 된다 -- 에러 없이, 조용히.  그래서 검사가 지킨다.
  ------------------------------------------------------------------------
  if not exists (
    select 1 from pg_class c
     join pg_namespace ns on ns.oid = c.relnamespace
    where ns.nspname = 'public'
      and c.relname = 'audio_qc_reports_current'
      and c.reloptions @> array['security_invoker=true']
  ) then
    raise exception
      'CHECK 7 실패: audio_qc_reports_current 가 security_invoker 없이 만들어졌다. '
      'audio_qc_reports 는 RLS 로 관리자만 읽게 되어 있는데, 이 뷰가 그것을 '
      '우회해서 로그인한 누구에게나 전체 QC 를 열어 준다. 현재 reloptions: %',
      coalesce((select c.reloptions::text from pg_class c
                 join pg_namespace ns on ns.oid = c.relnamespace
                where ns.nspname='public' and c.relname='audio_qc_reports_current'),
               'null');
  end if;
  raise notice 'CHECK 7 통과 — 뷰가 RLS 를 우회하지 않는다.';

  ------------------------------------------------------------------------
  -- CHECK 8 — distortion_score 의 DEAD 경고가 스키마에 남아 있다.
  --
  -- 0582 는 코드가 아니라 주석으로 경고한다.  주석은 조용히 지워질 수
  -- 있으므로, 경고가 사라지는 것 자체를 검사가 잡는다.  (컬럼이 이미
  -- 지워졌다면 은퇴 2단계가 끝난 것이므로 통과시킨다.)
  ------------------------------------------------------------------------
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'audio_qc_reports'
       and column_name = 'distortion_score'
  ) then
    select col_description('public.audio_qc_reports'::regclass,
             (select ordinal_position from information_schema.columns
               where table_schema='public' and table_name='audio_qc_reports'
                 and column_name='distortion_score')::int)
      into v_def;

    if v_def is null or v_def not like 'DEAD%' then
      raise exception
        'CHECK 8 실패: distortion_score 의 DEAD 경고 주석이 없다. '
        '이 컬럼은 393행 전체에서 0.000~0.022 라 아무것도 분류하지 못한다. '
        '경고가 사라지면 다음 사람이 여기에 임계값을 건다. 0582 를 다시 적용할 것.';
    end if;
    raise notice 'CHECK 8 통과 — DEAD 경고가 남아 있다.';

    --------------------------------------------------------------------
    -- CHECK 9 — distortion_score 가 여전히 죽어 있다.
    --
    -- 반대 방향의 드리프트를 잡는다.  워커가 고쳐져서 이 지표가 실제
    -- 값을 내기 시작하면 DEAD 주석이 거짓이 된다.  그때는 통과시키는
    -- 것이 아니라 사람이 다시 보아야 한다.
    --------------------------------------------------------------------
    select count(*) into n
      from public.audio_qc_reports
     where distortion_score > 0.05;
    if n > 0 then
      raise exception
        'CHECK 9 실패: distortion_score 가 0.05 를 넘는 행이 % 개 있다 (최대 %). '
        '이 지표가 살아났다면 0582 의 DEAD 주석은 더 이상 사실이 아니다 -- '
        '주석을 고치고 임계값을 정하거나, 은퇴를 마무리할 것.',
        n, (select max(distortion_score) from public.audio_qc_reports);
    end if;
    raise notice 'CHECK 9 통과 — distortion_score 는 여전히 죽어 있다 (최대 %).',
      coalesce((select max(distortion_score) from public.audio_qc_reports)::text, 'n/a');
  else
    raise notice 'CHECK 8/9 해당 없음 — distortion_score 컬럼이 이미 없다.';
  end if;

  raise notice '--- 전부 통과 ---';
end $$;

rollback;
