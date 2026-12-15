"use client";

import * as React from "react";
import { collection, deleteDoc, doc, onSnapshot, query, setDoc, updateDoc, where } from "firebase/firestore";
import { getDownloadURL, ref as storageRef, uploadBytes } from "firebase/storage";
import { signOut } from "firebase/auth";
import { firebaseAuth, firebaseDb, firebaseStorage, isFirebaseConfigured } from "@/lib/firebase";
import { useAuthUser } from "@/hooks/useAuthUser";
import { clearTwoFactorVerified } from "@/lib/twoFactorSession";
import { adoptTwoFactorToken, twoFactorApi } from "@/lib/twoFactorApi";
import { auditedWrite } from "../audit";
import type { UserDoc, UserRole } from "@/types/user";
import { ROLE_LABEL } from "@/lib/roles";
import { COL, type SessionDoc } from "../firestore";

/* ------------------------------------------------------------------ */
/*  개인 설정 (users/{uid}.gwSettings)                                  */
/* ------------------------------------------------------------------ */

export function useGwSettings() {
  const { authUser, profile } = useAuthUser();

  const save = React.useCallback(
    async (patch: Record<string, unknown>) => {
      if (!isFirebaseConfigured || !authUser) return;
      await updateDoc(doc(firebaseDb(), COL.users, authUser.uid), {
        ...patch,
        updatedAt: new Date(),
      });
    },
    [authUser],
  );

  /** 프로필/서명 이미지를 Storage(users/{uid})에 올리고 users 문서에 URL 저장 */
  const uploadImage = React.useCallback(
    async (kind: "profile" | "signature", file: File) => {
      if (!isFirebaseConfigured || !authUser) return null;
      const ext = (file.name.split(".").pop() || "png").toLowerCase();
      const snap = await uploadBytes(
        storageRef(firebaseStorage(), `users/${authUser.uid}/${kind}.${ext}`),
        file,
        { contentType: file.type || "image/png", customMetadata: { kind } },
      );
      const url = await getDownloadURL(snap.ref);
      const field = kind === "profile" ? "profileImageUrl" : "signatureUrl";
      await updateDoc(doc(firebaseDb(), COL.users, authUser.uid), {
        [field]: url,
        updatedAt: new Date(),
      });
      return url;
    },
    [authUser],
  );

  const clearImage = React.useCallback(
    async (kind: "profile" | "signature") => {
      if (!isFirebaseConfigured || !authUser) return;
      const field = kind === "profile" ? "profileImageUrl" : "signatureUrl";
      await updateDoc(doc(firebaseDb(), COL.users, authUser.uid), {
        [field]: null,
        updatedAt: new Date(),
      });
    },
    [authUser],
  );

  return {
    profile,
    canSave: !!authUser && !!profile && isFirebaseConfigured,
    save,
    uploadImage,
    clearImage,
  };
}

/* ------------------------------------------------------------------ */
/*  2FA (TOTP) 등록 · 해제 · 백업 코드                                   */
/* ------------------------------------------------------------------ */

/**
 * 2FA 상태와 동작. 비밀키·백업 코드는 서버만 다루므로(userSecrets 는
 * 클라이언트 접근 불가) 모든 동작이 /api/auth/two-factor 를 거칩니다.
 * 켜짐 여부는 users/{uid}.twoFactorId(프로필 구독)로 바로 반영되고, 남은
 * 백업 코드 수만 서버에 따로 물어봅니다.
 */
export function useTwoFactor() {
  const { authUser, profile } = useAuthUser();
  const twoFactorId = profile?.twoFactorId ?? null;
  const enabled = !!twoFactorId;
  const [backupCount, setBackupCount] = React.useState(0);

  const refreshStatus = React.useCallback(async () => {
    const r = await twoFactorApi("status");
    if (r.ok) setBackupCount(r.backupCount ?? 0);
  }, []);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !authUser || !twoFactorId) return;
    let alive = true;
    twoFactorApi("status").then((r) => {
      if (alive && r.ok) setBackupCount(r.backupCount ?? 0);
    });
    return () => {
      alive = false;
    };
  }, [authUser, twoFactorId]);

  /** 서버가 새 비밀키를 만들어 돌려줍니다 — QR로 보여 줄 값 */
  const startEnroll = React.useCallback(async () => {
    const r = await twoFactorApi("enrollStart");
    if (!r.ok || !r.secret) throw r;
    return r.secret;
  }, []);

  /**
   * 앱 코드를 확인해 등록을 마칩니다. 받은 토큰으로 먼저 다시 로그인한 뒤에
   * 켜야(enrollActivate) 켜지는 순간에도 이 세션이 2FA 통과 상태입니다.
   */
  const confirmEnroll = React.useCallback(async (code: string) => {
    const r = await twoFactorApi("enrollConfirm", code);
    if (!r.ok || !r.token || !r.twoFactorId || !r.backupCodes) throw r;
    await adoptTwoFactorToken(r.token, r.twoFactorId);
    const a = await twoFactorApi("enrollActivate");
    if (!a.ok) throw a;
    return r.backupCodes;
  }, []);

  const disable = React.useCallback(
    async (code: string) => {
      const r = await twoFactorApi("disable", code);
      if (!r.ok) throw r;
      if (authUser) clearTwoFactorVerified(authUser.uid);
    },
    [authUser],
  );

  /** 기존 백업 코드를 모두 폐기하고 새 8개를 발급합니다. */
  const regenerateBackupCodes = React.useCallback(async (): Promise<string[]> => {
    const r = await twoFactorApi("regenerateBackupCodes");
    if (!r.ok || !r.backupCodes) throw r;
    await refreshStatus();
    return r.backupCodes;
  }, [refreshStatus]);

  return {
    enabled,
    backupCount: enabled ? backupCount : 0,
    startEnroll,
    confirmEnroll,
    disable,
    regenerateBackupCodes,
  };
}

