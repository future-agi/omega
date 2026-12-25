/**
 * Nested findings — a society member's work must outlive its sandbox.
 *
 * A completed member's `finalMessage` is `null` and its `stepResults` are empty in the durable record.
 * The work exists only in the nested transcript, inside a sandbox that cancel deletes. So the evidence
 * model has a hole exactly where the product's differentiator lives: a user can watch three members
 * work, cancel, and be left with nothing any of them produced.
 *
 * ## This is NOT the observation seam, and the difference is the whole design
 *
 * `nested-observation.ts` was fixed separately and must not be confused with this. It projects
 * `subagent.started/finished/failed/cancelled` with identity, lane coordinates and measured outcome.
 * Its header states plainly that the member's `instructions` and `input` are never carried — that
 * payload class leaked to users once. Observations are bounded, redacted, droppable TELEMETRY.
 *
 * They are not the member's answer, and widening them to carry it would undo a deliberate security
 * decision. So this is a SECOND CONSUMER of the same lifecycle, not a change to that projection:
 *
 * |            | Observation                  | Finding (this module)                      |
 * |------------|------------------------------|--------------------------------------------|
 * | Purpose    | live narration, telemetry    | evidence                                   |
 * | Content    | identity + measured outcome  | the member's answer and step results       |
 * | Bounds     | byte-capped, droppable       | complete, or truncated and SAYING SO       |
 * | Lifetime   | log retention                | the task's durable record                  |
 *
 * ## Ordering, which is the actual bug
 *
 * The finding is written WHEN THE MEMBER FINISHES, not when the parent completes. Writing at parent
 * completion is precisely the defect: cancel arrives first, and by then the sandbox is gone.
 *
 * ## What is deliberately not carried
 *
 * No `instructions`, no `input`. Member identity reuses the SAME allowlist the observation projection
 * uses (`MEMBER_METADATA_KEYS`) rather than a second copy that can drift — a blanket metadata copy
 * would let any future caller widen disclosure by adding a key.
 */

import { maskedEventErrorText } from "../../../known-value-error-text.js";
import type { JsonObject, JsonValue, RunOutput } from "../../../types.js";
import type { TaskStepResult } from "../types.js";
import { MEMBER_METADATA_KEYS } from "./nested-observation.js";
import type { ManagedNestedAgentRunInput, ManagedNestedRunLifecycleObserver } from "./nested-runtime.js";

/** Versioned from the first commit, so a reader can tell which shape it is holding. */
export const OMEGA_NESTED_MEMBER_FINDING_PROTOCOL = "omega-nested-member-finding/v1";

/** Longest retained answer. Beyond this the finding is truncated and says so. */
export const MAX_FINDING_MESSAGE_CHARS = 24_000;
/** Longest retained text per step result. */
export const MAX_FINDING_STEP_CHARS = 4_000;
/** Most step results retained. A member that ran 900 tools does not get 900 rows in the record. */
export const MAX_FINDING_STEPS = 100;

export type NestedFindingStatus = "running" | "completed" | "failed" | "cancelled";

/** One retained step: what the member did and how it went, never the raw tool arguments. */
export interface NestedFindingStep {
  readonly name: string;
  readonly ok: boolean;
  readonly text: string;
  readonly truncated: boolean;
  readonly originalLength: number;
}

export interface NestedMemberFinding {
  readonly protocol: typeof OMEGA_NESTED_MEMBER_FINDING_PROTOCOL;
  /** Advisory follow-up attempt; never re-adjudicates the original subtask criterion. */
  readonly followUpAttempt?: number;
  readonly status: NestedFindingStatus;
  readonly runId: string;
  readonly agentId: string;
  readonly sessionId: string;
  /** Society coordinates, from the shared allowlist. Absent keys are simply absent. */
  readonly member: JsonObject;
  /** The member's answer. Empty when it produced none, which is itself the finding. */
  readonly finalMessage: string;
  readonly finalMessageTruncated: boolean;
  readonly finalMessageOriginalLength: number;
  readonly stepResults: readonly NestedFindingStep[];
  /** Steps beyond {@link MAX_FINDING_STEPS}, counted rather than dropped in silence. */
  readonly stepsOmitted: number;
  readonly durationMs: number;
  readonly toolCount: number;
  /** True when anything above was shortened. A silently truncated finding is a new lie. */
  readonly truncated: boolean;
  /** Present only for `failed`: the error's message, never its stack. */
  readonly error?: string;
}

