import {
  omegaDelegatedWorkArtifactRecordToJson,
  omegaWorkerPatchCaptureToJson,
  summarizeOmegaWorkerPatchCapture,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type RunOutput,
  type TraceEvent
} from "@omega/core";
import {
  summarizeOmegaTerminalWorkerProfile,
  type OmegaTerminalWorkerProfile
} from "@omega/code-worker-adapter";
import {
  alphaParityExecutionAttestationToJson,
  alphaParityOfficialGraderHandoffToJson,
  alphaParityReceiptToJson,
  assertAlphaParityExecutionAttestation,
  assertAlphaParityOfficialGraderHandoff,
  assertAlphaParityReceipt,
  type AgentTaskResult
} from "@omega/agent-harness/agent";
import {
  codeWorkerMailboxBridgeToJson,
  type CodeWorkerMailboxBridgeResult
} from "./code-worker-mailbox-bridge.js";
import type { CodeWorkerInteractiveSessionResumeContext } from "./code-worker-interactive-session.js";
import type { CodeWorkerPatchCaptureFromRunResult } from "./code-worker-patch-capture-persistence.js";
import { summarizeCodeWorkerToolResult } from "./code-worker-tool-results.js";
import type { CodeWorkerChatRuntimeLimits } from "./code-worker-chat-runtime.js";
import type { TuiReleaseRuntimeObservation } from "./chat/tui/release-runtime-observation.js";
import { withOutputTruncationNotice } from "./output-truncation.js";

export const OMEGA_CODE_WORKER_CHAT_RUN_PROTOCOL = "omega-code-worker-chat-run/v0" as const;

export interface CodeWorkerChatRunReceiptInput {
  readonly now: string;
  readonly baseTask: string;
  readonly task: string;
  readonly sandboxRoot: string;
  readonly providerId: string;
  readonly output: RunOutput;
  readonly traceEvents: readonly TraceEvent[];
  /** Captured execution limits, including the release-only no-deadline terminal-tool mode. */
  readonly runtimeLimits?: CodeWorkerChatRuntimeLimits;
  readonly patchCapture?: CodeWorkerPatchCaptureFromRunResult;
  readonly mailboxBridge?: CodeWorkerMailboxBridgeResult;
  readonly interactiveResume?: CodeWorkerInteractiveSessionResumeContext;
  readonly profile?: OmegaTerminalWorkerProfile;
  /** Runtime-only harness outcome; archival JSON is derived only after live receipt validation. */
  readonly agentTaskResult?: Pick<
    AgentTaskResult,
    | "status"
    | "alphaParityReceipt"
    | "alphaParityExecutionAttestation"
    | "alphaParityOfficialGraderHandoff"
  >;
  readonly runtimeObservation?: TuiReleaseRuntimeObservation;
}

export interface CodeWorkerChatRunResponseInput {
  readonly artifact: JsonObject;
  readonly output: RunOutput;
  readonly sandboxRoot: string;
  readonly outPath?: string;
  readonly traceOut?: string;
  readonly patchCapture?: CodeWorkerPatchCaptureFromRunResult;
  readonly mailboxBridge?: CodeWorkerMailboxBridgeResult;
  readonly delegatedWorkRecord?: OmegaDelegatedWorkArtifactRecord;
  readonly interactiveSessionRecord?: OmegaDelegatedWorkArtifactRecord;
}

export interface CodeWorkerChatFailedRunReceiptInput {
  readonly now: string;
  readonly baseTask: string;
  readonly task: string;
  readonly sandboxRoot: string;
  readonly providerId: string;
  readonly output: RunOutput;
  readonly traceEvents: readonly TraceEvent[];
  readonly runtimeLimits?: CodeWorkerChatRuntimeLimits;
  readonly error: string;
  readonly failure?: JsonObject;
  readonly interactiveResume?: CodeWorkerInteractiveSessionResumeContext;
  readonly profile?: OmegaTerminalWorkerProfile;
  readonly agentTaskResult?: Pick<
    AgentTaskResult,
    | "status"
    | "alphaParityReceipt"
    | "alphaParityExecutionAttestation"
    | "alphaParityOfficialGraderHandoff"
  >;
  readonly runtimeObservation?: TuiReleaseRuntimeObservation;
}

