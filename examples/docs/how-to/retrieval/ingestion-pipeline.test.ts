// Ingestion with no key and no network: a deterministic word embedder stands in for an embedding model, and the step cache is a temporary directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, pages, type DocsEmbedder } from "./ingestion-pipeline.js";

const WORDS = ["refunds", "cancel", "password", "security", "settings"];

/** A deterministic embedder: one axis per known word. */
function wordEmbedder(): DocsEmbedder {
  const embed = (text: string) => {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return WORDS.map((word) => words.filter((w) => w === word).length);
  };
  return { dimensions: WORDS.length, embedBatch: async (texts) => texts.map(embed) };
}

async function example() {
  const dir = await mkdtemp(join(tmpdir(), "omega-ingestion-docs-"));
  try {
    return await main(wordEmbedder(), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = [
  "first run: 4 added, 0 deleted, 0 skipped, 0 cache hits, 2 label calls",
  "second run: 0 added, 0 deleted, 4 skipped, 4 cache hits, 0 label calls",
  "after an edit: 1 added, 1 deleted, 3 skipped, 2 cache hits, 1 label calls",
  "password: Change a password from Settings.",
];

test("the example prints what each run did", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.equal(run.calls.count, 3);
});

test("the documented command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/ingestion-pipeline.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("the edit replaces only the changed page's chunk and leaves the input pages as they were", async () => {
  const before = JSON.stringify(pages);
  const run = await example();
  assert.equal(JSON.stringify(pages), before);
  const edited = run.results[2]!.nodes.map((node) => node.pageContent);
  assert.ok(edited.includes("Change a password from Settings."));
  assert.ok(!edited.includes("Reset a password from Settings."));
});
}
