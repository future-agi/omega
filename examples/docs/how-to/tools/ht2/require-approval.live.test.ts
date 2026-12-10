// Require approval, live. The first test runs the page's terminal command on OpenAI and types "y"
// then "n" at the prompts (needs OPENAI_API_KEY; it bills your account). The second runs the page's
// askAPerson() on a real model with no OpenAI key, a reviewer that approves A-17 and refuses B-22.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/tools/ht2/require-approval.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { askAPerson, refundOrder } from "./require-approval.ts";

test("the page's command on OpenAI, answered y then n", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/how-to/tools/ht2/require-approval.ts"], { input: "y\nn\n" });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /refund_order ran/);
  assert.match(run.stdout, /refund_order refused/);
});

const live = liveModel();

test("on a real model the approved refund runs and the refused one never does", { skip: live.skip }, async () => {
  const questions: string[] = [];
  const ask = async (question: string) => { questions.push(question); return question.includes("A-17") ? "y" : "n"; };
  const result = await runAgent(
    { name: "Refund desk", instructions: "Refund what you are asked to, then say what happened in one sentence.", model: live.id!, tools: [refundOrder] },
    "Refund order A-17 ($40) and order B-22 ($900).",
    { providers: [live.provider!], approveTool: askAPerson(ask) }
  );
  liveLog(`model: ${live.label}`);
  for (const q of questions) liveLog(q + (q.includes("A-17") ? "y" : "n"));
  for (const call of result.toolResults) liveLog(`${call.name} ${call.ok ? "ran" : "refused"}: ${JSON.stringify(call.content)}`);
  liveLog(`answer: ${liveText(result.content)}`);
  const ran = result.toolResults.filter((call) => call.ok).map((call) => call.content);
  assert.deepEqual(ran, [{ orderId: "A-17", refundedUsd: 40 }]);
  assert.equal(questions.length, 2);
});
