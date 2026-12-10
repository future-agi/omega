import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTaskInput } from "./contract.js";
import { runAttempts, type AttemptContext, type AttemptFactory, type AttemptsEvent, type AttemptsOptions, type RunAttemptsResult, type SwarmAttemptsOptions } from "./run-attempts.js";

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


const modes = [{ mode: "isolated" }, { mode: "swarm own-check" }] as const;
function optionsFor(mode: (typeof modes)[number]["mode"], temp: string, events: AttemptsEvent[]): AttemptsOptions | SwarmAttemptsOptions {
  const base = { ...limits, tempRoot: temp, onEvent: (event: AttemptsEvent) => { events.push(event); } };
  return mode === "isolated" ? base : { ...base, swarm: { critic: "own-check" } };
}
const skippedOf = (events: readonly AttemptsEvent[]): number | undefined => events.find((e) => e.kind === "attempts.apply_skipped")?.count;

describe("runAttempts with a kept copy holding a directory that is readable but not searchable", () => {
  it.skipIf(asRoot).each(modes)("$mode: a copy root at mode 0644 is not applied, and the real workdir keeps its files", async ({ mode }) => {
    const dir = workspace();
    writeFileSync(join(dir, "main.go"), "package main");
    const temp = fresh("attempts-integrity-temp-");
    const factory = agents((ctx, input) => {
      writeFileSync(join(input.workdir!, "draft"), `copy ${ctx.index}`);
      if (ctx.index === 0) chmodSync(input.workdir!, 0o644);
    });
    const { threw, result } = await outcomeOf(runAttempts(factory, task(dir), optionsFor(mode, temp, [])));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 1, workdir: ["draft:copy 1", "main.go:package main"], scratchLeft: [] });
  }, 30_000);

  it.skipIf(asRoot).each(modes)("$mode: a subdirectory at mode 0644 is not applied, and the real files under it stay", async ({ mode }) => {
    const dir = workspace();
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "a");
    writeFileSync(join(dir, "src", "b.ts"), "b");
    const temp = fresh("attempts-integrity-temp-");
    const factory = agents((ctx, input) => {
      writeFileSync(join(input.workdir!, "draft"), `copy ${ctx.index}`);
      if (ctx.index === 0) chmodSync(join(input.workdir!, "src"), 0o644);
    });
    const { threw, result } = await outcomeOf(runAttempts(factory, task(dir), optionsFor(mode, temp, [])));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, srcMode: lstatSync(join(dir, "src")).mode & 0o777,
      workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 1, srcMode: 0o755 & ~process.umask(), workdir: ["draft:copy 1", "src/", "src/a.ts:a", "src/b.ts:b"], scratchLeft: [] });
  }, 30_000);
});

describe("runAttempts with a FIFO in the kept copy", () => {
  it.each(modes)("$mode: refuses all writes when the kept copy contains a FIFO", async ({ mode }) => {
    const dir = workspace();
    const temp = fresh("attempts-integrity-temp-");
    const events: AttemptsEvent[] = [];
    const factory = agents((ctx, input) => {
      writeFileSync(join(input.workdir!, "draft"), `copy ${ctx.index}`);
      execFileSync("mkfifo", [join(input.workdir!, "pipe")]);
    });
    const { threw, result } = await outcomeOf(runAttempts(factory, task(dir), optionsFor(mode, temp, events)));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, skipped: skippedOf(events), workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 0, skipped: 1, workdir: ["draft:original"], scratchLeft: [] });
    expect(result?.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied", output: "" });
  }, 30_000);
});

