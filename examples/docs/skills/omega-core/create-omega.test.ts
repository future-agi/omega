// createOmega + app.run + app.session() against inline OpenAI replies: no key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./create-omega.ts";

test("app.run answers once; a session recalls an earlier turn into the next prompt", async (t) => {
  t.mock.method(console, "log", () => {});
  const fixture = {
    exchanges: [
      replyExchange(MODELS.openai, { text: "Hello." }, { userIncludes: ["Say hello."] }),
      replyExchange(MODELS.openai, { text: "Noted: 7." }, { userIncludes: ["favourite number is 7"] }),
      replyExchange(MODELS.openai, { text: "Your favourite number is 7." }, { userIncludes: ["What is my favourite number?"] })
    ]
  };
  const { result, requests } = await withReplay(fixture, main);

  assert.equal(result.once.content, "Hello.");
  assert.equal(result.later.content, "Your favourite number is 7.");
  assert.match(result.sessionId, /\S/);
  // The first session turn was written to memory and recalled into the system prompt of the second.
  assert.doesNotMatch(requests[1]!.view.system, /favourite number is 7/);
  assert.match(requests[2]!.view.system, /favourite number is 7/);
});
