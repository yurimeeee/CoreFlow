"use client";

import * as React from "react";
import { collection, deleteDoc, doc, getDoc, getDocs, onSnapshot, query, serverTimestamp, setDoc, Timestamp, where, writeBatch } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { useAuthUser } from "@/hooks/useAuthUser";
import { notifyEvent } from "@/lib/integrations/notify";
import { pushInbox } from "@/lib/inbox";
import { auditedWrite } from "../audit";
import { exceedsBalance, leaveBalanceAt } from "@/lib/leavePolicy";
import { localDateStr } from "@/lib/utils";
import { ATT_ROWS } from "../data";
import { COL, attendanceDaysPath, buildAttendanceRows, type AttendanceDayDoc, type AttendanceDoc, type LeaveDoc } from "../firestore";
import { useNow } from "../use-now";
import { two } from "./shared";
import { useCurrentUser } from "./user";

/* ------------------------------------------------------------------ */
/*  출퇴근 (attendance/{uid})                                           */
/* ------------------------------------------------------------------ */

const ATT_DEFAULT = {
  working: false,
  inAt: "--:--",
  outAt: "--:--",
  weekWorked: 0,
  history: ATT_ROWS,
};

export function useAttendance() {
  const { authUser } = useAuthUser();
  const uid = authUser?.uid;
  const [remote, setRemote] = React.useState<AttendanceDoc | null>(null);
  const [local, setLocal] = React.useState(ATT_DEFAULT);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid) return;
    const unsub = onSnapshot(
      doc(firebaseDb(), COL.attendance, uid),
      (snap) => {
        // serverTimestamp() 가 아직 서버에서 확정되기 전(방금 출근 버튼을 누른
        // 직후)에도 null 대신 로컬 추정 시각이 보이도록 "estimate".
        setRemote(
          snap.exists()
            ? ({ uid, ...snap.data({ serverTimestamps: "estimate" }) } as AttendanceDoc)
            : null,
        );
      },
      () => setRemote(null),
    );
    return () => {
      unsub();
      setRemote(null);
    };
  }, [uid]);

  // inTs/outTs(서버 시각)가 있으면 표시 문자열을 그 값으로 계산합니다 —
  // inAt/outAt 문자열은 클라이언트가 임의로 쓸 수 있던 구 필드라 신뢰하지 않음.
  const fmt = (ts: Timestamp | null | undefined, legacy: string | undefined) => {
    if (ts) {
      const d = ts.toDate();
      return `${two(d.getHours())}:${two(d.getMinutes())}`;
    }
    return ts === null ? "--:--" : (legacy ?? "--:--");
  };
  const cur = remote
    ? { ...remote, inAt: fmt(remote.inTs, remote.inAt), outAt: fmt(remote.outTs, remote.outAt) }
    : { ...ATT_DEFAULT, ...local };

  // 일별 기록(attendance/{uid}/days) — 지난 4주치를 구독해 이력·주간 근무시간을 계산
  const [days, setDays] = React.useState<AttendanceDayDoc[] | null>(null);
  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid) return;
    const since = new Date();
    since.setDate(since.getDate() - 28);
    const q = query(
      collection(firebaseDb(), attendanceDaysPath(uid)),
      where("date", ">=", localDateStr(since)),
    );
    const unsub = onSnapshot(
      q,
      (snap) =>
        setDays(
          snap.docs.map((d) => d.data({ serverTimestamps: "estimate" }) as AttendanceDayDoc),
        ),
      () => setDays(null),
    );
    return () => {
      unsub();
      setDays(null);
    };
  }, [uid]);
  // 퇴근 전 오늘 근무시간이 흘러가도록 분 단위로만 다시 계산
  const minute = Math.floor((useNow()?.getTime() ?? 0) / 60_000);
  const daily = React.useMemo(
    () =>
      days && days.length && minute
        ? buildAttendanceRows(
            days.map((d) => ({
              date: d.date,
              inAt: d.inTs?.toDate() ?? null,
              outAt: d.outTs?.toDate() ?? null,
            })),
            new Date(minute * 60_000),
          )
        : null,
    [days, minute],
  );
  const today = days?.find((d) => d.date === localDateStr());

  /** 출퇴근 시각은 서버 시각으로만 기록합니다(firestore.rules 가 inTs/outTs == request.time 강제). */
  const write = React.useCallback(
    async (kind: "in" | "out") => {
      const d = new Date();
      const hhmm = `${two(d.getHours())}:${two(d.getMinutes())}`;
      setLocal((p) =>
        kind === "in"
          ? { ...p, working: true, inAt: hhmm, outAt: "--:--" }
          : { ...p, working: false, outAt: hhmm },
      );
      if (isFirebaseConfigured && uid) {
        const db = firebaseDb();
        const date = localDateStr();
        const batch = writeBatch(db);
        batch.set(
          doc(db, COL.attendance, uid),
          {
            ...(kind === "in"
              ? { working: true, inTs: serverTimestamp(), outTs: null }
              : { working: false, outTs: serverTimestamp() }),
            date,
          },
          { merge: true },
        );
        // 일별 기록: 출근 시각은 그날 첫 출근만 남기고(규칙상 inTs 는 생성 때만),
        // 다시 출근하면 퇴근 시각만 비웁니다. 퇴근은 자정을 넘겨도 출근한 날짜
        // 문서에 찍고, 그 문서가 없으면(배포 전에 출근한 경우) 건너뜁니다.
        if (kind === "in") {
          batch.set(
            doc(db, attendanceDaysPath(uid), date),
            today ? { outTs: null } : { date, inTs: serverTimestamp(), outTs: null },
            { merge: true },
          );
        } else {
          const openDate = (remote?.working && remote.date) || date;
          if (days?.some((d) => d.date === openDate)) {
            batch.update(doc(db, attendanceDaysPath(uid), openDate), {
              outTs: serverTimestamp(),
            });
          }
        }
        await batch.commit();
      }
    },
    [uid, today, remote, days],
  );

  const checkIn = React.useCallback(() => write("in"), [write]);
  const checkOut = React.useCallback(() => write("out"), [write]);

  return {
    working: cur.working,
    inAt: cur.inAt,
    outAt: cur.outAt,
    weekWorked: daily?.weekWorked ?? cur.weekWorked ?? 0,
    history: daily?.rows ?? cur.history ?? ATT_ROWS,
    source: remote ? ("firestore" as const) : ("fallback" as const),
    checkIn,
    checkOut,
  };
}

