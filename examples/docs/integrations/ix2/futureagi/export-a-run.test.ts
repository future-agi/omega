// One export is one OTLP/HTTP JSON POST to the URL as given, with both key headers and the project
// resource, and with the run's content because the exporter was built before the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { startStandIn } from "../stand-in.ts";
import { main } from "./export-a-run.ts";
import { API_KEY, RECORDED, SECRET_KEY, main as output } from "./export-a-run-output.ts";
import { attributesOf } from "./trace-every-run-output.ts";

test("the run's events go out in one POST, to the endpoint exactly as given", async (t) => {
  t.mock.method(console, "log", () => {});
  const standIn = await startStandIn(() => ({ status: 202, body: {} }));
  const { result } = await withReplay({ exchanges: RECORDED }, () => main(`${standIn.url}/tracer/v1/traces`, API_KEY, SECRET_KEY));
  await standIn.close();
  assert.equal(result.result.content, "Order A-1042 has shipped.");
  assert.equal(result.status, 202);
  assert.equal(standIn.requests.length, 1);
  const [post] = standIn.requests;
  assert.equal(post!.method, "POST");
  assert.equal(post!.path, "/tracer/v1/traces");
  assert.equal(post!.headers["content-type"], "application/json");
  assert.equal(post!.headers["x-api-key"], API_KEY);
  assert.equal(post!.headers["x-secret-key"], SECRET_KEY);
  assert.equal(post!.headers.authorization, undefined);
  assert.deepEqual(Object.keys(post!.body), ["resourceSpans"]);
  const entry = post!.body.resourceSpans[0];
  assert.deepEqual(
    { project_name: attributesOf(entry.resource.attributes).project_name, project_type: attributesOf(entry.resource.attributes).project_type },
    { project_name: "order-desk", project_type: "observe" }
  );
  const root = attributesOf(entry.scopeSpans[0].spans[0].attributes);
  assert.equal(root["input.value"], "Where is order A-1042?", "built before the run, the exporter gets the run's content");
});

test("the output script prints the answer and what Future AGI received", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(lines.slice(0, 6), [
    "answer: Order A-1042 has shipped.",
    `exported ${lines[1]!.split(" ")[1]} events: HTTP 200`,
    "Future AGI: 1 POST to /tracer/v1/traces",
    "headers: x-api-key <apiKey>, x-secret-key <secretKey>",
    "resource: project_name=order-desk, project_type=observe",
    "spans:"
  ]);
  assert.ok(lines.includes("  TOOL   execute_tool lookup_order"));
});
