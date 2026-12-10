import {
  type AgentMailboxSnapshot,
  type JsonObject,
  type JsonValue,
  type OmegaInteractiveWorkerSession
} from "@omega/core";
import { codeWorkerContinuitySourceCommandArgs } from "./code-worker-continuity.js";
import { codeWorkerPatchIntegrationNextCommands } from "./code-worker-prototype-readiness-next-commands.js";

export interface CodeWorkerBriefNextCommandsInput {
  readonly baseDir: string;
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly sessionId: string;
  readonly providerArgs?: string;
  readonly serverUrl?: string | undefined;
  readonly serverApiKeyEnv?: string | undefined;
  readonly latestSession?: OmegaInteractiveWorkerSession | undefined;
  readonly mailbox?: AgentMailboxSnapshot | undefined;
}

export function codeWorkerBriefNextCommands(input: CodeWorkerBriefNextCommandsInput): JsonObject {
  const base = `--sandbox-root ${shellQuote(input.baseDir)}`;
  const provider = prefixedCommandArgs(input.providerArgs ?? "");
  const store = `--store ${shellQuote(input.storePath)}`;
  const mailbox = `--mailbox-store ${shellQuote(input.mailboxStorePath)} --mailbox-session-id ${shellQuote(input.sessionId)}`;
  const transport = codeWorkerContinuitySourceCommandArgs({
    serverUrl: input.serverUrl,
    serverApiKeyEnv: input.serverApiKeyEnv,
    sessionId: input.sessionId,
    storePath: input.storePath,
    mailboxStorePath: input.mailboxStorePath
  });
  const daemonCommand = input.serverUrl !== undefined
    ? `omega code-worker daemon ${shellQuote(input.sessionId)} --server ${shellQuote(input.serverUrl)}${input.serverApiKeyEnv !== undefined ? ` --server-api-key-env ${shellQuote(input.serverApiKeyEnv)}` : ""}`
    : `omega code-worker daemon ${shellQuote(input.sessionId)} --mailbox-store ${shellQuote(input.mailboxStorePath)} ${store}`;
  const explicitChatCommand = input.serverUrl !== undefined
    ? `omega code-worker chat --task "..." ${base}${provider}${transport} --save-interactive-session`
    : `omega code-worker chat --task "..." ${base}${provider} ${store} ${mailbox} --save-interactive-session`;
  const patchIntegrationCommands = codeWorkerPatchIntegrationNextCommands({
    baseDir: input.baseDir,
    storePath: input.storePath,
    mailboxStorePath: input.mailboxStorePath,
    sessionId: input.sessionId,
    ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
    ...(input.serverApiKeyEnv !== undefined ? { serverApiKeyEnv: input.serverApiKeyEnv } : {}),
    ...(input.providerArgs !== undefined ? { providerArgs: input.providerArgs } : {})
  });
  const supervisorAnswerCommands = codeWorkerSupervisorAnswerNextCommands(input);
  return {
    continueCommand: `omega code-worker continue --task "..." ${base}${transport}${provider}`,
    freshCommand: `omega code-worker continue --fresh --task "..." ${base}${transport}${provider}`,
    evalCommand: `omega code-worker eval latest ${base}${transport} --check`,
    statusCommand: `omega code-worker status ${base}${transport}`,
    statusCheckCommand: `omega code-worker status ${base}${transport} --check --json`,
    briefCommand: `omega code-worker brief ${base}${transport} --json`,
    daemonCommand,
    explicitChatCommand,
    ...(supervisorAnswerCommands ?? {}),
    ...patchIntegrationCommands
  };
}

