// Interrupts: one concern. An interrupt is one pause that waits on a person: an approval node's decision, a
// wait node's answer, or a breakpoint the run paused at. The server keeps one row per pending pause and is the
// only one that turns a decision into the run's control bags; a client sends a typed decision to
// `POST /studio/v1/interrupts/{id}/resolve`. Exactly one decision wins; a later one gets `409
// interrupt_already_resolved` naming the winner's receipt. Nothing here imports Node or `@omega/core`.

import { refuseProviderFileId } from "./provider-file-id.js";
import { refuseMcpServers } from "./mcp-refusal.js";
import { parseStudioToolEdits, type StudioToolApproval } from "./calls.js";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject, isJsonValue, type JsonObject, type JsonValue } from "./json.js";
import type { StudioReceipt } from "./receipt.js";
import type { StudioRunView } from "./thread.js";

/**
 * `approval`: an approval node; `wait`: a wait node's answer; `breakpoint`: a breakpoint the run paused at; `tool`: a tool
 * call the model made that waits for approval before it runs (see calls.ts).
 */
export type StudioInterruptKind = "approval" | "wait" | "breakpoint" | "tool";
/** The approval, answer, breakpoint and tool-call pause kinds supported by Studio. */
export const STUDIO_INTERRUPT_KINDS: readonly StudioInterruptKind[] = ["approval", "wait", "breakpoint", "tool"];
/** `pending`: waits for a decision; `resolved`: decided (see `resolution`); `withdrawn`: the run went on without one. */
export type StudioInterruptStatus = "pending" | "resolved" | "withdrawn";
/** Persisted pause states used by interrupt list filters and change events. */
export const STUDIO_INTERRUPT_STATUSES: readonly StudioInterruptStatus[] = ["pending", "resolved", "withdrawn"];
/**
 * What a person decides: approve or reject (approval), answer (wait), continue (breakpoint). respond (approval, tool): decline
 * and send `response`, an instruction the agent reads (a tool call's result, or the approval step's `response`).
 */
export type StudioInterruptDecision = "approve" | "reject" | "answer" | "continue" | "respond";
/** An advertised action. Submit `edit` as `approve` with changed `edits`. */
export type StudioInterruptAction = StudioInterruptDecision | "edit";
/** Decision verbs recognized by the interrupt request parser; each pause accepts its own subset. */
export const STUDIO_INTERRUPT_DECISIONS: readonly StudioInterruptDecision[] = ["approve", "reject", "answer", "continue", "respond"];
/** The decisions each kind takes. */
export const STUDIO_INTERRUPT_DECISIONS_BY_KIND: Readonly<Record<StudioInterruptKind, readonly StudioInterruptDecision[]>> = {
  approval: ["approve", "reject", "respond"],
  wait: ["answer"],
  breakpoint: ["continue"],
  tool: ["approve", "reject", "respond"]
};
/** The longest reason a decision may carry. */
export const STUDIO_DECISION_REASON_LIMIT = 2_000;

/** Where a breakpoint paused: the nodes it paused before and after, and every node a Continue runs first. */
export interface StudioInterruptBreakpoint {
  readonly before: readonly string[];
  readonly after: readonly string[];
  readonly nextNodeIds: readonly string[];
  /**
   * True when the lists name the nodes a LangGraph process reported for the pause (a pause inside a subgraph, or several pending
   * nodes). Absent for a native breakpoint and for a pause from an older process, whose lists are inferred.
   */
  readonly listed?: true;
}

/** How an interrupt was decided. */
export interface StudioInterruptResolution {
  readonly decision: StudioInterruptDecision;
  readonly reason: string | null;
  /** A wait's answer; null for every other decision. */
  readonly answer: JsonValue | null;
  /**
   * A tool call approved with edited arguments, or an approval approved with edited input: the arguments or input it ran
   * with. Absent when nothing was edited.
   */
  readonly edits?: JsonObject;
  /** A respond decision's instruction. Absent for every other decision. */
  readonly response?: string;
  /** Who decided: on this machine, always `local`. */
  readonly actor: string;
  readonly resolvedAt: string;
  /** The audit trail entry that records the decision. */
  readonly receiptId: string;
}

