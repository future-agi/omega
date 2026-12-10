// Route to specialists, live. The first test runs the page's OpenAI command exactly as the page
// shows it (needs OPENAI_API_KEY; it bills your account). The second runs the page's router workflow,
// unchanged, on a real model registered under the id its specialists name. The routes are the page's:
// an urgent billing ticket goes to on-call and billing, every other ticket to the one specialist its
// category picks.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/multi-agent/hma2/route-to-specialists.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmega } from "@omega/core";
import { aliasProvider, keySkip, runCommand } from "../../../_shared/live-command.ts";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { TICKETS, router } from "./route-to-specialists.ts";

const ROUTES = ["T-1001 -> billing (succeeded)", "T-1002 -> oncall (succeeded)", "T-1003 -> oncall + billing (succeeded)", "T-1004 -> general (succeeded)"];

test("the page's command on OpenAI routes the four tickets", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/how-to/multi-agent/hma2/route-to-specialists.ts"]);
  assert.equal(run.code, 0, run.stderr);
  // A failed model call fails the run, so its line ends "(failed)" instead.
  assert.deepEqual(run.stdout.split("\n").filter((line) => line.startsWith("T-")), ROUTES);
});

const live = liveModel();

test("every ticket takes the page's route on a real model", { skip: live.skip }, async () => {
  const app = createOmega({ providers: [aliasProvider(live.provider!, "openai:gpt-4o-mini")] });
  liveLog(`model: ${live.label}`);
  const expected: Record<string, string> = { "T-1001": "billing", "T-1002": "oncall", "T-1003": "oncall + billing", "T-1004": "general" };
  for (const ticket of TICKETS) {
    const run = await app.runWorkflow(router, ticket);
    const handledBy = run.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId);
    liveLog(`${ticket.id} -> ${handledBy.join(" + ")} (${run.status})`);
    assert.equal(run.status, "succeeded");
    assert.equal(handledBy.join(" + "), expected[ticket.id]);
  }
});
