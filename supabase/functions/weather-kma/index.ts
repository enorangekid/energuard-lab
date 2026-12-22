// 매출분석의 기온 참고 지표. 기상청 ASOS 일자료(공공데이터포털)로 서울의 기간 평균기온을 내고,
// 작년 같은 기간과 평년(1991~2020년 같은 월일)을 함께 돌려준다. 인증키는 KMA_SERVICE_KEY.
import { authorizeRequest, RequestAuthError } from "../_shared/authorize-request.ts";
import { addDays, averageFor, clampRange, lastYearRange, type Range } from "./weather.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-energuard-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const API_URL = "https://apis.data.go.kr/1360000/AsosDalyInfoService/getWthrDataList";
const STATION = { id: "108", name: "서울" };
const PAGE_SIZE = 999;
const MAX_DAYS = 800;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

function serviceKey() {
  const key = Deno.env.get("KMA_SERVICE_KEY")?.trim() || "";
  if (!key) throw new Error("기상청 인증키가 등록되어 있지 않습니다.");
  // 포털의 Encoding 키를 넣었어도 한 번만 인코딩되게 맞춘다.
  return key.includes("%") ? decodeURIComponent(key) : key;
}

// 요청 주소에 인증키가 들어 있으므로 fetch 오류 문구는 그대로 내보내지 않는다.
async function fetchPage(range: Range, page: number) {
  const params = new URLSearchParams({
    serviceKey: serviceKey(),
    pageNo: String(page),
    numOfRows: String(PAGE_SIZE),
    dataType: "JSON",
    dataCd: "ASOS",
    dateCd: "DAY",
    startDt: range.from.replaceAll("-", ""),
    endDt: range.to.replaceAll("-", ""),
    stnIds: STATION.id,
  });
  let text = "";
  try {
    const response = await fetch(`${API_URL}?${params}`, { signal: AbortSignal.timeout(20000) });
    text = await response.text();
  } catch (_) {
    throw new Error("기상청 자료 서버에 연결하지 못했습니다.");
  }
  let body;
  try {
    body = JSON.parse(text)?.response;
  } catch (_) {
    const reason = text.match(/<(?:returnAuthMsg|errMsg)>([^<]+)</)?.[1] || "응답 형식 오류";
    throw new Error(`기상청 자료 조회 실패: ${reason}`);
  }
  const code = body?.header?.resultCode;
  if (code === "03") return { items: [], total: 0 }; // 자료 없음
  if (code !== "00") throw new Error(`기상청 자료 조회 실패: ${body?.header?.resultMsg || code || "알 수 없음"}`);
  return {
    items: (body.body?.items?.item || []) as { tm?: string; avgTa?: string }[],
    total: Number(body.body?.totalCount) || 0,
  };
}

async function fetchDaily(range: Range) {
  const first = await fetchPage(range, 1);
  const pages = Math.ceil(first.total / PAGE_SIZE);
  const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => fetchPage(range, i + 2)));
  const temps = new Map<string, number>();
  [first, ...rest].forEach(({ items }) => items.forEach((row) => {
    const value = Number(row.avgTa);
    if (row.tm && row.avgTa !== "" && row.avgTa != null && Number.isFinite(value)) temps.set(row.tm.slice(0, 10), value);
  }));
  return temps;
}

// 평년값은 바뀌지 않으므로 함수 인스턴스가 살아 있는 동안 한 번만 받는다.
let normalsPromise: Promise<Map<string, number>> | null = null;
function loadNormals() {
  normalsPromise ??= fetchDaily({ from: "1991-01-01", to: "2020-12-31" }).then((temps) => {
    const acc = new Map<string, { sum: number; n: number }>();
    temps.forEach((value, date) => {
      const key = date.slice(5);
      const o = acc.get(key) || { sum: 0, n: 0 };
      o.sum += value;
      o.n += 1;
      acc.set(key, o);
    });
    return new Map([...acc].map(([key, o]) => [key, o.sum / o.n]));
  }).catch((error) => {
    normalsPromise = null;
    throw error;
  });
  return normalsPromise;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "POST만 지원합니다." }, 405);
  try {
    await authorizeRequest(request);
    const body = await request.json().catch(() => ({}));
    const yesterday = addDays(new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10), -1);
    // 기상청 일자료는 전날까지만 있다. 작년·평년도 잘린 기간에 맞춰 같은 월일끼리 비교한다.
    const cur = clampRange(body.dateFrom, body.dateTo, yesterday, MAX_DAYS);
    if (!cur) return json({ station: STATION.name, cur: null });
    const prev = clampRange(body.prev?.from, body.prev?.to, yesterday, MAX_DAYS);
    const year = lastYearRange(cur);
    const ranges = [cur, year, ...(prev ? [prev] : [])];
    const [normals, ...temps] = await Promise.all([loadNormals().catch(() => new Map<string, number>()), ...ranges.map(fetchDaily)]);
    const [curStat, yearStat, prevStat] = ranges.map((range, i) => averageFor(range, temps[i], normals));
    return json({ station: STATION.name, cur: curStat, year: yearStat, prev: prevStat || null });
  } catch (error) {
    if (error instanceof RequestAuthError) return json({ error: error.message }, error.status);
    return json({ error: error instanceof Error ? error.message : "기온 자료를 가져오지 못했습니다." }, 500);
  }
});