/* ------------------------------------------------------------------ */
/*  휴가 / 초과근무 신청 (leaves/{id})                                   */
/* ------------------------------------------------------------------ */

/** users/{uid}.joinedAt(Timestamp·Date) → 로컬 "yyyy-mm-dd", 없으면 null */
export function joinedDateStr(v: unknown): string | null {
  if (!v) return null;
  const d =
    v instanceof Date
      ? v
      : typeof (v as { toDate?: unknown }).toDate === "function"
        ? (v as { toDate(): Date }).toDate()
        : null;
  return d && !Number.isNaN(d.getTime()) ? localDateStr(d) : null;
}

export function useLeaves() {
  const { authUser, profile } = useAuthUser();
  const me = useCurrentUser();
  const uid = authUser?.uid;
  const [remote, setRemote] = React.useState<LeaveDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  const [added, setAdded] = React.useState<LeaveDoc[]>([]);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid) return;
    const q = query(collection(firebaseDb(), COL.leaves), where("uid", "==", uid));
    const unsub = onSnapshot(
      q,
      (snap) => {
        setRemote(snap.docs.map((d) => ({ id: d.id, ...d.data() }) as LeaveDoc));
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, [uid]);

  const data = React.useMemo(() => {
    const extra = added.filter((a) => !remote.some((r) => r.id === a.id));
    return [...remote, ...extra].sort((a, b) => b.order - a.order);
  }, [remote, added]);

  const joined = joinedDateStr(profile?.joinedAt);
  // 오늘이 속한 부여 기간의 현황 — 신청 검사는 balanceAt(신청 시작일)로
  const today = localDateStr();
  const balance = React.useMemo(() => leaveBalanceAt(joined, data, today), [joined, data, today]);
  const balanceAt = React.useCallback((at: string) => leaveBalanceAt(joined, data, at), [joined, data]);

  const addLeave = React.useCallback(
    async (input: {
      kind: string;
      start: string;
      end: string;
      days: number;
      hours?: number;
      reason: string;
    }) => {
      const id = String(Date.now());
      const now = new Date();
      const payload: Omit<LeaveDoc, "id"> = {
        uid: uid ?? "local",
        who: me.name,
        kind: input.kind,
        start: input.start,
        end: input.end,
        days: input.days,
        hours: input.hours ?? 0,
        reason: input.reason,
        status: "대기",
        order: now.getTime(),
      };
      setAdded((p) => [...p, { id, ...payload }]);
      if (isFirebaseConfigured && uid) {
        await setDoc(doc(firebaseDb(), COL.leaves, id), payload);
      }
      if (isFirebaseConfigured && uid) notifyEvent("leave_requested", id).catch(() => {});
      return id;
    },
    [uid, me.name],
  );

  const cancelLeave = React.useCallback(async (id: string) => {
    setAdded((p) => p.filter((l) => l.id !== id));
    if (isFirebaseConfigured) {
      await deleteDoc(doc(firebaseDb(), COL.leaves, id));
    }
  }, []);

  return { data, loading, balance, balanceAt, addLeave, cancelLeave };
}

