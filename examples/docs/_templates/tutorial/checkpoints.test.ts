// Template: a tutorial's checkpoint test. One test per step; each asserts the step's Checkpoint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "../../_shared/replay-fetch.ts";
import { replyExchange } from "@omega/core/testing";
import { main as step1 } from "./01-first-agent.ts";
import { main as step2 } from "./02-add-a-tool.ts";

const ANSWER = "Omega is an open agent runtime.";

test("checkpoint 1: the agent answers with no tools", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchange = replyExchange(MODELS.openai, { text: ANSWER }, { tools: [], userIncludes: ["What is Omega?"] });
  await withReplay({ exchanges: [exchange] }, step1);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[ANSWER]]);
});

test("checkpoint 2: the agent uses the add tool", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay("openai/tool-call", step2);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["27 + 15 = 42."]]);
});