/** A persisted pause with its run, allowed decisions, current status and optional resolution. */
export interface StudioInterrupt {
  /** Stable for the pause: the same approval or wait keeps its id while its run re-runs siblings around it. */
  readonly id: string;
  readonly runId: string;
  readonly threadId: string | null;
  readonly entryId: string | null;
  readonly workflowId: string;
  readonly kind: StudioInterruptKind;
  /**
   * The node that waits (a breakpoint: the first node it paused before, else after; a LangGraph pause inside a subgraph:
   * the root node that holds the subgraph, with the paused node in `childNodeId` and `breakpoint`).
   */
  readonly nodeId: string;
  readonly label: string | null;
  /**
   * A wait lifted from an embedded child (a subworkflow or map step's own wait, listed on the parent step `nodeId`):
   * the child step it belongs to, namespaced as the graph's nested nodes are (`parent:child`, one segment per level,
   * a map invocation by its map node), or the node a LangGraph static pause is pending on inside a subgraph. Absent for every
   * other interrupt.
   */
  readonly childNodeId?: string;
  /** That child step's label (`label` stays the parent step's); null when it has none. Present with `childNodeId`. */
  readonly childLabel?: string | null;
  /** The approval id, the wait's resume key, or the checkpoint a breakpoint paused at. */
  readonly key: string;
  /** The checkpoint the run waits at now. */
  readonly checkpointId: string;
  /** Why it waits, in words (the node's `reason`, or `Paused before final.`). */
  readonly reason: string;
  /** What the waiting node was given. */
  readonly input: JsonValue;
  /** A wait node's `config.answerSchema`; answers are checked against it. Null when it declares none. */
  readonly answerSchema: JsonObject | null;
  readonly breakpoint: StudioInterruptBreakpoint | null;
  /** A `tool` interrupt's call (its arguments are `input`); null (the server) or absent for every other kind. */
  readonly tool?: StudioToolApproval | null;
  /** The available actions. An explicit approval policy lists `edit` separately from plain `approve`. */
  readonly decisions: readonly StudioInterruptAction[];
  readonly status: StudioInterruptStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string | null;
  readonly resolution: StudioInterruptResolution | null;
  /** A remote MCP tool interrupt takes approve or reject with the original arguments. */
  readonly remoteMcp?: true;
  /**
   * The explicit policy of an approval step or tool, restricted to actions this interrupt supports: `approve`,
   * `edit` (approve with changed `edits`), and `reject`. This policy does not grant `respond`. Absent when the
   * step or tool lists no policy.
   */
  readonly allowedDecisions?: readonly ("approve" | "edit" | "reject")[];
  /** An approval interrupt's step `config.inputSchema`, present when the step takes edited input (`edits`). */
  readonly inputSchema?: JsonObject;
}

/** `GET /studio/v1/interrupts`: oldest first, with the interrupt stream position they were read at. */
export interface StudioInterruptList {
  readonly interrupts: readonly StudioInterrupt[];
  /** How many interrupts are pending in the whole server (the "N waiting for you" count). */
  readonly pending: number;
  /** The interrupt stream's last event id when this list was read: follow the stream from it. */
  readonly lastEventId: string | null;
}

/** A person's decision, with a rejection reason, wait answer or edited tool arguments when applicable. */
export interface StudioInterruptResolveRequest {
  readonly decision: StudioInterruptDecision;
  /** Required to reject; kept on the receipt and passed to the workflow with an approval decision. */
  readonly reason?: string;
  /** A wait's answer, checked against its `answerSchema`. */
  readonly answer?: JsonValue;
  /**
   * Approving a `tool` interrupt, or an `approval` whose step declares `inputSchema`: the arguments or input as edited,
   * checked against that schema.
   */
  readonly edits?: JsonObject;
  /** With `respond` (or rejecting a `tool` interrupt with words): the instruction the agent receives, at most 16 KiB UTF-8. */
  readonly response?: string;
  /** A wait's or approval's state write (`Command(update=...)`): 1 to 100 keys written as the state route writes `values`, with the decision. */
  readonly update?: JsonObject;
  /**
   * Approving an approval that lists separate calls (its `input.requests[].callId`): one decision per call id; `true` runs
   * that call once, `false` denies it.
   */
  readonly calls?: Readonly<Record<string, boolean>>;
  /**
   * On only when `true`: resume from a checkpoint written before graph fingerprints, unchecked. A decision with `update`
   * keeps the 409 for such a checkpoint. In a batch it is on only when every resolution says `true`.
   */
  readonly allowUnfingerprintedCheckpoint?: boolean;
}

/** What a decision answers: the interrupt as decided, its receipt, and the run as it is now (200) or as it carries on (202). */
export interface StudioInterruptResolved {
  readonly interrupt: StudioInterrupt;
  readonly receipt: StudioReceipt;
  readonly run: StudioRunView;
}

/** Decisions for one run's current waiting checkpoint, applied together in one resume. */
export interface StudioInterruptsResolveRequest {
  readonly resolutions: readonly (StudioInterruptResolveRequest & { readonly interruptId: string })[];
}
/** One receipt per requested interrupt, in request order; replay returns these same receipts. */
export interface StudioInterruptsResolved { readonly receipts: readonly StudioReceipt[] }

/** A nonempty batch; decision semantics and duplicate/current-checkpoint checks belong to the server. */
export function parseStudioInterruptsResolveRequest(value: unknown): StudioInterruptsResolveRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  if (!isJsonObject(value) || Object.keys(value).some((key) => key !== "resolutions") || !Object.hasOwn(value, "resolutions") ||
      !Array.isArray(value.resolutions) || value.resolutions.length === 0) {
    throw new StudioProtocolError("invalid_request", "resolutions must be a nonempty array", 400);
  }
  return { resolutions: value.resolutions.map((item) => {
    if (!isJsonObject(item) || !Object.hasOwn(item, "interruptId") || typeof item.interruptId !== "string" || !item.interruptId.trim()) {
      throw new StudioProtocolError("invalid_request", "Each resolution needs an interruptId", 400);
    }
    const { interruptId, ...decision } = item;
    return { interruptId, ...parseStudioInterruptResolveRequest(decision) };
  }) };
}

