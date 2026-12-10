/**
 * A failed JSONL append whose rollback ALSO fails must not leave the log appending over bytes it never
 * committed (review r3 MEM7-SOL-01). At 7ab64d4421 appendLineOrRollBack (persistence.ts:200-221) swallowed a
 * failed `ftruncateSync`/`truncateSync` and the open log stayed appendable: its next append glued onto the torn
 * fragment, or wrote a second line at the same `seq` (a forked chain, or with a caller id a log that no longer
 * opens). Now a rollback that fails, or that a re-read of the size cannot confirm, makes the log refuse every
 * later append with `MEV_INVALID_PERSISTENCE` until it is reopened. Reads stay available, and a rollback that
 * succeeds keeps the log usable exactly as before.
 *
 * Fault seam: the `node:fs` mock of event-log-durability.test.ts:25-63 (one-shot `vi.hoisted` counters,
 * `vi.mock` with `importOriginal`, the log imported dynamically after the mock) with the same fsync, torn-write
 * and close faults, extended with a failing `ftruncateSync` (on the append descriptor, or on the descriptor the
 * cut-back after a failed close opens `O_WRONLY | O_NOFOLLOW`) and with an `ftruncateSync` that returns without
 * cutting the file.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { MemoryEventInput, MemoryEventLog } from "./index.js";

// Each armed fault fires once, then the real call runs again (hydration's own truncate, and later appends).
const fault = vi.hoisted(() => ({ fsync: 0, tear: 0, close: 0, ftruncate: 0, ftruncateNoop: 0, truncate: 0, truncateFd: undefined as number | undefined, opened: 0, closed: 0, thrown: [] as Error[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const injected = (code: string, syscall: string): Error => {
    const error = Object.assign(new Error(`${code}: injected ${syscall} failure`), { code, syscall });
    fault.thrown.push(error);
    return error;
  };
  return {
    ...actual,
    // The whole line has landed; then the flush fails.
    fsyncSync: (fd: number) => {
      if (fault.fsync > 0) {
        fault.fsync -= 1;
        throw injected("EIO", "fsync");
      }
      return actual.fsyncSync(fd);
    },
    // Half the line lands (no newline), then the write fails: a torn fragment.
    writeSync: (fd: number, ...rest: unknown[]) => {
      const data = rest[0];
      if (fault.tear > 0 && typeof data === "string") {
        fault.tear -= 1;
        actual.writeSync(fd, data.slice(0, Math.floor(data.length / 2)));
        throw injected("ENOSPC", "write");
      }
      return (actual.writeSync as (fd: number, ...args: unknown[]) => number)(fd, ...rest);
    },
    // The line is written and flushed, the descriptor released, and THEN close reports an error.
    openSync: (...args: unknown[]) => {
      const fd = (actual.openSync as (...a: unknown[]) => number)(...args);
      fault.opened += 1;
      // The cut-back after a failed close opens the log with numeric flags: write-only, no-follow, no append.
      const flags = args[1];
      if (typeof flags === "number" && (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR)) === actual.constants.O_WRONLY
        && (flags & actual.constants.O_NOFOLLOW) !== 0 && (flags & actual.constants.O_APPEND) === 0) fault.truncateFd = fd;
      return fd;
    },
    closeSync: (fd: number) => {
      actual.closeSync(fd);
      fault.closed += 1;
      if (fd === fault.truncateFd) fault.truncateFd = undefined; // released: a later descriptor may reuse the number
      if (fault.close > 0) {
        fault.close -= 1;
        throw injected("EIO", "close");
      }
    },
    // The rollback by descriptor fails, or returns without cutting anything (an unconfirmed rollback).
    // The cut-back after a failed close runs on its own no-follow descriptor, which `fault.truncate` fails.
    ftruncateSync: (fd: number, len?: number) => {
      if (fd === fault.truncateFd && fault.truncate > 0) {
        fault.truncate -= 1;
        throw injected("EIO", "ftruncate");
      }
      if (fault.ftruncate > 0) {
        fault.ftruncate -= 1;
        throw injected("EIO", "ftruncate");
      }
      if (fault.ftruncateNoop > 0) {
        fault.ftruncateNoop -= 1;
        return;
      }
      return actual.ftruncateSync(fd, len);
    }
  };
});

const { createMemoryScopeRef } = await import("../contracts.js");
const { createMemoryEventLog, MemoryEventLogError } = await import("./index.js");

const dirs: string[] = [];
afterEach(async () => {
  Object.assign(fault, { fsync: 0, tear: 0, close: 0, ftruncate: 0, ftruncateNoop: 0, truncate: 0, truncateFd: undefined });
  fault.thrown.length = 0;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

const now = () => "2026-10-31T00:00:00.000Z";
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
// A caller-supplied id: a second line carrying it would make the next open throw MEV_DUPLICATE_ID.
const DELETE_ID = "mev-poison-delete";
const add = (log: MemoryEventLog, text: string) => log.append({ kind: "claim", scope, producer, content: { text } });
const thrownBy = (fn: () => unknown): unknown => {
  try { fn(); } catch (error) { return error; }
  return undefined;
};
const syscalls = () => fault.thrown.map((error) => (error as { syscall?: string }).syscall);
const seqs = (log: MemoryEventLog) => log.list().map((event) => event.seq);

/** A JSONL log holding a target and a neighbour, plus the delete of that target under a fixed caller id. */
async function twoEventLog() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-poison-"));
  dirs.push(dir);
  const file = path.join(dir, "events.jsonl");
  const log = createMemoryEventLog({ filePath: file, vectorCache: false, now });
  const target = add(log, "the memory to delete");
  add(log, "a neighbour");
  const del: MemoryEventInput = { id: DELETE_ID, kind: "delete", scope, producer, targetEventId: target.id, reason: "user asked" };
  return { file, log, target, del, bytesBefore: readFileSync(file, "utf8") };
}

