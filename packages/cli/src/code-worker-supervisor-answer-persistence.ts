import {
  evaluateOmegaInteractiveWorkerSession,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import {
  maybeSaveCodeWorkerManualSupervisorAnswerSessionRecord
} from "./code-worker-interactive-session.js";
import {
  maybeSaveCodeWorkerEvalRecord
} from "./code-worker-eval-persistence.js";
import {
  saveRemoteDelegatedWorkArtifactRecord,
  type CodeWorkerServerAuth
} from "./code-worker-server-access.js";

export interface SaveCodeWorkerSupervisorAnswerEvidenceInput {
  readonly args: readonly string[];
  readonly storePath: string;
  readonly serverUrl?: string | undefined;
  readonly auth?: CodeWorkerServerAuth | undefined;
  readonly session: OmegaInteractiveWorkerSession;
  readonly sessionId: string;
  readonly answeredQuestionDeliveryId: string;
  readonly answerDeliveryId: string;
  readonly generatedAt: string;
  readonly questionDeliveryRef: string;
  readonly answerDeliveryRef: string;
}

export interface SaveCodeWorkerSupervisorAnswerEvidenceResult {
  readonly sessionRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
  readonly evaluation: OmegaInteractiveWorkerSessionEval;
  readonly evalRecord?: OmegaDelegatedWorkArtifactRecord | undefined;
}

type SupervisorAnswerRecordSaver = (
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) => Promise<OmegaDelegatedWorkArtifactRecord>;

export async function saveCodeWorkerSupervisorAnswerEvidence(
  input: SaveCodeWorkerSupervisorAnswerEvidenceInput
): Promise<SaveCodeWorkerSupervisorAnswerEvidenceResult> {
  const saveRecord = codeWorkerSupervisorAnswerRecordSaver(input);
  const transport = input.serverUrl !== undefined ? "server" : "file";
  const sessionRecord = await maybeSaveCodeWorkerManualSupervisorAnswerSessionRecord({
    saveSessionRecord: shouldSaveSupervisorAnswerSessionRecord(input.args),
    saveRecord,
    args: input.args,
    session: input.session,
    sessionId: input.sessionId,
    answeredQuestionDeliveryId: input.answeredQuestionDeliveryId,
    answerDeliveryId: input.answerDeliveryId,
    transport,
    serverUrl: input.serverUrl
  });
  const evaluation = evaluateOmegaInteractiveWorkerSession(input.session, cleanJsonObject({
    ...(valueAfter(input.args, "--eval-id") !== undefined ? { evalId: valueAfter(input.args, "--eval-id")! } : {}),
    ...(valueAfter(input.args, "--evaluated-at") !== undefined ? { evaluatedAt: valueAfter(input.args, "--evaluated-at")! } : { evaluatedAt: input.generatedAt }),
    ...(sessionRecord !== undefined
      ? {
          interactiveSessionRecordId: sessionRecord.id,
          interactiveSessionRecordRef: `omega://delegated-work-artifact-records/${sessionRecord.id}`
        }
      : {}),
    ...(numberArg(input.args, "--minimum-score") !== undefined ? { minimumScore: numberArg(input.args, "--minimum-score")! } : {}),
    evidenceRefs: uniqueText([
      input.questionDeliveryRef,
      input.answerDeliveryRef,
      ...valuesAfter(input.args, "--evidence-ref")
    ]),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-answer-supervisor-ask",
      noUiPrototype: true,
      sessionId: input.sessionId,
      answeredQuestionDeliveryId: input.answeredQuestionDeliveryId,
      answerDeliveryId: input.answerDeliveryId
    })
  }) as Parameters<typeof evaluateOmegaInteractiveWorkerSession>[1]);
  const evalRecord = sessionRecord !== undefined
    ? await maybeSaveCodeWorkerEvalRecord({
        saveEvalRecord: shouldSaveSupervisorAnswerEvalRecord(input.args),
        saveRecord,
        args: input.args,
        record: sessionRecord,
        session: input.session,
        evaluation
      })
    : undefined;
  return cleanJsonObject({
    ...(sessionRecord !== undefined ? { sessionRecord } : {}),
    evaluation,
    ...(evalRecord !== undefined ? { evalRecord } : {})
  }) as unknown as SaveCodeWorkerSupervisorAnswerEvidenceResult;
}

export function shouldSaveSupervisorAnswerSessionRecord(args: readonly string[]): boolean {
  return !hasFlag(args, "--no-save-interactive-session") && !hasFlag(args, "--no-save-worker-session");
}

export function shouldSaveSupervisorAnswerEvalRecord(args: readonly string[]): boolean {
  return !hasFlag(args, "--no-save-eval") && !hasFlag(args, "--no-eval") && !hasFlag(args, "--dry-run");
}

function codeWorkerSupervisorAnswerRecordSaver(
  input: Pick<SaveCodeWorkerSupervisorAnswerEvidenceInput, "storePath" | "serverUrl" | "auth">
): SupervisorAnswerRecordSaver {
  if (input.serverUrl !== undefined) {
    if (input.auth === undefined) {
      throw new Error("Hosted code-worker supervisor-answer persistence requires server auth.");
    }
    return (recordInput) => saveRemoteDelegatedWorkArtifactRecord(input.serverUrl!, input.auth!, recordInput);
  }
  return (recordInput) => withDelegatedWorkArtifactStore(input.storePath, (store) => store.save(recordInput));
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

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function numberArg(args: readonly string[], flag: string): number | undefined {
  const raw = valueAfter(args, flag);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected numeric value for ${flag} (the value given is not shown).`);
  }
  return parsed;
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