/** A run's breakpoints now: `PUT` replaces them, and they apply from the run's next step on (or to its Continue). */
export interface StudioRunBreakpoints {
  readonly runId: string;
  readonly breakpoints: { readonly before: readonly string[]; readonly after: readonly string[] };
  /** Whether an attempt executes the run in this server now (the breakpoints apply to it at once). */
  readonly live: boolean;
}

/** One way an answer breaks its schema: where (`$`, `$.plan`, `$.items[0]`) and why. */
export interface StudioAnswerProblem {
  readonly path: string;
  readonly message: string;
}

/** Events of `GET /studio/v1/interrupts/stream` (ids are the stream's own sequence). */
export type StudioInterruptEventKind = "interrupt.created" | "interrupt.resolved" | "interrupt.withdrawn";

/** A timestamped interrupt creation, resolution or withdrawal emitted by the interrupt stream. */
export interface StudioInterruptEvent {
  readonly kind: StudioInterruptEventKind;
  readonly at: string;
  readonly interrupt: StudioInterrupt;
}

const REQUEST_KEYS = new Set(["decision", "reason", "answer", "edits", "response", "update", "calls", "allowUnfingerprintedCheckpoint"]);
/** The most UTF-8 bytes a respond decision's `response` may carry (Core's limit on a reviewer response). */
const RESPONSE_BYTE_LIMIT = 16_384;

/** The request's shape (400 otherwise). Whether the decision fits the interrupt is the server's check (422). */
export function parseStudioInterruptResolveRequest(value: unknown): StudioInterruptResolveRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  if (!isJsonObject(value)) throw new StudioProtocolError("invalid_request", "resolve request must be a JSON object", 400);
  const unknown = Object.keys(value).find((key) => !REQUEST_KEYS.has(key));
  if (unknown !== undefined) {
    throw new StudioProtocolError("invalid_request", `resolve request cannot set ${unknown}: send decision, reason, answer, edits, response, update and calls`, 400,
      { field: unknown });
  }
  if (typeof value.decision !== "string" || !(STUDIO_INTERRUPT_DECISIONS as readonly string[]).includes(value.decision)) {
    throw new StudioProtocolError("invalid_request", `decision must be one of ${STUDIO_INTERRUPT_DECISIONS.join(", ")}`, 400, { field: "decision" });
  }
  if (value.reason !== undefined && (typeof value.reason !== "string" || value.reason.length > STUDIO_DECISION_REASON_LIMIT)) {
    throw new StudioProtocolError("invalid_request", `reason must be a string of at most ${STUDIO_DECISION_REASON_LIMIT} characters`, 400,
      { field: "reason" });
  }
  if (value.answer !== undefined && !isJsonValue(value.answer)) {
    throw new StudioProtocolError("invalid_request", "answer must be JSON", 400, { field: "answer" });
  }
  if (Object.hasOwn(value, "allowUnfingerprintedCheckpoint") && typeof value.allowUnfingerprintedCheckpoint !== "boolean") {
    throw new StudioProtocolError("invalid_request", "resolve request allowUnfingerprintedCheckpoint must be true or false", 400,
      { field: "allowUnfingerprintedCheckpoint" });
  }
  if (value.edits !== undefined) parseStudioToolEdits(value.edits);
  if (Object.hasOwn(value, "response")) {
    const response = value.response;
    if (typeof response !== "string" || new TextEncoder().encode(response).length > RESPONSE_BYTE_LIMIT) {
      throw new StudioProtocolError("invalid_request", `response must be a string of at most ${RESPONSE_BYTE_LIMIT} UTF-8 bytes`, 400,
        { field: "response" });
    }
  }
  const updated = value.update === undefined ? 1 : isJsonObject(value.update) ? Object.keys(value.update).length : 0;
  if (updated < 1 || updated > 100) throw new StudioProtocolError("invalid_request", "update must be an object of 1 to 100 keys", 400, { field: "update" });
  if (value.calls !== undefined) {
    const calls = value.calls;
    const keys = isJsonObject(calls) ? Object.keys(calls) : [];
    if (!isJsonObject(calls) || keys.length < 1 || keys.length > 100 || keys.some((key) => key === "" || typeof calls[key] !== "boolean")) {
      throw new StudioProtocolError("invalid_request", "calls must be an object of true or false per call id", 400, { field: "calls" });
    }
  }
  return value as unknown as StudioInterruptResolveRequest;
}

/** A reason that says something (not blank). */
export function hasDecisionReason(reason: string | undefined | null): reason is string {
  return typeof reason === "string" && reason.trim() !== "";
}
