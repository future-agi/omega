// The four chat script approval routes (studio-protocol script-approvals.ts) and the Console's decide on a script record.
// The four are for the chat that registered the script: the same server and bearer token as /studio/v1/script-runs. The
// registering identity (the serve user's identity, else the receipt actor) owns the record; a wait, a terminal decide and a
// withdraw also need the session nonce the chat registered it with, and anyone else reads approval_not_found, as for an
// unknown id. The Console decides through POST /studio/v1/approvals/{id}/decide, which lands in `decideScriptApprovalAsConsole`.
// The decider comes only from the server's authenticated identity, not from a body.

import { createHash } from "node:crypto";
import type { JsonValue } from "@omega/core";
import {
  approvalActorOf, approvalRefusalError, isScriptApprovalId, parseApprovalDecideRequest, parseScriptApprovalDecideRequest, parseScriptApprovalRegisterRequest,
  parseScriptApprovalWaitRequest, parseScriptApprovalWithdrawRequest, scriptApprovalRefusalError, StudioProtocolError,
  type ApprovalDecided, type ApprovalRecordV1, type ScriptApprovalParseResult
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import { actorDisplayOf } from "../interrupts/decisions.js";
import { studioServerAuthUser } from "../receipts/auth-user.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import { studioThreadScope, threadScopeCovers } from "../threads/thread-stamp.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import {
  scriptApprovalMayApprove, scriptApprovalNonceMatches, scriptApprovalRecord, scriptApprovalWaitResult, studioScriptApprovals,
  type ScriptApprovalCaller, type ScriptApprovalEntry
} from "./script-approvals.js";

const invalid = (field: string, message: string) => new StudioProtocolError("invalid_request", message, 400, { field });
const notFound = (id: string) => new StudioProtocolError("approval_not_found", `No approval has the id ${JSON.stringify(id)}`, 404);

/** The caller from the server's authenticated identity: the serve user's identity and display, else the receipt actor. */
export function scriptApprovalCaller(context: StudioRouteContext): ScriptApprovalCaller {
  const user = studioServerAuthUser(context);
  const actor = studioReceiptActor(context);
  return { id: user?.identity ?? actor, actor: approvalActorOf(actor, actorDisplayOf(user)) };
}

/** Whether this server lets a caller other than the owner approve (the `scriptApprovals.crossUserApprove` option, default off). */
export const crossUserApprove = (context: Pick<StudioRouteContext, "state">): boolean => context.state.scriptApprovals?.crossUserApprove === true;

/** Whether a caller with this thread scope may see the record: an unscoped caller sees all, a scoped one only a record whose thread is in its scope. */
export async function scriptApprovalInScope(context: StudioRouteContext, entry: ScriptApprovalEntry): Promise<boolean> {
  const scope = studioThreadScope(context);
  // An empty scope is the front's explicit unrestricted allow.
  if (scope === undefined || Object.keys(scope).length === 0) return true;
  if (entry.threadId === undefined) return false;
  const thread = await context.state.devStore.records.threads.get(entry.threadId);
  return thread !== undefined && threadScopeCovers(thread.metadata, scope);
}

/** The store's records this caller may see, oldest first. */
export async function scriptApprovalsInScope(context: StudioRouteContext): Promise<ScriptApprovalEntry[]> {
  const kept: ScriptApprovalEntry[] = [];
  for (const entry of studioScriptApprovals(context.state).list()) if (await scriptApprovalInScope(context, entry)) kept.push(entry);
  return kept;
}

/** The record as the caller of `context` reads it. */
export function scriptApprovalRecordFor(context: StudioRouteContext, entry: ScriptApprovalEntry): ApprovalRecordV1 {
  return scriptApprovalRecord(entry, scriptApprovalCaller(context).id, crossUserApprove(context));
}

function checked<T>(parsed: ScriptApprovalParseResult<T>): T {
  if (!parsed.ok) throw invalid(parsed.field, parsed.message);
  return parsed.value;
}

/** The entry for the path's id when the caller is its owner and names its nonce; any other case is the same 404 as an unknown id. */
function ownedEntry(context: StudioRouteContext, nonce: string): ScriptApprovalEntry {
  const id = decodePathSegment(context.params.approvalId ?? "", "approval id");
  const entry = isScriptApprovalId(id) ? studioScriptApprovals(context.state).get(id) : undefined;
  if (entry === undefined || entry.ownerId !== scriptApprovalCaller(context).id || !scriptApprovalNonceMatches(entry, nonce)) throw notFound(id);
  return entry;
}

function sameSha(entry: ScriptApprovalEntry, sha: string): void {
  if (sha !== entry.subjectSha256) throw approvalRefusalError("APPROVAL_SUBJECT_CHANGED", { approvalId: entry.id, subjectSha256: entry.subjectSha256 });
}

async function body(context: StudioRouteContext): Promise<unknown> {
  return parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
}

async function register(context: StudioRouteContext): Promise<void> {
  const request = checked(parseScriptApprovalRegisterRequest(await body(context)));
  // The chat sends the exact text when it can show it: the sha256 binds the text a person reads to the script the chat runs.
  if (request.subject.text !== undefined && createHash("sha256").update(request.subject.text).digest("hex") !== request.subjectSha256) {
    throw invalid("subject.text", "subject.text does not hash to subjectSha256");
  }
  const entry = studioScriptApprovals(context.state).register(scriptApprovalCaller(context), request);
  context.reply.json(201, { approval: scriptApprovalRecord(entry, entry.ownerId, crossUserApprove(context)) });
}

async function wait(context: StudioRouteContext): Promise<void> {
  const request = checked(parseScriptApprovalWaitRequest(await body(context)));
  const entry = ownedEntry(context, request.sessionNonce);
  sameSha(entry, request.subjectSha256);
  const controller = new AbortController();
  context.res.once("close", () => controller.abort());
  await studioScriptApprovals(context.state).settled(entry, request.waitMs, controller.signal);
  if (controller.signal.aborted) return;
  context.reply.json(200, scriptApprovalWaitResult(entry, request.sessionNonce));
}

/** The names a decided or refused record's details carry: the decision, where it was taken and who took it. */
function decidedDetails(entry: ScriptApprovalEntry) {
  const resolution = entry.resolution;
  return {
    approvalId: entry.id, status: entry.status,
    decision: resolution?.decision ?? null, surface: resolution?.surface ?? null, actor: resolution?.actor.display ?? null,
    decidedAt: entry.decidedAtMs === undefined ? null : new Date(entry.decidedAtMs).toISOString(),
    ...(entry.withdrawn === undefined ? {} : { withdrawn: entry.withdrawn.reason })
  };
}

/** The answer of a decide outcome: 200 with the record (duplicate when the same decision was taken), or the 409 it stands for. */
function answerOutcome(context: StudioRouteContext, outcome: ReturnType<ReturnType<typeof studioScriptApprovals>["decide"]>, id: string): void {
  if (outcome.kind === "missing") throw notFound(id);
  const { entry } = outcome;
  if (outcome.kind === "expired") throw approvalRefusalError("APPROVAL_EXPIRED", { approvalId: entry.id, expiresAt: new Date(entry.expiresAtMs).toISOString(), status: entry.status });
  if (outcome.kind === "withdrawn" || outcome.kind === "conflict") throw approvalRefusalError("APPROVAL_ALREADY_DECIDED", decidedDetails(entry));
  const approval = scriptApprovalRecordFor(context, entry);
  context.reply.json(200, (outcome.kind === "duplicate" ? { approval, duplicate: true } : { approval }) satisfies ApprovalDecided as unknown as JsonValue);
}

async function decideFromTerminal(context: StudioRouteContext): Promise<void> {
  const request = checked(parseScriptApprovalDecideRequest(await body(context)));
  const entry = ownedEntry(context, request.sessionNonce);
  sameSha(entry, request.subjectSha256);
  if (request.decision === "deny" && (request.reason === undefined || request.reason.trim() === "")) {
    throw scriptApprovalRefusalError("APPROVAL_REASON_REQUIRED", 400);
  }
  const caller = scriptApprovalCaller(context);
  answerOutcome(context, studioScriptApprovals(context.state).decide(entry.id, {
    decision: request.decision, ...(request.reason === undefined ? {} : { reason: request.reason }), actorId: caller.id, actor: caller.actor, surface: "terminal"
  }), entry.id);
}

async function withdraw(context: StudioRouteContext): Promise<void> {
  const request = checked(parseScriptApprovalWithdrawRequest(await body(context)));
  const entry = ownedEntry(context, request.sessionNonce);
  const settled = studioScriptApprovals(context.state).withdraw(entry.id, request.reason) ?? entry;
  context.reply.json(200, { approval: scriptApprovalRecordFor(context, settled) });
}

/**
 * The Console's decide on a script record (POST /studio/v1/approvals/{id}/decide): approve or deny, a deny with a reason, the
 * record's sha when the decider names it. An approve by a caller other than the owner is 403 APPROVAL_NOT_ALLOWED unless the
 * server opted in to cross-user approval, and an approve of a record whose text is withheld is 403 APPROVAL_DECISION_NOT_ALLOWED
 * for everyone. The decider is the server's authenticated identity.
 */
export async function decideScriptApprovalAsConsole(context: StudioRouteContext, id: string): Promise<void> {
  const request = parseApprovalDecideRequest(await body(context));
  if (request.decision !== "approve" && request.decision !== "deny") {
    throw approvalRefusalError("APPROVAL_DECISION_NOT_ALLOWED", { decision: request.decision, allowed: ["approve", "deny"] });
  }
  const reason = request.reason?.trim() === "" ? undefined : request.reason;
  if (request.decision === "deny" && reason === undefined) throw approvalRefusalError("APPROVAL_REASON_REQUIRED");
  const store = studioScriptApprovals(context.state);
  const found = store.get(id);
  if (found === undefined || !await scriptApprovalInScope(context, found)) throw notFound(id);
  const caller = scriptApprovalCaller(context);
  if (request.decision === "approve") {
    if (found.subject.textWithheld !== undefined) {
      throw scriptApprovalRefusalError("APPROVAL_DECISION_NOT_ALLOWED", 403, { decision: "approve", allowed: ["deny"], approvalId: id }, "approval_not_allowed");
    }
    if (!scriptApprovalMayApprove(found, caller.id, crossUserApprove(context))) {
      throw approvalRefusalError("APPROVAL_NOT_ALLOWED", { approvalId: id, allowed: ["deny"] });
    }
  }
  if (request.subjectSha256 !== undefined) sameSha(found, request.subjectSha256);
  answerOutcome(context, store.decide(id, {
    decision: request.decision, ...(reason === undefined ? {} : { reason }), actorId: caller.id, actor: caller.actor, surface: "console"
  }), id);
}

// The server applies withStudioWriteReceipts to the register and the withdraw with the rest of its route table.
export const scriptApprovalRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/script-approvals", group: "api", operationId: "registerScriptApproval", handle: register },
  { method: "POST", path: "/studio/v1/script-approvals/{approvalId}/wait", group: "api", operationId: "awaitScriptApproval", handle: wait },
  { method: "POST", path: "/studio/v1/script-approvals/{approvalId}/decide", group: "api", operationId: "decideScriptApproval", handle: decideFromTerminal },
  { method: "POST", path: "/studio/v1/script-approvals/{approvalId}/withdraw", group: "api", operationId: "withdrawScriptApproval", handle: withdraw }
];
