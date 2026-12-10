import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// A verified erasure must remove the bytes from the database FILES (main db and WAL), not only from live
// reads: SQLite keeps deleted pages until they are overwritten unless secure_delete is on and the WAL is
// checkpointed. Filler records sit on both sides of the doomed one so its page is not at the tail.

const TOKEN = "zq-doomed-token-8842-unique";

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) {
    if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  }
  return hits;
}

describe("SqliteMemoryStore physical erasure", () => {
  it("leaves no trace of the erased content in any file of the store directory", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-erase-"));
    try {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const put = (content: string) => store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5 });
      for (let i = 0; i < 5; i += 1) await put(`filler before ${i} `.repeat(40));
      const doomed = await put(`${TOKEN} ${"payload ".repeat(30)}`);
      for (let i = 0; i < 3; i += 1) await put(`filler after ${i} `.repeat(40));

      const receipt = await verifiablyDeleteMemory(store, doomed.id);
      expect(receipt.verified).toBe(true);
      expect(receipt.auditContentResidual).toBe(false);

      expect(await filesContaining(dir, TOKEN)).toEqual([]);
      await store.close();
      expect(await filesContaining(dir, TOKEN)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
