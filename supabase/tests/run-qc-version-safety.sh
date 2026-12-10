#!/usr/bin/env bash
#
# audio_qc_reports 버전 안전성 검사를 로컬 Postgres 에서 돌린다.
#
#   bash supabase/tests/run-qc-version-safety.sh            # 검사만
#   bash supabase/tests/run-qc-version-safety.sh --prove    # 일부러 깨뜨려서
#                                                           # 빨개지는지까지 확인
#
# --prove 가 중요하다.  검사가 통과한다는 것만으로는 그 검사가 무엇을
# 지키는지 알 수 없다.  --prove 는 고친 것을 하나씩 되돌려 놓고 검사가
# 실제로 0 이 아닌 코드로 끝나는지 본다.  깨뜨려도 통과하는 항목이 있으면
# 그 항목은 아무것도 지키지 않고 있으므로 이 스크립트가 실패로 끝낸다.
#
# 운영 DB 에 직접 돌리려면 (검사 파일은 끝에서 ROLLBACK 하므로 데이터가
# 바뀌지 않는다):
#   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/qc_version_safety.test.sql
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PGDATA_DIR="${PGDATA_DIR:-/var/lib/postgresql/qcverify}"
PORT="${PORT:-55432}"
PROVE=0
[ "${1:-}" = "--prove" ] && PROVE=1

TMPL=qcverify_tmpl
WORK=qcverify_work

started_here=0
start_server () {
  if "$PGBIN/pg_isready" -h "$PGDATA_DIR" -p "$PORT" >/dev/null 2>&1; then return; fi
  if [ ! -d "$PGDATA_DIR/base" ]; then
    mkdir -p "$PGDATA_DIR"
    chown postgres:postgres "$PGDATA_DIR"
    chmod 700 "$PGDATA_DIR"
    su postgres -s /bin/bash -c "$PGBIN/initdb -D $PGDATA_DIR -U postgres --auth=trust" >/dev/null
  fi
  su postgres -s /bin/bash -c \
    "$PGBIN/pg_ctl -D $PGDATA_DIR -o '-p $PORT -k $PGDATA_DIR' -l $PGDATA_DIR/server.log start -w" >/dev/null
  started_here=1
}

start_server
export PGHOST="$PGDATA_DIR" PGPORT="$PORT" PGUSER=postgres

q () { psql -q -v ON_ERROR_STOP=1 "$@"; }

echo "== 복제본 만들기 =="
q -d postgres -c "drop database if exists $TMPL;" -c "create database $TMPL;" >/dev/null
for f in \
  "$HERE/fixtures/00-baseline.sql" \
  "$HERE/fixtures/01-seed-overlap.sql" \
  "$ROOT/supabase/migrations/0580_qc_version_safety.sql" \
  "$ROOT/supabase/migrations/0581_qc_retire_v1_rows.sql" \
  "$ROOT/supabase/migrations/0582_qc_deprecate_distortion_score.sql"
do
  [ -f "$f" ] || continue
  q -d "$TMPL" -f "$f" >/dev/null
  echo "   적용: $(basename "$f")"
done

fresh () {
  psql -q -d postgres -c "drop database if exists $WORK;" >/dev/null 2>&1
  psql -q -d postgres -c "create database $WORK template $TMPL;" >/dev/null
}

echo
echo "== 검사 (고친 상태) =="
fresh
if psql -v ON_ERROR_STOP=1 -d "$WORK" -f "$HERE/qc_version_safety.test.sql" 2>&1 \
     | sed -n 's/.*NOTICE:  /   /p'
then :; fi
baseline_code=${PIPESTATUS[0]}
if [ "$baseline_code" -ne 0 ]; then
  echo "   고친 상태에서 검사가 실패했다 (exit $baseline_code)."
  exit 1
fi
echo "   기준선 통과 (exit 0)"

if [ "$PROVE" -eq 0 ]; then
  echo
  echo "검사가 무엇을 지키는지 확인하려면 --prove 로 다시 돌린다."
  exit 0
fi

echo
echo "== 일부러 깨뜨려서 빨개지는지 확인 =="
failures=0
break_case () {
  local name="$1" sql="$2"
  fresh
  if ! psql -q -v ON_ERROR_STOP=1 -d "$WORK" -c "$sql" >/dev/null 2>&1; then
    echo "   [$name] 깨뜨리기 SQL 자체가 실패 — 검사하지 못했다"
    failures=$((failures + 1)); return
  fi
  local out code
  out=$(psql -v ON_ERROR_STOP=1 -d "$WORK" -f "$HERE/qc_version_safety.test.sql" 2>&1) || true
  code=$?
  # psql 은 ON_ERROR_STOP 에서 3 으로 끝난다
  if echo "$out" | grep -q "CHECK [0-9] 실패"; then
    echo "   [$name] RED — $(echo "$out" | grep -o 'CHECK [0-9] 실패' | head -1)"
  else
    echo "   [$name] GREEN — 이 항목은 아무것도 지키지 않는다"
    failures=$((failures + 1))
  fi
}

