// Any provider writes tools: the code writer and the diagnosis run on Anthropic's wire format here,
// the patched tool is adopted in round 2, and the same code runs unchanged on another vendor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { RECORDED } from "./any-provider-output.ts";
import { main } from "./any-provider.ts";

test("round 1 fails two tests, the diagnosis patches the code, round 2 is adopted", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, () => main());
  assert.equal(result.outcome.adopted, true);
  assert.ok(requests.every((request) => request.url === "https://api.anthropic.com/v1/messages"));
  const diagnosis = requests[1]!.view.messages.map((message) => message.text).join("\n");
  assert.ok(diagnosis.includes("## Tests that failed\nnew year 2027, late december"));
  assert.ok(diagnosis.includes("Math.ceil(day / 7)"), "the diagnosis sees the failing code");
  const isoWeek = result.forge.getRegisteredTool("iso_week")!;
  for (const [date, week] of [["2021-01-03", 53], ["2026-09-27", 39], ["2024-12-30", 1]] as const) {
    assert.deepEqual(await isoWeek.execute({ date } as never, {} as never), { week });
  }
});

test("the same example runs on an OpenAI model with no change but the model string", async (t) => {
  t.mock.method(console, "log", () => {});
  const texts = RECORDED.map((exchange) => {
    const json = exchange.response.json as { content: { text: string }[] };
    return json.content[0]!.text;
  });
  const openai = texts.map((text, index) => replyExchange("openai:gpt-4o-mini", { id: `0${index + 1}`, text }));
  const { result, requests } = await withReplay({ exchanges: openai }, () => main("openai:gpt-4o-mini"));
  assert.equal(result.outcome.adopted, true);
  assert.ok(requests.every((request) => request.url === "https://api.openai.com/v1/responses"));
});
