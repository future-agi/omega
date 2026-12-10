import {
  agentMailboxDeliveryToJson,
  omegaDelegatedWorkArtifactRecordToJson,
  omegaInteractiveWorkerSessionEvalToJson,
  omegaInteractiveWorkerSessionToJson,
  type AgentMailboxDelivery,
  type AgentMailboxSnapshot,
  type CreateAgentMailboxDeliveryInput,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";

export interface CodeWorkerSupervisorAnswerDeliveryInput {
  readonly args: readonly string[];
  readonly sessionId: string;
  readonly beforeSnapshot: AgentMailboxSnapshot;
  readonly unresolvedAsk: OmegaInteractiveWorkerSession["turns"][number];
  readonly answerContent: string | JsonValue;
  readonly generatedAt: string;
}

export interface CodeWorkerSupervisorAnswerDeliveryPacket {
  readonly deliveryInput: CreateAgentMailboxDeliveryInput;
  readonly questionDeliveryRef: string;
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
}

export interface CodeWorkerSupervisorAnswerResponseInput {
  readonly baseDir: string;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly serverUrl?: string | undefined;
  readonly sessionId: string;
  readonly unresolvedAsk: OmegaInteractiveWorkerSession["turns"][number];
  readonly questionDeliveryRef: string;
  readonly answerDelivery: AgentMailboxDelivery;
  readonly answerDeliveryRef: string;
  readonly preAnswerSession: OmegaInteractiveWorkerSession;
  readonly refreshedSession: OmegaInteractiveWorkerSession;
  readonly evaluation: OmegaInteractiveWorkerSessionEval;
  readonly sessionRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly evalRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly next: JsonObject;
}

export function codeWorkerSupervisorAnswerDeliveryPacket(
  input: CodeWorkerSupervisorAnswerDeliveryInput
): CodeWorkerSupervisorAnswerDeliveryPacket {
  const questionDeliveryRef = `omega://agent-mailbox-deliveries/${input.unresolvedAsk.deliveryId}`;
  const artifactRefs = valuesAfter(input.args, "--artifact-ref");
  const evidenceRefs = uniqueText([questionDeliveryRef, ...valuesAfter(input.args, "--evidence-ref")]);
  const answerMetadata = cleanJsonObject({
    ...(jsonObjectArg(input.args, "--message-metadata-json") ?? jsonObjectArg(input.args, "--metadata-json") ?? {}),
    source: "omega-cli",
    surface: "code-worker-answer-supervisor-ask",
    workerTurnKind: "answer",
    stage: "manual_supervisor_answer",
    workerControlProtocol: "omega-worker-control-channel/v0",
    workerControlAnswerSource: valueAfter(input.args, "--answer-source") ?? "manual",
    workerQuestionDeliveryId: input.unresolvedAsk.deliveryId
  });
  return {
    questionDeliveryRef,
    evidenceRefs,
    artifactRefs,
    deliveryInput: {
      ...(valueAfter(input.args, "--answer-delivery-id") !== undefined ? { id: valueAfter(input.args, "--answer-delivery-id")! } : {}),
      sessionId: input.sessionId,
      status: "acknowledged",
      createdAt: input.generatedAt,
      updatedAt: input.generatedAt,
      parentDeliveryId: input.unresolvedAsk.deliveryId,
      ...(input.unresolvedAsk.threadId !== undefined ? { threadId: input.unresolvedAsk.threadId } : {}),
      requiresAck: true,
      message: {
        ...(input.beforeSnapshot.session.conversationId !== undefined ? { conversationId: input.beforeSnapshot.session.conversationId } : {}),
        ...(input.beforeSnapshot.session.taskId !== undefined ? { taskId: input.beforeSnapshot.session.taskId } : {}),
        from: input.unresolvedAsk.to,
        to: input.unresolvedAsk.from,
        intent: "response",
        content: input.answerContent,
        contentSummary: preview(typeof input.answerContent === "string" ? input.answerContent : safeJsonStringify(input.answerContent), 240),
        contextRefs: valuesAfter(input.args, "--context-ref"),
        memoryRefs: valuesAfter(input.args, "--memory-ref"),
        artifactRefs,
        traceRefs: valuesAfter(input.args, "--trace-ref"),
        timestamp: input.generatedAt,
        metadata: answerMetadata
      },
      acknowledgement: {
        status: "handled",
        by: input.unresolvedAsk.from,
        at: input.generatedAt,
        summary: `Code worker consumed manual supervisor answer for ${input.unresolvedAsk.deliveryId}.`,
        evidenceRefs,
        artifactRefs,
        metadata: cleanJsonObject({
          source: "omega-cli",
          surface: "code-worker-answer-supervisor-ask",
          workerControlProtocol: "omega-worker-control-channel/v0",
          workerControlAnswerSource: valueAfter(input.args, "--answer-source") ?? "manual",
          workerQuestionDeliveryId: input.unresolvedAsk.deliveryId
        })
      },
      evidenceRefs,
      metadata: cleanJsonObject({
        source: "omega-cli",
        surface: "code-worker-answer-supervisor-ask",
        direction: "main-to-worker",
        workerTurnKind: "answer",
        stage: "manual_supervisor_answer",
        workerControlProtocol: "omega-worker-control-channel/v0",
        workerControlAnswerSource: valueAfter(input.args, "--answer-source") ?? "manual",
        workerQuestionDeliveryId: input.unresolvedAsk.deliveryId
      })
    }
  };
}

export function codeWorkerSupervisorAnswerJsonResponse(input: CodeWorkerSupervisorAnswerResponseInput): JsonObject {
  return cleanJsonObject({
    protocol: "omega-code-worker-supervisor-answer-repair/v0",
    action: "code-worker.answer-supervisor-ask",
    transport: input.serverUrl !== undefined ? "server" : "file",
    ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
    baseDir: input.baseDir,
    storePath: input.serverUrl !== undefined ? `${input.serverUrl}/delegated-work-artifacts` : input.storePath,
    mailboxStorePath: input.serverUrl !== undefined ? `${input.serverUrl}/agent-mailboxes` : input.mailboxStorePath,
    sessionId: input.sessionId,
    questionDeliveryId: input.unresolvedAsk.deliveryId,
    questionDeliveryRef: input.questionDeliveryRef,
    answerDelivery: agentMailboxDeliveryToJson(input.answerDelivery),
    answerDeliveryRef: input.answerDeliveryRef,
    before: cleanJsonObject({
      unresolvedWorkerAsks: input.preAnswerSession.metrics.unresolvedWorkerAsks,
      turns: input.preAnswerSession.turns.length
    }),
    after: cleanJsonObject({
      status: input.refreshedSession.status,
      unresolvedWorkerAsks: input.refreshedSession.metrics.unresolvedWorkerAsks,
      turns: input.refreshedSession.turns.length
    }),
    interactiveSession: omegaInteractiveWorkerSessionToJson(input.refreshedSession),
    evaluation: omegaInteractiveWorkerSessionEvalToJson(input.evaluation),
    ...(input.sessionRecord !== undefined ? { sessionRecord: omegaDelegatedWorkArtifactRecordToJson(input.sessionRecord) } : {}),
    ...(input.evalRecord !== undefined ? { evalRecord: omegaDelegatedWorkArtifactRecordToJson(input.evalRecord) } : {}),
    next: input.next
  });
}

export function codeWorkerSupervisorAnswerTextResponse(input: CodeWorkerSupervisorAnswerResponseInput): string {
  return [
    "Code-worker supervisor ask answered.",
    `Session: ${input.sessionId}`,
    `Question delivery: ${input.unresolvedAsk.deliveryId}`,
    `Answer delivery: ${input.answerDelivery.id}`,
    `Unresolved asks: ${input.preAnswerSession.metrics.unresolvedWorkerAsks} -> ${input.refreshedSession.metrics.unresolvedWorkerAsks}`,
    input.sessionRecord !== undefined ? `Interactive session record: ${input.sessionRecord.id}` : "Interactive session record: not saved",
    input.evalRecord !== undefined ? `Eval record: ${input.evalRecord.id} (${input.evaluation.status})` : `Eval: ${input.evaluation.status} (not saved)`,
    `Next: omega code-worker continue --task ${shellQuote("Use the supervisor answer and finish the blocked worker request.")} --sandbox-root ${shellQuote(input.baseDir)}`
  ].join("\n") + "\n";
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && value.length > 0 && !value.startsWith("--") ? value : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const output: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] !== undefined && args[i + 1]!.length > 0 && !args[i + 1]!.startsWith("--")) {
      output.push(args[i + 1]!);
    }
  }
  return output;
}

function jsonObjectArg(args: readonly string[], flag: string): JsonObject | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`Expected ${flag} to be a JSON object.`);
  }
  return parsed;
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function shellQuote(value: string): string {
  return value.includes(" ") ? `"${value.replace(/"/g, "\\\"")}"` : value;
}

function uniqueText(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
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

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
