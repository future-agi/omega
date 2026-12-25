import type { AgentMailboxDelivery } from "@omega/core";
import { forwardedText } from "./cli-arg-forwarding.js";

export interface MailboxDeliveryContextInput {
  readonly deliveries: readonly AgentMailboxDelivery[];
  readonly maxDeliveries: number;
  readonly maxChars: number;
}

export type CodeWorkerMailboxRunPlanningTransport =
  | { readonly kind: "file"; readonly mailboxStorePath: string }
  | { readonly kind: "server"; readonly serverUrl: string };

export interface CodeWorkerMailboxRunChatArgsInput {
  readonly transport: CodeWorkerMailboxRunPlanningTransport;
  readonly sessionId: string;
  readonly sourceDeliveryId: string;
  readonly now: string;
  readonly workerId?: string;
  readonly workItemId?: string;
  readonly evidenceRefs?: readonly string[];
}

export function codeWorkerMailboxSessionIdFromArgs(args: readonly string[]): string {
  const direct = valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--mailbox-id") ?? valueAfter(args, "--session-id") ?? valueAfter(args, "--id");
  if (direct !== undefined) {
    return direct;
  }
  const positional = firstPositional(args, CODE_WORKER_MAILBOX_RUN_VALUE_FLAGS);
  if (positional === undefined) {
    throw new Error("omega code-worker mailbox-run requires a mailbox session id.");
  }
  return positional;
}

export function mailboxDeliveryContentToTask(delivery: AgentMailboxDelivery, context?: MailboxDeliveryContextInput): string {
  const content = delivery.message.content;
  const currentTask = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  if (context === undefined) {
    return currentTask;
  }
  const contextLines = context.deliveries
    .filter((candidate) => candidate.sessionId === delivery.sessionId && candidate.sequence < delivery.sequence)
    .slice(-context.maxDeliveries)
    .map(mailboxDeliveryContextLine);
  const contextBlock = contextLines.length > 0
    ? contextLines.join("\n")
    : "(no earlier mailbox deliveries in the selected context window)";
  return preview([
    "You are handling the current mailbox delivery inside an ongoing Omega code-worker session.",
    "Use the recent mailbox context as background only. The current delivery remains the task to complete.",
    "",
    "Recent mailbox context:",
    contextBlock,
    "",
    `Current mailbox delivery ${delivery.id}:`,
    currentTask
  ].join("\n"), context.maxChars);
}

export function assertCodeWorkerMailboxRunBatchSafeArgs(
  args: readonly string[],
  input: { readonly maxDeliveries: number; readonly watch: boolean }
): void {
  if (input.maxDeliveries <= 1 && !input.watch) {
    return;
  }
  const fixedFlag = CODE_WORKER_MAILBOX_RUN_BATCH_FIXED_VALUE_FLAGS.find((flag) => valueAfter(args, flag) !== undefined);
  if (fixedFlag !== undefined) {
    throw new Error(`${fixedFlag} is single-run output identity. Omit it for --watch/--max-deliveries batch runs so each claimed delivery can produce distinct evidence.`);
  }
}

/** The options of the chat that runs one claimed message. The message's text is handed to the chat beside them. */
export function codeWorkerMailboxRunChatArgs(
  args: readonly string[],
  input: CodeWorkerMailboxRunChatArgsInput
): string[] {
  const forwarded = stripCodeWorkerMailboxRunArgs(args);
  const chatArgs = [
    ...forwarded,
    "--mailbox-session-id",
    input.sessionId,
    ...forwardedText("--mailbox-parent-delivery-id", input.sourceDeliveryId),
    "--evidence-ref",
    `omega://agent-mailbox-deliveries/${input.sourceDeliveryId}`,
    "--created-at",
    input.now,
    "--json"
  ];
  if (input.transport.kind === "server") {
    chatArgs.push("--server", input.transport.serverUrl);
    const serverApiKeyEnv = valueAfter(args, "--server-api-key-env");
    if (serverApiKeyEnv !== undefined) {
      chatArgs.push("--server-api-key-env", serverApiKeyEnv);
    }
  } else {
    chatArgs.push("--mailbox-store", input.transport.mailboxStorePath);
  }
  chatArgs.push(
    ...forwardedText("--worker", input.workerId),
    ...forwardedText("--work-item-id", input.workItemId),
    ...(input.evidenceRefs ?? []).flatMap((evidenceRef) => forwardedText("--evidence-ref", evidenceRef))
  );
  return chatArgs;
}

