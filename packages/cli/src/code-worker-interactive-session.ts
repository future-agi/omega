import {
  FileAgentMailboxStore,
  compactOmegaInteractiveWorkerSession,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  isOmegaInteractiveWorkerSession,
  isOmegaInteractiveWorkerSessionEval,
  type AgentMailboxSession,
  type JsonObject,
  type JsonValue,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type OmegaDelegatedWorkArtifactStore,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import {
  getRemoteDelegatedWorkArtifactRecord,
  getRemoteAgentMailboxSnapshot,
  listRemoteDelegatedWorkArtifactRecords
} from "./omega-server-client.js";
import {
  codeWorkerServerAuthFromArgs,
  codeWorkerServerUrlFromArgs,
  saveRemoteDelegatedWorkArtifactRecord,
  type CodeWorkerServerAuth
} from "./code-worker-server-access.js";

export interface CodeWorkerInteractiveSessionIo {
  readonly env?: NodeJS.ProcessEnv;
}

export interface CodeWorkerInteractiveSessionMailboxBridge {
  readonly transport: "file" | "server";
  readonly storePath?: string;
  readonly serverUrl?: string;
  readonly session: AgentMailboxSession;
  readonly deliveryRefs: readonly string[];
}

export interface SaveCodeWorkerInteractiveSessionFromRunInput {
  readonly now: string;
  readonly output: {
    readonly id: string;
    readonly traceId: string;
  };
  readonly profile?: {
    readonly profileId: string;
  };
  readonly mailboxBridge?: CodeWorkerInteractiveSessionMailboxBridge;
  readonly delegatedWorkRecord?: OmegaDelegatedWorkArtifactRecord;
}

export interface CodeWorkerInteractiveSessionResumeContext {
  readonly storePath: string;
  readonly record: OmegaDelegatedWorkArtifactRecord;
  readonly session: OmegaInteractiveWorkerSession;
  readonly contextPrompt: string;
}

export type CodeWorkerInteractiveSessionRecordSaver = (
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) => Promise<OmegaDelegatedWorkArtifactRecord>;

export async function saveCodeWorkerInteractiveSessionFromRun(
  args: readonly string[],
  input: SaveCodeWorkerInteractiveSessionFromRunInput,
  io?: CodeWorkerInteractiveSessionIo
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  if (!shouldSaveCodeWorkerInteractiveSession(args)) {
    return undefined;
  }
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  const storePath = codeWorkerInteractiveSessionStorePath(args, { forSave: true });
  if (serverUrl === undefined && storePath === undefined) {
    throw new Error("--save-interactive-session requires --server, --interactive-session-store, or --store.");
  }
  if (input.mailboxBridge === undefined) {
    throw new Error("Saving a code-worker interactive session requires agent-mailbox evidence from --server or --mailbox-store.");
  }
  const snapshot = input.mailboxBridge.transport === "server" && input.mailboxBridge.serverUrl !== undefined
    ? await getRemoteAgentMailboxSnapshot(input.mailboxBridge.serverUrl, codeWorkerServerAuthFromArgs(args, io), input.mailboxBridge.session.id)
    : await new FileAgentMailboxStore(input.mailboxBridge.storePath!).snapshot(input.mailboxBridge.session.id);
  const delegatedWorkRecordRef = input.delegatedWorkRecord !== undefined
    ? `omega://delegated-work-artifact-records/${input.delegatedWorkRecord.id}`
    : undefined;
  const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
    ...(valueAfter(args, "--interactive-session-receipt-id") !== undefined ? { receiptId: valueAfter(args, "--interactive-session-receipt-id")! } : {}),
    createdAt: input.now,
    capturedAt: input.now,
    ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
    ...(valueAfter(args, "--work-item-id") !== undefined ? { workItemId: valueAfter(args, "--work-item-id")! } : {}),
    evidenceRefs: uniqueText([
      `omega://traces/${input.output.traceId}`,
      `omega://code-worker-runs/${input.output.id}`,
      ...(delegatedWorkRecordRef !== undefined ? [delegatedWorkRecordRef] : []),
      ...input.mailboxBridge.deliveryRefs,
      ...valuesAfter(args, "--interactive-session-evidence-ref")
    ]),
    artifactRefs: uniqueText([
      `omega://code-worker-runs/${input.output.id}`,
      ...(delegatedWorkRecordRef !== undefined ? [delegatedWorkRecordRef] : []),
      ...valuesAfter(args, "--interactive-session-artifact-ref")
    ]),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-chat-interactive-session",
      noUiPrototype: true,
      runId: input.output.id,
      traceId: input.output.traceId,
      mailboxSessionId: input.mailboxBridge.session.id,
      delegatedWorkRecordId: input.delegatedWorkRecord?.id,
      terminalWorkerProfileId: input.profile?.profileId
    })
  });
  const recordInput = {
    ...(valueAfter(args, "--interactive-session-record-id") !== undefined ? { id: valueAfter(args, "--interactive-session-record-id")! } : {}),
    artifact: session,
    source: valueAfter(args, "--interactive-session-source") ?? "omega-cli:code-worker-chat-interactive-session",
    tags: uniqueText(["code-worker", "interactive-worker-session", "no-ui-prototype", input.mailboxBridge.session.id, ...valuesAfter(args, "--interactive-session-tag")]),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-chat-interactive-session",
      runId: input.output.id,
      traceId: input.output.traceId,
      mailboxSessionId: input.mailboxBridge.session.id
    })
  };
  return serverUrl !== undefined
    ? saveRemoteDelegatedWorkArtifactRecord(serverUrl, codeWorkerServerAuthFromArgs(args, io), recordInput)
    : withDelegatedWorkArtifactStore(storePath!, (store) => store.save(recordInput));
}

