// The commands of one `omega delegated-work review|merge` invocation: run by default (delegated-work-command-runner.ts),
// recorded as stated when a status is given, recorded as not_run under --no-run-commands.
import type { DelegatedWorkCommandStatus, DelegatedWorkSession, JsonObject } from "@omega/core";
import { runRecordedCommands } from "./delegated-work-command-runner.js";

export interface RecordedCommand {
  readonly cmd: string;
  readonly status: DelegatedWorkCommandStatus;
  readonly exitCode?: number;
  readonly artifactRefs: readonly string[];
  readonly metadata?: JsonObject;
}

const after = (args: readonly string[], flag: string): string[] => args.flatMap((arg, index) => (arg === flag && args[index + 1] !== undefined ? [args[index + 1]!] : []));

/** `--run-commands` is on unless `--no-run-commands` or `--run-commands false|off|no|0`. */
export function runCommandsEnabled(args: readonly string[]): boolean {
  if (args.includes("--no-run-commands")) return false;
  const value = after(args, "--run-commands")[0];
  return !(value !== undefined && ["false", "off", "no", "0"].includes(value.toLowerCase()));
}

function positive(args: readonly string[], flag: string): number | undefined {
  const raw = after(args, flag)[0];
  const value = raw === undefined ? undefined : Number(raw);
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

export async function recordedCommandsFromArgs(
  args: readonly string[],
  kind: "review" | "merge",
  session: DelegatedWorkSession | undefined,
  parseStatus: (value: string) => DelegatedWorkCommandStatus
): Promise<RecordedCommand[]> {
  const statuses = after(args, `--${kind}-command-status`).map(parseStatus);
  const artifactRefs = after(args, `--${kind}-command-artifact-ref`);
  const lines = after(args, `--${kind}-command`);
  const enabled = runCommandsEnabled(args);
  const toRun = enabled ? lines.filter((_, index) => statuses[index] === undefined) : [];
  const timeoutMs = positive(args, "--command-timeout-ms");
  const cwd = after(args, "--cwd")[0];
  // No --cwd falls back to the session's sandbox root, never to the current directory.
  const outcomes = toRun.length === 0 ? [] : await runRecordedCommands({
    ...(session !== undefined ? { session } : {}), ...(cwd !== undefined ? { cwd } : {}), commands: toRun,
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  });
  let next = 0;
  const recorded = lines.map((cmd, index): RecordedCommand => {
    if (statuses[index] !== undefined) return { cmd, status: statuses[index]!, artifactRefs };
    if (!enabled) return { cmd, status: "not_run", artifactRefs };
    const outcome = outcomes[next++]!;
    return { cmd, status: outcome.status, ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}), artifactRefs, metadata: outcome.metadata };
  });
  for (const command of recorded) {
    if (command.metadata?.refused === true) process.stderr.write(`${String(command.metadata.reason)}\n`);
  }
  return recorded;
}
