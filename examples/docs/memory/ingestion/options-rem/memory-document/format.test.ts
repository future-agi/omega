import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";
import { main } from "./format.ts";

test("format wins, fileName is checked against the body, and a false declaration is refused", async () => {
  assert.deepEqual(await main(), {
    sniffed: "csv (content)",
    declared: "prose (declared)",
    fileName: "prose (extension)",
    wrongHint: "prose (content)",
    wrongFormat: "MEMING_MALFORMED_STRUCTURE"
  });
});

test("the declared format decides the chunks: CSV rows are rendered, prose is kept as written", async () => {
  const binding = { scope: "workspace", workspaceId: "ops" } as const;
  const provenance = { sourceUri: "upload://7f3a", channel: "upload", actor: "ops" };
  const text = "vendor,terms\nKestrel,net 30\nEbro,net 60\nAcme,net 10";
  const contents = async (format?: "prose") => {
    const store = new InMemoryMemoryStore();
    await ingestMemoryDocument({ id: "v", text, binding, provenance, ...(format ? { format } : {}) }, { store });
    return (await store.list("workspace")).map((record) => record.content);
  };
  assert.match((await contents())[0]!, /^columns: vendor, terms/);
  assert.deepEqual(await contents("prose"), [text]);
});

test("with no format or fileName, the extension of provenance.sourceUri is tried", async () => {
  const store = new InMemoryMemoryStore();
  const receipt = await ingestMemoryDocument(
    {
      id: "v",
      text: "vendor,terms\nKestrel,net 30\nEbro,net 60\nAcme,net 10",
      binding: { scope: "workspace", workspaceId: "ops" },
      provenance: { sourceUri: "file:///exports/vendors.md", channel: "upload", actor: "ops" }
    },
    { store }
  );
  assert.equal(`${receipt.format} (${receipt.formatEvidence})`, "markdown (extension)");
});
