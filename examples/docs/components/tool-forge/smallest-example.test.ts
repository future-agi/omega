// The Tool forge page's smallest example: the forge adopts the written tool only after its tests
// pass, the model is offered it on the next request, and calling it runs the written code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED, SAMPLES } from "./smallest-example-output.ts";
import { main } from "./smallest-example.ts";

test("the agent forges p95_latency, the next request offers it, and calling it runs the new code", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  const { forge } = result;

  assert.deepEqual(forge.registeredTools().map((tool) => tool.name), ["p95_latency"]);
  assert.equal(forge.forgesUsed, 1);
  assert.deepEqual(requests.map((request) => request.view.tools), [
    ["forge_tool"],
    [],
    ["forge_tool", "p95_latency"],
    ["forge_tool", "p95_latency"]
  ]);
  const forged = result.result.toolResults[0]!;
  assert.equal(forged.name, "forge_tool");
  assert.equal((forged.content as { adopted: boolean }).adopted, true);
  const used = result.result.toolResults[1]!;
  assert.deepEqual(used.content, { p95: 400 });

  // The adopted tool runs the written code on any input, not a recorded answer.
  const tool = forge.getRegisteredTool("p95_latency")!;
  assert.deepEqual(await tool.execute({ samples: [3, 1, 2] } as never, {} as never), { p95: 3 });
  assert.deepEqual(await tool.execute({ samples: SAMPLES } as never, {} as never), { p95: 400 });
});

test("the tool writer is asked with the gap and offered no tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: RECORDED }, main);
  const writer = requests[1]!.view;
  assert.deepEqual(writer.tools, []);
  assert.ok(writer.messages.some((message) => message.text.includes("capability: p95_latency")));
  assert.ok(writer.messages.some((message) => message.text.includes("No tool computes a percentile")));
});

test("the example prints the calls, the adopted tool and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "called forge_tool: ok=true",
    "called p95_latency: ok=true",
    'p95_latency returned {"p95":400}',
    "adopted tools: p95_latency",
    "answer: The p95 latency is 400 ms."
  ]);
});
