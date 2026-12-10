// The two hosted-sandbox examples that only run on real accounts: the conformance kit on a Daytona
// machine, and the agent whose tool runs Python in one. Each creates a machine and deletes it, and the
// agent run calls OpenAI (at most 10 calls); both bill those accounts.
//
//   OMEGA_DOCS_LIVE=1 DAYTONA_API_KEY=... OPENAI_API_KEY=... node --import tsx --test examples/docs/integrations/tools/hosted-sandboxes/hosted-sandboxes.live.test.ts
//
// Without the variables each test is skipped. hosted-sandboxes.test.ts beside it runs the same code
// against fake Daytona and E2B servers, keyless.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLiveModel, networkGuardInstalled, withCallBudget } from "@omega/core/testing";
import { main as conformance } from "./conformance.ts";
import { main as daytonaAgent } from "./daytona-agent.ts";

const skipFor = (keys: readonly string[]): string | undefined => {
  if (process.env.OMEGA_DOCS_LIVE !== "1") return "set OMEGA_DOCS_LIVE=1 to create Daytona machines";
  const missing = keys.filter((name) => !process.env[name]);
  if (missing.length > 0) return `KEY-PENDING: set ${missing.join(" and ")}`;
  return networkGuardInstalled() ? "the snippet runner blocks the network; run this file with node --import tsx --test" : undefined;
};

test("the conformance example passes every core case on a real Daytona machine", { skip: skipFor(["DAYTONA_API_KEY"]) }, async () => {
  const report = await conformance();
  assert.equal(report.failed, 0);
  assert.ok(report.passed > 0);
});

test("the agent example runs the model's program in a real Daytona machine", { skip: skipFor(["DAYTONA_API_KEY", "OPENAI_API_KEY"]) }, async () => {
  const result = await daytonaAgent(withCallBudget(createLiveModel("openai:gpt-4o-mini"), { maxCalls: 10 }));
  // The model's program ran in the machine: one run_python call printed the five squares.
  assert.ok(result.toolResults.some((call) => call.ok && /1\D+4\D+9\D+16\D+25/.test(JSON.stringify(call.content))));
});
