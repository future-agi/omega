import childProcess from "node:child_process";
import fs, { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promiseHooks } from "node:v8";
import type { TraceEvent } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTaskResult } from "./contract.js";
import { runAttempts, type AttemptFactory, type AttemptsEvent, type AttemptsOptions, type RunAttemptsResult } from "./run-attempts.js";

vi.mock("@omega/core", async (load) => {
  const core = await load<typeof import("@omega/core")>();
  return { ...core, traceEventDetail: (event: TraceEvent) => event.id === "fixture-check"
    ? { arguments: { command: "node check.js" } } : core.traceEventDetail(event) };
});

const dirs: string[] = [];
const stops: (() => void)[] = [];
const limits = { attempts: 2, budgetUsd: 1, budgetMs: 12_000, graderPaths: [] };
const pass = { pass: true, failures: [] };
const check = "node check.js";
type Mode = "isolated" | "own" | "host" | "review";

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "attempts-abort-point-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const dir of dirs.splice(0)) {
    chmodSync(dir, 0o700);
    if (fs.existsSync(join(dir, "existing"))) chmodSync(join(dir, "existing"), 0o700);
    rmSync(dir, { force: true, recursive: true });
  }
});

type Blocked = "all" | "nested";
function readonlyDirs(dir: string, blocked?: Blocked): string[] {
  return blocked === "all" ? [join(dir, "existing"), dir] : blocked === "nested" ? [join(dir, "existing")] : [];
}

function seed(dir: string, blocked?: Blocked) {
  writeFileSync(join(dir, "a"), "old a");
  writeFileSync(join(dir, "b"), "old b");
  writeFileSync(join(dir, "obsolete"), "remove this");
  writeFileSync(join(dir, "check.js"), "process.exitCode = 0;\n");
  mkdirSync(join(dir, "existing"));
  writeFileSync(join(dir, "existing", "note"), "old note");
  for (const path of readonlyDirs(dir, blocked)) chmodSync(path, 0o555);
}

function edit(dir: string, reviewer: boolean, blocked?: Blocked) {
  for (const path of readonlyDirs(dir, blocked).reverse()) chmodSync(path, 0o755);
  writeFileSync(join(dir, "a"), "new a");
  writeFileSync(join(dir, "b"), "new b");
  rmSync(join(dir, "obsolete"));
  writeFileSync(join(dir, "existing", "note"), "new note");
  // The critic's textual edit format accepts new files inside an existing directory, but not new directories.
  const added = reviewer ? "existing" : "created";
  if (!reviewer) mkdirSync(join(dir, added));
  writeFileSync(join(dir, added, "addition"), "added");
  for (const path of readonlyDirs(dir, blocked)) chmodSync(path, 0o555);
}

function snapshot(dir: string, rel = ""): string[] {
  const path = join(dir, rel);
  const stat = lstatSync(path);
  const mode = (stat.mode & 0o7777).toString(8);
  if (!stat.isDirectory()) return [`${rel}:${mode}:${readFileSync(path).toString("hex")}`];
  return [`${rel}/:${mode}`, ...readdirSync(path).sort().flatMap(name => snapshot(dir, join(rel, name)))];
}

function result(taskId: string, status: AgentTaskResult["status"] = "completed", output = "done"): AgentTaskResult {
  return { taskId, status, output, turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 };
}

