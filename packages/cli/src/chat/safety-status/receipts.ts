import path from "node:path";
import type { JsonObject } from "@omega/core";
import {
  describePermissionMode,
  operatorSnapshot,
} from "../operator-state.js";
import { CHAT_DENIED_COMMANDS, CHAT_FORBIDDEN_PATHS } from "../sandbox-policy.js";
import { latestWorkflowStatusBase, workflowReceiptSignals } from "../workflow-status-evidence.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import {
  CHAT_SAFETY_STATUS_TOOL_PROTOCOL,
  type SafetyStatusReceiptInput,
  type SafetyStatusToolResult,
} from "./types.js";

export function safetyStatusReceipt(input: SafetyStatusReceiptInput): SafetyStatusToolResult {
  const snapshot = operatorSnapshot(input.state);
  const mode = snapshot.permissionMode ?? "default";
  const allowedCommands = [...input.state.approvedCommandPrefixes, ...input.state.approvedToolCalls.commands];
  const extraReadRoots = snapshot.extraReadDirs.map((root) => path.resolve(input.workspaceRoot, root));
  const configuredReadRoots = input.configuredReadRoots.map((root) => path.resolve(input.workspaceRoot, root));
  return {
    ok: true,
    protocol: CHAT_SAFETY_STATUS_TOOL_PROTOCOL,
    capability: "approval/sandbox safety",
    permission: {
      mode,
      description: describePermissionMode(mode),
      sessionApprovedShellPrefixes: {
        count: allowedCommands.length,
        prefixes: allowedCommands,
        sessionOnly: true,
        appliesTo: "terminal_exec",
      },
      allowedInChat: [...snapshot.approvedCommands],
      autoApproval: {
        allActions: mode === "full-access",
        fileEdits: mode === "auto-edit" || mode === "full-access",
        shellCommands: mode === "full-access",
        deletes: mode === "full-access",
        mutationsBlocked: mode === "plan",
      },
    },
    sandbox: {
      mode: "local",
      workspaceRoot: path.resolve(input.workspaceRoot),
      writesConfinedToWorkspace: true,
      inheritEnv: false,
      deniedCommands: [...CHAT_DENIED_COMMANDS],
      forbiddenPaths: [...CHAT_FORBIDDEN_PATHS],
      antiLeak: true,
      configuredReadRoots: {
        count: configuredReadRoots.length,
        roots: configuredReadRoots,
        source: "project setup",
        writeAccess: false,
      },
      extraReadRoots: {
        count: extraReadRoots.length,
        roots: extraReadRoots,
        source: "session operator controls",
        sessionOnly: true,
        writeAccess: false,
      },
    },
    gates: {
      fileWrite: mode === "plan"
        ? "blocked by plan mode"
        : mode === "auto-edit" || mode === "full-access" ? "auto-approved in allowed workspace scope" : "diff-review or confirmation required",
      fileDelete: mode === "full-access" ? "auto-approved by full-access mode" : "confirmation required or fail-closed",
      shell: mode === "plan"
        ? "blocked by plan mode"
        : mode === "full-access" ? "auto-approved by full-access mode" : "risk-classified; low/moderate auto; high/critical confirmation or session-approved prefix",
      scheduleTask: "approval-gated future autonomous turn",
      backgroundMerge: "merge review required before isolated coder work is final",
    },
    commands: {
      permissions: "/permissions --json",
      permissionQueue: "/permissions queue --json",
      permissionGrants: "/permissions grants --json",
      mode: "/mode default|auto-edit|plan|full-access",
      approveList: "/approve list --json",
      approveAdd: "/approve <command prefix> --json",
      approveClear: "/approve clear --json",
      sandbox: "/sandbox --json",
      addReadRoot: "/sandbox-add-read-dir <path> --json",
    },
    latestWorkflow: latestWorkflowSafetyStatus(input.lastWorkflowReceipt, {
      mode,
      approvedPrefixCount: allowedCommands.length,
      configuredReadRootCount: configuredReadRoots.length,
      extraReadRootCount: extraReadRoots.length,
      mutationsBlocked: mode === "plan",
    }),
    nextActions: safetyNextActions({
      mode,
      approvedPrefixCount: allowedCommands.length,
      configuredReadRootCount: configuredReadRoots.length,
      extraReadRootCount: extraReadRoots.length,
    }),
    safety: {
      readOnly: true,
      noImplicitNetwork: true,
      writes: false,
      mutatesApprovals: false,
      mutatesSandbox: false,
      startsModelTurn: false,
      schedulesWork: false,
    },
  } satisfies SafetyStatusToolResult;
}

function safetyNextActions(input: {
  readonly mode: string;
  readonly approvedPrefixCount: number;
  readonly configuredReadRootCount: number;
  readonly extraReadRootCount: number;
}): string[] {
  const actions: string[] = [];
  if (input.mode === "plan") {
    actions.push("Plan mode blocks mutations; do not start file edits, shell commands, schedules, or background merges until permissions change.");
  } else if (input.mode !== "full-access") {
    actions.push("Risky shell, file delete, and write/action tools still require Omega approval gates; do not claim they can run unattended.");
  }
  if (input.approvedPrefixCount === 0) {
    actions.push("No session-approved shell prefixes are present; high-risk shell commands need explicit approval.");
  }
  if (input.configuredReadRootCount + input.extraReadRootCount === 0) {
    actions.push("No extra read roots are visible; do not claim access outside the workspace without sandbox read-root evidence.");
  }
  actions.push("Merge isolated background work through the background merge gate before claiming final code integration.");
  return actions;
}

function latestWorkflowSafetyStatus(
  receipt: ChatWorkflowTurnReceipt | undefined,
  posture: {
    readonly mode: string;
    readonly approvedPrefixCount: number;
    readonly configuredReadRootCount: number;
    readonly extraReadRootCount: number;
    readonly mutationsBlocked: boolean;
  },
): JsonObject {
  if (receipt === undefined) {
    return latestWorkflowStatusBase(receipt);
  }
  const workflowSignals = workflowReceiptSignals(
    receipt,
    /safety|approval|sandbox|permission|gate|schedule|continuation|merge|risk|deny|read[- ]?root|autonomous|background/iu,
  );
  return {
    ...latestWorkflowStatusBase(receipt),
    safetyEvidence: {
      workflowSignals,
      planningContextMentionsSafety: workflowSignals.length > 0,
      currentPermissionMode: posture.mode,
      currentMutationsBlocked: posture.mutationsBlocked,
      currentApprovedPrefixCount: posture.approvedPrefixCount,
      currentConfiguredReadRootCount: posture.configuredReadRootCount,
      currentExtraReadRootCount: posture.extraReadRootCount,
      scheduleTaskGate: "approval-gated future autonomous turn",
      backgroundMergeGate: "merge review required before isolated coder work is final",
      contentIncluded: false,
    },
  };
}
