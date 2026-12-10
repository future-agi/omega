/**
 * The two durable backends of the event log, through the log itself: the JSONL file (torn-tail
 * recovery, quarantine, strict and read-only loads, 0600) and the SQLite store (reload in seq order,
 * quarantine of a corrupt row, strict refusal, the unique-id constraint). A restart must give back the
 * same verified chain; damage must be reported, never silently dropped.
 */
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, createMemorySqliteEventStore, MemoryEventLogError } from "./index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-persist-"));
  dirs.push(dir);
  return dir;
}
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const add = (log: ReturnType<typeof createMemoryEventLog>, text: string) =>
  log.append({ kind: "claim", scope, producer, content: { text } });
const codeOf = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return (e as MemoryEventLogError).code; }
  return "none";
};

describe("JSONL persistence", () => {
  it("reloads the identical verified chain after a restart, with the file private to the owner", async () => {
    const file = path.join(await tmp(), "sub", "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "one"); add(log, "two");
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.list().map((e) => e.content?.text)).toEqual(["one", "two"]);
    expect(reopened.verifyChain().ok).toBe(true);
    expect(reopened.loadReport()).toMatchObject({ totalLines: 2, loadedEvents: 2, quarantined: [], truncatedTornTail: false });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    add(reopened, "three");
    expect(createMemoryEventLog({ filePath: file }).verifyChain().ok).toBe(true);
  });

  it("a torn trailing write is quarantined on open and truncated off by the next append, so it stays a clean line", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "kept");
    appendFileSync(file, '{"protocol":"omega-memory-event/v0","id":"half-writ'); // crash mid-write: no newline
    const recovered = createMemoryEventLog({ filePath: file });
    expect(recovered.list().map((e) => e.content?.text)).toEqual(["kept"]);
    expect(recovered.loadReport()).toMatchObject({ truncatedTornTail: false, tornTail: true, quarantined: [expect.objectContaining({ code: "torn_trailing", line: 2 })] });
    expect(readFileSync(file, "utf8").endsWith("\n")).toBe(false); // opening is read-only
    add(recovered, "after recovery");
    expect(readFileSync(file, "utf8").endsWith("\n")).toBe(true);
    expect(recovered.loadReport()).toMatchObject({ truncatedTornTail: true });
    const again = createMemoryEventLog({ filePath: file });
    expect(again.list().map((e) => e.content?.text)).toEqual(["kept", "after recovery"]);
    expect(again.loadReport()?.quarantined).toEqual([]);
    expect(again.verifyChain().ok).toBe(true);
  });

  it("a torn tail that happens to be valid JSON but not an event is also dropped; a long fragment is cut in the report", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    add(createMemoryEventLog({ filePath: file }), "kept");
    appendFileSync(file, JSON.stringify({ protocol: "wrong", pad: "x".repeat(400) }));
    const log = createMemoryEventLog({ filePath: file });
    const [q] = log.loadReport()!.quarantined;
    expect(q).toMatchObject({ code: "torn_trailing" });
    expect(q!.raw.length).toBeLessThan(260);
    expect(q!.raw.endsWith("...")).toBe(true);
  });

  it("garbage in the MIDDLE is quarantined as invalid_json / invalid_event and never truncated; the damage is kept as evidence", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    const log = createMemoryEventLog({ filePath: file });
    add(log, "a");
    const good = readFileSync(file, "utf8");
    writeFileSync(file, `${good}not json at all\n${JSON.stringify({ protocol: "omega-memory-event/v0", id: 7 })}\n\n`);
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.list()).toHaveLength(1);
    expect(reopened.loadReport()!.quarantined.map((q) => q.code)).toEqual(["invalid_json", "invalid_event"]);
    expect(reopened.loadReport()).toMatchObject({ truncatedTornTail: false });
    expect(readFileSync(file, "utf8")).toContain("not json at all");
  });

  it("strictLoad refuses a damaged file BEFORE touching it; readOnly never repairs and never appends", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    add(createMemoryEventLog({ filePath: file }), "kept");
    appendFileSync(file, '{"half');
    const damaged = readFileSync(file, "utf8");
    expect(codeOf(() => createMemoryEventLog({ filePath: file, strictLoad: true }))).toBe("MEV_CORRUPT_PERSISTENCE");
    expect(readFileSync(file, "utf8")).toBe(damaged);

    const ro = createMemoryEventLog({ filePath: file, readOnly: true });
    expect(ro.list()).toHaveLength(1);
    expect(ro.loadReport()).toMatchObject({ truncatedTornTail: false });
    expect(readFileSync(file, "utf8")).toBe(damaged);
    expect(codeOf(() => add(ro, "nope"))).toBe("MEV_INVALID_PERSISTENCE");
  });

  it("a line that repeats an existing event id is refused: the log is append-only", async () => {
    const file = path.join(await tmp(), "events.jsonl");
    add(createMemoryEventLog({ filePath: file }), "a");
    const good = readFileSync(file, "utf8");
    writeFileSync(file, good + good);
    expect(() => createMemoryEventLog({ filePath: file })).toThrow(/already exists/);
  });

  it("an empty existing file loads as an empty log, and file plus store together is refused", async () => {
    const dir = await tmp();
    const file = path.join(dir, "empty.jsonl");
    writeFileSync(file, "");
    expect(createMemoryEventLog({ filePath: file }).loadReport()).toMatchObject({ totalLines: 0, loadedEvents: 0 });
    const store = createMemorySqliteEventStore({ databasePath: path.join(dir, "e.sqlite") });
    expect(codeOf(() => createMemoryEventLog({ filePath: file, eventStore: store }))).toBe("MEV_INVALID_PERSISTENCE");
    store.close?.();
  });
});

