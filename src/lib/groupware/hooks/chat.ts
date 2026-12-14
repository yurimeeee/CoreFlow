"use client";

import * as React from "react";
import { arrayRemove, collection, deleteField, doc, getDoc, onSnapshot, orderBy, query, setDoc, updateDoc, where } from "firebase/firestore";
import { getDownloadURL, ref as storageRef, uploadBytes } from "firebase/storage";
import { firebaseDb, firebaseStorage, isFirebaseConfigured } from "@/lib/firebase";
import { CHAT_FILE_MAX_BYTES, CHAT_FILE_MAX_MB, COL, chatMessagesPath, dmChatId, type ChatDoc, type ChatMessageDoc } from "../firestore";
import { useCurrentUser } from "./user";

/* ------------------------------------------------------------------ */
/*  사내 메신저 (채팅)                                                  */
/* ------------------------------------------------------------------ */

export interface ChatSummary {
  id: string;
  type: "dm" | "group";
  name: string;
  memberIds: string[];
  memberNames: Record<string, string>;
  readAt: Record<string, number>;
  /** dm 전용 — 상대방 uid */
  otherUid: string | null;
  lastMessage: string;
  lastMessageAt: number;
  lastMessageSenderId: string | null;
  unread: boolean;
}

function chatDisplayName(c: ChatDoc, meUid: string): { name: string; otherUid: string | null } {
  if (c.type === "group") {
    if (c.name?.trim()) return { name: c.name.trim(), otherUid: null };
    const others = c.memberIds.filter((id) => id !== meUid).map((id) => c.memberNames?.[id] ?? "");
    return { name: others.filter(Boolean).join(", ") || "그룹 채팅", otherUid: null };
  }
  const otherUid = c.memberIds.find((id) => id !== meUid) ?? null;
  return { name: (otherUid && c.memberNames?.[otherUid]) || "알 수 없음", otherUid };
}

/** 내가 속한 모든 대화방 — 실시간, 최근 메시지순 정렬 */
export function useChats() {
  const { uid } = useCurrentUser();
  const [raw, setRaw] = React.useState<ChatDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  // onSnapshot의 에러 콜백도 loading을 false로 내리므로(스피너를 영원히
  // 돌리지 않기 위해), loading===false 만으로는 "진짜 스냅샷을 받았다"를
  // 보장하지 못합니다. 실제 데이터 도착 여부를 구분해야 하는 소비자(예:
  // ChatNotifier)를 위해 별도로 추적합니다.
  const [hasSynced, setHasSynced] = React.useState(false);

  React.useEffect(() => {
    if (!isFirebaseConfigured || !uid) return;
    const q = query(
      collection(firebaseDb(), COL.chats),
      where("memberIds", "array-contains", uid),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setRaw(snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ChatDoc));
        setLoading(false);
        setHasSynced(true);
      },
      (err) => {
        console.error("[useChats] onSnapshot error", err);
        setLoading(false);
      },
    );
    return unsub;
  }, [uid]);

  const chats: ChatSummary[] = React.useMemo(() => {
    if (!uid) return [];
    return raw
      .map((c) => {
        const { name, otherUid } = chatDisplayName(c, uid);
        const myReadAt = c.readAt?.[uid] ?? 0;
        const lastMessageAt = c.lastMessageAt ?? 0;
        return {
          id: c.id,
          type: c.type,
          name,
          memberIds: c.memberIds,
          memberNames: c.memberNames ?? {},
          readAt: c.readAt ?? {},
          otherUid,
          lastMessage: c.lastMessage ?? "",
          lastMessageAt,
          lastMessageSenderId: c.lastMessageSenderId ?? null,
          unread: lastMessageAt > myReadAt && c.lastMessageSenderId !== uid,
        };
      })
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  }, [raw, uid]);

  const totalUnread = chats.filter((c) => c.unread).length;

  return { chats, loading, hasSynced, totalUnread, myUid: uid };
}

