-- 랭킹추적 화면 로딩 속도 개선 (2026-12-10)
-- 화면은 스토어별 기록을 collected_date desc, checked_at desc, id desc 순으로 1,000행씩 받는다.
-- 맞는 색인이 없어 페이지마다 스토어 전체를 다시 정렬하고 있었다.
create index if not exists keyword_rank_history_store_date_idx
  on public.keyword_rank_history (store_name, collected_date desc, checked_at desc, id desc);

-- 권한 함수를 (select ...)로 감싸면 행마다가 아니라 요청당 한 번만 평가된다. 허용 대상은 그대로다.
alter policy energeguard_admin_all on public.keyword_rank_history
  using ((select public.is_energuard_admin()))
  with check ((select public.is_energuard_admin()));

analyze public.keyword_rank_history;
