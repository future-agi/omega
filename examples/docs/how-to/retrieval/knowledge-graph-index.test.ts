// The knowledge-graph index with no key and no network: a function model answers extraction and entity prompts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { KnowledgeGraphError, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { chunks, createIndex, main, schemaExtractor } from "./knowledge-graph-index.js";

const prompt = (request: ModelRequest) => String(request.messages[0]?.content ?? "");

/** Answers each prompt the way a real model might. */
function standInModel() {
  return functionModel({
    id: "stand-in",
    respond: (request) => {
      const text = prompt(request);
      if (text.startsWith("List up to")) return JSON.stringify({ entities: ["Ada Lovelace", "A. Lovelace"] });
      if (text.includes("Ada Lovelace worked")) {
        return JSON.stringify({ triplets: [{ subject: "Ada Lovelace", relation: "worked with", object: "Charles Babbage" }] });
      }
      if (text.includes("Analytical Engine")) {
        return JSON.stringify({ triplets: [{ subject: "charles babbage", relation: "designed", object: "Analytical Engine" }] });
      }
      throw new Error("unexpected prompt");
    },
  });
}

const output = [
  "inserted 2 triplets from 2 chunks",
  "Ada Lovelace -[WORKED_WITH]-> Charles Babbage",
  "Ada Lovelace -[WORKED_WITH]-> Charles Babbage | Charles Babbage -[DESIGNED]-> Analytical Engine",
  "tools: knowledge_graph_retrieve, knowledge_graph_insert",
];

if (process.argv.includes("--example")) {
  await main(standInModel());
} else {
  const { test } = await import("node:test");

  test("the index prints the walks around the matched entity", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { results, tools } = await main(standInModel());
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
    assert.deepEqual(results.map((result) => result.metadata.sourceIds), [["people"], ["people", "machine"]]);
    assert.equal(tools[1]?.annotations?.approval?.mode, "always");
  });

  test("the documented command prints only the same output", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
    const stdout = execFileSync(process.execPath, [
      "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
      "examples/docs/how-to/retrieval/knowledge-graph-index.test.ts", "--example",
    ], { encoding: "utf8", env });
    assert.equal(stdout.trim(), output.join("\n"));
  });

  test("the schema extractor refuses a reply with no triplets array and its error holds no text", async () => {
    const model = functionModel({ respond: () => "no idea about Ada Lovelace" });
    const index = createIndex(model);
    const error = await index.insert([chunks[0]!]).catch((e: unknown) => e);
    assert.ok(error instanceof KnowledgeGraphError);
    assert.equal(error.code, "invalid_output");
    assert.ok(!error.message.includes("Ada"));
    assert.equal(schemaExtractor.kind, "schema");
  });
}