export function stripCodeWorkerMailboxRunArgs(args: readonly string[]): string[] {
  const output: string[] = [];
  const hasDirectSessionId = valueAfter(args, "--mailbox-session-id") !== undefined
    || valueAfter(args, "--mailbox-id") !== undefined
    || valueAfter(args, "--session-id") !== undefined
    || valueAfter(args, "--id") !== undefined;
  let droppedPositional = hasDirectSessionId;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (CODE_WORKER_MAILBOX_RUN_VALUE_FLAGS.includes(value as never)) {
      index += 1;
      continue;
    }
    if (CODE_WORKER_MAILBOX_RUN_BARE_FLAGS.includes(value as never)) {
      continue;
    }
    if (CODE_WORKER_MAILBOX_RUN_CHILD_CHAT_VALUE_FLAGS.includes(value as never)) {
      const childValue = args[index + 1];
      if (childValue === undefined) {
        throw new Error(`Missing value for ${value}`);
      }
      output.push(value, childValue);
      index += 1;
      continue;
    }
    if (!droppedPositional && !value.startsWith("--")) {
      droppedPositional = true;
      continue;
    }
    output.push(value);
  }
  return output;
}

function mailboxDeliveryContextLine(delivery: AgentMailboxDelivery): string {
  const content = typeof delivery.message.content === "string"
    ? delivery.message.content
    : JSON.stringify(delivery.message.content);
  return [
    `[${delivery.sequence}]`,
    delivery.status,
    delivery.message.intent,
    `${delivery.message.from.id} -> ${delivery.message.to.id}:`,
    preview(content, 240).replace(/\s+/g, " ").trim()
  ].join(" ");
}

const CODE_WORKER_MAILBOX_RUN_VALUE_FLAGS = [
  "--server",
  "--server-api-key-env",
  "--mailbox-store",
  "--agent-mailbox-store",
  "--mailbox-session-id",
  "--mailbox-id",
  "--session-id",
  "--id",
  "--to",
  "--to-id",
  "--to-kind",
  "--worker",
  "--worker-id",
  "--worker-kind",
  "--worker-name",
  "--claimer",
  "--claimer-id",
  "--claimer-kind",
  "--lease-ms",
  "--now",
  "--created-at",
  "--thread-id",
  "--ack-summary",
  "--max-deliveries",
  "--poll-ms",
  "--max-idle-polls",
  "--idle-timeout-ms",
  "--context-deliveries",
  "--context-max-chars",
  "--recovery-stale-after-ms",
  "--recovery-session-limit",
  "--recovery-at",
  "--recovery-now",
  "--recovery-plan-id",
  "--recovery-record-id",
  "--recovery-record-source",
  "--recovery-record-tag",
  "--task",
  "--input",
  "--prompt",
  "--task-file",
  "--input-file",
  "--prompt-file"
] as const;

const CODE_WORKER_MAILBOX_RUN_BARE_FLAGS = [
  "--check",
  "--watch",
  "--daemon",
  "--loop",
  "--forever",
  "--no-idle-limit",
  "--include-mailbox-context",
  "--with-mailbox-context",
  "--recovery-preflight",
  "--recover-before-run",
  "--recover-stale-workers",
  "--apply-recovery",
  "--apply-recovery-before-run",
  "--save-recovery-record"
] as const;

const CODE_WORKER_MAILBOX_RUN_CHILD_CHAT_VALUE_FLAGS = [
  "--worker-control-answer",
  "--worker-question-answer",
  "--worker-control-answer-json",
  "--worker-question-answer-json",
  "--worker-control-answer-file",
  "--worker-question-answer-file",
  "--worker-control-answer-command",
  "--worker-question-answer-command",
  "--worker-control-answer-arg",
  "--worker-question-answer-arg",
  "--worker-control-answer-cwd",
  "--worker-question-answer-cwd",
  "--worker-control-answer-timeout-ms",
  "--worker-question-answer-timeout-ms",
  "--worker-control-responder-json",
  "--worker-question-responder-json",
  "--worker-control-responder-file",
  "--worker-control-responder",
  "--worker-question-responder-file",
  "--worker-question-responder",
  "--interactive-supervisor",
  "--interactive-supervisor-id",
  "--interactive-supervisor-kind"
] as const;

const CODE_WORKER_MAILBOX_RUN_BATCH_FIXED_VALUE_FLAGS = [
  "--record-id",
  "--delegated-record-id",
  "--delegated-session-id",
  "--out",
  "--trace-out",
  "--patch-out",
  "--patch-capture-id",
  "--patch-record-id",
  "--patch-capture-record-id",
  "--mailbox-task-delivery-id",
  "--mailbox-result-delivery-id"
] as const;

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function firstPositional(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (valueFlags.includes(value)) {
      index += 1;
      continue;
    }
    if (!value.startsWith("-")) {
      return value;
    }
  }
  return undefined;
}

function preview(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxChars - 1))}...`;
}
