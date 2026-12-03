-- 가격비교 카탈로그 안 우리 순위(쇼핑몰별 최저가 상위 5곳 기준, 5곳 밖이면 null)와 카탈로그 전체 판매처 수
alter table public.keyword_rank_history add column if not exists catalog_rank integer;
alter table public.keyword_rank_history add column if not exists catalog_malls integer;