export function createCodeWorkerChatRunReceipt(input: CodeWorkerChatRunReceiptInput): JsonObject {
  return cleanJsonObject({
    protocol: OMEGA_CODE_WORKER_CHAT_RUN_PROTOCOL,
    action: "code-worker.chat",
    status: codeWorkerApprovalRefusals(input.traceEvents).length > 0 ? "completed_with_refusals" : "succeeded", ...codeWorkerRefusedField(input.traceEvents), // a refusal it went on past is never hidden behind "succeeded"
    createdAt: input.now,
    runId: input.output.id,
    traceId: input.output.traceId,
    sessionId: input.output.sessionId,
    agentId: input.output.agentId,
    providerId: input.providerId,
    sandboxRoot: input.sandboxRoot,
    originalTaskPreview: input.interactiveResume !== undefined ? preview(input.baseTask, 500) : undefined,
    taskPreview: preview(input.task, 500),
    content: input.output.content,
    outputTruncation: input.output.outputTruncation,
    toolResults: input.output.toolResults.map(summarizeCodeWorkerToolResult),
    learningItems: input.output.learningItems.length,
    memoriesWritten: input.output.memoriesWritten.length,
    traceEvents: input.traceEvents.length,
    ...(input.runtimeLimits !== undefined ? { runtimeLimits: codeWorkerRuntimeLimitsToJson(input.runtimeLimits) } : {}),
    usage: input.output.usage,
    ...(input.patchCapture !== undefined
      ? {
          patchCapture: cleanJsonObject({
            ...summarizeOmegaWorkerPatchCapture(input.patchCapture.capture),
            ...(input.patchCapture.record !== undefined ? { recordId: input.patchCapture.record.id, recordRef: input.patchCapture.recordRef } : {}),
            ...(input.patchCapture.patchOut !== undefined ? { patchOut: input.patchCapture.patchOut } : {})
          })
        }
      : {}),
    ...(input.mailboxBridge !== undefined
      ? {
          mailbox: cleanJsonObject({
            storePath: input.mailboxBridge.storePath,
            sessionId: input.mailboxBridge.session.id,
            taskDeliveryId: input.mailboxBridge.taskDelivery.id,
            resultDeliveryId: input.mailboxBridge.resultDelivery.id,
            deliveryRefs: input.mailboxBridge.deliveryRefs,
            supervisorTurns: input.mailboxBridge.supervisorTurns.length,
            unresolvedSupervisorTurns: input.mailboxBridge.supervisorTurns.filter((turn) => turn.unresolved).length
          })
        }
      : {}),
    ...(input.interactiveResume !== undefined
      ? {
          resumedInteractiveSession: cleanJsonObject({
            storePath: input.interactiveResume.storePath,
            recordId: input.interactiveResume.record.id,
            receiptId: input.interactiveResume.session.receiptId,
            sessionId: input.interactiveResume.session.sessionId,
            turns: input.interactiveResume.session.turns.length,
            status: input.interactiveResume.session.status
          })
        }
      : {}),
    ...(input.profile !== undefined
      ? {
          terminalWorkerProfile: summarizeOmegaTerminalWorkerProfile(input.profile),
          runtimeContract: input.profile.runtimeContract,
          adapterManifest: input.profile.adapterManifest
        }
      : {}),
    ...(input.agentTaskResult === undefined ? {} : parityEvidenceToJsonObject(input.agentTaskResult)),
    ...(input.runtimeObservation === undefined
      ? {}
      : { runtimeObservation: input.runtimeObservation as unknown as JsonObject }),
    ...(codeWorkerVerificationFromRun(input.output) !== undefined
      ? { verification: codeWorkerVerificationFromRun(input.output)! }
      : {}),
    metadata: {
      ...input.output.metadata,
      source: "omega-cli",
      surface: "code-worker-chat",
      noUiPrototype: true
    }
  });
}

