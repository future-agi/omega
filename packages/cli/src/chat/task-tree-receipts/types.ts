import type { JsonObject, JsonValue, ToolResult } from "@omega/core";

export const CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL = "omega-chat-task-tree-receipt/v0" as const;
export const OMEGA_CHAT_TASK_TREE_RECEIPTS_PROTOCOL = "omega-chat-task-tree-receipts/v0" as const;

/** Immutable controller identity captured before a tool call can outlive a `/resume` switch. */
export interface ChatTaskTreeReceiptOrigin {
  readonly sessionId: string;
  readonly durableRunRecordId: string;
  readonly controllerRunId: string;
}

export interface ChatTaskTreeReceiptRecord {
  readonly id: string;
  readonly protocol: typeof CHAT_TASK_TREE_RECEIPT_RECORD_PROTOCOL;
  readonly tool: "dispatch_task_tree";
  readonly createdAt: string;
  readonly turn: number;
  readonly runId: string;
  /** Present on newly written receipts; legacy persisted receipts remain readable. */
  readonly origin?: ChatTaskTreeReceiptOrigin;
  readonly resultId?: string;
  readonly task: string;
  readonly nodeCount: number;
  readonly receipt: JsonObject;
}

export interface TaskTreeReceiptExtractionOptions {
  readonly turn: number;
  readonly runId: string;
  readonly origin?: ChatTaskTreeReceiptOrigin;
  readonly createdAt?: string;
}

export interface TaskTreeReceiptsToolInput extends JsonObject {
  readonly id?: JsonValue;
  readonly latest?: JsonValue;
}

export interface TaskTreeReceiptsRequest {
  readonly id?: string;
  readonly latest: boolean;
}

export interface TaskTreeReceiptSelector {
  readonly id?: string;
  readonly latest?: boolean;
}

export interface CreateTaskTreeReceiptsToolOptions {
  readonly getReceipts: () => readonly ChatTaskTreeReceiptRecord[] | undefined;
}

export type TaskTreeReceiptToolResult = Pick<ToolResult, "id" | "name" | "ok" | "content">;
