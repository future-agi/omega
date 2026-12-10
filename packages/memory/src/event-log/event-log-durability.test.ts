/**
 * The event log persists BEFORE it publishes. RC1 (f036096425) committed an event to memory
 * (event-log.ts:193) and only then handed it to the store or the JSONL file (event-log.ts:194-198), so a
 * persist that threw left the event in memory and nowhere else: a retried delete saw `isDeleted() === true`
 * and reported success, while the reopened log, loaded from disk, had no tombstone and recalled the content
 * again. These cases pin the fixed order (build, persist, commit) and the all-or-nothing JSONL append.
 *
 * Mirrors the RC1 event-log tests: the scope/producer/`add` helpers, the `codeOf` try/catch (here
 * `thrownBy`) and the tmp-dir hygiene of event-log-persistence.test.ts:16-32, its torn-tail case
 * (:48-62), its duplicate-id refusal (:103-109)
 * and its SQLite delete-and-reopen round trip (:123-143). RC1 has no fault seam inside `persistEvent`
 * (persistence.ts:38-50 imports node:fs directly), so the JSONL faults come from mocking `node:fs`, the
 * in-package precedent being service/store-durability.test.ts:7-29.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { MemoryEvent, MemoryEventInput, MemoryEventLog, MemoryEventStore } from "./index.js";

// Each armed fault fires once, then the real call runs again (the rollback's own fsync, and the retry).
const fault = vi.hoisted(() => ({ fsync: 0, tear: 0, close: 0, thrown: [] as Error[] }));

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
    closeSync: (fd: number) => {
      actual.closeSync(fd);
      if (fault.close > 0) {
        fault.close -= 1;
        throw injected("EIO", "close");
      }
    }
  };
});

const { createMemoryScopeRef } = await import("../contracts.js");
const { createMemoryEventLog, OMEGA_MEMORY_EVENT_GENESIS_HASH } = await import("./index.js");

const dirs: string[] = [];
afterEach(async () => {
  fault.fsync = 0;
  fault.tear = 0;
  fault.close = 0;
  fault.thrown.length = 0;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-durability-"));
  dirs.push(dir);
  return dir;
}

const NOW = "2026-10-31T00:00:00.000Z";
const now = () => NOW;
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const add = (log: MemoryEventLog, text: string, id?: string) =>
  log.append({ kind: "claim", scope, producer, content: { text }, ...(id === undefined ? {} : { id }) });
const thrownBy = (fn: () => unknown): unknown => {
  try { fn(); } catch (error) { return error; }
  return undefined;
};

/**
 * A Postgres/SQLite stand-in: `rows` is what a reopened log loads. An armed `failOnce` makes the next
 * `append` throw WITHOUT writing a row, which is what a failed INSERT does.
 */
function flakyStore() {
  const rows: MemoryEvent[] = [];
  const attempts: MemoryEvent[] = [];
  let failNext: Error | undefined;
  const store: MemoryEventStore = {
    load: () => ({ events: rows.map((row) => JSON.parse(JSON.stringify(row)) as MemoryEvent) }),
    append(event) {
      attempts.push(event);
      if (failNext !== undefined) {
        const error = failNext;
        failNext = undefined;
        throw error;
      }
      rows.push(JSON.parse(JSON.stringify(event)) as MemoryEvent);
    }
  };
  return { store, rows, attempts, failOnce: (error: Error) => { failNext = error; } };
}

/** E1/E2 body: the store throws on the removal, the retry (store healthy) lands, a reopen sees it once. */
function storeRemovalFailsThenRetries(kind: "delete" | "redact"): void {
  const { store, rows, failOnce } = flakyStore();
  const log = createMemoryEventLog({ eventStore: store, now });
  const target = add(log, "the memory to remove");
  add(log, "a neighbour");
  const removedIn = (view: MemoryEventLog) => (kind === "delete" ? view.isDeleted(target.id) : view.isRedacted(target.id));
  const removal: MemoryEventInput = { kind, scope, producer, targetEventId: target.id, reason: "user asked" };
  const storeDown = new Error("store unavailable");
  failOnce(storeDown);

  expect(thrownBy(() => log.append(removal))).toBe(storeDown); // the store's own error, unchanged
  expect(removedIn(log)).toBe(false); // RC1: true, the tombstone was committed before the store threw
  expect(log.listTombstones()).toEqual([]);
  expect(log.list().map((event) => event.seq)).toEqual([0, 1]);
  expect(rows).toHaveLength(2);

  const retried = log.append(removal); // RC1: MEV_TARGET_DELETED for a delete, a second tombstone for a redact
  expect(retried.seq).toBe(2);
  expect(removedIn(log)).toBe(true);

  const reopened = createMemoryEventLog({ eventStore: store });
  expect(removedIn(reopened)).toBe(true);
  expect(reopened.listTombstones()).toEqual([expect.objectContaining({ targetEventId: target.id, kind, tombstoneEventId: retried.id })]);
  expect(reopened.list().map((event) => event.seq)).toEqual([0, 1, 2]);
  expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 3 });
}

