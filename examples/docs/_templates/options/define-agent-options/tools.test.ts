// Template: an options test asserts the option's effect on the wire: here, which tools the model
// was offered on each request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { withReplay } from "../../../_shared/replay-fetch.ts";
import { replyExchange } from "@omega/core/testing";
import { main } from "./tools.ts";

test("tools lists exactly the tools the model is offered; [] offers none", async () => {
  const greeting = replyExchange(MODELS.openai, { id: "03", text: "Hello!" }, { tools: [] });
  const { result, requests } = await withReplay(["openai/tool-call", { exchanges: [greeting] }], main);

  assert.equal(result.withTools.content, "27 + 15 = 42.");
  assert.equal(result.withoutTools.content, "Hello!");
  assert.deepEqual(requests.map((r) => r.view.tools), [["add"], ["add"], []]);
  assert.equal("tools" in requests[2]!.body, false, "with no tools, the request has no tools field");
});
