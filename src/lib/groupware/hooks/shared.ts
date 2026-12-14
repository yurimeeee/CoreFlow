"use client";

import * as React from "react";
import { collection, onSnapshot, orderBy, query } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { clip, type AuditEntry } from "../audit";

export const two = (n: number) => String(n).padStart(2, "0");

/* ------------------------------------------------------------------ */
/*  제네릭 실시간 컬렉션 훅 (Firestore → 정적 데이터 폴백)               */
/* ------------------------------------------------------------------ */

export type Source = "firestore" | "fallback";

export function useGwCollection<T>(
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

/** 관리자가 남의 댓글을 지울 때 남길 감사 로그 — 내 댓글이면 null */
export function commentDeleteAudit(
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