function fixture(mode: Mode, settings: { blocked?: Blocked; unverified?: boolean; failed?: boolean } = {}) {
  const { blocked, unverified = false, failed = false } = settings;
  const reviewer = mode === "host" || mode === "review";
  const dir = fresh(), expected = fresh();
  seed(dir, blocked);
  seed(expected, blocked);
  edit(expected, reviewer, blocked);
  const before = snapshot(dir), full = snapshot(expected);
  const controller = new AbortController();
  const events: AttemptsEvent[] = [];
  const state = { copy: "", pristine: "", hits: 0, workers: 0, critics: 0 };
  const stop = () => {
    state.hits++;
    if (state.hits === 1) controller.abort(new Error("abort probe"));
  };
  const run = (hooks: {
    workerDone?: () => void;
    readOutput?: () => void;
    peerAbort?: () => void;
    critic?: NonNullable<AttemptsOptions["critic"]>;
    reviewStart?: () => void;
    event?: (event: AttemptsEvent) => void;
    graderPaths?: string[];
  } = {}) => {
    const factory: AttemptFactory = (ctx) => {
      if (ctx.index === 1 && hooks.peerAbort) ctx.signal.addEventListener("abort", hooks.peerAbort, { once: true });
      return {
        async runTask(input) {
          state.workers++;
          if (ctx.index === 1) return result(input.taskId, "failed");
          state.copy = input.workdir!;
          state.pristine = join(dirname(state.copy), "pristine");
          edit(state.copy, reviewer, blocked);
          if (!reviewer && !unverified) {
            const event: TraceEvent = { id: "fixture-check", runId: "abort", traceId: "abort",
              kind: "tool.started", timestamp: "2026-01-01T00:00:00Z", data: { name: "shell" } };
            for (const sink of ctx.traceSinks) sink.record(event);
          }
          hooks.workerDone?.();
          const done = result(input.taskId, failed ? "failed" : "completed");
          if (hooks.readOutput) Object.defineProperty(done, "output", { get() { hooks.readOutput!(); return "done"; }, enumerable: true });
          return done;
        },
        createCriticAgent: () => ({ async runTask(input) {
          state.critics++;
          hooks.reviewStart?.();
          return result(input.taskId, "completed", '{"verdict":"PASS","failures":[]}');
        } })
      };
    };
    const options: AttemptsOptions = {
      ...limits,
      ...(mode === "own" || mode === "host" ? { swarm: true } : mode === "review" ? { swarm: { critic: "review" } } : {}),
      ...(mode === "host" ? { critic: async (goal, changes) => {
        state.critics++;
        return hooks.critic?.(goal, changes) ?? pass;
      } } : {}),
      ...(hooks.graderPaths ? { graderPaths: hooks.graderPaths } : {}),
      onEvent(event) { events.push(event); hooks.event?.(event); }
    };
    return runAttempts(factory, { taskId: "abort", goal: "Revise the files", workdir: dir, signal: controller.signal }, options);
  };
  return { before, full, dir, stop, run, state, events, signal: controller.signal };
}
type Fixture = ReturnType<typeof fixture>;

type Outcome = "untouched" | "fully-applied";
function assertOutcome(f: Fixture, run: RunAttemptsResult, expected?: Outcome) {
  expect(f.state.hits, "the requested injection point must be reached once").toBe(1);
  expect(f.signal.aborted).toBe(true);
  const after = snapshot(f.dir);
  const untouched = JSON.stringify(after) === JSON.stringify(f.before);
  const outcome = untouched ? "untouched" : JSON.stringify(after) === JSON.stringify(f.full) ? "fully-applied" : "HALF-APPLIED";
  const message = `workdir classified as ${outcome}; status=${run.result.status}`;
  expect(outcome, message).not.toBe("HALF-APPLIED");
  if (expected !== undefined) expect(outcome, message).toBe(expected);
  if (untouched) expect(run.result.status, "completed without applying any workdir edits").not.toBe("completed");
}

// The V8 hook fires after the named promise settles and before its awaiting continuation takes a turn.
// Match the creator, not a fixed number of turns in the surrounding promise chain.
function settled(f: Fixture, maker: RegExp, { beforeWorkers = false } = {}) {
  let target: Promise<unknown> | undefined;
  const disable = promiseHooks.createHook({
    init(p, parent) {
      if (target !== undefined || parent !== undefined || (!beforeWorkers && f.state.copy === "")) return;
      const callers = new Error().stack?.split("\n").slice(2).filter(frame => !frame.includes("node:internal/promise_hooks")).slice(0, 2).join("\n") ?? "";
      if (maker.test(callers)) target = p;
    },
    settled(p) { if (p === target) f.stop(); }
  });
  stops.push(() => { disable(); });
}
const allInRun = /at Function\.all[^\n]*\n[^\n]* at (?:Module\.)?runAttempts \(/;

function checkPending(f: Fixture) {
  const spawn = childProcess.spawn;
  vi.spyOn(childProcess, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    if (args[0] === "bash" && args[1]?.[1] === check) child.once("spawn", f.stop);
    return child;
  }) as typeof spawn);
  syncBuiltinESMExports();
}