/* ------------------------------------------------------------------ */
/*  접속 기기(브라우저) 세션 추적 — sessions/{sessionId}                  */
/* ------------------------------------------------------------------ */

const HEARTBEAT_MS = 5 * 60 * 1000; // 5분마다 lastActive 갱신

function readSessionId(uid: string): string {
  const key = `cf-session-id:${uid}`;
  try {
    let id = window.localStorage.getItem(key);
    if (!id) {
      id =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      window.localStorage.setItem(key, id);
    }
    return id;
  } catch {
    return `s-${Date.now()}`;
  }
}

/** 이 기기(브라우저+계정)가 세션ID를 처음 발급받은 시각 — 하트비트가
 *  매번 getDoc 없이 setDoc(merge) 만으로 생성/갱신할 수 있도록 createdAt을
 *  Firestore 조회가 아니라 localStorage 에서 고정값으로 가져옵니다. */
function readSessionCreatedAt(uid: string): number {
  const key = `cf-session-created:${uid}`;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw) return Number(raw);
    const now = Date.now();
    window.localStorage.setItem(key, String(now));
    return now;
  } catch {
    return Date.now();
  }
}

function forgetSessionId(uid: string) {
  try {
    window.localStorage.removeItem(`cf-session-id:${uid}`);
  } catch {
    // localStorage 접근 불가(프라이빗 모드 등) — 무시
  }
}

/** User-Agent 로 기기/브라우저 이름과 아이콘 키를 대략 유추 */
export function parseDevice(ua: string): { label: string; icon: string } {
  const isTablet = /iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua));
  const isMobile = !isTablet && /Mobi|Android|iPhone/i.test(ua);
  const os = /Mac OS X/i.test(ua)
    ? "Mac"
    : /Windows/i.test(ua)
      ? "Windows"
      : /Android/i.test(ua)
        ? "Android"
        : /iPhone|iPad|iOS/i.test(ua)
          ? "iOS"
          : /Linux/i.test(ua)
            ? "Linux"
            : "알 수 없는 기기";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua)
          ? "Safari"
          : "브라우저";
  const icon = isTablet ? "Tablet" : isMobile ? "Smartphone" : os === "Mac" ? "Laptop" : "Monitor";
  return { label: `${os} · ${browser}`, icon };
}

/**
 * 실제 접속 기기 목록. 계정+브라우저 조합마다 localStorage 에 세션ID를
 * 영구 발급해 같은 브라우저로 재접속하면 같은 문서를 이어서 갱신합니다.
 * 다른 기기(같은 계정)에서 세션을 삭제하면, 그 기기가 앱을 열어둔 상태일
 * 경우 실시간으로 감지해 스스로 로그아웃합니다(서버 없이 클라이언트만으로
 * 가능한 강제 로그아웃 — 그 기기가 오프라인이면 다음 접속 시에만 반영).
 */