describe("eventStore: a throwing append writes no row and leaves memory as it was", () => {
  it("E1: a delete whose store append throws is not deleted in memory; the retry lands exactly once", () => {
    storeRemovalFailsThenRetries("delete");
  });

  it("E2: a redact whose store append throws is not redacted in memory; the retry lands exactly once", () => {
    storeRemovalFailsThenRetries("redact");
  });

  it("E5: a failed CONTENT append is invisible (listScope, getEvent) and the next append takes its seq", () => {
    const { store, attempts, failOnce } = flakyStore();
    const log = createMemoryEventLog({ eventStore: store, now });
    const kept = add(log, "kept");
    failOnce(new Error("store unavailable"));
    expect(() => add(log, "lost", "mev-e5-lost")).toThrow("store unavailable");
    const lost = attempts[attempts.length - 1]!;
    expect(lost).toMatchObject({ id: "mev-e5-lost", seq: 1, prevEventHash: kept.eventHash });

    expect(log.getEvent("mev-e5-lost")).toBeUndefined(); // RC1: the event, committed before the store threw
    expect(log.listScope!(scope.id).map((event) => event.id)).toEqual([kept.id]);
    expect(log.list()).toHaveLength(1);

    // Same caller id and clock: RC1 refuses this as MEV_DUPLICATE_ID. Now it is the identical event at seq 1.
    const again = add(log, "lost", "mev-e5-lost");
    expect(again).toEqual(lost);
    expect(log.listScope!(scope.id).map((event) => [event.id, event.seq])).toEqual([[kept.id, 0], ["mev-e5-lost", 1]]);
    const reopened = createMemoryEventLog({ eventStore: store });
    expect(reopened.list().map((event) => event.seq)).toEqual([0, 1]);
    expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 2 });
  });

  it("guard: a repeated caller id is still refused as MEV_DUPLICATE_ID, before it reaches the store", () => {
    const { store, attempts } = flakyStore();
    const log = createMemoryEventLog({ eventStore: store });
    add(log, "a", "mev-dup");
    expect((thrownBy(() => add(log, "b", "mev-dup")) as { code?: string }).code).toBe("MEV_DUPLICATE_ID");
    expect(attempts).toHaveLength(1); // persisting first must not let a duplicate reach the store
    expect(log.list()).toHaveLength(1);
  });
});

describe("JSONL: a persist step that throws leaves memory AND the file as they were", () => {
  const cases = [
    { name: "fsync fails after the whole line was written", arm: () => { fault.fsync = 1; } },
    { name: "the write tears halfway and fails", arm: () => { fault.tear = 1; } },
    { name: "close fails after the line was written and flushed", arm: () => { fault.close = 1; } }
  ];
  for (const { name, arm } of cases) {
    it(`E3 (${name}): not deleted in memory, the retry succeeds, the reopened log has the tombstone once`, async () => {
      const file = path.join(await tmp(), "events.jsonl");
      const log = createMemoryEventLog({ filePath: file, vectorCache: false, now });
      const target = add(log, "the memory to delete");
      add(log, "a neighbour");
      const bytesBefore = readFileSync(file, "utf8");
      const del: MemoryEventInput = { kind: "delete", scope, producer, targetEventId: target.id, reason: "user asked" };

      arm();
      const error = thrownBy(() => log.append(del));
      expect(fault.thrown).toHaveLength(1);
      expect(error).toBe(fault.thrown[0]); // the fs error itself, unchanged
      expect(log.isDeleted(target.id)).toBe(false); // RC1: true, committed before the write
      // Rolled back: no torn fragment for the retry to glue onto, no orphan line for it to fork at seq 2.
      expect(readFileSync(file, "utf8")).toBe(bytesBefore);

      const retried = log.append(del);
      expect(retried.seq).toBe(2);
      expect(log.isDeleted(target.id)).toBe(true);

      const reopened = createMemoryEventLog({ filePath: file, vectorCache: false });
      expect(reopened.loadReport()).toMatchObject({ totalLines: 3, loadedEvents: 3, quarantined: [], truncatedTornTail: false });
      expect(reopened.isDeleted(target.id)).toBe(true); // no resurrection
      expect(reopened.listTombstones()).toEqual([expect.objectContaining({ targetEventId: target.id, tombstoneEventId: retried.id })]);
      expect(reopened.list().map((event) => event.seq)).toEqual([0, 1, 2]);
      expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 3 });
    });
  }
});

