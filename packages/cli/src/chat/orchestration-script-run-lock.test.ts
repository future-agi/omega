import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore, InMemoryOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import type { OrchestrationProcessProbe, OrchestrationRunLockHolder } from "./orchestration-script-journal.js";
import type { OrchestrationLaneLauncher, OrchestrationLaneOutcome, OrchestrationLaneRequest } from "./orchestration-script-lanes.js";
import { FakeLaneLauncher, RUN_A, RUN_B, runTestScript, startTestRun, throwingLauncher, waitUntil } from "./orchestration-script.test-helper.js";

/** Pauses a named caller of open/unlink at a chosen call, or adds a 0-2 ms delay to each call, to order recoverers. */
interface FsGates {
  readonly actor: { run<T>(name: string, fn: () => T): T; getStore(): string | undefined };
  readonly pauses: FsPause[];
  jitter: boolean;
}
interface FsPause {
  readonly actor: string;
  readonly op: string;
  readonly match: (target: string, flags: unknown) => boolean;
  readonly nth: number;
  seen: number;
  readonly reached: Promise<void>;
  readonly markReached: () => void;
  readonly resumed: Promise<void>;
  readonly resume: () => void;
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const gates: FsGates = { actor: new AsyncLocalStorage<string>(), pauses: [], jitter: false };
  (globalThis as Record<string, unknown>).__runLockFsGates = gates;
  const wrap = <F extends (...args: never[]) => Promise<unknown>>(op: string, fn: F): F =>
    (async (...args: Parameters<F>) => {
      if (gates.jitter) await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 3)));
      const actor = gates.actor.getStore();
      for (const pause of actor === undefined ? [] : gates.pauses) {
        if (pause.actor !== actor || pause.op !== op || !pause.match(String(args[0]), args[1])) continue;
        pause.seen += 1;
        if (pause.seen === pause.nth) {
          pause.markReached();
          await pause.resumed;
        }
      }
      return await fn(...args);
    }) as F;
  const wrapped = { ...real, open: wrap("open", real.open), unlink: wrap("unlink", real.unlink) };
  return { ...wrapped, default: wrapped };
});

const fsGates = (): FsGates => (globalThis as Record<string, unknown>).__runLockFsGates as FsGates;

function pauseAt(actor: string, op: string, match: FsPause["match"], nth = 1): FsPause {
  let markReached!: () => void;
  let resume!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  const resumed = new Promise<void>((resolve) => { resume = resolve; });
  const pause: FsPause = { actor, op, match, nth, seen: 0, reached, markReached, resumed, resume };
  fsGates().pauses.push(pause);
  return pause;
}

async function reachedWithin(pause: FsPause, what: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([pause.reached, new Promise<void>((_, reject) => { timer = setTimeout(() => reject(new Error(`not reached: ${what}`)), 3_000); })]);
  clearTimeout(timer);
}

/** The claim file a recoverer creates before it removes the stale lock file holding `token`. */
const claimPathFor = (file: string, token: string): string => `${file}.${createHash("sha256").update(`held:${token}`).digest("hex").slice(0, 32)}.claim`;

/** The lock API of the journal module; a missing export fails the test that needs it by name. */
async function lockApi() {
  const journal = await import("./orchestration-script-journal.js");
  for (const name of ["ORCHESTRATION_RUN_LOCK_FILE", "orchestrationRunLockPath", "acquireOrchestrationRunLock", "OrchestrationRunLockedError", "defaultOrchestrationProcessProbe"]) {
    if (!(name in journal)) throw new Error(`orchestration-script-journal.ts does not export ${name}`);
  }
  return journal;
}

const SELF = { pid: process.pid, startTime: "self-start" } as const;

/** A probe that knows this process (as SELF) and the start times in `table`; any other pid has no process. */
function fakeProbe(table: Readonly<Record<number, string>> = {}): OrchestrationProcessProbe {
  return {
    self: () => ({ ...SELF }),
    startTimeOf: (pid) => (pid === SELF.pid ? SELF.startTime : table[pid])
  };
}

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-run-lock-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  fsGates().pauses.length = 0;
  fsGates().jitter = false;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function holder(fields: Partial<OrchestrationRunLockHolder> & { readonly pid: number; readonly startTime: string }): OrchestrationRunLockHolder {
  return { runId: RUN_A, token: "token-of-the-earlier-holder", acquiredAt: "2026-01-01T00:00:00.000Z", ...fields };
}

