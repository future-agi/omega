// runAgent shows the model the contract but returns the reply as text, unchecked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main } from "./run-agent-text.ts";

test("a reply outside the enum comes back as text: nothing is parsed or checked", async () => {
  const { result, requests } = await withReplay({ exchanges: [reply('{"category":"feature request"}')] }, main);
  assert.equal(result, '{"category":"feature request"}');
  assert.match(requests[0]!.view.system, /Structured output contract:/, "the contract is still in the prompt");
});
