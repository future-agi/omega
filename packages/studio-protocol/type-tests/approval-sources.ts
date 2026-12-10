// Type contract: core's WorkflowApprovalRequest fits the structural mirror `toApprovalRecord` reads, so a caller passes a
// core request as it is. A line marked `@ts-expect-error` must not compile; the file fails `tsc` when it does.
import type { WorkflowApprovalRequest } from "@omega/core";
import type { ApprovalSourceValue, StudioInterruptDecision, WorkflowApprovalRequestShape } from "../src/index.js";

declare const request: WorkflowApprovalRequest;
export const shape: WorkflowApprovalRequestShape = request;
export const source: ApprovalSourceValue = { workflow: request };

// The interrupt decision union keeps its four verbs (studio-ui switches on it).
export const verbs: readonly StudioInterruptDecision[] = ["approve", "reject", "answer", "continue"];
// @ts-expect-error deny is an approval decision, not an interrupt decision
export const deny: StudioInterruptDecision = "deny";