/**
 * The run's OWN account of independent verification, lifted out of `RunOutput.metadata` onto the
 * receipt's top level.
 *
 * Core records a positive receipt for every configured verifier — `verified`, `abstained`,
 * `declined` — precisely so a reader cannot mistake "nothing was checked" for "checked and passed".
 * That distinction was being made in core and then dropped here: this surface rebuilt `metadata`
 * from scratch, so `run.json` carried no verification account at all and an abstained run was
 * indistinguishable from a verified one. Absent key still means exactly one thing: no verifier was
 * configured for this run.
 */
function codeWorkerVerificationFromRun(output: RunOutput): JsonObject | undefined {
  const receipt = output.metadata?.adversarialVerification;
  return typeof receipt === "object" && receipt !== null && !Array.isArray(receipt) ? receipt : undefined;
}

function codeWorkerRuntimeLimitsToJson(limits: CodeWorkerChatRuntimeLimits): JsonObject {
  return cleanJsonObject({
    ...(limits.maxTurns !== undefined ? { maxTurns: limits.maxTurns } : {}),
    unboundedTurns: limits.unboundedTurns,
    releaseGate: limits.releaseGate,
    providerOperationDeadline: limits.providerOperationDeadline,
    terminalToolTimeoutMs: limits.terminalToolTimeoutMs,
    progressWatchdog: limits.progressWatchdog,
    continuationCap: limits.continuationCap
  });
}

export function createCodeWorkerChatFailedRunReceipt(input: CodeWorkerChatFailedRunReceiptInput): JsonObject {
  return cleanJsonObject({
    protocol: OMEGA_CODE_WORKER_CHAT_RUN_PROTOCOL,
    action: "code-worker.chat",
    status: "failed",
    createdAt: input.now,
    runId: input.output.id,
    traceId: input.output.traceId,
    sessionId: input.output.sessionId,
    agentId: input.output.agentId,
    providerId: input.providerId,
    sandboxRoot: input.sandboxRoot,
    originalTaskPreview: input.interactiveResume !== undefined ? preview(input.baseTask, 500) : undefined,
    taskPreview: preview(input.task, 500),
    content: input.output.content,
    outputTruncation: input.output.outputTruncation,
    error: input.error,
    ...(input.failure !== undefined ? { failure: input.failure } : {}),
    ...codeWorkerRefusedField(input.traceEvents),
    toolResults: input.output.toolResults.map(summarizeCodeWorkerToolResult),
    learningItems: input.output.learningItems.length,
    memoriesWritten: input.output.memoriesWritten.length,
    traceEvents: input.traceEvents.length,
    ...(input.runtimeLimits !== undefined ? { runtimeLimits: codeWorkerRuntimeLimitsToJson(input.runtimeLimits) } : {}),
    usage: input.output.usage,
    ...(input.interactiveResume !== undefined
      ? {
          resumedInteractiveSession: cleanJsonObject({
            storePath: input.interactiveResume.storePath,
            recordId: input.interactiveResume.record.id,
            receiptId: input.interactiveResume.session.receiptId,
            sessionId: input.interactiveResume.session.sessionId,
            turns: input.interactiveResume.session.turns.length,
            status: input.interactiveResume.session.status
          })
        }
      : {}),
    ...(input.profile !== undefined
      ? {
          terminalWorkerProfile: summarizeOmegaTerminalWorkerProfile(input.profile),
          runtimeContract: input.profile.runtimeContract,
          adapterManifest: input.profile.adapterManifest
        }
      : {}),
    ...(input.agentTaskResult === undefined ? {} : parityEvidenceToJsonObject(input.agentTaskResult)),
    ...(input.runtimeObservation === undefined
      ? {}
      : { runtimeObservation: input.runtimeObservation as unknown as JsonObject }),
    ...(codeWorkerVerificationFromRun(input.output) !== undefined
      ? { verification: codeWorkerVerificationFromRun(input.output)! }
      : {}),
    metadata: {
      ...input.output.metadata,
      source: "omega-cli",
      surface: "code-worker-chat",
      noUiPrototype: true,
      failedBeforeCompletion: true
    }
  });
}