export function codeWorkerManualSupervisorAnswerSessionRecordInput(input: {
  readonly args: readonly string[];
  readonly session: OmegaInteractiveWorkerSession;
  readonly sessionId: string;
  readonly answeredQuestionDeliveryId: string;
  readonly answerDeliveryId: string;
  readonly transport: "file" | "server";
  readonly serverUrl?: string | undefined;
}): OmegaDelegatedWorkArtifactRecordCreateInput {
  const recordId = valueAfter(input.args, "--interactive-session-record-id")
    ?? valueAfter(input.args, "--session-record-id")
    ?? valueAfter(input.args, "--record-id");
  return {
    ...(recordId !== undefined ? { id: recordId } : {}),
    artifact: input.session,
    source: valueAfter(input.args, "--interactive-session-source") ?? "omega-cli:code-worker-answer-supervisor-ask",
    tags: uniqueText([
      "code-worker",
      "interactive-worker-session",
      "manual-supervisor-answer",
      "no-ui-prototype",
      input.sessionId,
      ...valuesAfter(input.args, "--interactive-session-tag"),
      ...valuesAfter(input.args, "--tag")
    ]),
    metadata: cleanJsonObject({
      source: "omega-cli",
      surface: "code-worker-answer-supervisor-ask",
      sessionId: input.sessionId,
      mailboxSessionId: input.sessionId,
      answeredQuestionDeliveryId: input.answeredQuestionDeliveryId,
      answerDeliveryId: input.answerDeliveryId,
      transport: input.transport,
      ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {})
    })
  };
}

export async function maybeSaveCodeWorkerManualSupervisorAnswerSessionRecord(input: {
  readonly saveSessionRecord: boolean;
  readonly saveRecord: CodeWorkerInteractiveSessionRecordSaver;
  readonly args: readonly string[];
  readonly session: OmegaInteractiveWorkerSession;
  readonly sessionId: string;
  readonly answeredQuestionDeliveryId: string;
  readonly answerDeliveryId: string;
  readonly transport: "file" | "server";
  readonly serverUrl?: string | undefined;
}): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  return input.saveSessionRecord
    ? input.saveRecord(codeWorkerManualSupervisorAnswerSessionRecordInput({
        args: input.args,
        session: input.session,
        sessionId: input.sessionId,
        answeredQuestionDeliveryId: input.answeredQuestionDeliveryId,
        answerDeliveryId: input.answerDeliveryId,
        transport: input.transport,
        serverUrl: input.serverUrl
      }))
    : undefined;
}