VIEW_HEAD="create or replace view public.audio_qc_reports_current as
select s.id,s.track_id,s.integrated_lufs,s.true_peak_db,s.dynamic_range,s.stereo_width,
 s.noise_floor_db,s.silence_ratio,s.clipping_count,s.distortion_score,s.sample_rate,
 s.bit_depth,s.duration,s.qc_score,s.qc_grade,s.risk_level,s.issues_json,s.model_version,s.created_at
from (select r.*, row_number() over (partition by r.track_id order by"
VIEW_TAIL=") rn from public.audio_qc_reports r
 join public.audio_qc_model_versions v on v.model_version=r.model_version
 where"

break_case "뷰를 created_at 만으로 정렬" \
  "$VIEW_HEAD r.created_at desc $VIEW_TAIL r.superseded_at is null and v.kind='measurement') s where s.rn=1;"

break_case "자격을 kind 대신 precedence 로 판정" \
  "$VIEW_HEAD v.precedence desc, r.created_at desc, r.id $VIEW_TAIL r.superseded_at is null and v.precedence>0) s where s.rn=1;
   update public.audio_qc_model_versions set precedence=9 where model_version='fingerprint-failed';
   insert into public.audio_qc_reports(track_id,model_version,risk_level,qc_score,qc_grade)
   select track_id,'fingerprint-failed','HIGH',0,'D' from public.audio_qc_reports limit 1;"

break_case "은퇴(superseded_at) 필터 제거" \
  "$VIEW_HEAD v.precedence desc, r.created_at desc, r.id $VIEW_TAIL v.kind='measurement') s where s.rn=1;
   update public.audio_qc_reports set superseded_at=now()
    where model_version='qc-v2'
      and track_id=(select track_id from public.audio_qc_reports where model_version='qc-v2' limit 1);"

break_case "등록하지 않은 세대를 쓰기 시작" \
  "insert into public.audio_qc_reports(track_id,model_version,risk_level,qc_score,noise_floor_db)
   select track_id,'qc-v9','LOW',99,-62.0 from public.audio_qc_reports where model_version='qc-v2' limit 1;"

break_case "뷰에서 security_invoker 를 뺌 (RLS 우회)" \
  "alter view public.audio_qc_reports_current reset (security_invoker);"

break_case "distortion_score 의 DEAD 경고를 지움" \
  "comment on column public.audio_qc_reports.distortion_score is null;"

break_case "distortion_score 가 살아난 척" \
  "update public.audio_qc_reports set distortion_score=0.42
    where id=(select id from public.audio_qc_reports limit 1);"

break_case "리더가 뷰를 우회해 표를 직접 읽음" \
  "create or replace function public.admin_list_corruption_candidates(p_limit integer default 100, p_only_exhausted boolean default false)
   returns table(track_id uuid,title text,artist text,audio_url text,fingerprint_error text,retry_count integer,
    attempted_at timestamptz,download_size_bytes bigint,download_content_type text,track_duration numeric,
    qc_risk_level text,qc_score numeric,qc_issues_count integer,has_qc_report boolean)
   language sql security definer set search_path to 'public' as \$f\$
    select t.id,t.title,t.artist,t.audio_url,f.fingerprint_error,f.retry_count,f.fingerprint_attempted_at,
     f.download_size_bytes,f.download_content_type,t.duration,q.risk_level,q.qc_score,
     coalesce(jsonb_array_length(q.issues_json),0),q.id is not null
    from public.audio_fingerprints f join public.tracks t on t.id=f.track_id and t.removed_at is null
    left join lateral (select id,risk_level,qc_score,issues_json from public.audio_qc_reports
     where track_id=f.track_id order by created_at desc limit 1) q on true
    where f.fingerprint_status='failed' and (not p_only_exhausted or f.retry_count>=3)
    order by f.retry_count desc limit greatest(p_limit,1); \$f\$;"

psql -q -d postgres -c "drop database if exists $WORK;" >/dev/null 2>&1 || true

echo
if [ "$failures" -ne 0 ]; then
  echo "깨뜨려도 통과한 항목 $failures 개 — 그만큼 이 검사는 비어 있다."
  exit 1
fi
echo "모든 깨뜨리기가 빨개졌다. 검사가 실제로 무언가를 지키고 있다."
