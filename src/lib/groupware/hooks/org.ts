"use client";

import * as React from "react";
import { doc, serverTimestamp, updateDoc } from "firebase/firestore";
import { firebaseDb, isFirebaseConfigured } from "@/lib/firebase";
import { useAuthUser } from "@/hooks/useAuthUser";
import { auditedWrite } from "../audit";
import type { UserDoc } from "@/types/user";
import type { Person } from "../data";
import { COL, type TeamDoc } from "../firestore";
import { useGwCollection } from "./shared";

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
