-- 랭킹추적: 전체 기간 순위 기록을 압축해서 한 번에 내려주는 함수 (2026-12-10)
-- 예전에는 행을 1,000개씩 30번(최대 30,000행, 약 17.7MB) 받아서 오래된 기록이 화면에서 잘렸다.
-- 반환은 collected_date desc, checked_at desc, id desc 순서의 배열이고 원소는 두 종류다.
--   객체: 행 전체 + gid (그룹의 최신 행, 최신 수집일 행, 최신 수집일 직전의 순위 있는 행)
--   배열: [gid, collected_date, rank] — 앞에서 마지막으로 나온 같은 gid 객체에 날짜·순위만 바꿔 쓴다.
-- 그룹 = keyword, product_code, product_name, main_keyword, is_sub, source.
-- 화면 계산에 안 쓰는 "순위 없는 과거 행"은 보내지 않는다.
-- security invoker라서 keyword_rank_history의 RLS(관리자만)가 그대로 적용된다.
create or replace function public.rank_history_compact(p_store text)
returns jsonb
language sql
stable
security invoker
set search_path = public
set work_mem = '32MB'
as $$
  -- 정렬은 가벼운 열로만 하고(문자열은 collate "C"), 전체 열은 객체로 보낼 행에만 다시 붙인다.
  with h as (
    select id, keyword collate "C" as kw, coalesce(product_code, '') collate "C" as code,
           md5(concat_ws('|', product_name, main_keyword, is_sub, source)) collate "C" as variant,
           rank, collected_date, checked_at
    from keyword_rank_history
    where store_name = p_store and source not in ('naver_diagnosis', 'nplus_store')
  ), latest as (
    select max(collected_date) as d from h
  ), f as (
    select h.*, (h.rank is not null and h.collected_date < latest.d) as is_prev,
           (h.collected_date = latest.d) as is_latest
    from h cross join latest
  ), g as (
    select f.*,
           dense_rank() over (order by kw, code, variant) as gid,
           row_number() over (partition by kw, code, variant
                              order by collected_date desc, checked_at desc, id desc) as rn,
           count(*) filter (where is_prev) over (partition by kw, code, variant
                              order by collected_date desc, checked_at desc, id desc) as prev_seen
    from f
  ), s as (
    select id, gid, rank, collected_date, checked_at,
           (rn = 1 or is_latest or (is_prev and prev_seen = 1)) as is_full
    from g
    where rn = 1 or is_latest or rank is not null
  )
  select coalesce(jsonb_agg(
           case when s.is_full
             then to_jsonb(k) - array['id', 'store_name', 'batch_id'] || jsonb_build_object('gid', s.gid)
             else jsonb_build_array(s.gid, s.collected_date, s.rank)
           end
           order by s.collected_date desc, s.checked_at desc, s.id desc), '[]'::jsonb)
  from s
  left join keyword_rank_history k on s.is_full and k.id = s.id;
$$;

revoke all on function public.rank_history_compact(text) from public, anon;
grant execute on function public.rank_history_compact(text) to authenticated, service_role;

notify pgrst, 'reload schema';