export function useSessions() {
  const { authUser } = useAuthUser();
  const uid = authUser?.uid ?? null;
  const [data, setData] = React.useState<SessionDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  const revokedRef = React.useRef(false);

  const mySessionId = React.useMemo(() => {
    if (!uid || typeof window === "undefined") return null;
    return readSessionId(uid);
  }, [uid]);

  // 하트비트: 내 기기의 세션 문서를 생성/갱신
  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid || !mySessionId) return;
    revokedRef.current = false;
    const ref = doc(firebaseDb(), COL.sessions, mySessionId);

    const beat = async () => {
      if (revokedRef.current) return;
      const { label, icon } = parseDevice(navigator.userAgent);
      try {
        // 문서 존재 여부를 매번 getDoc 으로 확인할 필요 없이, merge:true 로
        // 한 번의 쓰기에서 생성/갱신을 모두 처리합니다.
        await setDoc(
          ref,
          {
            uid,
            device: label,
            icon,
            userAgent: navigator.userAgent,
            createdAt: readSessionCreatedAt(uid),
            lastActive: Date.now(),
          },
          { merge: true },
        );
      } catch {
        // 권한 오류(다른 계정이 쓰던 세션ID 충돌 등) — 조용히 무시
      }
    };

    beat();
    const timer = setInterval(beat, HEARTBEAT_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") beat();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [uid, mySessionId]);

  // 내 세션 문서 자체를 구독 — 다른 기기가 삭제하면 즉시 로그아웃
  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid || !mySessionId) return;
    let seen = false;
    const unsub = onSnapshot(
      doc(firebaseDb(), COL.sessions, mySessionId),
      (snap) => {
        if (snap.exists()) {
          seen = true;
          return;
        }
        if (seen && !revokedRef.current) {
          revokedRef.current = true;
          forgetSessionId(uid);
          signOut(firebaseAuth()).catch(() => {});
        }
      },
    );
    return unsub;
  }, [uid, mySessionId]);

  // 내 계정에 속한 전체 기기 목록
  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid) return;
    const q = query(collection(firebaseDb(), COL.sessions), where("uid", "==", uid));
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(
          snap.docs
            .map((d) => ({ id: d.id, ...d.data() }) as SessionDoc)
            .sort((a, b) => b.lastActive - a.lastActive),
        );
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, [uid]);

  const removeSession = React.useCallback(async (id: string) => {
    setData((p) => p.filter((s) => s.id !== id));
    if (isFirebaseConfigured) {
      await deleteDoc(doc(firebaseDb(), COL.sessions, id));
    }
  }, []);

  return { data, loading, mySessionId, removeSession };
}

/* ------------------------------------------------------------------ */
/*  승인 대기 계정 (users, status == PENDING) — 관리자 전용               */
/* ------------------------------------------------------------------ */

export function usePendingUsers() {
  const [data, setData] = React.useState<UserDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);

  React.useEffect(() => {
    if (!isFirebaseConfigured) return;
    const q = query(
      collection(firebaseDb(), COL.users),
      where("status", "==", "PENDING"),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(snap.docs.map((d) => ({ uid: d.id, ...d.data() }) as UserDoc));
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, []);

  const label = React.useCallback(
    (uid: string) => {
      const u = data.find((x) => x.uid === uid);
      return u ? `${u.name} (${u.email})` : uid;
    },
    [data],
  );

  const approve = React.useCallback(
    async (uid: string) => {
      const who = label(uid);
      setData((p) => p.filter((u) => u.uid !== uid));
      await auditedWrite(
        { action: "user.approve", targets: [`users/${uid}`], summary: `${who} 가입 승인` },
        (b) => b.update(doc(firebaseDb(), COL.users, uid), { status: "ACTIVE", updatedAt: new Date() }),
      );
    },
    [label],
  );

  const reject = React.useCallback(
    async (uid: string) => {
      const who = label(uid);
      setData((p) => p.filter((u) => u.uid !== uid));
      await auditedWrite(
        { action: "user.reject", targets: [`users/${uid}`], summary: `${who} 가입 거절` },
        (b) => b.delete(doc(firebaseDb(), COL.users, uid)),
      );
    },
    [label],
  );

  return { data, loading, approve, reject };
}

/* ------------------------------------------------------------------ */
/*  구성원 역할 (users/{uid}.role) — 관리자 전용                         */
/* ------------------------------------------------------------------ */

/**
 * 재직 중인 계정(ACTIVE·SUSPENDED)의 역할 목록과 변경. 최고 관리자 역할을
 * 주거나 빼는 일은 최고 관리자만 할 수 있습니다(보안 규칙이 강제).
 */
export function useMemberRoles() {
  const [data, setData] = React.useState<UserDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);

  React.useEffect(() => {
    if (!isFirebaseConfigured) return;
    const q = query(collection(firebaseDb(), COL.users), where("status", "in", ["ACTIVE", "SUSPENDED"]));
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(
          snap.docs
            .map((d) => ({ ...d.data(), uid: d.id }) as UserDoc)
            .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "", "ko")),
        );
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, []);

  const setRole = React.useCallback(
    async (uid: string, role: UserRole) => {
      const u = data.find((x) => x.uid === uid);
      if (!u || u.role === role) return;
      await auditedWrite(
        {
          action: "user.role_change",
          targets: [`users/${uid}`],
          summary: `${u.name} 역할 변경 · ${ROLE_LABEL[u.role] ?? u.role} → ${ROLE_LABEL[role]}`,
          detail: { from: u.role, to: role },
        },
        (b) => b.update(doc(firebaseDb(), COL.users, uid), { role, updatedAt: new Date() }),
      );
    },
    [data],
  );

  return { data, loading, setRole };
}
