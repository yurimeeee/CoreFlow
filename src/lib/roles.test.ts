import { describe, expect, it } from "vitest";
import { canManageMember, managedTeamIds } from "./roles";

const teams = [
  { id: "rnd", parentId: null },
  { id: "dev", parentId: "rnd" },
  { id: "fe", parentId: "dev" },
  { id: "design", parentId: null },
  // 잘못 만든 순환 편제
  { id: "a", parentId: "b" },
  { id: "b", parentId: "a" },
];

describe("managedTeamIds", () => {
  it("소속 팀과 그 아래 모든 하위 팀", () => {
    expect([...managedTeamIds(teams, "rnd")].sort()).toEqual(["dev", "fe", "rnd"]);
    expect([...managedTeamIds(teams, "dev")].sort()).toEqual(["dev", "fe"]);
    expect(managedTeamIds(teams, null).size).toBe(0);
  });

  it("순환 편제에서도 멈춘다", () => {
    expect([...managedTeamIds(teams, "a")].sort()).toEqual(["a", "b"]);
  });
});

describe("canManageMember", () => {
  const mgr = { uid: "mgr", role: "MANAGER", status: "ACTIVE", teamId: "rnd" };
  it("매니저는 맡은 팀 구성원만, 본인은 안 됨", () => {
    expect(canManageMember(mgr, { uid: "k", teamId: "fe" }, teams)).toBe(true);
    expect(canManageMember(mgr, { uid: "k", teamId: "design" }, teams)).toBe(false);
    expect(canManageMember(mgr, { uid: "k", teamId: null }, teams)).toBe(false);
    expect(canManageMember(mgr, { uid: "mgr", teamId: "rnd" }, teams)).toBe(false);
  });

  it("관리자는 누구든(본인 포함), 일반 구성원·정지 계정은 아무도", () => {
    const adm = { uid: "adm", role: "ADMIN", status: "ACTIVE", teamId: null };
    expect(canManageMember(adm, { uid: "adm", teamId: null }, teams)).toBe(true);
    expect(canManageMember({ ...mgr, role: "MEMBER" }, { uid: "k", teamId: "fe" }, teams)).toBe(false);
    expect(canManageMember({ ...mgr, status: "SUSPENDED" }, { uid: "k", teamId: "fe" }, teams)).toBe(false);
  });
});
