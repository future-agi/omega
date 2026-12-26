// Deciding a tool call: one concern, pure. Approve runs the call (with `edits`, the arguments as edited, when they
// change anything), reject refuses it with a reason the model is told. Edits must fit the tool's argument schema
// (each problem named by its path, `invalid_tool_arguments`). The check includes the runtime's own (core's
// `validateAgainstSchema`, which refuses an edited call before it runs), so an edit the runtime would refuse is a 422
// here, before anything is delivered or recorded: Studio never records an approval for a call that cannot run.

import { validateAgainstSchema, type JsonObject, type JsonValue, type ToolApprovalDecisionKind } from "@omega/core";
import {
  APPROVAL_RESPONSE_LIMIT, hasDecisionReason, StudioProtocolError, StudioSchemaError, validateStudioJsonSchema,
  type StudioAnswerProblem, type StudioInterruptDecision, type StudioInterruptKind, type StudioInterruptResolveRequest
} from "@omega/studio-protocol";
import { isRemoteMcp, type StudioInterruptRow } from "../interrupts/interrupt-store.js";
import type { StudioToolAnswer } from "./attempt-scope.js";
import { editedArguments } from "./registry.js";

/** Refuses (422) unsupported tool payloads and edits that break the tool's schema. */
export function checkToolDecision(
  row: Pick<StudioInterruptRow, "tool" | "label" | "nodeId" | "remoteMcp">, request: StudioInterruptResolveRequest
): void {
  const edits = Object.hasOwn(request, "edits") ? request.edits : undefined;
  const response = toolResponseOf(request);
  if (isRemoteMcp(row) && (edits !== undefined || request.decision === "respond" || response !== undefined)) {
    throw new StudioProtocolError("invalid_decision", "Remote MCP calls take approve or reject with the original arguments", 422,
      { field: edits !== undefined ? "edits" : response !== undefined && request.decision !== "respond" ? "response" : "decision", allowed: ["approve", "reject"] });
  }
  if (response !== undefined && request.decision === "reject") {
    const refuse = (message: string) => new StudioProtocolError("invalid_decision", message, 422, { field: "response" });
    if (edits !== undefined) throw refuse("A response answers the call instead of running it, so it takes no edited arguments");
    if (!hasDecisionReason(response)) throw refuse("A response needs text: what the model is told instead of the call's result");
    if (Buffer.byteLength(response, "utf8") > APPROVAL_RESPONSE_LIMIT) throw refuse(`A response is at most ${APPROVAL_RESPONSE_LIMIT} bytes`);
  }
  if (edits !== undefined) {
    if (request.decision !== "approve") {
      throw new StudioProtocolError("invalid_decision", "Edited arguments go with Approve: a rejected call does not run", 422, { field: "edits" });
    }
    const problems = editProblems(row.tool?.inputSchema ?? null, edits);
    if (problems.length > 0) {
      const first = problems[0]!;
      throw new StudioProtocolError("invalid_tool_arguments",
        `The edited arguments do not fit ${row.tool?.toolName ?? row.label ?? row.nodeId}'s schema: ${first.path} ${first.message}`, 422,
        { field: "edits", problems: problems as unknown as JsonValue[] });
    }
  }
}

/**
 * Where edited arguments break the tool's schema (`$` is the arguments object); empty when they fit or no schema is
 * known. Studio's own check names paths for the form; the runtime's check then covers every keyword it enforces
 * (`maxLength`, `maximum`, `oneOf`, ...), which Studio's does not.
 */
export function editProblems(schema: JsonObject | null, edits: JsonObject): StudioAnswerProblem[] {
  if (schema === null) return [];
  try {
    const problems = validateStudioJsonSchema(schema, edits);
    if (problems.length > 0) return problems;
  } catch (error) {
    // A keyword Studio does not check, or the mark of a server's schema: the runtime's check below decides.
    if (!(error instanceof StudioSchemaError)) throw error;
  }
  const runtime = validateAgainstSchema(edits, schema);
  return runtime.valid ? [] : runtime.errors.map((problem) => ({ path: dollarPath(problem.path), message: problem.message }));
}

