"use client";

import { useAuthUser } from "@/hooks/useAuthUser";
import { useTeams } from "./org";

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