/** 조직도 "메시지" 버튼 — 상대와의 1:1 방을 찾거나 없으면 만들고 id를 반환 */
export async function ensureDirectChat(
  me: { uid: string; name: string },
  other: { uid: string; name: string },
): Promise<string> {
  const id = dmChatId(me.uid, other.uid);
  if (!isFirebaseConfigured) return id;
  const ref = doc(firebaseDb(), COL.chats, id);
  const snap = await getDoc(ref);
  if (!snap.exists()) {
    const payload: Omit<ChatDoc, "id"> = {
      type: "dm",
      memberIds: [me.uid, other.uid],
      memberNames: { [me.uid]: me.name, [other.uid]: other.name },
      lastMessage: "",
      lastMessageAt: 0,
      lastMessageSenderId: null,
      readAt: { [me.uid]: Date.now() },
      createdAt: Date.now(),
      createdBy: me.uid,
    };
    await setDoc(ref, payload);
  }
  return id;
}

/** 그룹 채팅 생성 — 참여자 2인 이상(본인 제외) */
export async function createGroupChat(
  me: { uid: string; name: string },
  members: { uid: string; name: string }[],
  groupName: string,
): Promise<string> {
  if (!isFirebaseConfigured) throw new Error("Firebase 미설정");
  const ref = doc(collection(firebaseDb(), COL.chats));
  const memberIds = Array.from(new Set([me.uid, ...members.map((m) => m.uid)]));
  const memberNames: Record<string, string> = { [me.uid]: me.name };
  members.forEach((m) => {
    memberNames[m.uid] = m.name;
  });
  const payload: Omit<ChatDoc, "id"> = {
    type: "group",
    memberIds,
    memberNames,
    name: groupName.trim(),
    lastMessage: "",
    lastMessageAt: 0,
    lastMessageSenderId: null,
    readAt: { [me.uid]: Date.now() },
    createdAt: Date.now(),
    createdBy: me.uid,
  };
  await setDoc(ref, payload);
  return ref.id;
}

/**
 * 그룹 채팅방 나가기 — 남은 멤버에게 안내 메시지를 남긴 뒤 memberIds 에서
 * 본인만 뺍니다(firestore.rules 는 그룹방에서 "본인 하나만 빠지는" 축소만
 * 허용). 안내 메시지는 멤버여야 쓸 수 있으므로 반드시 먼저 보냅니다.
 * 1:1 방은 id 가 두 uid 로 고정돼 있어 나가기를 지원하지 않습니다.
 */
export async function leaveGroupChat(chatId: string, me: { uid: string; name: string }) {
  if (!isFirebaseConfigured) return;
  const now = Date.now();
  const text = `${me.name}님이 나갔습니다.`;
  const message: Omit<ChatMessageDoc, "id"> = {
    chatId,
    senderId: me.uid,
    senderName: me.name,
    type: "system",
    text,
    createdAt: now,
  };
  await setDoc(doc(firebaseDb(), chatMessagesPath(chatId), crypto.randomUUID()), message);
  await updateDoc(doc(firebaseDb(), COL.chats, chatId), {
    memberIds: arrayRemove(me.uid),
    lastMessage: text,
    lastMessageAt: now,
    lastMessageSenderId: me.uid,
    [`readAt.${me.uid}`]: deleteField(),
  });
}

