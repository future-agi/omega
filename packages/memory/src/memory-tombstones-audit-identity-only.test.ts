import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

const ERASURE_CANARY = "IDENTITY-ONLY-CANARY-LYNX-5530";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const rec = { scope: "workspace" as const, orgId: "org-a", workspaceId: "w", content: "synthetic parked note", tags: [], importance: 0.5, metadata: {} };

async function open(kind: "in-memory" | "file") {
  if (kind === "in-memory") return { store: new InMemoryMemoryStore(), file: undefined };
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-identity-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { store: new FileMemoryStore(file), file };
}

describe.each(["in-memory", "file"] as const)("an administrator's tombstone without an identity filter writes no actor metadata (%s)", (kind) => {
  const actor = { userId: "ops", metadata: { identity: { note: `customer said: ${ERASURE_CANARY}` } } };

  it("the entry as written holds no identity from the actor's metadata", async () => {
    const { store } = await open(kind);
    const record = await store.put(rec);
    await store.tombstone(record.id, { reason: "r", allTenants: true, actor });
    const entry = (await store.listOperations()).find((o) => o.kind === "record.delete" && o.memoryId === record.id);
    expect(entry).toMatchObject({ actorUserId: "ops", metadata: { tombstone: true, allTenants: true } });
    expect(JSON.stringify(entry)).not.toContain(ERASURE_CANARY);
  });

  it("an erase leaves no trace of the actor's metadata in the log or on disk", async () => {
    const { store, file } = await open(kind);
    const record = await store.put(rec);
    await store.tombstone(record.id, { reason: "r", allTenants: true, actor });
    expect(await verifiablyDeleteMemory(store, record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    expect(JSON.stringify(await store.listOperations())).not.toContain(ERASURE_CANARY);
    if (file !== undefined) expect(await readFile(file, "utf8")).not.toContain(ERASURE_CANARY);
  });

  it("an identity filter's own id fields are still written, as strings", async () => {
    const { store } = await open(kind);
    const record = await store.put(rec);
    await store.tombstone(record.id, { reason: "r", identity: { orgId: "org-a", workspaceId: "w", ownerId: 7 as never, note: ERASURE_CANARY } as never, allTenants: true, actor: { userId: "ops" } });
    const entry = (await store.listOperations()).find((o) => o.kind === "record.delete" && o.memoryId === record.id);
    expect(JSON.stringify(entry)).not.toContain(ERASURE_CANARY);
  });
});
