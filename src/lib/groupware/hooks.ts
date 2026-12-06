"use client";

import * as React from "react";
import {
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  type Query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import {
  getDownloadURL,
  ref as storageRef,
  uploadBytes,
} from "firebase/storage";
import { signOut } from "firebase/auth";
import {
  firebaseAuth,
  firebaseDb,
  firebaseStorage,
  isFirebaseConfigured,
} from "@/lib/firebase";
import { useAuthUser } from "@/hooks/useAuthUser";
import { clearTwoFactorVerified } from "@/lib/twoFactorSession";
import { adoptTwoFactorToken, twoFactorApi } from "@/lib/twoFactorApi";
import { notifyEvent } from "@/lib/integrations/notify";
import { pushInbox } from "@/lib/inbox";
import { getReadIds, saveReadIds } from "@/lib/notificationRead";
import type { InboxCat } from "@/app/api/notifications/route";
import { auditedWrite, clip, contentWrite, type AuditEntry } from "./audit";
import { exceedsBalance, leaveBalanceAt } from "@/lib/leavePolicy";
import { createGoogleCalendarEvent } from "@/lib/googleCalendar";
import { localDateStr } from "@/lib/utils";
import {
  delegationEnding,
  delegationLastDay,
  delegationRange,
  isActiveDelegation,
  type DelegationDoc,
} from "@/lib/delegation";
import type { UserDoc } from "@/types/user";
import {
  APPROVAL_ROWS,
  ATT_ROWS,
  BOARD,
  NOTICE_ALL,
  NOTICE_PINNED,
  type Person,
} from "./data";
import {
  CHAT_FILE_MAX_BYTES,
  CHAT_FILE_MAX_MB,
  COL,
  EVENT_CATEGORIES,
  TASK_COLUMNS,
  approvalCommentsPath,
  attendanceDaysPath,
  buildAttendanceRows,
  buildSeed,
  chatMessagesPath,
  dmChatId,
  isNoticeUnread,
  losesBookingRace,
  noticeCommentsPath,
  taskCommentsPath,
  type ApprovalCommentDoc,
  type ApprovalDoc,
  type AttendanceDayDoc,
  type AttendanceDoc,
  type BookingDoc,
  type ChatDoc,
  type ChatMessageDoc,
  type EventDoc,
  type IntegrationSecretsDoc,
  type LeaveDoc,
  type NoticeCommentDoc,
  type NoticeDoc,
  type SessionDoc,
  type TaskCommentDoc,
  type TaskDoc,
  type TeamDoc,
  type WorkspaceDoc,
} from "./firestore";
import { useNow } from "./use-now";

const two = (n: number) => String(n).padStart(2, "0");

/* ------------------------------------------------------------------ */
/*  현재 로그인 사용자 (프로필 우선, 이메일 앞부분으로 폴백)             */
/* ------------------------------------------------------------------ */

export function useCurrentUser() {
  const { authUser, profile, loading, logout } = useAuthUser();
  const { teams } = useTeams();
  const email = profile?.email ?? authUser?.email ?? null;
  const name =
    profile?.name ||
    authUser?.displayName ||
    (email ? email.split("@")[0] : "게스트");
  const team = teams.find((t) => t.id === profile?.teamId)?.name ?? "";
  return {
    uid: authUser?.uid ?? null,
    teamId: profile?.teamId ?? null,
    name,
    role: profile?.position ?? "",
    team,
    email,
    initial: name.charAt(0).toUpperCase(),
    isAuthed: !!authUser,
    loading,
    logout,
  };
}

/* ------------------------------------------------------------------ */
/*  제네릭 실시간 컬렉션 훅 (Firestore → 정적 데이터 폴백)               */
/* ------------------------------------------------------------------ */

type Source = "firestore" | "fallback";

function useGwCollection<T>(
  collectionName: string,
  fallback: T[],
  orderField = "order",
): { data: T[]; loading: boolean; source: Source } {
  const [state, setState] = React.useState<{
    data: T[];
    loading: boolean;
    source: Source;
  }>({ data: fallback, loading: isFirebaseConfigured, source: "fallback" });

  React.useEffect(() => {
    if (!isFirebaseConfigured) return;
    const q = query(
      collection(firebaseDb(), collectionName),
      orderBy(orderField),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        if (snap.empty) {
          setState({ data: fallback, loading: false, source: "fallback" });
          return;
        }
        setState({
          data: snap.docs.map((d) => ({ id: d.id, ...d.data() }) as T),
          loading: false,
          source: "firestore",
        });
      },
      () => setState({ data: fallback, loading: false, source: "fallback" }),
    );
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collectionName, orderField]);

  return state;
}

/* ------------------------------------------------------------------ */
/*  공지사항                                                            */
/* ------------------------------------------------------------------ */

const NOTICE_FALLBACK: NoticeDoc[] = [
  ...NOTICE_PINNED.map((p, i) => ({
    id: `pinned-${i}`,
    cat: p.tag,
    title: p.title,
    author: p.author,
    date: p.date.slice(5),
    views: Number(p.views),
    attach: true,
    pinned: true,
    body: p.body,
    order: i,
    icon: p.icon,
    accent: p.accent,
    titleColor: p.titleColor,
    bg: p.bg,
    border: p.border,
    chip: p.chip,
  })),
  ...NOTICE_ALL.map((n, i) => ({ ...n, id: `n-${i}`, pinned: false, order: i })),
];

/**
 * notices 컬렉션 구독 — 관리자는 전체, 일반 사용자는 "게시된 공지 +
 * 본인이 작성한 공지(임시저장 포함)"만 구독합니다.
 *
 * firestore.rules의 notices read 규칙이 draft는 작성자 본인/관리자만
 * 보이도록 좁혀져 있어(예전엔 "로그인만 하면 허용"이라 다른 사람의 임시
 * 저장 공지도 전역 검색·URL 직접 접속으로 열람 가능했음), where 없이
 * 컬렉션 전체를 구독하면 draft 문서가 하나라도 있는 순간 list 쿼리
 * 자체가 거부됩니다(approvals와 동일한 이유 — hooks.ts의
 * useApprovalCollection 주석 참고). 그래서 where로 범위를 증명할 수
 * 있는 쿼리 두 개로 나눠 구독합니다.
 */
function useNoticeCollection(): { data: NoticeDoc[]; loading: boolean } {
  const { authUser, profile, loading: authLoading } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  const uid = authUser?.uid ?? null;

  const [state, setState] = React.useState<{ data: NoticeDoc[]; loading: boolean }>({
    data: NOTICE_FALLBACK,
    loading: isFirebaseConfigured,
  });

  React.useEffect(() => {
    if (!isFirebaseConfigured) return;
    if (authLoading || !uid) return;

    if (isAdmin) {
      const q = query(collection(firebaseDb(), COL.notices), orderBy("order"));
      return onSnapshot(
        q,
        (snap) => {
          setState(
            snap.empty
              ? { data: NOTICE_FALLBACK, loading: false }
              : {
                  data: snap.docs.map((d) => ({ id: d.id, ...d.data() }) as NoticeDoc),
                  loading: false,
                },
          );
        },
        () => setState({ data: NOTICE_FALLBACK, loading: false }),
      );
    }

    type SliceKey = "published" | "authored";
    const slices: Record<SliceKey, NoticeDoc[]> = { published: [], authored: [] };
    const loaded: Record<SliceKey, boolean> = { published: false, authored: false };

    const emit = () => {
      if (!loaded.published || !loaded.authored) return;
      const merged = new Map<string, NoticeDoc>();
      for (const list of Object.values(slices)) {
        for (const d of list) merged.set(d.id, d);
      }
      const list = Array.from(merged.values()).sort((a, b) => a.order - b.order);
      setState(list.length ? { data: list, loading: false } : { data: NOTICE_FALLBACK, loading: false });
    };

    const subscribe = (key: SliceKey, q: Query) =>
      onSnapshot(
        q,
        (snap) => {
          slices[key] = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as NoticeDoc);
          loaded[key] = true;
          emit();
        },
        () => {
          loaded[key] = true;
          emit();
        },
      );

    const unsubs = [
      subscribe("published", query(collection(firebaseDb(), COL.notices), where("status", "!=", "draft"))),
      subscribe("authored", query(collection(firebaseDb(), COL.notices), where("authorUid", "==", uid))),
    ];
    return () => unsubs.forEach((u) => u());
  }, [isAdmin, uid, authLoading]);

  return state;
}

export function useNotices() {
  const state = useNoticeCollection();
  const me = useCurrentUser();

  /** draft=true면 임시저장(본인에게만 보이고 전사 알림도 안 나감) */
  const addNotice = React.useCallback(
    async (
      input: { cat: string; title: string; body: string; pinned: boolean },
      draft: boolean,
    ) => {
      if (!isFirebaseConfigured) return;
      const id = String(Date.now());
      const now = new Date();
      const date = `${two(now.getMonth() + 1)}.${two(now.getDate())}`;
      const author = me.role ? `${me.name} ${me.role}` : me.name;
      await setDoc(doc(firebaseDb(), COL.notices, id), {
        cat: input.cat,
        title: input.title,
        body: input.body,
        author,
        ...(me.uid ? { authorUid: me.uid } : {}),
        date,
        views: 0,
        attach: false,
        pinned: input.pinned,
        comments: 0,
        status: draft ? "draft" : "published",
        order: -now.getTime(), // 최신 글이 위로 오도록
      });
      if (!draft) notifyEvent("notice_published", id).catch(() => {});
      return id;
    },
    [me.name, me.role, me.uid],
  );

  /**
   * 임시저장한 글을 계속 수정하거나(draft=true), 최종 게시(draft=false)합니다.
   * 이미 게시된 공지를 다시 수정할 때는 announce=false로 넘겨 Slack 재알림 없이
   * 내용만 갱신합니다(announce 기본값은 !draft — 임시저장→최초 게시 전환 시엔 알림).
   */
  const updateNotice = React.useCallback(
    async (
      id: string,
      input: { cat: string; title: string; body: string; pinned: boolean },
      draft: boolean,
      announce: boolean = !draft,
    ) => {
      if (!isFirebaseConfigured) return;
      const patch: Partial<NoticeDoc> = {
        cat: input.cat,
        title: input.title,
        body: input.body,
        pinned: input.pinned,
        status: draft ? "draft" : "published",
        // 게시(또는 게시된 글 재수정) 시 읽음 기록을 비워 모두에게 다시
        // "안 읽음"으로 보이게 합니다 — 예전엔 문서당 하나뿐인 unread 필드를
        // true로 되돌리는 방식이었는데, 이제는 사용자별 readByUids라 빈
        // 배열로 리셋하는 것이 동일한 효과입니다.
        ...(draft ? {} : { readByUids: [] }),
      };
      await updateDoc(doc(firebaseDb(), COL.notices, id), patch);
      if (announce) notifyEvent("notice_published", id).catch(() => {});
    },
    [],
  );

  return { ...state, addNotice, updateNotice };
}

/**
 * 공지 1건 구독 — approvals의 useApprovalDoc과 동일하게 단건 문서를 직접
 * 구독합니다(목록 전체를 받아와 find하지 않음). draft인 남의 공지는
 * firestore.rules가 단건 조회에서도 막으므로, 전체를 받아올 필요가
 * 없을뿐더러 받아와서도 안 됩니다.
 */
export function useNoticeDoc(id: string) {
  const { authUser } = useAuthUser();
  const uid = authUser?.uid ?? null;
  const [remote, setRemote] = React.useState<NoticeDoc | null | undefined>(() =>
    isFirebaseConfigured ? undefined : (NOTICE_FALLBACK.find((n) => n.id === id) ?? null),
  );

  React.useEffect(() => {
    if (!isFirebaseConfigured || !id) return;
    const unsub = onSnapshot(
      doc(firebaseDb(), COL.notices, id),
      (snap) =>
        setRemote(snap.exists() ? ({ id: snap.id, ...snap.data() } as NoticeDoc) : null),
      () => setRemote(null),
    );
    return () => {
      unsub();
      setRemote(undefined);
    };
  }, [id]);

  const fallback = NOTICE_FALLBACK.find((n) => n.id === id) ?? null;
  const notice =
    remote === undefined ? (isFirebaseConfigured ? null : fallback) : (remote ?? fallback);
  const loading = isFirebaseConfigured && remote === undefined;

  React.useEffect(() => {
    if (!isFirebaseConfigured || !id || !uid) return;
    updateDoc(doc(firebaseDb(), COL.notices, id), {
      views: increment(1),
      readByUids: arrayUnion(uid),
    }).catch(() => {});
  }, [id, uid]);

  return { notice, loading };
}

/** 공지 댓글 — notices/{id}/comments 서브컬렉션 */
export function useNoticeComments(noticeId: string) {
  const me = useCurrentUser();
  const { authUser, profile } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  const [data, setData] = React.useState<NoticeCommentDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  const [added, setAdded] = React.useState<NoticeCommentDoc[]>([]);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !noticeId) return;
    const q = query(
      collection(firebaseDb(), noticeCommentsPath(noticeId)),
      orderBy("order"),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(
          snap.docs.map((d) => ({ id: d.id, ...d.data() }) as NoticeCommentDoc),
        );
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, [noticeId]);

  const comments = React.useMemo(() => {
    const extra = added.filter((a) => !data.some((d) => d.id === a.id));
    return [...data, ...extra].sort((a, b) => a.order - b.order);
  }, [data, added]);

  const addComment = React.useCallback(
    async (body: string) => {
      const text = body.trim();
      if (!text) return;
      const id = String(Date.now());
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const at = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(
        now.getDate(),
      )} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const payload: Omit<NoticeCommentDoc, "id"> = {
        uid: authUser?.uid ?? "local",
        author: me.name,
        role: me.role,
        body: text,
        at,
        order: now.getTime(),
      };
      setAdded((p) => [...p, { id, ...payload }]);
      if (isFirebaseConfigured) {
        await setDoc(
          doc(firebaseDb(), noticeCommentsPath(noticeId), id),
          payload,
        );
        void pushInbox("comment_added", `notices:${noticeId}:${id}`);
        await updateDoc(doc(firebaseDb(), COL.notices, noticeId), {
          comments: increment(1),
        }).catch(() => {});
      }
    },
    [noticeId, me.name, me.role, authUser?.uid],
  );

  /** 본인 댓글만 — Firestore 규칙도 uid == 본인만 허용 */
  const updateComment = React.useCallback(
    async (commentId: string, body: string) => {
      const text = body.trim();
      if (!text || !isFirebaseConfigured) return;
      await updateDoc(doc(firebaseDb(), noticeCommentsPath(noticeId), commentId), {
        body: text,
        edited: true,
      });
    },
    [noticeId],
  );

  /** 본인 댓글, 또는 관리자(감사 로그와 함께) — Firestore 규칙에서 함께 검증 */
  const removeComment = React.useCallback(
    async (commentId: string) => {
      if (!isFirebaseConfigured) return;
      const path = `${noticeCommentsPath(noticeId)}/${commentId}`;
      const c = comments.find((x) => x.id === commentId);
      await contentWrite(commentDeleteAudit(path, "공지", c, authUser?.uid ?? null, isAdmin), (b) =>
        b.delete(doc(firebaseDb(), path)),
      );
      await updateDoc(doc(firebaseDb(), COL.notices, noticeId), {
        comments: increment(-1),
      }).catch(() => {});
    },
    [noticeId, comments, authUser?.uid, isAdmin],
  );

  return {
    comments,
    loading,
    addComment,
    updateComment,
    removeComment,
    myUid: authUser?.uid ?? null,
    isAdmin,
  };
}

