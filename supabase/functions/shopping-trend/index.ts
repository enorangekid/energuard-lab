// supabase/functions/shopping-trend/index.ts
// 데이터랩 쇼핑인사이트 — 분야별 인기 검색어 TOP N (+순위 변동)
// ⚠ 비공식 엔드포인트 사용: 데이터랩 웹페이지 내부 API를 호출합니다.
//   네이버가 페이지 구조를 바꾸면 동작이 멈출 수 있으며, 그 경우 에러만 반환됩니다.
// 시크릿 불필요 (공개 데이터)

import { authorizeRequest, RequestAuthError } from "../_shared/authorize-request.ts";
import { consumeDailyQuota, DailyQuotaError } from "../_shared/daily-quota.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-energuard-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

/* 네이버 쇼핑 1차 카테고리 CID */
const CATEGORY_CID: Record<string, string> = {
  "패션의류": "50000000",
  "패션잡화": "50000001",
  "화장품/미용": "50000002",
  "디지털/가전": "50000003",
  "가구/인테리어": "50000004",
  "출산/육아": "50000005",
  "식품": "50000006",
  "스포츠/레저": "50000007",
  "생활/건강": "50000008",
};

const DATALAB_URL = "https://datalab.naver.com/shoppingInsight/getCategoryKeywordRank.naver";

function fmtDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/* 기간 계산 (KST 기준) — offset: 기준일을 며칠 더 뒤로 물릴지 (집계 지연 대응) */
function periods(timeUnit: string, offset = 0) {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  const today = new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()));
  const day = (n: number) => new Date(today.getTime() + (n - offset) * 86400000);

  if (timeUnit === "week") {
    return {
      cur: { start: fmtDate(day(-7)), end: fmtDate(day(-1)) },
      prev: { start: fmtDate(day(-14)), end: fmtDate(day(-8)) },
      unit: "week",
    };
  }
  if (timeUnit === "month") {
    return {
      cur: { start: fmtDate(day(-30)), end: fmtDate(day(-1)) },
      prev: { start: fmtDate(day(-60)), end: fmtDate(day(-31)) },
      unit: "month",
    };
  }
  return {
    cur: { start: fmtDate(day(-1)), end: fmtDate(day(-1)) },
    prev: { start: fmtDate(day(-2)), end: fmtDate(day(-2)) },
    unit: "date",
  };
}

async function fetchRank(cid: string, start: string, end: string, unit: string, count: number) {
  const form = new URLSearchParams({
    cid,
    timeUnit: unit,
    startDate: start,
    endDate: end,
    age: "",
    gender: "",
    device: "",
    page: "1",
    count: String(count),
  });

  const res = await fetch(DATALAB_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "Referer": "https://datalab.naver.com/shoppingInsight/sCategory.naver",
      "Origin": "https://datalab.naver.com",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: form.toString(),
  });

  if (!res.ok) {
    throw new Error(`데이터랩 응답 ${res.status}`);
  }
  const data = await res.json();
  // 응답 형태: { ranks: [{ rank, keyword, linkId }, ...], ... }
  const ranks: Array<{ rank: number; keyword: string }> = data.ranks ?? [];
  return ranks; // 빈 배열 = 해당 날짜 집계 전 (호출부에서 날짜 이동 재시도)
}

/* ───────── 실시간 급상승 키워드 — 시그널·네이트·구글 트렌드를 하나의 종합 순위로 수집한다. ───────── */

const SNAPSHOT_TABLE = "realtime_trend_snapshot";
const TREND_ARCHIVE_TABLE = "realtime_trend_archive";
const CONTENT_IDEA_TABLE = "content_ideas";
const CONTENT_DRAFT_TABLE = "content_drafts";
const CONTENT_IDEA_REJECTED_TABLE = "content_idea_rejected_keywords";
const NICHE_DAILY_TABLE = "niche_trend_daily_snapshot";
const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY") || "";
const OPENAI_MODEL = Deno.env.get("OPENAI_MODEL") || "gpt-6-luna";

function getSupabaseCredentials() {
  const url = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  return { url, key, enabled: !!url && !!key };
}

