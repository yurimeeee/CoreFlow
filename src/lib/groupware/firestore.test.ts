import { describe, expect, it } from "vitest";
import {
  buildAttendanceRows,
  chatMessagesPath,
  dmChatId,
  losesBookingRace,
  noticeCommentsPath,
  weekStartStr,
} from "./firestore";

describe("dmChatId", () => {
  it("정렬된 두 uid를 '_'로 합친 id를 반환한다", () => {
    expect(dmChatId("uidB", "uidA")).toBe("uidA_uidB");
  });

  it("인자 순서와 무관하게 항상 같은 id를 반환한다", () => {
    expect(dmChatId("uidA", "uidB")).toBe(dmChatId("uidB", "uidA"));
  });

  it("동일한 uid 두 개를 넘기면 그 값을 한 번씩 이어붙인다", () => {
    expect(dmChatId("uidA", "uidA")).toBe("uidA_uidA");
  });
});

describe("noticeCommentsPath / chatMessagesPath", () => {
  it("공지 id로 comments 서브컬렉션 경로를 만든다", () => {
    expect(noticeCommentsPath("notice-1")).toBe("notices/notice-1/comments");
  });

  it("채팅방 id로 messages 서브컬렉션 경로를 만든다", () => {
    expect(chatMessagesPath("chat-1")).toBe("chats/chat-1/messages");
  });
});

describe("losesBookingRace", () => {
  const b = (id: string, from: number, to: number, res = "r1") => ({
    id,
    res,
    date: "2026-10-29",
    from,
    to,
  });

  it("먼저 저장된 예약과 겹치면 내 예약이 진다", () => {
    expect(losesBookingRace(b("200", 2, 4), [b("100", 3, 5)])).toBe(true);
  });

  it("나중에 저장된 예약과 겹치면 내 예약이 남는다", () => {
    expect(losesBookingRace(b("100", 3, 5), [b("200", 2, 4)])).toBe(false);
  });

  it("경합한 두 쪽 중 정확히 한쪽만 진다", () => {
    const x = b("150", 1, 3);
    const y = b("150", 2, 4);
    const yy = { ...y, id: "150a" };
    expect(losesBookingRace(x, [yy]) !== losesBookingRace(yy, [x])).toBe(true);
  });

  it("끝과 시작이 맞닿기만 하면 겹치지 않는다", () => {
    expect(losesBookingRace(b("200", 4, 6), [b("100", 2, 4)])).toBe(false);
  });

  it("다른 자원이나 자기 자신은 무시한다", () => {
    expect(losesBookingRace(b("200", 2, 4), [b("100", 2, 4, "r2"), b("200", 2, 4)])).toBe(false);
  });

  it("숫자가 아닌 id(시드)는 항상 먼저 저장된 것으로 본다", () => {
    expect(losesBookingRace(b("200", 2, 4), [b("seed-1", 3, 5)])).toBe(true);
  });
});

describe("buildAttendanceRows", () => {
  // 2026-10-29 는 목요일 → 그 주 월요일은 10-26
  const now = new Date(2026, 9, 29, 15, 0);
  const at = (d: number, h: number, m = 0) => new Date(2026, 9, d, h, m);

  it("주 시작은 월요일", () => {
    expect(weekStartStr(now)).toBe("2026-10-26");
    expect(weekStartStr(new Date(2026, 10, 1))).toBe("2026-10-26"); // 일요일
  });

  it("휴게시간을 빼고 지각·연장을 판정하며 이번 주만 합산한다", () => {
    const { rows, weekWorked } = buildAttendanceRows(
      [
        { date: "2026-10-23", inAt: at(23, 9), outAt: at(23, 18) }, // 지난주 8h
        { date: "2026-10-27", inAt: at(27, 8, 50), outAt: at(27, 17, 50) }, // 8h 정상
        { date: "2026-10-28", inAt: at(28, 9, 30), outAt: at(28, 21, 30) }, // 11h 연장
        { date: "2026-10-29", inAt: at(29, 9, 10), outAt: null }, // 퇴근 전, 5.83h-0.5
      ],
      now,
    );
    expect(rows.map((r) => [r.day, r.hours, r.type])).toEqual([
      ["10.29 (목)", "5.3h", "지각"],
      ["10.28 (수)", "11h", "연장"],
      ["10.27 (화)", "8h", "정상"],
      ["10.23 (금)", "8h", "정상"],
    ]);
    expect(rows[0].out).toBe("--:--");
    expect(weekWorked).toBe(24.3);
  });

  it("퇴근을 안 찍은 지난 날은 근무시간을 계산하지 않는다", () => {
    const { rows, weekWorked } = buildAttendanceRows(
      [{ date: "2026-10-27", inAt: at(27, 9), outAt: null }],
      now,
    );
    expect(rows[0].hours).toBe("-");
    expect(weekWorked).toBe(0);
  });
});
