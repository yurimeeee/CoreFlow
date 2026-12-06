import { describe, expect, it } from "vitest";
import { MAX_LINE_STEPS, resolveApprovalLine, sanitizeLines, type LinePerson } from "./approvalLine";

const people: LinePerson[] = [
  { id: "ceo", name: "대표", role: "대표이사", boss: null },
  { id: "head", name: "본부장", role: "본부장", boss: "ceo" },
  { id: "lead", name: "팀장", role: "팀장", boss: "head" },
  { id: "me", name: "나", role: "사원", boss: "lead" },
  { id: "fin", name: "재무", role: "", boss: "ceo" },
  { id: "ghost", name: "가계정", role: "", boss: null, placeholder: true },
];

describe("resolveApprovalLine", () => {
  it("직속 상사 → 상사의 상사 → 지정 구성원 순으로 풉니다", () => {
    expect(
      resolveApprovalLine(
        [{ type: "manager" }, { type: "manager2" }, { type: "user", uid: "fin" }],
        "me",
        people,
      ),
    ).toEqual([
      { uid: "lead", label: "팀장 팀장" },
      { uid: "head", label: "본부장 본부장" },
      { uid: "fin", label: "재무" },
    ]);
  });

  it("상사가 없거나 본인·가계정·없는 사람·중복은 건너뜁니다", () => {
    expect(
      resolveApprovalLine(
        [
          { type: "manager" },
          { type: "manager2" },
          { type: "user", uid: "ceo" },
          { type: "user", uid: "ceo" },
          { type: "user", uid: "ghost" },
          { type: "user", uid: "gone" },
        ],
        "head",
        people,
      ),
    ).toEqual([{ uid: "ceo", label: "대표 대표이사" }]);
    expect(resolveApprovalLine([{ type: "user", uid: "me" }], "me", people)).toEqual([]);
  });

  it("단계가 없으면 빈 결재선", () => {
    expect(resolveApprovalLine(undefined, "me", people)).toEqual([]);
  });
});

describe("sanitizeLines", () => {
  it("모르는 단계·빈 uid·배열 아닌 값은 버리고 최대 단계 수로 자릅니다", () => {
    const raw = {
      지출결의서: [{ type: "manager" }, { type: "user", uid: "" }, { type: "boss" }, { type: "user", uid: "fin", x: 1 }],
      품의서: "nope",
      빈양식: [],
      보고: Array.from({ length: 10 }, () => ({ type: "manager" })),
    };
    const out = sanitizeLines(raw);
    expect(out.지출결의서).toEqual([{ type: "manager" }, { type: "user", uid: "fin" }]);
    expect(out.품의서).toBeUndefined();
    expect(out.빈양식).toBeUndefined();
    expect(out.보고).toHaveLength(MAX_LINE_STEPS);
    expect(sanitizeLines(null)).toEqual({});
  });
});
