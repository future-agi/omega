/**
 * R6, R5-P3 follow-up 1: the event log's reads (hydrate, the anchor, the repair's read, the vector cache) checked a name with
 * `existsSync` and read it by path, so a symlink at the log, anchor or cache name made this log load ANOTHER STORE'S valid file.
 * Each read now opens the name `O_RDONLY | O_NOFOLLOW` and refuses a link (value-free): the other store's records are not loaded.
 * Synthetic fixtures; canaries ERASURE_CANARY_<n>.
 */
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { anchorFilePath, readAnchorFile } from "./anchor.js";
import { createMemoryEventLog, createMemoryVectorJsonlStore, repairMemoryEventLog } from "./index.js";

const dirs: string[] = [];
afterEach(async () => { while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true }); });

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const OTHER = "Bo keeps the other store's ledger ERASURE_CANARY_91";

async function fixture() {
  const top = await mkdtemp(path.join(tmpdir(), "omega-r6-p3-evlog-link-read-"));
  dirs.push(top);
  const root = path.join(top, "root"), other = path.join(top, "other");
  mkdirSync(root); mkdirSync(other);
  const otherLog = path.join(other, "events.jsonl");
  createMemoryEventLog({ filePath: otherLog }).append({ kind: "claim", scope, producer, content: { text: OTHER } });
  return { root, other, otherLog, file: path.join(root, "events.jsonl") };
}

function outcome<T>(run: () => T): { value?: T; error?: unknown } {
  try { return { value: run() }; } catch (error) { return { error }; }
}

function expectValueFree(error: unknown, ...paths: string[]): void {
  expect(error, "the read is refused").toBeInstanceOf(Error);
  for (const p of paths) expect(String((error as Error).message)).not.toContain(p);
}

describe("R6 R5-P3 follow-up 1: a link at an event-log name does not load another store's file", () => {
  it("hydrate: a log name linked to another store's valid log is refused and none of its events load", async () => {
    const at = await fixture();
    symlinkSync(at.otherLog, at.file);
    const result = outcome(() => createMemoryEventLog({ filePath: at.file }).list().map((event) => event.content?.text));
    expect(result.value ?? [], "the other store's events are not loaded").not.toContain(OTHER);
    expectValueFree(result.error, at.root, at.other);
  });

  it("anchor: an anchor name linked to another store's valid anchor reads as unreadable (null), not as that anchor", async () => {
    const at = await fixture();
    createMemoryEventLog({ filePath: at.file }).append({ kind: "claim", scope, producer, content: { text: "Ana's own claim ERASURE_CANARY_92" } });
    expect(existsSync(anchorFilePath(at.otherLog)), "the other store has an anchor").toBe(true);
    await rm(anchorFilePath(at.file), { force: true });
    symlinkSync(anchorFilePath(at.otherLog), anchorFilePath(at.file));
    expect(readAnchorFile(at.file), "the other store's anchor is not read").toBeNull();
  });

  it("repair: a log name linked to another store's valid log is refused; nothing is reported for or copied from it", async () => {
    const at = await fixture();
    symlinkSync(at.otherLog, at.file);
    const result = outcome(() => repairMemoryEventLog({ filePath: at.file, anchor: false }));
    expect(result.value, "no repair result is reported for the other store's log").toBeUndefined();
    expectValueFree(result.error, at.root, at.other);
    expect(readdirSync(at.root).sort(), "nothing was copied into the store dir").toEqual(["events.jsonl"]);
  });

  it("vector cache: a cache name linked to another store's cache loads none of its vectors", async () => {
    const at = await fixture();
    const otherCache = path.join(at.other, "vectors.jsonl"), cache = path.join(at.root, "vectors.jsonl");
    writeFileSync(otherCache, `${JSON.stringify({ k: "bo-key-ERASURE_CANARY_93", v: [0.25, 0.5] })}\n`, { mode: 0o600 });
    expect(createMemoryVectorJsonlStore({ filePath: otherCache }).get("bo-key-ERASURE_CANARY_93"), "CONTROL the other store reads its own cache").toEqual([0.25, 0.5]);
    symlinkSync(otherCache, cache);
    expect(createMemoryVectorJsonlStore({ filePath: cache }).get("bo-key-ERASURE_CANARY_93"), "the other store's vector is not loaded").toBeUndefined();
  });

  it("CONTROL a log, anchor and cache with no link load as before", async () => {
    const at = await fixture();
    const reopened = createMemoryEventLog({ filePath: at.otherLog });
    expect(reopened.list().map((event) => event.content?.text)).toEqual([OTHER]);
    expect(readAnchorFile(at.otherLog)).toEqual(expect.objectContaining({ seq: 0 }));
    expect(repairMemoryEventLog({ filePath: at.otherLog }).status).toBe("healthy");
  });
});
