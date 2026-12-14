"use client";

import * as React from "react";
import { collection, doc, onSnapshot, orderBy, query, setDoc, updateDoc } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { useAuthUser } from "@/hooks/useAuthUser";
import { pushInbox } from "@/lib/inbox";
import { clip, contentWrite, type AuditEntry } from "../audit";
import { BOARD } from "../data";
import { COL, TASK_COLUMNS, taskCommentsPath, type TaskCommentDoc, type TaskDoc } from "../firestore";
import { commentDeleteAudit, useGwCollection } from "./shared";
import { useCurrentUser } from "./user";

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