export async function codeWorkerInteractiveSessionResumeContextFromArgs(
  args: readonly string[],
  baseTask: string,
  io?: CodeWorkerInteractiveSessionIo
): Promise<CodeWorkerInteractiveSessionResumeContext | undefined> {
  const resumeId = valueAfter(args, "--resume-interactive-session")
    ?? valueAfter(args, "--resume-worker-session")
    ?? valueAfter(args, "--resume-session-record");
  if (resumeId === undefined) {
    return undefined;
  }
  const serverUrl = codeWorkerServerUrlFromArgs(args);
  if (serverUrl !== undefined) {
    const sessionId = codeWorkerInteractiveSessionMailboxSessionIdFromArgs(args);
    if (sessionId === undefined) {
      throw new Error("--resume-interactive-session with --server requires --mailbox-session-id or --mailbox-id.");
    }
    const auth = codeWorkerServerAuthFromArgs(args, io);
    const record = resumeId === "latest"
      ? await latestRemoteCodeWorkerInteractiveSessionRecord(serverUrl, auth, sessionId)
      : await getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, resumeId);
    if (record === undefined) {
      throw new Error(`Hosted code-worker interactive session record not found: ${resumeId}`);
    }
    if (!isOmegaInteractiveWorkerSession(record.artifact)) {
      throw new Error(`Hosted delegated-work record is not an interactive worker session: ${record.id}`);
    }
    const session = record.artifact;
    return {
      storePath: `${serverUrl}/delegated-work-artifacts`,
      record,
      session,
      contextPrompt: codeWorkerInteractiveSessionContextPrompt(args, session, baseTask)
    };
  }
  const storePath = codeWorkerInteractiveSessionStorePath(args, { forSave: false });
  if (storePath === undefined) {
    throw new Error("--resume-interactive-session requires --interactive-session-store or --store.");
  }
  const record = await withDelegatedWorkArtifactStore(storePath, (store) => resumeId === "latest"
    ? latestCodeWorkerInteractiveSessionRecord(store)
    : store.get(resumeId));
  if (record === undefined) {
    throw new Error(`Code-worker interactive session record not found: ${resumeId}`);
  }
  if (!isOmegaInteractiveWorkerSession(record.artifact)) {
    throw new Error(`Delegated-work record is not an interactive worker session: ${record.id}`);
  }
  const session = record.artifact;
  return {
    storePath,
    record,
    session,
    contextPrompt: codeWorkerInteractiveSessionContextPrompt(args, session, baseTask)
  };
}

export async function latestCodeWorkerInteractiveSessionRecord(
  store: OmegaDelegatedWorkArtifactStore
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  return (await listCodeWorkerInteractiveSessionRecords(store))[0];
}

export async function listCodeWorkerInteractiveSessionRecords(
  store: OmegaDelegatedWorkArtifactStore
): Promise<OmegaDelegatedWorkArtifactRecord[]> {
  return (await store.list({ kind: "interactive_worker_session" }))
    .filter((record) => isOmegaInteractiveWorkerSession(record.artifact))
    .sort((left, right) => {
      const leftSession = left.artifact as OmegaInteractiveWorkerSession;
      const rightSession = right.artifact as OmegaInteractiveWorkerSession;
      if (leftSession.capturedAt !== rightSession.capturedAt) {
        return rightSession.capturedAt.localeCompare(leftSession.capturedAt);
      }
      return right.createdAt.localeCompare(left.createdAt);
    });
}

export async function latestRemoteCodeWorkerInteractiveSessionRecord(
  serverUrl: string,
  auth: CodeWorkerServerAuth,
  sessionId: string
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  return (await listRemoteCodeWorkerInteractiveSessionRecords(serverUrl, auth, sessionId))[0];
}

export async function listRemoteCodeWorkerInteractiveSessionRecords(
  serverUrl: string,
  auth: CodeWorkerServerAuth,
  sessionId: string
): Promise<OmegaDelegatedWorkArtifactRecord[]> {
  return (await listRemoteDelegatedWorkArtifactRecords(serverUrl, auth, {
    kind: "interactive_worker_session",
    sessionId,
    limit: 100
  }))
    .filter((record) => isOmegaInteractiveWorkerSession(record.artifact))
    .sort((left, right) => {
      const leftSession = left.artifact as OmegaInteractiveWorkerSession;
      const rightSession = right.artifact as OmegaInteractiveWorkerSession;
      if (leftSession.capturedAt !== rightSession.capturedAt) {
        return rightSession.capturedAt.localeCompare(leftSession.capturedAt);
      }
      return right.createdAt.localeCompare(left.createdAt);
    });
}