describe("JSONL: a failed append whose rollback fails, or is not confirmed, fails closed until the log is reopened", () => {
  const cases = [
    { name: "a torn write, then ftruncate fails", arm: () => { fault.tear = 1; fault.ftruncate = 1; }, faults: ["write", "ftruncate"], left: "torn" },
    { name: "fsync fails after the whole line, then ftruncate fails", arm: () => { fault.fsync = 1; fault.ftruncate = 1; }, faults: ["fsync", "ftruncate"], left: "line" },
    { name: "close fails after the line, then truncate through a no-follow descriptor fails", arm: () => { fault.close = 1; fault.truncate = 1; }, faults: ["close", "ftruncate"], left: "line" },
    { name: "a torn write, then ftruncate returns without cutting", arm: () => { fault.tear = 1; fault.ftruncateNoop = 1; }, faults: ["write"], left: "torn" }
  ];
  for (const { name, arm, faults, left } of cases) {
    it(`${name}: the original error, then refusals that write nothing; a reopened log recovers and appends`, async () => {
      const { file, log, target, del, bytesBefore } = await twoEventLog();

      arm();
      const error = thrownBy(() => log.append(del));
      expect(syscalls()).toEqual(faults); // the rollback really failed, or cut nothing
      expect(error).toBe(fault.thrown[0]); // the append's own fs error, never the rollback's
      const bytesAfter = readFileSync(file, "utf8");
      expect(bytesAfter.startsWith(bytesBefore)).toBe(true);
      expect(bytesAfter.length).toBeGreaterThan(bytesBefore.length); // bytes this log never committed
      expect(bytesAfter.endsWith("\n")).toBe(left === "line");

      // Fails closed: a retry of the same delete, and any other append, is refused before anything is written.
      for (const attempt of [() => log.append(del), () => add(log, "a later memory")]) {
        const refusal = thrownBy(attempt) as { code?: string; details?: unknown };
        expect(refusal).toBeInstanceOf(MemoryEventLogError);
        expect(refusal.code).toBe("MEV_INVALID_PERSISTENCE");
        expect(refusal.details).toEqual({ filePath: file });
      }
      expect(fault.thrown).toHaveLength(faults.length);
      expect(readFileSync(file, "utf8")).toBe(bytesAfter);
      // Reads stay available, and the open log is as it was before the failed append.
      expect(log.isDeleted(target.id)).toBe(false);
      expect(seqs(log)).toEqual([0, 1]);
      expect(log.listTombstones()).toEqual([]);
      expect(log.getEvent(target.id)).toEqual(target);
      expect(log.verifyChain()).toEqual({ ok: true, checkedEvents: 2 });

      // Reopening reads without writing: a torn fragment is quarantined (the append path truncates it), a complete line loads.
      const reopened = createMemoryEventLog({ filePath: file, vectorCache: false, now });
      if (left === "torn") {
        expect(reopened.loadReport()).toMatchObject({
          totalLines: 3,
          loadedEvents: 2,
          truncatedTornTail: false,
          tornTail: true,
          quarantined: [expect.objectContaining({ line: 3, code: "torn_trailing" })]
        });
        expect(readFileSync(file, "utf8")).toBe(bytesAfter); // opening wrote nothing
        expect(reopened.isDeleted(target.id)).toBe(false);
        expect(reopened.append(del)).toMatchObject({ id: DELETE_ID, seq: 2 }); // the retry lands once, after the tail repair
        expect(reopened.loadReport()).toMatchObject({ truncatedTornTail: true, repairs: [expect.objectContaining({ kind: "torn_tail_truncated" })] });
      } else {
        expect(reopened.loadReport()).toMatchObject({ totalLines: 3, loadedEvents: 3, truncatedTornTail: false, quarantined: [] });
        expect(reopened.getEvent(DELETE_ID)).toMatchObject({ seq: 2, kind: "delete", targetEventId: target.id });
        // The line did land, so the delete holds and its retry is refused instead of forking seq 2.
        expect((thrownBy(() => reopened.append(del)) as { code?: string }).code).toBe("MEV_TARGET_DELETED");
      }
      expect(reopened.isDeleted(target.id)).toBe(true);
      expect(add(reopened, "after the reopen").seq).toBe(3);

      const final = createMemoryEventLog({ filePath: file, vectorCache: false });
      expect(final.loadReport()).toMatchObject({ totalLines: 4, loadedEvents: 4, truncatedTornTail: false, quarantined: [] });
      expect(seqs(final)).toEqual([0, 1, 2, 3]);
      expect(final.listTombstones()).toEqual([expect.objectContaining({ targetEventId: target.id, tombstoneEventId: DELETE_ID })]);
      expect(final.verifyChain()).toEqual({ ok: true, checkedEvents: 4 });
    });
  }
});