function parityEvidenceToJsonObject(
  taskResult: Pick<
    AgentTaskResult,
    | "status"
    | "alphaParityReceipt"
    | "alphaParityExecutionAttestation"
    | "alphaParityOfficialGraderHandoff"
  >
): Record<string, JsonObject> {
  if (taskResult.status !== "completed") {
    throw new Error("Code-worker parity archive requires a completed harness AgentTaskResult.");
  }
  const evidenceCount = [
    taskResult.alphaParityReceipt,
    taskResult.alphaParityExecutionAttestation,
    taskResult.alphaParityOfficialGraderHandoff,
  ].filter((value) => value !== undefined).length;
  if (evidenceCount !== 1) {
    throw new Error("Code-worker parity archive requires exactly one runtime-issued evidence object.");
  }
  if (taskResult.alphaParityReceipt !== undefined) {
    assertAlphaParityReceipt(taskResult.alphaParityReceipt);
    return {
      agentParity: JSON.parse(alphaParityReceiptToJson(taskResult.alphaParityReceipt)) as JsonObject,
    };
  }
  if (taskResult.alphaParityExecutionAttestation !== undefined) {
    assertAlphaParityExecutionAttestation(taskResult.alphaParityExecutionAttestation);
    return {
      agentExecutionAttestation: JSON.parse(
        alphaParityExecutionAttestationToJson(taskResult.alphaParityExecutionAttestation),
      ) as JsonObject,
    };
  }
  assertAlphaParityOfficialGraderHandoff(taskResult.alphaParityOfficialGraderHandoff);
  return {
    agentOfficialGraderHandoff: JSON.parse(
      alphaParityOfficialGraderHandoffToJson(taskResult.alphaParityOfficialGraderHandoff),
    ) as JsonObject,
  };
}

export function codeWorkerChatJsonResponse(input: CodeWorkerChatRunResponseInput): JsonObject {
  return cleanJsonObject({
    ...input.artifact,
    ...(input.outPath !== undefined ? { out: input.outPath } : {}),
    ...(input.traceOut !== undefined ? { traceOut: input.traceOut } : {}),
    ...(input.patchCapture !== undefined ? { patchCapture: omegaWorkerPatchCaptureToJson(input.patchCapture.capture) } : {}),
    ...(input.patchCapture?.patchOut !== undefined ? { patchOut: input.patchCapture.patchOut } : {}),
    ...(input.patchCapture?.record !== undefined ? { patchCaptureRecord: omegaDelegatedWorkArtifactRecordToJson(input.patchCapture.record) } : {}),
    ...(input.mailboxBridge !== undefined ? { mailbox: codeWorkerMailboxBridgeToJson(input.mailboxBridge) } : {}),
    ...(input.delegatedWorkRecord !== undefined ? { delegatedWorkRecord: omegaDelegatedWorkArtifactRecordToJson(input.delegatedWorkRecord) } : {}),
    ...(input.interactiveSessionRecord !== undefined ? { interactiveSessionRecord: omegaDelegatedWorkArtifactRecordToJson(input.interactiveSessionRecord) } : {})
  });
}