export function codeWorkerSupervisorAnswerNextCommands(input: CodeWorkerBriefNextCommandsInput): JsonObject | undefined {
  const unresolvedAsk = codeWorkerFirstUnresolvedSupervisorAsk(input.latestSession);
  if (unresolvedAsk === undefined) {
    return undefined;
  }
  const questionDeliveryRef = `omega://agent-mailbox-deliveries/${unresolvedAsk.deliveryId}`;
  const answerCommand = `omega code-worker answer-supervisor-ask ${shellQuote(input.sessionId)} --answer ${shellQuote("...")} --question-delivery-id ${shellQuote(unresolvedAsk.deliveryId)} --sandbox-root ${shellQuote(input.baseDir)}${codeWorkerContinuitySourceCommandArgs({
    serverUrl: input.serverUrl,
    serverApiKeyEnv: input.serverApiKeyEnv,
    sessionId: input.sessionId,
    storePath: input.storePath,
    mailboxStorePath: input.mailboxStorePath
  })} --json`;
  const continueCommand = `omega code-worker continue --task ${shellQuote("Use the supervisor answer and finish the blocked worker request.")} --sandbox-root ${shellQuote(input.baseDir)}${codeWorkerContinuitySourceCommandArgs({
    serverUrl: input.serverUrl,
    serverApiKeyEnv: input.serverApiKeyEnv,
    sessionId: input.sessionId,
    storePath: input.storePath,
    mailboxStorePath: input.mailboxStorePath
  })}${prefixedCommandArgs(input.providerArgs ?? "")}`;
  return cleanJsonObject({
    answerUnresolvedWorkerAskCommand: answerCommand,
    continueAfterSupervisorAnswerCommand: continueCommand,
    unresolvedWorkerAskDeliveryId: unresolvedAsk.deliveryId,
    unresolvedWorkerAskDeliveryRef: questionDeliveryRef,
    unresolvedWorkerAskSummary: preview(unresolvedAsk.contentSummary, 240),
    unresolvedWorkerAskCount: input.latestSession?.metrics.unresolvedWorkerAsks ?? 0,
    mailboxDeliveryCount: input.mailbox?.summary.deliveryCount
  });
}

export function codeWorkerFirstUnresolvedSupervisorAsk(
  session: OmegaInteractiveWorkerSession | undefined
): OmegaInteractiveWorkerSession["turns"][number] | undefined {
  return codeWorkerUnresolvedSupervisorAsks(session)[0];
}

export function codeWorkerSelectedUnresolvedSupervisorAsk(
  session: OmegaInteractiveWorkerSession | undefined,
  args: readonly string[]
): OmegaInteractiveWorkerSession["turns"][number] | undefined {
  const unresolved = codeWorkerUnresolvedSupervisorAsks(session);
  const requestedDeliveryId = valueAfter(args, "--question-delivery-id")
    ?? valueAfter(args, "--worker-question-delivery-id")
    ?? valueAfter(args, "--delivery-id");
  if (requestedDeliveryId === undefined) {
    return unresolved[0];
  }
  return unresolved.find((turn) => turn.deliveryId === requestedDeliveryId);
}

export function codeWorkerUnresolvedSupervisorAsks(
  session: OmegaInteractiveWorkerSession | undefined
): OmegaInteractiveWorkerSession["turns"] {
  if (session === undefined) {
    return [];
  }
  const questions = session.turns.filter((turn) => turn.direction === "worker_to_supervisor" && turn.kind === "question");
  return questions.filter((question) => !session.turns.some((candidate) =>
    candidate.sequence > question.sequence &&
    candidate.direction === "supervisor_to_worker" &&
    (candidate.kind === "answer" || candidate.kind === "control" || candidate.kind === "review" || candidate.kind === "delegation") &&
    (question.threadId === undefined || candidate.threadId === question.threadId)
  ));
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function prefixedCommandArgs(args: string): string {
  return args.length > 0 ? ` ${args}` : "";
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${cutForDisplay(value, maxChars)}\n[omega truncated ${value.length - maxChars} chars]`;
}

function shellQuote(value: string): string {
  return value.includes(" ") ? `"${value.replace(/"/g, "\\\"")}"` : value;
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
