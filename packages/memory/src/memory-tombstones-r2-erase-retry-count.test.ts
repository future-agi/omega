/**
 * Lens round 3 (security), P3c: an erase whose operation-log redaction failed leaves the id listed and its text in the log. The retried
 * erase redacts that text inside `delete`, and the receipt's `auditEntriesRedacted` counts the entries the retry redacted, not 0.
 * Synthetic fixtures (Ana); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ documentRename: 0, documentPasses: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // The record document's publish fails with EIO `documentRename` times, after `documentPasses` publishes that land.
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (inject.documentRename > 0 && String(to).endsWith("memory.json")) {
        if (inject.documentPasses > 0) { inject.documentPasses -= 1; return actual.rename(from, to); }
        inject.documentRename -= 1;
        throw Object.assign(new Error("injected EIO on the document rename"), { code: "EIO" });
      }
      return actual.rename(from, to);
    }
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const { verifiablyDeleteMemory } = await import("./memory-deletion.js");

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.documentRename = 0; inject.documentPasses = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_111";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

async function interrupted() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r2-erase-retry-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const open = () => new FileMemoryStore(file, { embedder: null, encryption: false });
  const store = open();
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  inject.documentPasses = 1; // the erase's publish lands; the redaction's does not
  inject.documentRename = 1;
  await expect(verifiablyDeleteMemory(store, ana.id, FAST)).rejects.toThrow(/injected EIO on the document rename/);
  inject.documentRename = 0;
  inject.documentPasses = 0;
  expect(JSON.stringify(await open().listOperations()), "the state under test: the text is still in the log").toContain("ERASURE_CANARY_111");
  return { open, ana };
}

describe("R2-P3c: the receipt of a retried erase counts what the retry redacted", () => {
  it("R2-P3c-same-store: the retry through the same store object reports the entries it redacted", async () => {
    const held = await interrupted();
    const receipt = await verifiablyDeleteMemory(held.open(), held.ana.id, FAST);
    expect(receipt.auditEntriesRedacted).toBeGreaterThan(0);
    expect(JSON.stringify(await held.open().listOperations())).not.toContain("ERASURE_CANARY_111");
  });

  it("R2-P3c-not-carried: a later redaction of the same id by a plain call counts only its own work", async () => {
    const held = await interrupted();
    const store = held.open();
    await verifiablyDeleteMemory(store, held.ana.id, FAST);
    expect(await store.redactMemoryOperations(held.ana.id), "nothing is left to redact").toBe(0);
  });
});
