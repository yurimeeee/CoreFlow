import type { UserRole } from "@/types/user";

/**
 * 계정 역할 — 관리자(SUPER_ADMIN·ADMIN)는 회사 전체를, 매니저(MANAGER)는
 * 소속 팀과 그 아래 팀 구성원의 근태(연차·초과근무 승인/반려, 근태
 * 내보내기)만 다룹니다. 매니저 권한은 서버 API(/api/leaves,
 * /api/admin/attendance-export, 알림)가 판정하고, 보안 규칙상으로는 일반
 * 구성원과 같습니다.
 */

export const ROLE_LABEL: Record<UserRole, string> = {
  SUPER_ADMIN: "최고 관리자",
  ADMIN: "관리자",
  MANAGER: "매니저",
  MEMBER: "일반 멤버",
};

export const ROLE_ORDER: UserRole[] = ["SUPER_ADMIN", "ADMIN", "MANAGER", "MEMBER"];

export function isRole(v: unknown): v is UserRole {
  return typeof v === "string" && (ROLE_ORDER as string[]).includes(v);
}

export function isAdminRole(role: unknown) {
  return role === "ADMIN" || role === "SUPER_ADMIN";
}

export function isManagerRole(role: unknown) {
  return role === "MANAGER";
}

/** 매니저가 맡는 팀 — 소속 팀과 그 아래 모든 하위 팀 (순환 편제도 안전) */
export function managedTeamIds(
  teams: { id: string; parentId: string | null }[],
  rootId: string | null | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!rootId) return out;
  out.add(rootId);
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of teams) {
      if (t.parentId && out.has(t.parentId) && !out.has(t.id)) {
        out.add(t.id);
        grew = true;
      }
    }
  }
  return out;
}

type Who = { uid: string; role?: unknown; status?: unknown; teamId?: string | null };

/**
 * actor 가 target 의 근태(연차 결정·근태 기록)를 다룰 수 있는지.
 * 관리자는 누구든, 매니저는 맡은 팀 구성원만 — 본인 것은 매니저가 결정할 수
 * 없습니다(관리자에게 올라감).
 */
export function canManageMember(
  actor: Who,
  target: { uid: string; teamId?: string | null },
  teams: { id: string; parentId: string | null }[],
) {
  if (actor.status !== "ACTIVE") return false;
  if (isAdminRole(actor.role)) return true;
  if (!isManagerRole(actor.role) || actor.uid === target.uid || !target.teamId) return false;
  return managedTeamIds(teams, actor.teamId).has(target.teamId);
}
