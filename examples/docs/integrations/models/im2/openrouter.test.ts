// integrations/models/openrouter: the minimal example reaches OpenRouter's OpenAI-compatible endpoint
// with the key from OPENROUTER_API_KEY; the model name is everything after the first colon, slashes
// and later colons included; an upstream finish reason that withholds content is reported as a decline.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, runAgent } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { vendorReply } from "@omega/core/testing";
import { main as output } from "./openrouter-output.ts";
import { main } from "./openrouter.ts";
import { checkVendor, expectedOutput, type VendorCase } from "./vendor-checks.ts";
import { captureWire } from "./vendor-wire.ts";

const OPENROUTER: VendorCase = {
  model: MODELS.openrouter,
  sentModel: "qwen/qwen3-coder",
  endpoint: "https://openrouter.ai/api/v1/chat/completions",
  keyVariable: "OPENROUTER_API_KEY",
  example: main
};

checkVendor(OPENROUTER);

test("the output block prints the endpoint, the headers and the body fields", async () => {
  const base = expectedOutput(OPENROUTER);
  const expected = [
    ...base.slice(0, 4),
    "  http-referer: https://github.com/future-agi/omega",
    "  x-openrouter-categories: cli-agent,programming-app",
    "  x-openrouter-title: Omega",
    "  x-title: Omega",
    ...base.slice(4)
  ];
  assert.deepEqual(await output(), expected);
});

test("everything after the first colon is sent as the model name", async () => {
  const id = "openrouter:qwen/qwen3-coder:free";
  const exchange = { request: { url: OPENROUTER.endpoint }, response: vendorReply(id, { text: "Lisbon." }) };
  const { result, requests } = await captureWire([exchange], { OPENROUTER_API_KEY: "placeholder-key" },
    () => runAgent({ name: "Helper", instructions: "Answer.", model: id }, "Capital of Portugal?"));
  assert.equal(createProviderFromModel(id).id, id);
  assert.equal(requests[0]!.recorded.body.model, "qwen/qwen3-coder:free");
  assert.equal(result.content, "Lisbon.");
});

test("an upstream finish reason that withholds content (SAFETY) becomes result.decline", async () => {
  const reply = vendorReply(MODELS.openrouter, { text: "" });
  const sse = reply.sse!.map((event) => {
    const data = event.data as { choices?: { finish_reason?: string | null }[] };
    if (typeof data !== "object" || data.choices?.[0]?.finish_reason !== "stop") return event;
    return { data: { ...data, choices: [{ ...data.choices[0], finish_reason: "SAFETY" }] } };
  });
  const exchange = { request: { url: OPENROUTER.endpoint }, response: { ...reply, sse } };
  const { result } = await captureWire([exchange], { OPENROUTER_API_KEY: "placeholder-key" },
    () => runAgent({ name: "Helper", instructions: "Answer.", model: MODELS.openrouter }, "Hello"));
  assert.deepEqual(result.decline, { kind: "content_blocked", providerReason: "SAFETY" });
  assert.equal(result.content, "");
});