describe("runAttempts applying into a read-only real directory", () => {
  /** A workdir with twenty files and a read-only (0555) `zcache` holding `m`, as a Go module cache leaves it. */
  function cacheWorkspace(): string {
    const dir = workspace();
    for (let i = 0; i < 20; i += 1) writeFileSync(join(dir, `f${String(i).padStart(2, "0")}`), "original");
    mkdirSync(join(dir, "zcache"));
    writeFileSync(join(dir, "zcache", "m"), "M");
    chmodSync(join(dir, "zcache"), 0o555);
    return dir;
  }
  const edited = (dir: string): number => readdirSync(dir).filter((n) => n.startsWith("f") && readFileSync(join(dir, n), "utf8") === "edited").length;

  it.skipIf(asRoot).each([
    { mode: "isolated", change: "remove" }, { mode: "isolated", change: "edit" },
    { mode: "swarm own-check", change: "remove" }, { mode: "swarm own-check", change: "edit" }
  ] as const)("$mode, $change: refuses all writes when a read-only directory blocks the change", async ({ mode, change }) => {
    const dir = cacheWorkspace();
    const temp = fresh("attempts-integrity-temp-");
    const events: AttemptsEvent[] = [];
    const factory = agents((_ctx, input) => {
      const copy = input.workdir!;
      for (let i = 0; i < 20; i += 1) writeFileSync(join(copy, `f${String(i).padStart(2, "0")}`), "edited");
      chmodSync(join(copy, "zcache"), 0o755);
      if (change === "remove") rmSync(join(copy, "zcache"), { recursive: true });
      else { writeFileSync(join(copy, "zcache", "m"), "changed"); chmodSync(join(copy, "zcache"), 0o555); }
    });
    const { threw, result } = await outcomeOf(runAttempts(factory, task(dir), optionsFor(mode, temp, events)));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, edited: edited(dir), m: readFileSync(join(dir, "zcache", "m"), "utf8"),
      skipped: skippedOf(events), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 0, edited: 0, m: "M", skipped: 1, scratchLeft: [] });
    expect(result?.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied", output: "" });
  }, 30_000);
});

describe("runAttempts applying a directory step the kept copy opened, replaced or filled", () => {
  it.skipIf(asRoot).each(modes)("$mode: a read-only real directory the kept copy opened takes the copy's edits and mode", async ({ mode }) => {
    const dir = workspace();
    mkdirSync(join(dir, "zcache"));
    writeFileSync(join(dir, "zcache", "m"), "M");
    chmodSync(join(dir, "zcache"), 0o555);
    const temp = fresh("attempts-integrity-temp-");
    const events: AttemptsEvent[] = [];
    const factory = agents((_ctx, input) => {
      const copy = input.workdir!;
      chmodSync(join(copy, "zcache"), 0o755);
      writeFileSync(join(copy, "zcache", "m"), "edited");
      writeFileSync(join(copy, "zcache", "new"), "N");
    });
    const { threw, result } = await outcomeOf(runAttempts(factory, task(dir), optionsFor(mode, temp, events)));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, skipped: skippedOf(events), zcacheMode: lstatSync(join(dir, "zcache")).mode & 0o777,
      workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 0, skipped: undefined, zcacheMode: 0o755,
        workdir: ["draft:original", "zcache/", "zcache/m:edited", "zcache/new:N"], scratchLeft: [] });
  }, 30_000);

  it.each(modes)("$mode: a baseline directory replaced by the caller blocks all writes", async ({ mode }) => {
    const dir = workspace();
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "x"), "x");
    writeFileSync(join(dir, "d", "y"), "y");
    const temp = fresh("attempts-integrity-temp-");
    const events: AttemptsEvent[] = [];
    let replaced = false;
    const factory = agents((ctx, input) => {
      writeFileSync(join(input.workdir!, "d", "x"), "edited");
      writeFileSync(join(input.workdir!, "draft"), "edited");
      if (ctx.index === 0 && !replaced) {
        replaced = true;
        rmSync(join(dir, "d"), { recursive: true });
        writeFileSync(join(dir, "d"), "userfile");
      }
    });
    const { threw, result } = await outcomeOf(runAttempts(factory, task(dir), optionsFor(mode, temp, events)));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, skipped: skippedOf(events), workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 0, skipped: 1, workdir: ["d:userfile", "draft:original"], scratchLeft: [] });
    expect(result?.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied", output: "" });
  }, 30_000);

  it.each(modes)("$mode: counts nested FIFOs in a rejected new directory", async ({ mode }) => {
    const dir = workspace();
    const temp = fresh("attempts-integrity-temp-");
    const events: AttemptsEvent[] = [];
    const factory = agents((ctx, input) => {
      writeFileSync(join(input.workdir!, "draft"), `copy ${ctx.index}`);
      mkdirSync(join(input.workdir!, "nd", "deep"), { recursive: true });
      writeFileSync(join(input.workdir!, "nd", "deep", "kept"), "k");
      execFileSync("mkfifo", [join(input.workdir!, "nd", "pipe")]);
      execFileSync("mkfifo", [join(input.workdir!, "nd", "deep", "pipe")]);
    });
    const { threw, result } = await outcomeOf(runAttempts(factory, task(dir), optionsFor(mode, temp, events)));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, skipped: skippedOf(events), workdir: treeOf(dir), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 0, skipped: 2, workdir: ["draft:original"], scratchLeft: [] });
    expect(result?.result).toMatchObject({ status: "failed", failureCode: "attempts_not_applied", output: "" });
  }, 30_000);
});
