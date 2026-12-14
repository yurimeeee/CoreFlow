"use client";

import * as React from "react";
import { collection, deleteDoc, doc, getDocs, query, setDoc, where } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { useAuthUser } from "@/hooks/useAuthUser";
import { clip, contentWrite, type AuditEntry } from "../audit";
import { createGoogleCalendarEvent } from "@/lib/googleCalendar";
import { localDateStr } from "@/lib/utils";
import { COL, EVENT_CATEGORIES, losesBookingRace, type BookingDoc, type EventDoc } from "../firestore";
import { useGwCollection } from "./shared";
import { useCurrentUser } from "./user";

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
