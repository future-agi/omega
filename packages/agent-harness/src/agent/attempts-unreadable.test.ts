import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTaskInput } from "./contract.js";
import { runAttempts, type AttemptContext, type AttemptFactory, type AttemptsOptions, type RunAttemptsResult, type SwarmAttemptsOptions } from "./run-attempts.js";

// Root reads and removes a chmod 000 or 0555 directory, so these cases are observable only as an ordinary user.
const asRoot = process.getuid?.() === 0;

const dirs: string[] = [];
function fresh(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
function workspace(): string {
  const dir = fresh("attempts-unreadable-");
  writeFileSync(join(dir, "draft"), "original");
  return dir;
}

/** Gives the owner full access to every directory under `root`, so a sealed or read-only tree can be removed. */
function openTree(root: string): void {
  let stat;
  try { stat = lstatSync(root); } catch { return; }
  if (!stat.isDirectory()) return;
  try { chmodSync(root, 0o700); } catch { /* not ours */ }
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return; }
  for (const name of names) openTree(join(root, name));
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    openTree(dir);
    rmSync(dir, { force: true, recursive: true });
  }
});

const task = (workdir: string) => ({ taskId: "draft", goal: "Revise the draft", workdir });
const limits = { attempts: 2, budgetUsd: 1, budgetMs: 4000, graderPaths: [],
  priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } };

function agents(step: (ctx: AttemptContext, input: AgentTaskInput) => void | Promise<void>): AttemptFactory {
  return (ctx) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    await step(ctx, input);
    return { taskId: input.taskId, status: ctx.signal.aborted ? "canceled" : "completed", output: `copy ${ctx.index}`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

/** Writes `text` to the copy's draft; a sealing copy also adds `sealed/inner` and makes `sealed` unreadable (mode 000). */
function drafts(texts: Record<number, string>, sealing: readonly number[]): AttemptFactory {
  return agents((ctx, input) => {
    const copy = input.workdir!;
    writeFileSync(join(copy, "draft"), texts[ctx.index] ?? "original");
    if (sealing.includes(ctx.index)) {
      mkdirSync(join(copy, "sealed", "inner"), { recursive: true });
      writeFileSync(join(copy, "sealed", "inner", "note"), "hidden");
      chmodSync(join(copy, "sealed"), 0o000);
    }
  });
}

type Outcome = { threw: string | undefined; result: RunAttemptsResult | undefined };
async function outcomeOf(run: Promise<RunAttemptsResult>): Promise<Outcome> {
  return run.then((result) => ({ threw: undefined, result }), (error: unknown) => ({ threw: String(error), result: undefined }));
}

/** The workdir as sorted `path:content` lines (directories end with `/`), opening nothing that is unreadable. */
function treeOf(root: string, dir = ""): string[] {
  const out: string[] = [];
  let names: string[];
  try { names = readdirSync(join(root, dir)).sort(); } catch { return [`${dir}/<unreadable>`]; }
  for (const name of names) {
    const path = dir === "" ? name : `${dir}/${name}`;
    const stat = lstatSync(join(root, path));
    if (stat.isDirectory()) { out.push(`${path}/`); out.push(...treeOf(root, path)); }
    else out.push(`${path}:${readFileSync(join(root, path), "utf8")}`);
  }
  return out;
}

describe("runAttempts with an unreadable directory in a copy", () => {
  it.skipIf(asRoot)("isolated: keeps and applies the readable copy, resolves, and removes the scratch tree", async () => {
    const dir = workspace();
    const temp = fresh("attempts-unreadable-temp-");
    const options: AttemptsOptions = { ...limits, tempRoot: temp };
    const { threw, result } = await outcomeOf(runAttempts(drafts({ 0: "sealed copy", 1: "readable copy" }, [0]), task(dir), options));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, attemptsRun: result?.attempts.attemptsRun,
      workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 1, attemptsRun: 2, workdir: ["draft:readable copy"], scratchLeft: [] });
  }, 30_000);

  it.skipIf(asRoot)("isolated: keeps the pristine state when every copy is unreadable, and removes the scratch tree", async () => {
    const dir = workspace();
    const temp = fresh("attempts-unreadable-temp-");
    const options: AttemptsOptions = { ...limits, tempRoot: temp };
    const { threw, result } = await outcomeOf(runAttempts(drafts({ 0: "sealed zero", 1: "sealed one" }, [0, 1]), task(dir), options));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: -1, workdir: ["draft:original"], scratchLeft: [] });
  }, 30_000);

  it.skipIf(asRoot)("swarm own-check: does not half-apply the unreadable copy, keeps the readable one, and removes the scratch tree", async () => {
    const dir = workspace();
    const temp = fresh("attempts-unreadable-temp-");
    const options: SwarmAttemptsOptions = { ...limits, tempRoot: temp, swarm: { critic: "own-check" } };
    const { threw, result } = await outcomeOf(runAttempts(drafts({ 0: "sealed copy", 1: "readable copy" }, [0]), task(dir), options));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 1, workdir: ["draft:readable copy"], scratchLeft: [] });
  }, 30_000);

  it.skipIf(asRoot)("isolated, checks skipped: writes nothing of the unreadable copy it chose first and applies the readable one", async () => {
    const dir = workspace();
    const temp = fresh("attempts-unreadable-temp-");
    // A grader path that is present skips the own-check pass, so the tie goes to copy 0 and the apply step meets the sealed copy.
    const grader = fresh("attempts-unreadable-grader-");
    const options: AttemptsOptions = { ...limits, tempRoot: temp, graderPaths: [grader] };
    const { threw, result } = await outcomeOf(runAttempts(drafts({ 0: "sealed copy", 1: "readable copy" }, [0]), task(dir), options));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 1, workdir: ["draft:readable copy"], scratchLeft: [] });
  }, 30_000);
});

