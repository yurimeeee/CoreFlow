"use client";

/**
 * 그룹웨어 데이터 훅 — 영역별 파일로 나뉘어 있고, 바깥에서는 여기서 가져다 씁니다.
 */
export { useCurrentUser } from "./user";
export { useNotices, useNoticeDoc, useNoticeComments } from "./notices";
export { ownsTask, useTasks, useTaskComments } from "./tasks";
export type { TaskInput } from "./tasks";
export { useActingFor, useMyDelegation, useApprovals, isPendingApprover, isProxyTurn, useApprovalDoc, useApprovalComments } from "./approvals";
export type { NewApproval } from "./approvals";
export { useEvents, useBookings } from "./calendar";
export type { EventInput } from "./calendar";
export { useTeams, useOrgPeople } from "./org";
export type { TeamInput, PersonInput } from "./org";
export { useAttendance, joinedDateStr, useLeaves, usePendingLeaves } from "./attendance";
export { useGwSettings, useTwoFactor, parseDevice, useSessions, usePendingUsers, useMemberRoles } from "./account";
export { useWorkspace, useIntegrationSecrets } from "./workspace";
export { useChats, ensureDirectChat, createGroupChat, leaveGroupChat, useChatMessages } from "./chat";
export type { ChatSummary } from "./chat";
export { useNotifications } from "./notifications";
export type { Notification } from "./notifications";
export { runSeed } from "./seed";