/** Core's `/items/0/name` as Studio's `$.items[0].name` (what the page maps back to a field). */
export function dollarPath(pointer: string): string {
  const parts = pointer.split("/").slice(1).map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  return `$${parts.map((part) => /^\d+$/.test(part) ? `[${part}]` : `.${part}`).join("")}`;
}

/** The text a reject answers the call with instead of running it (`respond`), when it carries one. */
export function toolResponseOf(request: StudioInterruptResolveRequest): string | undefined {
  return Object.hasOwn(request, "response") && typeof request.response === "string" ? request.response : undefined;
}

/** What the waiting call is told: a reject with a response answers the call in words, and the run goes on. */
export function toolAnswer(row: Pick<StudioInterruptRow, "input">, request: StudioInterruptResolveRequest, actor: string): StudioToolAnswer {
  const edits = request.decision === "approve" ? editedArguments(row, request.edits) : undefined;
  if (request.decision === "respond") return respondAnswer(request, actor);
  const response = request.decision === "reject" ? toolResponseOf(request) : undefined;
  return {
    approved: request.decision === "approve",
    ...(hasDecisionReason(request.reason) ? { reason: request.reason.trim() } : {}),
    ...(edits === undefined ? {} : { arguments: edits }),
    reviewerId: actor,
    ...(response === undefined ? {} : { response })
  };
}

/** The decision in words, for the receipt: `Approved write_file with edited arguments`, `Rejected write_file`, `Answered write_file in words`. */
export function toolDecisionSummary(row: Pick<StudioInterruptRow, "label" | "nodeId" | "input">, request: StudioInterruptResolveRequest): string {
  const name = row.label ?? row.nodeId;
  if (request.decision === "respond") return `Declined ${name} with an instruction`;
  if (request.decision !== "approve") return toolResponseOf(request) === undefined ? `Rejected ${name}` : `Answered ${name} in words instead of running it`;
  return editedArguments(row, request.edits) === undefined ? `Approved ${name}` : `Approved ${name} with edited arguments`;
}

/**
 * Refuses (422 `invalid_decision`) a respond without a non-blank `response` or with `edits`, and a `response` on any
 * other decision.
 */
export function checkResponse(request: StudioInterruptResolveRequest, kind?: StudioInterruptKind): void {
  const response = Object.hasOwn(request, "response") ? request.response : undefined;
  if (request.decision !== "respond") {
    if (response !== undefined && !(kind === "tool" && request.decision === "reject")) {
      throw new StudioProtocolError("invalid_decision", "A response goes with the respond decision", 422, { field: "response" });
    }
    return;
  }
  if (typeof response !== "string" || response.trim() === "") {
    throw new StudioProtocolError("invalid_decision", "Respond needs a response: the instruction the agent reads", 422, { field: "response" });
  }
  if (Object.hasOwn(request, "edits") && request.edits !== undefined) {
    throw new StudioProtocolError("invalid_decision", "Edits go with Approve: a respond declines the call or step", 422, { field: "edits" });
  }
}

/** A respond's answer: the call does not run, and the model reads the instruction as the call's result. */
function respondAnswer(request: StudioInterruptResolveRequest, actor: string): StudioToolAnswer {
  const response = Object.hasOwn(request, "response") && typeof request.response === "string" ? request.response.trim() : "";
  return {
    approved: false,
    response,
    ...(hasDecisionReason(request.reason) ? { reason: request.reason.trim() } : {}),
    reviewerId: actor
  };
}

/** Check the effective action against the explicit policy before validating its payload. */
export function checkReviewAllowance(
  row: Pick<StudioInterruptRow, "input">, decision: StudioInterruptDecision, edits: JsonObject | undefined,
  allowed: readonly ToolApprovalDecisionKind[] | undefined, target: string, editField: "edits" | "decision" = "decision"
): void {
  if (allowed === undefined) return;
  const action = decision === "approve" && editedArguments(row, edits) !== undefined ? "edit" : decision;
  if (!allowed.some((kind) => kind === action)) {
    throw new StudioProtocolError("invalid_decision", `The ${action} decision is not allowed for ${target}; allowed decisions: ${allowed.join(", ") || "none"}`, 422,
      { field: action === "edit" ? editField : "decision", allowed: [...allowed] });
  }
}