/* ------------------------------------------------------------------ */
/*  Task                                                               */
/* ------------------------------------------------------------------ */

const TASK_FALLBACK: TaskDoc[] = BOARD.flatMap((col) =>
  col.items.map((t, i) => ({
    id: String(t.id),
    colKey: col.key,
    tag: t.tag,
    title: t.title,
    who: t.who,
    dday: t.dday,
    done: t.done,
    total: t.total,
    order: i,
  })),
);

export interface TaskInput {
  colKey: string;
  tag: string;
  title: string;
  desc: string;
  who: string;
  assigneeId: string | null;
  teamId: string | null;
  startDate: string; // yyyy-mm-dd ("" = 미설정)
  dueDate: string; // yyyy-mm-dd ("" = 미설정)
  time: string; // HH:MM ("" = 미설정)
}

const TASK_DONE_COL = TASK_COLUMNS[TASK_COLUMNS.length - 1].key;

/** dueDate 기준 D-day 라벨 계산 (완료 컬럼이면 항상 "완료") */
function computeDday(colKey: string, dueDate?: string, fallback = "D-7"): string {
  if (colKey === TASK_DONE_COL) return "완료";
  if (!dueDate) return fallback;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(`${dueDate}T00:00:00`);
  const diff = Math.round((due.getTime() - today.getTime()) / 86_400_000);
  if (diff === 0) return "D-Day";
  return diff > 0 ? `D-${diff}` : `D+${Math.abs(diff)}`;
}

/** 관리자가 남의 댓글을 지울 때 남길 감사 로그 — 내 댓글이면 null */
function commentDeleteAudit(
  path: string,
  where: string,
  c: { uid: string; author: string; body: string } | undefined,
  myUid: string | null,
  isAdmin: boolean,
): AuditEntry | null {
  if (!isAdmin || !c || c.uid === myUid) return null;
  return {
    action: "content.comment_delete",
    targets: [path],
    summary: `${where} 댓글 삭제 · ${c.author}: "${clip(c.body, 80)}"`,
    detail: { uid: c.uid, body: clip(c.body, 300) },
  };
}

/**
 * 보안 규칙(tasks)과 같은 기준의 "내 카드" — 내용·진행 상태 수정은 만든
 * 사람·담당자, 삭제는 만든 사람. 관리자가 그 밖의 카드를 바꾸면 감사 로그를
 * 함께 남깁니다.
 */
export function ownsTask(t: Pick<TaskDoc, "createdBy" | "assigneeId">, uid: string | null, op: "update" | "delete") {
  if (!uid) return false;
  return op === "delete" ? t.createdBy === uid : t.createdBy === uid || t.assigneeId === uid;
}

export function useTasks() {
  const state = useGwCollection<TaskDoc>(COL.tasks, TASK_FALLBACK);
  const me = useCurrentUser();
  const { profile } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  // 낙관적 오버레이 (Firebase 미설정 시엔 이게 유일한 저장소)
  const [overlay, setOverlay] = React.useState<Record<string, Partial<TaskDoc> | null>>(
    {},
  );
  const [added, setAdded] = React.useState<TaskDoc[]>([]);

  const data = React.useMemo(() => {
    const base = state.data
      .map((t) => (overlay[t.id] ? { ...t, ...overlay[t.id] } : t))
      .filter((t): t is TaskDoc => overlay[t.id] !== null);
    const extra = added
      .filter((a) => !state.data.some((t) => t.id === a.id) && overlay[a.id] !== null)
      .map((a) => (overlay[a.id] ? { ...a, ...overlay[a.id] } : a));
    return [...base, ...extra].map((t) => ({
      ...t,
      dday: t.dueDate ? computeDday(t.colKey, t.dueDate) : computeDday(t.colKey, undefined, t.dday),
    }));
  }, [state.data, overlay, added]);

  const addTask = React.useCallback(
    async (input: TaskInput) => {
      const id = String(Date.now());
      const order =
        Math.max(
          -1,
          ...data.filter((t) => t.colKey === input.colKey).map((t) => t.order),
        ) + 1;
      const payload: Omit<TaskDoc, "id"> = {
        colKey: input.colKey,
        tag: input.tag.trim() || "기획",
        title: input.title.trim(),
        desc: input.desc.trim(),
        who: input.who.trim() || me.name,
        assigneeId: input.assigneeId,
        teamId: input.teamId,
        startDate: input.startDate,
        dueDate: input.dueDate,
        time: input.time,
        dday: computeDday(input.colKey, input.dueDate),
        done: 0,
        total: 3,
        order,
        ...(me.uid ? { createdBy: me.uid } : {}),
      };
      setAdded((p) => [...p, { id, ...payload }]);
      if (isFirebaseConfigured) {
        await setDoc(doc(firebaseDb(), COL.tasks, id), payload);
        if (input.assigneeId && input.assigneeId !== me.uid) void pushInbox("task_assigned", id);
      }
    },
    [me.name, me.uid, data],
  );

  /** 관리자가 남의 카드를 바꿀 때만 감사 로그 항목, 아니면 null */
  const taskAudit = React.useCallback(
    (
      tasks: TaskDoc[],
      action: "content.task_update" | "content.task_delete",
      verb: string,
    ): AuditEntry | null => {
      const others = tasks.filter(
        (t) => !ownsTask(t, me.uid, action === "content.task_delete" ? "delete" : "update"),
      );
      if (!isAdmin || others.length === 0) return null;
      const first = others[0];
      return {
        action,
        targets: others.map((t) => `${COL.tasks}/${t.id}`),
        summary:
          others.length === 1
            ? `Task "${clip(first.title)}" ${verb} (담당 ${first.who || "없음"})`
            : `Task "${clip(first.title)}" 외 ${others.length - 1}건 ${verb}`,
        detail: {
          tasks: others.map((t) => ({ id: t.id, title: clip(t.title, 120), createdBy: t.createdBy ?? null, assigneeId: t.assigneeId ?? null, colKey: t.colKey })),
        },
      };
    },
    [isAdmin, me.uid],
  );

  /** 카드 여러 장 patch 를 한 배치로 — order 만 바꾸는 카드는 감사 대상이 아닙니다 */
  const writeTasks = React.useCallback(
    async (patches: Record<string, Partial<TaskDoc>>, verb: string) => {
      const changed = Object.entries(patches)
        .filter(([, p]) => Object.keys(p).some((k) => k !== "order"))
        .map(([id]) => data.find((t) => t.id === id))
        .filter((t): t is TaskDoc => !!t);
      await contentWrite(taskAudit(changed, "content.task_update", verb), (b) => {
        for (const [id, p] of Object.entries(patches)) b.update(doc(firebaseDb(), COL.tasks, id), p);
      });
    },
    [data, taskAudit],
  );

  const saveTask = React.useCallback(async (id: string, input: TaskInput) => {
    const patch: Partial<TaskDoc> = {
      tag: input.tag.trim() || "기획",
      title: input.title.trim(),
      desc: input.desc.trim(),
      who: input.who.trim(),
      assigneeId: input.assigneeId,
      teamId: input.teamId,
      startDate: input.startDate,
      dueDate: input.dueDate,
      time: input.time,
    };
    setOverlay((p) => ({ ...p, [id]: { ...p[id], ...patch } }));
    if (isFirebaseConfigured) {
      await writeTasks({ [id]: patch }, "수정");
      // 담당자가 그대로면 서버가 같은 알림(같은 key)을 다시 만들지 않습니다
      if (input.assigneeId && input.assigneeId !== me.uid) void pushInbox("task_assigned", id);
    }
  }, [me.uid, writeTasks]);

  const removeTask = React.useCallback(async (id: string) => {
    const target = data.find((t) => t.id === id);
    setOverlay((p) => ({ ...p, [id]: null }));
    setAdded((p) => p.filter((t) => t.id !== id));
    if (isFirebaseConfigured) {
      await contentWrite(target ? taskAudit([target], "content.task_delete", "삭제") : null, (b) =>
        b.delete(doc(firebaseDb(), COL.tasks, id)),
      );
    }
  }, [data, taskAudit]);

  const toggleDone = React.useCallback(async (t: TaskDoc) => {
    const nextDone = t.done === t.total ? 0 : t.total;
    setOverlay((p) => ({ ...p, [t.id]: { ...p[t.id], done: nextDone } }));
    if (isFirebaseConfigured) {
      await writeTasks({ [t.id]: { done: nextDone } }, nextDone ? "완료 처리" : "완료 취소");
    }
  }, [writeTasks]);

  /** 칸반 카드 클릭 시 다음 단계 컬럼으로 이동 (마지막 → 처음) */
  const moveTask = React.useCallback(async (t: TaskDoc) => {
    const keys = TASK_COLUMNS.map((c) => c.key);
    const nextKey = keys[(keys.indexOf(t.colKey) + 1) % keys.length];
    const lastCol = keys[keys.length - 1];
    const patch: Partial<TaskDoc> =
      nextKey === lastCol
        ? { colKey: nextKey, done: t.total }
        : { colKey: nextKey };
    setOverlay((p) => ({ ...p, [t.id]: { ...p[t.id], ...patch } }));
    if (isFirebaseConfigured) {
      await writeTasks({ [t.id]: patch }, "단계 이동");
    }
  }, [writeTasks]);

  /**
   * 드래그 앤 드롭으로 카드를 컬럼(진행 상태) 사이 · 컬럼 내부에서 이동.
   * beforeId 가 있으면 그 카드 앞에 삽입, 없으면 컬럼 맨 끝에 삽입.
   * 영향받은 컬럼(들)의 order 를 0..n 으로 다시 매깁니다.
   */
  const moveTaskTo = React.useCallback(
    async (taskId: string, targetCol: string, beforeId: string | null) => {
      const moved = data.find((t) => t.id === taskId);
      if (!moved) return;
      const sourceCol = moved.colKey;

      const targetItems = data
        .filter((t) => t.colKey === targetCol && t.id !== taskId)
        .sort((a, b) => a.order - b.order);
      const insertAt = beforeId
        ? targetItems.findIndex((t) => t.id === beforeId)
        : -1;
      targetItems.splice(
        insertAt === -1 ? targetItems.length : insertAt,
        0,
        { ...moved, colKey: targetCol },
      );

      const patchMap: Record<string, Partial<TaskDoc>> = {};
      targetItems.forEach((t, i) => {
        if (t.id === taskId) {
          // 이동한 카드는 컬럼이 그대로여도 순서가 바뀌었을 수 있어 항상 반영
          patchMap[t.id] = {
            order: i,
            colKey: targetCol,
            ...(targetCol === TASK_DONE_COL ? { done: moved.total } : {}),
          };
        } else if (t.order !== i) {
          patchMap[t.id] = { order: i };
        }
      });

      if (sourceCol !== targetCol) {
        const sourceItems = data
          .filter((t) => t.colKey === sourceCol && t.id !== taskId)
          .sort((a, b) => a.order - b.order);
        sourceItems.forEach((t, i) => {
          if (t.order !== i) {
            patchMap[t.id] = { ...patchMap[t.id], order: i };
          }
        });
      }

      if (Object.keys(patchMap).length === 0) return;

      setOverlay((p) => {
        const next = { ...p };
        for (const [id, patch] of Object.entries(patchMap)) {
          next[id] = { ...next[id], ...patch };
        }
        return next;
      });
      if (isFirebaseConfigured) {
        await writeTasks(patchMap, "단계 이동");
      }
    },
    [data, writeTasks],
  );

  return {
    ...state,
    data,
    addTask,
    saveTask,
    removeTask,
    toggleDone,
    moveTask,
    moveTaskTo,
  };
}

/** Task 댓글 — tasks/{id}/comments 서브컬렉션. 카드 목록마다 구독을 걸지
 *  않도록 Task 상세 모달이 열려 있을 때만(taskId가 있을 때만) 호출합니다. */
