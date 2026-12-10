// oauth mode sends the token as `Authorization: Bearer` to the base URL, and nothing else: no x-api-key,
// no anthropic-beta header, no user-agent and no system text of its own (the provider never
// presents itself as Claude Code). apiKey mode sends the key as x-api-key and none of those either.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicMessagesProvider } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { installReplayFetch, markTestFetch, replyExchange, vendorReply, withReplay } from "@omega/core/testing";
import { modelRequest } from "../../model-request.ts";
import { main } from "./oauth.ts";

test("oauth mode: a bearer token to the gateway, with no beta header, no user-agent and no added system text", async (t) => {
  const replay = installReplayFetch({
    exchanges: [{
      request: { method: "POST", url: "https://llm-gateway.example.com/v1/messages" },
      response: vendorReply(MODELS.anthropic, { text: "Lisbon." })
    }]
  });
  const replayFetch = globalThis.fetch;
  const authorization: (string | null)[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    authorization.push(new Headers(init?.headers).get("authorization"));
    return replayFetch(input, init);
  }) as typeof fetch);
  t.after(() => { globalThis.fetch = replayFetch; replay.restore(); });

  const result = await main(async () => "gateway-token");
  replay.assertDone();
  assert.equal(result.content, "Lisbon.");
  const [request] = replay.requests;
  assert.deepEqual(authorization, ["Bearer gateway-token"]);
  assert.equal("x-api-key" in request!.headers, false);
  assert.equal("anthropic-beta" in request!.headers, false);
  assert.equal("user-agent" in request!.headers, false);
  const system = request!.body.system as { text: string }[];
  assert.deepEqual(system.map((block) => block.text), ["Answer in one sentence."]);
});

test("apiKey mode sends x-api-key and no bearer, beta or user-agent header; clientVersion changes nothing", async () => {
  const { requests } = await withReplay({ exchanges: [replyExchange(MODELS.anthropic, { text: "ok" })] }, async () => {
    await new AnthropicMessagesProvider({
      id: "api-key", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "api-key", clientVersion: "9.9.9"
    }).generate(modelRequest());
  });
  const [apiKey] = requests;
  assert.equal(apiKey!.headers["x-api-key"], "<redacted>");
  assert.equal("authorization" in apiKey!.headers, false);
  assert.equal("user-agent" in apiKey!.headers, false);
  assert.equal(apiKey!.headers["anthropic-beta"], "context-management-2025-06-27,compact-2026-01-12");
  const system = apiKey!.body.system as { text: string }[];
  assert.equal(system[0]!.text, "Answer briefly.");
});
