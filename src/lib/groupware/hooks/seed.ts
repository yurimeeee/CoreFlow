"use client";

import { doc, setDoc } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { auditedWrite } from "../audit";
import { COL, buildSeed } from "../firestore";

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
