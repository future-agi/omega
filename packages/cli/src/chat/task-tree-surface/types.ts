import type { ToolDefinition } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { ChatTaskTreeReceiptRecord } from "../task-tree-receipts-tool.js";
import type { ChatCommandIo } from "../types.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export type TaskTreeOperatorRunRoute = "auto" | "background" | "direct" | "elastic" | "society";

export interface TaskTreeOperatorRunRequest {
  readonly task: string;
  readonly route: TaskTreeOperatorRunRoute;
  readonly waitMs?: number;
  readonly maxSteps?: number;
  readonly maxLaunches?: number;
  readonly json: boolean;
}

export interface TaskTreeOperatorRunReceipt {
  readonly ok: boolean;
  readonly protocol: "omega-chat-task-tree-operator-run/v0";
  readonly mode: "operator-run";
  readonly command: "/task-tree run";
  readonly task: string;
  readonly route: TaskTreeOperatorRunRoute;
  readonly tool: "run_task_tree";
  readonly toolAvailable: boolean;
  readonly resultId?: string;
  readonly result?: unknown;
  readonly error?: string;
  readonly persistedReceipts: readonly string[];
  readonly receiptCount: number;
  readonly workflow?: unknown;
  readonly nextActions: readonly string[];
  readonly execution: {
    readonly chatTurnQueued: false;
    readonly providerCalls: boolean;
    readonly usesExistingToolRuntime: boolean;
    readonly startsBackgroundLanes: boolean;
    readonly mayUseSociety: boolean;
    readonly mayUseElasticSociety: boolean;
  };
  readonly safety: {
    readonly commandOnly: true;
    readonly commandsNotExecutedByShell: true;
    readonly usesToolRuntime: true;
    readonly directShell: false;
    readonly directWrites: false;
    readonly mayStartBackgroundWork: boolean;
    readonly downstreamApprovalsStillApply: true;
    readonly liveNetwork: false;
  };
}

export interface TaskTreeOperatorRunResult {
  readonly receipt: TaskTreeOperatorRunReceipt;
}

export interface TaskTreeOperatorDriveRequest {
  readonly receiptId?: string;
  readonly latest: boolean;
  readonly route: TaskTreeOperatorRunRoute;
  readonly waitMs?: number;
  readonly maxSteps?: number;
  readonly maxLaunches?: number;
  readonly json: boolean;
}

export interface TaskTreeOperatorDriveReceipt {
  readonly ok: boolean;
  readonly protocol: "omega-chat-task-tree-operator-drive/v0";
  readonly mode: "operator-drive";
  readonly command: "/task-tree drive";
  readonly selector: {
    readonly latest: boolean;
    readonly receiptId?: string;
  };
  readonly route: TaskTreeOperatorRunRoute;
  readonly tool: "drive_task_tree";
  readonly toolAvailable: boolean;
  readonly resultId?: string;
  readonly result?: unknown;
  readonly error?: string;
  readonly receiptCount: number;
  readonly workflow?: unknown;
  readonly nextActions: readonly string[];
  readonly execution: {
    readonly chatTurnQueued: false;
    readonly providerCalls: boolean;
    readonly usesExistingToolRuntime: boolean;
    readonly mayStartBackgroundLanes: boolean;
    readonly mayRunDirectNodes: boolean;
    readonly mayUseSociety: boolean;
    readonly mayUseElasticSociety: boolean;
  };
  readonly safety: {
    readonly commandOnly: true;
    readonly commandsNotExecutedByShell: true;
    readonly usesToolRuntime: true;
    readonly directShell: false;
    readonly directWrites: false;
    readonly mayStartBackgroundWork: boolean;
    readonly downstreamApprovalsStillApply: true;
    readonly liveNetwork: false;
  };
}

export interface TaskTreeOperatorDriveResult {
  readonly receipt: TaskTreeOperatorDriveReceipt;
}

export interface TaskTreeSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getReceipts: () => readonly ChatTaskTreeReceiptRecord[];
  readonly getBackgroundTasks: () => readonly ChatBackgroundTask[];
  readonly getTools?: () => readonly ToolDefinition[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly waitForRunningBackgroundTasks?: (maxMs: number) => Promise<void>;
  readonly runTaskTree?: (request: TaskTreeOperatorRunRequest) => Promise<TaskTreeOperatorRunResult>;
  readonly driveTaskTree?: (request: TaskTreeOperatorDriveRequest) => Promise<TaskTreeOperatorDriveResult>;
  /** The running command's stop signal (Esc in the full-screen terminal): `--until-done` stops at the next check. */
  readonly getSignal?: () => AbortSignal | undefined;
}
