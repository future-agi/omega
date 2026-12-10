import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { TraceEvent } from "@omega/core";
import { runAttempts, type AttemptFactory, type AttemptsEvent } from "./run-attempts.js";

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core, traceEventDetail: (event: TraceEvent) => event.id === "fixture-check"
    ? { arguments: { command: "bash test_draft.sh" } } : core.traceEventDetail(event) };
});

const roots: string[] = [];
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "attempts-real-target-")));
  roots.push(root);
  const workdir = join(root, "workdir"), outside = join(root, "outside"), tempRoot = join(root, "scratch");
  for (const dir of [workdir, outside, tempRoot]) mkdirSync(dir);
  writeFileSync(join(workdir, "draft"), "original");
  writeFileSync(join(outside, "draft"), "outside");
  const events: AttemptsEvent[] = [];
  return {
    workdir, outside, moved: join(root, "moved"), events,
    task: { taskId: "draft", goal: "Revise the draft", workdir },
    options: { attempts: 2, budgetUsd: 1, budgetMs: 5000, graderPaths: [], tempRoot,
      onEvent: (event: AttemptsEvent) => events.push(event) }
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function agents(edit: (copy: string, index: number) => void, verified = false): AttemptFactory {
  return ({ index, traceSinks }) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    edit(input.workdir!, index);
    if (verified) {
      writeFileSync(join(input.workdir!, "test_draft.sh"), "exit 0\n");
      for (const sink of traceSinks) sink.record({ id: "fixture-check", kind: "tool.started", data: { name: "shell" },
        runId: "fixture", traceId: "fixture", sequence: 0, timestamp: new Date().toISOString() });
    }
    return { taskId: input.taskId, status: "completed", output: "done", turns: 1, toolCalls: 0, toolsUsed: [],
      toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

function onStat(target: string, caller: string, action: () => void): void {
  const stat = fs.lstatSync;
  let acted = false;
  vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof stat>) => {
    if (!acted && args[0] === target && new Error().stack?.includes(`at ${caller} (`)) {
      acted = true;
      action();
    }
    return stat(...args);
  }) as typeof stat);
  syncBuiltinESMExports();
}

it.each(["preflight", "write"] as const)("A2: protects a live directory missing from the baseline at %s", async (phase) => {
  const f = fixture();
  const target = join(f.workdir, "build");
  const createLiveDirectory = () => {
    mkdirSync(target);
    writeFileSync(join(target, "local-note"), "not in the snapshot");
  };
  if (phase === "write") onStat(target, "clearTarget", createLiveDirectory);
  const run = await runAttempts(agents((copy, index) => {
    writeFileSync(join(copy, "build"), "candidate addition");
    if (phase === "preflight") {
      writeFileSync(join(copy, "draft"), "candidate edit");
      if (index === 0) createLiveDirectory();
    }
  }), f.task, f.options);
  expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied" });
  expect(f.events.filter(({ kind }) => kind === "attempts.apply_skipped")).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
  expect(readFileSync(join(target, "local-note"), "utf8")).toBe("not in the snapshot");
  expect(readFileSync(join(f.workdir, "draft"), "utf8")).toBe("original");
});

it.each(["symlink", "directory", "missing", "symlink during planning"] as const)("A1: refuses to apply after the workdir becomes %s", async (replacement) => {
  const f = fixture();
  const replace = () => {
    renameSync(f.workdir, f.moved);
    if (replacement.startsWith("symlink")) symlinkSync(f.outside, f.workdir);
    if (replacement === "directory") {
      mkdirSync(f.workdir);
      writeFileSync(join(f.workdir, "draft"), "replacement");
    }
  };
  if (replacement === "symlink during planning") onStat(join(f.workdir, "draft"), "canFree", replace);
  const run = await runAttempts(agents((copy, index) => {
    writeFileSync(join(copy, "draft"), "candidate edit");
    if (index === 0 && replacement !== "symlink during planning") replace();
  }), f.task, f.options);
  expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_integrity_refused" });
  expect(run.attempts.selectedIndex).toBe(-1);
  expect(f.events.filter(({ kind }) => kind === "attempts.apply_skipped")).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
  expect(readFileSync(join(f.moved, "draft"), "utf8")).toBe("original");
  expect(readFileSync(join(f.outside, "draft"), "utf8")).toBe("outside");
  if (replacement === "directory") expect(readFileSync(join(f.workdir, "draft"), "utf8")).toBe("replacement");
  if (replacement === "missing") expect(existsSync(f.workdir)).toBe(false);
});

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("A6: removes an empty read-only directory with a writable parent", async () => {
  const f = fixture();
  const target = join(f.workdir, "cache");
  mkdirSync(target);
  chmodSync(target, 0o555);
  const run = await runAttempts(agents((copy) => {
    rmSync(join(copy, "cache"), { recursive: true });
    writeFileSync(join(copy, "draft"), "candidate edit");
  }), f.task, f.options);
  expect(run.result.status).toBe("completed");
  expect(f.events.filter(({ kind }) => kind === "attempts.apply_skipped")).toEqual([]);
  expect(existsSync(target)).toBe(false);
  expect(readFileSync(join(f.workdir, "draft"), "utf8")).toBe("candidate edit");
});

