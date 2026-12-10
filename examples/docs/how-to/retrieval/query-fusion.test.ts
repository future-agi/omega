// Query fusion with no key and no network: a deterministic concept embedder stands in for an embedding
// model, and a function model writes the query variants.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createBM25Retriever, InMemoryVectorStore, QueryFusionError, type ModelRequest, type RetrieverDocument } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { corpus, createSources, fusion, main, type DocsEmbedder } from "./query-fusion.js";

/** Words the stand-in embedder understands, each mapped to five concept axes. Other words embed to nothing. */
const CONCEPTS: Record<string, number[]> = {
  cancel: [1, 0, 0, 0, 0], subscription: [1, 0, 0, 0, 0], stop: [0.4, 0, 0, 0, 0],
  billing: [0, 1, 0, 0, 0], invoices: [0, 1, 0, 0, 0], month: [0, 0.5, 0, 0, 0],
  refund: [0, 0, 1, 0, 0], refunds: [0, 0, 1, 0, 0], return: [0, 0, 1, 0, 0],
  plan: [0, 0, 0, 1, 0], pricing: [0, 0, 0, 1, 0], paying: [0, 0, 0, 0.6, 0],
  password: [0, 0, 0, 0, 1], reset: [0, 0, 0, 0, 1],
};

/** A deterministic embedder: the sum of each known word's concept vector. */
function conceptEmbedder(): DocsEmbedder {
  const embed = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .reduce((sum, word) => sum.map((value, axis) => value + (CONCEPTS[word]?.[axis] ?? 0)), [0, 0, 0, 0, 0]);
  return { dimensions: 5, embedBatch: async (texts) => texts.map(embed) };
}

const prompt = (request: ModelRequest) => String(request.messages[0]?.content ?? "");

/** Writes two variants of any question: the words a help page would use. */
function standInModel() {
  const requests: string[] = [];
  const model = functionModel({
    id: "stand-in",
    respond: (request) => {
      requests.push(prompt(request));
      return "1. cancel subscription\n2. billing invoices";
    },
  });
  return { model, requests };
}

const ids = (docs: RetrieverDocument[]) => docs.map((doc) => doc.id);
const QUESTION = "How do I stop paying every month?";

async function example() {
  return await main(conceptEmbedder(), standInModel().model);
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = [
  "reciprocal_rank: cancel, plans, invoices (3 queries, 1 model call(s))",
  "relative_score: cancel, invoices, plans (3 queries, 1 model call(s))",
];

test("each mode prints the fused ids, the query count and one model call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const runs = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.deepEqual(runs.reciprocal_rank.queries, [QUESTION, "cancel subscription", "billing invoices"]);
  assert.equal(runs.relative_score.modelCalls, 1);
});

test("the question alone ranks the cancellation page below invoices; fusion puts it first", async () => {
  const embedder = conceptEmbedder();
  const store = new InMemoryVectorStore({ embedder });
  await store.addDocuments(corpus);
  const keyword = createBM25Retriever(corpus, { k: 3 });
  assert.equal(ids(await keyword.invoke(QUESTION))[0], "invoices");
  const { model, requests } = standInModel();
  const result = await fusion(await createSources(embedder), model, "reciprocal_rank").invoke(QUESTION);
  assert.equal(ids(result)[0], "cancel");
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /Generate 2 search queries/);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/query-fusion.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("a failing model rejects with a typed error that holds no query text", async () => {
  const failing = functionModel({ respond: () => { throw new Error(`rate limited: ${QUESTION}`); } });
  const error = await fusion(await createSources(conceptEmbedder()), failing, "simple").invoke(QUESTION).catch((e: unknown) => e);
  assert.ok(error instanceof QueryFusionError);
  assert.equal(error.code, "model_failed");
  assert.ok(!error.message.includes("paying"));
});
}
