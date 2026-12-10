// The model (a wire replay) calls projects_led_by; the tool sends exactly the fixed statement, with
// the model's argument as the `name` parameter, to the Neo4j Query API (an in-process stand-in that
// answers that one statement in the API's `{ data: { fields, values } }` shape); the rows come back
// as the tool result, and the model answers from them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, projectsLedBy } from "./graph-query-tool.ts";
import { withGlobalFetch } from "./stand-ins-graph.ts";

const MODEL = "openai:gpt-4o-mini";
const LED_BY = "MATCH (:Person {name: $name})-[:LEADS]->(p:Project) RETURN p.name AS project";

test("the tool runs the fixed statement with the model's input as a parameter", async () => {
  const sent: { url: string; body: unknown }[] = [];
  const neo4j = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { statement: string; parameters: { name: string } };
    sent.push({ url: String(input), body });
    if (body.statement !== LED_BY) return Response.json({ errors: [{ message: "unexpected statement" }] }, { status: 400 });
    const values = body.parameters.name === "Priya Raman" ? [["Project Atlas"], ["Project Borealis"]] : [];
    return Response.json({ data: { fields: ["project"], values } });
  }) as typeof fetch;
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "projects_led_by", arguments: { name: "Priya Raman" } }] }),
    replyExchange(MODEL, { id: "02", text: "Priya Raman leads Project Atlas and Project Borealis." })
  ];
  const { result, requests } = await withGlobalFetch(neo4j, () => withReplay({ exchanges }, main));

  assert.deepEqual(sent, [
    { url: "http://127.0.0.1:7474/db/neo4j/query/v2", body: { statement: LED_BY, parameters: { name: "Priya Raman" } } }
  ]);
  assert.deepEqual(
    result.toolResults.map((call) => [call.name, call.ok, call.content]),
    [["projects_led_by", true, { name: "Priya Raman", projects: ["Project Atlas", "Project Borealis"] }]]
  );
  assert.deepEqual(requests[1]!.view.toolResults, [
    { callId: "call_01", output: '{"name":"Priya Raman","projects":["Project Atlas","Project Borealis"]}' }
  ]);
  assert.equal(result.content, "Priya Raman leads Project Atlas and Project Borealis.");
  const offered = (requests[0]!.body.tools as Record<string, unknown>[])[0]!;
  assert.equal(offered.name, "projects_led_by");
  assert.equal(JSON.stringify(offered).includes("MATCH"), false, "the model never sees the statement");
});

test("the tool is marked read-only", () => {
  const tool = projectsLedBy({ run: async () => ({ fields: [], values: [] }) });
  assert.deepEqual(tool.annotations, { readOnly: true });
});