async function readHolder(lockPath: string): Promise<OrchestrationRunLockHolder> {
  return JSON.parse(await readFile(lockPath, "utf8")) as OrchestrationRunLockHolder;
}

/** An inline host that counts open() calls. */
async function countingHost(): Promise<{ readonly host: OrchestrationInterpreterHost; readonly opens: () => number }> {
  const { createInlineInterpreterHost } = await import("./orchestration-script-inline-host.test-helper.js");
  const inner = createInlineInterpreterHost();
  let opens = 0;
  return {
    opens: () => opens,
    host: {
      kind: "inline",
      async open(input, options) {
        opens += 1;
        return await inner.open(input, options);
      }
    }
  };
}

async function headers(journal: OmegaDurableTaskJournalStore, runId = RUN_A): Promise<number> {
  return (await journal.list({ epochId: runId })).filter((record) => record.stepId.startsWith("run/attempt/")).length;
}

const ONE = "return await agent('x');";

describe("orchestration run lock: paths and the default probe", () => {
  it("names run.lock next to the journal", async () => {
    const { ORCHESTRATION_RUN_LOCK_FILE, orchestrationRunLockPath } = await lockApi();
    expect(ORCHESTRATION_RUN_LOCK_FILE).toBe("run.lock");
    expect(orchestrationRunLockPath(path.join("/w", ".omega", "orchestration-scripts", RUN_A, "journal.json")))
      .toBe(path.join("/w", ".omega", "orchestration-scripts", RUN_A, "run.lock"));
  });

  it("the default probe reports this process with a stable start time and no start time for an exited pid", async () => {
    const { defaultOrchestrationProcessProbe } = await lockApi();
    const self = defaultOrchestrationProcessProbe.self();
    expect(self.pid).toBe(process.pid);
    expect(typeof self.startTime).toBe("string");
    expect(self.startTime.length).toBeGreaterThan(0);
    expect(defaultOrchestrationProcessProbe.startTimeOf(process.pid)).toBe(self.startTime);
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    expect(typeof exited).toBe("number");
    expect(defaultOrchestrationProcessProbe.startTimeOf(exited)).toBeUndefined();
  });
});

