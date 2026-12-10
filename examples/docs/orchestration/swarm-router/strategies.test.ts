// Each strategy runs its primitive over the same registered agents: sequential chains them, parallel
// returns every branch, flow follows the flow text, mixture runs its proposer layers then the
// aggregator, and majority voting returns the answer most voters gave.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./strategies.ts";

test("the strategies", async () => {
  assert.deepEqual(await main(), {
    sequential: "Echo: Echo: Summarize Q3.",
    parallel: [
      { agentId: "researcher", content: "Echo: Summarize Q3." },
      { agentId: "critic", content: "Echo: Summarize Q3." }
    ],
    flow: "succeeded",
    mixture: 2,
    voting: "Echo: Summarize Q3.",
    failures: [0, 0, 0, 0, 0]
  });
});
