import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTaskInput } from "./contract.js";
import { runAttempts, type AttemptContext, type AttemptFactory, type AttemptsEvent } from "./run-attempts.js";

const dirs: string[] = [];
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "attempts-not-applied-"));
  dirs.push(dir);
  writeFileSync(join(dir, "draft"), "original");
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });
const task = (workdir: string) => ({ taskId: "draft", goal: "Revise the draft", workdir });
const limits = { attempts: 2, budgetUsd: 1, budgetMs: 8000, graderPaths: [],
  priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } };

function agents(step: (ctx: AttemptContext, input: AgentTaskInput) => void | Promise<void>): AttemptFactory {
  return (ctx) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    await step(ctx, input);
    return { taskId: input.taskId, status: ctx.signal.aborted ? "canceled" : "completed", output: `copy ${ctx.index} finished`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

describe("runAttempts result when no private copy is applied", () => {
  it("does not report a completed run after the host abort refuses every unverified copy", async () => {
    const dir = workspace();
    const controller = new AbortController();
    const events: AttemptsEvent[] = [];
    let firstDone!: () => void;
    const first = new Promise<void>((resolve) => { firstDone = resolve; });
    const run = await runAttempts(agents(async ({ index }, input) => {
      writeFileSync(join(input.workdir!, "draft"), `candidate ${index}`);
      if (index === 0) { firstDone(); return; }
      await first;
      controller.abort(new Error("host stop"));
    }), { ...task(dir), signal: controller.signal }, { ...limits, onEvent: (event) => events.push(event) });
    expect(run.attempts.selectedIndex).toBe(-1);
    expect(events.some(({ kind }) => kind === "attempts.apply_skipped")).toBe(true);
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("original");
    expect(run.result).toMatchObject({ status: "canceled", failureCode: "aborted", output: "" });
  });

  it.each([true, false])("counts a deletion as a write only if the target was present (already absent: %s)", async absent => {
    const dir = workspace();
    const events: AttemptsEvent[] = [];
    const run = await runAttempts(agents(({ index }, input) => {
      rmSync(join(input.workdir!, "draft"));
      if (absent && index === 0) rmSync(join(dir, "draft"));
    }), task(dir), { ...limits, onEvent: (event) => events.push(event) });
    expect(run.attempts.selectedIndex).toBe(0);
    expect(existsSync(join(dir, "draft"))).toBe(false);
    expect(events.some(event => event.kind === "attempts.apply_skipped")).toBe(false);
    expect(run.result).toMatchObject(absent ? { status: "failed", failureCode: "attempts_not_applied", output: "" }
      : { status: "completed", output: "copy 0 finished" });
  });

  it("reports cancellation when a write-time skip event aborts a plan that made no writes", async () => {
    const dir = workspace();
    const target = join(dir, "candidate");
    const controller = new AbortController();
    const events: AttemptsEvent[] = [];
    const stat = fs.lstatSync;
    const link = join(workspace(), "link");
    symlinkSync("draft", link);
    const unseenLink = stat(link);
    const mock = vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof stat>) => {
      // Preflight sees an absent target; the writer sees an entry it cannot replace.
      if (args[0] === target && new Error().stack?.includes("at clearTarget (")) return unseenLink;
      return stat(...args);
    }) as typeof stat);
    syncBuiltinESMExports();
    try {
      const run = await runAttempts(agents((_ctx, input) => {
        writeFileSync(join(input.workdir!, "candidate"), "candidate");
      }), { ...task(dir), signal: controller.signal }, { ...limits, onEvent(event) {
        events.push(event);
        if (event.kind === "attempts.apply_skipped") controller.abort(new Error("host stop"));
      } });
      expect(run.attempts.selectedIndex).toBe(0);
      expect(events).toContainEqual({ kind: "attempts.apply_skipped", count: 1 });
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(join(dir, "draft"), "utf8")).toBe("original");
      expect(run.result).toMatchObject({ status: "canceled", failureCode: "aborted", output: "" });
    } finally {
      mock.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("refuses the unverified fallback if the run deadline expires during preflight", async () => {
    const dir = workspace();
    const events: AttemptsEvent[] = [];
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const access = fs.accessSync;
    const spy = vi.spyOn(fs, "accessSync").mockImplementation((path, mode) => {
      access(path, mode);
      if (path === dir && mode === (fs.constants.W_OK | fs.constants.X_OK)) clock.mockReturnValue(start + limits.budgetMs);
    });
    syncBuiltinESMExports();
    try {
      const run = await runAttempts(agents((_ctx, input) => {
        writeFileSync(join(input.workdir!, "draft"), "candidate");
        writeFileSync(join(input.workdir!, "addition"), "new file");
      }), task(dir), { ...limits, onEvent: (event) => events.push(event) });
      expect(Date.now()).toBe(start + limits.budgetMs);
      expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_integrity_refused", output: "",
        error: "The run reached its deadline before a private copy was applied." });
      expect(events.filter(({ kind }) => kind === "attempts.apply_skipped")).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
      expect(readFileSync(join(dir, "draft"), "utf8")).toBe("original");
      expect(existsSync(join(dir, "addition"))).toBe(false);
    } finally {
      clock.mockRestore();
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("reports partial apply when a filesystem conflict skips a step after another step writes", async () => {
    const dir = workspace();
    const draft = join(dir, "draft"), target = join(dir, "z-addition");
    const events: AttemptsEvent[] = [];
    const stat = fs.lstatSync;
    let injected = false;
    const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof stat>) => {
      if (args[0] === target && !injected && new Error().stack?.includes("at clearTarget (")) {
        injected = true;
        symlinkSync("draft", target);
      }
      return stat(...args);
    }) as typeof stat);
    syncBuiltinESMExports();
    try {
      const run = await runAttempts(agents((_ctx, input) => {
        writeFileSync(join(input.workdir!, "draft"), "candidate");
        writeFileSync(join(input.workdir!, "z-addition"), "new file");
      }), task(dir), { ...limits, onEvent: (event) => events.push(event) });
      expect(injected).toBe(true);
      expect(readFileSync(draft, "utf8")).toBe("candidate");
      expect(fs.readlinkSync(target)).toBe("draft");
      expect(events.filter(({ kind }) => kind === "attempts.apply_skipped")).toEqual([{ kind: "attempts.apply_skipped", count: 1 }]);
      expect(run.attempts).toMatchObject({ selectedIndex: 0, attemptsRun: 2 });
      expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_partially_applied", error: expect.stringMatching(/incomplete/i),
        output: "", artifacts: [] });
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("preserves completion when the kept copy has no edits, including in nested directories", async () => {
    const dir = workspace();
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "note"), "original");
    const run = await runAttempts(agents(() => {}), task(dir), limits);
    expect(run.attempts.selectedIndex).toBe(0);
    expect(run.result).toMatchObject({ status: "completed", output: "copy 0 finished" });
  });

  it.skipIf(process.getuid?.() === 0)("does not report a completed run when every completed copy is unreadable and nothing is applied", async () => {
    const dir = workspace();
    const run = await runAttempts(agents((_ctx, input) => {
      writeFileSync(join(input.workdir!, "draft"), "candidate");
      mkdirSync(join(input.workdir!, "sealed", "inner"), { recursive: true });
      chmodSync(join(input.workdir!, "sealed"), 0o000);
    }), task(dir), limits);
    expect(run.attempts.selectedIndex).toBe(-1);
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("original");
    expect(run.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied", output: "" });
  });
});
