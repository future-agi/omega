import { describe, expect, it } from "vitest";
import { createMemoryWriteGate } from "./guards/gate.js";
import { MemoryIngestError, ingestMemoryDocument, type MemoryDocument } from "./ingest/index.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

/**
 * Ingestion's `writeGate`: the memory write gate screens every chunk before anything is written. A
 * refused chunk refuses the whole document and leaves the store as it was; a redacted one is stored,
 * and extracted, as the gate's copy. The default gate screens when the option is omitted (L08-11);
 * `writeGate: false` stores chunks as given.
 */

const FAKE_AWS_KEY_ID = "AKIA" + "ABCDEFGHIJKLMNOP";

function runbook(text: string): MemoryDocument {
  return {
    id: "runbook",
    text,
    binding: { scope: "workspace", workspaceId: "w1" },
    provenance: { sourceUri: "file:///runbook.md", channel: "upload", actor: "user:ana" }
  };
}

const withKey = `The deploy job signs in with ${FAKE_AWS_KEY_ID} before it uploads the build.`;

describe("ingestion writeGate", () => {
  it("stores chunks as given with writeGate: false (and a store built with writeGate: false)", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await ingestMemoryDocument(runbook(withKey), { store, writeGate: false });

    expect(JSON.stringify(await store.list())).toContain(FAKE_AWS_KEY_ID);
  });

  it("refuses a document whose chunk holds a secret when no gate is named (the default gate)", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await expect(ingestMemoryDocument(runbook(withKey), { store })).rejects.toMatchObject({ code: "MEMING_WRITE_BLOCKED" });
    expect(await store.list()).toEqual([]);
  });

  it("refuses a document whose chunk the gate blocks, before the previous version is replaced", async () => {
    const store = new InMemoryMemoryStore();
    await ingestMemoryDocument(runbook("The deploy job uploads the build every night."), { store });

    const refused = ingestMemoryDocument(runbook(withKey), { store, writeGate: createMemoryWriteGate() });

    await expect(refused).rejects.toBeInstanceOf(MemoryIngestError);
    await expect(refused).rejects.toMatchObject({
      code: "MEMING_WRITE_BLOCKED",
      details: { documentId: "runbook", chunkIndex: 0, blockedBy: ["secret.aws-access-key-id"] }
    });
    const stored = await store.list();
    expect(stored.map((record) => record.content)).toEqual(["The deploy job uploads the build every night."]);
    expect(JSON.stringify(stored)).not.toContain(FAKE_AWS_KEY_ID);
  });

  it("with writeGate: false and a store that screens, a chunk the store refuses leaves the previous version as it was", async () => {
    const store = new InMemoryMemoryStore();
    await ingestMemoryDocument(runbook("# Deploy\n\nThe deploy job uploads the build every night."), { store });
    const before = await store.list();
    const twoChunks = runbook(`# Deploy\n\nThe deploy job uploads the build at noon.\n\n# Sign-in\n\n${withKey}`);

    await expect(ingestMemoryDocument(twoChunks, { store, writeGate: false })).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });

    expect(await store.list()).toEqual(before);
  });

  it("stores and extracts the redacted copy when the gate redacts instead of refusing", async () => {
    const store = new InMemoryMemoryStore();
    const gate = createMemoryWriteGate({ blockOn: { secrets: false } });

    const receipt = await ingestMemoryDocument(runbook(withKey), { store, writeGate: gate });

    const stored = await store.list();
    expect(receipt.recordIds).toHaveLength(1);
    expect(stored[0]?.content).toBe(
      "The deploy job signs in with [REDACTED:secret.aws-access-key-id] before it uploads the build."
    );
    expect(JSON.stringify(stored)).not.toContain(FAKE_AWS_KEY_ID);
    expect(stored[0]?.metadata).toHaveProperty("ingest.documentId", "runbook");
    expect(stored[0]?.metadata).toHaveProperty("memoryGuard");
  });

  it("leaves a clean document exactly as it is stored without a gate", async () => {
    const clean = runbook("The deploy job uploads the build every night.");
    const plain = new InMemoryMemoryStore();
    const gated = new InMemoryMemoryStore();
    await ingestMemoryDocument(clean, { store: plain });
    await ingestMemoryDocument(clean, { store: gated, writeGate: createMemoryWriteGate() });

    const [a] = await plain.list();
    const [b] = await gated.list();
    expect(b?.content).toBe(a?.content);
    expect(b?.metadata).not.toHaveProperty("memoryGuard");
  });
});
