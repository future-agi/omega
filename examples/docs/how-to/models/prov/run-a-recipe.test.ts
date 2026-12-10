// Run the cookbook on your provider: recipe 01, unchanged, runs on the model OMEGA_LIVE_MODEL names.
// Each vendor prefix reaches that vendor's endpoint with that vendor's key and the recipe's prompt and
// tool; openai-compatible reaches the server at OMEGA_LIVE_BASE_URL; a missing key is refused before
// any request. Wire replay and a local stand-in server: no key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_KEY_ENV, MODELS } from "../../../_shared/models.ts";
import { vendorEndpoint } from "@omega/core/testing";
import {
  ANSWER,
  LOCAL_SPEC,
  main,
  runOnLocalServer,
  runOnVendor,
  runWithoutKey,
  UNKEYED,
  VENDORS
} from "./run-a-recipe-check.ts";

test("each vendor prefix runs recipe 01 on that vendor's endpoint, with its key, prompt and tool", async () => {
  for (const vendor of VENDORS) {
    const { result, requests } = await runOnVendor(vendor);
    assert.equal(result.content, ANSWER, vendor);
    assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["get_weather", true]], vendor);
    const { url, model } = vendorEndpoint(MODELS[vendor]);
    assert.deepEqual(requests.map((request) => request.url), [url, url], vendor);
    assert.equal(requests[0]!.view.model, model, `${vendor}: the bare model name goes on the wire`);
    // Anthropic's own endpoint appends the web_search and web_fetch server tools by default.
    const tools = vendor === "anthropic" ? ["get_weather", "web_search", "web_fetch"] : ["get_weather"];
    assert.deepEqual(requests[0]!.view.tools, tools, vendor);
    assert.match(requests[0]!.view.system, /Call get_weather before you answer/, vendor);
    const header = vendor === "anthropic" ? "x-api-key" : "authorization";
    assert.equal(requests[0]!.headers[header], "<redacted>", `${vendor}: the key travels in ${header}`);
    assert.deepEqual(requests[1]!.view.toolResults.map((item) => item.output.includes("sunny")), [true], vendor);
  }
});

test("openai-compatible:<model> runs recipe 01 on the server at OMEGA_LIVE_BASE_URL, with no key", async () => {
  const { result, requests } = await runOnLocalServer();
  assert.equal(result.content, ANSWER);
  assert.deepEqual(requests.map((request) => request.path), ["/v1/chat/completions", "/v1/chat/completions"]);
  assert.equal(requests[0]!.body.model, LOCAL_SPEC.slice("openai-compatible:".length));
  assert.equal(requests[0]!.headers.authorization, undefined);
});

test("a vendor whose key variable is unset is refused before any request, naming the variable", async () => {
  const { message, requests } = await runWithoutKey();
  assert.equal(requests.length, 0);
  assert.equal(
    message,
    `OMEGA_LIVE_MODEL=${MODELS[UNKEYED]} needs ${MODEL_KEY_ENV[UNKEYED]}. Set it, or unset OMEGA_LIVE_MODEL to run keyless.`
  );
});

test("the check prints what the page shows", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  await main();
  assert.deepEqual(lines, [
    "OMEGA_LIVE_MODEL=openai:gpt-4o-mini with OPENAI_API_KEY set",
    "  2 calls to https://api.openai.com/v1/responses, key in the authorization header",
    `  answer: ${ANSWER}`,
    "OMEGA_LIVE_MODEL=anthropic:claude-sonnet-4-6 with ANTHROPIC_API_KEY set",
    "  2 calls to https://api.anthropic.com/v1/messages, key in the x-api-key header",
    `  answer: ${ANSWER}`,
    "OMEGA_LIVE_MODEL=groq:openai/gpt-oss-120b with GROQ_API_KEY set",
    "  2 calls to https://api.groq.com/openai/v1/chat/completions, key in the authorization header",
    `  answer: ${ANSWER}`,
    `OMEGA_LIVE_MODEL=${LOCAL_SPEC} with OMEGA_LIVE_BASE_URL set`,
    "  2 calls to <OMEGA_LIVE_BASE_URL>/chat/completions, no key",
    `  answer: ${ANSWER}`,
    "OMEGA_LIVE_MODEL=mistral:mistral-large-latest with no key: 0 calls",
    "  OMEGA_LIVE_MODEL=mistral:mistral-large-latest needs MISTRAL_API_KEY. Set it, or unset OMEGA_LIVE_MODEL to run keyless."
  ]);
});
