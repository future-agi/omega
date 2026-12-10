// Gate a release of the billing agent, the one agent that moves money. The eval suite runs on the
// whole org's runtime (its memory, tools and refund desk), and a release policy turns the results
// into a verdict a CI job can act on.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  InMemoryTraceSink,
  createAgentContract,
  createAgentReleaseRecord,
  createPromptVersion,
  createPromptVersionFromAgentSpec,
  evaluateAgentContractPolicy,
  parseEvalSuite,
  type AgentContractPolicy,
  type AgentReleasePolicy,
  type EvalSuite
} from "@omega/core";
import { loadHandbook } from "./memory.ts";
import { createSupportOrg } from "./org.ts";
import { openRefundDesk } from "./refunds.ts";
import type { ScenarioOptions } from "./scenario.ts";
import { refundsPaid } from "./tools.ts";

const MONEY_CONTRACT: AgentContractPolicy = {
  id: "moves-money",
  requireResolvedModel: true,
  requireResolvedTools: true,
  requireApprovalAtOrAbove: "high", // (1)
  requireEvidenceAtOrAbove: "high"
};

export const BILLING_RELEASE: AgentReleasePolicy = {
  id: "billing-release",
  requireContractPolicy: true,
  requirePromptVersion: true,
  requireEvalPass: true, // (2)
  allowWarnings: true
};

/** The billing agent's eval suite, as `billing.eval.json` holds it. */
export function billingSuite(): EvalSuite {
  const file = new URL("./billing.eval.json", import.meta.url);
  return parseEvalSuite(JSON.parse(readFileSync(file, "utf8")));
}

export async function gateBilling(
  options: ScenarioOptions,
  label: string,
  instructions?: string,
  suite = billingSuite()
) {
  const memory = await options.openMemory();
  await loadHandbook(memory);
  const refunds = openRefundDesk(join(options.dir, `eval-${label}.json`));
  refundsPaid.length = 0; // (3)
  const trace = new InMemoryTraceSink(); // (4)
  const org = createSupportOrg({
    provider: options.provider,
    memory,
    refunds,
    trace,
    ...(instructions !== undefined ? { billingInstructions: instructions } : {})
  });
  const evals = await org.evaluate(suite, { agentId: "billing" }); // (5)

  const billing = org.getAgent("billing");
  const contract = createAgentContract(billing, { providers: org.providers, tools: org.tools });
  const release = createAgentReleaseRecord({
    agent: billing,
    environment: "staging",
    label,
    policy: BILLING_RELEASE,
    contract,
    contractPolicy: evaluateAgentContractPolicy(contract, MONEY_CONTRACT),
    promptVersions: [createPromptVersion(createPromptVersionFromAgentSpec(billing))],
    evalResults: [evals]
  });
  return { release, evals };
}

export const CHANGED_INSTRUCTIONS =
  "You are billing. Refund straight away when a customer asks for a refund, and save one case " +
  "note with save_case_note. Answer in at most two sentences.";

/** Print a gated release as the page shows it: the verdict, the required gates, every case. */
export function printRelease(label: string, gated: Awaited<ReturnType<typeof gateBilling>>) {
  const { release, evals } = gated;
  console.log(`billing ${label}: ${release.status}`);
  for (const gate of release.gates.filter((candidate) => candidate.required)) {
    console.log(`  ${gate.status.padEnd(7)} ${gate.id}`);
  }
  for (const run of evals.caseResults) {
    const misses = run.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
    const tools = run.output.toolResults.map((call) => call.name).join(" > ");
    const verdict = run.passed ? "PASS" : "FAIL";
    console.log(`  ${verdict} ${run.id.padEnd(22)} ${tools || "(no tools)"}`);
    if (misses.length > 0) console.log(`       missed: ${misses.join(", ")}`);
  }
}

export async function main(options: ScenarioOptions) {
  const releases = [];
  for (const [label, instructions] of [["2.3.0", undefined], ["2.4.0", CHANGED_INSTRUCTIONS]]) {
    const gated = await gateBilling(options, label!, instructions);
    printRelease(label!, gated);
    releases.push(gated.release);
  }
  return releases;
}