export async function latestCodeWorkerInteractiveSessionEvalRecord(
  store: OmegaDelegatedWorkArtifactStore,
  sessionRecord: OmegaDelegatedWorkArtifactRecord | undefined
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  const session = sessionRecord?.artifact;
  const records = await store.list({ kind: "interactive_worker_session_eval" });
  return records
    .filter((record) => isOmegaInteractiveWorkerSessionEval(record.artifact))
    .filter((record) => {
      if (!isOmegaInteractiveWorkerSession(session)) {
        return true;
      }
      const evalReceipt = record.artifact as OmegaInteractiveWorkerSessionEval;
      return evalReceipt.interactiveSessionRecordId === sessionRecord?.id
        || evalReceipt.receiptId === session.receiptId
        || evalReceipt.sessionId === session.sessionId;
    })
    .sort((left, right) => {
      const leftEval = left.artifact as OmegaInteractiveWorkerSessionEval;
      const rightEval = right.artifact as OmegaInteractiveWorkerSessionEval;
      if (leftEval.evaluatedAt !== rightEval.evaluatedAt) {
        return rightEval.evaluatedAt.localeCompare(leftEval.evaluatedAt);
      }
      return right.createdAt.localeCompare(left.createdAt);
    })[0];
}

export async function latestRemoteCodeWorkerInteractiveSessionEvalRecord(
  serverUrl: string,
  auth: CodeWorkerServerAuth,
  sessionRecord: OmegaDelegatedWorkArtifactRecord | undefined,
  sessionId: string
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  const session = sessionRecord?.artifact;
  const records = await listRemoteDelegatedWorkArtifactRecords(serverUrl, auth, {
    kind: "interactive_worker_session_eval",
    sessionId: isOmegaInteractiveWorkerSession(session) ? session.sessionId : sessionId,
    limit: 100
  });
  return records
    .filter((record) => isOmegaInteractiveWorkerSessionEval(record.artifact))
    .filter((record) => {
      if (!isOmegaInteractiveWorkerSession(session)) {
        return true;
      }
      const evalReceipt = record.artifact as OmegaInteractiveWorkerSessionEval;
      return evalReceipt.interactiveSessionRecordId === sessionRecord?.id
        || evalReceipt.receiptId === session.receiptId
        || evalReceipt.sessionId === session.sessionId;
    })
    .sort((left, right) => {
      const leftEval = left.artifact as OmegaInteractiveWorkerSessionEval;
      const rightEval = right.artifact as OmegaInteractiveWorkerSessionEval;
      if (leftEval.evaluatedAt !== rightEval.evaluatedAt) {
        return rightEval.evaluatedAt.localeCompare(leftEval.evaluatedAt);
      }
      return right.createdAt.localeCompare(left.createdAt);
    })[0];
}

export async function codeWorkerHasPriorInteractiveSession(storePath: string): Promise<boolean> {
  const records = await withDelegatedWorkArtifactStore(storePath, (store) => store.list({ kind: "interactive_worker_session" }));
  return records.some((record) => isOmegaInteractiveWorkerSession(record.artifact));
}

export function shouldSaveCodeWorkerInteractiveSession(args: readonly string[]): boolean {
  if (hasFlag(args, "--no-save-interactive-session") || hasFlag(args, "--no-save-worker-session")) {
    return false;
  }
  if (hasFlag(args, "--save-interactive-session") || hasFlag(args, "--save-worker-session")) {
    return true;
  }
  if (valueAfter(args, "--interactive-session-record-id") !== undefined || valueAfter(args, "--interactive-session-receipt-id") !== undefined) {
    return true;
  }
  const hasLocalMailboxEvidence = valueAfter(args, "--mailbox-store") !== undefined
    || valueAfter(args, "--agent-mailbox-store") !== undefined;
  const hasHostedMailboxEvidence = codeWorkerServerUrlFromArgs(args) !== undefined
    && hasAnyValueFlag(args, ["--mailbox-session-id", "--mailbox-id"]);
  return (codeWorkerInteractiveSessionStorePath(args, { forSave: false }) !== undefined && hasLocalMailboxEvidence)
    || hasHostedMailboxEvidence;
}