describe("positive control: a failed append whose rollback succeeds keeps the log usable (r1 behaviour)", () => {
  const cases = [
    { name: "a torn write", arm: () => { fault.tear = 1; }, syscall: "write" },
    { name: "fsync fails after the whole line", arm: () => { fault.fsync = 1; }, syscall: "fsync" },
    { name: "close fails after the line", arm: () => { fault.close = 1; }, syscall: "close" }
  ];
  for (const { name, arm, syscall } of cases) {
    it(`${name}, rolled back and confirmed: no refusal, the retry on the same log lands once`, async () => {
      const { file, log, target, del, bytesBefore } = await twoEventLog();

      arm();
      expect(thrownBy(() => log.append(del))).toBe(fault.thrown[0]);
      expect(syscalls()).toEqual([syscall]);
      expect(readFileSync(file, "utf8")).toBe(bytesBefore);
      expect(log.isDeleted(target.id)).toBe(false);

      expect(log.append(del)).toMatchObject({ id: DELETE_ID, seq: 2 }); // not refused
      expect(log.isDeleted(target.id)).toBe(true);
      const reopened = createMemoryEventLog({ filePath: file, vectorCache: false });
      expect(reopened.loadReport()).toMatchObject({ totalLines: 3, loadedEvents: 3, truncatedTornTail: false, quarantined: [] });
      expect(reopened.listTombstones()).toEqual([expect.objectContaining({ targetEventId: target.id, tombstoneEventId: DELETE_ID })]);
      expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 3 });
    });
  }
});

describe("JSONL: a serialisation failure holds no descriptor (review r5 MEM7R5-SOL-02)", () => {
  it("rethrows the serialisation error with every opened descriptor closed, the file and the open log unchanged", async () => {
    const { file, log, del, bytesBefore } = await twoEventLog();
    const listed = log.list().length;
    const failure = new TypeError("injected serialisation failure");
    const stringify = JSON.stringify;
    // Only the persisted event (it carries its own eventHash and seq) fails to serialise.
    const spy = vi.spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: unknown[]) => {
      if (value !== null && typeof value === "object" && Object.hasOwn(value, "eventHash") && Object.hasOwn(value, "seq")) throw failure;
      return (stringify as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);
    const opened = fault.opened;
    const closed = fault.closed;
    let error: unknown;
    try {
      error = thrownBy(() => log.append(del));
    } finally {
      spy.mockRestore();
    }
    expect(error).toBe(failure);
    expect(fault.opened - opened).toBe(fault.closed - closed);
    expect(readFileSync(file, "utf8")).toBe(bytesBefore);
    expect(log.list()).toHaveLength(listed);
    // Nothing landed, so the log is not poisoned: the same delete then appends.
    expect(log.append(del)).toMatchObject({ id: DELETE_ID });
  });
});
