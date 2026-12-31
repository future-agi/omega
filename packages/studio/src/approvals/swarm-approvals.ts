// The swarm workers' approvals (swarm-inbox.ts) as `/studio/v1/approvals` serves them, when the server was given an inbox. An
// id here starts with `swarm-approval:`, so no worker's id can stand for an interrupt or a chat script. Only a person decides:
// the actor is the server's own, and a shared token, the platform's service and a dispatch caller name no person.

import type { JsonValue } from "@omega/core";
import {
  APPROVAL_RECORD_SCHEMA,
  APPROVAL_WITHHELD_LABEL,
  approvalActorOf,
  approvalRefusalError,
  parseApprovalDecideRequest,
  STUDIO_LOCAL_ACTOR,
  type ApprovalDecided,
  type ApprovalRecordV1,
} from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import { ownField } from "../own-fields.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRouteContext } from "../routes/route.js";
import { studioThreadScope } from "../threads/thread-stamp.js";
import { studioContentCapture } from "./records.js";
import {
  SwarmApprovalError,
  type SwarmApprovalInbox,
  type SwarmApprovalRecord,
} from "./swarm-inbox.js";

const PREFIX = "swarm-approval:";

/** Whether a decide answered with a swarm approval. */
export function isSwarmApproval(answer: unknown): answer is ApprovalDecided {
  const id = (answer as Partial<ApprovalDecided> | null)?.approval?.id;
  return typeof id === "string" && id.startsWith(PREFIX);
}

function inboxOf({ state }: Pick<StudioRouteContext, "state">): SwarmApprovalInbox | undefined {
  return Object.hasOwn(state, "swarmInbox") ? state.swarmInbox : undefined;
}

/** A swarm's approval belongs to no thread, so a caller held to a thread scope sees none; an empty scope is an unrestricted one. */
function maySee(context: StudioRouteContext): boolean {
  const scope = studioThreadScope(context);
  return scope === undefined || Object.keys(scope).length === 0;
}

/** The swarm approval the path names; undefined when it names none this caller may see. */
export function swarmApprovalOf(context: StudioRouteContext): SwarmApprovalRecord | undefined {
  const inbox = inboxOf(context);
  if (inbox === undefined || !maySee(context)) return undefined;
  let id: string;
  try {
    id = decodeURIComponent(context.params.interruptId ?? "");
  } catch {
    return undefined;
  }
  return id.startsWith(PREFIX) ? inbox.get(id.slice(PREFIX.length)) : undefined;
}

export function swarmApprovalsInScope(context: StudioRouteContext): readonly ApprovalRecordV1[] {
  const inbox = inboxOf(context);
  return inbox === undefined || !maySee(context)
    ? []
    : inbox.list().map((record) => swarmApprovalRecord(context, record));
}

/** The call's arguments, or with content capture off only their names. */
function argumentsOf(context: StudioRouteContext, requested: unknown): JsonValue | undefined {
  if (typeof requested !== "object" || requested === null) return undefined;
  const value = ownField(requested, "arguments") as JsonValue | undefined;
  if (value === undefined || studioContentCapture(context.state)) return value;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).map((key) => [key, APPROVAL_WITHHELD_LABEL]))
    : APPROVAL_WITHHELD_LABEL;
}

export function swarmApprovalRecord(
  context: StudioRouteContext,
  record: SwarmApprovalRecord,
): ApprovalRecordV1 {
  const { resolution } = record;
  const expired = resolution?.actor.kind === "system" && resolution.reason === "expired";
  const args = argumentsOf(context, record.requested);
  return {
    schema: APPROVAL_RECORD_SCHEMA,
    id: `${PREFIX}${record.id}`,
    runId: record.swarmId,
    kind: "tool",
    source: "core",
    title: `Run ${record.tool}`,
    detail: `Worker ${record.workerId} (${record.role}) of swarm ${record.swarmId} waits for this call; a deny does not run it.`,
    subject: { tool: record.tool, ...(args === undefined ? {} : { arguments: args }) },
    allowed: ["approve", "deny"],
    onDeny: "continue",
    whoMayDecide: { roles: ["runs:update"] },
    status: record.status === "pending" ? "pending" : expired ? "expired" : "resolved",
    times: {
      requestedAt: record.requestedAt,
      expiresAt: record.expiresAt,
      ...(resolution === undefined ? {} : { decidedAt: resolution.at }),
    },
    ...(resolution === undefined || expired
      ? {}
      : {
          resolution: {
            decision: resolution.decision,
            ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
            actor:
              resolution.actor.kind === "system"
                ? { kind: "system", display: "swarm rule" }
                : approvalActorOf(resolution.actor.id),
          },
        }),
  };
}

/** Under omega dev the caller is the person at this machine; under serve only a signed-in user is one. */
function isPerson(context: StudioRouteContext, actor: string): boolean {
  if (context.state.identity?.mode !== "serve") return actor === STUDIO_LOCAL_ACTOR;
  return actor.startsWith("user:");
}

/** `POST /studio/v1/approvals/{id}/decide` on a swarm approval: approve or deny, by a person. */
export async function decideSwarmApproval(
  context: StudioRouteContext,
  record: SwarmApprovalRecord,
): Promise<void> {
  const actor = studioReceiptActor(context);
  const id = `${PREFIX}${record.id}`;
  if (!isPerson(context, actor))
    throw approvalRefusalError("APPROVAL_NOT_ALLOWED", { approvalId: id });
  const request = parseApprovalDecideRequest(
    parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)),
  );
  const { decision } = request;
  if (decision !== "approve" && decision !== "deny") {
    throw approvalRefusalError("APPROVAL_DECISION_NOT_ALLOWED", {
      decision,
      allowed: ["approve", "deny"],
    });
  }
  // This record has no hash, so a decision bound to one was made on something else.
  if (request.subjectSha256 !== undefined)
    throw approvalRefusalError("APPROVAL_SUBJECT_CHANGED", { approvalId: id, subjectSha256: null });
  const reason = request.reason?.trim() === "" ? undefined : request.reason;
  if (decision === "deny" && reason === undefined)
    throw approvalRefusalError("APPROVAL_REASON_REQUIRED");
  const inbox = inboxOf(context)!;
  const answer = (approval: ApprovalRecordV1, duplicate = false): void =>
    context.reply.json(200, {
      approval,
      ...(duplicate ? { duplicate: true } : {}),
    } satisfies ApprovalDecided as unknown as JsonValue);
  try {
    const decided = inbox.decide(
      record.id,
      decision,
      { id: actor, kind: "human" },
      reason === undefined ? {} : { reason },
    );
    answer(swarmApprovalRecord(context, decided.record));
  } catch (error) {
    if (!(error instanceof SwarmApprovalError) || error.code !== "APPROVAL_ALREADY_DECIDED")
      throw error;
    const now = swarmApprovalRecord(context, inbox.get(record.id)!);
    if (now.status === "expired")
      throw approvalRefusalError("APPROVAL_EXPIRED", {
        approvalId: id,
        expiresAt: now.times.expiresAt ?? null,
      });
    if (now.resolution?.decision !== decision) {
      throw approvalRefusalError("APPROVAL_ALREADY_DECIDED", {
        approvalId: id,
        decision: now.resolution?.decision ?? null,
        decidedAt: now.times.decidedAt ?? null,
      });
    }
    answer(now, true);
  }
}