describe("happy path: byte-identical to RC1", () => {
  // Literals derived from RC1 f036096425 (hash-chain.ts:58-79 over the compacted event), independently
  // recomputed and cross-checked against the RC1 modules themselves.
  const GENESIS = "f49db3aac22fd1734c34fc15c02253431c63c348b68451cd4ae14a7fdfa4586e";
  const HASHES = [
    "5d774424044873060be5e9c4427ecbee83fc5abb57c5fab6a87d37e4e9b25a85",
    "8ef4ac5ad8a5a2c650ff53c250115007bc1fbf91ac4b79caa2eb7b18dfe27988",
    "9eb6a77491871e93a7b492847f4bbb61e8365ebef7245d662149077fbe158411",
    "530c8550e247c76485c05eca854f5d03966f0692fe7ceeabcc0a6e46a9c74496"
  ];
  const SCOPE_JSON = '{"protocol":"omega-memory-scope-ref/v0","id":"scope-a","scope":"agent","orgId":"acme","agentId":"a"}';
  const FIRST_LINE =
    `{"protocol":"omega-memory-event/v0","id":"mev-e4-0","seq":0,"kind":"claim","recordedAt":"${NOW}","scope":${SCOPE_JSON},` +
    `"producer":{"id":"w","source":"learning"},"prevEventHash":"${GENESIS}","content":{"text":"one"},"eventHash":"${HASHES[0]}"}`;
  const DELETE_LINE =
    `{"protocol":"omega-memory-event/v0","id":"mev-e4-2","seq":2,"kind":"delete","recordedAt":"${NOW}","scope":${SCOPE_JSON},` +
    `"producer":{"id":"w","source":"learning"},"prevEventHash":"${HASHES[1]}","targetEventId":"mev-e4-0","reason":"wrong","eventHash":"${HASHES[2]}"}`;
  const inputs = (): MemoryEventInput[] => [
    { id: "mev-e4-0", kind: "claim", scope, producer, content: { text: "one" } },
    { id: "mev-e4-1", kind: "observe", scope, producer, content: { text: "two" } },
    { id: "mev-e4-2", kind: "delete", scope, producer, targetEventId: "mev-e4-0", reason: "wrong" },
    { id: "mev-e4-3", kind: "redact", scope, producer, targetEventId: "mev-e4-1", reason: "pii" }
  ];

  it("E4: seqs, links and hashes of a normal sequence equal RC1's, on disk byte for byte and through a store", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    const log = createMemoryEventLog({ filePath: file, vectorCache: false, now });
    const events = inputs().map((input) => log.append(input));

    expect(OMEGA_MEMORY_EVENT_GENESIS_HASH).toBe(GENESIS);
    expect(events.map((event) => [event.id, event.seq])).toEqual([["mev-e4-0", 0], ["mev-e4-1", 1], ["mev-e4-2", 2], ["mev-e4-3", 3]]);
    expect(events.map((event) => event.eventHash)).toEqual(HASHES);
    expect(events.map((event) => event.prevEventHash)).toEqual([GENESIS, HASHES[0], HASHES[1], HASHES[2]]);
    const lines = readFileSync(file, "utf8").split("\n");
    expect(lines).toHaveLength(5); // four terminated lines, nothing torn
    expect(lines[0]).toBe(FIRST_LINE);
    expect(lines[2]).toBe(DELETE_LINE);
    expect(lines.slice(0, 4)).toEqual(events.map((event) => JSON.stringify(event)));
    expect(log.isDeleted("mev-e4-0")).toBe(true);
    expect(log.isRedacted("mev-e4-1")).toBe(true);

    const reopened = createMemoryEventLog({ filePath: file, vectorCache: false });
    expect(reopened.list()).toEqual(events);
    expect(reopened.verifyChain()).toEqual({ ok: true, checkedEvents: 4 });

    const { store, rows } = flakyStore();
    const viaStore = createMemoryEventLog({ eventStore: store, now });
    expect(inputs().map((input) => viaStore.append(input))).toEqual(events);
    expect(rows).toEqual(events);
  });
});
