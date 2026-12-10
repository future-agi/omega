/**
 * Two JSONL failure paths reported more than happened:
 * - persistence.ts appended with one `writeSync(fd, line)` and never checked how many bytes landed, so a short write
 *   that does not throw left half a line on disk while the append returned as if the event were stored; the next open
 *   quarantined and truncated it, losing an acknowledged event.
 * - after a rollback that failed or could not be confirmed, the refusal said "Reopen the log to recover", but with
 *   `strictLoad` reopening refuses the torn fragment (persistence.ts:115-123) and recovers nothing.
 * Fault seam: the `node:fs` mock of event-log-rollback-poison.test.ts, plus a `writeSync` that writes half and returns.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { MemoryEventLog } from "./index.js";

const fault = vi.hoisted(() => ({ short: 0, tear: 0, ftruncateNoop: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeSync: (fd: number, ...rest: unknown[]) => {
      const data = rest[0];
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.isBuffer(data) ? data : undefined;
      if (fault.short > 0 && bytes !== undefined && bytes.length > 1) {
        fault.short -= 1;
        // A short write that does not throw: half the bytes land and the count says so.
        return actual.writeSync(fd, bytes, 0, Math.floor(bytes.length / 2));
      }
      if (fault.tear > 0 && bytes !== undefined) {
        fault.tear -= 1;
        actual.writeSync(fd, bytes, 0, Math.floor(bytes.length / 2));
        throw Object.assign(new Error("ENOSPC: injected write failure"), { code: "ENOSPC", syscall: "write" });
      }
      return (actual.writeSync as (fd: number, ...args: unknown[]) => number)(fd, ...rest);
    },
    ftruncateSync: (fd: number, len?: number) => {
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
  Object.assign(fault, { short: 0, tear: 0, ftruncateNoop: 0 });
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

const now = () => "2026-10-31T00:00:00.000Z";
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const add = (log: MemoryEventLog, text: string) => log.append({ kind: "claim", scope, producer, content: { text } });

async function jsonlFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-short-"));
  dirs.push(dir);
  return path.join(dir, "events.jsonl");
}

describe("JSONL appends report only what reached the file", () => {
  it("a short write that does not throw still ends with the whole line on disk, and the event reloads", async () => {
    const file = await jsonlFile();
    const log = createMemoryEventLog({ filePath: file, vectorCache: false, now });
    add(log, "first");
    fault.short = 1;
    const acknowledged = add(log, "second, written in two parts");
    expect(fault.short).toBe(0); // the short write really happened
    expect(readFileSync(file, "utf8").endsWith("\n")).toBe(true);
    const reopened = createMemoryEventLog({ filePath: file, vectorCache: false, now });
    expect(reopened.loadReport()).toMatchObject({ loadedEvents: 2, truncatedTornTail: false, quarantined: [] });
    expect(reopened.getEvent(acknowledged.id)).toEqual(acknowledged);
  });

  it("after an unconfirmed rollback the refusal does not promise that reopening recovers under strictLoad", async () => {
    const file = await jsonlFile();
    const log = createMemoryEventLog({ filePath: file, vectorCache: false, now });
    add(log, "first");
    fault.tear = 1;
    fault.ftruncateNoop = 1;
    expect(() => add(log, "torn")).toThrow(/ENOSPC/);
    let refusal: unknown;
    try { add(log, "later"); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(MemoryEventLogError);
    expect((refusal as { code?: string }).code).toBe("MEV_INVALID_PERSISTENCE");
    // The fact the message must not contradict: a strict reopen refuses the torn fragment.
    expect(() => createMemoryEventLog({ filePath: file, vectorCache: false, now, strictLoad: true })).toThrow(/strictLoad/);
    const message = (refusal as Error).message;
    if (/reopen/i.test(message)) expect(message).toMatch(/strictLoad/);
  });
});
