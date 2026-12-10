import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import * as memory from "@omega/memory";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConnector } from "@omega/memory/stores";
import { isManagedWorkingBlock, workingMemoryUpdateTool } from "./memory-block-tools.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const MARKER = "SYNTHETIC-PLAN-q7Zr2xKd41";
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

function run(userId: string): ToolExecutionContext {
  const agent = { id: "atlas", memory: { enabled: true, scopes: ["session", "user"], workingMemory: { scope: "user" } } as JsonObject };
  return { agent, userId, sessionId: `s-${userId}`, workspaceId: "w", orgId: "o", screenMemoryBlockWrite: async (s: string) => s } as unknown as ToolExecutionContext;
}

type Erase = (store: MemoryConnector, blockId: string, options?: { reason?: string; requestedBy?: string }) =>
  Promise<{ blockId: string; found: boolean; verified: boolean; auditEntriesRedacted: number; auditContentResidual: boolean }>;
const eraseBlock = (memory as unknown as { verifiablyEraseMemoryBlock?: Erase }).verifiablyEraseMemoryBlock;

async function writeAndErase(store: MemoryConnector) {
  const tool = workingMemoryUpdateTool({ store });
  await tool.execute({ content: `plan: ${MARKER}-1` }, run("alice"));
  await tool.execute({ content: `plan: ${MARKER}-2` }, run("alice"));
  await tool.execute({ content: "plan: bob keeps his" }, run("bob"));
  const owned = (await store.listBlocks({ ownerId: "alice" })).filter(isManagedWorkingBlock);
  expect(owned).toHaveLength(1);
  const recorded = memory.memoryOperationChain(await store.listOperations());
  expect(typeof eraseBlock).toBe("function");
  const receipt = await eraseBlock!(store, owned[0]!.id, { reason: "synthetic erase request", requestedBy: "dpo@example.test" });
  expect(receipt).toMatchObject({ blockId: owned[0]!.id, found: true, verified: true, auditContentResidual: false });
  expect(receipt.auditEntriesRedacted).toBeGreaterThanOrEqual(3);
  const blocks = await store.listBlocks();
  expect(JSON.stringify(blocks)).not.toContain(MARKER);
  expect(blocks.map((block) => block.ownerId)).toEqual(["bob"]);
  const operations = await store.listOperations();
  expect(JSON.stringify(operations)).not.toContain(MARKER);
  expect(operations.filter((op) => op.blockId === owned[0]!.id).every((op) => op.before === undefined && op.after === undefined)).toBe(true);
  // The rewrite is re-anchored where the store keeps a hash chain (SQLite rewrites rows in place and keeps none).
  if (!(store instanceof SqliteMemoryStore)) {
    const verdict = memory.verifyMemoryOperationChain(operations, recorded, { prefix: true, reanchor: await memory.memoryChainReanchorVerifier(store) });
    // A store with no data key anchors under a constant label and reports "unkeyed"; a sealed store verifies.
    expect(verdict.ok || verdict.reanchor === "unkeyed").toBe(true);
  }
  // A second erase finds nothing and claims nothing.
  expect(await eraseBlock!(store, owned[0]!.id)).toMatchObject({ found: false, verified: true });
  return owned[0]!.id;
}

it("erases an agent-written working block from an in-memory store, with its log copies", async () => {
  await writeAndErase(new InMemoryMemoryStore());
});

it("erases an agent-written working block from a file store, file bytes included", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-block-erase-")); dirs.push(dir);
  const file = join(dir, "memory.json");
  const store = new FileMemoryStore(file, { embedder: null, lexical: false, encryption: false });
  await writeAndErase(store);
  expect(await readFile(file, "utf8")).not.toContain(MARKER);
  const reopened = new FileMemoryStore(file, { embedder: null, lexical: false, encryption: false });
  expect(JSON.stringify(await reopened.listBlocks())).not.toContain(MARKER);
});

it("erases an agent-written working block from an encrypted file store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-block-erase-sealed-")); dirs.push(dir);
  const file = join(dir, "memory.json");
  await writeAndErase(new FileMemoryStore(file, { embedder: null, lexical: false }));
});

it("erases an agent-written working block from a SQLite store, database bytes included", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-block-erase-sqlite-")); dirs.push(dir);
  const file = join(dir, "memory.sqlite");
  const store = await SqliteMemoryStore.open(file);
  try {
    await writeAndErase(store);
  } finally { store.close(); }
  expect((await readFile(file)).includes(Buffer.from(MARKER))).toBe(false);
});

it("a block erase whose WAL checkpoint a reader blocks reads physicalResidual and not verified", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-block-erase-wal-")); dirs.push(dir);
  const file = join(dir, "memory.sqlite");
  const store = await SqliteMemoryStore.open(file);
  const reader = new DatabaseSync(file);
  try {
    await workingMemoryUpdateTool({ store }).execute({ content: `plan: ${MARKER}-wal` }, run("alice"));
    const [block] = (await store.listBlocks({ ownerId: "alice" })).filter(isManagedWorkingBlock);
    reader.exec("BEGIN"); reader.prepare("SELECT count(*) FROM sqlite_master").get();
    const receipt = await eraseBlock!(store, block!.id) as { verified: boolean; physicalResidual?: boolean };
    expect(store.physicalErasureResidual()).toBe(true);
    expect(receipt.physicalResidual).toBe(true);
    expect(receipt.verified).toBe(false);
  } finally { try { reader.exec("ROLLBACK"); } catch {} reader.close(); store.close(); }
}, 20_000);
