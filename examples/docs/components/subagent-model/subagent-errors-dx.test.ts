import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaModelSelectionError, OmegaSubagentModelError } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./subagent-errors.ts";

test("reports typed subagent model refusals before model dispatch", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, main);
  const { malformed, malformedEntry, unknown, unlisted, modelCalls } = result;

  assert.deepEqual(requests, []);
  assert.equal(modelCalls, 0);
  assert.ok(malformed instanceof OmegaSubagentModelError);
  assert.equal(malformed.code, "subagent_model_invalid");
  assert.equal(malformed.field, "subagentModelPolicy");
  assert.equal(malformed.message,
    "subagentModelPolicy.modelIds must list 1 to 100 model ids; it lists 0.");
  assert.ok(malformedEntry instanceof OmegaSubagentModelError);
  assert.equal(malformedEntry.code, "subagent_model_invalid");
  assert.equal(malformedEntry.field, "subagentModelPolicy");
  assert.equal(malformedEntry.message, "subagentModelPolicy.modelIds[1] must not contain whitespace.");
  assert.ok(unknown instanceof OmegaModelSelectionError);
  assert.equal(unknown.code, "model_unknown");
  assert.equal(unknown.model, "missing-model");
  assert.equal(unknown.field, "subagentModelId");
  assert.equal(unknown.message, 'Unknown subagentModelId "missing-model". Choose a configured model: ' +
    `echo, ${MODELS.mistral}, ${MODELS.google}.`);
  assert.ok(unlisted instanceof OmegaSubagentModelError);
  assert.equal(unlisted.code, "subagent_model_not_allowed");
  assert.equal(unlisted.field, "subagentModelId");
  assert.equal(unlisted.model, MODELS.google);
  const firstFive = [MODELS.openai, MODELS.mistral, MODELS.groq, MODELS.openrouter, MODELS.xai];
  assert.equal(unlisted.message,
    `Subagent model "${MODELS.google}" is not in the allowed list: ${firstFive.join(", ")} and 1 more.`);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [
    [malformed.code, malformed.field, malformed.message],
    [malformedEntry.code, malformedEntry.field, malformedEntry.message],
    [unknown.code, unknown.field, unknown.message],
    [unlisted.code, unlisted.field, unlisted.message]
  ]);
});
