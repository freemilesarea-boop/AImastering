-- 0581 — qc-v1 40행을 은퇴 표시한다.  지우지 않는다.
--
-- WHY NOT DELETE.  측정이 한 번 평균 35.74 dB 틀렸고 40곡 전부를 HIGH 로
-- 올렸다는 기록 자체가 남아야 한다.  행을 지우면 "그런 일이 있었다" 가
-- 아무 데도 남지 않고, 다음에 같은 모양의 결함이 나왔을 때 비교할 것이 없다.
--
-- WHY ONLY ROWS WITH A v2 SIBLING.  은퇴는 "더 나은 측정이 이미 있다" 는
-- 뜻이다.  v2 가 없는 v1 행을 은퇴시키면 그 트랙은 QC 결과가 아예 없는
-- 트랙이 되어, 깨진 측정을 보여주는 것보다 더 조용히 나빠진다.
-- 2026-12-09 기준 qc-v1 40행 전부가 v2 짝을 가지므로 이 조건은 40행을
-- 모두 집는다.  그래도 조건을 적어 두는 이유는 나중에 이 파일을 다시
-- 돌릴 때를 위한 것이다.
--
-- 적용 전 영향 행 수 (2026-12-09 측정):
--   은퇴 대상 qc-v1 행          40
--   그 중 risk_level = 'HIGH'   40
--   v2 짝이 없는 qc-v1 행        0
--   이미 superseded 인 행        0
--
-- 이 마이그레이션은 멱등하다 (superseded_at is null 조건).

begin;

update public.audio_qc_reports v1
   set superseded_at = now()
 where v1.model_version = 'qc-v1'
   and v1.superseded_at is null
   and exists (
     select 1
       from public.audio_qc_reports v2
      where v2.track_id = v1.track_id
        and v2.model_version = 'qc-v2'
        and v2.superseded_at is null
   );

-- 은퇴 이유를 행에 남긴다 -- 왜 이 행이 빠졌는지 DB 안에서 읽을 수 있게.
update public.audio_qc_reports v1
   set issues_json = coalesce(v1.issues_json, '[]'::jsonb) || jsonb_build_array(
         jsonb_build_object(
           'code', 'MODEL_VERSION_SUPERSEDED',
           'message',
             'qc-v1 의 노이즈 플로어 측정 결함으로 은퇴. 같은 오디오를 qc-v2 가 '
             '다시 재어 평균 35.74 dB 낮게 교정했다 (40곡 전부 v2 가 더 낮음). '
             'risk_level=HIGH 는 오디오의 성질이 아니라 측정 버전의 결과였다.',
           'superseded_by', 'qc-v2',
           'migration', '0581_qc_retire_v1_rows'
         )
       )
 where v1.model_version = 'qc-v1'
   and v1.superseded_at is not null
   and not (v1.issues_json @> '[{"code": "MODEL_VERSION_SUPERSEDED"}]'::jsonb);

commit;