export function codeWorkerChatTextResponse(input: CodeWorkerChatRunResponseInput): string {
  return [
    `Omega code-worker chat: ${input.output.id}`,
    `Sandbox: ${input.sandboxRoot}`,
    `Tools: ${input.output.toolResults.length}`,
    `Trace: ${input.output.traceId}`,
    input.patchCapture !== undefined ? `Patch capture: ${input.patchCapture.capture.captureId} (${input.patchCapture.capture.summary})` : undefined,
    input.patchCapture?.record !== undefined ? `Patch capture record: ${input.patchCapture.record.id}` : undefined,
    input.mailboxBridge !== undefined ? `Mailbox session: ${input.mailboxBridge.session.id}` : undefined,
    input.delegatedWorkRecord !== undefined ? `Delegated work record: ${input.delegatedWorkRecord.id}` : undefined,
    input.interactiveSessionRecord !== undefined ? `Interactive session record: ${input.interactiveSessionRecord.id}` : undefined,
    codeWorkerRefusedLine(input.artifact),
    refutedVerificationLine(input.output),
    "",
    withOutputTruncationNotice(
      typeof input.output.content === "string" ? input.output.content : JSON.stringify(input.output.content),
      input.output
    )
  ].filter((line): line is string => line !== undefined).join("\n") + "\n";
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

/**
 * One call the run's approval handler refused and the run went on past, read from its `tool.approval.resolved` trace
 * events (lead ruling 120, Q2). Nobody can answer `omega code-worker` in any directory, so every refusal is listed.
 */
export interface CodeWorkerApprovalRefusal {
  readonly tool: string;
  readonly callId: string;
  readonly reason: string;
}

/** The refusals in `traceEvents`, in order. A stop ends the run before its approval resolves, so it is never one. */
export function codeWorkerApprovalRefusals(traceEvents: readonly TraceEvent[]): CodeWorkerApprovalRefusal[] {
  return traceEvents
    .filter((event) => event.kind === "tool.approval.resolved" && event.data.approved === false)
    .map((event) => ({
      tool: typeof event.data.toolName === "string" ? event.data.toolName : "unknown",
      callId: typeof event.data.callId === "string" ? event.data.callId : "",
      reason: typeof event.data.reason === "string" ? event.data.reason : "refused"
    }));
}

/** `{ refused }` for a receipt when the run refused a call, else `{}`. */
function codeWorkerRefusedField(traceEvents: readonly TraceEvent[]): { readonly refused?: JsonObject[] } {
  const refused = codeWorkerApprovalRefusals(traceEvents);
  return refused.length > 0 ? { refused: refused.map((refusal) => ({ ...refusal })) } : {};
}

/** The text response's line naming the refused calls, or `undefined` when there were none. */
function codeWorkerRefusedLine(artifact: JsonObject): string | undefined {
  const refused = Array.isArray(artifact.refused) ? artifact.refused : [];
  const tools = refused.map((entry) => (entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof entry.tool === "string" ? entry.tool : "unknown"));
  if (tools.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const tool of tools) counts.set(tool, (counts.get(tool) ?? 0) + 1);
  const named = [...counts].map(([tool, count]) => (count === 1 ? tool : `${tool} (${count} calls)`)).join(", ");
  return `Refused, and did not run: ${named}. Nobody can answer omega code-worker, so the run went on without them; each refusal's reason is in its tool result.`;
}

/**
 * The caveat of an answer the skeptic refuted and the run delivered (`exhaustion: "deliver_refuted"`, the code worker's
 * default, audit L06-M3): `Verification: refuted. An independent check could not confirm this: ...`.
 */
function refutedVerificationLine(output: CodeWorkerChatRunResponseInput["output"]): string | undefined {
  return refutedVerificationCaveat((output.metadata as Record<string, unknown> | undefined)?.["adversarialVerification"]);
}

/**
 * The same caveat, read from a verification receipt: the run's `metadata.adversarialVerification`, or the
 * `verification` field of the `--json` run receipt, which carries that receipt. `undefined` unless its status is
 * `refuted`. `omega code-worker repl` prints it above each turn whose answer was delivered refuted, whatever the
 * session flags, in its text output; its `--json` and `--jsonl` turns carry the answer without it.
 */
export function refutedVerificationCaveat(receipt: unknown): string | undefined {
  if (typeof receipt !== "object" || receipt === null) return undefined;
  const { status, claim } = receipt as { readonly status?: unknown; readonly claim?: unknown };
  return status === "refuted" ? `Verification: refuted. ${typeof claim === "string" ? claim : "An independent check could not confirm this answer."}` : undefined;
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
