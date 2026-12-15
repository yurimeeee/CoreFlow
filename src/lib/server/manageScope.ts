import type { Firestore } from "firebase-admin/firestore";
import { canManageMember, isAdminRole, isManagerRole } from "@/lib/roles";
import type { UserDoc } from "@/types/user";

/**
 * 서버(Admin SDK) 쪽 판정 — 호출자(me)가 targetUid 구성원의 근태를 다룰 수
 * 있는지. 관리자는 바로 true, 매니저만 팀 편제를 읽어 확인합니다.
 */
export async function canManageUid(
  db: Firestore,
  me: Pick<UserDoc, "role" | "status" | "teamId"> | undefined,
  meUid: string,
  targetUid: string,
): Promise<boolean> {
  if (!me || me.status !== "ACTIVE") return false;
  if (isAdminRole(me.role)) return true;
  if (!isManagerRole(me.role)) return false;
  const [target, teamsSnap] = await Promise.all([
    db.doc(`users/${targetUid}`).get(),
    db.collection("teams").get(),
  ]);
  const teams = teamsSnap.docs.map((d) => ({ id: d.id, parentId: (d.data().parentId as string | null) ?? null }));
  return canManageMember(
    { ...me, uid: meUid },
    { uid: targetUid, teamId: (target.data()?.teamId as string | null) ?? null },
    teams,
  );
}
