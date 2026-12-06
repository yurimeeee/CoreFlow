/**
 * 입사일 기준 연차 — 근로기준법 제60조의 기본 계산.
 *
 * - 입사 1년 미만: 한 달을 채울 때마다 1일 (최대 11일). 기간은 입사일 ~ 1주년 전날.
 * - 1년 이상: 15일, 3년차부터 2년마다 1일 가산 (최대 25일).
 *   기간은 직전 입사 기념일 ~ 다음 기념일 전날.
 *
 * 출근율(80%) 요건·회계연도 기준 정산은 따지지 않습니다. 입사일이 없는
 * 예전 계정은 달력 연도 기준 기본 15일로 계산합니다.
 *
 * 날짜는 모두 "yyyy-mm-dd" 문자열이고 UTC 로 계산해 시간대 영향을 받지 않습니다.
 */

export const DEFAULT_ANNUAL_LEAVE = 15;
export const MAX_ANNUAL_LEAVE = 25;
export const FIRST_YEAR_MAX = 11;

/** 연차 잔여에서 차감되는 종류 (초과근무 · 경조 · 병가는 제외) */
export const COUNTED_LEAVE_KINDS = ["연차", "반차"];

export interface LeavePeriod {
  /** 부여 기간 시작일 (포함) */
  start: string;
  /** 부여 기간 끝 다음 날 (미포함) */
  end: string;
  /** 이 기간에 부여된 일수 */
  total: number;
  /** 입사 후 꽉 채운 햇수 (입사일 없음이면 null) */
  years: number | null;
  basis: "first-year" | "annual" | "default";
}

export interface LeaveBalance {
  total: number;
  used: number;
  remaining: number;
  period: LeavePeriod;
}

type LeaveLike = { kind: string; status: string; days: number; start: string };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parts(s: string) {
  const [y, m, d] = s.split("-").map(Number);
  return { y, m, d };
}

function fmt(y: number, m: number, d: number) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.toISOString().slice(0, 10);
}

/** y년 m월의 d일 — 그 달에 없는 날(2/29, 31일)이면 말일로 */
function clampDate(y: number, m: number, d: number) {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return fmt(y, m, Math.min(d, last));
}

/** joined 로부터 n년 뒤 기념일 */
export function addYears(joined: string, n: number) {
  const { y, m, d } = parts(joined);
  return clampDate(y + n, m, d);
}

function addMonths(joined: string, n: number) {
  const { y, m, d } = parts(joined);
  const total = m - 1 + n;
  return clampDate(y + Math.floor(total / 12), (total % 12) + 1, d);
}

/** joined ~ at 사이에 꽉 채운 햇수 */
export function fullYears(joined: string, at: string) {
  const a = parts(at);
  let n = a.y - parts(joined).y;
  while (n > 0 && addYears(joined, n) > at) n--;
  return Math.max(0, n);
}

function fullMonths(joined: string, at: string) {
  let n = 0;
  while (n < FIRST_YEAR_MAX && addMonths(joined, n + 1) <= at) n++;
  return n;
}

/** 근속 n년(1년 이상)의 연차 일수 */
export function annualDays(years: number) {
  return Math.min(MAX_ANNUAL_LEAVE, DEFAULT_ANNUAL_LEAVE + Math.floor((years - 1) / 2));
}

/** at 날짜가 속한 부여 기간과 그 기간의 연차 일수 */
export function leavePeriod(joined: string | null | undefined, at: string): LeavePeriod {
  if (!joined || !DATE_RE.test(joined) || !DATE_RE.test(at)) {
    const y = parts(DATE_RE.test(at) ? at : new Date().toISOString().slice(0, 10)).y;
    return { start: fmt(y, 1, 1), end: fmt(y + 1, 1, 1), total: DEFAULT_ANNUAL_LEAVE, years: null, basis: "default" };
  }
  // 입사 전 날짜는 첫해 기간으로 봅니다 (부여 0일)
  if (at < joined) {
    return { start: joined, end: addYears(joined, 1), total: 0, years: 0, basis: "first-year" };
  }
  const years = fullYears(joined, at);
  if (years === 0) {
    return {
      start: joined,
      end: addYears(joined, 1),
      total: fullMonths(joined, at),
      years: 0,
      basis: "first-year",
    };
  }
  return {
    start: addYears(joined, years),
    end: addYears(joined, years + 1),
    total: annualDays(years),
    years,
    basis: "annual",
  };
}

/** 그 기간에 시작하는, 반려되지 않은 연차·반차의 합 */
export function usedInPeriod(leaves: LeaveLike[], period: Pick<LeavePeriod, "start" | "end">) {
  const used = leaves
    .filter(
      (l) =>
        COUNTED_LEAVE_KINDS.includes(l.kind) &&
        l.status !== "반려" &&
        l.start >= period.start &&
        l.start < period.end,
    )
    .reduce((sum, l) => sum + (l.days || 0), 0);
  return Math.round(used * 10) / 10;
}

/** at 날짜 기준 연차 현황 */
export function leaveBalanceAt(joined: string | null | undefined, leaves: LeaveLike[], at: string): LeaveBalance {
  const period = leavePeriod(joined, at);
  const used = usedInPeriod(leaves, period);
  return { total: period.total, used, remaining: Math.max(0, Math.round((period.total - used) * 10) / 10), period };
}

/**
 * target 신청을 승인(또는 상신)하면 그 신청이 속한 기간의 잔여를 넘는지.
 * target 자신은 이미 목록에 있어도 한 번만 셉니다.
 */
export function exceedsBalance(
  joined: string | null | undefined,
  target: { id?: string; kind: string; days: number; start: string },
  userLeaves: (LeaveLike & { id?: string })[],
) {
  if (!COUNTED_LEAVE_KINDS.includes(target.kind)) return false;
  const others = target.id ? userLeaves.filter((l) => l.id !== target.id) : userLeaves;
  return (target.days || 0) > leaveBalanceAt(joined, others, target.start).remaining;
}

/** 부여 기간의 마지막 날 (end 하루 전) */
export function periodLastDay(p: Pick<LeavePeriod, "end">) {
  const { y, m, d } = parts(p.end);
  return fmt(y, m, d - 1);
}

/** 화면 표시용 — "입사 3년차 · 16일" / "입사 1년 미만 · 월 1일" / "기본 15일" */
export function periodLabel(p: LeavePeriod) {
  if (p.basis === "default") return `기본 ${DEFAULT_ANNUAL_LEAVE}일`;
  if (p.basis === "first-year") return "입사 1년 미만 · 매월 1일";
  return `입사 ${(p.years ?? 0) + 1}년차`;
}
