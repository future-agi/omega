import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OmegaMemoryMcpServer, SupermemoryCompat } from "@omega/memory";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteMemoryStore } from "./sqlite.js";

const TEXT = "Mia keeps the blue notebook in the zebra drawer";
const MARK = "zebra drawer";
const MIA = { orgId: "acme", workspaceId: "ws1", ownerId: "mia" };

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

async function open(): Promise<{
  store: SqliteMemoryStore;
  bytes: () => Promise<string>;
  reopen: () => Promise<SqliteMemoryStore>;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-owned-erasure-"));
  folders.push(dir);
  const reopen = () => SqliteMemoryStore.open(path.join(dir, "memory.sqlite"));
  const bytes = async () =>
    (
      await Promise.all(
        (await readdir(dir)).map((name) => readFile(path.join(dir, name), "latin1")),
      )
    ).join("\n");
  return { store: await reopen(), bytes, reopen };
}

describe("forgetting a memory in an existing SQLite memory file", () => {
  it("omega_forget leaves the text in no row, no history entry and no byte of the files", async () => {
    const { store, bytes, reopen } = await open();
    const saved = await store.put({
      kind: "semantic",
      scope: "user",
      content: TEXT,
      tags: [],
      importance: 0.5,
      ...MIA,
    });
    expect(await bytes()).toContain(MARK);
    const answer = await new OmegaMemoryMcpServer({ store }).handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "omega_forget",
        arguments: { recordId: saved.id, tenant: { ...MIA, scope: "user" } },
      },
    });
    expect(JSON.parse((answer!.result as { content: [{ text: string }] }).content[0].text)).toEqual(
      { recordId: saved.id, erased: true, verified: true, cryptographicErasure: false },
    );
    expect(await bytes()).not.toContain(MARK); // while the store is still open: the write-ahead log too
    await store.close();
    expect(await bytes()).not.toContain(MARK);
    const again = await reopen();
    expect(JSON.stringify([await again.list(), await again.listOperations()])).not.toContain(MARK);
    await again.close();
  });

  it("forgetAll removes texts that contain each other", async () => {
    const { store, bytes } = await open(),
      compat = new SupermemoryCompat(store);
    await compat.add({ content: TEXT, containerTag: "mia" });
    await compat.add({ content: `${TEXT}, on the left`, containerTag: "mia" });
    expect(await compat.forgetAll({ containerTag: "mia" })).toEqual({
      erased: true,
      erasedCount: 2,
      containerTag: "mia",
      cryptographicErasure: false,
      verified: true,
    });
    expect(await bytes()).not.toContain(MARK);
    await store.close();
  });
});
