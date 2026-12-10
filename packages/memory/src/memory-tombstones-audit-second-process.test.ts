import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const base = { scope: "workspace" as const, workspaceId: "w", tags: [], importance: 0.5, metadata: {} };
const admin = { reason: "r", allTenants: true as const, actor: { userId: "Ana" } };

describe("a second process", () => {
  it("keeps the audit fields of an entry another instance wrote, after an erase by a fresh module state", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-id-set-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const first = await import("./stores/memory.js");
    const writer = new first.FileMemoryStore(file);
    const record = await writer.put({ ...base, content: "synthetic parked note" });
    await writer.tombstone(record.id, admin);
    vi.resetModules(); // a new process: no module state, no key, no set held in memory
    const second = await import("./stores/memory.js");
    const { verifiablyDeleteMemory: eraseAgain } = await import("./memory-deletion.js");
    const reader = new second.FileMemoryStore(file);
    expect(await eraseAgain(reader, record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    const kept = (await reader.listOperations()).find((o) => o.kind === "record.delete" && o.memoryId === record.id);
    expect(kept).toMatchObject({ actorUserId: "Ana", metadata: { allTenants: true, tombstone: true } });
    expect(kept).not.toHaveProperty("metadata.redacted");
  });
});
