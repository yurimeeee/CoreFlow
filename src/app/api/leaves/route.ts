import { NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { firebaseAdmin } from "@/lib/firebaseAdmin";
import { isValidTimeZone } from "@/lib/attendanceExport";
import { exceedsBalance, leaveBalanceAt } from "@/lib/leavePolicy";
import { canManageMember, isAdminRole, isManagerRole } from "@/lib/roles";
import type { UserDoc } from "@/types/user";

/**
 * 연차·초과근무 승인 대기 목록과 승인/반려 — 관리자와 매니저.
 *
 * 관리자는 전체, 매니저는 소속 팀과 하위 팀 구성원(본인 제외)의 신청만
 * 다룹니다. 매니저 범위는 보안 규칙으로 표현하기 어려워(신청 문서에 팀이
 * 없음) 서버가 판정하고, 결정은 감사 로그와 같은 배치로 씁니다.
 * 승인할 때는 신청자의 입사일 기준 잔여 연차를 서버가 다시 계산합니다.
 *
 * GET               → { ok, items: 대기 중인 신청[] }
 * POST { id, status: "승인" | "반려", tz? } → { ok } | 409 exceeds { remaining }
 */

function fail(error: string, status: number, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ ok: false, error, ...extra }, { status });
}

type Team = { id: string; parentId: string | null };
type Leave = {
  id: string;
  uid: string;
  who?: string;
  kind: string;
  start: string;
  end: string;
  days: number;
  hours?: number;
  reason?: string;
  status: string;
  order?: number;
};

/** 호출자 확인 — 관리자·매니저이고 (2FA를 켰다면) 2FA 세션이어야 합니다 */
type Caller =
  | { error: NextResponse }
  | { error?: undefined; db: NonNullable<ReturnType<typeof firebaseAdmin>>["db"]; me: UserDoc & { uid: string } };

async function caller(req: Request): Promise<Caller> {
  const admin = firebaseAdmin();
  if (!admin) return { error: fail("not_configured", 503) };
  const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return { error: fail("unauthenticated", 401) };
  let uid: string;
  let tfa: unknown;
  try {
    const decoded = await admin.auth.verifyIdToken(token);
    uid = decoded.uid;
    tfa = decoded.twoFactorId;
  } catch {
    return { error: fail("unauthenticated", 401) };
  }
  const me = (await admin.db.doc(`users/${uid}`).get()).data() as UserDoc | undefined;
  if (!me || me.status !== "ACTIVE" || !(isAdminRole(me.role) || isManagerRole(me.role)))
    return { error: fail("forbidden", 403) };
  if (me.twoFactorId && tfa !== me.twoFactorId) return { error: fail("forbidden", 403) };
  return { db: admin.db, me: { ...me, uid } };
}

async function loadTeams(db: NonNullable<ReturnType<typeof firebaseAdmin>>["db"]): Promise<Team[]> {
  const snap = await db.collection("teams").get();
  return snap.docs.map((d) => ({ id: d.id, parentId: (d.data().parentId as string | null) ?? null }));
}

/** 입사일(Timestamp) → 그 시간대의 yyyy-mm-dd */
function joinedStr(v: unknown, tz: string): string | null {
  const d =
    v instanceof Date
      ? v
      : v && typeof (v as { toDate?: unknown }).toDate === "function"
        ? (v as { toDate(): Date }).toDate()
        : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export async function GET(req: Request) {
  const c = await caller(req);
  if (c.error) return c.error;
  const { db, me } = c;

  const snap = await db.collection("leaves").where("status", "==", "대기").get();
  let items: Leave[] = snap.docs.map((d) => ({ ...(d.data() as Omit<Leave, "id">), id: d.id }));
  if (!isAdminRole(me.role)) {
    const [teams, usersSnap] = await Promise.all([loadTeams(db), db.collection("users").get()]);
    const teamOf = new Map(usersSnap.docs.map((d) => [d.id, (d.data().teamId as string | null) ?? null]));
    items = items.filter((l) => canManageMember(me, { uid: l.uid, teamId: teamOf.get(l.uid) ?? null }, teams));
  }
  items.sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
  return NextResponse.json({ ok: true, items });
}

export async function POST(req: Request) {
  const c = await caller(req);
  if (c.error) return c.error;
  const { db, me } = c;

  let body: { id?: unknown; status?: unknown; tz?: unknown };
  try {
    body = await req.json();
  } catch {
    return fail("invalid_json", 400);
  }
  const id = typeof body.id === "string" && /^[\w-]{1,128}$/.test(body.id) ? body.id : null;
  const status = body.status === "승인" || body.status === "반려" ? body.status : null;
  const tz = typeof body.tz === "string" && isValidTimeZone(body.tz) ? body.tz : "Asia/Seoul";
  if (!id || !status) return fail("invalid_body", 400);

  const ref = db.doc(`leaves/${id}`);
  const snap = await ref.get();
  if (!snap.exists) return fail("not_found", 404);
  const leave = { ...(snap.data() as Omit<Leave, "id">), id };
  if (leave.status !== "대기") return fail("already_decided", 409);

  const [owner, teams] = await Promise.all([
    db.doc(`users/${leave.uid}`).get().then((s) => s.data() as UserDoc | undefined),
    loadTeams(db),
  ]);
  if (!canManageMember(me, { uid: leave.uid, teamId: owner?.teamId ?? null }, teams)) return fail("forbidden", 403);

  if (status === "승인") {
    const all = await db.collection("leaves").where("uid", "==", leave.uid).get();
    const userLeaves = all.docs.map((d) => ({ ...(d.data() as Omit<Leave, "id">), id: d.id }));
    const joined = joinedStr(owner?.joinedAt, tz);
    if (exceedsBalance(joined, leave, userLeaves)) {
      const { remaining } = leaveBalanceAt(
        joined,
        userLeaves.filter((l) => l.id !== id),
        leave.start,
      );
      return fail("exceeds", 409, { remaining, days: leave.days, who: leave.who ?? owner?.name ?? "" });
    }
  }

  const who = leave.who || owner?.name || "구성원";
  const batch = db.batch();
  // 그 사이 다른 결재자가 결정했으면 덮어쓰지 않습니다
  batch.update(ref, { status }, snap.updateTime ? { lastUpdateTime: snap.updateTime } : {});
  batch.create(db.collection("auditLogs").doc(), {
    actorUid: me.uid,
    action: status === "승인" ? "leave.approve" : "leave.reject",
    targets: [`leaves/${id}`],
    summary: `${who}님 ${leave.kind} ${status} (${leave.start} ~ ${leave.end}, ${leave.days}일)${
      isAdminRole(me.role) ? "" : " · 매니저"
    }`,
    at: FieldValue.serverTimestamp(),
  });
  try {
    await batch.commit();
  } catch {
    return fail("conflict", 409);
  }
  return NextResponse.json({ ok: true });
}
