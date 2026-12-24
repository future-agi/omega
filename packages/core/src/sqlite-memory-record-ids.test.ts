/**
 * The core SQLite record store keeps an id of plain digits, and the memory tools show it, so the record is found, changed
 * and forgotten by the id shown. Synthetic values only.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  OmegaMemoryMcpServer,
  luhnValid,
  scanSecretsAndPii,
  type MemoryRecord,
} from "@omega/memory";
import { expect, it } from "vitest";
import { SqliteMemoryStore } from "./sqlite.js";

/** An id of `length` digits that passes the card check. */
function cardShapedId(length: number): string {
  const stem = "4".padEnd(length - 1, "1");
  for (let last = 0; last < 10; last += 1) if (luhnValid(`${stem}${last}`)) return `${stem}${last}`;
  throw new Error("no check digit");
}
const IDS = [13, 14, 15, 16, 17, 18, 19].map(cardShapedId);
const AT = "2026-01-01T00:00:00.000Z";
const record = (id: string, content: string): MemoryRecord => ({
  id,
  scope: "workspace",
  workspaceId: "ws",
  kind: "semantic",
  content,
  tags: [],
  importance: 0.7,
  metadata: {},
  createdAt: AT,
  updatedAt: AT,
});

it("saves, lists, finds, changes and forgets a lesson by an id of digits in the core SQLite store", async () => {
  const store = await SqliteMemoryStore.open(
    path.join(mkdtempSync(path.join(tmpdir(), "omega-ids-")), "memory.db"),
  );
  /** A restore keeps the ids of its records. */
  const save = async (records: readonly MemoryRecord[]): Promise<void> => {
    const source = new InMemoryMemoryStore();
    await source.importPortableState({
      blocks: [],
      links: [],
      operations: [],
      records: [...records],
    });
    await store.restoreSnapshot(await source.exportSnapshot());
  };
  const server = new OmegaMemoryMcpServer({
    store,
    defaultTenant: { workspaceId: "ws", scope: "workspace" },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const answer = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    return JSON.parse(
      (answer!.result as { content: [{ text: string }] }).content[0].text,
    ) as Record<string, unknown>;
  };
  const shown = async (): Promise<string[]> =>
    ((await call("omega_recall", { query: "deploy lane", limit: 20 })).results as { id: string }[])
      .map((hit) => hit.id)
      .sort();

  for (const id of IDS) expect(scanSecretsAndPii(id)).toHaveLength(1);
  await save(
    IDS.map((id) => record(id, `Lesson ${id.length}: deploy the staging lane before noon`)),
  );
  expect((await store.list()).map((held) => held.id).sort()).toEqual([...IDS].sort());
  expect(await shown()).toEqual([...IDS].sort());

  await save(IDS.map((id) => record(id, `Lesson ${id.length}: deploy the lane after noon`)));
  expect((await store.list()).find((held) => held.id === IDS[3])?.content).toBe(
    "Lesson 16: deploy the lane after noon",
  );
  for (const id of await shown()) {
    expect(await call("omega_forget", { recordId: id })).toMatchObject({
      recordId: id,
      erased: true,
    });
  }
  expect(await store.list()).toEqual([]);
  store.close();
});
