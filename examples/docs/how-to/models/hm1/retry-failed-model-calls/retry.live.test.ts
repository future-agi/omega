// Retry failed model calls, live. The first test runs the page's command on OpenAI (needs
// OPENAI_API_KEY; it bills your account). The second wraps a real model with the same retry options
// and checks a normal call passes through the wrapper untouched: no retry, one answer.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRetryingModelProvider, runAgent } from "@omega/core";
import { keySkip, runCommand } from "../../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../../_shared/live-model.ts";
import { isRateLimited } from "./retry.ts";

test("the page's command on OpenAI answers, retrying only on a 429", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "examples/docs/how-to/models/hm1/retry-failed-model-calls/retry.ts"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Lisbon/);
});

const live = liveModel();

test("a real model behind the retry wrapper answers on the first attempt", { skip: live.skip }, async () => {
  const retries: number[] = [];
  const provider = createRetryingModelProvider(live.provider!, {
    maxRetries: 3,
    isAdditionalReplaySafe: isRateLimited,
    onRetry: ({ attempt }) => retries.push(attempt)
  });
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: provider.id },
    "What is the capital of Portugal?",
    { providers: [provider] }
  );
  liveLog(`model: ${live.label}`);
  liveLog(`answer: ${liveText(result.content)}`);
  liveLog(`retries: ${retries.length}`);
  assert.match(liveText(result.content), /Lisbon/);
  assert.equal(provider.id, live.provider!.id, "the wrapper keeps the provider's id");
  assert.deepEqual(retries, []);
});
