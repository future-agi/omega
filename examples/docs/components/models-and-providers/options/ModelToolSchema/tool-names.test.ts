// On the Responses, Anthropic and Chat Completions routes, the tool `orders.look_up` is offered as
// `orders_look_up`. The model calls it by that name, the provider maps the call back, and the runtime
// runs the real tool: the transcript and the tool result carry the dotted name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_KEY_ENV, MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./tool-names.ts";

for (const vendor of ["openai", "anthropic", "google"] as const) {
  const model = MODELS[vendor];
  test(`${model}: sent as orders_look_up, run as orders.look_up`, async (t) => {
    process.env[MODEL_KEY_ENV[vendor]] = "placeholder-key";
    t.after(() => { delete process.env[MODEL_KEY_ENV[vendor]]; });
    const call = { id: "call_01", name: "orders_look_up", arguments: { orderId: "A-1001" } };
    const { result, requests } = await withReplay(
      {
        exchanges: [
          replyExchange(model, { id: "01", toolCalls: [call] }, { tools: vendor === "anthropic" ? ["orders_look_up", "web_search", "web_fetch"] : ["orders_look_up"] }),
          replyExchange(model, { id: "02", text: "Order A-1001 has shipped." }, { toolResultIncludes: ["shipped"] })
        ]
      },
      () => main(model)
    );
    assert.equal(requests.length, 2);
    assert.equal(result.content, "Order A-1001 has shipped.");
    assert.equal(result.toolResults.length, 1);
    assert.equal(result.toolResults[0]!.name, "orders.look_up");
    assert.equal(result.toolResults[0]!.ok, true);
    const asked = result.messages.find((message) => message.role === "assistant" && message.toolCalls !== undefined);
    assert.equal(asked?.toolCalls?.[0]?.name, "orders.look_up", "the runtime sees the real name");
  });
}