export function useTaskComments(taskId: string) {
  const me = useCurrentUser();
  const { authUser, profile } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  const [data, setData] = React.useState<TaskCommentDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  const [added, setAdded] = React.useState<TaskCommentDoc[]>([]);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !taskId) return;
    const q = query(
      collection(firebaseDb(), taskCommentsPath(taskId)),
      orderBy("order"),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(
          snap.docs.map((d) => ({ id: d.id, ...d.data() }) as TaskCommentDoc),
        );
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, [taskId]);

  const comments = React.useMemo(() => {
    const extra = added.filter((a) => !data.some((d) => d.id === a.id));
    return [...data, ...extra].sort((a, b) => a.order - b.order);
  }, [data, added]);

  const addComment = React.useCallback(
    async (body: string) => {
      const text = body.trim();
      if (!text) return;
      const id = String(Date.now());
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const at = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(
        now.getDate(),
      )} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const payload: Omit<TaskCommentDoc, "id"> = {
        uid: authUser?.uid ?? "local",
        author: me.name,
        role: me.role,
        body: text,
        at,
        order: now.getTime(),
      };
      setAdded((p) => [...p, { id, ...payload }]);
      if (isFirebaseConfigured) {
        await setDoc(doc(firebaseDb(), taskCommentsPath(taskId), id), payload);
        void pushInbox("comment_added", `tasks:${taskId}:${id}`);
      }
    },
    [taskId, me.name, me.role, authUser?.uid],
  );

  /** 본인 댓글만 — Firestore 규칙도 uid == 본인만 허용 */
  const updateComment = React.useCallback(
    async (commentId: string, body: string) => {
      const text = body.trim();
      if (!text || !isFirebaseConfigured) return;
      await updateDoc(doc(firebaseDb(), taskCommentsPath(taskId), commentId), {
        body: text,
        edited: true,
      });
    },
    [taskId],
  );

  /** 본인 댓글, 또는 관리자(감사 로그와 함께) — Firestore 규칙에서 함께 검증 */
  const removeComment = React.useCallback(
    async (commentId: string) => {
      if (!isFirebaseConfigured) return;
      const path = `${taskCommentsPath(taskId)}/${commentId}`;
      const c = comments.find((x) => x.id === commentId);
      await contentWrite(commentDeleteAudit(path, "Task", c, authUser?.uid ?? null, isAdmin), (b) =>
        b.delete(doc(firebaseDb(), path)),
      );
    },
    [taskId, comments, authUser?.uid, isAdmin],
  );

  return {
    comments,
    loading,
    addComment,
    updateComment,
    removeComment,
    myUid: authUser?.uid ?? null,
    isAdmin,
  };
}

/* ------------------------------------------------------------------ */
/*  전자결재                                                            */
/* ------------------------------------------------------------------ */

const APPROVAL_FALLBACK: ApprovalDoc[] = APPROVAL_ROWS.flatMap((rows, b) =>
  rows.map((r, i) => ({
    ...r,
    bucket: (["pending", "drafted", "referenced"] as const)[b],
    order: i,
  })),
);

export type NewApproval = {
  no: string;
  type: string;
  title: string;
  approver: string;
  status: string; // Waiting | In Progress | ...
  bucket: ApprovalDoc["bucket"];
  line?: ApprovalDoc["line"];
  meta?: ApprovalDoc["meta"];
  rows?: ApprovalDoc["rows"];
  attachments?: ApprovalDoc["attachments"];
  reason?: string;
  leaveRequest?: ApprovalDoc["leaveRequest"];
  draftState?: ApprovalDoc["draftState"];
};

/**
 * 지금 나에게 결재를 위임해 둔 사람들의 uid(정렬됨). 위임 기간 판정은
 * 스냅샷을 받을 때와 가장 가까운 시작·종료 시각에 다시 합니다 — 실제 대리
 * 결재 권한은 보안 규칙이 요청 시각으로 검증하므로 화면이 조금 늦더라도
 * 기간 밖 결재는 통과하지 못합니다.
 */
export function useActingFor(): string[] {
  const { authUser } = useAuthUser();
  const uid = authUser?.uid ?? null;
  const [state, setState] = React.useState<{
    uid: string;
    list: (Pick<DelegationDoc, "from" | "until"> & { owner: string })[];
    at: number;
  } | null>(null);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid) return;
    return onSnapshot(
      query(collection(firebaseDb(), COL.delegations), where("delegateUid", "==", uid)),
      (snap) =>
        setState({
          uid,
          list: snap.docs.map((d) => ({ owner: d.id, ...(d.data() as DelegationDoc) })),
          at: Date.now(),
        }),
      () => setState({ uid, list: [], at: Date.now() }),
    );
  }, [uid]);

  // 다음 시작·종료 시각에 맞춰 판정을 다시 합니다
  React.useEffect(() => {
    if (!state) return;
    const next = Math.min(
      ...state.list
        .flatMap((d) => [d.from?.toMillis?.(), d.until?.toMillis?.()])
        .filter((t): t is number => typeof t === "number" && t > state.at),
    );
    if (!Number.isFinite(next)) return;
    const t = setTimeout(
      () => setState((p) => (p ? { ...p, at: Date.now() } : p)),
      Math.min(next - state.at + 1000, 2 ** 31 - 1),
    );
    return () => clearTimeout(t);
  }, [state]);

  return React.useMemo(
    () =>
      state && state.uid === uid
        ? state.list
            .filter((d) => d.from && d.until && isActiveDelegation(d, state.at))
            .map((d) => d.owner)
            .sort()
        : [],
    [state, uid],
  );
}

/** 내가 걸어 둔 결재 위임 (delegations/{내 uid}) — 문서는 하나뿐이라 새로 저장하면 덮어씁니다 */
export function useMyDelegation() {
  const { authUser } = useAuthUser();
  const uid = authUser?.uid ?? null;
  const [state, setState] = React.useState<{ uid: string; doc: DelegationDoc | null } | null>(null);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid) return;
    return onSnapshot(
      doc(firebaseDb(), COL.delegations, uid),
      (snap) => {
        const d = snap.exists() ? (snap.data() as DelegationDoc) : null;
        // 이미 끝난 위임은 남겨 둘 이유가 없어 본인이 볼 때 정리합니다 —
        // 지워지면 이 구독이 다시 null 로 불립니다
        if (d?.until && d.until.toMillis() <= Date.now()) {
          deleteDoc(snap.ref).catch(() => {});
        }
        setState({ uid, doc: d });
      },
      () => setState({ uid, doc: null }),
    );
  }, [uid]);

  const save = React.useCallback(
    async (input: { delegateUid: string; start: string; end: string; reason: string }) => {
      if (!uid) throw new Error("로그인이 필요합니다.");
      const r = delegationRange(input.start, input.end);
      if (!r) throw new Error("기간을 확인해주세요.");
      await setDoc(doc(firebaseDb(), COL.delegations, uid), {
        delegateUid: input.delegateUid,
        from: Timestamp.fromDate(r.from),
        until: Timestamp.fromDate(r.until),
        reason: input.reason.trim(),
        updatedAt: serverTimestamp(),
      });
      void pushInbox("delegation_set", uid);
    },
    [uid],
  );

  const clear = React.useCallback(async () => {
    if (!uid) return;
    await deleteDoc(doc(firebaseDb(), COL.delegations, uid));
  }, [uid]);

  const current = state && state.uid === uid ? state.doc : null;
  return {
    delegation: current,
    loading: isFirebaseConfigured && !!uid && (!state || state.uid !== uid),
    save,
    clear,
  };
}

/**
 * approvals 컬렉션 실시간 구독 — 관리자는 전체, 일반 사용자는 "본인이
 * 관련된 문서"만 구독합니다.
 *
 * firestore.rules 의 approvals read 규칙이 authorUid/currentApproverUid/
 * approverUids 중 하나가 request.auth.uid 와 일치하거나 관리자일 때만
 * 허용하도록 좁혀져 있어(전사 결재함 공개 → 기안자/결재라인/관리자만
 * 열람으로 전환), 예전처럼 컬렉션 전체를 where 없이 구독하면 Firestore가
 * "잠재적 결과 중 하나라도 규칙을 위반할 수 있는" list 쿼리 자체를
 * 통째로 거부합니다(부분 필터링이 아님). 그래서 관리자가 아니면 반드시
 * where 로 범위를 증명할 수 있는 쿼리 여러 개로 나눠 구독해야 합니다.
 */
function useApprovalCollection(
  actingFor: string[],
): { data: ApprovalDoc[]; loading: boolean; source: Source } {
  const { authUser, profile, loading: authLoading } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  const uid = authUser?.uid ?? null;
  const actingKey = actingFor.join(",");

  const [state, setState] = React.useState<{
    data: ApprovalDoc[];
    loading: boolean;
    source: Source;
  }>({ data: APPROVAL_FALLBACK, loading: isFirebaseConfigured, source: "fallback" });

  React.useEffect(() => {
    if (!isFirebaseConfigured) return;
    // 로그인/프로필 로딩이 끝나기 전엔 관리자 여부를 알 수 없어 구독을
    // 미룹니다 — 좁은 쿼리로 먼저 구독했다가 admin 확정 후 다시 넓히면
    // 목록이 깜빡이는 걸 방지.
    if (authLoading || !uid) return;

    if (isAdmin) {
      const q = query(collection(firebaseDb(), COL.approvals), orderBy("order"));
      return onSnapshot(
        q,
        (snap) => {
          setState(
            snap.empty
              ? { data: APPROVAL_FALLBACK, loading: false, source: "fallback" }
              : {
                  data: snap.docs.map(
                    (d) => ({ id: d.id, ...d.data() }) as unknown as ApprovalDoc,
                  ),
                  loading: false,
                  source: "firestore",
                },
          );
        },
        () => setState({ data: APPROVAL_FALLBACK, loading: false, source: "fallback" }),
      );
    }

    // 일반 사용자: "기안자 본인" · "결재라인 소속(approverUids)" · "현재
    // 결재 차례(currentApproverUid — approverUids 필드가 없는 구 문서용
    // 폴백)" 세 쿼리와, 결재를 위임받았다면 "위임한 사람의 결재 차례"
    // 쿼리를 따로 구독해 클라이언트에서 합칩니다.
    const owners = actingKey ? actingKey.split(",") : [];
    const keys = ["authored", "involved", "current", ...owners.map((o) => `for:${o}`)];
    const slices: Record<string, ApprovalDoc[]> = {};
    const loaded: Record<string, boolean> = {};

    const emit = () => {
      if (!keys.every((k) => loaded[k])) return;
      const merged = new Map<string, ApprovalDoc>();
      for (const list of Object.values(slices)) {
        for (const d of list) {
          merged.set((d as unknown as { id: string }).id ?? d.no, d);
        }
      }
      const list = Array.from(merged.values()).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      setState(
        list.length
          ? { data: list, loading: false, source: "firestore" }
          : { data: APPROVAL_FALLBACK, loading: false, source: "fallback" },
      );
    };

    const subscribe = (key: string, field: string, op: "==" | "array-contains", value: string) =>
      onSnapshot(
        query(collection(firebaseDb(), COL.approvals), where(field, op, value)),
        (snap) => {
          slices[key] = snap.docs.map(
            (d) => ({ id: d.id, ...d.data() }) as unknown as ApprovalDoc,
          );
          loaded[key] = true;
          emit();
        },
        () => {
          loaded[key] = true;
          emit();
        },
      );

    const unsubs = [
      subscribe("authored", "authorUid", "==", uid),
      subscribe("involved", "approverUids", "array-contains", uid),
      subscribe("current", "currentApproverUid", "==", uid),
      ...owners.map((o) => subscribe(`for:${o}`, "currentApproverUid", "==", o)),
    ];
    return () => unsubs.forEach((u) => u());
  }, [isAdmin, uid, authLoading, actingKey]);

  // 로그인 정보가 없을 때는 effect 안에서 setState 로 되돌리는 대신 여기서
  // 그대로 파생시킵니다(react-hooks/set-state-in-effect 회피 + 더 정확함 —
  // uid 가 사라지는 즉시 이전 구독 결과가 아닌 폴백을 보여줘야 함).
  if (!isFirebaseConfigured || authLoading) return state;
  if (!uid) return { data: APPROVAL_FALLBACK, loading: false, source: "fallback" };
  return state;
}

export function useApprovals() {
  const actingFor = useActingFor();
  const state = useApprovalCollection(actingFor);
  const me = useCurrentUser();
  const { profile } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  // 낙관적 추가 (Firebase 미설정 시엔 이게 유일한 저장소)
  const [added, setAdded] = React.useState<ApprovalDoc[]>([]);

  const data = React.useMemo(() => {
    // Firestore 문서 데이터엔 "no" 필드가 없을 수 있어(id만 있음) 문서 id로 보정
    const base = state.data.map((r) =>
      r.no ? r : { ...r, no: (r as unknown as { id: string }).id },
    );
    const extra = added.filter((a) => !base.some((d) => d.no === a.no));
    return [...base, ...extra];
  }, [state.data, added]);

  const createApproval = React.useCallback(
    async (input: NewApproval) => {
      const now = new Date();
      const date = `${two(now.getMonth() + 1)}.${two(now.getDate())}`;
      const author = me.role ? `${me.name} ${me.role}` : me.name;
      // 결재선의 첫 결재(기안 다음) 단계 uid = 현재 결재 차례. 이 값으로
      // "본인 차례가 아니면 승인/반려 불가"를 판단합니다.
      const firstApproverUid =
        (input.line ?? []).find((l) => l.kind !== "기안")?.uid ?? null;
      // 결재 문서 열람 권한(firestore.rules/storage.rules) 판정용 — line
      // 각 단계(기안 포함)의 uid 를 중복 없이 평탄화. line 은 객체 배열이라
      // 보안 규칙에서 바로 필터링할 수 없어 별도 필드로 둡니다.
      const approverUids = Array.from(
        new Set((input.line ?? []).map((l) => l.uid).filter((u): u is string => !!u)),
      );
      // 결재 순서 검증(firestore.rules)용 — 기안을 뺀 결재 단계 uid 를 순서
      // 그대로. 인덱스가 line 의 결재 단계와 1:1 로 맞아야 하므로 uid 가
      // 없는 단계도 빼지 않고 "" 로 둡니다.
      const approverSeq = (input.line ?? [])
        .filter((l) => l.kind !== "기안")
        .map((l) => l.uid ?? "");
      const payload: ApprovalDoc = {
        no: input.no,
        type: input.type,
        title: input.title,
        author,
        date,
        approver: input.approver,
        status: input.status,
        bucket: input.bucket,
        currentApproverUid: firstApproverUid,
        approverSeq,
        step: 0,
        order: -now.getTime(), // 최신 문서가 위로
        // Firestore setDoc은 값이 literal undefined인 필드가 있으면 그 자리에서
        // 예외를 던지므로(ignoreUndefinedProperties 미설정), me.uid가 없을 때
        // authorUid 키 자체를 아예 넣지 않습니다 — 이 값이 undefined로 새면
        // 기안 저장이 에러 메시지 하나 없이 그냥 실패합니다.
        ...(me.uid ? { authorUid: me.uid } : {}),
        ...(input.line ? { line: input.line } : {}),
        ...(approverUids.length ? { approverUids } : {}),
        ...(input.meta ? { meta: input.meta } : {}),
        ...(input.rows ? { rows: input.rows } : {}),
        ...(input.attachments && input.attachments.length
          ? { attachments: input.attachments }
          : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.leaveRequest ? { leaveRequest: input.leaveRequest } : {}),
        ...(input.draftState ? { draftState: input.draftState } : {}),
      };
      setAdded((p) => [...p, payload]);
      if (isFirebaseConfigured) {
        await setDoc(doc(firebaseDb(), COL.approvals, input.no), payload);
      }
      // 임시저장(bucket "drafted")은 아직 상신 전이라 전사 알림을 보내지
      // 않습니다 — "결재 요청하기"로 실제 상신될 때만 알립니다.
      if (input.bucket === "pending" && isFirebaseConfigured) {
        notifyEvent("approval_submitted", input.no).catch(() => {});
      }
      return input.no;
    },
    [me.name, me.role, me.uid],
  );

  /** 기안자 본인, 또는 관리자(남의 문서면 감사 로그와 함께) */
  const removeApproval = React.useCallback(
    async (no: string) => {
      const target = data.find((a) => a.no === no);
      setAdded((p) => p.filter((a) => a.no !== no));
      if (isFirebaseConfigured) {
        const audit: AuditEntry | null =
          isAdmin && target && target.authorUid !== me.uid
            ? {
                action: "content.approval_delete",
                targets: [`${COL.approvals}/${no}`],
                summary: `결재 ${no} "${clip(target.title)}" 삭제 (기안 ${target.author})`,
                detail: { authorUid: target.authorUid ?? null, status: target.status, type: target.type },
              }
            : null;
        await contentWrite(audit, (b) => b.delete(doc(firebaseDb(), COL.approvals, no)));
      }
    },
    [data, isAdmin, me.uid],
  );

  return { ...state, data, actingFor, createApproval, removeApproval };
}

