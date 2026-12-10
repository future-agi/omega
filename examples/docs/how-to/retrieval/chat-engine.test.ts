// A two-turn chat over documents with no key and no network: a deterministic concept embedder stands in for an
// embedding model, and a function model rephrases and answers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { functionModel } from "@omega/core/testing";
import type { ModelRequest } from "@omega/core";
import { createEngine, main, type DocsEmbedder } from "./chat-engine.js";

/** Words the stand-in embedder understands, each mapped to three concept axes. Other words embed to nothing. */
const CONCEPTS: Record<string, number[]> = {
  aurora: [1, 0, 0], camera: [1, 0, 0], price: [1, 0, 0], cost: [1, 0, 0],
  nimbus: [0, 1, 0], lens: [0, 1, 0], colour: [0, 1, 0], blue: [0, 1, 0],
  returns: [0, 0, 1], refund: [0, 0, 1],
};
function conceptEmbedder(): DocsEmbedder {
  const embed = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .reduce((sum, word) => sum.map((value, axis) => value + (CONCEPTS[word]?.[axis] ?? 0)), [0, 0, 0]);
  return { dimensions: 3, embedBatch: async (texts) => texts.map(embed) };
}

const seen: string[] = [];
/** Rephrases a follow-up into a standalone query, and answers from whichever page the prompt carries. */
function standInModel() {
  return functionModel({
    id: "stand-in",
    respond: (request: ModelRequest) => {
      const text = request.messages.map((message) => String(message.content)).join("\n");
      seen.push(text);
      if (request.agent.id === "omega-history-aware-retriever") return "Nimbus lens colour";
      if (text.includes("Nimbus lens ships in blue")) return "It comes in blue.";
      if (text.includes("Aurora camera costs fifty dollars")) return "It costs fifty dollars.";
      throw new Error("unexpected prompt");
    },
  });
}

const output = [
  "It costs fifty dollars. (searched: How much is the Aurora camera?; sources: aurora)",
  "It comes in blue. (searched: Nimbus lens colour; sources: nimbus)",
];

if (process.argv.includes("--example")) {
  await main(conceptEmbedder(), standInModel());
} else {
const { test } = await import("node:test");

test("the follow-up is rephrased with the first turn and answered from the lens page", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { first, second, history } = await main(conceptEmbedder(), standInModel());
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.equal(first.standaloneQuestion, "How much is the Aurora camera?");
  assert.equal(second.standaloneQuestion, "Nimbus lens colour");
  assert.deepEqual(history.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
  assert.ok(seen.some((text) => text.includes("fifty dollars") && text.includes("Chat history")));
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/chat-engine.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("reset forgets the thread's history", async () => {
  const engine = await createEngine(conceptEmbedder(), standInModel());
  await engine.chat("How much is the Aurora camera?");
  await engine.reset();
  assert.deepEqual(await engine.history(), []);
});
}
