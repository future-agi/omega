// Metadata extraction with no key and no network: a function model answers each extractor's fixed
// prompt, and a deterministic word embedder stands in for an embedding model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { MetadataExtractionError, extractMetadata, keywordExtractor } from "@omega/core";
import { chunks, enrich, main, type DocsEmbedder } from "./metadata-extractors.js";

const WORDS = ["cancel", "refunds", "money", "password", "plan"];

/** A deterministic embedder: one axis per known word ("money" shares the refunds axis). */
function wordEmbedder(): DocsEmbedder {
  const embed = (text: string) => {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return WORDS.map((word, axis) => words.filter((w) => w === word || (axis === 1 && w === "money")).length);
  };
  return { dimensions: WORDS.length, embedBatch: async (texts) => texts.map(embed) };
}

const prompt = (request: ModelRequest) => String(request.messages[0]?.content ?? "");

/** Answers each extractor's prompt the way a real model might. */
function standInModel() {
  return functionModel({
    id: "stand-in",
    respond: (request) => {
      const text = prompt(request);
      const excerpt = text.slice(text.lastIndexOf("Excerpt"));
      if (text.startsWith("Give a short title")) return text.includes("Billing") ? "Billing help" : "Account security";
      if (text.startsWith("List")) {
        if (excerpt.includes("cancel")) return "cancel, subscription, billing, extra";
        if (excerpt.includes("refunds")) return "refunds, 14 days";
        return "password, settings";
      }
      if (text.startsWith("Extract")) return excerpt.includes("Free plan") ? '{"plan":"Free"}' : '{"plan":"Pro"}';
      throw new Error("unexpected prompt");
    },
  });
}

async function example() {
  return await main(wordEmbedder(), standInModel());
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = [
  "billing-1: Billing help | cancel,subscription,billing | Pro",
  "billing-2: Billing help | refunds,14 days | Pro",
  "free-1: Account security | password,settings | Free",
  "Pro results: refunds, cancel (8 model calls, 0 failures)",
];

test("the example prints each enriched chunk and the Pro-only results", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.equal(run.calls, 8);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/metadata-extractors.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("the filter keeps the Free chunk out of the results and the input chunks are untouched", async () => {
  const run = await example();
  assert.deepEqual(run.pro.map((doc) => doc.metadata.plan), ["Pro", "Pro"]);
  assert.deepEqual(chunks.map((chunk) => Object.keys(chunk.metadata)), [["source"], ["source"], ["source"]]);
});

test("an invalid plan is recorded as a failure and the field is left out", async () => {
  const model = functionModel({
    respond: (request) => prompt(request).startsWith("Extract") ? '{"plan":"Enterprise"}' : "Title\nignored",
  });
  const { docs, failures } = await enrich(model);
  assert.deepEqual(failures.map((failure) => failure.code), ["invalid_output", "invalid_output", "invalid_output"]);
  assert.ok(docs.every((doc) => !("plan" in doc.metadata)));
});

test("failFast rejects with a typed error that holds no document text", async () => {
  const failing = functionModel({ respond: () => { throw new Error("rate limited: Pro plan"); } });
  const error = await extractMetadata(chunks, { model: failing, extractors: [keywordExtractor()], failFast: true })
    .catch((e: unknown) => e);
  assert.ok(error instanceof MetadataExtractionError);
  assert.equal(error.code, "model_failed");
  assert.ok(!error.message.includes("Pro"));
});
}
