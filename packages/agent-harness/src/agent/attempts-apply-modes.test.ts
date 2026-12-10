import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TraceEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAttempts, type AttemptFactory, type AttemptsEvent } from "./run-attempts.js";

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core, traceEventDetail: (event: TraceEvent) => event.id === "fixture-check"
    ? { arguments: { command: "bash test_apply.sh" } } : core.traceEventDetail(event) };
});

const dirs: string[] = [];
let previousMask: number;
beforeEach(() => { previousMask = process.umask(0o022); });
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  process.umask(previousMask);
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "attempts-apply-modes-"));
  dirs.push(dir);
  writeFileSync(join(dir, "test_apply.sh"), "exit 0\n");
  return dir;
}

function agents(edit: (copy: string) => void, ownCheck = true): AttemptFactory {
  return ({ index, traceSinks }) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    const checked = index === 0 && ownCheck;
    if (index === 0) edit(input.workdir!);
    if (checked) for (const sink of traceSinks) sink.record({ id: "fixture-check", kind: "tool.started", data: { name: "shell" },
      runId: "fixture", traceId: "fixture", sequence: 0, timestamp: new Date().toISOString() });
    return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: checked ? 1 : 0,
      toolsUsed: checked ? ["shell"] : [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

const modes = ["isolated", "swarm own-check"] as const;
async function apply(workdir: string, mode: (typeof modes)[number], edit: (copy: string) => void): Promise<AttemptsEvent[]> {
  const events: AttemptsEvent[] = [];
  const run = await runAttempts(agents(edit), { taskId: "apply", goal: "Revise the files", workdir }, {
    attempts: 2, budgetUsd: 1, budgetMs: 8000, graderPaths: [], onEvent: (event) => events.push(event),
    ...(mode === "swarm own-check" ? { swarm: { critic: "own-check" as const } } : {})
  });
  expect(run.attempts).toMatchObject({ selectedIndex: 0, attemptsPassedOwnCheck: 1, selectorRanTests: true });
  expect(run.result.status).toBe("completed");
  return events.filter(({ kind }) => kind === "attempts.apply_skipped");
}

const modeOf = (path: string): string => (statSync(path).mode & 0o7777).toString(8).padStart(4, "0");

describe.each(modes)("%s", (mode) => {
  it("APPLY-MODE-1: restores the baseline mode of a recreated directory", async () => {
    const workdir = workspace();
    const directory = join(workdir, "d");
    mkdirSync(directory);
    chmodSync(directory, 0o700);
    const skipped = await apply(workdir, mode, (copy) => {
      rmSync(directory, { recursive: true });
      writeFileSync(join(copy, "d", "new"), "candidate");
    });
    expect(skipped).toEqual([]);
    expect(readFileSync(join(directory, "new"), "utf8")).toBe("candidate");
    expect(modeOf(directory)).toBe("0700");
  });

  it.each([
    { change: "tightens", before: 0o755, after: 0o750, expected: "0750" },
    { change: "loosens", before: 0o700, after: 0o755, expected: "0755" }
  ])("APPLY-ROOT-MODE-1: $change the mode of the real workdir root", async ({ before, after, expected }) => {
    const workdir = workspace();
    chmodSync(workdir, before);
    const skipped = await apply(workdir, mode, (copy) => chmodSync(copy, after));
    expect(skipped).toEqual([]);
    expect(modeOf(workdir)).toBe(expected);
  });
});

const runnerUid = process.geteuid?.();
it.skipIf(runnerUid === undefined || runnerUid === 0)(
  "APPLY-ROOT-MODE-1: reports one preflight skip for a workdir root owned by another user", async () => {
    const workdir = realpathSync(workspace());
    const lstat = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof lstat>) => {
      const stat = lstat(...args);
      if (args[0] === workdir && stat !== undefined && typeof stat.uid === "number") stat.uid = runnerUid === 1 ? 2 : 1;
      return stat;
    }) as typeof lstat);
    syncBuiltinESMExports();
    const events: AttemptsEvent[] = [];
    const run = await runAttempts(agents((copy) => {
      writeFileSync(join(copy, "new"), "candidate");
      chmodSync(copy, 0o755);
    }, false), { taskId: "apply", goal: "Revise the files", workdir }, {
      attempts: 2, budgetUsd: 1, budgetMs: 8000, graderPaths: [], onEvent: (event) => events.push(event)
    });
    expect(run.attempts).toMatchObject({ selectedIndex: 0, attemptsPassedOwnCheck: 0 });
    expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied" });
    expect(events.filter(({ kind }) => kind === "attempts.apply_skipped")).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
    expect(existsSync(join(workdir, "new"))).toBe(false);
    expect(modeOf(workdir)).toBe("0700");
  });
