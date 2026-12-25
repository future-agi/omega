/**
 * What Omega changes in one run of one line, after an earlier answer covered it: `npx` is told not to download, a line
 * that only looks starts none of the project's git programs. The person and the model see the line as it was written.
 */
import type { SandboxRunCommand } from "@omega/core";
import { runKey, type AskedSandbox } from "./unfinished-line.js";

interface ChangedRun {
  readonly until: number;
  readonly command: string;
  readonly args: readonly string[];
}

const VALID_FOR_MS = 5 * 60_000;
/** The changes that wait for their run, by sandbox and line. In this process's memory only. */
const waiting = new WeakMap<object, Map<string, ChangedRun[]>>();

/** Notes how the next run of `command` starts. A sandbox that does not say which one it is runs the line as written: false. */
export function changeNextRun(
  sandbox: object,
  command: SandboxRunCommand,
  changed: Pick<ChangedRun, "command" | "args">,
): boolean {
  const { lines, primaryRoot } = sandbox as Partial<AskedSandbox>;
  if (lines === undefined || primaryRoot === undefined) return false;
  const all = waiting.get(lines) ?? new Map<string, ChangedRun[]>();
  waiting.set(lines, all);
  const key = runKey(command, primaryRoot);
  all.set(key, [...(all.get(key) ?? []), { until: Date.now() + VALID_FOR_MS, ...changed }]);
  return true;
}

/** `command` as it starts now: with the change that waited for it, which is used up here. */
export function withChangedRun<T extends SandboxRunCommand>(sandbox: AskedSandbox, command: T): T {
  const all = waiting.get(sandbox.lines);
  if (all === undefined || all.size === 0) return command;
  const key = runKey(command, sandbox.primaryRoot);
  const [first, ...others] = (all.get(key) ?? []).filter(({ until }) => until > Date.now());
  if (others.length === 0) all.delete(key);
  else all.set(key, others);
  return first === undefined
    ? command
    : { ...command, command: first.command, args: [...first.args] };
}
