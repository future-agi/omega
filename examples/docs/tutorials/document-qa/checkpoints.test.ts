// "Answer questions over your documents": one test per step. Each checks the step's Checkpoint
// lines and the effect the step adds: what was stored, what the model was shown, what was erased.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { type RunOutput } from "@future-agi/omega-core";
import {
  ingestMemoryDocument,
  type FileMemoryStore,
  type MemoryRecallExplanation,
  type MemoryRecord,
  type MemorySearchResult
} from "@future-agi/omega-memory";
import { MODELS } from "../../_shared/models.ts";
import { readMemoryStoreText } from "../../../../packages/cli/src/memory-store-reader.test-helper.ts";
import { ingestDocuments, openStore } from "./01-ingest.ts";
import { withSources } from "./02-ask.ts";
import { explainAnswer } from "./03-explain.ts";
import { searchDocuments } from "./04-search-tool.ts";
import { takeDown } from "./05-take-down.ts";
import { buildVectorStore, localEmbedder, QUESTION as PARAPHRASE } from "./06-by-meaning.ts";
import { main as checkpoint, withTempFile } from "./checkpoint.ts";
import { conceptVector, withEmbeddingsStandIn, type StandInRequest } from "./embeddings-stand-in.ts";
import { embedderFromCommandLine, providerFromCommandLine } from "./model.ts";
import { NOT_ANSWERED, OSLO_ANSWER, recalled, SEARCH_ANSWER } from "./replies.ts";

type Log = { mock: { calls: { arguments: unknown[] }[] } };
const lines = (log: Log) => log.mock.calls.map((c) => String(c.arguments[0]));
const dirs: string[] = [];
const tempFile = (name = "memory.json") => {
  const dir = mkdtempSync(join(tmpdir(), "document-qa-test-"));
  dirs.push(dir);
  return join(dir, name);
};

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("checkpoint 1: three files become six chunks, each bound to acme and to its source", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await checkpoint("1");
  assert.deepEqual(lines(log), [
    "handbook: 3 chunk(s), markdown",
    "offices: 2 chunk(s), csv via the tabular connector",
    "it-help: 1 chunk(s), html via the html connector, 2 part(s) dropped"
  ]);
  // The checkpoint removes its store file when it returns, and the store reads its file on each call,
  // so the records are read from a run whose file is still there.
  const records = await withTempFile(async (file) => {
    const store: FileMemoryStore = openStore(file);
    await ingestDocuments(store);
    return store.list();
  });
  assert.equal(records.length, 6);
  for (const record of records) {
    assert.equal(record.scope, "org");
    assert.equal(record.orgId, "acme");
  }
  const contents = records.map((record) => record.content);
  assert.ok(contents.includes("office: North\ncity: Oslo\nwifi_network: acme-north"), "a CSV row keeps its column names");
  assert.ok(!contents.some((text) => /trackVisit|Home \| IT/.test(text)), "the page's script and menu are not stored");

  // Ingesting the same ids again replaces the chunks instead of adding copies.
  const again = openStore(tempFile());
  await ingestDocuments(again);
  await ingestDocuments(again);
  assert.equal((await again.list()).length, 6);
  // A document with no tenant is refused.
  await assert.rejects(
    ingestMemoryDocument({ id: "loose", text: "No tenant.", provenance: { sourceUri: "x", channel: "upload", actor: "me" } } as never, { store: openStore(tempFile()) })
  );
});

test("checkpoint 2: the answer cites the Expenses chunk, which the model was shown first", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("2");
  assert.deepEqual(lines(log), [
    "Q: Do I need approval for a $700 expense?",
    "A: Expenses over $500 need director approval before you pay. [1]",
    "[1] handbook.md, Expenses"
  ]);
  assert.equal(requests.length, 2, "the memory selection call, then the answer");
  const asked = requests[0]!.view.messages.filter((message) => message.role === "user").map((message) => message.text);
  assert.ok(asked.some((text) => text.includes("Choose the 3 memories most useful for answering the question.")));
  const shown = recalled(requests[1]!.view.system);
  assert.equal(shown.length, 3, "topK: 3");
  assert.match(shown[0]!.text, /Expenses over \$500 need director approval/);
  const run = (result as { result: RunOutput }).result;
  assert.deepEqual(run.memoriesWritten, [], "the question is not stored");
  assert.equal(withSources({ ...run, content: "Made up [mem:mem_nope]." } as RunOutput).answer, "Made up [mem:mem_nope].", "an unknown tag stays visible");
});

