/**
 * Known issue "The memory event log cannot be erased": `erase` rewrites the log without the event's content,
 * keeps a content-free tombstone, re-chains from there and appends an erasure anchor.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, createMemoryTranslator, MemoryEventLogError } from "./index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-erase-"));
  dirs.push(dir);
  return dir;
}
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const eraser = { id: "dpo", source: "user" as const };
type Log = ReturnType<typeof createMemoryEventLog>;
const add = (log: Log, text: string, extra: object = {}) =>
  log.append({ kind: "claim", scope, producer, content: { text }, tags: ["t"], metadata: { note: text }, ...extra });
const SECRET = "SECRET-EVENT-TEXT-4412";

describe("MemoryEventLog.erase", () => {
  it("removes the text from the file bytes, keeps a tombstone, and the chain verifies", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    const first = add(log, "first");
    const target = add(log, SECRET, { producer: { id: "w2", source: "learning" as const, name: "Writer Name" } });
    const last = add(log, "last");
    expect(readFileSync(file, "utf8")).toContain(SECRET);
    const anchor = log.erase!(target.id, { reason: "gdpr request", producer: eraser });
    const bytes = readFileSync(file, "utf8");
    expect(bytes).not.toContain(SECRET);
    expect(bytes).not.toContain("Writer Name");
    expect(log.verifyChain()).toMatchObject({ ok: true, checkedEvents: 4 });
    const tomb = log.getEvent(target.id)!;
    expect(tomb).toMatchObject({ id: target.id, seq: target.seq, kind: "claim", erased: true });
    expect(tomb.content).toBeUndefined();
    expect(tomb.metadata).toBeUndefined();
    expect(tomb.tags).toBeUndefined();
    expect(log.getEvent(first.id)!.eventHash).toBe(first.eventHash); // before the erased event: untouched
    expect(log.getEvent(last.id)!.eventHash).not.toBe(last.eventHash); // after it: re-chained
    expect(anchor).toMatchObject({ kind: "redact", targetEventId: target.id, reason: "gdpr request", seq: 3 });
    expect(anchor.tags).toContain("omega:erasure-anchor");
    expect(log.isDeleted(target.id)).toBe(true);
    expect(log.isRedacted(target.id)).toBe(true);
    expect(log.listTombstones().map((t) => t.targetEventId)).toContain(target.id);
  });

  it("a reopened log loads the rewritten file and verifies, and a later append continues the chain", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "a");
    const target = add(log, SECRET);
    add(log, "c");
    log.erase!(target.id, { reason: "r", producer: eraser });
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.verifyChain().ok).toBe(true);
    expect(reopened.getEvent(target.id)?.erased).toBe(true);
    expect(reopened.isDeleted(target.id)).toBe(true);
    add(reopened, "after");
    expect(reopened.verifyChain()).toMatchObject({ ok: true, checkedEvents: 5 });
    expect(createMemoryEventLog({ filePath: file }).verifyChain().ok).toBe(true);
  });

  it("the erased event no longer shows in a translated view", async () => {
    const log = createMemoryEventLog();
    add(log, "keep", { kind: "observe" });
    const target = add(log, SECRET, { kind: "observe" });
    log.erase!(target.id, { reason: "r", producer: eraser });
    const view = createMemoryTranslator({ id: "t", version: "1", scope }).translate(log);
    expect(JSON.stringify(view)).not.toContain(SECRET);
    expect(view.entries.map((e) => e.text)).toEqual(["keep"]);
  });

  it("tampering with the file afterwards is still detected", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "a");
    const target = add(log, SECRET);
    add(log, "victim text");
    log.erase!(target.id, { reason: "r", producer: eraser });
    writeFileSync(file, readFileSync(file, "utf8").replace("victim text", "forged text"));
    expect(createMemoryEventLog({ filePath: file }).verifyChain()).toMatchObject({ ok: false, reason: "content_hash_mismatch" });
  });

  it("refuses an event already erased, an unknown one, a missing reason, and a database-backed log", async () => {
    const log = createMemoryEventLog();
    const target = add(log, SECRET);
    const code = (fn: () => unknown): string => { try { fn(); } catch (e) { return (e as MemoryEventLogError).code; } return "none"; };
    expect(code(() => log.erase!("nope", { reason: "r", producer: eraser }))).toBe("MEV_TARGET_NOT_FOUND");
    expect(code(() => log.erase!(target.id, { reason: " ", producer: eraser }))).toBe("MEV_MISSING_REASON");
    log.erase!(target.id, { reason: "r", producer: eraser });
    expect(code(() => log.erase!(target.id, { reason: "r", producer: eraser }))).toBe("MEV_TARGET_ERASED");
    const store = { load: () => ({ events: [] }), append: () => undefined };
    expect(code(() => createMemoryEventLog({ eventStore: store }).erase!("x", { reason: "r", producer: eraser }))).toBe("MEV_INVALID_PERSISTENCE");
  });

  it("erases an event that was only hidden by delete", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    const target = add(log, SECRET);
    log.append({ kind: "delete", scope, producer, targetEventId: target.id, reason: "hide" });
    expect(readFileSync(file, "utf8")).toContain(SECRET); // delete only hides
    const reopened = createMemoryEventLog({ filePath: file });
    reopened.erase!(target.id, { reason: "erase for real", producer: eraser });
    expect(readFileSync(file, "utf8")).not.toContain(SECRET);
    expect(createMemoryEventLog({ filePath: file }).verifyChain().ok).toBe(true);
  });

  it("refuses to erase while the file holds a line it cannot read, instead of keeping that line (event-log-erase-unparseable.test.ts)", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    const target = add(log, SECRET);
    appendFileSync(file, "not json at all\n");
    expect(() => createMemoryEventLog({ filePath: file }).erase!(target.id, { reason: "r", producer: eraser })).toThrow(/not readable events/);
  });
});
