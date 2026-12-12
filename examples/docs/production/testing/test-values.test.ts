// Pins every row of the testing page's test-values table.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./test-values.ts";

test("each scripted value gives the outcome the table states", async () => {
  assert.deepEqual(await main(), [
    'tool arguments that break the schema -> failed tool result "Invalid input for quote: input.seats must be a integer. Fix the arguments and call the tool again.", then the answer "Sorry."',
    "a tool the agent was not given -> failed tool result \"tool 'refund_order' is not permitted for agent 'desk' (not in its runtime tool allowlist).\", then the answer \"Sorry.\"",
    'a tool body that throws -> failed tool result "orders database is down", then the answer "Sorry."',
    "an empty answer, twice -> throws OmegaFinalResponseRequiredError: The model returned no user-visible content during turn 1.",
    "a tool call on every turn, maxTurns 2 -> throws OmegaFinalResponseRequiredError: The model called a tool during the required final-response turn 3.",
    "a model call that throws -> throws Error: upstream returned 503",
    'fewer replies than the run needs -> throws Error: scriptedModel "openai:gpt-4o-mini": script exhausted. The run asked for model call 2, but only 1 turn(s) are scripted. Add a turn, or find out why the agent kept going.',
    "the vendor answers 401 -> throws Error: No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.",
    "the vendor answers 429 -> throws Error: Model provider openai:gpt-4o-mini failed: 429",
    "a run whose signal is already aborted -> throws AbortError: This operation was aborted"
  ]);
});
