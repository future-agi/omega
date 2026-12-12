// With both keys set, one runAgent call is one POST to <FI_BASE_URL>/tracer/v1/traces carrying the
// key headers, the project resource and traceAI spans. Without them, nothing is contacted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeFutureAgiTracing } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { startStandIn } from "../stand-in.ts";
import { main } from "./trace-every-run.ts";
import { KEYS, RECORDED, attributesOf, main as output, withFutureAgiEnv } from "./trace-every-run-output.ts";

test("a plain runAgent call is traced to Future AGI when both keys are set", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, standIn, resource, spans } = await output();
  assert.equal(result.content, "Order A-1042 has shipped.");
  assert.equal(standIn.requests.length, 1);
  const [post] = standIn.requests;
  assert.equal(post!.path, "/tracer/v1/traces");
  assert.equal(post!.headers["content-type"], "application/json");
  assert.equal(post!.headers["x-api-key"], KEYS.FI_API_KEY);
  assert.equal(post!.headers["x-secret-key"], KEYS.FI_SECRET_KEY);
  assert.equal(post!.raw.includes(KEYS.FI_SECRET_KEY), false, "the key is a header, never in the body");
  assert.equal(resource.project_name, "Order desk");
  assert.equal(resource.project_type, "observe");
  const kinds = spans.map((span) => attributesOf(span.attributes)["fi.span.kind"]);
  assert.deepEqual(kinds.filter((kind) => kind !== "CHAIN"), ["AGENT", "LLM", "TOOL", "LLM"]);
  const root = attributesOf(spans[0]!.attributes);
  assert.equal(root["input.value"], undefined);
  assert.equal(root["output.value"], undefined);
  assert.equal(log.mock.calls[0]!.arguments[0], "answer: Order A-1042 has shipped.");

  // Opting into content capture exports prompts, answers and tool payloads.
  const captured = await output({ OMEGA_FI_CAPTURE_CONTENT: "true" });
  const capturedRoot = attributesOf(captured.spans[0]!.attributes);
  assert.equal(capturedRoot["input.value"], "Where is order A-1042?");
  assert.equal(capturedRoot["output.value"], "Order A-1042 has shipped.");
  const tool = attributesOf(captured.spans.find((span) => span.name === "execute_tool lookup_order")!.attributes);
  assert.deepEqual(JSON.parse(tool["input.value"]!), { orderId: "A-1042" });
});

test("OMEGA_FI_CAPTURE_CONTENT=false keeps prompts, answers and tool payloads out of the request", async (t) => {
  t.mock.method(console, "log", () => {});
  const { standIn } = await output({ OMEGA_FI_CAPTURE_CONTENT: "false" });
  const body = standIn.requests[0]!.raw;
  assert.equal(body.includes("Where is order"), false);
  assert.equal(body.includes("input.value"), false);
  assert.equal(body.includes("llm.input_messages"), false);
  assert.equal(body.includes("lookup_order"), true, "names and structure still go");
});

test("without the keys, the same call contacts nothing", async (t) => {
  t.mock.method(console, "log", () => {});
  const standIn = await startStandIn();
  const names = ["FI_API_KEY", "FI_SECRET_KEY", "FI_BASE_URL"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  delete process.env.FI_API_KEY;
  delete process.env.FI_SECRET_KEY;
  process.env.FI_BASE_URL = standIn.url;
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => main());
    await closeFutureAgiTracing();
    assert.equal(result.content, "Order A-1042 has shipped.");
    assert.equal(standIn.requests.length, 0);
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await standIn.close();
  }
});

test("OMEGA_FI_TRACING=off turns it off with the keys still set", async (t) => {
  t.mock.method(console, "log", () => {});
  const standIn = await startStandIn();
  try {
    const { result } = await withFutureAgiEnv(standIn, { OMEGA_FI_TRACING: "off" }, () => withReplay({ exchanges: RECORDED }, () => main()));
    await closeFutureAgiTracing();
    assert.equal(result.content, "Order A-1042 has shipped.");
    assert.equal(standIn.requests.length, 0);
  } finally {
    await standIn.close();
  }
});

test("the output script prints the answer and what Future AGI received", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(
    log.mock.calls.map((call) => String(call.arguments[0])),
    [
      "answer: Order A-1042 has shipped.",
      "Future AGI: 1 POST to /tracer/v1/traces",
      "headers: x-api-key <FI_API_KEY>, x-secret-key <FI_SECRET_KEY>",
      "resource: project_name=Order desk, project_type=observe",
      "spans:",
      "  AGENT  invoke_agent order-desk",
      "  CHAIN  agent.contract.evaluated",
      "  CHAIN  run.checkpointed",
      "  LLM    chat gpt-4o-mini, 60 tokens",
      "  TOOL   execute_tool lookup_order",
      "  LLM    chat gpt-4o-mini, 60 tokens"
    ]
  );
});