async function supabaseRequest(path: string, init: RequestInit = {}) {
  const { url, key, enabled } = getSupabaseCredentials();
  if (!enabled) throw new Error("SUPABASE_URL / SERVICE_ROLE_KEY 필요");
  const res = await fetch(`${url}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "apikey": key,
      "Authorization": `Bearer ${key}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`snapshot ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

function kstToday() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

async function saveNicheDailySnapshot(listType: "news" | "spike", payload: Record<string, unknown>) {
  await supabaseRequest(`/rest/v1/${NICHE_DAILY_TABLE}?on_conflict=snapshot_date,list_type`, {
    method: "POST",
    headers: { "Prefer": "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{
      snapshot_date: kstToday(), list_type: listType, payload,
      captured_at: new Date().toISOString(),
    }]),
  });
}

async function readLatestNicheSnapshot(listType: "news" | "spike") {
  const rows = await supabaseRequest(
    `/rest/v1/${NICHE_DAILY_TABLE}?select=payload,captured_at,snapshot_date&list_type=eq.${listType}&order=snapshot_date.desc&limit=1`,
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  return row ? { ...row.payload, storedAt: row.captured_at, snapshotDate: row.snapshot_date } : null;
}

async function cleanupNicheDailySnapshots() {
  const cutoff = new Date(Date.now() + 9 * 3600 * 1000 - 14 * 86400000).toISOString().slice(0, 10);
  await supabaseRequest(`/rest/v1/${NICHE_DAILY_TABLE}?snapshot_date=lt.${cutoff}`, { method: "DELETE" });
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

async function fetchSignal(): Promise<{ rank: number; keyword: string }[]> {
  const res = await fetch("https://api.signal.bz/news/realtime", {
    headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`signal ${res.status}`);
  const data = await res.json();
  return (data.top10 || []).map((item: { rank: number; keyword: string }) => ({
    rank: Number(item.rank), keyword: String(item.keyword || "").trim(),
  })).filter((item: { keyword: string }) => item.keyword);
}

async function fetchNate(): Promise<{ rank: number; keyword: string }[]> {
  const res = await fetch("https://www.nate.com/js/data/jsonLiveKeywordDataV1.js", {
    headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`nate ${res.status}`);
  const buffer = await res.arrayBuffer();
  const text = new TextDecoder("euc-kr").decode(buffer);
  const data = JSON.parse(text);
  // 각 행: [순위, 이슈제목, 플래그, 변동, 검색키워드]
  return (Array.isArray(data) ? data : []).map((row: string[]) => ({
    rank: Number(row[0]), keyword: String(row[4] || row[1] || "").trim(),
  })).filter((item: { keyword: string }) => item.keyword);
}

type GoogleTrendItem = {
  rank: number;
  keyword: string;
  trafficLabel: string;
  trafficValue: number;
  publishedAt: number;
  newsCount: number;
  newsTitle: string;
  newsSource: string;
  newsUrl: string;
};

function decodeXml(value: string) {
  return String(value || "")
    .replace(/^<!\[CDATA\[|\]\]>$/g, "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
}

function xmlValue(block: string, tag: string) {
  const safeTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = block.match(new RegExp(`<${safeTag}[^>]*>([\\s\\S]*?)<\\/${safeTag}>`, "i"));
  return decodeXml(match?.[1] || "");
}

function trafficNumber(label: string) {
  const text = String(label || "").replace(/,/g, "").toUpperCase();
  const value = Number(text.match(/[\d.]+/)?.[0] || 0);
  if (/M|백만/.test(text)) return Math.round(value * 1_000_000);
  if (/K|천/.test(text)) return Math.round(value * 1_000);
  if (/만/.test(text)) return Math.round(value * 10_000);
  return Math.round(value);
}

function relativeAge(timestamp: number) {
  if (!timestamp) return "";
  const hours = Math.max(0, Math.floor((Date.now() - timestamp) / 3_600_000));
  if (hours < 1) return "1시간 이내";
  if (hours < 24) return `${hours}시간 전`;
  return `${Math.floor(hours / 24)}일 전`;
}

async function fetchGoogleTrends(): Promise<GoogleTrendItem[]> {
  const urls = [
    "https://trends.google.co.kr/trending/rss?geo=KR",
    "https://trends.google.com/trends/trendingsearches/daily/rss?geo=KR",
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8_000) });
      if (!res.ok) continue;
      const xml = await res.text();
       const items: GoogleTrendItem[] = [];
       const matches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);
       let rank = 1;
       for (const m of matches) {
         const block = String(m[1] || "");
         const keyword = xmlValue(block, "title");
         const trafficLabel = xmlValue(block, "ht:approx_traffic");
         const publishedAt = new Date(xmlValue(block, "pubDate")).getTime() || 0;
         const newsBlocks = [...block.matchAll(/<ht:news_item>([\s\S]*?)<\/ht:news_item>/gi)];
         const firstNews = String(newsBlocks[0]?.[1] || "");
         if (keyword) items.push({
           rank: rank++, keyword, trafficLabel, trafficValue: trafficNumber(trafficLabel), publishedAt,
           newsCount: newsBlocks.length,
           newsTitle: xmlValue(firstNews, "ht:news_item_title"),
           newsSource: xmlValue(firstNews, "ht:news_item_source"),
           newsUrl: xmlValue(firstNews, "ht:news_item_url"),
         });
         if (rank > 20) break;
       }
      if (items.length) return items;
    } catch (_) { /* 다음 URL 시도 */ }
  }
  throw new Error("google trends 조회 실패");
}

// 실시간통합에서 순수 "경기 스코어 조회"성 키워드("A 대 B"/"A vs B" 대진표)는 화제/이슈가
// 아니라 제외한다 — 실측(2026-09-06~07, 7개 시간대)으로 상위 20개 중 25~50%가 이 패턴이었고
// 전부 구글 트렌드 단일 소스였다(라이브 스포츠 검색량 급증에 유독 민감한 구글 트렌드 특성).
// 옛 "네이버 실시간급상승검색어"가 보여주려던 건 화제성 이슈였지 경기 스코어 조회가 아니었다는
// 원래 취지에 맞춘다. 양쪽 다 24자 이내로 짧아야만 매치해서 "정부 대책 발표"처럼 문장 중간에
// "대"가 낀 일반 문장까지 걸리지 않게 한다.
function isSportsFixturePattern(keyword: string) {
  return /^[가-힣a-zA-Z0-9.\s]{1,24}\s(?:대|vs\.?)\s[가-힣a-zA-Z0-9.\s]{1,24}$/i.test(keyword.trim());
}

// 구글 트렌드(geo=KR)가 가끔 한국 트렌드인데도 태국어 등 완전히 다른 문자권 키워드를 그대로
// 섞어 내려준다(실측: "อาร์เซนอล พบ เชลซี" = "아스널 대 첼시"의 태국어판, 같은 경기가 영어
// "arsenal vs chelsea"로도 따로 잡혀 중복까지 겹쳤었다) — 한글/영문/숫자/기본 문장부호 밖의
// 문자가 하나라도 섞여있으면 걸러낸다.
function isForeignScriptNoise(keyword: string) {
  return /[^가-힣ᄀ-ᇿ㄰-㆏a-zA-Z0-9\s.,!?'"\-·&()%/]/.test(keyword);
}

function normalizeMergeKey(keyword: string) {
  return keyword.replace(/[^0-9a-z가-힣]/gi, "").toLowerCase();
}

function keywordTokens(keyword: string) {
  return new Set(keyword.split(/\s+/).map(normalizeMergeKey).filter(Boolean));
}

function tokenOverlapRatio(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  a.forEach(token => { if (b.has(token)) shared += 1; });
  return shared / Math.min(a.size, b.size);
}

// 여러 소스의 순위·중복 노출·구글 검색량을 함께 반영한 실시간 종합 순위
function mergeRealtime(lists: { name: string; items: Array<{ rank: number; keyword: string; trafficValue?: number; link?: string }> }[]) {
  const map = new Map<string, { keyword: string; score: number; best: number; sources: string[]; trafficValue: number; tokens: Set<string>; link: string }>();
  lists.forEach(({ name, items }) => {
    items.forEach(item => {
      const keyword = String(item.keyword || "").trim();
      if (!keyword || isSportsFixturePattern(keyword) || isForeignScriptNoise(keyword)) return;
      const key = normalizeMergeKey(keyword);
      if (!key) return;
      if (!map.has(key)) map.set(key, { keyword, score: 0, best: 99, sources: [], trafficValue: 0, tokens: keywordTokens(keyword), link: "" });
      const acc = map.get(key)!;
      const sourceWeight = name === "시그널" ? 1.05 : 1;
      acc.score += Math.max(21 - item.rank, 1) * sourceWeight;
      acc.best = Math.min(acc.best, item.rank);
      acc.trafficValue = Math.max(acc.trafficValue, Number(item.trafficValue || 0));
      if (!acc.link && item.link) acc.link = item.link;
      if (!acc.sources.includes(name)) acc.sources.push(name);
    });
  });

  // 완전일치 병합만으로는 소스마다 문구가 다른 같은 이슈("이재명 프랑스 입국"/"이재명 프랑스
  // 도착", "손흥민 1골 1도움"/"...활약")를 못 잡는다 — 공백 기준 단어 집합이 절반 이상 겹치면
  // 같은 이슈로 보고 합친다. 소스를 더 많이 확보한(또는 더 짧고 간결한) 쪽을 대표 키워드로 남김.
  const candidates = [...map.values()].sort((a, b) => b.sources.length - a.sources.length || a.keyword.length - b.keyword.length);
  const used = new Set<number>();
  const grouped: typeof candidates = [];
  candidates.forEach((item, i) => {
    if (used.has(i)) return;
    for (let j = i + 1; j < candidates.length; j++) {
      if (used.has(j)) continue;
      if (tokenOverlapRatio(item.tokens, candidates[j].tokens) >= 0.5) {
        const other = candidates[j];
        item.score += other.score;
        item.best = Math.min(item.best, other.best);
        item.trafficValue = Math.max(item.trafficValue, other.trafficValue);
        if (!item.link && other.link) item.link = other.link;
        other.sources.forEach(source => { if (!item.sources.includes(source)) item.sources.push(source); });
        used.add(j);
      }
    }
    grouped.push(item);
  });

  return grouped
    .map(item => ({
      ...item,
      score: item.score + Math.max(0, item.sources.length - 1) * 18
        + Math.min(16, Math.log10(Math.max(item.trafficValue, 1)) * 3),
    }))
    .sort((a, b) => b.score - a.score || b.sources.length - a.sources.length || a.best - b.best)
    .slice(0, 20)
    .map((item, i) => ({ rank: i + 1, keyword: item.keyword, sources: item.sources, link: item.link }));
}

function kstSlot() {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  const hour = Math.floor(kst.getUTCHours() / 3) * 3;
  const date = kst.toISOString().slice(0, 10);
  return `${date} ${String(hour).padStart(2, "0")}:00`;
}

function kstDateKey(slot: string) {
  return String(slot || kstSlot()).slice(0, 10).replace(/[^0-9]/g, "");
}

function retentionCutoffSlot() {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  kst.setUTCHours(0, 0, 0, 0);
  kst.setUTCDate(kst.getUTCDate() - 1);
  return kst.toISOString().slice(0, 13).replace("T", " ") + ":00";
}

async function cleanupRealtimeSnapshots() {
  const cutoff = retentionCutoffSlot();
  await supabaseRequest(
    `/rest/v1/${SNAPSHOT_TABLE}?slot=lt.${encodeURIComponent(cutoff)}`,
    { method: "DELETE" },
  );
}

async function readSlots() {
  const rows: Array<{ slot: string }> = await supabaseRequest(
    `/rest/v1/${SNAPSHOT_TABLE}?select=slot&list_type=eq.realtime&rank=eq.1&order=slot.desc&limit=100`,
  ) || [];
  return [...new Set(rows.map(row => row.slot))].filter(slot => {
    const hour = Number(String(slot).match(/ (\d{2}):00$/)?.[1]);
    return Number.isFinite(hour) && hour % 3 === 0;
  });
}

async function readSnapshot(slot: string, listType: string) {
  const rows = await supabaseRequest(
    `/rest/v1/${SNAPSHOT_TABLE}?slot=eq.${encodeURIComponent(slot)}&list_type=eq.${listType}&select=rank,keyword,sources,link_url,captured_at&order=rank.asc&limit=100`,
  ) || [];
  return rows as Array<{ rank: number; keyword: string; sources: string; link_url?: string; captured_at?: string }>;
}

async function saveSnapshot(slot: string, listType: string, items: { rank: number; keyword: string; sources?: string[]; link?: string }[]) {
  await supabaseRequest(`/rest/v1/${SNAPSHOT_TABLE}?slot=eq.${encodeURIComponent(slot)}&list_type=eq.${listType}`, { method: "DELETE" });
  await supabaseRequest(`/rest/v1/${SNAPSHOT_TABLE}`, {
    method: "POST",
    headers: { "Prefer": "return=minimal" },
    body: JSON.stringify(items.map(item => ({
      slot, list_type: listType, rank: item.rank, keyword: item.keyword,
      sources: JSON.stringify(item.sources || []),
      link_url: item.link || "",
    }))),
  });
}

async function saveTrendArchive(slot: string, listType: string, items: { rank: number; keyword: string; sources?: string[]; link?: string }[]) {
  if (!items.length) return 0;
  await supabaseRequest(`/rest/v1/${TREND_ARCHIVE_TABLE}?on_conflict=slot,list_type,keyword`, {
    method: "POST",
    headers: { "Prefer": "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(items.map(item => ({
      slot, list_type: listType, rank: item.rank, keyword: item.keyword,
      sources: JSON.stringify(item.sources || []),
      link_url: item.link || "",
      updated_at: new Date().toISOString(),
    }))),
  });
  return items.length;
}

async function readTrendArchive(listType: string) {
  const rows = await supabaseRequest(
    `/rest/v1/${TREND_ARCHIVE_TABLE}?select=id,slot,list_type,rank,keyword,sources,link_url,captured_at&list_type=eq.${encodeURIComponent(listType)}&deleted_at=is.null&order=slot.desc,rank.asc&limit=300`,
  ) || [];
  return rows as Array<{ id: string; slot: string; list_type: string; rank: number; keyword: string; sources: string; link_url?: string; captured_at?: string }>;
}

async function deleteTrendArchive(idRaw: unknown) {
  const id = String(idRaw || "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("삭제할 트렌드 ID가 필요합니다.");
  await supabaseRequest(`/rest/v1/${TREND_ARCHIVE_TABLE}?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Prefer": "return=minimal" },
    body: JSON.stringify({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
  });
  return { ok: true, id };
}

function cleanIdeaKeyword(value: string) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function ideaKey(value: string) {
  return cleanIdeaKeyword(value).replace(/\s+/g, "");
}

function isBlogCandidate(keyword: string) {
  // "커버"를 단독 단어로 두면 "언더커버 셰프"처럼 부분 문자열로 우연히 걸리는 무관한 트렌드
  // 키워드까지 단열재 콘텐츠 후보로 오인한다 — 실제로 의도한 복합어로 좁혀서만 매칭한다.
  return /단열|아이소핑크|스티로폼|비드법|폼보드|열반사|은박|온도리|보온|결로|창문|햇빛|열차단|냉기|우레탄|PF보드|페놀폼|미네랄울|글라스울|실외기|에어컨|냉방비|전기요금|폭염|열대야|장마|제습|습기|곰팡이|차량용햇빛|자동차햇빛|차박|썬쉐이드|햇빛가리개|차량커튼|실외기\s?커버|에어컨\s?커버|차량용?\s?커버|자동차\s?커버|XPS|EPS/i.test(keyword);
}

function isPotentialContentTopic(keyword: string) {
  return isBlogCandidate(keyword)
    || /기온|무더위|더위|한파|폭설|태풍|집중호우|호우|침수|습도|냉방|난방|전기료|에너지비|관리비|실내온도|주거|주택|아파트|리모델링|인테리어|셀프시공|DIY|캠핑|차량온도|자동차열|차량커튼|방수|환기|겨울|여름|환절기|미세먼지|가습기|보일러|난방비|전기세|가스비|온풍기|히터|장판|바닥|외풍|문풍지|뽁뽁이|샷시|창호|방음|흡음|건조|온수매트|전기장판/i.test(keyword);
}

function isBlogNoise(keyword: string) {
  return /의원|선거|재검표|파업|노조|법원|회생|콘서트|홍보대사|역전승|외교관|이더|비니시우스|수력원자력|시위|MC몽|성애|연애/i.test(keyword);
}

function ideaCategory(keyword: string) {
  if (/아이소핑크|XPS|압출/i.test(keyword)) return "아이소핑크";
  if (/열반사|은박|온도리|단열필름/i.test(keyword)) return "열반사단열재";
  if (/단열벽지|벽지|결로|곰팡이|습기|제습|장마/i.test(keyword)) return "단열벽지";
  return "기타";
}

function ideaProductGroup(keyword: string, category = "") {
  const text = `${keyword} ${category}`;
  if (/제습|습기|장마|곰팡이|결로/i.test(text)) return "습기/결로 관리";
  if (/냉방비|전기요금|에어컨|실외기|폭염|열대야/i.test(text)) return "냉방비/실외기 관리";
  if (/차량용햇빛|자동차햇빛|차박|햇빛가리개|썬쉐이드|차량커튼/i.test(text)) return "차량 햇빛 차단";
  if (/창문|햇빛|열차단|단열필름/i.test(text)) return "창문 열차단";
  return category || "기타";
}

function ideaSeasonScore(keyword: string) {
  const month = new Date(Date.now() + 9 * 3600 * 1000).getUTCMonth() + 1;
  const summer = /열차단|햇빛|창문|실외기|에어컨|냉방비|폭염|열대야|장마|제습|습기|차량용햇빛|자동차햇빛|썬쉐이드|열반사|단열필름|은박|온도리/i.test(keyword);
  const winter = /결로|냉기|난방|보온|곰팡이|단열벽지|바닥/i.test(keyword);
  if ([6, 7, 8, 9].includes(month)) return summer ? 94 : winter ? 42 : 68;
  if ([11, 12, 1, 2].includes(month)) return winter ? 94 : summer ? 45 : 68;
  return 72;
}

type ContentIdeaCandidate = {
  rank: number;
  keyword: string;
  sources: string[];
  context?: string;
  searchVolume?: number;
  sourceUrl?: string;
};

type SemanticIdea = ContentIdeaCandidate & {
  relevanceScore: number;
  category: string;
  productGroup: string;
  contentAngle: string;
  selectionReason: string;
};

function clampScore(value: unknown, fallback = 0) {
  const score = Number(value);
  return Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : fallback;
}

function contentIdeaPool(
  realtime: Array<{ rank: number; keyword: string; sources?: string[] }>,
  google: GoogleTrendItem[],
) {
  const map = new Map<string, ContentIdeaCandidate>();
  realtime.forEach(item => {
    const keyword = cleanIdeaKeyword(item.keyword);
    const key = ideaKey(keyword);
    if (!key || isBlogNoise(keyword) || !isPotentialContentTopic(keyword)) return;
    map.set(key, { rank: item.rank, keyword, sources: item.sources || ["실시간 통합"] });
  });
  google.forEach(item => {
    const keyword = cleanIdeaKeyword(item.keyword);
    const key = ideaKey(keyword);
    if (!key || isBlogNoise(keyword) || !isPotentialContentTopic(keyword)) return;
    // 구글급상승과 같은 기준으로 거른다(2026-09-07) — 경기 스코어성 대진표·외국어 노이즈는
    // 대부분 isPotentialContentTopic에서 이미 걸러지지만, 혹시 모를 오탐까지 이중으로 막는다.
    if (isSportsFixturePattern(keyword) || isForeignScriptNoise(keyword)) return;
    const current = map.get(key);
    const sources = [...new Set([...(current?.sources || []), "구글"] )];
    map.set(key, {
      rank: Math.min(current?.rank || 99, item.rank), keyword, sources,
      context: [item.newsTitle, item.newsSource, item.trafficLabel && `검색 ${item.trafficLabel}`].filter(Boolean).join(" · "),
      // 자동 생성 후보도 수동 "발굴" 추가와 똑같이 원문 링크를 들고 가게 한다(2026-09-07) —
      // 전엔 여기서 newsUrl을 버려서, 자동으로 뜬 후보는 카드에 원문 보기 버튼이 안 붙었다.
      sourceUrl: item.newsUrl || current?.sourceUrl || "",
    });
  });
  return [...map.values()].sort((a, b) => a.rank - b.rank).slice(0, 36);
}

/* 단열뉴스(이슈 클러스터)·단열급상승(데이터랩 급증 감지) 후보 → 발굴 키워드 자동 적재용 풀.
   실시간 통합과 달리 이 둘은 애초에 단열 시드어로만 모은 데이터라 관련성 필터
   (isBlogNoise/isPotentialContentTopic)를 다시 걸 필요가 없어 그대로 통과시킨다. */
function contentIdeaPoolFromNiche(
  newsNiche: Array<{ rank: number; keyword: string; sources?: string[]; query?: string; link?: string }>,
  spikeNiche: Array<{ rank: number; keyword: string; sources?: string[]; volume?: number | null }>,
) {
  const map = new Map<string, ContentIdeaCandidate>();
  newsNiche.forEach(item => {
    const keyword = cleanIdeaKeyword(item.keyword); // 이슈 헤드라인 자체를 아이디어로 — 시드어보다 구체적
    const key = ideaKey(keyword);
    if (!key) return;
    map.set(key, {
      rank: item.rank,
      keyword,
      sources: item.sources || [],
      context: item.query ? `시드어: ${item.query}` : undefined,
      // 수동 "발굴" 추가(addTrendIdea)는 이미 원문 링크를 들고 가는데, 자동 생성 후보는
      // 여기서 버려지고 있었다(2026-09-07) — 자동 후보 카드에도 원문 보기 버튼이 뜨도록 맞춘다.
      sourceUrl: item.link || "",
    });
  });
  spikeNiche.forEach(item => {
    const keyword = cleanIdeaKeyword(item.keyword);
    const key = ideaKey(keyword);
    if (!key || map.has(key)) return; // 뉴스 쪽에 이미 같은 키워드로 이슈가 잡혔으면 그쪽을 우선
    // 급상승 후보는 이미 검색광고 키워드도구로 검색량을 확인해뒀다(collectNicheSpikeData) — 그대로 물려준다.
    map.set(key, {
      rank: item.rank, keyword, sources: item.sources || [],
      searchVolume: item.volume != null ? item.volume : undefined,
    });
  });
  return [...map.values()].sort((a, b) => a.rank - b.rank).slice(0, 36);
}

function fallbackSemanticIdeas(items: ContentIdeaCandidate[]): SemanticIdea[] {
  // isPotentialContentTopic(더 넓은 기준)을 씀 — isBlogCandidate로 한 번 더 좁히면
  // contentIdeaPool에서 이미 통과한 후보를 여기서 다시 걸러내는 이중 필터가 된다.
  return items.filter(item => isPotentialContentTopic(item.keyword)).slice(0, 14).map(item => {
    const category = ideaCategory(item.keyword);
    return {
      ...item,
      relevanceScore: 72,
      category,
      productGroup: ideaProductGroup(item.keyword, category),
      contentAngle: `${item.keyword} 이슈를 생활 속 단열·열차단·습기 관리 관점으로 정리`,
      selectionReason: "현재 트렌드와 에너가드랩의 실용 콘텐츠 주제를 직접 연결할 수 있습니다.",
    };
  });
}

async function selectSemanticIdeas(items: ContentIdeaCandidate[]): Promise<SemanticIdea[]> {
  if (!items.length) return [];
  if (!OPENAI_API_KEY) return fallbackSemanticIdeas(items);
  const month = new Date(Date.now() + 9 * 3600 * 1000).getUTCMonth() + 1;
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${OPENAI_API_KEY}` },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      model: OPENAI_MODEL,
      temperature: 0.2,

      reasoning_effort: "none",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: "너는 단열재 쇼핑몰의 엄격한 콘텐츠 편집자다. 키워드 자체가 날씨, 주거, 에너지 비용, 냉난방, 습기, 셀프시공, 차량 열차단처럼 소비자의 실용 문제를 나타낼 때만 채택한다. 사람 이름, 질병, 음식, 연예, 정치, 금융, 일반 IT 제품, 추상어를 단열과 비유하거나 억지로 연결하면 반드시 탈락시킨다. JSON만 반환한다.",
        },
        {
          role: "user",
          content: [
            `현재 한국 기준 월: ${month}월`,
            "아래 후보에서 최대 14개를 선택하세요. 적합한 후보가 없으면 빈 배열을 반환하세요.",
            "채택 예: 장마, 제습기, 냉방비, 폭염, 차량 햇빛차단, 실외기 관리, 결로, 창문 열차단.",
            "탈락 예: 연예인 이름, 치매, 스마트폰 신제품, 스포츠 경기, 정치인, 가짜뉴스. 단열과 문장으로 연결할 수 있다는 이유만으로 채택하지 마세요.",
            "keep은 키워드 자체가 실용 콘텐츠 수요를 담을 때만 true이며 relevanceScore 55 이상이어야 합니다.",
            "category는 아이소핑크, 열반사단열재, 단열벽지, 기타 중 하나로 분류하세요.",
            "contentAngle은 실제 블로그 제목 방향을 한 문장으로, selectionReason은 선정 이유를 짧게 작성하세요.",
            '반환 형식: {"items":[{"keyword":"","keep":true,"relevanceScore":0,"category":"기타","productGroup":"","contentAngle":"","selectionReason":""}]}',
            JSON.stringify(items),
          ].join("\n"),
        },
      ],
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`OpenAI 후보 선별 ${res.status}`);
  const parsed = JSON.parse(data?.choices?.[0]?.message?.content || "{}");
  const sourceMap = new Map(items.map(item => [ideaKey(item.keyword), item]));
  return (Array.isArray(parsed.items) ? parsed.items : []).map((row: any) => {
    const original = sourceMap.get(ideaKey(row.keyword));
    if (!original) return null;
    const relevanceScore = clampScore(row.relevanceScore);
    if (row.keep !== true || relevanceScore < 55 || !isPotentialContentTopic(original.keyword)) return null;
    const category = ["아이소핑크", "열반사단열재", "단열벽지", "기타"].includes(row.category) ? row.category : ideaCategory(original.keyword);
    return {
      ...original,
      relevanceScore,
      category,
      productGroup: cleanIdeaKeyword(row.productGroup) || ideaProductGroup(original.keyword, category),
      contentAngle: cleanIdeaKeyword(row.contentAngle),
      selectionReason: cleanIdeaKeyword(row.selectionReason),
    };
  }).filter(Boolean).slice(0, 14) as SemanticIdea[];
}

async function saveContentIdeas(slot: string, items: SemanticIdea[], idPrefix = "trend", source = "trend") {
  const rows = items.map(item => {
    const seasonScore = ideaSeasonScore(`${item.keyword} ${item.contentAngle}`);
    const trendScore = Math.max(45, 105 - Number(item.rank || 99) * 4 + Math.max(0, item.sources.length - 1) * 6);
    return {
      id: `${idPrefix}-${kstDateKey(slot)}-${ideaKey(item.keyword)}`,
      keyword: item.keyword,
      source,
      category: item.category,
      product_group: item.productGroup,
      search_volume: Math.max(0, Number(item.searchVolume) || 0),
      competition_score: Math.max(25, Math.min(78, 45 + Number(item.rank || 0))),
      season_score: seasonScore,
      trend_score: clampScore(trendScore),
      ai_score: clampScore(item.relevanceScore * 0.48 + trendScore * 0.34 + seasonScore * 0.18),
      content_angle: item.contentAngle,
      selection_reason: item.selectionReason,
      // 자동 생성 후보도 원문 링크를 저장한다(2026-09-07) — 수동 발굴 추가와 같은 필드.
      source_url: item.sourceUrl || "",
      updated_at: new Date().toISOString(),
    };
  });
  if (!rows.length) return 0;
  const pgListLiteral = (values: string[]) =>
    encodeURIComponent(`(${values.map(v => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")})`);

  const idsFilter = pgListLiteral(rows.map(row => row.id));
  const existing: Array<{ id: string; status: string }> = await supabaseRequest(
    `/rest/v1/${CONTENT_IDEA_TABLE}?select=id,status&id=in.${idsFilter}`,
  ).catch(() => []) || [];
  const existingStatus = new Map(existing.map(row => [row.id, row.status]));

  // 다른 id(다른 소스)로 이미 등록된 같은 키워드는 새로 만들지 않는다 — 예: 실시간(trend)이나
  // 사용자가 직접(manual) 추가해 이미 처리(used/hold 등)한 키워드를, 단열뉴스/급상승(niche)이
  // 나중에 또 발견해서 "새 후보"로 다시 띄우면 사용자가 이미 다룬 키워드가 재등장한다.
  const keywordFilter = pgListLiteral(rows.map(row => row.keyword));
  const existingByKeyword: Array<{ id: string; keyword: string }> = await supabaseRequest(
    `/rest/v1/${CONTENT_IDEA_TABLE}?select=id,keyword&keyword=in.${keywordFilter}`,
  ).catch(() => []) || [];
  const idSet = new Set(rows.map(row => row.id));
  const takenKeywords = new Set(
    existingByKeyword.filter(row => !idSet.has(row.id)).map(row => ideaKey(row.keyword)),
  );

  // 완전삭제(휴지통 비우기)로 content_ideas 행 자체가 사라진 키워드는 rejected 테이블에 남아있다 —
  // "이미 판단해서 버린 키워드"이므로 트렌드/뉴스에 다시 떠도 후보로 다시 띄우지 않는다.
  const rejectedKeyFilter = pgListLiteral(rows.map(row => ideaKey(row.keyword)));
  const rejected: Array<{ keyword_key: string }> = await supabaseRequest(
    `/rest/v1/${CONTENT_IDEA_REJECTED_TABLE}?select=keyword_key&keyword_key=in.${rejectedKeyFilter}`,
  ).catch(() => []) || [];
  const rejectedKeys = new Set(rejected.map(row => row.keyword_key));

  const writableRows = rows
    .filter(row => !takenKeywords.has(ideaKey(row.keyword)))
    .filter(row => !rejectedKeys.has(ideaKey(row.keyword)))
    .filter(row => !existingStatus.has(row.id) || existingStatus.get(row.id) === "candidate")
    .map(row => ({ ...row, status: existingStatus.get(row.id) || "candidate" }));
  if (!writableRows.length) return 0;
  await supabaseRequest(`/rest/v1/${CONTENT_IDEA_TABLE}?on_conflict=id`, {
    method: "POST",
    headers: { "Prefer": "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(writableRows),
  });
  return writableRows.length;
}

async function addContentIdea(body: Record<string, unknown>) {
  const keyword = cleanIdeaKeyword(String(body.keyword || ""));
  if (!keyword) throw new Error("추가할 키워드가 필요합니다.");
  const listType = String(body.listType || body.source || "").trim();
  const fromSearch = listType === "keywordSearch" || listType === "keyword_search" || listType === "search";
  const id = `${fromSearch ? "manual-search" : "manual-trend"}-${ideaKey(keyword)}`;
  const existing = await supabaseRequest(
    `/rest/v1/${CONTENT_IDEA_TABLE}?select=*&id=eq.${encodeURIComponent(id)}&limit=1`,
  ).catch(() => []);
  const searchVolume = Math.max(0, Number(body.searchVolume || body.search_volume || 0));
  const products = Math.max(0, Number(body.products || 0));
  const requestedCompetition = Number(body.competitionScore || body.competition_score || 0);
  const sourceUrl = String(body.sourceUrl || body.source_url || body.link || "").trim();
  if (Array.isArray(existing) && existing[0]) {
    const patch: Record<string, unknown> = {
      source: fromSearch ? "keyword_search" : "trend_manual",
      selection_reason: fromSearch
        ? "키워드 분석에서 저장한 발굴 키워드입니다."
        : "트렌드 분석에서 직접 선택한 영감 키워드입니다.",
      updated_at: new Date().toISOString(),
    };
    if (searchVolume > 0) patch.search_volume = searchVolume;
    if (requestedCompetition > 0) patch.competition_score = clampScore(requestedCompetition);
    if (sourceUrl) patch.source_url = sourceUrl;
    const updated = await supabaseRequest(`/rest/v1/${CONTENT_IDEA_TABLE}?id=eq.${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Prefer": "return=representation" },
      body: JSON.stringify(patch),
    }).catch(() => existing);
    return { ok: true, alreadyExists: true, item: Array.isArray(updated) ? updated[0] : { ...existing[0], ...patch } };
  }

  const rank = Math.max(1, Number(body.rank || 99));
  const category = ideaCategory(keyword);
  const seasonScore = ideaSeasonScore(keyword);
  const trendScore = clampScore(Math.max(45, 105 - rank * 4));
  const competitionScore = requestedCompetition > 0
    ? clampScore(requestedCompetition)
    : Math.max(25, Math.min(78, 45 + rank));
  const row = {
    id,
    keyword,
    source: fromSearch ? "keyword_search" : "trend_manual",
    category,
    product_group: ideaProductGroup(keyword, category),
    search_volume: searchVolume,
    competition_score: competitionScore,
    season_score: seasonScore,
    trend_score: trendScore,
    ai_score: clampScore(trendScore * 0.5 + seasonScore * 0.3 + Math.min(20, searchVolume / 1000) - Math.min(10, products / 100000)),
    content_angle: `${keyword} 이슈를 생활 속 단열·열차단·습기 관리 관점에서 검토`,
    source_url: sourceUrl,
    selection_reason: fromSearch
      ? "키워드 분석에서 저장한 발굴 키워드입니다."
      : "트렌드 분석에서 직접 선택한 영감 키워드입니다.",
    status: "candidate",
    updated_at: new Date().toISOString(),
  };
  const saved = await supabaseRequest(`/rest/v1/${CONTENT_IDEA_TABLE}`, {
    method: "POST",
    headers: { "Prefer": "return=representation" },
    body: JSON.stringify([row]),
  });
  return { ok: true, alreadyExists: false, item: Array.isArray(saved) ? saved[0] : row };
}

async function deleteContentIdea(idRaw: unknown) {
  const id = String(idRaw || "").trim();
  if (!id) throw new Error("삭제할 발굴 키워드 ID가 필요합니다.");
  await supabaseRequest(`/rest/v1/${CONTENT_DRAFT_TABLE}?idea_id=eq.${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "Prefer": "return=minimal" },
  }).catch(() => null);
  await supabaseRequest(`/rest/v1/${CONTENT_IDEA_TABLE}?id=eq.${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "Prefer": "return=minimal" },
  });
  return { ok: true, id };
}

/* 휴지통(deleted_at 있는 항목) 전체를 한 번에 완전삭제 — 그냥 지우기만 하면 "이미 판단해서
   버린 키워드"라는 기록이 사라져 나중에 같은 키워드가 다시 추천된다. 지우기 전에 키워드 텍스트를
   rejected 테이블에 먼저 남겨서, saveContentIdeas가 앞으로 이 키워드를 걸러내게 한다. */
async function purgeDeletedContentIdeas() {
  const trashed: Array<{ id: string; keyword: string }> = await supabaseRequest(
    `/rest/v1/${CONTENT_IDEA_TABLE}?select=id,keyword&deleted_at=not.is.null`,
  ) || [];
  if (!trashed.length) return { ok: true, purged: 0 };

  const rejectedRows = new Map<string, { keyword_key: string; keyword: string }>();
  trashed.forEach((row) => {
    const key = ideaKey(row.keyword);
    if (key && !rejectedRows.has(key)) rejectedRows.set(key, { keyword_key: key, keyword: row.keyword });
  });
  if (rejectedRows.size) {
    await supabaseRequest(`/rest/v1/${CONTENT_IDEA_REJECTED_TABLE}?on_conflict=keyword_key`, {
      method: "POST",
      headers: { "Prefer": "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify([...rejectedRows.values()]),
    });
  }

  const idsFilter = encodeURIComponent(`(${trashed.map((row) => `"${row.id.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")})`);
  await supabaseRequest(`/rest/v1/${CONTENT_DRAFT_TABLE}?idea_id=in.${idsFilter}`, {
    method: "DELETE",
    headers: { "Prefer": "return=minimal" },
  }).catch(() => null);
  await supabaseRequest(`/rest/v1/${CONTENT_IDEA_TABLE}?deleted_at=not.is.null`, {
    method: "DELETE",
    headers: { "Prefer": "return=minimal" },
  });
  return { ok: true, purged: trashed.length };
}

async function deleteContentDraftsOnly(idsRaw: unknown) {
  const ids = (Array.isArray(idsRaw) ? idsRaw : [idsRaw])
    .map(id => String(id || "").trim())
    .filter(Boolean);
  if (!ids.length) throw new Error("삭제할 초안의 발굴 키워드 ID가 필요합니다.");
  const idsFilter = encodeURIComponent(`(${ids.map(id => `"${id.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")})`);
  const deleted = await supabaseRequest(`/rest/v1/${CONTENT_DRAFT_TABLE}?idea_id=in.${idsFilter}`, {
    method: "DELETE",
    headers: { "Prefer": "return=representation" },
  }).catch(() => []);
  await supabaseRequest(`/rest/v1/${CONTENT_IDEA_TABLE}?id=in.${idsFilter}`, {
    method: "PATCH",
    headers: { "Prefer": "return=minimal" },
    body: JSON.stringify({ status: "candidate", updated_at: new Date().toISOString() }),
  }).catch(() => null);
  return { ok: true, ids, deleted: Array.isArray(deleted) ? deleted.length : 0 };
}

async function deleteContentDraftsByRowId(idsRaw: unknown) {
  const ids = (Array.isArray(idsRaw) ? idsRaw : [idsRaw])
    .map(id => Number(id))
    .filter(id => Number.isFinite(id) && id > 0);
  if (!ids.length) throw new Error("삭제할 초안 행 ID가 필요합니다.");
  const idsFilter = encodeURIComponent(`(${ids.join(",")})`);
  const deleted = await supabaseRequest(`/rest/v1/${CONTENT_DRAFT_TABLE}?id=in.${idsFilter}`, {
    method: "DELETE",
    headers: { "Prefer": "return=representation" },
  }).catch(() => []);
  return { ok: true, ids, deleted: Array.isArray(deleted) ? deleted.length : 0 };
}

function parseStoredSources(value: string) {
  const text = String(value || "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    } catch (_) { /* 기존 문자열 형식으로 처리 */ }
  }
  return text.split(",").map(item => item.trim()).filter(Boolean);
}

function fillFromPrevious(
  items: Array<{ rank: number; keyword: string; sources: string[]; link?: string }>,
  previous: Array<{ rank: number; keyword: string; sources: string; link_url?: string }>,
  limit = 20,
) {
  const result = [...items];
  const used = new Set(result.map(item => item.keyword.replace(/[^0-9a-z가-힣]/gi, "").toLowerCase()));
  for (const row of previous) {
    if (result.length >= limit) break;
    const key = row.keyword.replace(/[^0-9a-z가-힣]/gi, "").toLowerCase();
    if (!key || used.has(key)) continue;
    used.add(key);
    result.push({
      rank: result.length + 1,
      keyword: row.keyword,
      sources: [...parseStoredSources(row.sources), "직전 자료"],
      link: row.link_url || "",
    });
  }
  return result.map((item, index) => ({ ...item, rank: index + 1 }));
}

function withDelta(
  items: { rank: number; keyword: string; sources?: string[] }[],
  prev: Array<{ rank: number; keyword: string }>,
) {
  const prevMap = new Map(prev.map(row => [row.keyword.replace(/\s+/g, ""), row.rank]));
  return items.map(item => {
    const prevRank = prevMap.get(item.keyword.replace(/\s+/g, ""));
    return {
      ...item,
      change: prevRank == null ? "new" : prevRank > item.rank ? "up" : prevRank < item.rank ? "down" : "same",
      delta: prevRank == null ? null : prevRank - item.rank,
    };
  });
}

async function collectRealtime() {
  const results = await Promise.allSettled([fetchSignal(), fetchNate(), fetchGoogleTrends()]);
  const signal = results[0].status === "fulfilled" ? results[0].value : [];
  const nate = results[1].status === "fulfilled" ? results[1].value : [];
  const google = results[2].status === "fulfilled" ? results[2].value : [];
  const failed = ["시그널", "네이트", "구글"].filter((_, i) => results[i].status === "rejected");
  if (!signal.length && !nate.length && !google.length) throw new Error("실시간 소스 모두 실패: " + failed.join(", "));

  const slot = kstSlot();
  const slotsBefore = await readSlots().catch(() => [] as string[]);
  const previousSlot = slotsBefore.find(item => item < slot) || "";
  const previousRealtime = previousSlot
    ? await readSnapshot(previousSlot, "realtime").catch(() => [])
    : [];

  const googleItems = google
    .filter(item => !isSportsFixturePattern(item.keyword) && !isForeignScriptNoise(item.keyword))
    .map(item => ({
      rank: item.rank,
      keyword: item.keyword,
      trafficValue: item.trafficValue,
      link: item.newsUrl || "",
    }));

  const mergedBase = mergeRealtime([
    { name: "시그널", items: signal },
    { name: "네이트", items: nate },
    { name: "구글", items: googleItems },
  ]);
  const merged = fillFromPrevious(mergedBase, previousRealtime);

  // 스냅샷 저장 + 직전 슬롯과 비교해 변동 계산
  let realtimeOut = merged.map(item => ({ ...item, change: "same", delta: null as number | null }));
  let slots: string[] = [];
  try {
    await saveSnapshot(slot, "realtime", merged);
    await saveTrendArchive(slot, "realtime", merged);
    await cleanupRealtimeSnapshots();
    const ideaPool = contentIdeaPool(merged, google);
    const semanticIdeas = await selectSemanticIdeas(ideaPool).catch(() => fallbackSemanticIdeas(ideaPool));
    await saveContentIdeas(slot, semanticIdeas);
    slots = await readSlots();
    const prevSlot = slots.find(s => s < slot);
    if (prevSlot) {
      realtimeOut = withDelta(merged, await readSnapshot(prevSlot, "realtime"));
    }
  } catch (_) { /* 스냅샷 실패 시 변동 없이 현재 순위만 반환 */ }

  return {
    slot,
    slots,
    capturedAt: new Date().toISOString(),
    realtime: realtimeOut,
    sourceNote: failed.length ? `${failed.join("·")} 소스 응답 없음` : "",
  };
}

type StoredTrendRow = {
  id?: string;
  slot?: string;
  rank: number;
  keyword: string;
  sources: string;
  link_url?: string;
  captured_at?: string;
};

// 구글 전용 탭으로 저장했던 과거 행도 실시간 통합 기록과 함께 보여준다. 같은 시점의 같은
// 키워드는 한 행으로 합치고, 여러 수집처에 동시에 오른 이슈를 우선 배치한다.
function combineStoredTrendRows(realtimeRows: StoredTrendRow[], googleRows: StoredTrendRow[]) {
  type CombinedStoredTrend = {
    id?: string;
    slot: string;
    keyword: string;
    score: number;
    best: number;
    sources: string[];
    link: string;
    capturedAt?: string;
  };
  const map = new Map<string, CombinedStoredTrend>();
  [...realtimeRows, ...googleRows].forEach(row => {
    const keyword = String(row.keyword || "").trim();
    const normalized = normalizeMergeKey(keyword);
    const key = `${row.slot || ""}|${normalized}`;
    if (!keyword || !normalized) return;
    if (!map.has(key)) {
      map.set(key, {
        id: row.id,
        slot: row.slot || "",
        keyword,
        score: 0,
        best: 99,
        sources: [],
        link: row.link_url || "",
        capturedAt: row.captured_at,
      });
    }
    const item = map.get(key)!;
    const rowSources = parseStoredSources(row.sources);
    item.score += Math.max(21 - Number(row.rank || 99), 1);
    item.best = Math.min(item.best, Number(row.rank || 99));
    rowSources.forEach(source => { if (!item.sources.includes(source)) item.sources.push(source); });
    if (!item.link && row.link_url) item.link = row.link_url;
  });

  const groups = new Map<string, CombinedStoredTrend[]>();
  map.forEach(item => {
    if (!groups.has(item.slot)) groups.set(item.slot, []);
    groups.get(item.slot)!.push(item);
  });
  return [...groups.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .flatMap(([, rows]) => rows
      .sort((a, b) => {
        const sourceCount = (sources: string[]) => ["시그널", "네이트", "구글"].filter(source => sources.includes(source)).length;
        const aScore = a.score + Math.max(0, sourceCount(a.sources) - 1) * 18;
        const bScore = b.score + Math.max(0, sourceCount(b.sources) - 1) * 18;
        return bScore - aScore || a.best - b.best;
      })
      .map((item, index) => ({
        id: item.id,
        rank: index + 1,
        originalRank: item.best,
        keyword: item.keyword,
        sources: item.sources,
        link: item.link,
        slot: item.slot,
        capturedAt: item.capturedAt,
        change: "same",
        delta: null,
      })))
    .map((item, index) => ({ ...item, rank: index + 1 }));
}

async function handleRealtime() {
  const slots = await readSlots();
  const slot = slots[0] || "";
  const realtimeRows = await readTrendArchive("realtime").catch(() => []);
  const googleRows = await readTrendArchive("google").catch(() => []);
  if (!slot && !realtimeRows.length && !googleRows.length) return { slot: "", slots: [], capturedAt: null, realtime: [], sourceNote: "저장된 실시간 자료 없음" };
  return {
    slot,
    slots,
    capturedAt: realtimeRows[0]?.captured_at || googleRows[0]?.captured_at || null,
    realtime: combineStoredTrendRows(realtimeRows, googleRows),
    sourceNote: "누적 저장 데이터",
    archive: true,
  };
}

async function handleRealtimeAt(slotRaw: string) {
  const slot = String(slotRaw || "");
  if (!slot) throw new Error("slot이 필요합니다.");
  const slots = await readSlots();
  const prevSlot = slots.find(s => s < slot);
  const realtimeRows = await readSnapshot(slot, "realtime");
  const googleRows = await readSnapshot(slot, "google");
  const currentRows = combineStoredTrendRows(
    realtimeRows.map(row => ({ ...row, slot })),
    googleRows.map(row => ({ ...row, slot })),
  );
  const previousRows = prevSlot
    ? combineStoredTrendRows(
      (await readSnapshot(prevSlot, "realtime")).map(row => ({ ...row, slot: prevSlot })),
      (await readSnapshot(prevSlot, "google")).map(row => ({ ...row, slot: prevSlot })),
    )
    : [];
  return {
    slot,
    slots,
    capturedAt: realtimeRows[0]?.captured_at || googleRows[0]?.captured_at || null,
    realtime: withDelta(currentRows, previousRows),
    sourceNote: "",
  };
}

/* ───────── 단열 관련 이슈 TOP 20 (네이버 뉴스 검색 API) ─────────
   단열 시드어로 최근 뉴스를 수집해, 같은 이슈를 다룬 기사끼리 묶고
   기사 수 × 최신성으로 순위를 매긴다. 공식 API라 안정적. */

const NICHE_BASE_SEEDS = [
  "단열재", "단열 시공", "아이소핑크", "우레탄폼", "열반사단열재",
  "준불연 단열재", "결로", "벽 곰팡이", "리모델링 단열",
  // 불연/난연 성능·인증 이슈 — 사용자 지정(2026-09-07, "불연재라고 시험 면제했는데... 화재안전
  // 구멍" 기사가 준불연/불연 단열재를 취급하는데도 안 잡혔던 사례로 발견). 준불연 단열재 하나만
  // 시드로는 "불연재" 자체를 다루는 인증·시험 관련 기사가 검색에 안 걸린다.
  "불연재", "샌드위치패널 화재", "건축자재 방염",
  // 자사·경쟁사 블로그 91/439건 실제 제목으로 검증(2026-09-07) — 글라스울/미네랄울은
  // rank-tracker.html의 "불연열반사" 카테고리에 이미 정식 제품군인데 여기 시드엔 빠져있었다.
  "글라스울", "은박단열재",
  // 정책/규제 — 신축·리모델링 규제가 바뀌면 수요에 바로 영향을 주는데 지금은 제로에너지/패시브
  // 정도만 있어서 촘촘하지 않았다(2026-09-07 사용자 지정).
  "그린리모델링", "제로에너지건축물 인증", "건축물 에너지효율등급",
  // 원자재/공급망 — 자사 글에도 "단열재 수급 불안정" 언급이 있었을 만큼 원가에 민감한 이슈인데
  // 지금 시드엔 이 각도가 전혀 없었다.
  "단열재 원자재 가격", "폴리스티렌 가격",
  // 전문용어 말고 실생활에서 쓰는 말도 필요하다는 지적(2026-09-07) — 뽁뽁이/문풍지/웃풍은
  // domainPattern에도 추가, 베란다는 검색 시드로만.
  "베란다 단열",
  // 외벽 단열재/마감재 탈락·붕괴 사고 — "단열재"란 검색어로는 이런 사고 기사가 애초에
  // 검색에 안 걸릴 수 있어서(제목 필터만 고쳐선 안 되고, 검색 자체가 이 기사를 가져와야 함)
  // 시드로 직접 추가한다(2026-09-07, "포천 빌라 외벽 대규모 붕괴" 사례로 발견).
  "외벽 붕괴", "외벽 마감재 탈락",
  // 건축현장 사고·건축물 화재까지 확장(2026-09-07 사용자 지정).
  "건축현장 사고", "건설현장 사고", "건축물 화재", "공장 화재",
];
const NICHE_SUMMER_SEEDS = ["폭염 냉방비", "에어컨 실외기", "제습기 장마", "창문 열차단", "차량 햇빛 차단", "단열필름"];
const NICHE_WINTER_SEEDS = ["난방비 절약", "창문 외풍", "결로 방지", "보일러", "단열벽지", "바닥 단열"];

function nicheSeeds() {
  const month = new Date(Date.now() + 9 * 3600 * 1000).getUTCMonth() + 1;
  const seasonal = [5, 6, 7, 8, 9].includes(month) ? NICHE_SUMMER_SEEDS
    : [11, 12, 1, 2].includes(month) ? NICHE_WINTER_SEEDS
    : ["결로 방지", "냉난방비", "창문 단열", "셀프 인테리어", "단열필름", "제습기"];
  return [...new Set([...NICHE_BASE_SEEDS, ...seasonal])];
}

function stripTags(s: string) {
  return String(s || "").replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").trim();
}

function titleTokens(title: string) {
  return new Set(
    title.replace(/[^\w가-힣\s]/g, " ").split(/\s+/).filter(t => t.length >= 2),
  );
}

async function fetchNicheNews(seed: string, sort: "date" | "sim") {
  const clientId = Deno.env.get("NAVER_CLIENT_ID") || "";
  const clientSecret = Deno.env.get("NAVER_CLIENT_SECRET") || "";
  if (!clientId || !clientSecret) throw new Error("NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 시크릿이 필요합니다.");
  const res = await fetch(
    `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(seed)}&display=100&sort=${sort}`,
    {
      headers: { "X-Naver-Client-Id": clientId, "X-Naver-Client-Secret": clientSecret },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) throw new Error(`뉴스 API ${res.status}`);
  const data = await res.json();
  return (data.items || []).map((item: { title: string; description: string; link: string; originallink: string; pubDate: string }) => ({
    title: stripTags(item.title),
    description: stripTags(item.description),
    link: item.link || item.originallink || "",
    source: (() => {
      try { return new URL(item.originallink || item.link || "").hostname.replace(/^www\./, ""); } catch (_) { return ""; }
    })(),
    pubDate: new Date(item.pubDate).getTime() || 0,
    seed, sort,
  }));
}

// 네이버 뉴스검색에 안 잡히는 업계 전문지(칸(KHARN) 등 냉난방공조·건축 전문지 — 네이버 뉴스제휴사가
// 아니라 openapi로는 절대 안 잡힘, 2026-08-26 확인)를 보완하려고 구글 뉴스의 비공식 공개 RSS 검색을
// 쓴다(news.google.com/rss/search — API 키 불필요). site:도메인으로 그 매체 안에서만 검색해서,
// 네이버가 이미 잘 주는 일반 언론사 기사와 안 겹치게 한다. 전문지가 더 생기면 이 배열만 늘리면 된다.
const NICHE_GOOGLE_NEWS_SITES = [
  "kharn.kr",         // 칸 — 냉난방공조·신재생·녹색건축 전문지
  "fpn119.co.kr",     // 소방방재신문 — 화재·불연/준불연 관련
  "energydaily.co.kr", // 에너지데일리
  "energy-news.co.kr", // 에너지신문
  "ekn.kr",           // 에너지경제신문
];

async function fetchNicheNewsGoogle(seed: string, site: string) {
  const q = `${seed} site:${site}`;
  const res = await fetch(
    `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ko&gl=KR&ceid=KR:ko`,
    { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10_000) },
  );
  if (!res.ok) throw new Error(`구글뉴스 RSS ${res.status}`);
  const xml = await res.text();
  const items: Array<{ title: string; description: string; link: string; source: string; pubDate: number; seed: string; sort: string }> = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(xml))) {
    const block = m[1];
    const rawTitle = stripTags((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
    const link = (block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "";
    const pubDateRaw = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "";
    const sourceUrlAttr = (block.match(/<source url="([^"]*)"/) || [])[1] || "";
    const sourceName = stripTags((block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || "");
    // 구글 뉴스 제목은 "실제 제목 - 언론사명" 형태로 접미사가 붙어 나온다 — 그 접미사만 정확히 제거.
    const title = sourceName && rawTitle.endsWith(` - ${sourceName}`)
      ? rawTitle.slice(0, -(sourceName.length + 3)).trim()
      : rawTitle;
    const source = (() => {
      try { return new URL(sourceUrlAttr).hostname.replace(/^www\./, ""); } catch (_) { return site; }
    })();
    if (!title || !link) continue;
    items.push({ title, description: "", link, source, pubDate: new Date(pubDateRaw).getTime() || 0, seed, sort: "google" });
  }
  return items;
}

async function collectNicheTrendData() {
  const seeds = nicheSeeds();
  const requests: Promise<Array<{ title: string; description: string; link: string; source: string; pubDate: number; seed: string; sort: string }>>[] = [
    ...seeds.flatMap(seed => [fetchNicheNews(seed, "date"), fetchNicheNews(seed, "sim")]),
    ...NICHE_GOOGLE_NEWS_SITES.flatMap(site => seeds.map(seed => fetchNicheNewsGoogle(seed, site))),
  ];
  const results = await Promise.allSettled(requests);
  const articles: Array<{ title: string; description: string; link: string; source: string; pubDate: number; seed: string; sort: string }> = [];
  results.forEach(result => {
    if (result.status === "fulfilled") articles.push(...result.value);
  });
  if (!articles.length) throw new Error("뉴스 조회 실패 (NAVER_CLIENT_ID 시크릿 확인)");

  // 최근 30일 기사만, 최신순
  const monthAgo = Date.now() - 30 * 86400000;
  // 불연/난연/방염/내화/샌드위치패널/복합자재/심재 — 화재안전 인증·시험 관련 기사(2026-09-07
  // 사용자 지정). 기존엔 "준불연"만 있어서 "불연재" 자체를 다루는 기사(예: 불연재 시험 면제
  // 특혜 의혹, 화재안전 부실 인증)가 제목 필터에서 전부 걸러졌었다.
  // 글라스울/미네랄울/은박/페놀폼과 열전도율·열관류율·열저항(스펙만 다루고 "단열" 단어가 아예
  // 없는 기사, 예: 자사 글 "각 재료별 열전도율") — 자사·경쟁사 블로그 실제 제목 530건으로
  // 검증해서 추가(2026-09-07). 그린리모델링/에너지효율등급/폴리스티렌(정책·원자재)과
  // 뽁뽁이/문풍지/웃풍(전문용어 아닌 실생활 용어)도 같이 추가.
  // 드라이비트(외단열마감공법) — 외벽 마감재/단열재 탈락·붕괴 사고 기사에 실제로 자주 쓰이는
  // 특정 용어(2026-09-07, 자사 블로그 "드라이비트의 진실" 글로 이미 다뤘던 용어).
  // 외벽 — 붕괴/탈락 사고 기사의 관련성 점수(relevanceHits)에도 잡히도록 domainPattern에도
  // 추가한다(2026-09-07). 전에 facadeFailurePattern만 있어서 제목 필터는 통과해도, 이슈
  // 점수 계산의 "관련성" 항목에서 이 단어를 못 알아봐 점수가 낮게 나오고 있었다(단독보도라
  // 보도량·언론사 다양성 점수도 낮아서 상위 20위 밖으로 밀림).
  const domainPattern = /단열|결로|곰팡이|방수|냉방|난방|폭염|열대야|장마|제습|습기|에어컨|실외기|창문|창호|샷시|햇빛|열차단|외풍|보일러|리모델링|집수리|에너지효율|에너지 효율|녹색건축|제로에너지|패시브|우레탄|아이소핑크|스티로폼|준불연|PF보드|단열필름|불연|난연|방염|내화|샌드위치패널|복합자재|심재|글라스울|미네랄울|은박|페놀폼|열전도율|열관류율|열저항|그린리모델링|에너지효율등급|폴리스티렌|뽁뽁이|문풍지|웃풍|드라이비트|외벽/i;
  const noisePattern = /선거|증시|코인|야구|축구|연예|콘서트|게임|드라마|영화|부고|인사 이동|보험 손해율|치과용|진료|건강보험/i;
  const physicalCondensationPattern = /창문|유리|벽|천장|주택|건물|건축|아파트|습기|곰팡이|단열|창호|겨울|하자|시공|방지|제습/i;
  // 건축물 사고 전반 — 외벽 붕괴/탈락/낙하, 건축·건설·공사 현장 사고, 건축물·공장·주택·아파트·
  // 빌라·상가 화재. 사고 기사는 "단열재"란 말 없이 사고 용어만 쓰는 경우가 많아 domainPattern을
  // 못 통과했다(2026-09-07, "포천 빌라 외벽 대규모 붕괴" 사례로 발견 후 사용자 지정으로 건축
  // 현장사고·건축물 화재까지 확장). "단열" 단어가 없어도 이 조합이면 통과시킨다.
  const constructionAccidentPattern =
    /외벽.{0,10}(붕괴|탈락|낙하)|(붕괴|탈락|낙하).{0,10}외벽|(건축|건설|공사)\s?현장.{0,10}사고|사고.{0,10}(건축|건설|공사)\s?현장|(건축물|건물|공장|주택|아파트|빌라|상가).{0,10}화재|화재.{0,10}(건축물|건물|공장|주택|아파트|빌라|상가)/;
  const isRelevantTitle = (title: string) => {
    if (!title || noisePattern.test(title)) return false;
    if (constructionAccidentPattern.test(title)) return true;
    if (!domainPattern.test(title)) return false;
    if (/결로/.test(title) && !physicalCondensationPattern.test(title)) return false;
    return true;
  };
  const seen = new Set<string>();
  const recent = articles
    .filter(a => a.pubDate >= monthAgo && isRelevantTitle(a.title))
    .filter(a => {
      const key = (a.link || a.title).replace(/[?#].*$/, "").replace(/[^0-9a-z가-힣]/gi, "").toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.pubDate - a.pubDate);

  // 제목 토큰이 3개 이상 겹치면 같은 이슈로 묶기 (탐욕적 클러스터링)
  type Cluster = {
    title: string; link: string; pubDate: number; count: number; seeds: Set<string>;
    sources: Set<string>; tokens: Set<string>; relevanceHits: number; sourceName: string;
  };
  const clusters: Cluster[] = [];
  recent.forEach(article => {
    const tokens = titleTokens(article.title);
    const found = clusters.find(cluster => {
      let overlap = 0;
      tokens.forEach(t => { if (cluster.tokens.has(t)) overlap++; });
      const denominator = Math.max(1, Math.min(tokens.size, cluster.tokens.size));
      return overlap >= 2 && overlap / denominator >= 0.5;
    });
    if (found) {
      found.count += 1;
      found.seeds.add(article.seed);
      if (article.source) found.sources.add(article.source);
      tokens.forEach(t => found.tokens.add(t));
      if (article.pubDate > found.pubDate) {
        found.pubDate = article.pubDate;
      }
    } else {
      clusters.push({
        title: article.title, link: article.link, pubDate: article.pubDate,
        count: 1, seeds: new Set([article.seed]), sources: new Set(article.source ? [article.source] : []), tokens,
        // 대표 링크(title/link)를 준 기사와 같은 기사의 언론사명 — 목록에 "어디 기사인지" 표시용.
        sourceName: article.source || "",
        relevanceHits: [...titleTokens(article.title)].filter(token => domainPattern.test(token)).length,
      });
    }
  });

  // 관련성·최신성·보도량·언론사 다양성을 합산한 이슈 점수
  const now = Date.now();
  const scored = clusters.map(cluster => {
    const ageHours = (now - cluster.pubDate) / 3600000;
    const relevance = Math.min(35, 15 + cluster.relevanceHits * 5 + cluster.seeds.size * 3);
    const recency = ageHours <= 6 ? 25 : ageHours <= 24 ? 20 : ageHours <= 72 ? 12
      : ageHours <= 168 ? 7 : ageHours <= 336 ? 4 : 1;
    const coverage = Math.min(20, cluster.count * 4);
    const diversity = Math.min(15, cluster.sources.size * 4);
    const score = relevance + recency + coverage + diversity + Math.min(5, cluster.seeds.size);
    return { ...cluster, score };
  }).sort((a, b) => b.score - a.score || b.pubDate - a.pubDate);

  const fmtAge = (t: number) => {
    const h = Math.floor((now - t) / 3600000);
    if (h < 1) return "방금";
    if (h < 24) return `${h}시간 전`;
    return `${Math.floor(h / 24)}일 전`;
  };

  return {
    date: "네이버 뉴스 · 최근 30일",
    niche: scored.slice(0, 20).map((cluster, i) => ({
      rank: i + 1,
      keyword: cluster.title,
      link: cluster.link,
      query: [...cluster.seeds][0],
      press: cluster.sourceName,
      sources: [
        `이슈 ${cluster.score}점`, `기사 ${cluster.count}건`, `언론사 ${cluster.sources.size}곳`,
        fmtAge(cluster.pubDate), [...cluster.seeds].slice(0, 2).join("·"),
      ],
      change: "same",
      delta: null,
    })),
  };
}

/* ───────── 단열 검색량 급증 감지 (데이터랩 검색어트렌드 API, 공식) ─────────
   단열 키워드 풀의 최근 30일 일별 검색 추이를 받아,
   "평소(직전 3주 평균) 대비 최근 이틀"의 배율로 급증을 감지한다.
   → 사람들이 실제로 검색하기 시작한 단열 주제를 포착 */

const SPIKE_KEYWORDS = [
  "단열재", "단열", "아이소핑크", "스티로폼", "우레탄폼", "압출법단열재", "열반사단열재", "그라스울",
  "단열벽지", "단열필름", "단열페인트", "단열시공", "샌드위치패널", "준불연", "PF보드",
  "문풍지", "뽁뽁이", "방풍비닐", "외풍차단", "창문단열", "샷시교체", "창호",
  "결로", "결로방지", "곰팡이제거", "방습제", "제습기", "벽지곰팡이",
  "방음재", "흡음재", "난방비절약", "보일러교체", "온수매트", "전기장판",
  "코킹", "옥상방수", "리모델링", "셀프인테리어", "단열도어",
  "냉방비", "전기요금", "에어컨전기세", "에어컨실외기", "실외기커버", "실외기차광막",
  "폭염", "열대야", "장마", "습도", "제습기전기세", "창문햇빛차단", "차량햇빛가리개",
  "썬쉐이드", "차박단열", "은박단열재", "온도리", "미네랄울", "경질우레탄보드",
];

async function fetchDatalabTrend(keywords: string[], startDate: string, endDate: string, timeUnit: "date" | "week" = "date") {
  const clientId = Deno.env.get("NAVER_CLIENT_ID") || "";
  const clientSecret = Deno.env.get("NAVER_CLIENT_SECRET") || "";
  if (!clientId || !clientSecret) throw new Error("NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 시크릿이 필요합니다.");
  const res = await fetch("https://openapi.naver.com/v1/datalab/search", {
    method: "POST",
    signal: AbortSignal.timeout(12_000),
    headers: {
      "Content-Type": "application/json",
      "X-Naver-Client-Id": clientId,
      "X-Naver-Client-Secret": clientSecret,
    },
    body: JSON.stringify({
      startDate, endDate, timeUnit,
      keywordGroups: keywords.map(k => ({ groupName: k, keywords: [k] })),
    }),
  });
  if (!res.ok) throw new Error(`데이터랩 검색어트렌드 ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const data = await res.json();
  return (data.results || []) as Array<{ title: string; data: Array<{ period: string; ratio: number }> }>;
}

// "단열급상승" — 원래는 "어제·그제 대비 오늘 튀었나"였는데, 단열재는 유행을 타는 카테고리가
// 아니라 이 방식으로는 진짜 급상승이 하루 1~3개도 안 나오고, 원래 검색량이 큰 키워드가 계속
// 상위를 차지했다(2026-09-07). 사용자가 이 기능을 만든 목적("이슈/날짜에 반응하는 키워드로
// 콘텐츠 방향 잡기")을 다시 보면, "이슈"는 단열뉴스가 담당하고 "날짜(계절)"는 원래 이 기능이
// 담당해야 하는데 단기 비교만 해서 그 역할을 못 하고 있었다. "작년 이맘때도 이 키워드가
// 오르기 시작했나"를 보는 계절 예보형으로 바꾼다 — 매년 반복되는 패턴이라 콘텐츠를 미리
// 준비할 수 있는 선행지표가 된다.
async function collectNicheSpikeData() {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  const end = new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - 86400000); // 어제
  // 작년 같은 시기(52주 전) 앞뒤로 4주씩 볼 여유를 두고 420일치를 주간 단위로 받는다.
  const start = new Date(end.getTime() - 419 * 86400000);
  const startDate = fmtDate(start);
  const endDate = fmtDate(end);

  // 데이터랩은 요청당 키워드 그룹 5개 제한 → 5개씩 배치 병렬 호출
  const batches: string[][] = [];
  for (let i = 0; i < SPIKE_KEYWORDS.length; i += 5) batches.push(SPIKE_KEYWORDS.slice(i, i + 5));
  const series: Array<{ title: string; data: Array<{ period: string; ratio: number }> }> = [];
  let failCount = 0;
  // 네이버 API의 순간 호출 제한과 전체 대기 시간을 함께 제어한다.
  for (let i = 0; i < batches.length; i += 4) {
    const settled = await Promise.allSettled(
      batches.slice(i, i + 4).map(batch => fetchDatalabTrend(batch, startDate, endDate, "week")),
    );
    settled.forEach(result => {
      if (result.status === "fulfilled") series.push(...result.value);
      else failCount++;
    });
  }
  if (!series.length) {
    throw new Error("검색어트렌드 조회 실패 — 네이버 애플리케이션에 '데이터랩(검색어트렌드)' API가 등록되어 있는지 확인해 주세요.");
  }

  const average = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;

  const candidates = series.map(s => {
    // API가 요청 구간을 주 단위로 시간순 정렬해서 돌려준다고 신뢰하고 끝에서부터 센다(일간
    // 30일 버전과 동일한 방식) — 52주(작년 같은 주) 위치는 배열 길이 기준으로 역산한다.
    const points = s.data.map(d => d.ratio);
    const thisYearRecent = average(points.slice(-2));       // 최근 2주
    const thisYearPrior = average(points.slice(-6, -2));    // 그 앞 4주
    const thisYearRise = thisYearRecent / Math.max(thisYearPrior, 1);

    const lastYearIdx = points.length - 1 - 52;
    let seasonalRise = 0;
    let lastYearAt = 0;
    let lastYearPrior = 0;
    if (lastYearIdx - 4 >= 0) {
      lastYearAt = average(points.slice(lastYearIdx, lastYearIdx + 2));
      lastYearPrior = average(points.slice(lastYearIdx - 4, lastYearIdx));
      seasonalRise = lastYearAt / Math.max(lastYearPrior, 1);
    }

    return {
      keyword: s.title,
      seasonalRise: Math.round(seasonalRise * 100) / 100,
      thisYearRise: Math.round(thisYearRise * 100) / 100,
      thisYearRecent: Math.round(thisYearRecent),
      lastYearAt: Math.round(lastYearAt),
      lastYearPrior: Math.round(lastYearPrior),
    };
  })
  // 작년 이맘때 최소 20% 이상 상승 구간에 들어섰던 키워드만 "다가오는 시즌" 후보로 본다.
  .filter(item => item.seasonalRise >= 1.2)
  .sort((a, b) => b.seasonalRise - a.seasonalRise || b.thisYearRise - a.thisYearRise)
  .slice(0, 30);

  // 검색량 검증은 후보 30개에만 수행해 응답 시간을 줄인다.
  const volumeMap = await fetchSearchVolumeBatch(candidates.map(item => item.keyword));
  const items = candidates
    .map(item => ({ ...item, volume: volumeMap.has(item.keyword) ? volumeMap.get(item.keyword)! : null }))
    .filter(item => item.volume == null || item.volume >= 10)
    .sort((a, b) => b.seasonalRise - a.seasonalRise || b.thisYearRise - a.thisYearRise);

  return {
    date: `${endDate} 기준 · 작년 같은 시기 검색 패턴으로 다가올 시즌 예측`,
    failNote: failCount ? `${failCount}개 배치 조회 실패` : "",
    niche: items.slice(0, 20).map((item, i) => ({
      rank: i + 1,
      keyword: item.keyword,
      spike: item.seasonalRise,
      volume: item.volume,
      query: item.keyword,
      sources: [
        `작년 이맘때 ${Math.round((item.seasonalRise - 1) * 100)}% 상승 시작`,
        item.thisYearRise >= 1.15 ? "올해도 이미 시작됨" : "올해는 아직 시작 전(예상)",
        item.volume == null ? "검색량 확인 안 됨" : `월간 ${item.volume.toLocaleString()}회`,
      ],
      change: item.thisYearRise >= 1.15 ? "up" : "same",
      delta: null,
    })),
  };
}

async function collectNicheDaily() {
  const [newsResult, spikeResult] = await Promise.allSettled([
    collectNicheTrendData(), collectNicheSpikeData(),
  ]);
  const saved: string[] = [];
  const errors: string[] = [];
  if (newsResult.status === "fulfilled") {
    await saveNicheDailySnapshot("news", newsResult.value);
    saved.push("news");
  } else errors.push(`news: ${String(newsResult.reason?.message || newsResult.reason)}`);
  if (spikeResult.status === "fulfilled") {
    await saveNicheDailySnapshot("spike", spikeResult.value);
    saved.push("spike");
  } else errors.push(`spike: ${String(spikeResult.reason?.message || spikeResult.reason)}`);
  if (!saved.length) throw new Error(errors.join(" / "));
  await cleanupNicheDailySnapshots().catch(() => null);

  // 단열뉴스·단열급상승은 이미 단열 시드어로만 모은 데이터라 발굴 키워드 자동 적재에도 쓴다.
  // 실패해도 위 스냅샷 저장은 이미 끝났으니 조용히 무시한다.
  try {
    const newsNiche = newsResult.status === "fulfilled" ? (newsResult.value.niche || []) : [];
    const spikeNiche = spikeResult.status === "fulfilled" ? (spikeResult.value.niche || []) : [];
    const nichePool = contentIdeaPoolFromNiche(newsNiche, spikeNiche);
    if (nichePool.length) {
      const nicheIdeas = await selectSemanticIdeas(nichePool).catch(() => fallbackSemanticIdeas(nichePool));
      await saveContentIdeas(kstToday(), nicheIdeas, "niche", "niche");
    }
  } catch (_) { /* 발굴 키워드 자동 적재 실패는 무시 */ }

  return { ok: true, snapshotDate: kstToday(), saved, errors, capturedAt: new Date().toISOString() };
}

async function handleNicheTrend() {
  return await readLatestNicheSnapshot("news") || {
    date: "저장된 단열 뉴스 없음", niche: [], storedAt: null, snapshotDate: null,
  };
}

async function handleNicheSpike() {
  return await readLatestNicheSnapshot("spike") || {
    date: "저장된 단열 급상승 자료 없음", niche: [], failNote: "", storedAt: null, snapshotDate: null,
  };
}

/* ───────── 카테고리 탐색기 (1·2·3차 카테고리 → 인기 키워드 + 검색수/상품수/경쟁지수) ─────────
   카테고리 트리: 데이터랩 쇼핑인사이트 내부 API (비공식, 1차는 getCategoryList.naver,
   2차 이하는 getCategory.naver?cid=<부모cid>). 인기 키워드는 기존 fetchRank() 재사용.
   검색수(검색광고 키워드도구)·상품수(쇼핑 검색 API)는 naver-rank 함수와 동일한 공식 API. */

const CATEGORY_LIST_URL = "https://datalab.naver.com/shoppingInsight/getCategoryList.naver";
const CATEGORY_TREE_URL = "https://datalab.naver.com/shoppingInsight/getCategory.naver";
const DATALAB_HEADERS = {
  "User-Agent": UA,
  "Referer": "https://datalab.naver.com/shoppingInsight/sCategory.naver",
};

async function fetchCategoryRoots() {
  const res = await fetch(CATEGORY_LIST_URL, { headers: DATALAB_HEADERS });
  if (!res.ok) throw new Error(`카테고리 목록 조회 ${res.status}`);
  const list: Array<{ cid: number; name: string }> = await res.json();
  return list.map(item => ({ cid: String(item.cid), name: item.name, leaf: false }));
}

async function fetchCategoryChildren(cid: string) {
  const res = await fetch(`${CATEGORY_TREE_URL}?cid=${encodeURIComponent(cid)}`, { headers: DATALAB_HEADERS });
  if (!res.ok) throw new Error(`카테고리 조회 ${res.status}`);
  const data = await res.json();
  const children: Array<{ cid: number; name: string; leaf: boolean }> = data.childList || [];
  return children.map(item => ({ cid: String(item.cid), name: item.name, leaf: !!item.leaf }));
}

async function handleCategoryTree(cidRaw: unknown) {
  const cid = String(cidRaw || "0");
  const children = cid === "0" ? await fetchCategoryRoots() : await fetchCategoryChildren(cid);
  return { cid, children };
}

function normKw(s: string) {
  return String(s || "").replace(/\s+/g, "").toUpperCase();
}

async function adSignature(secret: string, timestamp: string, method: string, path: string) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(`${timestamp}.${method}.${path}`),
  );
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

// 검색광고 키워드도구 — 최대 5개씩 묶어 월간 검색량(PC+모바일) 조회
async function fetchSearchVolumeBatch(keywords: string[]) {
  const customerId = Deno.env.get("NAVER_AD_CUSTOMER_ID") || "";
  const license = Deno.env.get("NAVER_AD_ACCESS_LICENSE") || "";
  const secret = Deno.env.get("NAVER_AD_SECRET_KEY") || "";
  const volumeMap = new Map<string, number>();
  if (!customerId || !license || !secret || !keywords.length) return volumeMap;

  const path = "/keywordstool";
  for (let i = 0; i < keywords.length; i += 5) {
    const batch = keywords.slice(i, i + 5);
    const hint = batch.map(normKw).join(",");
    const timestamp = String(Date.now());
    const sig = await adSignature(secret, timestamp, "GET", path);
    try {
      const res = await fetch(
        `https://api.searchad.naver.com${path}?hintKeywords=${encodeURIComponent(hint)}&showDetail=1`,
        {
          headers: { "X-Timestamp": timestamp, "X-API-KEY": license, "X-Customer": customerId, "X-Signature": sig },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) continue;
      const data = await res.json();
      const list: Array<Record<string, unknown>> = data.keywordList ?? [];
      const targets = new Set(batch.map(normKw));
      list.forEach(k => {
        const rel = normKw(String(k.relKeyword ?? ""));
        if (!targets.has(rel)) return;
        const pc = Number(k.monthlyPcQcCnt) || (String(k.monthlyPcQcCnt) === "< 10" ? 5 : 0);
        const mobile = Number(k.monthlyMobileQcCnt) || (String(k.monthlyMobileQcCnt) === "< 10" ? 5 : 0);
        const original = batch.find(b => normKw(b) === rel);
        if (original) volumeMap.set(original, pc + mobile);
      });
    } catch (_) { /* 배치 실패 시 해당 키워드는 검색량 없음으로 처리 */ }
  }
  return volumeMap;
}

async function fetchProductCount(keyword: string) {
  const clientId = Deno.env.get("NAVER_CLIENT_ID") || "";
  const clientSecret = Deno.env.get("NAVER_CLIENT_SECRET") || "";
  if (!clientId || !clientSecret) return null;
  try {
    const res = await fetch(
      `https://openapi.naver.com/v1/search/shop.json?query=${encodeURIComponent(keyword)}&display=1&sort=sim`,
      { headers: { "X-Naver-Client-Id": clientId, "X-Naver-Client-Secret": clientSecret } },
    );
    if (!res.ok) return null;
    const data = await res.json();
    return Number(data.total) || 0;
  } catch (_) {
    return null;
  }
}

// 상품수÷검색량 비율을 0~100 경쟁지수로 (naver-rank.html의 compScore와 동일한 로그 보간)
function compScore(ratio: number | null) {
  if (ratio == null) return null;
  if (ratio <= 0) return 0;
  const anchors: [number, number][] = [[0.05, 0], [0.8, 40], [3, 70], [50, 100]];
  if (ratio <= anchors[0][0]) return 0;
  if (ratio >= anchors[anchors.length - 1][0]) return 100;
  for (let i = 0; i < anchors.length - 1; i++) {
    const [r1, s1] = anchors[i];
    const [r2, s2] = anchors[i + 1];
    if (ratio <= r2) {
      const t = (Math.log10(ratio) - Math.log10(r1)) / (Math.log10(r2) - Math.log10(r1));
      return Math.round(s1 + t * (s2 - s1));
    }
  }
  return 100;
}

async function handleCategoryKeywords(body: JsonBody) {
  const cid = String(body.cid || "");
  if (!cid) throw new Error("cid가 필요합니다.");
  const count = Math.min(Math.max(Number(body.count) || 20, 5), 30);

  let p = periods("date", 0);
  let curRanks: Array<{ rank: number; keyword: string }> = [];
  for (let offset = 0; offset <= 2; offset++) {
    p = periods("date", offset);
    try {
      curRanks = await fetchRank(cid, p.cur.start, p.cur.end, "date", count);
      if (curRanks.length) break;
    } catch (_) { /* 다음 offset 시도 */ }
  }
  if (!curRanks.length) throw new Error("이 카테고리의 인기 키워드를 가져오지 못했습니다.");

  const keywordList = curRanks.slice(0, count).map(r => r.keyword);
  const [volumeMap, productCounts] = await Promise.all([
    fetchSearchVolumeBatch(keywordList),
    Promise.all(keywordList.map(kw => fetchProductCount(kw))),
  ]);

  const items = keywordList.map((keyword, i) => {
    const volume = volumeMap.has(keyword) ? volumeMap.get(keyword)! : null;
    const products = productCounts[i];
    const ratio = (volume != null && volume > 0 && products != null) ? products / volume : null;
    return {
      rank: i + 1,
      keyword,
      volume,
      products,
      compRatio: ratio == null ? null : Math.round(ratio * 100) / 100,
      compScore: compScore(ratio),
    };
  });

  return { cid, date: p.cur.end, items };
}

type JsonBody = Record<string, unknown>;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const auth = await authorizeRequest(req);
    const body = await req.json().catch(() => ({}));
    if (body.action === "realtime") return json(await handleRealtime());
    if (body.action === "collectRealtime") {
      if (auth.kind === "user") {
        await consumeDailyQuota(auth.userId, "shopping-trend", "semantic-selection", 1, 20);
      }
      return json(await collectRealtime());
    }
    if (body.action === "realtimeAt") return json(await handleRealtimeAt(body.slot));
    if (body.action === "deleteRealtimeTrend") return json(await deleteTrendArchive(body.id));
    if (body.action === "addContentIdea") return json(await addContentIdea(body));
    if (body.action === "deleteContentIdea") return json(await deleteContentIdea(body.id));
    if (body.action === "purgeDeletedContentIdeas") return json(await purgeDeletedContentIdeas());
    if (body.action === "deleteContentDraftsOnly") return json(await deleteContentDraftsOnly(body.ids || body.id));
    if (body.action === "deleteContentDraftsByRowId") return json(await deleteContentDraftsByRowId(body.ids || body.id));
    if (body.action === "collectNicheDaily") return json(await collectNicheDaily());
    if (body.action === "nicheTrend") return json(await handleNicheTrend());
    if (body.action === "nicheSpike") return json(await handleNicheSpike());
    if (body.action === "categoryTree") return json(await handleCategoryTree(body.cid));
    if (body.action === "categoryKeywords") return json(await handleCategoryKeywords(body));
    const category: string = body.category || "생활/건강";
    const timeUnit: string = ["date", "week", "month"].includes(body.timeUnit) ? body.timeUnit : "date";
    const count: number = Math.min(Number(body.count) || 20, 100);

    const cid = CATEGORY_CID[category] || String(body.cid || "");
    if (!cid) {
      return json({ error: `알 수 없는 카테고리: ${category}`, available: Object.keys(CATEGORY_CID) }, 400);
    }

    // 집계 지연 대응: 기준일을 0~2일 물려가며 데이터가 있는 날짜를 찾음
    let p = periods(timeUnit, 0);
    let curRanks: Array<{ rank: number; keyword: string }> = [];
    let lastErr = "";
    for (let offset = 0; offset <= 2; offset++) {
      p = periods(timeUnit, offset);
      try {
        curRanks = await fetchRank(cid, p.cur.start, p.cur.end, p.unit, count);
        if (curRanks.length) break;
        lastErr = `${p.cur.start} 데이터 없음(집계 전)`;
      } catch (e) {
        lastErr = String(e);
      }
    }
    if (!curRanks.length) {
      return json({ error: "데이터랩 조회 실패", detail: lastErr }, 502);
    }

    const prevMap = new Map<string, number>();
    try {
      const prevRanks = await fetchRank(cid, p.prev.start, p.prev.end, p.unit, count + 30);
      for (const r of prevRanks) prevMap.set(r.keyword, r.rank);
    } catch (_) { /* 이전 기간 실패 시 변동 표시만 생략 */ }

    const keywords = curRanks.slice(0, count).map((r) => {
      const prev = prevMap.get(r.keyword) ?? null;
      let change: string;
      let delta: number | null = null;
      if (prev == null) change = "new";
      else {
        delta = prev - r.rank;
        change = delta > 0 ? "up" : delta < 0 ? "down" : "same";
      }
      return { rank: r.rank, keyword: r.keyword, prevRank: prev, delta, change };
    });

    return json({
      category,
      cid,
      timeUnit,
      period: p.cur,
      comparedTo: prevMap.size ? p.prev : null,
      keywords,
      checkedAt: new Date().toISOString(),
    });
  } catch (e) {
    if (e instanceof RequestAuthError) {
      return json({ error: e.message }, e.status);
    }
    if (e instanceof DailyQuotaError) {
      return json({ error: e.message }, e.status);
    }
    return json({ error: "서버 오류", detail: String(e) }, 500);
  }
});

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
