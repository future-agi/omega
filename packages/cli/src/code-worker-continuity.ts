import path from "node:path";
import {
  FileAgentMailboxStore,
  type AgentMailboxSnapshot
} from "@omega/core";

export function codeWorkerContinuityBaseDir(args: readonly string[], cwd: string): string {
  return path.resolve(valueAfter(args, "--sandbox-root") ?? valueAfter(args, "--cwd") ?? cwd);
}

export function codeWorkerContinuityStorePath(args: readonly string[], baseDir: string): string {
  return valueAfter(args, "--interactive-session-store")
    ?? valueAfter(args, "--worker-session-store")
    ?? valueAfter(args, "--store")
    ?? valueAfter(args, "--delegated-work-store")
    ?? valueAfter(args, "--continuity-store")
    ?? path.join(baseDir, ".omega", "delegated-work.json");
}

export function codeWorkerContinuityMailboxStorePath(args: readonly string[], baseDir: string): string {
  return valueAfter(args, "--mailbox-store")
    ?? valueAfter(args, "--agent-mailbox-store")
    ?? valueAfter(args, "--continuity-mailbox-store")
    ?? path.join(baseDir, ".omega", "agent-mailboxes.json");
}

export function codeWorkerContinuitySessionId(args: readonly string[]): string {
  return valueAfter(args, "--continuity-session-id") ?? "omega-code-worker-continuity";
}

export function codeWorkerContinuityTransportCommandArgs(input: {
  readonly serverUrl: string | undefined;
  readonly serverApiKeyEnv: string | undefined;
  readonly sessionId: string;
}): string {
  if (input.serverUrl === undefined) {
    return "";
  }
  return prefixedCommandArgs([
    `--server ${shellQuote(input.serverUrl)}`,
    ...(input.serverApiKeyEnv !== undefined ? [`--server-api-key-env ${shellQuote(input.serverApiKeyEnv)}`] : []),
    `--mailbox-session-id ${shellQuote(input.sessionId)}`
  ].join(" "));
}

export function codeWorkerContinuitySourceCommandArgs(input: {
  readonly serverUrl: string | undefined;
  readonly serverApiKeyEnv: string | undefined;
  readonly sessionId: string;
  readonly storePath: string;
  readonly mailboxStorePath: string;
}): string {
  if (input.serverUrl !== undefined) {
    return codeWorkerContinuityTransportCommandArgs(input);
  }
  return prefixedCommandArgs([
    `--store ${shellQuote(input.storePath)}`,
    `--mailbox-store ${shellQuote(input.mailboxStorePath)}`,
    `--mailbox-session-id ${shellQuote(input.sessionId)}`
  ].join(" "));
}

export function codeWorkerHasResumeFlag(args: readonly string[]): boolean {
  return valueAfter(args, "--resume-interactive-session") !== undefined
    || valueAfter(args, "--resume-worker-session") !== undefined
    || valueAfter(args, "--resume-session-record") !== undefined;
}

export function codeWorkerSkipAutoResume(args: readonly string[]): boolean {
  return hasFlag(args, "--fresh")
    || hasFlag(args, "--no-resume")
    || hasFlag(args, "--no-auto-resume")
    || hasFlag(args, "--no-resume-interactive-session")
    || hasFlag(args, "--no-resume-worker-session");
}

export async function codeWorkerContinuityMailboxSnapshot(
  mailboxStorePath: string,
  sessionId: string
): Promise<AgentMailboxSnapshot | undefined> {
  const store = new FileAgentMailboxStore(mailboxStorePath);
  const session = await store.getSession(sessionId);
  return session === undefined ? undefined : store.snapshot(sessionId);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function prefixedCommandArgs(args: string): string {
  return args.trim() === "" ? "" : ` ${args.trim()}`;
}

function shellQuote(value: string): string {
  return value.includes(" ") ? `"${value.replace(/"/g, "\\\"")}"` : value;
}
