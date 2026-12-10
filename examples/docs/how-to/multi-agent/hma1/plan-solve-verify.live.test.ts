// Plan, solve, verify, live: the page's purchasing team, unchanged, on a real model registered under
// the id the agents name. The verifier's verdict decides whether the quote is accepted.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/multi-agent/hma1/plan-solve-verify.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmega, defineTeam } from "@omega/core";
import { aliasProvider } from "../../../_shared/live-command.ts";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { planner, solver, verifier } from "./plan-solve-verify.ts";

const live = liveModel();

test("the team plans, prices with the tool, and the verifier checks the quote", { skip: live.skip }, async () => {
  const team = defineTeam({ name: "Purchasing team", agents: [planner, solver, verifier] });
  const app = createOmega({ providers: [aliasProvider(live.provider!, "openai:gpt-4o-mini")], agents: [planner, solver, verifier] });
  const run = await app.runWorkflow(team, "What do a widget and two gadgets cost with 8% sales tax?");
  const verdict = typeof run.output === "string" ? run.output : "";
  liveLog(`model: ${live.label}`);
  liveLog(`status: ${run.status}`);
  liveLog(`verdict: ${verdict}`);
  liveLog(`accepted: ${run.status === "succeeded" && verdict.startsWith("VERIFIED")}`);
  assert.equal(run.status, "succeeded");
  assert.match(verdict, /^(VERIFIED|REJECTED)/);
});
