// Template: a challenge solution's test. It checks what the solution must show: the new tool is
// offered and called, and the answer comes from its result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./01-subtract.ts";

test("the solution offers subtract and answers from its result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.openai, {
        id: "01",
        toolCalls: [{ id: "call_1", name: "subtract", arguments: { a: 27, b: 15 } }]
      }, { tools: ["subtract"], userIncludes: ["27 - 15"] }),
      replyExchange(MODELS.openai, { id: "02", text: "27 - 15 = 12." }, { toolResultIncludes: ['"difference":12'] })
    ]
  }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["27 - 15 = 12."]]);
  assert.deepEqual(requests[0]!.view.tools, ["subtract"]);
});