/** 대화방 하나의 메시지 — 실시간 구독 + 낙관적 전송(텍스트/파일) */
export function useChatMessages(chatId: string | null) {
  const { uid, name } = useCurrentUser();
  const [data, setData] = React.useState<ChatMessageDoc[]>([]);
  const [loading, setLoading] = React.useState(isFirebaseConfigured);
  const [added, setAdded] = React.useState<ChatMessageDoc[]>([]);

  // 대화방을 옮길 때 이전 방의 낙관적(optimistic) 메시지가 새 방에 섞여
  // 보이지 않도록 렌더 중에 초기화합니다(리액트가 권장하는 "prop 변화에
  // 따라 state 조정" 패턴 — effect 안에서 동기 setState 하지 않습니다).
  const [seenChatId, setSeenChatId] = React.useState(chatId);
  if (chatId !== seenChatId) {
    setSeenChatId(chatId);
    setAdded([]);
  }

  React.useEffect(() => {
    if (!isFirebaseConfigured || !chatId) return;
    const q = query(
      collection(firebaseDb(), chatMessagesPath(chatId)),
      orderBy("createdAt"),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setData(snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ChatMessageDoc));
        setLoading(false);
      },
      () => setLoading(false),
    );
    return unsub;
  }, [chatId]);

  const messages = React.useMemo(() => {
    const extra = added.filter((a) => !data.some((d) => d.id === a.id));
    return [...data, ...extra].sort((a, b) => a.createdAt - b.createdAt);
  }, [data, added]);

  const bumpChat = React.useCallback(
    async (preview: string, at: number) => {
      if (!chatId || !uid) return;
      await updateDoc(doc(firebaseDb(), COL.chats, chatId), {
        lastMessage: preview,
        lastMessageAt: at,
        lastMessageSenderId: uid,
        [`readAt.${uid}`]: at,
      }).catch(() => {});
    },
    [chatId, uid],
  );

  const sendText = React.useCallback(
    async (text: string) => {
      const body = text.trim();
      if (!body || !chatId || !uid) return;
      // Date.now()를 id로 쓰면 텍스트/파일을 거의 동시에 보낼 때 같은 id가
      // 나와 먼저 보낸 메시지가 setDoc으로 조용히 덮어써질 수 있어
      // randomUUID로 충돌 없는 id를 씁니다.
      const id = crypto.randomUUID();
      const now = Date.now();
      const payload: Omit<ChatMessageDoc, "id"> = {
        chatId,
        senderId: uid,
        senderName: name,
        type: "text",
        text: body,
        createdAt: now,
      };
      setAdded((p) => [...p, { id, ...payload }]);
      if (!isFirebaseConfigured) return;
      await setDoc(doc(firebaseDb(), chatMessagesPath(chatId), id), payload);
      await bumpChat(body.length > 80 ? `${body.slice(0, 80)}…` : body, now);
    },
    [chatId, uid, name, bumpChat],
  );

  const sendFile = React.useCallback(
    async (file: File) => {
      if (!chatId || !uid || !isFirebaseConfigured) return;
      // storage.rules가 파일당 20MB 초과 업로드를 거부하므로, 그 전에
      // 먼저 걸러 불필요한 업로드 시도와 모호한 실패를 막습니다.
      if (file.size > CHAT_FILE_MAX_BYTES) {
        throw new Error(
          `파일이 너무 큽니다. ${CHAT_FILE_MAX_MB}MB 이하 파일만 보낼 수 있어요.`,
        );
      }
      const id = crypto.randomUUID();
      // file.name을 그대로 Storage 경로에 이어붙이면 "/" 등이 섞여 있을 때
      // chats/{chatId}/ 밑에 예상 못한 하위 경로가 생기고, storage.rules의
      // {fileName} 와일드카드(단일 세그먼트)와 어긋나 업로드가 조용히
      // 거부됩니다 — 경로에는 안전한 이름만 쓰고, 원본 파일명은 표시/다운로드용
      // fileName 필드에 그대로 보존합니다.
      const safeName = file.name.replace(/[/\\?%*:|"<>]/g, "_");
      const path = `chats/${chatId}/${id}-${safeName}`;
      const ref = storageRef(firebaseStorage(), path);
      const snap = await uploadBytes(ref, file);
      const url = await getDownloadURL(snap.ref);
      const isImage = file.type.startsWith("image/");
      const now = Date.now();
      const payload: Omit<ChatMessageDoc, "id"> = {
        chatId,
        senderId: uid,
        senderName: name,
        type: isImage ? "image" : "file",
        fileUrl: url,
        fileName: file.name,
        fileSize: file.size,
        fileType: file.type,
        createdAt: now,
      };
      setAdded((p) => [...p, { id, ...payload }]);
      await setDoc(doc(firebaseDb(), chatMessagesPath(chatId), id), payload);
      await bumpChat(isImage ? "사진을 보냈습니다" : `파일 · ${file.name}`, now);
    },
    [chatId, uid, name, bumpChat],
  );

  const markRead = React.useCallback(() => {
    if (!chatId || !uid || !isFirebaseConfigured) return;
    updateDoc(doc(firebaseDb(), COL.chats, chatId), {
      [`readAt.${uid}`]: Date.now(),
    }).catch(() => {});
  }, [chatId, uid]);

  return { messages, loading, sendText, sendFile, markRead, myUid: uid };
}
