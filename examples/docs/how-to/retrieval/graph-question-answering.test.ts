// Text-to-Cypher with no key and no network: a scripted model stands in for a real one, and a
// recording client stands in for the graph database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { scriptedModel } from "@omega/core/testing";
import { GraphQuestionError, checkReadOnlyCypher } from "@omega/core";
import { COMPANY_SCHEMA, createCompanyAnswerer, main, recordingGraph } from "./graph-question-answering.js";

const WHO_WORKS_AT_ACME = "MATCH (p:Person)-[w:WORKS_AT]->(c:Company {name: 'Acme'}) RETURN p.name AS name, w.since AS since ORDER BY since";

/** The two replies a real model would give: the statement in a fence, then the answer. */
const replies = () => scriptedModel({
  turns: [`\`\`\`cypher\n${WHO_WORKS_AT_ACME}\n\`\`\``, "Ada (since 2019) and Grace (since 2021) work at Acme."],
});

async function example() {
  return main(replies());
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = [
  `cypher: ${JSON.stringify(`${WHO_WORKS_AT_ACME}\nLIMIT 21`)}`,
  'rows: [["Ada",2019],["Grace",2021]]',
  "answer: Ada (since 2019) and Grace (since 2021) work at Acme.",
  "attempts: 1",
];

test("the chain writes one query, appends a LIMIT, runs it and answers from the rows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.deepEqual(result.columns, ["name", "since"]);
  assert.equal(result.truncated, false);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/graph-question-answering.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("the prompt holds the schema and the question", async () => {
  const model = replies();
  await createCompanyAnswerer(recordingGraph(), model).ask("Who works at Acme?");
  const prompt = model.requests[0]?.messages.map((message) => String(message.content)).join("\n") ?? "";
  assert.ok(prompt.includes(COMPANY_SCHEMA));
  assert.ok(prompt.includes("Who works at Acme?"));
});

test("a write is refused, never reaches the client, and the retry carries only the reason code", async () => {
  const graph = recordingGraph();
  const model = scriptedModel({ turns: ["MATCH (p:Person) DETACH DELETE p", "CALL apoc.periodic.iterate('MATCH (n) RETURN n', 'DELETE n', {})"] });
  await assert.rejects(createCompanyAnswerer(graph, model).ask("Remove everyone"), (error: unknown) => {
    assert.ok(error instanceof GraphQuestionError);
    assert.equal(error.code, "attempts_exhausted");
    assert.equal(error.lastFailure, "refused");
    return true;
  });
  assert.deepEqual(graph.statements, []);
  assert.match(String(model.requests[1]?.messages.at(-1)?.content), /reason: not_read_only/);
});

test("the checker can be used on its own", () => {
  assert.deepEqual(checkReadOnlyCypher("MATCH (c:Company) RETURN c.name", { maxRows: 10 }),
    { ok: true, statement: "MATCH (c:Company) RETURN c.name\nLIMIT 11", limit: 11 });
  assert.deepEqual(checkReadOnlyCypher("MATCH (c:Company) SET c.name = 'x' RETURN c"), { ok: false, reason: "not_read_only" });
});
}
