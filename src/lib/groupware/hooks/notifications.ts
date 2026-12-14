"use client";

import * as React from "react";
import { collection, doc, limit, onSnapshot, orderBy, query, serverTimestamp, Timestamp, writeBatch } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { useAuthUser } from "@/hooks/useAuthUser";
import { getReadIds, saveReadIds } from "@/lib/notificationRead";
import type { InboxCat } from "@/app/api/notifications/route";
import { localDateStr } from "@/lib/utils";
import { delegationEnding, delegationLastDay } from "@/lib/delegation";
import { isNoticeUnread } from "../firestore";
import { isPendingApprover, isProxyTurn, useApprovals, useMyDelegation } from "./approvals";
import { useNotices } from "./notices";
import { useOrgPeople } from "./org";
import { useCurrentUser } from "./user";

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
