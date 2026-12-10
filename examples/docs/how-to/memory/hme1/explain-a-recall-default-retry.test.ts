// The agent run of explain-a-recall.test.ts with the default model retry on, as `runAgent` builds a provider
// for a `vendor:model` string outside the docs runner (the runner's preload turns the retry off). The recall
// still makes its selection call before the answer call, and the run's record names no skipped selection.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, isRetryingModelProvider, runAgent } from "@omega/core";
import { explainMemoryRecall, type MemoryPolicy } from "@omega/memory";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { agentRecallQuery, oncallMemory } from "./explain-a-recall.ts";

test("with the default retry, an agent's recall makes its selection call, then the answer call", async (t) => {
  const setting = process.env.OMEGA_MODEL_RETRY;
  delete process.env.OMEGA_MODEL_RETRY;
  t.after(() => {
    if (setting === undefined) delete process.env.OMEGA_MODEL_RETRY;
    else process.env.OMEGA_MODEL_RETRY = setting;
  });
  assert.equal(isRetryingModelProvider(createProviderFromModel(MODELS.openai)), true, "the provider runAgent builds has the default retry");

  const store = await oncallMemory();
  const policy: MemoryPolicy = { enabled: true, scopes: ["org"], topK: 2 };
  const question = "Who is on call for the Nightly ETL job?";
  // More notes match than topK: 2 keeps, so the recall first asks the model which to keep. The reply names
  // the two that recall ranked highest, in order, and the answer call comes second.
  const select = replyExchange(MODELS.openai, { id: "select", text: "[m1]\n[m2]" }, {
    userIncludes: ["Choose the 2 memories most useful for answering the question."]
  });
  const { result, requests } = await withReplay(
    { exchanges: [select, replyExchange(MODELS.openai, { text: "Page Dana Reyes." })] },
    () => runAgent(
      { name: "On-call desk", instructions: "Answer from memory.", model: "openai:gpt-4o-mini", memory: policy },
      question,
      { memory: store, run: { orgId: "acme", sessionId: "incident-7" } }
    )
  );
  assert.equal(requests.length, 2);
  assert.match(requests[1]!.view.system, /Dana Reyes owns the Nightly ETL job/);
  assert.equal(result.metadata?.["memorySelectionSkipped"], undefined);

  const recalled = (result.memoriesRecalled ?? []).map((record) => record.id);
  assert.equal(recalled.length, 2);
  const query = agentRecallQuery(question, policy, {
    agentId: result.agentId, sessionId: result.sessionId, orgId: "acme"
  });
  const explanation = await explainMemoryRecall(store, query);
  assert.deepEqual(explanation.surfaced.map((row) => row.recordId), recalled);
});
