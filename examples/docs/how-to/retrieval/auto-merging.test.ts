// Auto-merging retrieval with no key and no network: a word-count embedder stands in for an embedding model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { guide, main, type DocsEmbedder } from "./auto-merging.js";

/** Three axes: refunds and returns, shipping, and express. Other words embed to nothing. */
function embedder(): DocsEmbedder {
  const axis = (word: string): number[] => {
    if (/^(refunds?|returns)$/.test(word)) return [1, 0, 0];
    if (/^(ship|shipping)$/.test(word)) return [0, 1, 0];
    if (word === "express") return [0, 0, 1];
    return [0, 0, 0];
  };
  return {
    dimensions: 3,
    embedBatch: async (texts) => texts.map((text) => text.toLowerCase().match(/[a-z]+/g)?.map(axis).reduce((a, b) => a.map((v, i) => v + b[i]!), [0, 0, 0]) ?? [0, 0, 0]),
  };
}

const output = ["many: section of 4", "one: sentence of 1"];

if (process.argv.includes("--example")) {
  await main(embedder());
} else {
const { test } = await import("node:test");

test("three matching sentences of one section come back as the whole section", async () => {
  const { many } = await main(embedder());
  assert.equal(many.length, 1);
  assert.equal(many[0]!.metadata.merged, true);
  assert.equal(many[0]!.pageContent, guide.pageContent.split("\n\n")[0]);
  assert.equal((many[0]!.metadata.mergedFrom as string[]).length, 3);
  assert.equal(many[0]!.metadata.source, "help-centre");
});

test("one matching sentence stays a sentence", async () => {
  const { one } = await main(embedder());
  assert.deepEqual(one.map((doc) => doc.pageContent), ["Express shipping takes 1 day."]);
  assert.equal(one[0]!.metadata.merged, false);
});

test("the example command prints the documented lines", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/auto-merging.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});
}