test("checkpoint 3: the explanation adds up, and names the same chunks the run recalled", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    "#1 0.03 = fusion.bm25 0.01639344 x 1 + fusion.lexical 0.01639344 x 1",
    "   handbook.md, Expenses",
    "#2 0.03 = fusion.bm25 0.01612903 x 1 + fusion.lexical 0.01612903 x 1",
    "   handbook.md, Travel",
    "#3 0.03 = fusion.bm25 0.01587302 x 1 + fusion.lexical 0.01574803 x 1",
    "   handbook.md, Remote work",
    "reconciled: true; same chunks as the run: true",
    "admitted 6 of 6 chunks"
  ]);
  const { result: run, explanation } = result as { result: RunOutput; explanation: MemoryRecallExplanation };
  assert.deepEqual(explanation.surfaced.map((row) => row.recordId), run.memoriesRecalled!.map((record) => record.id));
  for (const row of explanation.surfaced) assert.equal(row.arithmeticReconciled, true);
});

test("step 3: another company's question is explained with Acme's chunks held back", async () => {
  const store = openStore(tempFile());
  await ingestDocuments(store);
  const explanation = await explainAnswer(store, "Do I need approval for a $700 expense?");
  assert.equal(explanation.surfaced.length, 3);
  const other = await (await import("@future-agi/omega-memory")).explainMemoryRecall(store, { text: "expense approval", scopes: ["org"], orgId: "globex" });
  assert.equal(other.surfaced.length, 0);
  assert.equal(other.storeRecordCount, 0, "Acme's chunks are not even counted for Globex");
});

test("checkpoint 4: nothing is recalled up front; the model searches twice and cites both", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("4");
  assert.deepEqual(lines(log), [
    'search "Oslo office wifi network" -> offices.csv, offices row 2 | offices.csv, offices row 1',
    'search "how early to book travel" -> handbook.md, Travel | handbook.md, Remote work',
    `A: ${SEARCH_ANSWER}`
  ]);
  assert.equal(requests[0]!.view.system.includes("Memory context"), false, "no memory policy, no recall");
  assert.deepEqual(requests[0]!.view.tools, ["search_documents"]);
  assert.equal(requests[1]!.view.toolResults.length, 2);
  assert.match(requests[1]!.view.toolResults[0]!.output, /acme-north/);

  const tool = searchDocuments(openStore(tempFile()));
  assert.deepEqual(await tool.execute({ query: "wifi" }, {} as never), { ok: false, error: "No company on this run." });
});

test("checkpoint 5: the page is erased everywhere the store keeps it, and can no longer be quoted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("5");
  assert.deepEqual(lines(log), [
    "before: Out of hours, call Priya Nair on +351 912 000 111. [1] (it-help.html, Password resets)",
    "erased 1 chunk(s) of it-help, operation log scrubbed: true",
    "phone number in the store file: false",
    `after: ${NOT_ANSWERED}`
  ]);
  assert.match(requests[0]!.view.system, /Priya Nair/);
  assert.doesNotMatch(requests[1]!.view.system, /Priya Nair|912 000 111/, "the model is no longer shown it");
  const { reports } = result as { reports: { found: boolean; verified: boolean; auditContentResidual: boolean; reason?: string }[] };
  assert.deepEqual(reports.map((r) => [r.found, r.verified, r.auditContentResidual, r.reason]), [
    [true, true, false, "A personal phone number was published by mistake."]
  ]);
});

test("step 5: taking down a document id that was never ingested erases nothing", async () => {
  const file = tempFile();
  const store = openStore(file);
  await ingestDocuments(store);
  assert.deepEqual(await takeDown(store, "no-such-document", { reason: "test", requestedBy: "test" }), []);
  assert.equal((await store.list()).length, 6);
  assert.match(readMemoryStoreText(file), /912 000 111/);
});

test("checkpoint 6: a question in other words recalls nothing by words, and the Oslo row by meaning", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("6");
  assert.deepEqual(lines(log), [
    "Q: Where do I get online in Norway?",
    "by words: 0 chunk(s)",
    "#1 121.20 = embedding 1 x 120 + readmissionDecay 1.2 x 1",
    "   offices.csv, offices row 2",
    "#2 86.05 = embedding 0.707107 x 120 + readmissionDecay 1.2 x 1",
    "   offices.csv, offices row 1",
    `A: ${OSLO_ANSWER} [1]`,
    "[1] offices.csv, offices row 2"
  ]);
  const step = result as {
    result: RunOutput;
    explanation: MemoryRecallExplanation;
    missed: MemorySearchResult[];
    records: MemoryRecord[];
    embeddingRequests: readonly StandInRequest[];
  };
  assert.deepEqual(step.missed, [], "the store of steps 1-5 finds no word of the question");
  assert.equal(step.records.length, 6, "the same six chunks, in SQLite");
  assert.equal(step.explanation.arithmeticReconciled, true);
  assert.deepEqual(
    step.result.memoriesRecalled!.map((record) => record.id),
    step.explanation.surfaced.map((row) => row.recordId),
    "the agent recalled the chunks the explanation lists, in its order"
  );
  assert.equal(requests.length, 1);
  const shown = recalled(requests[0]!.view.system);
  assert.equal(shown.length, 2, "only the two office rows have any score");
  assert.match(shown[0]!.text, /city: Oslo(?:\\n|\n)wifi_network: acme-north/);

  // What createOpenAIEmbedder sent: Ollama's route and model name, no key, the six chunks in one
  // request, then the question, then, for the agent's default recall, the six chunks' gists.
  const wire = step.embeddingRequests;
  assert.ok(wire.every((request) => request.path === "/v1/embeddings" && request.body.model === "nomic-embed-text"));
  assert.ok(wire.every((request) => request.authorization === undefined), "no key, no authorization header");
  assert.deepEqual(wire.map((request) => request.body.input.length), [6, 1, 6]);
  assert.ok(wire[0]!.body.input.some((text) => text.includes("city: Oslo")));
  assert.deepEqual(wire[1]!.body.input, [PARAPHRASE]);
  assert.ok(wire[2]!.body.input.includes("office north city oslo wifi_network acme offices"));
});