/**
 * 문서가 "지금 이 사람 결재 차례"인지 판정 — 결재 목록/집계(내 업무, 전자결재
 * 대기함)와 상세 페이지 버튼 노출이 모두 이 기준을 공유해야 건수가 어긋나지
 * 않습니다. currentApproverUid 가 있으면 그것으로, 없는 레거시 문서는
 * line[].uid → 이름 순으로 폴백합니다.
 */
export function isPendingApprover(
  a: Pick<ApprovalDoc, "status" | "line" | "currentApproverUid" | "authorUid">,
  me: { uid: string | null; name: string },
  actingFor: readonly string[] = [],
): boolean {
  if (a.status === "Approved" || a.status === "Rejected") return false;
  const pendingStep = (a.line ?? []).find((l) => l.kind !== "기안" && !l.done);
  if (!pendingStep) return false;
  if (a.currentApproverUid != null) {
    return a.currentApproverUid === me.uid || isProxyTurn(a, me.uid, actingFor);
  }
  if (pendingStep.uid) return pendingStep.uid === me.uid;
  return pendingStep.name === me.name;
}

/**
 * 위임받아 "대신" 결재할 차례인지 — 결재 차례인 사람이 나에게 위임했고,
 * 내가 기안한 문서가 아니어야 합니다(보안 규칙의 셀프 승인 차단과 같은 기준).
 */
export function isProxyTurn(
  a: Pick<ApprovalDoc, "currentApproverUid" | "authorUid">,
  uid: string | null,
  actingFor: readonly string[],
): boolean {
  return (
    !!uid &&
    a.currentApproverUid != null &&
    a.currentApproverUid !== uid &&
    a.authorUid !== uid &&
    actingFor.includes(a.currentApproverUid)
  );
}

export function useApprovalDoc(no: string) {
  const me = useCurrentUser();
  const actingFor = useActingFor();
  // undefined = 아직 로드 안 됨, null = 문서 없음
  const [remote, setRemote] = React.useState<ApprovalDoc | null | undefined>(
    () =>
      isFirebaseConfigured
        ? undefined
        : (APPROVAL_FALLBACK.find((a) => a.no === no) ?? null),
  );

  React.useEffect(() => {
    // no가 빈 문자열이면 doc()이 잘못된 경로로 예외를 던지므로 구독하지
    // 않습니다 — /approval/new 가 편집 대상 없이(?edit 파라미터 없이)
    // useApprovalDoc("") 을 호출하는 경우가 이에 해당합니다.
    if (!isFirebaseConfigured || !no) return;
    const unsub = onSnapshot(
      doc(firebaseDb(), COL.approvals, no),
      (snap) =>
        setRemote(
          snap.exists()
            ? ({ no: snap.id, ...snap.data() } as ApprovalDoc)
            : null,
        ),
      () => setRemote(null),
    );
    return () => {
      unsub();
      setRemote(undefined);
    };
  }, [no]);

  const fallback = APPROVAL_FALLBACK.find((a) => a.no === no) ?? null;
  const document =
    remote === undefined ? (isFirebaseConfigured ? null : fallback) : (remote ?? fallback);
  const loading = isFirebaseConfigured && remote === undefined;

  /**
   * 승인/반려는 결재선의 "현재 대기 중인 단계"에 해당하는 본인만 수행할 수
   * 있습니다 — 기안자 본인이거나 자기 차례가 아닌 사용자가 임의로 문서를
   * 승인/반려하지 못하도록 클라이언트에서 먼저 막고(서버는 firestore.rules
   * 의 currentApproverUid 검사가 최종 방어선입니다).
   */
  const setStatus = React.useCallback(
    async (status: "Approved" | "Rejected") => {
      if (!document || document.status === "Approved" || document.status === "Rejected") {
        throw new Error("이미 완결되었거나 존재하지 않는 문서입니다.");
      }
      const line = document.line ?? [];
      const stepIndex = line.findIndex((l) => l.kind !== "기안" && !l.done);
      if (!isPendingApprover(document, me, actingFor)) {
        throw new Error("본인의 결재 순서가 아니므로 승인/반려할 수 없습니다.");
      }
      // 위임받아 대신 처리 — 결재란 이름은 원래 결재자 그대로 두고 실제
      // 처리한 사람을 함께 남기며, 처리한 뒤에도 문서를 볼 수 있게
      // 결재라인(approverUids)에 나를 더합니다(보안 규칙이 나만 허용).
      const proxy = isProxyTurn(document, me.uid, actingFor);
      const uidsPatch =
        proxy && me.uid && !(document.approverUids ?? []).includes(me.uid)
          ? { approverUids: [...(document.approverUids ?? []), me.uid] }
          : {};

      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const at = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(
        now.getDate(),
      )} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const nextLine = line.map((l, i) =>
        i === stepIndex
          ? {
              ...l,
              state: status === "Approved" ? "승인" : "반려",
              done: status === "Approved",
              at,
              ...(proxy && me.uid ? { proxyUid: me.uid, proxyName: me.name } : {}),
            }
          : l,
      );
      const isLastStep = stepIndex === line.length - 1;
      const nextStatus: string =
        status === "Rejected" ? "Rejected" : isLastStep ? "Approved" : "In Progress";
      const nextApproverUid =
        status === "Rejected" || isLastStep ? null : (nextLine[stepIndex + 1]?.uid ?? null);

      // 다음 결재자로 넘길 때만 step 을 한 칸 올립니다(승인 완결·반려 시엔
      // 그대로) — firestore.rules 가 approverSeq[step+1] 과 다음 결재자
      // uid 가 같은지 검증합니다. approverSeq 가 없는 구 문서엔 쓰지 않습니다.
      const stepPatch =
        nextStatus === "In Progress" && document.approverSeq
          ? { step: (document.step ?? 0) + 1 }
          : {};

      setRemote((r) =>
        r
          ? { ...r, status: nextStatus, line: nextLine, currentApproverUid: nextApproverUid, ...stepPatch, ...uidsPatch }
          : r,
      );
      if (isFirebaseConfigured) {
        // 결재 문서를 먼저 확정한 뒤 연차 반영 — leaves 생성 규칙이 이 문서의
        // status == "Approved" 를 근거로 승인 여부를 검증합니다(순서 중요).
        await updateDoc(doc(firebaseDb(), COL.approvals, no), {
          status: nextStatus,
          line: nextLine,
          currentApproverUid: nextApproverUid,
          ...stepPatch,
          ...uidsPatch,
        });
        // 휴가신청서가 최종 승인되면 실제 연차 잔여(leaves 컬렉션 기반 balance)에서
        // 차감되도록 leaves/{no} 문서를 생성합니다 — 같은 문서번호를 id로 써서
        // 재승인 등으로 중복 생성되지 않게 합니다.
        if (nextStatus === "Approved" && document.type === "휴가" && document.leaveRequest && document.authorUid) {
          const lr = document.leaveRequest;
          await setDoc(doc(firebaseDb(), COL.leaves, no), {
            uid: document.authorUid,
            who: document.author,
            kind: lr.kind,
            start: lr.start,
            end: lr.end,
            days: lr.days,
            hours: 0,
            reason: document.reason ?? "",
            status: "승인",
            order: now.getTime(),
          } satisfies Omit<LeaveDoc, "id">);
        }
      }
      if (isFirebaseConfigured) {
        notifyEvent("approval_decided", no).catch(() => {});
        void pushInbox("approval_decided", no);
      }
    },
    [no, me, document, actingFor],
  );

  /**
   * 기안 취소 — 아직 승인/반려로 완결되지 않은 문서를 기안자 본인이 삭제해
   * 상신을 철회합니다(임시저장 상태도 포함). 완결된 문서는 leaves 반영 등
   * 후속 효과가 있어 취소 대상에서 제외합니다.
   */
  const cancelApproval = React.useCallback(async () => {
    if (!document) return;
    if (document.status === "Approved" || document.status === "Rejected") {
      throw new Error("이미 완결된 문서는 취소할 수 없습니다.");
    }
    if (!me.uid || document.authorUid !== me.uid) {
      throw new Error("본인이 기안한 문서만 취소할 수 있습니다.");
    }
    if (isFirebaseConfigured) {
      await deleteDoc(doc(firebaseDb(), COL.approvals, no));
    }
  }, [no, me.uid, document]);

  return {
    doc: document,
    loading,
    setStatus,
    cancelApproval,
    myUid: me.uid,
    actingFor,
  };
}

/** 결재 의견 — approvals/{no}/comments 서브컬렉션. tasks/notices 댓글과 동일
 *  패턴 — 문서 상세를 열었을 때만(no가 있을 때만) 구독합니다. */
export function useApprovalComments(no: string) {
  const me = useCurrentUser();
  const { authUser, profile } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  const [data, setData] = React.useState<ApprovalCommentDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  const [added, setAdded] = React.useState<ApprovalCommentDoc[]>([]);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !no) return;
    const q = query(
      collection(firebaseDb(), approvalCommentsPath(no)),
      orderBy("order"),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(
          snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ApprovalCommentDoc),
        );
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, [no]);

  const comments = React.useMemo(() => {
    const extra = added.filter((a) => !data.some((d) => d.id === a.id));
    return [...data, ...extra].sort((a, b) => a.order - b.order);
  }, [data, added]);

  const addComment = React.useCallback(
    async (body: string) => {
      const text = body.trim();
      if (!text) return;
      const id = String(Date.now());
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const at = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(
        now.getDate(),
      )} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const payload: Omit<ApprovalCommentDoc, "id"> = {
        uid: authUser?.uid ?? "local",
        author: me.name,
        role: me.role || "결재자",
        body: text,
        at,
        order: now.getTime(),
      };
      setAdded((p) => [...p, { id, ...payload }]);
      if (isFirebaseConfigured) {
        await setDoc(doc(firebaseDb(), approvalCommentsPath(no), id), payload);
        void pushInbox("comment_added", `approvals:${no}:${id}`);
      }
    },
    [no, me.name, me.role, authUser?.uid],
  );

  /** 본인 의견만 — Firestore 규칙도 uid == 본인만 허용 */
  const updateComment = React.useCallback(
    async (commentId: string, body: string) => {
      const text = body.trim();
      if (!text || !isFirebaseConfigured) return;
      await updateDoc(doc(firebaseDb(), approvalCommentsPath(no), commentId), {
        body: text,
        edited: true,
      });
    },
    [no],
  );

  /** 본인 의견, 또는 관리자(감사 로그와 함께) — Firestore 규칙에서 함께 검증 */
  const removeComment = React.useCallback(
    async (commentId: string) => {
      if (!isFirebaseConfigured) return;
      const path = `${approvalCommentsPath(no)}/${commentId}`;
      const c = comments.find((x) => x.id === commentId);
      await contentWrite(commentDeleteAudit(path, `결재 ${no}`, c, authUser?.uid ?? null, isAdmin), (b) =>
        b.delete(doc(firebaseDb(), path)),
      );
    },
    [no, comments, authUser?.uid, isAdmin],
  );

  return {
    comments,
    loading,
    addComment,
    updateComment,
    removeComment,
    myUid: authUser?.uid ?? null,
    isAdmin,
  };
}

/* ------------------------------------------------------------------ */
/*  캘린더 일정 — events/{id}                                           */
/* ------------------------------------------------------------------ */

export interface EventInput {
  title: string;
  date: string; // yyyy-mm-dd
  end?: string; // yyyy-mm-dd
  start: string; // HH:MM
  finish: string; // HH:MM
  allDay: boolean;
  category: string;
  location: string;
  memo: string;
}

const eventColor = (category: string) =>
  EVENT_CATEGORIES.find((c) => c.key === category)?.color ?? "#64748b";

const eventOrder = (date: string, start: string) =>
  Number(date.replace(/-/g, "")) * 10000 +
  Number((start || "0000").replace(":", ""));

