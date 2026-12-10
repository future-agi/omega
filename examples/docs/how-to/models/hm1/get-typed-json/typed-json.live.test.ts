// Get typed JSON, live. The first test runs the page's own command on OpenAI and needs
// OPENAI_API_KEY (it bills your account). The second runs the same contract and triage() on a real
// model with no OpenAI key: Gemini 3.5 Flash on Vertex AI, or a local Ollama model.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/hm1/get-typed-json/typed-json.live.test.ts
//
// OMEGA_DOCS_LIVE_OLLAMA=qwen2.5:3b runs the second test on Ollama instead of Vertex AI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega } from "@omega/core";
import { keySkip, runCommand } from "../../../../_shared/live-command.ts";
import { liveLog, liveModel } from "../../../../_shared/live-model.ts";
import { ticketOutput, triage } from "./typed-json.ts";

const LINE = /^(billing|bug|other), priority [123]: .+$/m;

test("the page's command on OpenAI prints a checked Ticket", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "examples/docs/how-to/models/hm1/get-typed-json/typed-json.ts"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, LINE);
});

const live = liveModel();

test("a real model returns JSON that passes the Ticket contract", { skip: live.skip }, async () => {
  const app = createOmega({
    providers: [live.provider!],
    agents: [
      agent({
        name: "Ticket triage",
        instructions: "Classify the support ticket. Priority 1 is the most urgent.",
        model: live.id!,
        output: ticketOutput
      })
    ]
  });
  const ticket = await triage(app, "I was charged twice for order A-1042. Refund one.");
  liveLog(`model: ${live.label}`);
  liveLog(`${ticket.category}, priority ${ticket.priority}: ${ticket.summary}`);
  assert.equal(ticket.category, "billing");
  assert.ok([1, 2, 3].includes(ticket.priority));
  assert.ok(ticket.summary.length > 0 && ticket.summary.length <= 80);
});
