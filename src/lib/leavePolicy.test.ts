import { describe, expect, it } from "vitest";
import {
  addYears,
  annualDays,
  exceedsBalance,
  fullYears,
  leaveBalanceAt,
  leavePeriod,
  periodLabel,
  periodLastDay,
} from "./leavePolicy";

const lv = (start: string, days: number, kind = "연차", status = "승인", id?: string) => ({
  id,
  kind,
  status,
  days,
  start,
});

describe("annualDays", () => {
  it("1~2년 15일, 3년차부터 2년마다 1일, 최대 25일", () => {
    expect(annualDays(1)).toBe(15);
    expect(annualDays(2)).toBe(15);
    expect(annualDays(3)).toBe(16);
    expect(annualDays(4)).toBe(16);
    expect(annualDays(5)).toBe(17);
    expect(annualDays(21)).toBe(25);
    expect(annualDays(40)).toBe(25);
  });
});

describe("fullYears / addYears", () => {
  it("기념일 당일부터 한 해를 더 셉니다", () => {
    expect(fullYears("2024-03-02", "2025-03-01")).toBe(0);
    expect(fullYears("2024-03-02", "2025-03-02")).toBe(1);
    expect(fullYears("2020-12-31", "2026-01-01")).toBe(5);
  });

  it("2월 29일 입사는 평년엔 2월 28일이 기념일", () => {
    expect(addYears("2024-02-29", 1)).toBe("2025-02-28");
    expect(addYears("2024-02-29", 4)).toBe("2028-02-29");
  });
});

describe("leavePeriod", () => {
  it("입사 1년 미만은 꽉 채운 달마다 1일", () => {
    expect(leavePeriod("2026-03-15", "2026-04-14")).toMatchObject({ total: 0, basis: "first-year" });
    expect(leavePeriod("2026-03-15", "2026-04-15")).toMatchObject({ total: 1 });
    const p = leavePeriod("2026-03-15", "2027-03-14");
    expect(p).toMatchObject({ start: "2026-03-15", end: "2027-03-15", total: 11, years: 0 });
  });

  it("1월 31일 입사는 2월 말일에 첫 달을 채웁니다", () => {
    expect(leavePeriod("2026-01-31", "2026-02-28").total).toBe(1);
    expect(leavePeriod("2026-01-31", "2026-03-30").total).toBe(1);
    expect(leavePeriod("2026-01-31", "2026-03-31").total).toBe(2);
  });

  it("1년 이상은 직전 기념일 ~ 다음 기념일", () => {
    expect(leavePeriod("2023-06-10", "2026-12-06")).toEqual({
      start: "2026-06-10",
      end: "2027-06-10",
      total: 16,
      years: 3,
      basis: "annual",
    });
  });

  it("입사일이 없으면 달력 연도 기본 15일", () => {
    expect(leavePeriod(null, "2026-12-06")).toEqual({
      start: "2026-01-01",
      end: "2027-01-01",
      total: 15,
      years: null,
      basis: "default",
    });
  });

  it("입사 전 날짜는 0일", () => {
    expect(leavePeriod("2027-01-02", "2026-12-06")).toMatchObject({ total: 0, basis: "first-year" });
  });

  it("표시 문구와 마지막 날", () => {
    const p = leavePeriod("2023-06-10", "2026-12-06");
    expect(periodLabel(p)).toBe("입사 4년차");
    expect(periodLastDay(p)).toBe("2027-06-09");
    expect(periodLabel(leavePeriod("2026-03-15", "2026-05-01"))).toBe("입사 1년 미만 · 매월 1일");
  });
});

describe("leaveBalanceAt", () => {
  it("그 기간에 시작한 연차·반차만, 반려는 빼고 셉니다", () => {
    const leaves = [
      lv("2026-05-01", 3), // 이전 기간
      lv("2026-07-01", 2),
      lv("2026-08-01", 0.5, "반차"),
      lv("2026-09-01", 1, "연차", "반려"),
      lv("2026-10-01", 3, "병가"),
      lv("2026-11-01", 1, "연차", "대기"),
    ];
    expect(leaveBalanceAt("2023-06-10", leaves, "2026-12-06")).toMatchObject({
      total: 16,
      used: 3.5,
      remaining: 12.5,
    });
  });

  it("잔여는 0 아래로 내려가지 않습니다", () => {
    expect(leaveBalanceAt("2026-03-15", [lv("2026-04-01", 3)], "2026-05-20").remaining).toBe(0);
  });
});

describe("exceedsBalance", () => {
  const joined = "2023-06-10";

  it("신청이 속한 기간의 잔여와 비교합니다", () => {
    const used = [lv("2026-07-01", 14, "연차", "승인", "a")];
    expect(exceedsBalance(joined, { kind: "연차", days: 3, start: "2026-12-10" }, used)).toBe(true);
    expect(exceedsBalance(joined, { kind: "연차", days: 2, start: "2026-12-10" }, used)).toBe(false);
    // 다음 기간(2027-06-10~)에 쓰는 휴가는 새로 부여된 16일에서
    expect(exceedsBalance(joined, { kind: "연차", days: 5, start: "2027-07-01" }, used)).toBe(false);
  });

  it("목록에 이미 들어 있는 신청 자신은 한 번만 셉니다", () => {
    const target = lv("2026-12-10", 3, "연차", "대기", "t");
    const others = [lv("2026-07-01", 13, "연차", "승인", "a"), target];
    expect(exceedsBalance(joined, target, others)).toBe(false);
  });

  it("병가·경조는 잔여와 무관", () => {
    expect(exceedsBalance(joined, { kind: "병가", days: 30, start: "2026-12-10" }, [])).toBe(false);
  });
});