describe("orchestration run lock: acquire and release", () => {
  it("acquire writes the holder to a 0600 file in a 0700 directory and release removes it", async () => {
    const { acquireOrchestrationRunLock } = await lockApi();
    const dir = await tempDir();
    const lockPath = path.join(dir, "nested", RUN_A, "run.lock");
    const lock = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() });
    expect(lock.path).toBe(lockPath);
    expect(lock.holder).toMatchObject({ pid: SELF.pid, startTime: SELF.startTime, runId: RUN_A });
    expect(typeof lock.holder.token).toBe("string");
    expect(lock.holder.token.length).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(lock.holder.acquiredAt))).toBe(false);
    expect(await readHolder(lockPath)).toEqual(lock.holder);
    expect((await stat(lockPath)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(lockPath))).mode & 0o777).toBe(0o700);
    await lock.release();
    expect(existsSync(lockPath)).toBe(false);
    await expect(lock.release()).resolves.toBeUndefined();
  });

  it("a second acquire on a held path is refused with run_locked naming the holder pid", async () => {
    const { acquireOrchestrationRunLock, OrchestrationRunLockedError } = await lockApi();
    const lockPath = path.join(await tempDir(), "run.lock");
    const first = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() });
    const refused = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() }).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(OrchestrationRunLockedError);
    const error = refused as InstanceType<typeof OrchestrationRunLockedError>;
    expect(error.code).toBe("run_locked");
    expect(error.holder?.pid).toBe(SELF.pid);
    expect(error.holder?.token).toBe(first.holder.token);
    expect(error.message).toContain(String(SELF.pid));
    expect((await readHolder(lockPath)).token).toBe(first.holder.token);
    await first.release();
    const again = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() });
    await again.release();
  });

  it("recovers a stale lock whose holder process is gone", async () => {
    const { acquireOrchestrationRunLock } = await lockApi();
    const lockPath = path.join(await tempDir(), "run.lock");
    await writeFile(lockPath, JSON.stringify(holder({ pid: 4_000_001, startTime: "boot-1" })), { mode: 0o600 });
    const lock = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() });
    expect(lock.holder.token).not.toBe("token-of-the-earlier-holder");
    expect((await readHolder(lockPath)).token).toBe(lock.holder.token);
    await lock.release();
  });

  it("recovers a lock whose pid is alive with a different start time (pid reuse)", async () => {
    const { acquireOrchestrationRunLock } = await lockApi();
    const lockPath = path.join(await tempDir(), "run.lock");
    await writeFile(lockPath, JSON.stringify(holder({ pid: 4242, startTime: "boot-1" })), { mode: 0o600 });
    const lock = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe({ 4242: "boot-2" }) });
    expect((await readHolder(lockPath)).token).toBe(lock.holder.token);
    await lock.release();
  });

  it("does not recover a live holder whose start time matches", async () => {
    const { acquireOrchestrationRunLock, OrchestrationRunLockedError } = await lockApi();
    const lockPath = path.join(await tempDir(), "run.lock");
    await writeFile(lockPath, JSON.stringify(holder({ pid: 4242, startTime: "boot-1" })), { mode: 0o600 });
    const refused = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe({ 4242: "boot-1" }) }).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(OrchestrationRunLockedError);
    expect((refused as { code?: unknown }).code).toBe("run_locked");
    expect((refused as { holder?: OrchestrationRunLockHolder }).holder?.pid).toBe(4242);
    expect((refused as Error).message).toContain("4242");
    expect((await readHolder(lockPath)).token).toBe("token-of-the-earlier-holder");
  });

  it("a corrupt or empty lock file that is fresh is treated as held", async () => {
    const { acquireOrchestrationRunLock, OrchestrationRunLockedError } = await lockApi();
    for (const content of ["{not json", ""]) {
      const lockPath = path.join(await tempDir(), "run.lock");
      await writeFile(lockPath, content, { mode: 0o600 });
      const refused = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() }).then(() => undefined, (error: unknown) => error);
      expect(refused).toBeInstanceOf(OrchestrationRunLockedError);
      expect((refused as { code?: unknown }).code).toBe("run_locked");
      expect(await readFile(lockPath, "utf8")).toBe(content);
    }
  });

  it("a corrupt lock file older than 60 seconds is recovered", async () => {
    const { acquireOrchestrationRunLock } = await lockApi();
    const lockPath = path.join(await tempDir(), "run.lock");
    await writeFile(lockPath, "{not json", { mode: 0o600 });
    const old = new Date(Date.now() - 120_000);
    await utimes(lockPath, old, old);
    const lock = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() });
    expect((await readHolder(lockPath)).token).toBe(lock.holder.token);
    await lock.release();
  });

  it("a stale recovery claim left by a crashed recoverer is itself recovered", async () => {
    const { acquireOrchestrationRunLock } = await lockApi();
    const dir = await tempDir();
    const lockPath = path.join(dir, "run.lock");
    await writeFile(lockPath, JSON.stringify(holder({ pid: 4_000_001, startTime: "boot-1" })), { mode: 0o600 });
    await writeFile(claimPathFor(lockPath, "token-of-the-earlier-holder"), JSON.stringify(holder({ pid: 4_000_002, startTime: "boot-1", token: "crashed-recoverer" })), { mode: 0o600 });
    const lock = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() });
    expect((await readHolder(lockPath)).token).toBe(lock.holder.token);
    expect(await readdir(dir)).toEqual(["run.lock"]);
    await lock.release();
  });

  it("three recoverers and a crashed claim: one holds the lock, and a recoverer that judged the crashed claim stale removes no fresh claim", async () => {
    const { acquireOrchestrationRunLock, OrchestrationRunLockedError } = await lockApi();
    const dir = await tempDir();
    const lockPath = path.join(dir, "run.lock");
    const claimPath = claimPathFor(lockPath, "crashed-holder");
    await writeFile(lockPath, JSON.stringify(holder({ pid: 4_000_001, startTime: "boot-1", token: "crashed-holder" })), { mode: 0o600 });
    await writeFile(claimPath, JSON.stringify(holder({ pid: 4_000_002, startTime: "boot-1", token: "crashed-recoverer" })), { mode: 0o600 });
    const probe = fakeProbe();
    const acquire = (actor: string) => fsGates().actor.run(actor, () => acquireOrchestrationRunLock(lockPath, RUN_A, { probe }))
      .then((lock) => ({ ok: true as const, lock }), (error: unknown) => ({ ok: false as const, error }));

    // B judges the crashed claim stale and stops before it claims that claim.
    const bBeforeClaim = pauseAt("B", "open", (target, flags) => target === claimPathFor(claimPath, "crashed-recoverer") && flags === "wx");
    // A removes the crashed claim, creates its own claim and stops under it, before it re-reads the lock.
    const aUnderClaim = pauseAt("A", "open", (target, flags) => target === lockPath && flags === "r", 2);
    const pB = acquire("B");
    await reachedWithin(bBeforeClaim, "B before its claim");
    const pA = acquire("A");
    await reachedWithin(aUnderClaim, "A under its claim");
    // B goes on: the claim it judged stale is gone, and A's fresh claim is left in place.
    bBeforeClaim.resume();
    const b = await pB;
    expect(existsSync(claimPath)).toBe(true);
    // C arrives while A holds its claim.
    const c = await acquire("C");
    aUnderClaim.resume();
    const a = await pA;

    expect(a.ok).toBe(true);
    for (const lost of [b, c]) {
      expect(lost.ok).toBe(false);
      expect((lost as { error: unknown }).error).toBeInstanceOf(OrchestrationRunLockedError);
    }
    if (!a.ok) return;
    expect((await readHolder(lockPath)).token).toBe(a.lock.holder.token);
    // No claim outlives its recoverer.
    expect(await readdir(dir)).toEqual(["run.lock"]);
    await a.lock.release();

    // A later stale lock of the run is recoverable by this (live) process.
    await writeFile(lockPath, JSON.stringify(holder({ pid: 4_000_003, startTime: "boot-1", token: "crashed-later" })), { mode: 0o600 });
    const later = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe });
    expect((await readHolder(lockPath)).token).toBe(later.holder.token);
    await later.release();
  });

  it("over randomly ordered file calls, at most one of four recoverers holds the lock and it is the lock on disk", async () => {
    const { acquireOrchestrationRunLock, OrchestrationRunLockedError } = await lockApi();
    for (let round = 0; round < 60; round += 1) {
      const lockPath = path.join(await tempDir(), "run.lock");
      await writeFile(lockPath, JSON.stringify(holder({ pid: 4_000_001, startTime: "boot-1", token: "crashed-holder" })), { mode: 0o600 });
      await writeFile(claimPathFor(lockPath, "crashed-holder"), JSON.stringify(holder({ pid: 4_000_002, startTime: "boot-1", token: "crashed-recoverer" })), { mode: 0o600 });
      fsGates().jitter = true;
      const results = await Promise.allSettled(Array.from({ length: 4 }, () => acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() })));
      fsGates().jitter = false;
      const won = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
      expect(won.length).toBeLessThanOrEqual(1);
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason).toBeInstanceOf(OrchestrationRunLockedError);
      }
      if (won[0] !== undefined) {
        expect((await readHolder(lockPath)).token).toBe(won[0].holder.token);
        await won[0].release();
      }
    }
  }, 60_000);

  it("release removes the file only while it holds this lock's token", async () => {
    const { acquireOrchestrationRunLock } = await lockApi();
    const lockPath = path.join(await tempDir(), "run.lock");
    const lock = await acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() });
    const other = holder({ pid: 4242, startTime: "boot-1", token: "another-driver" });
    await writeFile(lockPath, JSON.stringify(other), { mode: 0o600 });
    await lock.release();
    expect(existsSync(lockPath)).toBe(true);
    expect((await readHolder(lockPath)).token).toBe("another-driver");
  });

  it("of eight concurrent recoverers of one stale lock exactly one wins", async () => {
    const { acquireOrchestrationRunLock, OrchestrationRunLockedError } = await lockApi();
    const lockPath = path.join(await tempDir(), "run.lock");
    await writeFile(lockPath, JSON.stringify(holder({ pid: 4_000_001, startTime: "boot-1" })), { mode: 0o600 });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => acquireOrchestrationRunLock(lockPath, RUN_A, { probe: fakeProbe() })));
    const won = results.filter((result) => result.status === "fulfilled");
    const lost = results.filter((result) => result.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(7);
    for (const result of lost) {
      expect(result.reason).toBeInstanceOf(OrchestrationRunLockedError);
      expect((result.reason as { code?: unknown }).code).toBe("run_locked");
    }
    const winner = (won[0] as PromiseFulfilledResult<{ holder: OrchestrationRunLockHolder; release(): Promise<void> }>).value;
    expect((await readHolder(lockPath)).token).toBe(winner.holder.token);
    expect(existsSync(`${lockPath}.recover`)).toBe(false);
    await winner.release();
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe("orchestration run lock: one driver per run", () => {
  it("a second driver over a file journal is refused run_locked and touches nothing while the first runs", async () => {
    const dir = await tempDir();
    const journalPath = path.join(dir, RUN_A, "journal.json");
    const lockPath = path.join(dir, RUN_A, "run.lock");
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const first = await startTestRun({ script: ONE, launcher, journal: new FileOmegaDurableTaskJournalStore(journalPath) });
    await waitUntil(() => launcher.open.length === 1);
    expect(existsSync(lockPath)).toBe(true);
    expect((await readHolder(lockPath)).pid).toBe(process.pid);

    const secondJournal = new FileOmegaDurableTaskJournalStore(journalPath);
    const before = await secondJournal.list();
    const never = throwingLauncher();
    const counted = await countingHost();
    const second = await runTestScript({ script: ONE, launcher: never, journal: secondJournal, host: counted.host });
    expect(second.status).toBe("refused");
    expect(second.reason).toBe("run_locked");
    expect(second.error).toContain(String(process.pid));
    expect(never.calls()).toBe(0);
    expect(counted.opens()).toBe(0);
    expect(second.counts.launched).toBe(0);
    expect(await secondJournal.list()).toEqual(before);
    expect(await headers(secondJournal)).toBe(1);

    launcher.settlePrompt("x");
    const done = await first.handle.settled;
    expect(done.status).toBe("done");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("an explicit lockPath excludes a second driver even over a different journal object", async () => {
    const lockPath = path.join(await tempDir(), "run.lock");
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const first = await startTestRun({ script: ONE, launcher, extra: { lockPath } });
    await waitUntil(() => launcher.open.length === 1);
    const never = throwingLauncher();
    const otherJournal = new InMemoryOmegaDurableTaskJournalStore();
    const second = await runTestScript({ script: ONE, launcher: never, journal: otherJournal, extra: { lockPath } });
    expect(second.status).toBe("refused");
    expect(second.reason).toBe("run_locked");
    expect(never.calls()).toBe(0);
    expect(await otherJournal.list()).toEqual([]);
    launcher.settlePrompt("x");
    expect((await first.handle.settled).status).toBe("done");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("two drivers of one run id on one in-memory journal object: the second is refused run_locked", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const first = await startTestRun({ script: ONE, launcher, journal });
    await waitUntil(() => launcher.open.length === 1);
    const before = await journal.list();
    const never = throwingLauncher();
    const counted = await countingHost();
    const second = await runTestScript({ script: ONE, launcher: never, journal, host: counted.host });
    expect(second.status).toBe("refused");
    expect(second.reason).toBe("run_locked");
    expect(never.calls()).toBe(0);
    expect(counted.opens()).toBe(0);
    expect(await journal.list()).toEqual(before);
    expect(await headers(journal)).toBe(1);

    // Another run id on the same journal object is a different run and is not excluded.
    const other = await runTestScript({ script: ONE, launcher: new FakeLaneLauncher(), journal, runId: RUN_B });
    expect(other.status).toBe("done");

    launcher.settlePrompt("x");
    expect((await first.handle.settled).status).toBe("done");
    // Once the first driver settles the run can be driven again.
    const replay = throwingLauncher();
    const third = await runTestScript({ script: ONE, launcher: replay, journal });
    expect(third.status).toBe("done");
    expect(replay.calls()).toBe(0);
  });

  it("a session whose dispose throws releases run.lock and the in-process mark, and the run settles", async () => {
    const { createInlineInterpreterHost } = await import("./orchestration-script-inline-host.test-helper.js");
    const throwingDispose = (): OrchestrationInterpreterHost => {
      const inner = createInlineInterpreterHost();
      return {
        kind: "inline",
        async open(input, options) {
          const session = await inner.open(input, options);
          return {
            start: () => session.start(),
            deliver: (i, outcome) => session.deliver(i, outcome),
            dispose() {
              session.dispose();
              throw Object.assign(new Error("EBUSY: resource busy or locked, rmdir '/tmp/omega-osr-x'"), { code: "EBUSY" });
            }
          };
        }
      };
    };

    const dir = await tempDir();
    const journalPath = path.join(dir, RUN_A, "journal.json");
    const lockPath = path.join(dir, RUN_A, "run.lock");
    const fileRun = await startTestRun({ script: ONE, launcher: new FakeLaneLauncher(), journal: new FileOmegaDurableTaskJournalStore(journalPath), host: throwingDispose() });
    expect((await fileRun.handle.settled).status).toBe("done");
    expect(existsSync(lockPath)).toBe(false);
    const fileAgain = await runTestScript({ script: ONE, launcher: new FakeLaneLauncher(), journal: new FileOmegaDurableTaskJournalStore(journalPath) });
    expect({ status: fileAgain.status, reason: fileAgain.reason }).toEqual({ status: "done", reason: undefined });

    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const memoryRun = await startTestRun({ script: "return 1;", launcher: new FakeLaneLauncher(), journal, host: throwingDispose() });
    expect((await memoryRun.handle.settled).status).toBe("done");
    const memoryAgain = await runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), journal });
    expect({ status: memoryAgain.status, reason: memoryAgain.reason }).toEqual({ status: "done", reason: undefined });
  });

  it("a lane that ignores the abort past the stop grace keeps the run locked while it runs", async () => {
    /** A launcher whose lanes ignore the abort signal and end only when the test ends them. */
    const stubborn = (): OrchestrationLaneLauncher & { readonly live: () => number; readonly launches: OrchestrationLaneRequest[]; endAll(): void } => {
      const open: Array<(outcome: OrchestrationLaneOutcome) => void> = [];
      const launches: OrchestrationLaneRequest[] = [];
      let live = 0;
      return {
        launches,
        live: () => live,
        endAll() {
          for (const end of open.splice(0)) end({ status: "succeeded", text: "late" });
        },
        launch(request) {
          launches.push(request);
          live += 1;
          return new Promise((resolve) => {
            open.push((outcome) => {
              live -= 1;
              resolve(outcome);
            });
          });
        }
      };
    };
    const dir = await tempDir();
    const journalPath = path.join(dir, RUN_A, "journal.json");
    const lockPath = path.join(dir, RUN_A, "run.lock");
    const first = stubborn();
    const run = await startTestRun({ script: ONE, launcher: first, journal: new FileOmegaDurableTaskJournalStore(journalPath) });
    await waitUntil(() => first.launches.length === 1);
    run.handle.abort();
    // The run settles after the stop grace while its lane still runs.
    expect((await run.handle.settled).status).toBe("paused");
    expect(first.live()).toBe(1);
    expect(existsSync(lockPath)).toBe(true);

    const second = stubborn();
    const refused = await runTestScript({ script: ONE, launcher: second, journal: new FileOmegaDurableTaskJournalStore(journalPath) });
    expect(refused.status).toBe("refused");
    expect(refused.reason).toBe("run_locked");
    expect(second.launches).toHaveLength(0);

    // Once the lane ends the lock is let go and the run can be driven again.
    first.endAll();
    await waitUntil(() => !existsSync(lockPath));
    const again = await runTestScript({ script: ONE, launcher: new FakeLaneLauncher(), journal: new FileOmegaDurableTaskJournalStore(journalPath) });
    expect(again.reason).not.toBe("run_locked");
  }, 30_000);
});
