// Cypher sub-retrievers with no key and no network: scripted models stand in for real ones, and a
// recording client stands in for the graph database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { scriptedModel } from "@omega/core/testing";
import { KnowledgeGraphError } from "@omega/core";
import { createCypherRetrievers, main, recordingGraph } from "./cypher-sub-retrievers.js";

const STATEMENT = "MATCH (p:Person) RETURN p.name AS name, p.role AS role";

const writer = () => scriptedModel({ turns: [`\`\`\`cypher\n${STATEMENT}\n\`\`\``] });
const extractor = () => scriptedModel({ turns: ['{"name": "Ada"}'] });

async function example() {
  return main(writer(), extractor());
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = ["name: Ada; role: engineer", "name: Grace; role: admiral"];

test("both retrievers join one composed retriever and equal rows merge once", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const docs = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.equal(docs.length, 2);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/cypher-sub-retrievers.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("the template runs with the extracted parameter, and the generated statement gets a LIMIT", async () => {
  const graph = recordingGraph();
  const { generated, templated } = createCypherRetrievers(graph, writer(), extractor());
  await generated.retrieve("Who works here?");
  await templated.retrieve("What does Ada do?");
  assert.equal(graph.calls[0]?.statement, `${STATEMENT}\nLIMIT 51`);
  assert.deepEqual(graph.calls[1]?.parameters, { name: "Ada" });
  assert.ok(graph.calls[1]?.statement.includes("$name"));
});

test("a write the model proposes is refused before it reaches the client", async () => {
  const graph = recordingGraph();
  const bad = scriptedModel({ turns: ["MATCH (p:Person) DETACH DELETE p", "MATCH (p:Person) DETACH DELETE p"] });
  const { generated } = createCypherRetrievers(graph, bad, extractor());
  await assert.rejects(generated.retrieve("remove everyone"), (error) => error instanceof KnowledgeGraphError && error.code === "retriever_failed");
  assert.equal(graph.calls.length, 0);
});
}
