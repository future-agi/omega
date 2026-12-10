// What each DefineEvalSuiteOptions shorthand turns into.
import assert from "node:assert/strict";
import { test } from "node:test";
import { echoModel, type JsonObject, type ModelProvider } from "@omega/core";
import { main } from "./shorthands.ts";

test("no cases means one 'hello' case; a case with no judges passes", async () => {
  const { smoke } = await main();
  assert.equal(smoke.id, "smoke-check");
  assert.deepEqual(smoke.caseResults.map((c) => [c.id, c.input, c.judgeSpecs.length, c.passed, c.score]), [
    ["case-1", "hello", 0, true, 1]
  ]);
  assert.equal(smoke.caseResults[0]!.output.content, "Echo: hello");
});

test("ids, expectedOutputContains, JSON input, tags, metadata and identity", async () => {
  const { suite } = await main();
  assert.equal(suite.id, "order-desk-regressions");
  assert.equal(suite.name, "Order desk regressions");
  assert.deepEqual(suite.metadata, { team: "support" }, "suite metadata is copied onto the result");
  const [first, json, own] = suite.caseResults;

  // A case without an id gets case-<n>; expectedOutputContains becomes one output.contains judge.
  assert.equal(first!.id, "case-1");
  assert.deepEqual(first!.judgeSpecs, [{ id: "expected-output", kind: "output.contains", params: { all: ["A-100"] } }]);
  assert.equal(first!.output.sessionId, "eval-order-desk-regressions-case-1");

  // A JSON input is sent as its JSON text; tags and metadata are copied onto the case result.
  assert.equal(json!.input, '{"orderId":"B-200"}');
  assert.equal(json!.output.content, 'Echo: {"orderId":"B-200"}');
  assert.deepEqual(json!.judgeSpecs[0]!.params, { all: ["B-200", "orderId"] });
  assert.deepEqual(json!.tags, ["json"]);
  assert.deepEqual(json!.metadata, { channel: "api" });

  // sessionId replaces the default session; the case still passes with no judges.
  assert.equal(own!.output.sessionId, "desk-7");
  assert.equal(own!.judgeSpecs.length, 0);
  assert.equal(suite.passed, true);
  assert.equal(suite.passedCases, 3);
});

test("suite and case metadata reach each case's run", async () => {
  const echo = echoModel();
  const seen: (JsonObject | undefined)[] = [];
  const spy: ModelProvider = { ...echo, id: "echo", generate: (request) => (seen.push(request.metadata), echo.generate(request)) };
  await main(spy);
  // One model request per case of the second suite (after the smoke suite's one request).
  assert.deepEqual(seen.slice(1).map((metadata) => [metadata?.evalCaseId, metadata?.team, metadata?.channel]), [
    ["case-1", "support", undefined],
    ["json-input", "support", "api"],
    ["own-session", "support", undefined]
  ]);
  assert.equal(seen[2]?.evalSuiteId, "order-desk-regressions");
});