export function useEvents() {
  const { authUser, profile } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  const me = useCurrentUser();
  const uid = authUser?.uid ?? "local";
  const state = useGwCollection<EventDoc>(COL.events, []);
  const [added, setAdded] = React.useState<EventDoc[]>([]);
  const [patches, setPatches] = React.useState<
    Record<string, Partial<EventDoc> | null>
  >({});

  const data = React.useMemo(() => {
    const base = [
      ...state.data,
      ...added.filter((a) => !state.data.some((e) => e.id === a.id)),
    ];
    return base
      .map((e) => {
        const p = patches[e.id];
        if (p === null) return null;
        return p ? { ...e, ...p } : e;
      })
      .filter((e): e is EventDoc => e !== null)
      .sort((a, b) => a.order - b.order);
  }, [state.data, added, patches]);

  const toPayload = React.useCallback(
    (input: EventInput): Omit<EventDoc, "id"> => ({
      title: input.title.trim() || "새 일정",
      date: input.date,
      end: input.end || input.date,
      start: input.allDay ? "" : input.start,
      finish: input.allDay ? "" : input.finish,
      allDay: input.allDay,
      category: input.category,
      location: input.location.trim(),
      memo: input.memo.trim(),
      owner: uid,
      ownerName: me.name,
      teamId: me.teamId,
      color: eventColor(input.category),
      order: eventOrder(input.date, input.allDay ? "" : input.start),
    }),
    [uid, me.name, me.teamId],
  );

  const addEvent = React.useCallback(
    async (input: EventInput) => {
      const id = String(Date.now());
      const payload = toPayload(input);
      setAdded((p) => [...p, { id, ...payload }]);
      if (isFirebaseConfigured && authUser) {
        await setDoc(doc(firebaseDb(), COL.events, id), payload);
      }
      // 이 브라우저에서 Google Calendar 가 연동돼 있으면 내 캘린더에도 복사합니다.
      createGoogleCalendarEvent(input).catch(() => {});
      return id;
    },
    [toPayload, authUser],
  );

  /** 관리자가 남의 일정을 바꿀 때만 감사 로그 항목 */
  const eventAudit = React.useCallback(
    (id: string, action: "content.event_update" | "content.event_delete"): AuditEntry | null => {
      const e = data.find((x) => x.id === id);
      if (!isAdmin || !e || e.owner === uid) return null;
      return {
        action,
        targets: [`${COL.events}/${id}`],
        summary: `일정 "${clip(e.title)}" (${e.date}) ${action === "content.event_delete" ? "삭제" : "수정"} · ${e.ownerName || "작성자 미상"}`,
        detail: { owner: e.owner, title: clip(e.title, 120), date: e.date },
      };
    },
    [data, isAdmin, uid],
  );

  const saveEvent = React.useCallback(
    async (id: string, input: EventInput) => {
      // 일정 주인(owner·ownerName·teamId)은 그대로 둡니다 — 관리자가 남의
      // 일정을 고쳐도 주인이 관리자로 바뀌지 않게(보안 규칙도 막음)
      const payload: Partial<EventDoc> = { ...toPayload(input) };
      delete payload.owner;
      delete payload.ownerName;
      delete payload.teamId;
      setPatches((p) => ({ ...p, [id]: payload }));
      if (isFirebaseConfigured) {
        await contentWrite(eventAudit(id, "content.event_update"), (b) =>
          b.update(doc(firebaseDb(), COL.events, id), payload),
        );
      }
    },
    [toPayload, eventAudit],
  );

  const removeEvent = React.useCallback(async (id: string) => {
    setPatches((p) => ({ ...p, [id]: null }));
    if (isFirebaseConfigured) {
      await contentWrite(eventAudit(id, "content.event_delete"), (b) =>
        b.delete(doc(firebaseDb(), COL.events, id)),
      );
    }
  }, [eventAudit]);

  return {
    data,
    loading: state.loading,
    myUid: uid,
    addEvent,
    saveEvent,
    removeEvent,
  };
}

/* ------------------------------------------------------------------ */
/*  회의실 · 자원 예약                                                  */
/* ------------------------------------------------------------------ */

export function useBookings() {
  const state = useGwCollection<BookingDoc>(COL.bookings, []);
  const me = useCurrentUser();
  const { profile } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  const [added, setAdded] = React.useState<BookingDoc[]>([]);

  const data = React.useMemo(() => {
    const extra = added.filter((a) => !state.data.some((b) => b.id === a.id));
    return [...state.data, ...extra];
  }, [state.data, added]);

  const addBooking = React.useCallback(
    async (input: {
      res: string;
      from: number;
      to: number;
      title: string;
      purpose?: string;
      attendees?: string[];
      video?: boolean;
      provider?: string;
      meetingUrl?: string;
    }) => {
      const id = String(Date.now());
      const now = new Date();
      const payload: Omit<BookingDoc, "id"> = {
        res: input.res,
        from: input.from,
        to: input.to,
        title: input.title,
        who: me.name,
        date: localDateStr(now),
        purpose: input.purpose ?? "",
        attendees: input.attendees ?? [],
        video: input.video ?? false,
        provider: input.provider ?? "",
        meetingUrl: input.video ? (input.meetingUrl ?? "").trim() : "",
        order: input.from,
        ...(me.uid ? { ownerUid: me.uid } : {}),
      };
      setAdded((p) => [...p, { id, ...payload }]);
      if (isFirebaseConfigured) {
        await setDoc(doc(firebaseDb(), COL.bookings, id), payload);
        // 화면의 겹침 검사는 실시간 목록 기준이라, 두 사람이 거의 동시에 같은
        // 시간을 누르면 둘 다 통과해 중복 예약이 생깁니다. 저장 직후 같은
        // 자원·날짜 예약을 다시 조회해 겹치는 예약이 있으면 먼저 저장된 쪽
        // (id = 저장 시각)을 남기고 내 예약을 되돌립니다 — 경합한 두 클라이언트가
        // 같은 기준으로 판정하므로 정확히 한쪽만 남습니다.
        const snap = await getDocs(
          query(
            collection(firebaseDb(), COL.bookings),
            where("res", "==", payload.res),
            where("date", "==", payload.date),
          ),
        );
        const others = snap.docs.map((d) => ({ ...(d.data() as BookingDoc), id: d.id }));
        if (losesBookingRace({ id, ...payload }, others)) {
          setAdded((p) => p.filter((b) => b.id !== id));
          await deleteDoc(doc(firebaseDb(), COL.bookings, id)).catch(() => {});
          throw new Error("방금 다른 사람이 같은 시간을 예약했습니다. 다른 시간을 선택해 주세요.");
        }
      }
      return id;
    },
    [me.name, me.uid],
  );

  /** 예약자 본인, 또는 관리자(남의 예약이면 감사 로그와 함께) */
  const removeBooking = React.useCallback(async (id: string) => {
    const target = data.find((b) => b.id === id);
    setAdded((p) => p.filter((b) => b.id !== id));
    if (isFirebaseConfigured) {
      const audit: AuditEntry | null =
        isAdmin && target && target.ownerUid !== me.uid
          ? {
              action: "content.booking_delete",
              targets: [`${COL.bookings}/${id}`],
              summary: `예약 "${clip(target.title)}" (${target.date} ${target.res}) 취소 · ${target.who}`,
              detail: { ownerUid: target.ownerUid ?? null, res: target.res, date: target.date, from: target.from, to: target.to },
            }
          : null;
      await contentWrite(audit, (b) => b.delete(doc(firebaseDb(), COL.bookings, id)));
    }
  }, [data, isAdmin, me.uid]);

  return { ...state, data, addBooking, removeBooking };
}

/* ------------------------------------------------------------------ */
/*  조직도                                                              */
/* ------------------------------------------------------------------ */

export interface TeamInput {
  name: string;
  parentId: string | null;
}

/** 부서/팀 편제 — teams/{id} (parentId 로 본부-팀 계층) */
export function useTeams() {
  const state = useGwCollection<TeamDoc>(COL.teams, [], "order");

  const addTeam = React.useCallback(
    async (input: TeamInput) => {
      if (!isFirebaseConfigured) return;
      const id = String(Date.now());
      const order =
        Math.max(-1, ...state.data.map((t) => t.order)) + 1;
      await auditedWrite(
        { action: "team.create", targets: [`teams/${id}`], summary: `팀 "${input.name}" 생성` },
        (b) => b.set(doc(firebaseDb(), COL.teams, id), { name: input.name, parentId: input.parentId, order }),
      );
      return id;
    },
    [state.data],
  );

  const updateTeam = React.useCallback(
    async (id: string, patch: Partial<TeamInput>) => {
      if (!isFirebaseConfigured) return;
      const before = state.data.find((t) => t.id === id)?.name ?? id;
      await auditedWrite(
        {
          action: "team.update",
          targets: [`teams/${id}`],
          summary: patch.name ? `팀 "${before}" → "${patch.name}"` : `팀 "${before}" 수정`,
          detail: { fields: Object.keys(patch) },
        },
        (b) => b.update(doc(firebaseDb(), COL.teams, id), patch),
      );
    },
    [state.data],
  );

  const removeTeam = React.useCallback(
    async (id: string) => {
      if (!isFirebaseConfigured) return;
      const name = state.data.find((t) => t.id === id)?.name ?? id;
      await auditedWrite(
        { action: "team.delete", targets: [`teams/${id}`], summary: `팀 "${name}" 삭제` },
        (b) => b.delete(doc(firebaseDb(), COL.teams, id)),
      );
    },
    [state.data],
  );

  return {
    teams: state.data,
    loading: state.loading,
    source: state.source,
    addTeam,
    updateTeam,
    removeTeam,
  };
}

export interface PersonInput {
  name: string;
  role: string;
  teamId: string | null;
  email: string;
  ext: string;
  mobile: string;
  status: Person["status"];
  boss: string | null;
  tags: string[];
}

/**
 * 임직원 디렉토리 — Firestore `users` 컬렉션이 단일 소스입니다(가계정은
 * `users/{placeholder-…}`, status: "PLACEHOLDER"). `teams` 와 합쳐서 조직도
 * 화면이 쓰는 `Person` 모양으로 변환해 돌려줍니다.
 *
 * useGwCollection 의 orderField 는 반드시 모든 문서에 항상 있는 필드여야
 * 합니다 — UserDoc 에는 "id"/"order" 필드가 없어 그걸 넘기면 Firestore 가
 * 문서를 전부 결과에서 제외해 목록이 조용히 비어버립니다("name" 사용).
 */
