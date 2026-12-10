// Hosted rerankers with no key and no network: a stand-in fetch answers in each vendor's response shape.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { candidates, main, rerankers } from "./hosted-rerankers.js";

const key = "example-key-not-sent-anywhere";

/** Answers like the vendors do: Pinecone rows hold `score`; the others hold `relevance_score` under `data` or `results`. */
const standIn: typeof fetch = async (input, init) => {
  const url = String(input);
  const sent = JSON.parse(String(init?.body)) as { documents: unknown[] };
  assert.equal(sent.documents.length, candidates.length);
  const rows = [{ index: 1, score: 0.93 }, { index: 0, score: 0.41 }, { index: 2, score: 0.1 }];
  if (url.startsWith("https://api.pinecone.io/")) return Response.json({ data: rows });
  const named = rows.map(({ index, score }) => ({ index, relevance_score: score }));
  return url.startsWith("https://api.jina.ai/") ? Response.json({ results: named }) : Response.json({ data: named });
};

const output = ["voyage: cancel 0.93, plans 0.41", "jina: cancel 0.93, plans 0.41", "pinecone: cancel 0.93, plans 0.41"];

async function example() {
  await main(key, standIn);
}

if (process.argv.includes("--example")) {
  await example();
} else {
  const { test } = await import("node:test");

  test("the example prints each vendor's top two pages", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const stdout = execFileSync(process.execPath, [
      "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
      "examples/docs/how-to/retrieval/hosted-rerankers.test.ts", "--example",
    ], { encoding: "utf8", env });
    assert.equal(stdout.trim(), output.join("\n"));
  });

  test("every vendor returns the cancellation page first, with its score in metadata", async () => {
    for (const reranker of Object.values(rerankers(key, standIn))) {
      const [first, second, third] = await reranker.compress(candidates, "stop paying");
      assert.equal(first?.id, "cancel");
      assert.equal(first?.metadata.relevanceScore, 0.93);
      assert.equal(second?.id, "plans");
      assert.equal(third, undefined);
    }
  });

  test("a failing vendor reports a code and never the key", async () => {
    const failing: typeof fetch = async () => new Response(key, { status: 401 });
    const logs: string[] = [];
    const log = console.log;
    console.log = (line: string) => { logs.push(line); };
    try { await main(key, failing); } finally { console.log = log; }
    assert.deepEqual(logs, ["voyage: failed (http_error)", "jina: failed (http_error)", "pinecone: failed (http_error)"]);
    assert.ok(!logs.join().includes(key));
  });

  const example = readFileSync(new URL("./hosted-rerankers.ts", import.meta.url), "utf8");
  const page = readFileSync(new URL("../../../../docs/public-docs/how-to/retrieval/rerank-with-hosted-models.md", import.meta.url), "utf8");

  test("the example and page import the hosted rerankers from @omega/core", () => {
    assert.ok(example.includes('} from "@omega/core";'));
    assert.ok(!example.includes("packages/core/src/hosted-rerankers"));
    assert.ok(!page.includes("not in the package root yet"));
  });

  test("the page prose outside code does not say never or always", () => {
    let fenced = false;
    for (const line of page.split("\n")) {
      if (line.startsWith("```")) { fenced = !fenced; continue; }
      if (fenced) continue;
      // Drop inline code spans: the even segments between backticks are prose.
      const prose = line.split("`").filter((_, i) => i % 2 === 0).join(" ").toLowerCase();
      for (const word of prose.split(/[^a-z]+/)) assert.ok(word !== "never" && word !== "always", line);
    }
  });

  test("the options section says an inherited fetch is still used", () => {
    assert.ok(page.includes("except `fetch`, which may come from a class or base prototype"));
    assert.ok(!page.includes("Options are read as own properties; inherited ones are ignored."));
  });
}
