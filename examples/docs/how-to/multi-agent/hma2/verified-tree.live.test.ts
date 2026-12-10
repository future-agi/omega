// Verify a task tree, live. The first test runs the page's OpenAI command (needs OPENAI_API_KEY; it
// bills your account). The second runs the page's certify, decompose, compose and reviewer with a
// real model as the estimator: whatever the model answers for the whole order, the tree accepts only
// a total that the executed check recomputes, splitting into priced lines when the estimate fails.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/multi-agent/hma2/verified-tree.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, runVerifiedTaskTree, type NodeSolver } from "@omega/core";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { CATALOG_USD, GOAL, certify, compose, decompose, reviewer } from "./verified-tree.ts";

test("the page's command on OpenAI ends verified", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/how-to/multi-agent/hma2/verified-tree.ts"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^verified=true total=106.5$/m);
});

const live = liveModel();

test("a real estimator's total is accepted only when the executed check agrees", { skip: live.skip }, async () => {
  const estimates: string[] = [];
  const solve: NodeSolver = async (node, { feedback }) => {
    const line = /^(\d+) x (\w+)$/.exec(node.goal);
    if (line) return { output: Math.round(Number(line[1]) * CATALOG_USD[line[2]!]! * 100) / 100, producer: { id: "pricer", lineage: ["sales"] } };
    const ask = feedback ? `${node.goal}\nYour last answer was rejected: ${feedback}` : node.goal;
    const run = await runAgent({ name: "Estimator", instructions: "Answer with the order total in USD only, for example $12.34.", model: live.id! }, ask, { providers: [live.provider!], maxTurns: 1 });
    estimates.push(liveText(run.content));
    return { output: Number(/\$(\d+(?:\.\d+)?)/.exec(liveText(run.content))?.[1]), producer: { id: "estimator", lineage: ["sales"] } };
  };
  const events: string[] = [];
  const result = await runVerifiedTaskTree(GOAL, {
    solve, certify, decompose, compose, hooks: [reviewer], maxAttemptsPerNode: 2, maxDepth: 1,
    onEvent: (event) => {
      if (["certify", "decompose", "compose_certify", "verified", "abandon"].includes(event.kind)) events.push(`${event.kind} ${event.goal === GOAL ? "PO-7" : event.goal}${event.detail ? `: ${event.detail}` : ""}`);
    }
  });
  liveLog(`model: ${live.label}`);
  for (const estimate of estimates) liveLog(`estimate: ${estimate}`);
  for (const line of events) liveLog(line);
  liveLog(`verified=${result.verified} total=${String(result.root.output)}`);
  assert.equal(result.verified, true);
  assert.equal(result.root.output, 106.5);
});
