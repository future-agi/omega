import assert from "node:assert/strict";
import { test } from "node:test";
import { ingestMemorySource, InMemoryMemoryStore } from "@omega/memory";
import { main } from "./choosing-connectors.ts";

test("resolution order, sniffing, and refusal of unknown formats", async () => {
  assert.deepEqual(await main(), {
    order: ["tabular", "pdf", "html", "text"],
    csvAsText: "tabular",
    page: "html",
    word: "MEMING_UNSUPPORTED_SOURCE",
    icsByDefault: "MEMING_UNSUPPORTED_SOURCE",
    icsWithMine: "icalendar"
  });
});

test("an unsupported source writes nothing and names every connector it tried", async () => {
  const store = new InMemoryMemoryStore();
  await assert.rejects(
    ingestMemorySource(
      { uri: "file:///contract.docx", bytes: new Uint8Array([80, 75]) },
      { id: "c", binding: { scope: "workspace", workspaceId: "acme" }, actor: "ops" },
      { store }
    ),
    { code: "MEMING_UNSUPPORTED_SOURCE", message: /Supported: tabular, pdf, html, text/ }
  );
  assert.equal((await store.list()).length, 0);
});