// A synchronous boundary has no microtask checkpoint. Abort from the real filesystem call, without replacing its effect.
function fsPoint<K extends "accessSync" | "chmodSync" | "cpSync" | "lstatSync" | "opendirSync" | "readdirSync" | "rmSync">(
  name: K, f: Fixture, matches: (args: unknown[], stack: string) => boolean, { nth = 1, after = false, inject = f.stop } = {}
) {
  let hits = 0;
  const real = fs[name] as (...args: never[]) => unknown;
  vi.spyOn(fs, name).mockImplementation(((...args: never[]) => {
    const fire = f.state.copy !== "" && f.state.hits === 0 && matches(args, new Error().stack ?? "") && ++hits === nth;
    if (fire && !after) inject();
    const value = real(...args);
    if (fire && after) inject();
    return value;
  }) as never);
  syncBuiltinESMExports();
}

function digest(f: Fixture, side: "pristine" | "copy", nth: number) {
  // Numbered among root scans after the first worker starts; the initial snapshot digest is before that.
  fsPoint("opendirSync", f, ([path], stack) => path === f.state[side] && stack.includes("treeDigest"), { nth });
}

const U = "untouched", F = "fully-applied";

describe("task.signal abort across attempt selection and apply", () => {
  it.each(["isolated", "own", "host"] as const)("abort while joining workers (%s)", async mode => {
    const f = fixture(mode);
    assertOutcome(f, await f.run({ workerDone: () => queueMicrotask(f.stop) }), U);
    expect(f.state.workers).toBe(2);
  });

  it.each(["isolated", "own"] as const)("abort with runCheck pending (%s)", async mode => {
    const f = fixture(mode);
    checkPending(f);
    assertOutcome(f, await f.run(), U);
  });

  const promises = [
    { name: "runCheck settled / own-check await", make: /at new Promise[^\n]*\n[^\n]* at runCheck \(/, outcome: F },
    { name: "evaluateOwnChecks settled / enclosing await", make: /[^\n]* at evaluateOwnChecks \([^\n]*\n[^\n]* at (?:verify|[^\n]*run-attempts\.ts)/, outcome: F },
  ] as const;
  for (const mode of ["isolated", "own"] as const) {
    it.each(promises)(`abort as $name (${mode})`, async ({ make, outcome }) => {
      const f = fixture(mode);
      settled(f, make);
      assertOutcome(f, await f.run(), outcome);
    });
  }

  it("aborts as the post-attempt own-check Promise.all settles", async () => {
    const f = fixture("isolated");
    settled(f, allInRun);
    assertOutcome(f, await f.run(), F);
  });

  it("aborts as all swarm workers have verified and joined", async () => {
    const f = fixture("host");
    settled(f, allInRun, { beforeWorkers: true });
    const run = await f.run();
    expect(run.attempts.swarm?.promotedIndex).toBe(0);
    assertOutcome(f, run, F);
  });

  it("aborts during a pending host critic verdict", async () => {
    const f = fixture("host");
    const run = await f.run({ critic: () => new Promise(resolve => queueMicrotask(() => { f.stop(); resolve(pass); })) });
    expect(f.state.critics).toBe(1);
    assertOutcome(f, run, U);
  });

  it("aborts after the host critic verdict settles, before the verifier resumes", async () => {
    const f = fixture("host");
    settled(f, /at new Promise[^\n]*\n[^\n]* at raceAbort \(/);
    assertOutcome(f, await f.run(), U);
  });

  it("aborts inside the scripted built-in reviewer", async () => {
    const f = fixture("review");
    const run = await f.run({ reviewStart: f.stop });
    expect(f.state.critics).toBe(1);
    assertOutcome(f, run, U);
  });

  it("aborts as the built-in reviewer's wrapper settles", async () => {
    const f = fixture("review");
    settled(f, /[^\n]* at critic \([^\n]*\n[^\n]* at verify \(/);
    assertOutcome(f, await f.run(), U);
  });

  it("aborts before the queued nomination decision", async () => {
    const f = fixture("host");
    const schedule = globalThis.setImmediate;
    vi.spyOn(globalThis, "setImmediate").mockImplementation(((cb: () => void, ...args: unknown[]) => {
      if (new Error().stack?.includes("at nominate (")) return schedule(() => { f.stop(); cb(); });
      return Reflect.apply(schedule, globalThis, [cb, ...args]);
    }) as typeof setImmediate);
    assertOutcome(f, await f.run(), U);
  });

  it("aborts during promotion's synchronous peer notification", async () => {
    const f = fixture("host");
    const run = await f.run({ peerAbort: () => { if (!f.signal.aborted) f.stop(); } });
    expect(run.attempts.swarm?.promotedIndex).toBe(0);
    assertOutcome(f, run, F);
  });

  it("aborts as the nomination promise settles", async () => {
    const f = fixture("host");
    settled(f, /at new Promise[^\n]*\n[^\n]* at nominate \(/);
    assertOutcome(f, await f.run(), F);
  });

  it("aborts as verify settles before the worker continuation rejoins", async () => {
    const f = fixture("host");
    settled(f, /[^\n]* at verify \([^\n]*\n[^\n]* at [^\n]*run-attempts\.ts/);
    assertOutcome(f, await f.run(), F);
  });

  it.each([
    { label: "isolated pre-check baseline", mode: "isolated", side: "pristine", nth: 1, outcome: U },
    { label: "isolated own-check approval capture", mode: "isolated", side: "copy", nth: 1, outcome: F },
    { label: "isolated pre-choose baseline", mode: "isolated", side: "pristine", nth: 2, outcome: F },
    { label: "isolated apply approval", mode: "isolated", side: "copy", nth: 2, outcome: F },
    { label: "swarm own-check initial baseline", mode: "own", side: "pristine", nth: 1, outcome: U },
    { label: "swarm own-check approval capture", mode: "own", side: "copy", nth: 1, outcome: F },
    { label: "swarm own-check decision baseline", mode: "own", side: "pristine", nth: 2, outcome: F },
    { label: "swarm own-check decision approval", mode: "own", side: "copy", nth: 2, outcome: F },
    { label: "swarm own-check pre-selection baseline", mode: "own", side: "pristine", nth: 3, outcome: F },
    { label: "swarm own-check apply approval", mode: "own", side: "copy", nth: 3, outcome: F },
    { label: "host critic initial baseline", mode: "host", side: "pristine", nth: 1, outcome: U },
    { label: "host critic baseline after reading edits", mode: "host", side: "pristine", nth: 2, outcome: U },
    { label: "host decision baseline before edit re-read", mode: "host", side: "pristine", nth: 3, outcome: U },
    { label: "host decision baseline after edit re-read", mode: "host", side: "pristine", nth: 4, outcome: U },
    { label: "host pre-selection baseline", mode: "host", side: "pristine", nth: 5, outcome: F },
    { label: "host apply baseline before edit re-read", mode: "host", side: "pristine", nth: 6, outcome: F },
    { label: "host apply baseline after edit re-read", mode: "host", side: "pristine", nth: 7, outcome: F },
  ] as const)("aborts during the $label digest", async ({ mode, side, nth, outcome }) => {
    const f = fixture(mode);
    digest(f, side, nth);
    assertOutcome(f, await f.run(), outcome);
  });

  it.each([{ scan: "critic input", nth: 1, outcome: U }, { scan: "decision", nth: 2, outcome: U },
    { scan: "apply approval", nth: 3, outcome: F }] as const)("aborts during the host $scan change scan", async ({ nth, outcome }) => {
    const f = fixture("host");
    fsPoint("lstatSync", f, ([path], stack) => String(path).endsWith(`/${basename(f.state.copy)}`) && stack.includes("at manifest ("), { nth });
    assertOutcome(f, await f.run(), outcome);
  });

  it("aborts during choose's fallback tree comparison", async () => {
    const f = fixture("isolated", { unverified: true, failed: true });
    fsPoint("readdirSync", f, ([path], stack) => path === f.state.copy && stack.includes("at sameTree ("));
    assertOutcome(f, await f.run(), U);
  });

  it("aborts during the swarm own-check apply capture's nested digest", async () => {
    const f = fixture("own");
    fsPoint("opendirSync", f, ([path], stack) => path === join(f.state.copy, "existing") &&
      /at treeDigest [^\n]*\n[^\n]* at (?:Module\.)?runAttempts \(/.test(stack));
    const run = await f.run();
    assertOutcome(f, run, F);
    expect(run.result.status).toBe("completed");
  });

  it.each([false, true])("aborts while validating the kept copy root (approved: %s)", async approved => {
    const f = fixture("isolated", { unverified: !approved });
    fsPoint("lstatSync", f, ([path], stack) => {
      if (path !== f.state.copy) return false;
      const frames = stack.split("\n").filter(frame => frame.includes("/run-attempts.ts:"));
      return approved ? /at treeDigest \(/.test(frames[0] ?? "") && /at (?:Module\.)?runAttempts \(/.test(frames[1] ?? "")
        : /at (?:Module\.)?runAttempts \(/.test(frames[0] ?? "");
    });
    const run = await f.run();
    assertOutcome(f, run, approved ? F : U);
    if (approved) expect(run.result.status).toBe("completed");
  });

  it.each([false, true])("aborts after planning a target clear (approved: %s)", async approved => {
    const f = fixture("isolated", { unverified: !approved });
    fsPoint("lstatSync", f, ([path], stack) => path === join(f.dir, "obsolete") && stack.includes("at canFree ("), { after: true });
    assertOutcome(f, await f.run(), approved ? F : U);
  });

  it("aborts from the grader-path event before selection", async () => {
    const f = fixture("isolated");
    assertOutcome(f, await f.run({ graderPaths: [fresh()], event: event => { if (event.kind === "attempts.grader_path_present") f.stop(); } }), U);
  });

  it("aborts from the pristine refusal event without applying the copy", async () => {
    const f = fixture("isolated");
    assertOutcome(f, await f.run({ workerDone: () => chmodSync(f.state.pristine, 0o755),
      event: event => { if (event.kind === "attempts.pristine_changed") f.stop(); } }), U);
  });

  it("aborts from the approval refusal event without applying the copy", async () => {
    const f = fixture("isolated");
    fsPoint("opendirSync", f, ([path], stack) => path === f.state.copy && stack.includes("treeDigest"), {
      nth: 2, inject() { throw new Error("fixture: approval recheck is unreadable"); }
    });
    assertOutcome(f, await f.run({ event: event => { if (event.kind === "attempts.apply_skipped") f.stop(); } }), U);
  });

  it.each([
    { operation: "lstatSync", path: "a", arg: 0, name: "apply entry before its first target clear", frame: "clearTarget", after: false },
    { operation: "rmSync", path: "a", arg: 0, name: "replacement target removed", frame: "removeEntry", after: true },
    { operation: "cpSync", path: "a", arg: 1, name: "first replacement copied", frame: "applyChanges", after: true },
    { operation: "chmodSync", path: "a", arg: 0, name: "first replacement mode set", frame: "applyChanges", after: true },
    { operation: "cpSync", path: "created", arg: 1, name: "new directory copied", frame: "copyTree", after: true },
    { operation: "cpSync", path: "existing/note", arg: 1, name: "nested edit copied", frame: "applyChanges", after: true },
    { operation: "rmSync", path: "obsolete", arg: 0, name: "deletion applied", frame: "removeEntry", after: true },
  ] as const)("aborts at $name without interrupting the synchronous writes", async ({ operation, path, arg, frame, after }) => {
    const f = fixture("isolated", { unverified: true });
    fsPoint(operation, f, (args, stack) => args[arg] === join(f.dir, path) && stack.includes(`at ${frame} (`), { after });
    assertOutcome(f, await f.run(), F);
  });

  it("aborts during returned result assembly after writing the full plan", async () => {
    const f = fixture("isolated");
    assertOutcome(f, await f.run({ readOutput: f.stop }), F);
  });

  it.skipIf(process.getuid?.() === 0)("does not leave a partial tree after abort with a preflight-skipped nested edit", async () => {
    const f = fixture("isolated", { blocked: "nested" });
    fsPoint("lstatSync", f, ([path], stack) => path === join(f.dir, "existing", "note") && stack.includes("at canFree ("), { after: true });
    const run = await f.run();
    expect(f.events).toContainEqual({ kind: "attempts.apply_skipped", count: 1 });
    assertOutcome(f, run, U);
    expect(run.result).toMatchObject({ status: "canceled", failureCode: "aborted" });
    expect(run.attempts.selectedIndex).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)("does not report completion after abort at approval recheck when every edit is skipped", async () => {
    const f = fixture("isolated", { blocked: "all" });
    digest(f, "copy", 2);
    const run = await f.run();
    expect(f.events).toContainEqual({ kind: "attempts.apply_skipped", count: 5 });
    assertOutcome(f, run, U);
    expect(run.result).toMatchObject({ status: "canceled", failureCode: "aborted" });
    expect(run.attempts.selectedIndex).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)("does not report completion after abort in the apply skip event when nothing was written", async () => {
    const f = fixture("isolated", { blocked: "all" });
    const run = await f.run({ event: event => { if (event.kind === "attempts.apply_skipped") f.stop(); } });
    expect(f.events).toContainEqual({ kind: "attempts.apply_skipped", count: 5 });
    assertOutcome(f, run, U);
    expect(run.result).toMatchObject({ status: "canceled", failureCode: "aborted" });
    expect(run.attempts.selectedIndex).toBe(0);
  });
});