it.each([false, true])("A7: rebases candidate-local absolute symlinks (verified: %s)", async (verified) => {
  const f = fixture();
  let siblingLink = "", escapingLink = "";
  const run = await runAttempts(agents((copy, index) => {
    symlinkSync(join(copy, "draft"), join(copy, "local"));
    mkdirSync(join(copy, "new-tree"));
    symlinkSync(join(copy, "draft"), join(copy, "new-tree", "local"));
    symlinkSync(join(f.outside, "draft"), join(copy, "outside"));
    symlinkSync("draft", join(copy, "relative"));
    const sibling = `${copy}-sibling/draft`, escaping = `${copy}/../sibling/draft`;
    symlinkSync(sibling, join(copy, "sibling"));
    symlinkSync(escaping, join(copy, "escaping"));
    if (index === 0) { siblingLink = sibling; escapingLink = escaping; }
  }, verified), f.task, f.options);
  expect(run.result.status).toBe("completed");
  expect(run.attempts).toMatchObject({ selectedIndex: 0, attemptsPassedOwnCheck: verified ? 2 : 0 });
  const links = ["local", "new-tree/local", "outside", "relative", "sibling", "escaping"];
  expect(links.map((name) => readlinkSync(join(f.workdir, name)))).toEqual([
    join(f.workdir, "draft"), join(f.workdir, "draft"), join(f.outside, "draft"), "draft", siblingLink, escapingLink
  ]);
  expect(readFileSync(join(f.workdir, "new-tree", "local"), "utf8")).toBe("original");
});

it("keeps the raw suffix of a copy-local absolute link when it is applied", async () => {
  const f = fixture();
  const run = await runAttempts(agents((copy) => {
    mkdirSync(join(copy, "nested", "deep"), { recursive: true });
    writeFileSync(join(copy, "value"), "root value");
    writeFileSync(join(copy, "nested", "value"), "nested value");
    symlinkSync("nested/deep", join(copy, "hop"));
    symlinkSync(`${copy}/hop/../value`, join(copy, "alias"));
    symlinkSync(`${copy}/value/`, join(copy, "directory-only"));
  }), f.task, f.options);
  expect(run.result.status).toBe("completed");
  expect(readlinkSync(join(f.workdir, "alias"))).toBe(`${f.workdir}/hop/../value`);
  expect(readFileSync(join(f.workdir, "alias"), "utf8")).toBe("nested value");
  expect(readlinkSync(join(f.workdir, "directory-only"))).toBe(`${f.workdir}/value/`);
});

it("refuses to remove a baseline directory that holds a live entry missing from the baseline", async () => {
  const f = fixture();
  mkdirSync(join(f.workdir, "tree"));
  const run = await runAttempts(agents((copy, index) => {
    rmSync(join(copy, "tree"), { recursive: true });
    writeFileSync(join(copy, "draft"), "candidate edit");
    if (index === 0) writeFileSync(join(f.workdir, "tree", "local-note"), "not in the snapshot");
  }), f.task, f.options);
  expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied" });
  expect(readFileSync(join(f.workdir, "tree", "local-note"), "utf8")).toBe("not in the snapshot");
  expect(readFileSync(join(f.workdir, "draft"), "utf8")).toBe("original");
});
