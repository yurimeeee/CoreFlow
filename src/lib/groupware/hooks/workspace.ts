"use client";

import * as React from "react";
import { deleteField, doc, onSnapshot } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { auditedWrite } from "../audit";
import { COL, type IntegrationSecretsDoc, type WorkspaceDoc } from "../firestore";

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
