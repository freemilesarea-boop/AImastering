-- 0582 — distortion_score 를 "죽은 컬럼" 으로 명시한다.  컬럼은 남긴다.
--
-- 측정해서 확인한 것 (2026-12-09, 393행 전체):
--
--   min 0.000 / max 0.022 / 평균 0.00053
--   0.05 를 넘는 행 0개, NULL 0개, 서로 다른 값 12종
--   326행(83%)이 정확히 0.000
--   qc-v1 과 qc-v2 가 같은 트랙에서 완전히 동일한 값 -- v2 는 이 지표를
--   고치지 않았다 (노이즈 플로어만 다시 쟀다)
--
-- 즉 어떤 임계값을 걸어도 아무것도 분류하지 않는다.  0.05 든 0.1 든
-- 0.022 보다 크므로 전부 "정상" 이고, 0.022 보다 작게 잡으면 분모가
-- 12종짜리 계단이라 임계값 한 칸에 수백 행이 움직인다.
--
-- WHY NOT DROP THE COLUMN (아직).  측정해서 확인했다:
--
--   1. store_track_qc_report 가 distortion_score 에 INSERT 한다.  컬럼을
--      먼저 지우면 이 함수가 42703 으로 죽고, QC 적재가 **전면 중단**된다.
--      (로컬 복제본에서 실제로 재현했다.)
--   2. get_track_qc_report 는 RETURNS audio_qc_reports -- 표의 행 타입이다.
--      컬럼을 지우면 반환 컬럼이 20개에서 19개로 조용히 바뀐다.  이 저장소
--      안에는 distortion_score 를 읽는 코드가 없지만, 이 RPC 는 클라이언트에
--      열려 있고 그 클라이언트는 이 저장소에 없다.
--   3. 0580 의 뷰가 이 컬럼에 의존하므로 DROP 은 CASCADE 를 요구한다.
--      그 CASCADE 는 방금 만든 버전 안전 뷰를 같이 지운다.
--
-- 그래서 은퇴는 두 단계다.  이 파일이 1단계이고, 위험이 없다.
--
--   1단계 (이 파일): 스키마에 "이건 죽었다" 를 박아 둔다.  다음 사람이
--      이 컬럼에 임계값을 걸기 전에 주석과 검사에서 막힌다.
--   2단계 (별도, 조율 필요): 순서를 지켜야 한다 --
--      (a) Modal 워커(https://freemilesarea-boop--qc-single.modal.run)가
--          distortion_score 를 더 보내지 않게 한다
--      (b) store_track_qc_report 에서 이 컬럼의 INSERT 를 뺀다
--          (파라미터는 한 배포 동안 받아서 버린다 -- 워커가 아직 보내도
--           깨지지 않게)
--      (c) get_track_qc_report 를 읽는 클라이언트를 확인한다
--      (d) drop view audio_qc_reports_current;
--          alter table audio_qc_reports drop column distortion_score;
--          그리고 0580 의 뷰를 distortion_score 없이 다시 만든다
--
-- 2단계는 이 저장소 밖(Modal 워커)의 변경을 포함하므로 여기서 하지 않는다.

begin;

comment on column public.audio_qc_reports.distortion_score is
  'DEAD — 쓰지 말 것. 2026-12-09 기준 393행 전체에서 min 0.000 / max 0.022 / '
  '평균 0.00053, 0.05 초과 0행, 326행(83%)이 정확히 0.000, 서로 다른 값 12종. '
  'qc-v1 과 qc-v2 가 동일한 값을 내므로 v2 도 이것을 고치지 않았다. '
  '어떤 임계값을 걸어도 아무것도 분류하지 않는다 -- 이 컬럼으로 왜곡을 '
  '판정하는 코드를 새로 쓰지 말 것. 계산은 Modal 워커 '
  '(qc-single.modal.run) 안에 있고 이 저장소에 없다. 은퇴 절차는 '
  'supabase/migrations/0582_qc_deprecate_distortion_score.sql 참조.';

commit;
