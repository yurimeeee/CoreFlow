"use client";

import * as React from "react";
import { collection, deleteDoc, doc, onSnapshot, orderBy, query, serverTimestamp, setDoc, Timestamp, updateDoc, where } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { useAuthUser } from "@/hooks/useAuthUser";
import { notifyEvent } from "@/lib/integrations/notify";
import { pushInbox } from "@/lib/inbox";
import { clip, contentWrite, type AuditEntry } from "../audit";
import { delegationRange, isActiveDelegation, type DelegationDoc } from "@/lib/delegation";
import { APPROVAL_ROWS } from "../data";
import { COL, approvalCommentsPath, type ApprovalCommentDoc, type ApprovalDoc, type LeaveDoc } from "../firestore";
import { type Source, commentDeleteAudit, two } from "./shared";
import { useCurrentUser } from "./user";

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
