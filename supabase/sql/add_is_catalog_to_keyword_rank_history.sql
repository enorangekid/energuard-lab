-- 가격비교 카탈로그 카드로 잡힌 순위 표시용 (순위 관리 카드의 "가격비교" 배지)
alter table public.keyword_rank_history add column if not exists is_catalog boolean not null default false;
