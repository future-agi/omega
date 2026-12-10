// RAPTOR retrieval with no key and no network: a concept embedder stands in for an embedding model,
// and a function model writes each summary from the words of its cluster.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { functionModel } from "@omega/core/testing";
import { chunks, main, type TreeEmbedder } from "./raptor-tree.js";

/** Words the stand-in embedder understands. Each is a vector over four topic axes; other words embed to nothing. */
const WORDS: Record<string, number[]> = {
  cat: [1, 0.1, 0, 0], kitten: [1, 0.2, 0, 0], dog: [0.9, 0.3, 0, 0], puppy: [0.9, 0.4, 0, 0],
  car: [0, 0, 1, 0.1], truck: [0, 0, 1, 0.2], plane: [0, 0, 0.9, 0.3], jet: [0, 0, 0.9, 0.4],
};

/** A deterministic embedder: the sum of each known word's vector. */
function conceptEmbedder(): TreeEmbedder {
  const embed = (text: string) => text.toLowerCase().split(/[^a-z]+/)
    .reduce((sum, word) => sum.map((value, axis) => value + (WORDS[word]?.[axis] ?? 0)), [0, 0, 0, 0]);
  return { dimensions: 4, embedBatch: async (texts) => texts.map(embed) };
}

/** Answers each summary prompt with the topic words found in the cluster text. */
function standInModel() {
  return functionModel({
    id: "stand-in",
    respond: (request) => {
      const text = String(request.messages[0]?.content ?? "").toLowerCase();
      return `Summary of: ${Object.keys(WORDS).filter((word) => text.includes(word)).join(" ")}`;
    },
  });
}

async function example() {
  return await main(standInModel(), conceptEmbedder());
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = [
  "levels: 3, nodes: 13, model calls: 3",
  "collapsed: raptor:fc65b89738a80232@1, cat-3@0, dog-1@0",
  "tree traversal: raptor:fc65b89738a80232@1, cat-3@0, raptor:28a347d889f37a16@2",
];

test("the tree has a summary level and one root, and prints both retrieval modes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { tree } = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.equal(tree.rootIds.length, 1);
  assert.equal(tree.nodes.filter((node) => node.level === 0).length, chunks.length);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/raptor-tree.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("collapsed search can return a summary while traversal ends at a chunk of the same topic", async () => {
  const { found } = await example();
  assert.ok(found.collapsed.split(", ").some((entry) => entry.startsWith("raptor:")));
  const leaf = found.traversal.split(", ").find((entry) => entry.endsWith("@0"));
  assert.ok(leaf?.startsWith("cat-") || leaf?.startsWith("dog-"));
});

test("the tree documents carry the level and the source ids, and no vectors", async () => {
  const { tree, docs } = await example();
  assert.equal(docs.length, tree.nodes.length);
  const root = docs.find((doc) => doc.metadata.raptor_level === tree.levels - 1)!;
  assert.deepEqual([...(root.metadata.raptor_source_ids as string[])].sort(), chunks.map((chunk) => chunk.id!).sort());
  assert.ok(!JSON.stringify(docs).includes("vector"));
});
}
