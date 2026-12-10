import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./troubleshooting.ts";

test("mixture errors distinguish quorum, timeout, incomplete answer and caller abort", async () => {
  assert.deepEqual(await main(), {
    quorum: {
      message: "Mixture layer 1 returned 1 answer; minAnswers requires 2. Inspect error.failures, fix the failed runs, then retry, or lower minAnswers (an integer from 1 through the proposer count).",
      stage: "layer", layer: 1, aborted: false, cause: undefined,
      failures: [{ layer: 1, agentId: "critic", name: "Error", message: "Critic is down." }]
    },
    timeout: {
      message: "All proposers failed in mixture layer 1. Inspect error.failures, fix the failed runs, then retry.",
      stage: "layer", layer: 1, aborted: false, cause: undefined,
      failures: [{
        layer: 1, agentId: "analyst", name: "TimeoutError",
        message: "Mixture participant run timed out after 5 ms; the app may still be running it. Raise timeoutMs (an integer from 1 through 600000) or check the agent's provider, then retry if repeating the work is safe."
      }]
    },
    incomplete: {
      message: "All proposers failed in mixture layer 1. Inspect error.failures, fix the failed runs, then retry.",
      stage: "layer", layer: 1, aborted: false, cause: undefined,
      failures: [{
        layer: 1, agentId: "analyst", name: "Error",
        message: "Mixture answer is incomplete: truncated at the context window. Shorten the task or use a model with a larger context window, then retry."
      }]
    },
    abort: {
      message: "Mixture layer 1 stopped: the caller's signal was aborted. See error.cause; retry with a fresh signal if repeating the work is safe.",
      stage: "layer", layer: 1, aborted: true,
      cause: { name: "Error", message: "Cancelled by the user." },
      failures: [{ layer: 1, agentId: "analyst", name: "Error", message: "Participant did not finish." }]
    }
  });
});