/**
 * Where findings go. A narrow port, so core states what it needs and the host decides durability.
 *
 * The sink must write to the TASK's durable record rather than to a new store: the finding belongs to
 * the task and has to be covered by the task's existing rehydration, tenancy and retention. A second
 * store would be a second thing to back up, secure and expire.
 */
export interface NestedFindingSink {
  /** Durable hosts are awaited by the executor, outside the droppable observer path. */
  readonly durable?: boolean;
  record(finding: NestedMemberFinding, stepResults?: readonly TaskStepResult[]): void | Promise<void>;
}

function clamp(value: string, max: number): { text: string; truncated: boolean; originalLength: number } {
  const originalLength = value.length;
  if (originalLength <= max) return { text: value, truncated: false, originalLength };
  return { text: textStart(value, max), truncated: true, originalLength };
}

/** `RunOutput.content` is a string or content parts; only the text parts are evidence. */
function textFromContent(content: RunOutput["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part !== null && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
    .filter((text) => text !== "")
    .join("\n");
}

/** Identity coordinates, through the observation projection's allowlist — one list, not two. */
function memberIdentity(input: ManagedNestedAgentRunInput): JsonObject {
  const metadata = (input as { readonly metadata?: JsonObject }).metadata;
  const out: JsonObject = {};
  if (metadata === undefined) return out;
  for (const key of MEMBER_METADATA_KEYS) {
    const value = metadata[key];
    if (typeof value === "string" && value !== "") out[key] = textStart(value, 1024) as JsonValue;
  }
  return out;
}

function stepsFrom(output: NestedFindingOutput): { steps: NestedFindingStep[]; omitted: number; truncated: boolean } {
  const results = output.toolResults ?? [];
  const kept = results.slice(0, MAX_FINDING_STEPS);
  let truncated = false;
  const steps = kept.map((result) => {
    const raw = typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? "");
    const clamped = clamp(raw, MAX_FINDING_STEP_CHARS);
    if (clamped.truncated) truncated = true;
    return {
      name: textStart(String(result.name ?? "tool"), 1024),
      ok: result.ok !== false,
      text: clamped.text,
      truncated: clamped.truncated,
      originalLength: clamped.originalLength
    };
  });
  const omitted = Math.max(0, results.length - kept.length);
  return { steps, omitted, truncated: truncated || omitted > 0 };
}

export type NestedFindingOutput = Pick<RunOutput, "content" | "toolResults"> &
  Partial<Pick<RunOutput, "id" | "agentId" | "sessionId">>;

/** Project a settled nested run into the durable finding. Pure: no clock, no I/O. */
export function nestedFindingFromRun(
  input: ManagedNestedAgentRunInput,
  output: NestedFindingOutput | undefined,
  detail: { readonly status: NestedFindingStatus; readonly durationMs: number; readonly error?: string }
): NestedMemberFinding {
  const message = output === undefined ? "" : textFromContent(output.content);
  const clamped = clamp(message, MAX_FINDING_MESSAGE_CHARS);
  const { steps, omitted, truncated: stepsTruncated } = output === undefined
    ? { steps: [] as NestedFindingStep[], omitted: 0, truncated: false }
    : stepsFrom(output);

  return {
    protocol: OMEGA_NESTED_MEMBER_FINDING_PROTOCOL,
    ...(input.metadata?.["societyFollowUp"] === true && Number.isSafeInteger(input.metadata["societyFollowUpAttempt"]) &&
      Number(input.metadata["societyFollowUpAttempt"]) > 0
      ? { followUpAttempt: Number(input.metadata["societyFollowUpAttempt"]) } : {}),
    status: detail.status,
    runId: String(output?.id ?? (input as { readonly runId?: unknown }).runId ?? "").slice(0, 1024),
    agentId: String(output?.agentId ?? (input as { readonly agentId?: unknown }).agentId ?? "").slice(0, 1024),
    sessionId: String(output?.sessionId ?? (input as { readonly sessionId?: unknown }).sessionId ?? "").slice(0, 1024),
    member: memberIdentity(input),
    finalMessage: clamped.text,
    finalMessageTruncated: clamped.truncated,
    finalMessageOriginalLength: clamped.originalLength,
    stepResults: steps,
    stepsOmitted: omitted,
    durationMs: detail.durationMs,
    toolCount: output?.toolResults?.length ?? 0,
    truncated: clamped.truncated || stepsTruncated,
    ...(detail.error !== undefined ? { error: textStart(maskedEventErrorText(detail.error), 4000) } : {})
  };
}

