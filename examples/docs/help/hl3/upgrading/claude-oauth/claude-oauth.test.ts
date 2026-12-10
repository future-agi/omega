// The upgrade pair for the Claude login change: `oauth` mode no longer presents itself as Claude Code. before.ts still
// compiles and runs, but its request is a plain bearer token: no anthropic-beta header, no claude-code
// user-agent, no Claude Code system block. after.ts uses an Anthropic API key. Replayed; nothing is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../../../_shared/models.ts";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

// The provider's default context-management betas; none of them is the Claude Code beta.
const DEFAULT_BETA = "context-management-2025-06-27,compact-2026-01-12";
const reply = () => replyExchange(MODELS.anthropic, { text: "Lisbon." });

test("before.ts: the token goes out as a plain bearer token, with nothing that presents the call as Claude Code", async () => {
  const { requests } = await withReplay({ exchanges: [reply()] }, async () => {
    assert.equal((await before(async () => "old-claude-token")).content, "Lisbon.");
  });
  const [request] = requests;
  assert.equal(request!.headers["anthropic-beta"], DEFAULT_BETA);
  assert.equal("user-agent" in request!.headers, false);
  assert.equal("x-api-key" in request!.headers, false);
  assert.deepEqual((request!.body.system as { text: string }[]).map((block) => block.text), ["Answer in one sentence."]);
});

test("after.ts: an Anthropic API key, sent as x-api-key", async () => {
  const { requests } = await withReplay({ exchanges: [reply()] }, async () => {
    assert.equal((await after(() => "placeholder-anthropic-key")).content, "Lisbon.");
  });
  const [request] = requests;
  assert.equal(request!.headers["x-api-key"], "<redacted>");
  assert.equal(request!.headers["anthropic-beta"], DEFAULT_BETA);
});
