import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";
import { main } from "./provenance.ts";

test("all five provenance fields are stored; a blank actor is refused and the earlier record stays", async () => {
  assert.deepEqual(await main(), {
    stored: {
      sourceUri: "gdrive://files/1Qx9",
      channel: "connector:gdrive",
      actor: "drive-sync",
      sourceUpdatedAt: "2026-09-20T08:00:00.000Z",
      extra: { folder: "Finance/Close" }
    },
    content: "Close the Q3 books by October 7.",
    unattributed: "MEMING_INVALID_DOCUMENT"
  });
});

test("sourceUri and channel are required too; the ingest time is stored beside them", async () => {
  const store = new InMemoryMemoryStore();
  const binding = { scope: "global" } as const;
  for (const provenance of [
    { sourceUri: " ", channel: "upload", actor: "ops" },
    { sourceUri: "u", channel: "", actor: "ops" }
  ]) {
    await assert.rejects(ingestMemoryDocument({ id: "d", text: "x", binding, provenance }, { store }), {
      code: "MEMING_INVALID_DOCUMENT"
    });
  }
  await ingestMemoryDocument(
    { id: "d", text: "Kept.", binding, provenance: { sourceUri: "u", channel: "paste", actor: "ops" } },
    { store }
  );
  const [record] = await store.list("global");
  const ingest = record?.metadata?.ingest as Record<string, unknown>;
  assert.equal(typeof ingest.ingestedAt, "string");
  assert.equal("sourceUpdatedAt" in ingest, false);
  assert.equal("extra" in ingest, false);
});
