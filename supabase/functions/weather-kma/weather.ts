// 날짜 구간과 평균 계산(네트워크 없음 — Node로도 바로 시험할 수 있다).
export type Range = { from: string; to: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function clampRange(from: unknown, to: unknown, latest: string, maxDays: number): Range | null {
  if (typeof from !== "string" || typeof to !== "string" || !DATE.test(from) || !DATE.test(to)) return null;
  const end = to > latest ? latest : to;
  if (from > end) return null;
  const earliest = addDays(end, -(maxDays - 1));
  return { from: from < earliest ? earliest : from, to: end };
}

// 2/29는 작년에 없으므로 2/28로 옮긴다.
function lastYear(date: string) {
  const year = Number(date.slice(0, 4)) - 1;
  const monthDay = date.slice(5) === "02-29" ? "02-28" : date.slice(5);
  return `${year}-${monthDay}`;
}

export function lastYearRange(range: Range): Range {
  return { from: lastYear(range.from), to: lastYear(range.to) };
}

// 평년은 실제 자료가 있는 날짜와 같은 월일만 평균 내서 비교 조건을 맞춘다.
export function averageFor(range: Range, temps: Map<string, number>, normals: Map<string, number>) {
  let sum = 0;
  let days = 0;
  let normalSum = 0;
  let normalDays = 0;
  let totalDays = 0;
  for (let date = range.from; date <= range.to; date = addDays(date, 1)) {
    totalDays += 1;
    const value = temps.get(date);
    if (value == null) continue;
    sum += value;
    days += 1;
    const normal = normals.get(date.slice(5));
    if (normal != null) {
      normalSum += normal;
      normalDays += 1;
    }
  }
  const round = (v: number) => Math.round(v * 10) / 10;
  return {
    from: range.from,
    to: range.to,
    days,
    totalDays,
    avg: days ? round(sum / days) : null,
    normal: days && normalDays === days ? round(normalSum / normalDays) : null,
  };
}