export function useOrgPeople() {
  const state = useGwCollection<UserDoc>(COL.users, [], "name");
  const { teams } = useTeams();
  const { authUser, profile } = useAuthUser();
  const isAdmin = profile?.role === "ADMIN" || profile?.role === "SUPER_ADMIN";
  const nameOf = React.useCallback(
    (id: string) => state.data.find((u) => (u.uid ?? (u as { id?: string }).id) === id)?.name ?? id,
    [state.data],
  );

  const deptOf = React.useCallback(
    (teamId: string | null): string => {
      if (!teamId) return "미배정";
      const team = teams.find((t) => t.id === teamId);
      if (!team) return "미배정";
      if (team.parentId) {
        const parent = teams.find((t) => t.id === team.parentId);
        return parent ? `${parent.name} · ${team.name}` : team.name;
      }
      return team.name;
    },
    [teams],
  );

  const toPerson = React.useCallback(
    (u: UserDoc): Person => {
      const team = teams.find((t) => t.id === u.teamId);
      return {
        id: u.uid,
        name: u.name,
        role: u.position,
        teamId: u.teamId,
        dept: deptOf(u.teamId),
        team: team?.name ?? deptOf(u.teamId),
        email: u.email,
        ext: u.extensionNumber ?? "",
        mobile: u.phone,
        status: u.presence ?? "online",
        boss: u.managerId,
        tags: u.tasks ?? [],
        placeholder: u.status === "PLACEHOLDER",
      };
    },
    [teams, deptOf],
  );

  // 퇴사자는 디렉토리·담당자/결재자 선택에서 빠집니다. 예전 기록의 이름은
  // nameOf 가 전체 users 로 찾아 줍니다.
  const people: Person[] = React.useMemo(
    () => state.data.filter((u) => u.status !== "RESIGNED").map(toPerson),
    [state.data, toPerson],
  );
  const formerPeople: Person[] = React.useMemo(
    () => state.data.filter((u) => u.status === "RESIGNED").map(toPerson),
    [state.data, toPerson],
  );

  const addPerson = React.useCallback(async (input: PersonInput) => {
    if (!isFirebaseConfigured) return;
    const id = `placeholder-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const payload: UserDoc = {
      uid: id,
      email: input.email,
      name: input.name,
      teamId: input.teamId,
      managerId: input.boss,
      position: input.role,
      employeeId: "",
      joinedAt: new Date(),
      phone: input.mobile,
      extensionNumber: input.ext || null,
      tasks: input.tags,
      presence: input.status,
      role: "MEMBER",
      status: "PLACEHOLDER",
      createdAt: serverTimestamp() as unknown as UserDoc["createdAt"],
      updatedAt: serverTimestamp() as unknown as UserDoc["updatedAt"],
    };
    await auditedWrite(
      { action: "user.placeholder_create", targets: [`users/${id}`], summary: `가계정 "${input.name}" 생성` },
      (b) => b.set(doc(firebaseDb(), COL.users, id), payload),
    );
    return id;
  }, []);

  const updatePerson = React.useCallback(
    async (id: string, patch: Partial<PersonInput>) => {
      if (!isFirebaseConfigured) return;
      const data: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (patch.name !== undefined) data.name = patch.name;
      if (patch.role !== undefined) data.position = patch.role;
      if (patch.teamId !== undefined) data.teamId = patch.teamId;
      if (patch.email !== undefined) data.email = patch.email;
      if (patch.ext !== undefined) data.extensionNumber = patch.ext || null;
      if (patch.mobile !== undefined) data.phone = patch.mobile;
      if (patch.status !== undefined) data.presence = patch.status;
      if (patch.boss !== undefined) data.managerId = patch.boss;
      if (patch.tags !== undefined) data.tasks = patch.tags;
      const ref = doc(firebaseDb(), COL.users, id);
      // 일반 구성원이 본인 프로필을 고치는 경우는 본인 수정 규칙으로 — 감사
      // 로그는 관리자 권한으로 바꿀 때만 남깁니다(로그 생성 자체가 관리자 전용).
      if (!isAdmin || (id === authUser?.uid && !("teamId" in data) && !("managerId" in data) && !("email" in data))) {
        await updateDoc(ref, data);
        return;
      }
      const fields = Object.keys(data).filter((k) => k !== "updatedAt");
      await auditedWrite(
        {
          action: "user.update",
          targets: [`users/${id}`],
          summary: `"${nameOf(id)}" 정보 수정 (${fields.join(", ")})`,
          detail: { fields },
        },
        (b) => b.update(ref, data),
      );
    },
    [isAdmin, authUser, nameOf],
  );

  const removePerson = React.useCallback(
    async (id: string) => {
      if (!isFirebaseConfigured) return;
      await auditedWrite(
        { action: "user.delete", targets: [`users/${id}`], summary: `"${nameOf(id)}" 삭제` },
        (b) => b.delete(doc(firebaseDb(), COL.users, id)),
      );
    },
    [nameOf],
  );

  return {
    people,
    formerPeople,
    nameOf,
    loading: state.loading,
    source: state.source,
    addPerson,
    updatePerson,
    removePerson,
  };
}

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

/* ------------------------------------------------------------------ */
/*  개인 설정 (users/{uid}.gwSettings)                                  */
/* ------------------------------------------------------------------ */

export function useGwSettings() {
  const { authUser, profile } = useAuthUser();

  const save = React.useCallback(
    async (patch: Record<string, unknown>) => {
      if (!isFirebaseConfigured || !authUser) return;
      await updateDoc(doc(firebaseDb(), COL.users, authUser.uid), {
        ...patch,
        updatedAt: new Date(),
      });
    },
    [authUser],
  );

  /** 프로필/서명 이미지를 Storage(users/{uid})에 올리고 users 문서에 URL 저장 */
  const uploadImage = React.useCallback(
    async (kind: "profile" | "signature", file: File) => {
      if (!isFirebaseConfigured || !authUser) return null;
      const ext = (file.name.split(".").pop() || "png").toLowerCase();
      const snap = await uploadBytes(
        storageRef(firebaseStorage(), `users/${authUser.uid}/${kind}.${ext}`),
        file,
        { contentType: file.type || "image/png", customMetadata: { kind } },
      );
      const url = await getDownloadURL(snap.ref);
      const field = kind === "profile" ? "profileImageUrl" : "signatureUrl";
      await updateDoc(doc(firebaseDb(), COL.users, authUser.uid), {
        [field]: url,
        updatedAt: new Date(),
      });
      return url;
    },
    [authUser],
  );

  const clearImage = React.useCallback(
    async (kind: "profile" | "signature") => {
      if (!isFirebaseConfigured || !authUser) return;
      const field = kind === "profile" ? "profileImageUrl" : "signatureUrl";
      await updateDoc(doc(firebaseDb(), COL.users, authUser.uid), {
        [field]: null,
        updatedAt: new Date(),
      });
    },
    [authUser],
  );

  return {
    profile,
    canSave: !!authUser && !!profile && isFirebaseConfigured,
    save,
    uploadImage,
    clearImage,
  };
}

/* ------------------------------------------------------------------ */
/*  2FA (TOTP) 등록 · 해제 · 백업 코드                                   */
/* ------------------------------------------------------------------ */

/**
 * 2FA 상태와 동작. 비밀키·백업 코드는 서버만 다루므로(userSecrets 는
 * 클라이언트 접근 불가) 모든 동작이 /api/auth/two-factor 를 거칩니다.
 * 켜짐 여부는 users/{uid}.twoFactorId(프로필 구독)로 바로 반영되고, 남은
 * 백업 코드 수만 서버에 따로 물어봅니다.
 */
export function useTwoFactor() {
  const { authUser, profile } = useAuthUser();
  const twoFactorId = profile?.twoFactorId ?? null;
  const enabled = !!twoFactorId;
  const [backupCount, setBackupCount] = React.useState(0);

  const refreshStatus = React.useCallback(async () => {
    const r = await twoFactorApi("status");
    if (r.ok) setBackupCount(r.backupCount ?? 0);
  }, []);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !authUser || !twoFactorId) return;
    let alive = true;
    twoFactorApi("status").then((r) => {
      if (alive && r.ok) setBackupCount(r.backupCount ?? 0);
    });
    return () => {
      alive = false;
    };
  }, [authUser, twoFactorId]);

  /** 서버가 새 비밀키를 만들어 돌려줍니다 — QR로 보여 줄 값 */
  const startEnroll = React.useCallback(async () => {
    const r = await twoFactorApi("enrollStart");
    if (!r.ok || !r.secret) throw r;
    return r.secret;
  }, []);

  /**
   * 앱 코드를 확인해 등록을 마칩니다. 받은 토큰으로 먼저 다시 로그인한 뒤에
   * 켜야(enrollActivate) 켜지는 순간에도 이 세션이 2FA 통과 상태입니다.
   */
  const confirmEnroll = React.useCallback(async (code: string) => {
    const r = await twoFactorApi("enrollConfirm", code);
    if (!r.ok || !r.token || !r.twoFactorId || !r.backupCodes) throw r;
    await adoptTwoFactorToken(r.token, r.twoFactorId);
    const a = await twoFactorApi("enrollActivate");
    if (!a.ok) throw a;
    return r.backupCodes;
  }, []);

  const disable = React.useCallback(
    async (code: string) => {
      const r = await twoFactorApi("disable", code);
      if (!r.ok) throw r;
      if (authUser) clearTwoFactorVerified(authUser.uid);
    },
    [authUser],
  );

  /** 기존 백업 코드를 모두 폐기하고 새 8개를 발급합니다. */
  const regenerateBackupCodes = React.useCallback(async (): Promise<string[]> => {
    const r = await twoFactorApi("regenerateBackupCodes");
    if (!r.ok || !r.backupCodes) throw r;
    await refreshStatus();
    return r.backupCodes;
  }, [refreshStatus]);

  return {
    enabled,
    backupCount: enabled ? backupCount : 0,
    startEnroll,
    confirmEnroll,
    disable,
    regenerateBackupCodes,
  };
}

/* ------------------------------------------------------------------ */
/*  접속 기기(브라우저) 세션 추적 — sessions/{sessionId}                  */
/* ------------------------------------------------------------------ */

const HEARTBEAT_MS = 5 * 60 * 1000; // 5분마다 lastActive 갱신

function readSessionId(uid: string): string {
  const key = `cf-session-id:${uid}`;
  try {
    let id = window.localStorage.getItem(key);
    if (!id) {
      id =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      window.localStorage.setItem(key, id);
    }
    return id;
  } catch {
    return `s-${Date.now()}`;
  }
}

/** 이 기기(브라우저+계정)가 세션ID를 처음 발급받은 시각 — 하트비트가
 *  매번 getDoc 없이 setDoc(merge) 만으로 생성/갱신할 수 있도록 createdAt을
 *  Firestore 조회가 아니라 localStorage 에서 고정값으로 가져옵니다. */
function readSessionCreatedAt(uid: string): number {
  const key = `cf-session-created:${uid}`;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw) return Number(raw);
    const now = Date.now();
    window.localStorage.setItem(key, String(now));
    return now;
  } catch {
    return Date.now();
  }
}

function forgetSessionId(uid: string) {
  try {
    window.localStorage.removeItem(`cf-session-id:${uid}`);
  } catch {
    // localStorage 접근 불가(프라이빗 모드 등) — 무시
  }
}

/** User-Agent 로 기기/브라우저 이름과 아이콘 키를 대략 유추 */
export function parseDevice(ua: string): { label: string; icon: string } {
  const isTablet = /iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua));
  const isMobile = !isTablet && /Mobi|Android|iPhone/i.test(ua);
  const os = /Mac OS X/i.test(ua)
    ? "Mac"
    : /Windows/i.test(ua)
      ? "Windows"
      : /Android/i.test(ua)
        ? "Android"
        : /iPhone|iPad|iOS/i.test(ua)
          ? "iOS"
          : /Linux/i.test(ua)
            ? "Linux"
            : "알 수 없는 기기";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua)
          ? "Safari"
          : "브라우저";
  const icon = isTablet ? "Tablet" : isMobile ? "Smartphone" : os === "Mac" ? "Laptop" : "Monitor";
  return { label: `${os} · ${browser}`, icon };
}

/**
 * 실제 접속 기기 목록. 계정+브라우저 조합마다 localStorage 에 세션ID를
 * 영구 발급해 같은 브라우저로 재접속하면 같은 문서를 이어서 갱신합니다.
 * 다른 기기(같은 계정)에서 세션을 삭제하면, 그 기기가 앱을 열어둔 상태일
 * 경우 실시간으로 감지해 스스로 로그아웃합니다(서버 없이 클라이언트만으로
 * 가능한 강제 로그아웃 — 그 기기가 오프라인이면 다음 접속 시에만 반영).
 */
export function useSessions() {
  const { authUser } = useAuthUser();
  const uid = authUser?.uid ?? null;
  const [data, setData] = React.useState<SessionDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  const revokedRef = React.useRef(false);

  const mySessionId = React.useMemo(() => {
    if (!uid || typeof window === "undefined") return null;
    return readSessionId(uid);
  }, [uid]);

  // 하트비트: 내 기기의 세션 문서를 생성/갱신
  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid || !mySessionId) return;
    revokedRef.current = false;
    const ref = doc(firebaseDb(), COL.sessions, mySessionId);

    const beat = async () => {
      if (revokedRef.current) return;
      const { label, icon } = parseDevice(navigator.userAgent);
      try {
        // 문서 존재 여부를 매번 getDoc 으로 확인할 필요 없이, merge:true 로
        // 한 번의 쓰기에서 생성/갱신을 모두 처리합니다.
        await setDoc(
          ref,
          {
            uid,
            device: label,
            icon,
            userAgent: navigator.userAgent,
            createdAt: readSessionCreatedAt(uid),
            lastActive: Date.now(),
          },
          { merge: true },
        );
      } catch {
        // 권한 오류(다른 계정이 쓰던 세션ID 충돌 등) — 조용히 무시
      }
    };

    beat();
    const timer = setInterval(beat, HEARTBEAT_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") beat();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [uid, mySessionId]);

  // 내 세션 문서 자체를 구독 — 다른 기기가 삭제하면 즉시 로그아웃
  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid || !mySessionId) return;
    let seen = false;
    const unsub = onSnapshot(
      doc(firebaseDb(), COL.sessions, mySessionId),
      (snap) => {
        if (snap.exists()) {
          seen = true;
          return;
        }
        if (seen && !revokedRef.current) {
          revokedRef.current = true;
          forgetSessionId(uid);
          signOut(firebaseAuth()).catch(() => {});
        }
      },
    );
    return unsub;
  }, [uid, mySessionId]);

  // 내 계정에 속한 전체 기기 목록
  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid) return;
    const q = query(collection(firebaseDb(), COL.sessions), where("uid", "==", uid));
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(
          snap.docs
            .map((d) => ({ id: d.id, ...d.data() }) as SessionDoc)
            .sort((a, b) => b.lastActive - a.lastActive),
        );
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, [uid]);

  const removeSession = React.useCallback(async (id: string) => {
    setData((p) => p.filter((s) => s.id !== id));
    if (isFirebaseConfigured) {
      await deleteDoc(doc(firebaseDb(), COL.sessions, id));
    }
  }, []);

  return { data, loading, mySessionId, removeSession };
}

/* ------------------------------------------------------------------ */
/*  승인 대기 계정 (users, status == PENDING) — 관리자 전용               */
/* ------------------------------------------------------------------ */

export function usePendingUsers() {
  const [data, setData] = React.useState<UserDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);

  React.useEffect(() => {
    if (!isFirebaseConfigured) return;
    const q = query(
      collection(firebaseDb(), COL.users),
      where("status", "==", "PENDING"),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(snap.docs.map((d) => ({ uid: d.id, ...d.data() }) as UserDoc));
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, []);

  const label = React.useCallback(
    (uid: string) => {
      const u = data.find((x) => x.uid === uid);
      return u ? `${u.name} (${u.email})` : uid;
    },
    [data],
  );

  const approve = React.useCallback(
    async (uid: string) => {
      const who = label(uid);
      setData((p) => p.filter((u) => u.uid !== uid));
      await auditedWrite(
        { action: "user.approve", targets: [`users/${uid}`], summary: `${who} 가입 승인` },
        (b) => b.update(doc(firebaseDb(), COL.users, uid), { status: "ACTIVE", updatedAt: new Date() }),
      );
    },
    [label],
  );

  const reject = React.useCallback(
    async (uid: string) => {
      const who = label(uid);
      setData((p) => p.filter((u) => u.uid !== uid));
      await auditedWrite(
        { action: "user.reject", targets: [`users/${uid}`], summary: `${who} 가입 거절` },
        (b) => b.delete(doc(firebaseDb(), COL.users, uid)),
      );
    },
    [label],
  );

  return { data, loading, approve, reject };
}

/* ------------------------------------------------------------------ */
/*  워크스페이스(회사) 기본 정보 — 관리자만 쓰기                          */
/* ------------------------------------------------------------------ */

/** {"a.b.c": v} → {a: {b: {c: v}}} — updateDoc 이 실패할 때(문서 없음)의 setDoc 폴백용 */
function expandDotPaths(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    const parts = key.split(".");
    let cur = out;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const next = cur[seg];
      cur[seg] = typeof next === "object" && next !== null ? next : {};
      cur = cur[seg] as Record<string, unknown>;
    }
    cur[parts[parts.length - 1]] = value;
  }
  return out;
}

const WORKSPACE_DEFAULT: WorkspaceDoc = {
  name: "",
  bizNo: "",
  ceo: "",
  address: "",
  phone: "",
  fiscalYearStart: "",
};

export function useWorkspace() {
  const [data, setData] = React.useState<WorkspaceDoc>(WORKSPACE_DEFAULT);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);

  React.useEffect(() => {
    if (!isFirebaseConfigured) return;
    const unsub = onSnapshot(
      doc(firebaseDb(), COL.workspace, "main"),
      (snap) => {
        setData(
          snap.exists()
            ? { ...WORKSPACE_DEFAULT, ...(snap.data() as Partial<WorkspaceDoc>) }
            : WORKSPACE_DEFAULT,
        );
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, []);

  /** `Partial<WorkspaceDoc>` 전체 교체 패치 또는 "integrations.slack" 같은
   *  점(dot) 경로 부분 패치를 모두 받습니다.
   *
   *  dot 경로는 `updateDoc` 으로 써야 실제로 중첩 필드에 반영됩니다 —
   *  `setDoc(..., {merge:true})` 는 점(.)이 든 문자열 키를 경로로 풀어주지
   *  않고 "integrations.slack" 이라는 글자 그대로의 최상위 필드로 저장해
   *  버립니다. 문서가 아직 없을 때만(첫 저장, 시드 전) 없는 문서에
   *  updateDoc 이 실패하므로 dot 경로를 중첩 객체로 펼쳐 setDoc 으로
   *  생성합니다. */
  const save = React.useCallback(
    async (patch: Partial<WorkspaceDoc> | Record<string, unknown>) => {
      if (!isFirebaseConfigured) return;
      const ref = doc(firebaseDb(), COL.workspace, "main");
      const fields = Object.keys(patch);
      const entry = {
        action: "workspace.update" as const,
        targets: ["workspace/main"],
        summary: `워크스페이스 설정 변경 (${fields.join(", ")})`,
        detail: { fields },
      };
      try {
        await auditedWrite(entry, (b) => b.update(ref, { ...patch, updatedAt: new Date() }));
      } catch {
        await auditedWrite(entry, (b) =>
          b.set(ref, { ...expandDotPaths(patch), updatedAt: new Date() }, { merge: true }),
        );
      }
    },
    [],
  );

  return { data, loading, save };
}

/**
 * Slack/Jandi 웹훅 URL — 관리자 전용 integrationSecrets/main. 알림 발송은
 * 서버 라우트(/api/integrations/notify)가 이 문서를 직접 읽습니다.
 *
 * 예전 버전은 URL을 구성원 전체가 읽는 workspace/main.integrations.*.webhookUrl
 * 에 저장했으므로, 관리자가 설정 화면을 열면 남아 있는 값을 이 문서로
 * 옮기고 workspace 쪽 필드는 지웁니다(한 번만 일어나는 이전 작업).
 */
export function useIntegrationSecrets(workspace: WorkspaceDoc, enabled: boolean) {
  const [data, setData] = React.useState<IntegrationSecretsDoc>({});

  React.useEffect(() => {
    if (!isFirebaseConfigured || !enabled) return;
    return onSnapshot(
      doc(firebaseDb(), COL.integrationSecrets, "main"),
      (snap) => setData((snap.data() as IntegrationSecretsDoc | undefined) ?? {}),
      () => setData({}),
    );
  }, [enabled]);

  const legacySlack = workspace.integrations?.slack?.webhookUrl;
  const legacyJandi = workspace.integrations?.jandi?.webhookUrl;
  React.useEffect(() => {
    if (!isFirebaseConfigured || !enabled) return;
    const legacy = { slack: legacySlack, jandi: legacyJandi };
    for (const key of ["slack", "jandi"] as const) {
      const url = legacy[key];
      if (!url) continue;
      auditedWrite(
        {
          action: "integration.webhook_update",
          targets: ["integrationSecrets/main", "workspace/main"],
          summary: `${key} 웹훅 URL을 관리자 전용 문서로 이전`,
        },
        (b) => {
          b.set(doc(firebaseDb(), COL.integrationSecrets, "main"), { [key]: { webhookUrl: url } }, { merge: true });
          b.update(doc(firebaseDb(), COL.workspace, "main"), {
            [`integrations.${key}.webhookUrl`]: deleteField(),
          });
        },
      ).catch(() => {});
    }
  }, [enabled, legacySlack, legacyJandi]);

  const saveUrl = React.useCallback(
    async (key: "slack" | "jandi", webhookUrl: string) => {
      if (!isFirebaseConfigured) return;
      // URL 자체는 비밀값이라 로그에 남기지 않습니다
      await auditedWrite(
        {
          action: "integration.webhook_update",
          targets: ["integrationSecrets/main"],
          summary: `${key === "slack" ? "Slack" : "잔디"} 웹훅 URL ${webhookUrl ? "변경" : "삭제"}`,
        },
        (b) => b.set(doc(firebaseDb(), COL.integrationSecrets, "main"), { [key]: { webhookUrl } }, { merge: true }),
      );
    },
    [],
  );

  return { data, saveUrl };
}

/* ------------------------------------------------------------------ */
/*  사내 메신저 (채팅)                                                  */
/* ------------------------------------------------------------------ */

export interface ChatSummary {
  id: string;
  type: "dm" | "group";
  name: string;
  memberIds: string[];
  memberNames: Record<string, string>;
  readAt: Record<string, number>;
  /** dm 전용 — 상대방 uid */
  otherUid: string | null;
  lastMessage: string;
  lastMessageAt: number;
  lastMessageSenderId: string | null;
  unread: boolean;
}

function chatDisplayName(c: ChatDoc, meUid: string): { name: string; otherUid: string | null } {
  if (c.type === "group") {
    if (c.name?.trim()) return { name: c.name.trim(), otherUid: null };
    const others = c.memberIds.filter((id) => id !== meUid).map((id) => c.memberNames?.[id] ?? "");
    return { name: others.filter(Boolean).join(", ") || "그룹 채팅", otherUid: null };
  }
  const otherUid = c.memberIds.find((id) => id !== meUid) ?? null;
  return { name: (otherUid && c.memberNames?.[otherUid]) || "알 수 없음", otherUid };
}

/** 내가 속한 모든 대화방 — 실시간, 최근 메시지순 정렬 */
export function useChats() {
  const { uid } = useCurrentUser();
  const [raw, setRaw] = React.useState<ChatDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  // onSnapshot의 에러 콜백도 loading을 false로 내리므로(스피너를 영원히
  // 돌리지 않기 위해), loading===false 만으로는 "진짜 스냅샷을 받았다"를
  // 보장하지 못합니다. 실제 데이터 도착 여부를 구분해야 하는 소비자(예:
  // ChatNotifier)를 위해 별도로 추적합니다.
  const [hasSynced, setHasSynced] = React.useState(false);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid) return;
    const q = query(
      collection(firebaseDb(), COL.chats),
      where("memberIds", "array-contains", uid),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setRaw(snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ChatDoc));
        setLoading(false);
        setHasSynced(true);
      },
      (err) => {
        console.error("[useChats] onSnapshot error", err);
        setLoading(false);
      },
    );
    return unsub;
  }, [uid]);

  const chats: ChatSummary[] = React.useMemo(() => {
    if (!uid) return [];
    return raw
      .map((c) => {
        const { name, otherUid } = chatDisplayName(c, uid);
        const myReadAt = c.readAt?.[uid] ?? 0;
        const lastMessageAt = c.lastMessageAt ?? 0;
        return {
          id: c.id,
          type: c.type,
          name,
          memberIds: c.memberIds,
          memberNames: c.memberNames ?? {},
          readAt: c.readAt ?? {},
          otherUid,
          lastMessage: c.lastMessage ?? "",
          lastMessageAt,
          lastMessageSenderId: c.lastMessageSenderId ?? null,
          unread: lastMessageAt > myReadAt && c.lastMessageSenderId !== uid,
        };
      })
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  }, [raw, uid]);

  const totalUnread = chats.filter((c) => c.unread).length;

  return { chats, loading, hasSynced, totalUnread, myUid: uid };
}

/** 조직도 "메시지" 버튼 — 상대와의 1:1 방을 찾거나 없으면 만들고 id를 반환 */
export async function ensureDirectChat(
  me: { uid: string; name: string },
  other: { uid: string; name: string },
): Promise<string> {
  const id = dmChatId(me.uid, other.uid);
  if (!isFirebaseConfigured) return id;
  const ref = doc(firebaseDb(), COL.chats, id);
  const snap = await getDoc(ref);
  if (!snap.exists()) {
    const payload: Omit<ChatDoc, "id"> = {
      type: "dm",
      memberIds: [me.uid, other.uid],
      memberNames: { [me.uid]: me.name, [other.uid]: other.name },
      lastMessage: "",
      lastMessageAt: 0,
      lastMessageSenderId: null,
      readAt: { [me.uid]: Date.now() },
      createdAt: Date.now(),
      createdBy: me.uid,
    };
    await setDoc(ref, payload);
  }
  return id;
}

/** 그룹 채팅 생성 — 참여자 2인 이상(본인 제외) */
export async function createGroupChat(
  me: { uid: string; name: string },
  members: { uid: string; name: string }[],
  groupName: string,
): Promise<string> {
  if (!isFirebaseConfigured) throw new Error("Firebase 미설정");
  const ref = doc(collection(firebaseDb(), COL.chats));
  const memberIds = Array.from(new Set([me.uid, ...members.map((m) => m.uid)]));
  const memberNames: Record<string, string> = { [me.uid]: me.name };
  members.forEach((m) => {
    memberNames[m.uid] = m.name;
  });
  const payload: Omit<ChatDoc, "id"> = {
    type: "group",
    memberIds,
    memberNames,
    name: groupName.trim(),
    lastMessage: "",
    lastMessageAt: 0,
    lastMessageSenderId: null,
    readAt: { [me.uid]: Date.now() },
    createdAt: Date.now(),
    createdBy: me.uid,
  };
  await setDoc(ref, payload);
  return ref.id;
}

/**
 * 그룹 채팅방 나가기 — 남은 멤버에게 안내 메시지를 남긴 뒤 memberIds 에서
 * 본인만 뺍니다(firestore.rules 는 그룹방에서 "본인 하나만 빠지는" 축소만
 * 허용). 안내 메시지는 멤버여야 쓸 수 있으므로 반드시 먼저 보냅니다.
 * 1:1 방은 id 가 두 uid 로 고정돼 있어 나가기를 지원하지 않습니다.
 */
export async function leaveGroupChat(chatId: string, me: { uid: string; name: string }) {
  if (!isFirebaseConfigured) return;
  const now = Date.now();
  const text = `${me.name}님이 나갔습니다.`;
  const message: Omit<ChatMessageDoc, "id"> = {
    chatId,
    senderId: me.uid,
    senderName: me.name,
    type: "system",
    text,
    createdAt: now,
  };
  await setDoc(doc(firebaseDb(), chatMessagesPath(chatId), crypto.randomUUID()), message);
  await updateDoc(doc(firebaseDb(), COL.chats, chatId), {
    memberIds: arrayRemove(me.uid),
    lastMessage: text,
    lastMessageAt: now,
    lastMessageSenderId: me.uid,
    [`readAt.${me.uid}`]: deleteField(),
  });
}

/** 대화방 하나의 메시지 — 실시간 구독 + 낙관적 전송(텍스트/파일) */
export function useChatMessages(chatId: string | null) {
  const { uid, name } = useCurrentUser();
  const [data, setData] = React.useState<ChatMessageDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  const [added, setAdded] = React.useState<ChatMessageDoc[]>([]);

  // 대화방을 옮길 때 이전 방의 낙관적(optimistic) 메시지가 새 방에 섞여
  // 보이지 않도록 렌더 중에 초기화합니다(리액트가 권장하는 "prop 변화에
  // 따라 state 조정" 패턴 — effect 안에서 동기 setState 하지 않습니다).
  const [seenChatId, setSeenChatId] = React.useState(chatId);
  if (chatId !== seenChatId) {
    setSeenChatId(chatId);
    setAdded([]);
  }

  React.useEffect(() => {
    if (!isFirebaseConfigured || !chatId) return;
    const q = query(
      collection(firebaseDb(), chatMessagesPath(chatId)),
      orderBy("createdAt"),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ChatMessageDoc));
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, [chatId]);

  const messages = React.useMemo(() => {
    const extra = added.filter((a) => !data.some((d) => d.id === a.id));
    return [...data, ...extra].sort((a, b) => a.createdAt - b.createdAt);
  }, [data, added]);

  const bumpChat = React.useCallback(
    async (preview: string, at: number) => {
      if (!chatId || !uid) return;
      await updateDoc(doc(firebaseDb(), COL.chats, chatId), {
        lastMessage: preview,
        lastMessageAt: at,
        lastMessageSenderId: uid,
        [`readAt.${uid}`]: at,
      }).catch(() => {});
    },
    [chatId, uid],
  );

  const sendText = React.useCallback(
    async (text: string) => {
      const body = text.trim();
      if (!body || !chatId || !uid) return;
      // Date.now()를 id로 쓰면 텍스트/파일을 거의 동시에 보낼 때 같은 id가
      // 나와 먼저 보낸 메시지가 setDoc으로 조용히 덮어써질 수 있어
      // randomUUID로 충돌 없는 id를 씁니다.
      const id = crypto.randomUUID();
      const now = Date.now();
      const payload: Omit<ChatMessageDoc, "id"> = {
        chatId,
        senderId: uid,
        senderName: name,
        type: "text",
        text: body,
        createdAt: now,
      };
      setAdded((p) => [...p, { id, ...payload }]);
      if (!isFirebaseConfigured) return;
      await setDoc(doc(firebaseDb(), chatMessagesPath(chatId), id), payload);
      await bumpChat(body.length > 80 ? `${body.slice(0, 80)}…` : body, now);
    },
    [chatId, uid, name, bumpChat],
  );

  const sendFile = React.useCallback(
    async (file: File) => {
      if (!chatId || !uid || !isFirebaseConfigured) return;
      // storage.rules가 파일당 20MB 초과 업로드를 거부하므로, 그 전에
      // 먼저 걸러 불필요한 업로드 시도와 모호한 실패를 막습니다.
      if (file.size > CHAT_FILE_MAX_BYTES) {
        throw new Error(
          `파일이 너무 큽니다. ${CHAT_FILE_MAX_MB}MB 이하 파일만 보낼 수 있어요.`,
        );
      }
      const id = crypto.randomUUID();
      // file.name을 그대로 Storage 경로에 이어붙이면 "/" 등이 섞여 있을 때
      // chats/{chatId}/ 밑에 예상 못한 하위 경로가 생기고, storage.rules의
      // {fileName} 와일드카드(단일 세그먼트)와 어긋나 업로드가 조용히
      // 거부됩니다 — 경로에는 안전한 이름만 쓰고, 원본 파일명은 표시/다운로드용
      // fileName 필드에 그대로 보존합니다.
      const safeName = file.name.replace(/[/\\?%*:|"<>]/g, "_");
      const path = `chats/${chatId}/${id}-${safeName}`;
      const ref = storageRef(firebaseStorage(), path);
      const snap = await uploadBytes(ref, file);
      const url = await getDownloadURL(snap.ref);
      const isImage = file.type.startsWith("image/");
      const now = Date.now();
      const payload: Omit<ChatMessageDoc, "id"> = {
        chatId,
        senderId: uid,
        senderName: name,
        type: isImage ? "image" : "file",
        fileUrl: url,
        fileName: file.name,
        fileSize: file.size,
        fileType: file.type,
        createdAt: now,
      };
      setAdded((p) => [...p, { id, ...payload }]);
      await setDoc(doc(firebaseDb(), chatMessagesPath(chatId), id), payload);
      await bumpChat(isImage ? "사진을 보냈습니다" : `파일 · ${file.name}`, now);
    },
    [chatId, uid, name, bumpChat],
  );

  const markRead = React.useCallback(() => {
    if (!chatId || !uid || !isFirebaseConfigured) return;
    updateDoc(doc(firebaseDb(), COL.chats, chatId), {
      [`readAt.${uid}`]: Date.now(),
    }).catch(() => {});
  }, [chatId, uid]);

  return { messages, loading, sendText, sendFile, markRead, myUid: uid };
}

/* ------------------------------------------------------------------ */
/*  알림 센터                                                           */
/* ------------------------------------------------------------------ */

export interface Notification {
  id: string;
  cat: InboxCat;
  title: string;
  desc: string;
  time: string;
  to: string;
  icon: string;
  unread: boolean;
}

interface InboxDoc {
  cat: InboxCat;
  title: string;
  desc: string;
  href: string;
  icon: string;
  at: Timestamp | null;
  readAt: Timestamp | null;
}

const INBOX_LIMIT = 30;

function inboxTime(t: Timestamp | null) {
  if (!t) return "방금";
  const d = t.toDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 헤더 알림벨. 두 종류를 합칩니다.
 * - 상태에서 바로 계산하는 항목: 내 결재 차례 · 안 읽은 공지. 처리하면
 *   저절로 사라지고, 읽음 표시는 이 브라우저(localStorage)에만 남습니다.
 * - 받은편지함(users/{나}/inbox): 내 기안의 승인·반려, 연차 결정, Task 담당
 *   지정, 댓글·멘션. 서버(/api/notifications)가 확인하고 쓰며 읽음 표시
 *   (readAt)가 계정에 저장돼 다른 기기에서도 유지됩니다.
 * 설정 > 알림의 서비스 내 알림 토글을 끄면 해당 종류는 보이지 않습니다
 * (받은편지함은 서버가 아예 쓰지 않음).
 */
/** 오늘 날짜(로컬 "YYYY-MM-DD") — 자정에 한 번 바뀝니다 (useNow 처럼 매초 렌더하지 않음) */
function useToday(): string {
  const [today, setToday] = React.useState(() => localDateStr());
  React.useEffect(() => {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const t = setTimeout(() => setToday(localDateStr()), next.getTime() - now.getTime() + 1000);
    return () => clearTimeout(t);
  }, [today]);
  return today;
}

export function useNotifications() {
  const { data: approvals, actingFor } = useApprovals();
  const { delegation } = useMyDelegation();
  const { nameOf } = useOrgPeople();
  const today = useToday();
  const { data: notices } = useNotices();
  const me = useCurrentUser();
  const { profile } = useAuthUser();
  const toggles = profile?.gwSettings?.toggles;
  const approvalOn = toggles?.inboxApproval !== false;
  const noticeOn = toggles?.inboxNotice !== false;

  const [inbox, setInbox] = React.useState<{ uid: string; docs: (InboxDoc & { id: string })[] } | null>(null);
  React.useEffect(() => {
    if (!isFirebaseConfigured || !me.uid) return;
    const uid = me.uid;
    return onSnapshot(
      query(collection(firebaseDb(), "users", uid, "inbox"), orderBy("at", "desc"), limit(INBOX_LIMIT)),
      (snap) => setInbox({ uid, docs: snap.docs.map((d) => ({ id: d.id, ...(d.data() as InboxDoc) })) }),
      () => setInbox({ uid, docs: [] }),
    );
  }, [me.uid]);
  const inboxDocs = React.useMemo(() => (inbox?.uid === me.uid ? inbox.docs : []), [inbox, me.uid]);

  // 계산 항목의 읽음 상태 — 계정이 바뀐 딱 한 번만 저장값을 불러옵니다
  // (렌더 중 상태 조정 패턴, effect 안에서 setState 하지 않음)
  const [read, setRead] = React.useState<Record<string, boolean>>({});
  const [readForUid, setReadForUid] = React.useState<string | null>(null);
  if (me.uid !== readForUid) {
    setReadForUid(me.uid);
    setRead(me.uid ? Object.fromEntries(getReadIds(me.uid).map((id) => [id, true])) : {});
  }

  const derived = React.useMemo(() => {
    // bucket === "pending"만 보면 회사 전체 상신 문서가 다 내 알림으로
    // 뜹니다 — isPendingApprover로 결재선의 현재 차례가 나인 문서만 골라야
    // /approval, /my 등 다른 화면의 "결재 대기" 집계와도 건수가 맞습니다.
    const ap = !approvalOn
      ? []
      : approvals
          .filter((a) => a.bucket === "pending" && isPendingApprover(a, me, actingFor))
          .sort((a, b) => a.order - b.order)
          .map((a) => ({
            id: `ap-${a.no}`,
            cat: "결재" as const,
            title: `${isProxyTurn(a, me.uid, actingFor) ? "대리 결재" : "결재 대기"} · ${a.title}`,
            desc: `${a.author} 기안 · ${a.type}`,
            time: a.date,
            to: `/approval/${a.no}`,
            icon: "FileCheck2",
          }));
    const no = !noticeOn
      ? []
      : notices
          .filter((n) => isNoticeUnread(n, me.uid))
          .sort((a, b) => a.order - b.order)
          .map((n) => ({
            id: `no-${n.id}`,
            cat: "공지" as const,
            title: n.pinned ? `[필독] ${n.title}` : n.title,
            desc: `${n.author} · ${n.date}`,
            time: n.date,
            to: `/notice/${n.id}`,
            icon: "Megaphone",
          }));
    // 내가 걸어 둔 결재 위임이 내일·오늘 끝나면 — 복귀 후 결재를 다시 챙기도록
    const ending =
      approvalOn && delegation?.from && delegation.until
        ? delegationEnding({ fromMs: delegation.from.toMillis(), untilMs: delegation.until.toMillis() }, today)
        : null;
    const dg =
      ending && delegation
        ? [
            {
              id: `dg-${delegation.until.toMillis()}-${ending}`,
              cat: "결재" as const,
              title: `결재 위임이 ${ending === "today" ? "오늘" : "내일"} 끝납니다`,
              desc: `${nameOf(delegation.delegateUid)}님 대리 결재 · ${delegationLastDay(delegation.until.toMillis()).replaceAll("-", ".")}까지`,
              time: ending === "today" ? "오늘" : "내일",
              to: "/approval",
              icon: "UserCheck",
            },
          ]
        : [];
    return { ap, no, dg };
  }, [approvals, notices, me, approvalOn, noticeOn, actingFor, delegation, today, nameOf]);

  // 더 이상 목록에 없는(처리했거나 밀려난) 항목 id 는 저장에서 걸러 용량이 늘지 않게
  React.useEffect(() => {
    if (!me.uid) return;
    const ids = new Set([...derived.ap, ...derived.dg, ...derived.no].map((n) => n.id));
    saveReadIds(me.uid, Object.keys(read).filter((id) => ids.has(id)));
  }, [read, me.uid, derived]);

  const items: Notification[] = React.useMemo(() => {
    const box = inboxDocs.map((d) => ({
      id: `in-${d.id}`,
      cat: d.cat,
      title: d.title,
      desc: d.desc,
      time: inboxTime(d.at),
      to: d.href,
      icon: d.icon,
      unread: !d.readAt,
    }));
    const mark = <T extends { id: string }>(n: T) => ({ ...n, unread: !read[n.id] });
    // 처리할 일(결재 차례)을 맨 위에, 그다음 최신 받은편지함, 안 읽은 공지
    return [...derived.ap.map(mark), ...derived.dg.map(mark), ...box, ...derived.no.map(mark)];
  }, [derived, inboxDocs, read]);

  const markRead = React.useCallback(
    (ids: string[]) => {
      const inboxIds = ids.filter((id) => id.startsWith("in-")).map((id) => id.slice(3));
      const local = ids.filter((id) => !id.startsWith("in-"));
      if (local.length) setRead((r) => ({ ...r, ...Object.fromEntries(local.map((id) => [id, true])) }));
      const unreadInbox = inboxIds.filter((id) => inboxDocs.some((d) => d.id === id && !d.readAt));
      if (!unreadInbox.length || !isFirebaseConfigured || !me.uid) return;
      const batch = writeBatch(firebaseDb());
      for (const id of unreadInbox) {
        batch.update(doc(firebaseDb(), "users", me.uid, "inbox", id), { readAt: serverTimestamp() });
      }
      batch.commit().catch(() => {});
    },
    [inboxDocs, me.uid],
  );

  return { items, unread: items.filter((n) => n.unread).length, markRead };
}

/* ------------------------------------------------------------------ */
/*  시드 실행 (관리자 화면에서 호출)                                     */
/* ------------------------------------------------------------------ */

export async function runSeed(
  admin: { uid: string; email: string | null; name?: string | null } | null,
  onProgress?: (done: number, total: number) => void,
): Promise<number> {
  if (!isFirebaseConfigured) throw new Error("Firebase 미설정");
  const db = firebaseDb();
  const seed = buildSeed();
  const total = seed.length + (admin ? 3 + 4 : 0); // +3 leaves 샘플 +4 events 샘플
  let done = 0;

  for (const s of seed) {
    const ref = doc(db, s.collection, s.id);
    // 관리자 전용 컬렉션(워크스페이스 설정)은 감사 로그와 함께만 쓸 수 있습니다
    if (s.collection === COL.workspace) {
      await auditedWrite(
        { action: "seed", targets: [`${s.collection}/${s.id}`], summary: "시드: 워크스페이스 기본 설정" },
        (b) => b.set(ref, s.data, { merge: true }),
      );
    } else {
      await setDoc(ref, s.data, { merge: true });
    }
    done += 1;
    onProgress?.(done, total);
  }

  // 시드 실행자 본인 앞으로 휴가·초과근무 신청 샘플 (leaves 는 uid 종속이라 여기서 생성)
  if (admin) {
    const who = admin.name?.trim() || admin.email?.split("@")[0] || "관리자";
    const y = new Date().getFullYear();
    const sampleLeaves = [
      { kind: "연차", start: `${y}-03-14`, end: `${y}-03-14`, days: 1, hours: 0, reason: "개인 사유", status: "승인" },
      { kind: "반차", start: `${y}-05-02`, end: `${y}-05-02`, days: 0.5, hours: 0, reason: "병원 진료", status: "승인" },
      { kind: "초과근무", start: `${y}-06-20`, end: `${y}-06-20`, days: 0, hours: 3, reason: "배포 대응", status: "대기" },
    ];
    for (let i = 0; i < sampleLeaves.length; i++) {
      const id = `${admin.uid}-seed-${i}`;
      // 승인 상태로 바로 만드는 건 관리자 경로라 감사 로그가 필요합니다
      await auditedWrite(
        { action: "seed", targets: [`leaves/${id}`], summary: `시드: 연차 샘플 (${sampleLeaves[i].kind})` },
        (b) =>
          b.set(doc(db, COL.leaves, id), {
            uid: admin.uid,
            who,
            order: Date.now() - i * 1000,
            ...sampleLeaves[i],
          }),
      );
      done += 1;
      onProgress?.(done, total);
    }

    // 캘린더 일정 샘플 (events 는 owner 종속이라 여기서 생성 · 이번 달 기준)
    const n = new Date();
    const p2 = (x: number) => String(x).padStart(2, "0");
    const day = (d: number) =>
      `${n.getFullYear()}-${p2(n.getMonth() + 1)}-${p2(Math.min(28, Math.max(1, d)))}`;
    const catColor: Record<string, string> = {
      회의: "#4f46e5", 미팅: "#0ea5e9", 개인: "#16a34a", 마감: "#f59e0b", 기타: "#64748b",
    };
    const sampleEvents = [
      { title: "플랫폼 주간 스프린트 회의", date: day(n.getDate()), start: "10:00", finish: "11:00", category: "회의", location: "본사 7F 회의실 A" },
      { title: "결재 정책 유관부서 리뷰", date: day(n.getDate() + 1), start: "13:30", finish: "14:30", category: "미팅", location: "온라인 (Meet)" },
      { title: "신규 입사자 온보딩 멘토링", date: day(n.getDate() + 2), start: "15:00", finish: "16:00", category: "개인", location: "본사 5F 라운지" },
      { title: "월간 업무보고 상신 마감", date: day(25), start: "", finish: "", category: "마감", location: "전자결재" },
    ];
    for (let i = 0; i < sampleEvents.length; i++) {
      const e = sampleEvents[i];
      const allDay = !e.start;
      await setDoc(doc(db, COL.events, `${admin.uid}-evt-${i}`), {
        title: e.title,
        date: e.date,
        end: e.date,
        start: e.start,
        finish: e.finish,
        allDay,
        category: e.category,
        location: e.location,
        memo: "",
        owner: admin.uid,
        ownerName: who,
        color: catColor[e.category] ?? "#64748b",
        order:
          Number(e.date.replace(/-/g, "")) * 10000 +
          Number((e.start || "0000").replace(":", "")),
      });
      done += 1;
      onProgress?.(done, total);
    }
  }
  return done;
}
