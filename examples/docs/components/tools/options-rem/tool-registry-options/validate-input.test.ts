// A registry passed to createOmega keeps its own validateInput: off, the body adds "2" and 3; on, the
// call fails before the body runs and the model reads why.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./validate-input.ts";

const badCall = (id: string) =>
  replyExchange(MODELS.openai, { id, toolCalls: [{ id: `call_${id}`, name: "add", arguments: { a: "2", b: 3 } }] }, { tools: ["add"] });

test("validateInput decides whether bad arguments reach the tool body", async () => {
  const { result, requests } = await withReplay(
    {
      exchanges: [
        badCall("1"),
        replyExchange(MODELS.openai, { id: "2", text: "2 + 3 = 23." }, { toolResultIncludes: ['"sum":"23"'] }),
        badCall("3"),
        replyExchange(MODELS.openai, { id: "4", text: "2 + 3 = 5." }, { toolResultIncludes: ["Invalid input for add"] })
      ]
    },
    main
  );

  assert.equal(result.unchecked.ok, true);
  assert.deepEqual(result.unchecked.content, { sum: "23" }, "the body concatenated the string and the number");
  assert.equal(result.checked.ok, false);
  assert.equal(
    result.checked.error,
    "Invalid input for add: input.a must be a number. Fix the arguments and call the tool again."
  );
  assert.equal(requests.length, 4);
  assert.match(requests[3]!.view.toolResults[0]!.output, /Invalid input for add: input\.a must be a number/);
});
