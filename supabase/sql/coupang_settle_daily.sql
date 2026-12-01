-- 쿠팡 매출내역(구매확정) — Wing "MSF_PURCHASE_REVENUE_DETAIL" 엑셀 업로드 (idempotent)
-- 판매분석(셀러 인사이트)의 매출은 판매자 쿠폰을 빼기 전 금액이라, 실제 매출·수수료·정산금액은 이 표를 쓴다.
-- 주문번호·구매자명은 저장하지 않고 (구매확정일, 결제완료일, 옵션ID)별 합계만 둔다.
--  · 실제 매출 = sales - coupon, 정산금액 = settle (= sales - coupon - fee + adjust)
--  · orders: 그 주문의 첫 상품 줄에만 1을 센다 → 기간 합계 = 주문 건수
--  · 배송비 줄은 option_id '__shipping__' 한 가지로 모은다. 상품 줄과 이어지지 않는 배송비는
--    그 파일에서 줄이 가장 많은 달의 마지막 구매확정일에 넣는다(월 합계는 윙 화면과 같다).
create table if not exists public.coupang_settle_daily (
  confirm_date date not null,                 -- 구매확정일
  pay_date date not null,                     -- 결제완료일
  option_id text not null,
  product_name text not null default '',
  option_name text not null default '',
  orders integer not null default 0,
  qty integer not null default 0,             -- 판매수량 - 환불수량
  sales numeric not null default 0,           -- 판매액(쿠폰 전)
  coupon numeric not null default 0,          -- 판매자 할인쿠폰(즉시+다운로드)
  coupon_download numeric not null default 0, -- 그중 다운로드 쿠폰
  fee numeric not null default 0,             -- 판매수수료
  adjust numeric not null default 0,          -- 서비스이용료 소급분 + 마이샵 수수료 할인
  settle numeric not null default 0,          -- 정산금액
  uploaded_at timestamptz not null default now(),
  primary key (confirm_date, pay_date, option_id)
);
create index if not exists coupang_settle_daily_pay_idx on public.coupang_settle_daily(pay_date);

alter table public.coupang_settle_daily enable row level security;
drop policy if exists energeguard_admin_all on public.coupang_settle_daily;
create policy energeguard_admin_all on public.coupang_settle_daily
  for all to authenticated using (public.is_energuard_admin()) with check (public.is_energuard_admin());

-- 구매확정일 p_from ~ p_to 를 통째로 새 자료로 바꾼다(한 트랜잭션 — 중간에 실패하면 예전 값이 남는다).
create or replace function public.coupang_settle_replace(p_from date, p_to date, p_rows jsonb)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare saved integer;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception '기간이 올바르지 않습니다.'; end if;
  if exists (
    select 1 from jsonb_to_recordset(p_rows) as r(confirm_date date)
    where r.confirm_date is null or r.confirm_date < p_from or r.confirm_date > p_to
  ) then raise exception '기간 밖의 구매확정일이 섞여 있습니다.'; end if;

  delete from public.coupang_settle_daily where confirm_date between p_from and p_to;
  insert into public.coupang_settle_daily
    (confirm_date, pay_date, option_id, product_name, option_name, orders, qty, sales, coupon, coupon_download, fee, adjust, settle)
  select confirm_date, pay_date, option_id, coalesce(product_name, ''), coalesce(option_name, ''),
         coalesce(orders, 0), coalesce(qty, 0), coalesce(sales, 0), coalesce(coupon, 0), coalesce(coupon_download, 0),
         coalesce(fee, 0), coalesce(adjust, 0), coalesce(settle, 0)
  from jsonb_to_recordset(p_rows) as r(
    confirm_date date, pay_date date, option_id text, product_name text, option_name text, orders integer, qty integer,
    sales numeric, coupon numeric, coupon_download numeric, fee numeric, adjust numeric, settle numeric);
  get diagnostics saved = row_count;
  return saved;
end;
$$;
revoke all on function public.coupang_settle_replace(date, date, jsonb) from public, anon, authenticated;
grant execute on function public.coupang_settle_replace(date, date, jsonb) to service_role;

-- 구매확정 월별 합계
create or replace view public.coupang_settle_monthly
with (security_invoker = true) as
select to_char(confirm_date, 'YYYY-MM') as month,
       sum(orders)::bigint as orders,
       sum(sales) filter (where option_id <> '__shipping__') as sales,
       sum(coupon) as coupon,
       sum(coupon_download) as coupon_download,
       sum(fee) filter (where option_id <> '__shipping__') as fee,
       sum(settle) filter (where option_id <> '__shipping__') as settle,
       coalesce(sum(sales) filter (where option_id = '__shipping__'), 0) as ship_sales,
       coalesce(sum(settle) filter (where option_id = '__shipping__'), 0) as ship_settle,
       min(confirm_date) as first_date,
       max(confirm_date) as last_date
from public.coupang_settle_daily
group by 1;
revoke all on public.coupang_settle_monthly from anon;
grant select on public.coupang_settle_monthly to authenticated, service_role;

-- 요약분석용: 구매확정일 p_from ~ p_to 의 합계와 옵션별 금액, 저장된 자료의 전체 범위(data_from ~ data_to).
-- 금액·주문은 상품 줄 기준이고 settle 만 배송비 정산을 포함한다(월별 표의 "정산금액"과 같다).
create or replace function public.coupang_settle_period(p_from date, p_to date)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with t as (
    select * from public.coupang_settle_daily where confirm_date between p_from and p_to
  ), o as (
    select option_id, max(product_name) as product_name, max(option_name) as option_name,
           sum(qty) as qty, sum(sales) as sales, sum(coupon) as coupon, sum(fee) as fee, sum(settle) as settle
    from t where option_id <> '__shipping__' group by option_id
  )
  select jsonb_build_object(
    'rows', (select count(*) from t),
    'orders', coalesce((select sum(orders) from t), 0),
    'sales', coalesce((select sum(sales) from o), 0),
    'coupon', coalesce((select sum(coupon) from o), 0),
    'fee', coalesce((select sum(fee) from o), 0),
    'settle', coalesce((select sum(settle) from t), 0),
    'data_from', (select min(confirm_date) from public.coupang_settle_daily),
    'data_to', (select max(confirm_date) from public.coupang_settle_daily),
    'options', coalesce((select jsonb_agg(to_jsonb(o) order by o.sales - o.coupon desc, o.option_id) from o), '[]'::jsonb)
  );
$$;
revoke all on function public.coupang_settle_period(date, date) from public, anon, authenticated;
grant execute on function public.coupang_settle_period(date, date) to service_role;
