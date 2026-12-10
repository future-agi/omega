// The how-to's outcome: three formats land as cited chunks under one tenant, the model is shown the
// matching chunk and nothing from the page's script or navigation, the answer's tag resolves to the
// PDF page, and another tenant's run recalls nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { InMemoryMemoryStore, ingestMemorySource } from "@omega/memory";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as check } from "./answer-questions-over-documents-check.ts";
import { handbookQa, ingestFiles, main, withSources } from "./answer-questions-over-documents.ts";
import { quoteExpenseRule, recalledEntries, withComputedReply } from "./replies.ts";

const DOCS = new URL("./fixtures/documents/", import.meta.url);

test("the page's output: three receipts, the answer and its resolved source", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "handbook.pdf: pdf connector, 2 chunk(s)",
    "offices.csv: tabular connector, 2 chunk(s)",
    "it-help.html: html connector, 1 chunk(s)",
    "A: Expenses over 500 EUR need director approval before you pay. [1]",
    "[1] file:///docs/handbook.pdf, page 1"
  ]);
});

test("what the model was shown: the recalled chunks, without the page's script or menu", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withComputedReply(quoteExpenseRule, () => main());
  const system = requests[0]!.view.system;
  const entries = recalledEntries(system);
  assert.ok(entries.length > 0 && entries.length <= 3, "at most topK 3 chunks");
  assert.ok(entries[0]!.text.includes("Expenses over 500 EUR need director approval"));
  assert.equal(system.includes("trackVisit"), false);
  assert.equal(system.includes("HR"), false);
  assert.equal(result.result.memoriesWritten.length, 0, "the agent writes nothing back");
  assert.equal((await result.store.list()).length, 5);
});

test("another tenant's run recalls none of it", async (t) => {
  t.mock.method(console, "log", () => {});
  const store = new InMemoryMemoryStore();
  await ingestFiles(store, DOCS);
  const { result, requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { text: "The memory context does not answer that." })] },
    () => runAgent(handbookQa, "Do I need approval for a 700 EUR expense?", { memory: store, run: { orgId: "globex" } })
  );
  assert.equal(result.memoriesRecalled, undefined);
  assert.doesNotMatch(requests[0]!.view.system, /Relevant memory|Expenses over 500 EUR|handbook/);
});

test("a tag the run did not recall is left as written", () => {
  const { answer, sources } = withSources({ content: "Yes [mem:invented]", memoriesRecalled: [] } as never);
  assert.equal(answer, "Yes [mem:invented]");
  assert.deepEqual(sources, []);
});

test("re-ingesting a file replaces its chunks, and an unknown format is refused", async (t) => {
  t.mock.method(console, "log", () => {});
  const store = new InMemoryMemoryStore();
  await ingestFiles(store, DOCS);
  await ingestFiles(store, DOCS);
  assert.equal((await store.list()).length, 5);
  await assert.rejects(
    ingestMemorySource(
      { uri: "file:///docs/budget.zip", bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]), filename: "budget.zip" },
      { id: "budget", binding: { scope: "org", orgId: "acme" }, actor: "hr-team" },
      { store }
    ),
    /No connector can read/
  );
});

test("ingestMemoryDocument stores text you already hold, under the same tenant, with no source unit", async () => {
  const { ingestMemoryDocument } = await import("@omega/memory");
  const store = new InMemoryMemoryStore();
  const receipt = await ingestMemoryDocument({
    id: "wifi-note",
    text: "Guests use the acme-guest network. The password changes every Monday.",
    binding: { scope: "org", orgId: "acme" },
    provenance: { sourceUri: "note://it/wifi", channel: "manual", actor: "it-team" }
  }, { store });
  assert.equal(receipt.chunkCount, 1);
  const [record] = await store.list();
  const ingest = record!.metadata?.ingest as { sourceUri: string; sourceUnit?: unknown; connectorId?: unknown };
  assert.equal(record!.orgId, "acme");
  assert.equal(ingest.sourceUri, "note://it/wifi");
  assert.equal(ingest.sourceUnit, undefined, "no connector, so no page or row");
  assert.equal(ingest.connectorId, undefined);
});

test("chunkMemoryDocument previews the split and stores nothing", async () => {
  const { chunkMemoryDocument } = await import("@omega/memory");
  const chunks = chunkMemoryDocument({
    id: "offices",
    text: "office,city\nHQ,Lisbon\nNorth,Oslo\n",
    binding: { scope: "org", orgId: "acme" },
    provenance: { sourceUri: "file:///docs/offices.csv", channel: "upload", actor: "hr-team" }
  });
  assert.ok(chunks.length > 0);
  assert.ok(chunks.every((chunk) => chunk.documentId === "offices"));
});