test("step 6: the stand-in's hand-made vectors mark concepts, not words", () => {
  const concepts = (text: string) => conceptVector(text).slice(0, 3);
  assert.deepEqual(concepts(PARAPHRASE), [1, 1, 0], "online, and Norway");
  assert.deepEqual(concepts("office: North\ncity: Oslo\nwifi_network: acme-north"), [1, 1, 0]);
  assert.deepEqual(concepts("office: HQ\ncity: Lisbon\nwifi_network: acme-hq"), [1, 0, 0]);
  assert.equal(conceptVector("Tell your manager which days.").length, 768);
  assert.ok(conceptVector("Tell your manager which days.").every((value) => value === 0), "no concept, the zero vector");
});

test("step 6: ingesting again replaces the chunks and their vectors; indexVectors embeds only the new ones", async () => {
  await withEmbeddingsStandIn(async (standIn) => {
    const file = tempFile("memory.db");
    const store = await buildVectorStore(file, localEmbedder(`${standIn.url}/v1`));
    assert.equal(await store.indexVectors(), 0, "every chunk already has a vector");
    await ingestDocuments(store);
    assert.equal(await store.indexVectors(), 6, "a new ingest gives new chunks, which need vectors");
    assert.equal((await store.list()).length, 6);
    await store.close();
    const db = new DatabaseSync(file);
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM omega_memory_vectors").get() as { n: number };
    db.close();
    assert.equal(Number(n), 6, "no vector of a replaced chunk is left");
  });
});

test("step 6: with no embeddings server, the store keeps no vector and onFallback says why", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  // A port that was free a moment ago, so nothing answers on it.
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const store = await buildVectorStore(tempFile("memory.db"), localEmbedder(`http://127.0.0.1:${port}/v1`));
  try {
    assert.ok(warn.mock.calls.length > 0);
    assert.match(String(warn.mock.calls[0]!.arguments[0]), /^No embeddings, so recall matched words only: /);
    assert.equal(await store.indexVectors(), 0, "a fallback vector is never stored");
    const hits = await store.search({ text: PARAPHRASE, scopes: ["org"], orgId: "acme", limit: 3 });
    assert.deepEqual(hits, [], "so the question finds what words find: nothing");
    const travel = await store.search({
      text: "travel desk",
      scopes: ["org"],
      orgId: "acme",
      limit: 1,
      retrieval: { includeDiagnostics: true }
    });
    assert.match(travel[0]!.record.content, /^Book all travel/, "and a question in the documents' words still works");
    assert.equal(travel[0]!.signals?.embeddingCosine ?? 0, 0, "with no vector term");
  } finally {
    await store.close();
  }
});

test("model.ts: a vendor:model argument, else OMEGA_LIVE_MODEL or OMEGA_LIVE_VERTEX, picks the provider; a missing key or key file is named", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test", GEMINI_API_KEY: "test-key" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.gemini], keys).id, MODELS.gemini);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.gemini }).id, MODELS.gemini);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.gemini], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.gemini);
});

test("model.ts: --embedder picks step 6's embedder; Ollama's nomic-embed-text when there is none", () => {
  assert.equal(embedderFromCommandLine(["node", "step.ts"], {}).id, "openai-embedder:nomic-embed-text@768");
  assert.equal(embedderFromCommandLine(["node", "step.ts", "--embedder=ollama"], {}).id, localEmbedder().id, "step 6's own default");
  assert.equal(embedderFromCommandLine(["node", "step.ts", "--embedder=openai"], {}).id, "openai-embedder:text-embedding-3-small@1536");
  assert.throws(() => embedderFromCommandLine(["node", "step.ts", "--embedder=vertex"], {}), /Vertex credentials are required/);
  assert.throws(() => embedderFromCommandLine(["node", "step.ts", "--embedder=cohere"], {}), /Unknown --embedder=cohere/);
});
