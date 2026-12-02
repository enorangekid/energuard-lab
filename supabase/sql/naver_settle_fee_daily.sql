-- 네이버 정산 수수료 상세 내역 — 스마트스토어센터 "PaySettleCommissionDetail" 엑셀 업로드 (idempotent)
-- 매출 금액은 판매분석(naver_product_daily)이 맞다(실제 결제액, 정산 대조 99.9%). 이 표는 수수료·유입·결제 구조를 본다.
-- 주문번호·구매자명은 저장하지 않고 (정산기준일, 상품명, 구분, 수수료 구분, 결제수단, 상세, 정산상태)별 합계만 둔다.
--  · 정산기준일 기준이다(구매확정일이 아니라 네이버가 정산 대상으로 잡은 날).
--  · n: 기준금액 부호의 합(양수 +1, 음수 -1). 빠른정산 후 회수된 주문은 +1 -1 로 상쇄된다 → 판매 수수료 행의 n 합 = 순 주문 건수.
--  · fee_amount: 수수료를 비용(양수)으로 둔다. 회수 행은 음수.
--  · settle_status '회수(취소·반품)': 빠른정산 뒤 회수만 되고 일반정산이 없는 주문의 회수 행(브라우저가 주문 단위로 가려 붙인다).
--    '빠른정산 회수'는 빠른정산을 일반정산으로 바꾸는 과정의 회수라 금액이 상쇄된다.
--  · 배송비 줄은 product_name '배송비'로 모은다.
create table if not exists public.naver_settle_fee_daily (
  base_date date not null,                       -- 정산기준일
  product_name text not null,
  kind text not null,                            -- 구분: 상품주문 / 배송비
  fee_type text not null,                        -- 수수료 구분: Npay 수수료 / 판매 수수료 / 솔루션 사용료 ...
  pay_method text not null default '',           -- 결제수단(Npay 수수료 줄만)
  detail text not null default '',               -- 매출연동수수료 상세(판매 수수료 종류, 솔루션 이름)
  settle_status text not null default '',        -- 일반정산 / 빠른정산 / 빠른정산 회수 / 회수(취소·반품)
  n integer not null default 0,
  base_amount numeric not null default 0,        -- 수수료 기준금액
  fee_amount numeric not null default 0,         -- 수수료(비용)
  uploaded_at timestamptz not null default now(),
  primary key (base_date, product_name, kind, fee_type, pay_method, detail, settle_status)
);

alter table public.naver_settle_fee_daily enable row level security;
drop policy if exists energeguard_admin_all on public.naver_settle_fee_daily;
create policy energeguard_admin_all on public.naver_settle_fee_daily
  for all to authenticated using (public.is_energuard_admin()) with check (public.is_energuard_admin());

-- 정산기준일 p_from ~ p_to 를 통째로 새 자료로 바꾼다(한 트랜잭션 — 중간에 실패하면 예전 값이 남는다).
create or replace function public.naver_settle_replace(p_from date, p_to date, p_rows jsonb)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare saved integer;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception '기간이 올바르지 않습니다.'; end if;
  if exists (
    select 1 from jsonb_to_recordset(p_rows) as r(base_date date)
    where r.base_date is null or r.base_date < p_from or r.base_date > p_to
  ) then raise exception '기간 밖의 정산기준일이 섞여 있습니다.'; end if;

  delete from public.naver_settle_fee_daily where base_date between p_from and p_to;
  insert into public.naver_settle_fee_daily
    (base_date, product_name, kind, fee_type, pay_method, detail, settle_status, n, base_amount, fee_amount)
  select base_date, coalesce(product_name, ''), coalesce(kind, ''), coalesce(fee_type, ''), coalesce(pay_method, ''),
         coalesce(detail, ''), coalesce(settle_status, ''), coalesce(n, 0), coalesce(base_amount, 0), coalesce(fee_amount, 0)
  from jsonb_to_recordset(p_rows) as r(
    base_date date, product_name text, kind text, fee_type text, pay_method text, detail text, settle_status text,
    n integer, base_amount numeric, fee_amount numeric);
  get diagnostics saved = row_count;
  return saved;
end;
$$;
revoke all on function public.naver_settle_replace(date, date, jsonb) from public, anon, authenticated;
grant execute on function public.naver_settle_replace(date, date, jsonb) to service_role;