/**
 * 결재자(관리자) 관점의 연차·근태 승인 대기 목록.
 * 관리자만 `status == "대기"` 전체 쿼리 가능 (leaves 규칙: isAdmin).
 */
export function usePendingLeaves() {
  const { profile } = useAuthUser();
  const isAdmin =
    profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  const [data, setData] = React.useState<LeaveDoc[]>([]);
  const [loaded, setLoaded] = React.useState(false);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !isAdmin) return;
    const q = query(
      collection(firebaseDb(), COL.leaves),
      where("status", "==", "대기"),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(
          snap.docs
            .map((d) => ({ id: d.id, ...d.data() }) as LeaveDoc)
            .sort((a, b) => b.order - a.order),
        );
        setLoaded(true);
      },
      () => setLoaded(true),
    );
    return unsub;
  }, [isAdmin]);

  const decide = React.useCallback(
    async (id: string, status: "승인" | "반려") => {
      const target = data.find((l) => l.id === id);
      if (isFirebaseConfigured) {
        if (status === "승인" && target) {
          const snap = await getDocs(
            query(collection(firebaseDb(), COL.leaves), where("uid", "==", target.uid)),
          );
          const userLeaves = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as LeaveDoc);
          // 신청자의 입사일 기준, 그 휴가가 속한 부여 기간으로 계산합니다
          const owner = await getDoc(doc(firebaseDb(), COL.users, target.uid));
          const joined = joinedDateStr(owner.data()?.joinedAt);
          if (exceedsBalance(joined, target, userLeaves)) {
            const { remaining } = leaveBalanceAt(
              joined,
              userLeaves.filter((l) => l.id !== id),
              target.start,
            );
            throw new Error(
              `${target.who}님의 잔여 연차(${remaining}일)보다 신청 일수(${target.days}일)가 많아 승인할 수 없습니다.`,
            );
          }
        }
        await auditedWrite(
          {
            action: status === "승인" ? "leave.approve" : "leave.reject",
            targets: [`leaves/${id}`],
            summary: target
              ? `${target.who}님 ${target.kind} ${status} (${target.start} ~ ${target.end}, ${target.days}일)`
              : `연차 ${status}`,
          },
          (b) => b.update(doc(firebaseDb(), COL.leaves, id), { status }),
        );
      }
      setData((p) => p.filter((l) => l.id !== id));
      if (target && isFirebaseConfigured) {
        notifyEvent("leave_decided", id).catch(() => {});
        void pushInbox("leave_decided", id);
      }
    },
    [data],
  );

  return {
    isAdmin,
    data: isAdmin ? data : [],
    loading: isAdmin && isFirebaseConfigured && !loaded,
    approve: (id: string) => decide(id, "승인"),
    reject: (id: string) => decide(id, "반려"),
  };
}
