/**
 * Tenant gates that used to fail OPEN:
 *
 *   cap:547  a `session` record is recalled only by a query naming the same session AND the same owner
 *            (both absent counts as the same), so a run with no user id no longer recalls every user's
 *            records in the session, and an owner-less record does not reach a named user;
 *   cap:382  a record whose scope is not one of the six memory scopes is refused on write, and one
 *            already on disk binds to no tenant.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  admittedMemoryRecords,
  filterMemoryRecordsForScopeIdentity
} from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const fileStore = (file: string, options: ConstructorParameters<typeof FileMemoryStore>[1] = {}): FileMemoryStore => new FileMemoryStore(file, { ...options, encryption: false });

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const sessionRecord = (content: string, ownerId?: string) => ({
  scope: "session" as const,
  sessionId: "chat-7",
  content,
  tags: [],
  importance: 0.5,
  ...(ownerId !== undefined ? { ownerId } : {})
});
const recall = (ownerId?: string) => ({
  text: "card charged",
  scopes: ["session" as const],
  sessionId: "chat-7",
  ...(ownerId !== undefined ? { ownerId } : {})
});
const owners = (results: readonly { record: MemoryRecord }[]) =>
  results.map((result) => result.record.ownerId ?? "(none)").sort();

describe("session records stay with the user who wrote them", () => {
  it("a query with no owner does not recall owned session records", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(sessionRecord("alice: my card was charged twice", "alice"));
    await store.put(sessionRecord("bob: was my card charged twice", "bob"));
    await store.put(sessionRecord("anonymous: card charged?"));
    expect(owners(await store.search(recall()))).toEqual(["(none)"]);
  });

  it("a named user recalls only their own session records, not owner-less ones", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(sessionRecord("alice: my card was charged twice", "alice"));
    await store.put(sessionRecord("anonymous: card charged?"));
    expect(owners(await store.search(recall("alice")))).toEqual(["alice"]);
    expect(owners(await store.search(recall("carol")))).toEqual([]);
  });

  it("the list filter applies the same rule", () => {
    const records: MemoryRecord[] = [
      { id: "m1", ...sessionRecord("a", "alice"), createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "m2", ...sessionRecord("b"), createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }
    ];
    expect(filterMemoryRecordsForScopeIdentity(records, { sessionId: "chat-7" }).map((r) => r.id)).toEqual(["m2"]);
    expect(filterMemoryRecordsForScopeIdentity(records, { sessionId: "chat-7", ownerId: "alice" }).map((r) => r.id)).toEqual(["m1"]);
  });
});

describe("a scope that is not a memory scope", () => {
  it("is refused on write by the in-memory and file stores", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-unknown-scope-"));
    dirs.push(dir);
    const bad = { scope: "team", content: "x", tags: [], importance: 0.5 } as unknown as Parameters<InMemoryMemoryStore["put"]>[0];
    await expect(new InMemoryMemoryStore().put(bad)).rejects.toThrow(/scope must be a memory scope/);
    await expect(fileStore(path.join(dir, "memory.json")).put(bad)).rejects.toThrow(/scope must be a memory scope/);
  });

  it("binds to no tenant: a record already stored with it is never admitted", () => {
    const record = {
      id: "mem_team",
      scope: "team",
      content: "team secret",
      tags: [],
      importance: 0.5,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    } as unknown as MemoryRecord;
    const query = { text: "secret", scopes: ["team"] } as unknown as Parameters<typeof admittedMemoryRecords>[1];
    expect(admittedMemoryRecords([record], query)).toEqual([]);
    expect(filterMemoryRecordsForScopeIdentity([record], {})).toEqual([]);
  });

  it("a file record with an unknown scope is reported, not loaded, and kept in the file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-unknown-scope-"));
    dirs.push(dir);
    const filePath = path.join(dir, "memory.json");
    const store = fileStore(filePath);
    const kept = await store.put({ scope: "global", content: "shared", tags: [], importance: 0.5 });
    const document = JSON.parse(await readFile(filePath, "utf8")) as { records: Record<string, unknown>[] };
    document.records.push({ ...document.records[0], id: "mem_team", scope: "team", content: "team secret" });
    await writeFile(filePath, JSON.stringify(document));
    const reopened = fileStore(filePath);
    expect((await reopened.list()).map((record) => record.id)).toEqual([kept.id]);
    expect(reopened.loadReport()?.unreadable).toEqual([
      { list: "records", index: 1, id: "mem_team", reason: 'scope must be a memory scope (got "team")' }
    ]);
  });
});
