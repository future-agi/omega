// RunAgentOptions `run` and `providerFromModel`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./run-and-provider-from-model.ts";

test("run's options apply to the call, and providerFromModel builds the provider from the model string", async () => {
  delete process.env.OPENAI_API_KEY; // with no key in the environment, only the vault key can authorize
  const { result, requests } = await withReplay({ exchanges: [answer("It shipped.")] }, () => main("key-from-vault"));

  assert.deepEqual(result.built, ["openai:gpt-4o-mini"]);
  assert.equal(result.result.sessionId, "chat-7");
  assert.equal(requests[0]!.headers.authorization, "<redacted>", "a credential is sent: the vault key");
});