-- 정산기준일 월별 합계
create or replace view public.naver_settle_monthly
with (security_invoker = true) as
select to_char(base_date, 'YYYY-MM') as month,
       coalesce(sum(n) filter (where kind = '상품주문' and fee_type = '판매 수수료'), 0)::bigint as orders,
       coalesce(sum(base_amount) filter (where kind = '상품주문' and fee_type = '판매 수수료'), 0) as sales,
       coalesce(sum(fee_amount), 0) as fee_total,
       coalesce(sum(fee_amount) filter (where fee_type = 'Npay 수수료'), 0) as pay_fee,
       coalesce(sum(fee_amount) filter (where fee_type = '판매 수수료'), 0) as sell_fee,
       coalesce(sum(base_amount) filter (where fee_type = '판매 수수료' and detail like '%마케팅%'), 0) as mkt_sales,
       coalesce(sum(fee_amount) filter (where fee_type = '판매 수수료' and detail like '%마케팅%'), 0) as mkt_fee,
       coalesce(sum(fee_amount) filter (where fee_type = '솔루션 사용료'), 0) as solution_fee,
       coalesce(sum(base_amount) filter (where fee_type = '솔루션 사용료' and detail like '%쇼핑 커넥트%'), 0) as connect_sales,
       coalesce(sum(fee_amount) filter (where fee_type = '솔루션 사용료' and detail like '%쇼핑 커넥트%'), 0) as connect_fee,
       coalesce(sum(base_amount) filter (where kind = '배송비' and fee_type = 'Npay 수수료'), 0) as ship_sales,
       coalesce(sum(fee_amount) filter (where kind = '배송비'), 0) as ship_fee,
       coalesce(-sum(n) filter (where kind = '상품주문' and fee_type = '판매 수수료' and settle_status = '회수(취소·반품)'), 0)::bigint as cancel_orders,
       coalesce(-sum(base_amount) filter (where kind = '상품주문' and fee_type = '판매 수수료' and settle_status = '회수(취소·반품)'), 0) as cancel_sales,
       min(base_date) as first_date,
       max(base_date) as last_date
from public.naver_settle_fee_daily
group by 1;
revoke all on public.naver_settle_monthly from anon;
grant select on public.naver_settle_monthly to authenticated, service_role;

-- 한 달의 결제수단·정산상태·상품별·솔루션별 합계
create or replace function public.naver_settle_month(p_month text)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with t as (
    select * from public.naver_settle_fee_daily where to_char(base_date, 'YYYY-MM') = p_month
  ), pm as (
    select pay_method, sum(base_amount) as base, sum(fee_amount) as fee
    from t where kind = '상품주문' and fee_type = 'Npay 수수료' group by pay_method
  ), st as (
    select settle_status, sum(n) as n, sum(base_amount) as base
    from t where kind = '상품주문' and fee_type = '판매 수수료' group by settle_status
  ), pr as (
    select product_name,
           sum(n) filter (where fee_type = '판매 수수료') as orders,
           sum(base_amount) filter (where fee_type = '판매 수수료') as sales,
           sum(fee_amount) as fee,
           sum(base_amount) filter (where fee_type = '판매 수수료' and detail like '%마케팅%') as mkt_sales,
           sum(n) filter (where fee_type = '솔루션 사용료' and detail like '%쇼핑 커넥트%') as connect_orders,
           sum(base_amount) filter (where fee_type = '솔루션 사용료' and detail like '%쇼핑 커넥트%') as connect_sales,
           sum(fee_amount) filter (where fee_type = '솔루션 사용료' and detail like '%쇼핑 커넥트%') as connect_fee
    from t where kind = '상품주문' group by product_name
  ), sd as (
    select detail, sum(n) as n, sum(base_amount) as base, sum(fee_amount) as fee
    from t where fee_type = '솔루션 사용료' group by detail
  )
  select jsonb_build_object(
    'pay_methods', coalesce((select jsonb_agg(to_jsonb(pm) order by pm.base desc) from pm), '[]'::jsonb),
    'statuses', coalesce((select jsonb_agg(to_jsonb(st) order by st.base desc) from st), '[]'::jsonb),
    'products', coalesce((select jsonb_agg(to_jsonb(pr) order by pr.sales desc nulls last, pr.product_name) from pr), '[]'::jsonb),
    'solutions', coalesce((select jsonb_agg(to_jsonb(sd) order by sd.base desc) from sd), '[]'::jsonb)
  );
$$;
revoke all on function public.naver_settle_month(text) from public, anon, authenticated;
grant execute on function public.naver_settle_month(text) to service_role;