describe("SQLite event store", () => {
  it("persists sealed events, reloads them in seq order with the chain intact, and keeps tombstone semantics", async () => {
    const db = path.join(await tmp(), "nested", "events.sqlite");
    const store = createMemorySqliteEventStore({ databasePath: db });
    const log = createMemoryEventLog({ eventStore: store });
    const a = add(log, "first");
    add(log, "second");
    log.append({ kind: "delete", scope, producer, targetEventId: a.id, reason: "wrong" });
    store.close?.();

    const reopenedStore = createMemorySqliteEventStore({ databasePath: db, timeoutMs: 100 });
    const reopened = createMemoryEventLog({ eventStore: reopenedStore });
    expect(reopened.list().map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(reopened.isDeleted(a.id)).toBe(true);
    expect(reopened.verifyChain().ok).toBe(true);
    expect(reopened.loadReport()).toMatchObject({ totalLines: 3, loadedEvents: 3, quarantined: [], truncatedTornTail: false });
    add(reopened, "third");
    reopenedStore.close?.();
    const third = createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath: db }) });
    expect(third.list()).toHaveLength(4);
    expect(third.verifyChain().ok).toBe(true);
  });

  it("a corrupt row is quarantined (not lost silently) and strictLoad refuses it", async () => {
    const db = path.join(await tmp(), "events.sqlite");
    const store = createMemorySqliteEventStore({ databasePath: db });
    const log = createMemoryEventLog({ eventStore: store });
    add(log, "good");
    store.close?.();

    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };
    const raw = new DatabaseSync(db);
    const insert = (seq: number, payload: string) =>
      raw.exec(`INSERT INTO omega_memory_events VALUES (${seq}, 'bad${seq}', 'claim', 'x', 's', 'agent', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'p', 'learning', NULL, NULL, NULL, NULL, 'h', 'p', '${payload.replace(/'/g, "''")}')`);
    insert(5, "{not json");
    insert(6, JSON.stringify({ protocol: "omega-memory-event/v0", id: 1 }));
    insert(7, JSON.stringify({ protocol: "nope" }));
    raw.close();

    const lenient = createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath: db }) });
    expect(lenient.list()).toHaveLength(1);
    const report = lenient.loadReport()!;
    expect(report.quarantined.map((q) => q.code)).toEqual(["invalid_json", "invalid_event", "invalid_event"]);
    expect(report.totalLines).toBe(4);
    expect(codeOf(() => createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath: db }), strictLoad: true }))).toBe("MEV_CORRUPT_PERSISTENCE");
  });

  it("refuses a blank path and keeps an in-memory database usable", () => {
    expect(codeOf(() => createMemorySqliteEventStore({ databasePath: "   " }))).toBe("MEV_INVALID_PERSISTENCE");
    const memStore = createMemorySqliteEventStore({ databasePath: ":memory:" });
    const log = createMemoryEventLog({ eventStore: memStore });
    add(log, "x");
    expect(memStore.load(false).events).toHaveLength(1);
    memStore.close?.();
  });
});