describe("runAttempts with a read-only directory", () => {
  /** A workdir holding `cache/mod/file` under a read-only (0555) `cache`, as a Go module cache leaves it. */
  function readOnlyWorkspace(): string {
    const dir = workspace();
    mkdirSync(join(dir, "cache", "mod"), { recursive: true });
    writeFileSync(join(dir, "cache", "mod", "file"), "module");
    chmodSync(join(dir, "cache", "mod"), 0o555);
    chmodSync(join(dir, "cache"), 0o555);
    return dir;
  }

  it.skipIf(asRoot)("isolated: removes every copy of a read-only workdir directory after the run", async () => {
    const dir = readOnlyWorkspace();
    const temp = fresh("attempts-readonly-temp-");
    const options: AttemptsOptions = { ...limits, tempRoot: temp };
    const { threw, result } = await outcomeOf(runAttempts(drafts({ 0: "zero", 1: "one" }, []), task(dir), options));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 0, scratchLeft: [] });
    expect(treeOf(dir)).toEqual(["cache/", "cache/mod/", "cache/mod/file:module", "draft:zero"]);
    expect(lstatSync(join(dir, "cache")).mode & 0o777).toBe(0o555);
  }, 30_000);

  it.skipIf(asRoot)("swarm own-check: removes every copy of a read-only workdir directory after the run", async () => {
    const dir = readOnlyWorkspace();
    const temp = fresh("attempts-readonly-temp-");
    const options: SwarmAttemptsOptions = { ...limits, tempRoot: temp, swarm: { critic: "own-check" } };
    const { threw, result } = await outcomeOf(runAttempts(drafts({ 0: "zero", 1: "one" }, []), task(dir), options));
    expect({ threw, attemptsRun: result?.attempts.attemptsRun, scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, attemptsRun: 2, scratchLeft: [] });
  }, 30_000);

  it.skipIf(asRoot)("isolated: removes a read-only directory a copy created after the run", async () => {
    const dir = workspace();
    const temp = fresh("attempts-readonly-temp-");
    const options: AttemptsOptions = { ...limits, tempRoot: temp };
    const factory = agents((ctx, input) => {
      const copy = input.workdir!;
      writeFileSync(join(copy, "draft"), `copy ${ctx.index}`);
      if (ctx.index !== 1) return;
      mkdirSync(join(copy, "gocache", "pkg"), { recursive: true });
      writeFileSync(join(copy, "gocache", "pkg", "mod"), "module");
      chmodSync(join(copy, "gocache", "pkg"), 0o555);
      chmodSync(join(copy, "gocache"), 0o555);
    });
    const { threw, result } = await outcomeOf(runAttempts(factory, task(dir), options));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 0, workdir: ["draft:copy 0"], scratchLeft: [] });
  }, 30_000);
});
