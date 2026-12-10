// Contextual chunks with no key and no network: a function model writes each chunk's context, and a
// deterministic word embedder stands in for an embedding model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { chunks, headersOnly, main, withContext, type DocsEmbedder } from "./contextual-chunks.js";

const WORDS = ["zephyrco", "revenue", "plants"];

/** A deterministic embedder: one axis per known word. */
function wordEmbedder(): DocsEmbedder {
  const embed = (text: string) => {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return WORDS.map((word) => words.filter((w) => w === word).length);
  };
  return { dimensions: WORDS.length, embedBatch: async (texts) => texts.map(embed) };
}

const prompt = (request: ModelRequest) => String(request.messages[0]?.content ?? "");

/** Answers the way a real model might: the revenue chunk gets the company named in its context. */
function standInModel() {
  return functionModel({
    id: "stand-in",
    respond: (request) => prompt(request).includes("<chunk>\nRevenue")
      ? "From the Zephyrco Q2 report, the revenue results."
      : "From the office guide, the plants section.",
  });
}

const output = [
  "raw BM25: plants",
  "contextual ensemble: revenue",
];

if (process.argv.includes("--example")) {
  await main(wordEmbedder(), standInModel());
} else {
const { test } = await import("node:test");

test("the example prints the raw and the contextual result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main(wordEmbedder(), standInModel());
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/contextual-chunks.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("headers need no model and name the document and section", () => {
  const second = headersOnly()[1]!;
  assert.equal(second.metadata.chunkHeader, "Document: Zephyrco Q2 report\nSection: Results");
  assert.ok(second.pageContent.startsWith("Document: Zephyrco Q2 report\nSection: Results\n\n"));
});

test("one model call per chunk, with the document first in each prompt", async () => {
  const model = standInModel();
  const out = await withContext(model);
  assert.equal(model.requests.length, chunks.length);
  for (const request of model.requests) assert.ok(prompt(request).indexOf("<document>") < prompt(request).indexOf("<chunk>"));
  assert.equal(out[1]!.originalContent, chunks[1]!.pageContent);
  assert.ok(out[1]!.pageContent.startsWith("From the Zephyrco Q2 report"));
});
}
