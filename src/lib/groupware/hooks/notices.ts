"use client";

import * as React from "react";
import { arrayUnion, collection, doc, increment, onSnapshot, orderBy, query, type Query, setDoc, updateDoc, where } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { useAuthUser } from "@/hooks/useAuthUser";
import { notifyEvent } from "@/lib/integrations/notify";
import { pushInbox } from "@/lib/inbox";
import { contentWrite } from "../audit";
import { COL, noticeCommentsPath, type NoticeCommentDoc, type NoticeDoc } from "../firestore";
import { NOTICE_ALL, NOTICE_PINNED } from "../data";
import { commentDeleteAudit, two } from "./shared";
import { useCurrentUser } from "./user";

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
 * 자체가 거부됩니다(approvals와 동일한 이유 — approvals.ts의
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
