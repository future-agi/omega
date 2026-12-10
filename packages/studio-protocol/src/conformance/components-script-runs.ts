// JSON Schemas of the orchestration-script run bodies (script-run.ts), merged into the runs module's components.
// Every object is strict (additionalProperties false): a key the protocol does not name is refused, which keeps script
// text, args and output out of a run record or an event.

import {
  STUDIO_SCRIPT_RUN_APPROVERS, STUDIO_SCRIPT_RUN_CHOICES, STUDIO_SCRIPT_RUN_DECISIONS, STUDIO_SCRIPT_RUN_ID_PATTERN, STUDIO_SCRIPT_RUN_INSTANT_PATTERN,
  STUDIO_SCRIPT_RUN_KIND, STUDIO_SCRIPT_RUN_LIMITS, STUDIO_SCRIPT_RUN_REASON_PATTERN, STUDIO_SCRIPT_RUN_SHA256_PATTERN, STUDIO_SCRIPT_RUN_STATUSES,
  STUDIO_SCRIPT_RUN_SURFACES, STUDIO_SCRIPT_RUN_TITLE_PATTERN
} from "../script-run.js";
import type { StudioJsonSchema } from "./json-schema.js";

type Schema = StudioJsonSchema;
const limits = STUDIO_SCRIPT_RUN_LIMITS;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const object = (properties: Record<string, Schema>, optional: readonly string[] = [], description?: string): Schema => ({
  type: "object", properties, required: Object.keys(properties).filter((name) => !optional.includes(name)), additionalProperties: false,
  ...(description === undefined ? {} : { description })
});
const nullable = (schema: Schema): Schema => ({ anyOf: [schema, { type: "null" }] });
const count: Schema = { type: "integer", minimum: 0 };
const instant: Schema = { type: "string", format: "date-time", pattern: STUDIO_SCRIPT_RUN_INSTANT_PATTERN };
const id: Schema = { type: "string", minLength: 1, maxLength: limits.id };
const bounded = (max: number): Schema => ({ type: "string", minLength: 1, maxLength: max });
const kind: Schema = { const: STUDIO_SCRIPT_RUN_KIND };
const status: Schema = { enum: [...STUDIO_SCRIPT_RUN_STATUSES] };
const title: Schema = { type: "string", minLength: 1, maxLength: limits.title, pattern: STUDIO_SCRIPT_RUN_TITLE_PATTERN };
const runFields = {
  kind, threadId: nullable(id), sessionId: nullable(id), status, startedAt: instant, endedAt: nullable(instant), title
};
const storedRunFields = {
  runId: { type: "string", pattern: STUDIO_SCRIPT_RUN_ID_PATTERN } satisfies Schema, ...runFields,
  createdAt: { type: "string", minLength: 1 } satisfies Schema, updatedAt: { type: "string", minLength: 1 } satisfies Schema
};
const approvalFields = {
  kind: { const: "script.approval" } satisfies Schema, approver: { enum: [...STUDIO_SCRIPT_RUN_APPROVERS] } satisfies Schema,
  decision: { enum: [...STUDIO_SCRIPT_RUN_DECISIONS] } satisfies Schema, at: instant,
  scriptSha256: { type: "string", pattern: STUDIO_SCRIPT_RUN_SHA256_PATTERN } satisfies Schema, bytes: count, lines: count,
  choice: { enum: [...STUDIO_SCRIPT_RUN_CHOICES], description: "Sent only when the approval card offered a choice." } satisfies Schema,
  approvedBy: { type: "string", minLength: 1, maxLength: 200, pattern: STUDIO_SCRIPT_RUN_TITLE_PATTERN, description: "Who approved, as the decider's display; sent when another surface decided." } satisfies Schema,
  surface: { enum: [...STUDIO_SCRIPT_RUN_SURFACES], description: "Where the decision was taken: the Console or the chat's terminal card." } satisfies Schema
};
const receiptFields = {
  kind: { const: "script.receipt" } satisfies Schema,
  backend: { ...nullable(bounded(limits.backend)), description: "docker, bwrap, darwin or inline; null when no sandbox opened." } satisfies Schema,
  image: { ...nullable(bounded(limits.image)), description: "The full image reference with its digest (docker), or null." } satisfies Schema,
  network: { const: "none", description: "Scripts run without a network." } satisfies Schema,
  probe: { ...bounded(limits.probe), description: "ok, or the probe's reason: failed, unavailable, not_run or inline." } satisfies Schema,
  attempt: count,
  status: { ...bounded(limits.status), description: "How the run ended in chat: done, failed, refused or paused." } satisfies Schema,
  reason: { ...nullable({ type: "string", pattern: STUDIO_SCRIPT_RUN_REASON_PATTERN }), description: "The refusal or failure code, such as network_disabled, or null." } satisfies Schema,
  lanes: object({ done: count, failed: count }, [], "Lanes that finished (replayed ones included) and lanes that failed.")
};
const stamps = { seq: { type: "integer", minimum: 1 } satisfies Schema, recordedAt: { type: "string", minLength: 1 } satisfies Schema };

export const STUDIO_SCRIPT_RUN_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioScriptRunRecord: object(runFields, ["threadId", "sessionId", "endedAt"],
    "An orchestration-script run as chat records it: facts about the run only, and no other key. endedAt is required (not null) when the status is done, failed or refused."),
  StudioScriptRun: object(storedRunFields, [], "A stored orchestration-script run; createdAt and updatedAt are the server's stamps."),
  StudioScriptApprovalEvent: object(approvalFields, ["choice", "approvedBy", "surface"], "The approval decision on a script: who decided, what, when, and the script's digest, byte length and line count."),
  StudioScriptReceiptEvent: object(receiptFields, [], "The sandbox receipt of a script run."),
  StudioScriptRunEvent: { oneOf: [ref("StudioScriptApprovalEvent"), ref("StudioScriptReceiptEvent")], description: "One orchestration-script run event." },
  StudioScriptApprovalEventView: object({ ...approvalFields, ...stamps }, ["choice", "approvedBy", "surface"], "A stored approval event: seq orders the run's events, recordedAt is when the server stored it."),
  StudioScriptReceiptEventView: object({ ...receiptFields, ...stamps }, [], "A stored receipt event: seq orders the run's events, recordedAt is when the server stored it."),
  StudioScriptRunEventView: { oneOf: [ref("StudioScriptApprovalEventView"), ref("StudioScriptReceiptEventView")], description: "One stored orchestration-script run event." },
  StudioScriptRunDetail: object({ ...storedRunFields, events: { type: "array", items: ref("StudioScriptRunEventView"), maxItems: limits.events } }, [],
    "A stored orchestration-script run with its events in seq order."),
  StudioScriptRunListPage: object({
    runs: { type: "array", items: ref("StudioScriptRun"), maxItems: limits.page }, total: count, nextOffset: nullable(count)
  }, [], "A page of orchestration-script runs, newest startedAt first; nextOffset is null on the last page."),
  StudioScriptRunEventList: object({ events: { type: "array", items: ref("StudioScriptRunEventView"), maxItems: limits.events } }, [],
    "A run's events in seq order.")
};
