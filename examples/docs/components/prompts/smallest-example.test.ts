// The prompts page's smallest example and its output script, against a recorded OpenAI reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, runAgent } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main as output } from "./smallest-example-output.ts";
import { main } from "./smallest-example.ts";

test("the agent runs on the latest version: the model is sent that version's text", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [reply("billing")] }, main);

  assert.equal(result.latest.version, 2);
  assert.equal(result.latest.id, "promptv_c3ba122ad12af183", "ids are content hashes: the same history gives the same ids");
  assert.equal(requests[0]!.view.system, "Classify the ticket. Reply with one word: billing, bug or other.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["v2 promptv_c3ba122ad12af183: billing"]]);
  assert.equal(result.spec.metadata?.promptVersionId, result.latest.id);
});

test("the output script prints the version and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["v2 promptv_c3ba122ad12af183: billing"]]);
});

test("the run's output metadata and run.started trace event carry the prompt version id", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: [reply("billing"), reply("billing", "02")] }, async () => {
    const example = await main();
    const trace = new InMemoryTraceSink();
    const again = await runAgent({ spec: example.spec, tools: [] }, "Refund please.", { trace });
    return { example, again, trace };
  });
  const latest = result.example.latest;
  assert.equal(result.again.metadata?.promptVersionId, latest.id);
  assert.equal(result.again.metadata?.promptId, "support-triage");
  const started = result.trace.events.find((event) => event.kind === "run.started");
  assert.equal(started?.data.promptVersionId, latest.id);
});
