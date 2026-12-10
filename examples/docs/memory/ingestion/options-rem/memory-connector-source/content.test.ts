import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemorySource } from "@omega/memory";
import { main } from "./content.ts";

test("the hints pick the connector and name the table; text wins over bytes; binary needs bytes", async () => {
  assert.deepEqual(await main(), {
    uriOnly: "MEMING_UNSUPPORTED_SOURCE",
    mediaType: 'tabular "export": vendor: Kestrel',
    filename: 'tabular "vendors": vendor: Kestrel',
    textFirst: 'text "notes": Edited copy.',
    bytesOnly: 'text "notes": Original upload.',
    neither: "MEMING_UNREADABLE_SOURCE",
    pdfAsText: "MEMING_UNREADABLE_SOURCE"
  });
});

test("a blank uri is refused before any connector runs; the uri is stored as sourceUri", async () => {
  const store = new InMemoryMemoryStore();
  const spec = { id: "notes", binding: { scope: "global" }, actor: "ops" } as const;
  await assert.rejects(ingestMemorySource({ uri: "  ", text: "x" }, spec, { store }), {
    code: "MEMING_INVALID_DOCUMENT"
  });
  await ingestMemorySource({ uri: "file:///notes.txt", text: "Kept." }, spec, { store });
  const [record] = await store.list("global");
  assert.equal((record?.metadata?.ingest as { sourceUri: string }).sourceUri, "file:///notes.txt");
});
