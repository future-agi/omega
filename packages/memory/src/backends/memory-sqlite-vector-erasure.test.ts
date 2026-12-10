import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteVectorMemoryStore } from "./memory-sqlite-vector.js";
import { verifiablyDeleteMemory } from "../memory-deletion.js";

// Erasure must reach the database FILES: filler records on both sides of the doomed one, erase, close,
// then scan every file of the store directory for the token.
const TOKEN = "zq-doomed-vector-token-5531";

describe("SqliteVectorMemoryStore physical erasure", () => {
  it("leaves no trace of the erased record in any file of the store directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqv-erase-"));
    try {
      const store = await SqliteVectorMemoryStore.open(join(dir, "mem.db"));
      const put = (content: string) => store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5 });
      for (let i = 0; i < 5; i += 1) await put(`filler before ${i} `.repeat(40));
      const doomed = await put(`${TOKEN} ${"payload ".repeat(30)}`);
      for (let i = 0; i < 3; i += 1) await put(`filler after ${i} `.repeat(40));
      const receipt = await verifiablyDeleteMemory(store, doomed.id);
      expect(receipt.verified).toBe(true);
      // The store keeps no operation log, so the receipt can be audit-clean: the secret is in no log to scrub.
      expect(receipt.auditContentResidual).toBe(false);
      expect(receipt.physicalResidual).toBe(false);
      expect(receipt.deleted).toBe(true);
      await store.close();
      for (const name of await readdir(dir)) {
        expect((await readFile(join(dir, name))).includes(Buffer.from(TOKEN)), name).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
