// Query transforms with no key and no network: a deterministic concept embedder stands in for an
// embedding model, and a function model answers each transform's fixed prompt.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { asRetriever, type ModelRequest, type RetrieverDocument } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { QueryTransformError } from "@omega/core";
import { corpus, createStore, hyde, main, rewrite, stepBack, type DocsEmbedder } from "./query-transforms.js";

/** Words the stand-in embedder understands, each mapped to five concept axes. Other words embed to nothing. */
const CONCEPTS: Record<string, number[]> = {
  cancel: [1, 0, 0, 0, 0], subscription: [1, 0, 0, 0, 0], billing: [1, 0, 0, 0, 0],
  refund: [0, 1, 0, 0, 0], refunds: [0, 1, 0, 0, 0], money: [0, 1, 0, 0, 0],
  eu: [0, 0, 1, 0, 0], france: [0, 0, 1, 0, 0],
  plan: [0, 0, 0, 1, 0], pricing: [0, 0, 0, 1, 0], paying: [0, 0, 0, 1, 0], month: [0, 0, 0, 1, 0],
  password: [0, 0, 0, 0, 1], reset: [0, 0, 0, 0, 1],
};

/** A deterministic embedder: the sum of each known word's concept vector. */
function conceptEmbedder(): DocsEmbedder {
  const embed = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .reduce((sum, word) => sum.map((value, axis) => value + (CONCEPTS[word]?.[axis] ?? 0)), [0, 0, 0, 0, 0]);
  return { dimensions: 5, embedBatch: async (texts) => texts.map(embed) };
}

const prompt = (request: ModelRequest) => String(request.messages[0]?.content ?? "");

/** Answers each transform's prompt the way a real model might; HyDE gets two different passages. */
function standInModel() {
  let passages = 0;
  return functionModel({
    id: "stand-in",
    respond: (request) => {
      const text = prompt(request);
      if (text.startsWith("Write a short passage")) {
        passages += 1;
        return passages % 2 === 1
          ? "Cancel your subscription from Billing to end the charges."
          : "Open Billing and choose Cancel subscription.";
      }
      if (text.startsWith("Rewrite the question below as one more general question")) return "What is the refund policy?";
      if (text.startsWith("Earlier the user asked about refunds.")) return "refund rules in the EU";
      throw new Error("unexpected prompt");
    },
  });
}

const ids = (docs: RetrieverDocument[]) => docs.map((doc) => doc.id);

async function example() {
  return await main(conceptEmbedder(), standInModel());
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = [
  "hyde: cancel (2 model call(s))",
  "step-back: eu-refunds, refunds, plans (1 model call(s))",
  "rewrite: eu-refunds (1 model call(s))",
];

test("each transform prints the documents it found and its model calls", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const runs = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.deepEqual(runs.hyde.generated, [
    "Cancel your subscription from Billing to end the charges.",
    "Open Billing and choose Cancel subscription.",
  ]);
  assert.deepEqual(runs["step-back"].generated, ["What is the refund policy?"]);
  assert.deepEqual(runs.rewrite.generated, ["refund rules in the EU"]);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/query-transforms.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("HyDE finds the cancellation page that the raw question misses", async () => {
  const store = await createStore(conceptEmbedder());
  const question = "How do I stop paying every month?";
  assert.deepEqual(ids(await asRetriever(store, { k: 1 }).invoke(question)), ["plans"]);
  assert.deepEqual(ids(await hyde(store, standInModel()).invoke(question)), ["cancel"]);
});

test("step-back adds the general refund page to the France-specific results", async () => {
  const store = await createStore(conceptEmbedder());
  const question = "Can I send it back from France?";
  const plain = ids(await asRetriever(store, { k: 2 }).invoke(question));
  assert.ok(!plain.includes("refunds"));
  assert.deepEqual(ids(await stepBack(store, standInModel()).invoke(question)), ["eu-refunds", "refunds", "plans"]);
});

test("rewrite searches with the standalone query and every corpus id is unique", async () => {
  const store = await createStore(conceptEmbedder());
  const result = await rewrite(store, standInModel()).retrieve("and in the EU?");
  assert.deepEqual(result.generated, ["refund rules in the EU"]);
  assert.deepEqual(ids(result.documents), ["eu-refunds"]);
  assert.equal(new Set(ids(corpus)).size, corpus.length);
});

test("a failing model rejects with a typed error that holds no query text", async () => {
  const store = await createStore(conceptEmbedder());
  const failing = functionModel({ respond: () => { throw new Error("rate limited: and in the EU?"); } });
  const error = await rewrite(store, failing).invoke("and in the EU?").catch((e: unknown) => e);
  assert.ok(error instanceof QueryTransformError);
  assert.equal(error.code, "model_failed");
  assert.ok(!error.message.includes("EU"));
});
}
