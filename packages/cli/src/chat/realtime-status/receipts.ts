import type { JsonObject } from "@omega/core";
import type { ChatRealtimeStatus } from "../realtime-status.js";
import { latestWorkflowStatusBase, workflowReceiptSignals } from "../workflow-status-evidence.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import {
  CHAT_REALTIME_STATUS_TOOL_PROTOCOL,
  type RealtimeStatusToolResult,
} from "./types.js";

export function realtimeStatusToolReceipt(
  status: ChatRealtimeStatus,
  lastWorkflowReceipt?: ChatWorkflowTurnReceipt,
): RealtimeStatusToolResult {
  const attachedSessionId = status.attachment?.sessionId;
  const requestedSessionId = status.requestedSessionId;
  const personalProcess = status.personalProcess !== undefined
    ? {
        id: status.personalProcess.id,
        status: status.personalProcess.status,
        activeRealtimeSessions: status.personalProcess.sessions.activeRealtime,
        realtimeSessions: status.personalProcess.sessions.realtime,
        ...(status.personalProcess.sessions.latestRealtimeSessionId !== undefined
          ? { latestRealtimeSessionId: status.personalProcess.sessions.latestRealtimeSessionId }
          : {}),
      }
    : undefined;
  return {
    ok: true,
    protocol: CHAT_REALTIME_STATUS_TOOL_PROTOCOL,
    capability: "realtime/session continuity",
    realtime: {
      chatSessionId: status.chatSessionId,
      projectId: status.projectId,
      serverSource: status.serverSource,
      ...(status.serverUrl !== undefined ? { serverUrl: status.serverUrl } : {}),
      attached: status.attachment !== undefined,
      ...(attachedSessionId !== undefined ? { attachedSessionId } : {}),
      ...(requestedSessionId !== undefined ? { requestedSessionId } : {}),
      ...(personalProcess !== undefined ? { personalProcess } : {}),
      ...(status.personalProcessReadError !== undefined ? { personalProcessReadError: status.personalProcessReadError } : {}),
      notificationReceipt: {
        mode: status.notificationReceipt.mode,
        status: status.notificationReceipt.status,
        requested: status.notificationReceipt.requested,
        ...(status.notificationReceipt.attachedSessionId !== undefined
          ? { attachedSessionId: status.notificationReceipt.attachedSessionId }
          : {}),
      },
    },
    commands: {
      status: "/realtime --json",
      liveProbe: status.attachment !== undefined
        ? "/realtime --live --json"
        : status.serverUrl !== undefined ? `/realtime --server ${status.serverUrl} --live --json` : "/realtime --live --json",
      notificationsOnce: "/realtime notifications --once --json",
      ...(requestedSessionId !== undefined && status.serverUrl !== undefined
        ? { attach: `/realtime attach ${requestedSessionId} --server ${status.serverUrl} --json` }
        : {}),
    },
    nextActions: realtimeNextActions({
      attached: status.attachment !== undefined,
      ...(requestedSessionId !== undefined ? { requestedSessionId } : {}),
      ...(status.serverUrl !== undefined ? { serverUrl: status.serverUrl } : {}),
      personalProcessVisible: status.personalProcess !== undefined,
      notificationReceiptRequested: status.notificationReceipt.requested,
      notificationReceiptStatus: status.notificationReceipt.status,
    }),
    latestWorkflow: latestWorkflowRealtimeStatus(lastWorkflowReceipt, {
      attached: status.attachment !== undefined,
      ...(attachedSessionId !== undefined ? { attachedSessionId } : {}),
      ...(requestedSessionId !== undefined ? { requestedSessionId } : {}),
      serverSource: status.serverSource,
      personalProcessVisible: status.personalProcess !== undefined,
      notificationReceiptRequested: status.notificationReceipt.requested,
      notificationReceiptStatus: status.notificationReceipt.status,
    }),
    safety: {
      readOnly: true,
      noImplicitNetwork: true,
      liveNetwork: false,
      startsServer: false,
      opensLiveSession: false,
      readsSecrets: false,
      writes: false,
    },
  } satisfies RealtimeStatusToolResult;
}

function realtimeNextActions(input: {
  readonly attached: boolean;
  readonly requestedSessionId?: string;
  readonly serverUrl?: string;
  readonly personalProcessVisible: boolean;
  readonly notificationReceiptRequested: boolean;
  readonly notificationReceiptStatus: string;
}): string[] {
  const actions: string[] = [];
  if (!input.attached) {
    actions.push("No realtime session is attached; do not claim live session continuity until /realtime attach or a restored attachment proves it.");
  }
  if (input.requestedSessionId !== undefined && input.serverUrl !== undefined && !input.attached) {
    actions.push(`Attach the requested realtime session with /realtime attach ${input.requestedSessionId} --server ${input.serverUrl} --json before using live continuity.`);
  }
  if (!input.personalProcessVisible) {
    actions.push("Personal realtime process state is not visible; do not claim background live-session supervision from realtime_status.");
  }
  if (!input.notificationReceiptRequested) {
    actions.push("Notification receipt follow-up is not requested; do not claim autonomous notification continuation from realtime_status.");
  } else if (input.notificationReceiptStatus !== "ready") {
    actions.push(`Notification receipt status is ${input.notificationReceiptStatus}; inspect realtime notifications before claiming continuation readiness.`);
  }
  return actions.length > 0
    ? actions
    : ["Realtime continuity is attached and notification posture is visible; ground long-running continuation claims in realtime_status."];
}

function latestWorkflowRealtimeStatus(
  receipt: ChatWorkflowTurnReceipt | undefined,
  posture: {
    readonly attached: boolean;
    readonly attachedSessionId?: string;
    readonly requestedSessionId?: string;
    readonly serverSource: string;
    readonly personalProcessVisible: boolean;
    readonly notificationReceiptRequested: boolean;
    readonly notificationReceiptStatus: string;
  },
): JsonObject {
  if (receipt === undefined) {
    return latestWorkflowStatusBase(receipt);
  }
  const workflowSignals = workflowReceiptSignals(
    receipt,
    /realtime|session|continuity|notification|resume|continuation|attach|live|long[- ]?running|personal[- ]?process/iu,
  );
  return {
    ...latestWorkflowStatusBase(receipt),
    realtimeEvidence: {
      workflowSignals,
      planningContextMentionsRealtime: workflowSignals.length > 0,
      currentAttached: posture.attached,
      ...(posture.attachedSessionId !== undefined ? { currentAttachedSessionId: posture.attachedSessionId } : {}),
      ...(posture.requestedSessionId !== undefined ? { currentRequestedSessionId: posture.requestedSessionId } : {}),
      currentServerSource: posture.serverSource,
      currentPersonalProcessVisible: posture.personalProcessVisible,
      currentNotificationReceiptRequested: posture.notificationReceiptRequested,
      currentNotificationReceiptStatus: posture.notificationReceiptStatus,
      contentIncluded: false,
    },
  };
}
