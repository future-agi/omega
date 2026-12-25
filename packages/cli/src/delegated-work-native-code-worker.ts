import { appendBooleanFlags, appendRepeatedValueFlags, appendSingleValueFlags, forwardedId } from "./cli-arg-forwarding.js";
// code-worker-command (bench, harness and chat) is imported where it runs, so cli-main's static graph stays light (#12848).

const NATIVE_CODE_WORKER_REQUEST_FLAGS = [
  "--native-code-worker",
  "--native-codeworker",
  "--code-worker",
  "--codeworker"
] as const;

const NATIVE_CODE_WORKER_COMMON_SINGLE_VALUE_FLAGS = [
  "--sandbox-root",
  "--cwd",
  "--provider",
  "--provider-id",
  "--model",
  "--base-url",
  "--api-key-env",
  "--api-key",
  "--env-file",
  "--profile",
  "--terminal-profile",
  "--terminal-worker-profile",
  "--workspace-id",
  "--agent-id",
  "--name",
  "--instructions",
  "--temperature",
  "--max-turns",
  "--max-stdout-chars",
  "--max-stderr-chars",
  "--tool-timeout-ms",
  "--context-deliveries",
  "--context-max-chars",
  "--interactive-session-store",
  "--worker-session-store",
  "--interactive-context-turns",
  "--interactive-context-turn-max-chars",
  "--interactive-context-max-chars",
  "--patch-base",
  "--base-ref",
  "--max-untracked-files",
  "--max-diff-bytes",
  "--max-files",
  "--patch-summary",
  "--created-at"
] as const;

const NATIVE_CODE_WORKER_WORKER_POOL_SINGLE_VALUE_FLAGS = [
  ...NATIVE_CODE_WORKER_COMMON_SINGLE_VALUE_FLAGS,
  "--claimer",
  "--claimer-id",
  "--claimer-kind",
  "--lease-ms",
  "--poll-ms",
  "--idle-timeout-ms",
  "--max-idle-polls"
] as const;

const NATIVE_CODE_WORKER_REPEATED_VALUE_FLAGS = [
  "--evidence-ref",
  "--tag",
  "--interactive-session-tag",
  "--interactive-session-evidence-ref",
  "--interactive-session-artifact-ref"
] as const;

const NATIVE_CODE_WORKER_BOOLEAN_FLAGS = [
  "--echo",
  "--allow-missing-api-key",
  "--inherit-env",
  "--no-command-approval",
  "--write-memory",
  "--include-mailbox-context",
  "--with-mailbox-context",
  "--save-interactive-session",
  "--no-save-interactive-session",
  "--save-worker-session",
  "--no-save-worker-session",
  "--capture-patch",
  "--no-patch-diff",
  "--no-diff",
  "--no-redact-patch"
] as const;

export interface DelegatedWorkDispatchNativeCodeWorkerMailboxArgsContext {
  readonly planId: string;
  readonly sessionId: string;
  readonly workerId: string;
  readonly deliveryCount: number;
  readonly mailboxStorePath: string;
  readonly delegatedWorkStorePath: string;
}

export interface DelegatedWorkWorkerPoolNativeCodeWorkerMailboxArgsContext {
  readonly sessionId: string;
  readonly mailboxStorePath: string;
  readonly delegatedWorkStorePath: string;
  readonly workerId: string;
  readonly planId?: string;
  readonly maxDeliveries?: number;
  readonly watch?: boolean;
  readonly claimer?: string;
}

export function delegatedWorkArgsUseNativeCodeWorker(args: readonly string[]): boolean {
  return NATIVE_CODE_WORKER_REQUEST_FLAGS.some((flag) => args.includes(flag));
}

export function createDelegatedWorkDispatchNativeCodeWorkerMailboxArgs(
  args: readonly string[],
  context: DelegatedWorkDispatchNativeCodeWorkerMailboxArgsContext
): string[] {
  const runArgs = [
    forwardedId(context.sessionId),
    "--mailbox-store",
    context.mailboxStorePath,
    "--to",
    forwardedId(context.workerId),
    "--max-deliveries",
    String(context.deliveryCount),
    "--store",
    context.delegatedWorkStorePath,
    "--plan-id",
    forwardedId(context.planId)
  ];
  appendNativeCodeWorkerMailboxRunFlags(runArgs, args, NATIVE_CODE_WORKER_COMMON_SINGLE_VALUE_FLAGS);
  return runArgs;
}

export function createDelegatedWorkWorkerPoolNativeCodeWorkerMailboxArgs(
  args: readonly string[],
  context: DelegatedWorkWorkerPoolNativeCodeWorkerMailboxArgsContext
): string[] {
  const runArgs = [
    forwardedId(context.sessionId),
    "--mailbox-store",
    context.mailboxStorePath,
    "--to",
    forwardedId(context.workerId),
    "--store",
    context.delegatedWorkStorePath
  ];
  if (context.planId !== undefined) {
    runArgs.push("--plan-id", forwardedId(context.planId));
  }
  if (context.maxDeliveries !== undefined) {
    runArgs.push("--max-deliveries", String(context.maxDeliveries));
  }
  if (context.watch === true) {
    runArgs.push("--watch");
  }
  if (context.claimer !== undefined) {
    runArgs.push("--claimer", forwardedId(context.claimer));
  }
  appendNativeCodeWorkerMailboxRunFlags(runArgs, args, NATIVE_CODE_WORKER_WORKER_POOL_SINGLE_VALUE_FLAGS);
  return runArgs;
}

export async function runDelegatedWorkNativeCodeWorkerMailboxRun(args: readonly string[]): Promise<number> {
  const { codeWorkerCommand } = await import("./code-worker-command.js");
  return codeWorkerCommand(["mailbox-run", ...args], {
    stdout: { write: () => true },
    env: process.env,
    cwd: process.cwd()
  });
}

function appendNativeCodeWorkerMailboxRunFlags(
  runArgs: string[],
  sourceArgs: readonly string[],
  singleValueFlags: readonly string[]
): void {
  appendSingleValueFlags(runArgs, sourceArgs, singleValueFlags);
  appendRepeatedValueFlags(runArgs, sourceArgs, NATIVE_CODE_WORKER_REPEATED_VALUE_FLAGS);
  appendBooleanFlags(runArgs, sourceArgs, NATIVE_CODE_WORKER_BOOLEAN_FLAGS);
  if (sourceArgs.includes("--continue-on-failure")) {
    runArgs.push("--continue-on-failure");
  }
}
