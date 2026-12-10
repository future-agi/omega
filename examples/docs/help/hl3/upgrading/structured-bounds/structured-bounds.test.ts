// The upgrade pair for the stricter structured-output check: bounds such as `maximum` are enforced,
// so a reply that used to pass now throws. before.ts lets the throw escape; after.ts asks once more
// with the reason, and the test checks what the model was sent the second time. The last test checks
// that tool input is held to the same bounds: the call fails and the model sees why.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, tool, type ModelProvider, type ModelRequest } from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { triageModel } from "./triage-model.ts";

test("before.ts: a priority above the maximum now throws, once the repair turn's reply breaks it too", async () => {
  await assert.rejects(before(triageModel(['{"priority":5}', '{"priority":5}'])), {
    message: "Structured output failed validation: $.priority must be <= 3"
  });
});

test("after.ts: the second call carries the reason, and its reply is accepted", async () => {
  const model = triageModel();
  assert.deepEqual(await after(model), { priority: 2 });
  assert.equal(model.inputs.length, 2);
  assert.match(model.inputs[1]!, /Your last reply was rejected: .*\$\.priority must be <= 3/);
});

test("after.ts: a valid first reply needs one call", async () => {
  const model = triageModel(['{"priority":1}']);
  assert.deepEqual(await after(model), { priority: 1 });
  assert.equal(model.inputs.length, 1);
});

test("tool input: a call that breaks a bound is a failed tool result the model sees", async () => {
  const ran: unknown[] = [];
  const setPriority = tool({
    name: "set_priority",
    description: "Set a ticket's priority.",
    inputSchema: {
      type: "object",
      properties: { priority: { type: "number", maximum: 3 } },
      required: ["priority"]
    },
    execute: (input: { priority: number }) => (ran.push(input), { ok: true })
  });
  const seen: string[] = [];
  const model: ModelProvider = {
    id: "priority-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const toolReply = request.messages.filter((message) => message.role === "tool").at(-1);
      if (toolReply === undefined) {
        return { content: "", toolCalls: [{ id: "p1", name: "set_priority", arguments: { priority: 5 } }] };
      }
      seen.push(String(toolReply.content));
      return { content: "done" };
    }
  };
  const triage = agent({ id: "triage", name: "Triage", instructions: "Set it.", model: model.id });
  const app = createOmega({ providers: [model], tools: [setPriority], agents: [triage] });

  const result = await app.run("triage", "Make ticket T-1 urgent.");
  const expected =
    "Invalid input for set_priority: input.priority must be <= 3. Fix the arguments and call the tool again.";
  assert.equal(result.toolResults[0]!.ok, false);
  assert.equal(result.toolResults[0]!.error, expected);
  assert.deepEqual(ran, [], "the tool body never ran");
  assert.equal(seen.length, 1);
  assert.ok(seen[0]!.includes(expected), "the model is sent the reason");
});
