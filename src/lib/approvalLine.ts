/**
 * 양식별 기본 결재선 — workspace/main.approvalLines[양식 이름].
 *
 * 관리자가 양식마다 결재 단계를 정해 두면, 기안 화면이 양식을 고를 때
 * 기안자에 맞게 풀어서 결재선을 미리 채웁니다(기안자는 그대로 고칠 수 있음).
 *
 * - manager   기안자의 직속 상사 (users.managerId)
 * - manager2  직속 상사의 상사
 * - user      지정한 구성원
 *
 * 기안자 본인·퇴사자·가계정·찾을 수 없는 사람은 건너뛰고, 같은 사람이
 * 두 번 나오면 처음 한 번만 넣습니다.
 */

export type ApprovalLineStep = { type: "manager" } | { type: "manager2" } | { type: "user"; uid: string };

export type ApprovalLines = Record<string, ApprovalLineStep[]>;

/** 결재 단계 최대 수 */
export const MAX_LINE_STEPS = 6;

export interface LinePerson {
  id: string;
  name: string;
  role: string;
  /** 직속 상사 uid */
  boss: string | null;
  placeholder?: boolean;
}

export const STEP_LABEL: Record<"manager" | "manager2", string> = {
  manager: "직속 상사",
  manager2: "상사의 상사",
};

/** Firestore 에서 읽은 값을 믿을 수 있는 모양만 남깁니다 */
export function sanitizeLines(raw: unknown): ApprovalLines {
  if (!raw || typeof raw !== "object") return {};
  const out: ApprovalLines = {};
  for (const [form, steps] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(steps)) continue;
    const clean = steps
      .filter((s): s is ApprovalLineStep => {
        const t = (s as { type?: unknown })?.type;
        if (t === "manager" || t === "manager2") return true;
        return t === "user" && typeof (s as { uid?: unknown }).uid === "string" && !!(s as { uid: string }).uid;
      })
      .map((s) => (s.type === "user" ? { type: "user" as const, uid: s.uid } : { type: s.type }))
      .slice(0, MAX_LINE_STEPS);
    if (clean.length) out[form] = clean;
  }
  return out;
}

/** 단계 → 실제 결재자. 기안자 기준으로 풀고, 못 푸는 단계는 빠집니다. */
export function resolveApprovalLine(
  steps: ApprovalLineStep[] | undefined,
  authorUid: string | null,
  people: LinePerson[],
): { uid: string; label: string }[] {
  if (!steps?.length) return [];
  const byId = new Map(people.map((p) => [p.id, p]));
  const author = authorUid ? byId.get(authorUid) : undefined;
  const manager = author?.boss ? byId.get(author.boss) : undefined;
  const out: { uid: string; label: string }[] = [];
  for (const s of steps) {
    const p =
      s.type === "manager"
        ? manager
        : s.type === "manager2"
          ? manager?.boss
            ? byId.get(manager.boss)
            : undefined
          : byId.get(s.uid);
    if (!p || p.placeholder || p.id === authorUid || out.some((o) => o.uid === p.id)) continue;
    out.push({ uid: p.id, label: p.role ? `${p.name} ${p.role}` : p.name });
  }
  return out;
}
