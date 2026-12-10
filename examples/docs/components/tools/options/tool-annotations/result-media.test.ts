// resultMedia: OpenAI's provider carries images in tool results, not audio, so the audio tool is
// withheld and a call to it is refused; the image tool's picture reaches the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, viewChart } from "./result-media.ts";

const MODEL = "openai:gpt-4o-mini";

test("only the image tool is offered; its image goes back to the model; the audio tool is denied", async () => {
  const { result, requests } = await withReplay(
    {
      exchanges: [
        replyExchange(MODEL, {
          id: "01",
          toolCalls: [
            { id: "call_01", name: "view_chart", arguments: {} },
            { id: "call_02", name: "play_clip", arguments: {} }
          ]
        }),
        replyExchange(MODEL, { id: "02", text: "Sales rose this week." })
      ]
    },
    main
  );

  assert.deepEqual(requests.map((r) => r.view.tools), [["view_chart"], ["view_chart"]]);
  assert.equal(result.toolResults[0]!.ok, true);
  assert.equal(result.toolResults[0]!.media?.[0]?.type, "image");
  const output = (requests[1]!.body.input as Record<string, unknown>[]).find((item) => item.call_id === "call_01" && item.type === "function_call_output")!;
  assert.ok(JSON.stringify(output.output).includes("data:image/png;base64,"), "the image is in the tool output the model reads");
  assert.equal(result.toolResults[1]!.ok, false);
  assert.equal(result.toolResults[1]!.metadata?.runtimeToolDenied, true);
});

test("a tool that declares resultMedia and returns without emitting it fails its call", async (t) => {
  t.mock.method(viewChart, "execute", () => ({ rendered: false }));
  const { result } = await withReplay(
    {
      exchanges: [
        replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "view_chart", arguments: {} }] }),
        replyExchange(MODEL, { id: "02", text: "The chart did not render." })
      ]
    },
    main
  );
  assert.equal(result.toolResults[0]!.ok, false);
  assert.deepEqual(result.toolResults[0]!.metadata?.requiredResultMediaMissing, ["image"]);
});