/**
 * The lifecycle observer that writes findings.
 *
 * `queued` and `started` are intentionally inert: a finding is evidence of work done, and a member that
 * has not run yet has produced none. Writing a placeholder row there would put an empty "finding" in the
 * durable record for every member that never got a lane.
 *
 * `failed` writes too, and that is the point of the row. A cancelled member that did real work must
 * leave that work behind; recording only successes would reproduce the defect for exactly the case —
 * cancellation — that the defect is about.
 */
export function createNestedFindingObserver(options: { readonly sink: NestedFindingSink }): ManagedNestedRunLifecycleObserver {
  const write = (finding: NestedMemberFinding): void => {
    try {
      void Promise.resolve(options.sink.record(finding)).catch(() => undefined);
    } catch {
      // Fail-soft, like every other nested observer: a run must not fail because its evidence sink did.
      // The runtime already invokes observers fail-soft; this makes the module safe on its own terms too.
    }
  };

  return {
    queued(): void {
      // Deliberately empty. See the header: nothing has been produced yet.
    },
    started(): void {
      // Deliberately empty.
    },
    finished(input, output, detail): void {
      write(nestedFindingFromRun(input, output, { status: "completed", durationMs: detail.durationMs }));
    },
    failed(input, error, detail): void {
      // A cancelled run reaches here with `cancelled: true`. Its partial output is not available from
      // this callback — the runtime hands back the error, not a RunOutput — so the finding records the
      // member's identity, its status and how long it ran. That is strictly more than the nothing the
      // durable record held before, and it is honest about what it does not have.
      write(
        nestedFindingFromRun(input, undefined, {
          status: detail.cancelled ? "cancelled" : "failed",
          durationMs: detail.durationMs,
          error: maskedEventErrorText(error instanceof Error ? error.message : String(error))
        })
      );
    }
  };
}

/** Strict versioned journal decoder; malformed finding records must not disappear during restart. */
export function isNestedMemberFinding(value: unknown): value is NestedMemberFinding {
  if (!record(value)) return false;
  const required = ["protocol", "status", "runId", "agentId", "sessionId", "member", "finalMessage", "finalMessageTruncated",
    "finalMessageOriginalLength", "stepResults", "stepsOmitted", "durationMs", "toolCount", "truncated"];
  if (!exactKeys(value, required, ["error", "followUpAttempt"]) || value["protocol"] !== OMEGA_NESTED_MEMBER_FINDING_PROTOCOL ||
      !["running", "completed", "failed", "cancelled"].includes(String(value["status"]))) return false;
  if (!boundedString(value["runId"], 1024, value["status"] === "completed") ||
      !boundedString(value["agentId"], 1024, true) || !boundedString(value["sessionId"], 1024, true)) return false;
  const member = value["member"];
  if (!record(member) || Object.keys(member).some(key => !MEMBER_METADATA_KEYS.includes(key) || !boundedString(member[key], 1024, true))) return false;
  if (value["error"] !== undefined && !boundedString(value["error"], 4000, false)) return false;
  if (value["followUpAttempt"] !== undefined && (!count(value["followUpAttempt"]) || Number(value["followUpAttempt"]) < 1)) return false;
  if (!clampedText(value["finalMessage"], value["finalMessageOriginalLength"], value["finalMessageTruncated"], MAX_FINDING_MESSAGE_CHARS)) return false;
  const steps = value["stepResults"];
  if (!Array.isArray(steps) || steps.length > MAX_FINDING_STEPS || !steps.every(step => record(step) &&
      exactKeys(step, ["name", "ok", "text", "truncated", "originalLength"], []) && boundedString(step["name"], 1024, true) &&
      typeof step["ok"] === "boolean" && clampedText(step["text"], step["originalLength"], step["truncated"], MAX_FINDING_STEP_CHARS))) return false;
  if (!["stepsOmitted", "durationMs", "toolCount"].every(key => count(value[key])) || Number(value["toolCount"]) < steps.length) return false;
  return value["truncated"] === (value["finalMessageTruncated"] === true || Number(value["stepsOmitted"]) > 0 || steps.some(step => step.truncated === true));
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  return required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}
function count(value: unknown): boolean { return Number.isSafeInteger(value) && Number(value) >= 0; }
function boundedString(value: unknown, max: number, nonempty: boolean): boolean {
  return typeof value === "string" && value.length <= max && (!nonempty || value.trim().length > 0);
}
function clampedText(value: unknown, original: unknown, truncated: unknown, max: number): boolean {
  return boundedString(value, max, false) && count(original) && Number(original) >= (value as string).length &&
    truncated === (Number(original) > (value as string).length);
}
import { textStart } from "../../../society-text-cut.js";