export function codeWorkerInteractiveSessionStorePath(
  args: readonly string[],
  options: { readonly forSave: boolean }
): string | undefined {
  return valueAfter(args, "--interactive-session-store")
    ?? valueAfter(args, "--worker-session-store")
    ?? (options.forSave || hasFlag(args, "--resume-interactive-session") || hasFlag(args, "--resume-worker-session") || hasFlag(args, "--resume-session-record")
      ? valueAfter(args, "--store") ?? valueAfter(args, "--delegated-work-store")
      : undefined);
}

function codeWorkerInteractiveSessionContextPrompt(
  args: readonly string[],
  session: OmegaInteractiveWorkerSession,
  baseTask: string
): string {
  const keepRecent = Math.max(0, Math.floor(numberArg(args, "--interactive-context-turns") ?? 8));
  const maxSummaryBytes = Math.max(200, Math.floor(numberArg(args, "--interactive-context-turn-max-chars") ?? 1200));
  const maxChars = Math.max(1000, Math.floor(numberArg(args, "--interactive-context-max-chars") ?? 8000));
  const compaction = compactOmegaInteractiveWorkerSession(session, {
    keepRecent,
    maxSummaryBytes,
    metadata: {
      source: "omega-cli",
      surface: "code-worker-chat-resume"
    }
  });
  const rollup = compaction.rollup;
  const rollupLines = rollup === undefined
    ? ["Compacted earlier turns: none"]
    : [
        `Compacted earlier turns: ${compaction.compactedTurnCount} (${rollup.fromSequence}-${rollup.toSequence})`,
        `Earlier turn kinds: ${formatCountRecord(rollup.byKind)}`,
        `Earlier statuses: ${formatCountRecord(rollup.byStatus)}`,
        rollup.keyEvents.length > 0
          ? `Key earlier events: ${rollup.keyEvents.map((event) => `#${event.sequence} ${event.reason} ${preview(event.contentSummary, 180).replace(/\s+/g, " ").trim()}`).join(" | ")}`
          : "Key earlier events: none"
      ];
  const recentLines = compaction.retained.length === 0
    ? ["Recent turns: none"]
    : [
        "Recent turns:",
        ...compaction.retained.map((turn) => [
          `#${turn.sequence}`,
          turn.direction,
          turn.kind,
          turn.status,
          `${turn.intent}:`,
          turn.contentSummary.replace(/\s+/g, " ").trim()
        ].join(" "))
      ];
  return preview([
    "You are resuming an Omega no-UI code-worker terminal session.",
    "Use the prior session context as memory. The current task at the bottom is the work to do now.",
    "",
    `Previous interactive session receipt: ${session.receiptId}`,
    `Previous session id: ${session.sessionId}`,
    `Previous status: ${session.status}`,
    `Previous objective: ${session.objective}`,
    `Previous summary: ${session.summary}`,
    `Previous metrics: turns=${session.metrics.turns}, questions=${session.metrics.workerQuestions}, results=${session.metrics.workerResults}, evidenceCoverage=${session.metrics.evidenceCoverageRate}`,
    "",
    ...rollupLines,
    "",
    ...recentLines,
    "",
    "Current task:",
    baseTask
  ].join("\n"), maxChars);
}

function codeWorkerInteractiveSessionMailboxSessionIdFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--mailbox-session-id")
    ?? valueAfter(args, "--mailbox-id")
    ?? valueAfter(args, "--continuity-session-id");
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== flag) {
      continue;
    }
    const value = args[index + 1];
    if (value !== undefined && !value.startsWith("--")) {
      values.push(value);
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function hasAnyValueFlag(args: readonly string[], flags: readonly string[]): boolean {
  return flags.some((flag) => valueAfter(args, flag) !== undefined);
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

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function formatCountRecord(value: Record<string, number>): string {
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  return entries.length === 0 ? "none" : entries.map(([key, count]) => `${key}=${count}`).join(", ");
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

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
