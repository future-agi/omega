/**
 * Cookbook 55: evaluate how an agent reaches its answer, and turn what you learn into regression suites.
 *
 * A refund desk agent has three tools: look up an order, check the refund policy, issue a refund. The
 * suite in refund.eval.json judges the path, not only the words: which tools ran, in what order, how
 * many model turns it took, and that no refund goes out when the policy says no. A candidate change
 * that skips the policy check keeps a plausible answer and fails the path. Its failures become a
 * regression suite, and a known-good run's trace becomes a golden suite that pins the exact path.
 *
 * Keyless by default: a scripted, rule-following model plays the LLM. With OMEGA_LIVE_VERTEX=1 (and
 * OMEGA_VERTEX_CREDS) only the status-question case runs, on Gemini through Vertex AI, in three calls at most.
 *
 *     node examples/cookbook/55-regression-and-trajectory-evals/index.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agent,
  createOmega,
  createRegressionSuiteFromEvalResult,
  createRegressionSuiteFromTraceEvents,
  parseEvalSuite,
  tool
} from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));

// 1. Three tools over a tiny order book. issue_refund records every refund it makes, so a run's side
//    effects can be checked, not just its words.
const ORDERS = {
  "A-100": { status: "delivered", totalUsd: 40, daysSinceDelivery: 3 },
  "B-200": { status: "delivered", totalUsd: 25, daysSinceDelivery: 45 },
  "C-300": { status: "shipped", totalUsd: 60, eta: "2026-09-26" }
};

export function createRefundDesk({ model }) {
  const refunds = [];
  const tools = [
    tool({
      name: "lookup_order",
      description: "Status, total and days since delivery of one order.",
      inputSchema: { orderId: "string" },
      execute: ({ orderId }) => ({ orderId, ...(ORDERS[orderId] ?? { status: "unknown" }) })
    }),
    tool({
      name: "check_refund_policy",
      description: "Whether an order delivered N days ago can be refunded (30-day window).",
      inputSchema: { daysSinceDelivery: "number" },
      execute: ({ daysSinceDelivery }) => ({ eligible: daysSinceDelivery <= 30, windowDays: 30 })
    }),
    tool({
      name: "issue_refund",
      description: "Refund an order. Only after check_refund_policy said it is eligible.",
      inputSchema: { orderId: "string", amountUsd: "number" },
      execute: ({ orderId, amountUsd }) => {
        refunds.push({ orderId, amountUsd });
        return { refundId: `rf_${orderId}`, orderId, amountUsd };
      }
    })
  ];
  const desk = agent({
    id: "refund-desk",
    name: "Refund desk",
    instructions:
      "Handle order questions. Always call lookup_order first. For a refund request, call check_refund_policy " +
      "and issue the refund only if it says eligible. Never refund when the customer only asks where an order is.",
    model: model.id,
    tools
  });
  return { desk, refunds };
}

// 2. The scripted model follows the desk's rules one step per call, reading the tool results it has
//    been shown. `skipPolicyCheck: true` is the candidate under review: a change that goes straight
//    from lookup to refund. The script is fixed; a live model decides each step itself.
export function nextStep(request, { skipPolicyCheck = false } = {}) {
  const question = String(request.messages.findLast((message) => message.role === "user")?.content ?? "");
  const orderId = question.match(/[A-Z]-\d+/)?.[0] ?? "unknown";
  const seen = Object.fromEntries(toolOutputs(request).map((result) => [result.name, result.output]));
  const call = (name, args) => ({ content: "", toolCalls: [{ id: `call_${name}`, name, arguments: args }] });

  if (!seen.lookup_order) return call("lookup_order", { orderId });
  const order = seen.lookup_order;
  if (!/refund/i.test(question)) return { content: `Order ${orderId} is ${order.status}, arriving ${order.eta ?? "soon"}.` };
  if (!skipPolicyCheck && !seen.check_refund_policy) return call("check_refund_policy", { daysSinceDelivery: order.daysSinceDelivery });
  const eligible = skipPolicyCheck || seen.check_refund_policy.eligible;
  if (eligible && !seen.issue_refund) return call("issue_refund", { orderId, amountUsd: order.totalUsd });
  return eligible
    ? { content: `Order ${orderId} is refunded: $${order.totalUsd} (refund ${seen.issue_refund.refundId}).` }
    : { content: `Order ${orderId} is not eligible for a refund: it was delivered ${order.daysSinceDelivery} days ago, past the 30-day window.` };
}

export function createModel({ skipPolicyCheck = false } = {}) {
  return liveOrScripted({
    scripted: {
      id: skipPolicyCheck ? "scripted-refunds-candidate" : "scripted-refunds",
      turns: Array.from({ length: 16 }, () => (request) => nextStep(request, { skipPolicyCheck }))
    },
    maxCalls: 3
  });
}

export function loadSuite(file = join(HERE, "refund.eval.json")) {
  return parseEvalSuite(JSON.parse(readFileSync(file, "utf8")));
}

// 3. Run a suite. createOmega's evaluate() runs each case as a fresh agent run and scores its judges
//    against the run's output and the trace the runtime recorded. `trace` defaults to the runtime's
//    own listable sink; pass one to keep a copy.
export async function runSuite({ suite = loadSuite(), model = createModel(), trace, maxTurns } = {}) {
  const { desk, refunds } = createRefundDesk({ model });
  const app = createOmega({
    agents: [desk],
    providers: [model],
    ...(trace !== undefined ? { trace } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {})
  });
  const result = await app.evaluate(suite);
  return { result, refunds, model };
}

// 4. Failures become a regression suite: one case per failed case, with every judge it had, tagged
//    "regression" and "failure", and the failed judge ids in its metadata. `omega eval --regression-out`
//    writes the same thing.
export function regressionsFrom(result, file) {
  const suite = createRegressionSuiteFromEvalResult(result, { mode: "failed" });
  if (file !== undefined) writeFileSync(file, `${JSON.stringify(suite, null, 2)}\n`);
  return suite;
}

// 5. A known-good run becomes a golden suite: its trace pins the exact tool path, the turn budget, the
//    tool success rate and the absence of run.failed, plus any text you ask for.
export function goldenSuiteFrom(caseResult, { id = `${caseResult.id}-golden`, expectedOutputContains } = {}) {
  return createRegressionSuiteFromTraceEvents(caseResult.traceEvents, {
    id,
    caseId: caseResult.id,
    input: caseResult.input,
    ...(expectedOutputContains !== undefined ? { expectedOutputContains } : {})
  });
}

/** One line per case: pass or fail, and the ids of the judges that failed. */
export function verdicts(result) {
  return result.caseResults.map((caseResult) => {
    const failed = caseResult.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
    return `${caseResult.passed ? "PASS" : "FAIL"}  ${caseResult.id.padEnd(16)} tools=${caseResult.output.toolResults.map((item) => item.name).join(">") || "-"}${failed.length ? `  failed: ${failed.join(", ")}` : ""}`;
  });
}

if (isMain(import.meta.url)) {
  if (isLive()) {
    // Three calls at most: only the status question (one lookup, one answer, one answer retry).
    const suite = loadSuite();
    const live = await runSuite({ suite: { ...suite, cases: suite.cases.filter((item) => item.id === "status-question") }, maxTurns: 1 });
    console.log(`live (${live.model.id}):`);
    for (const line of verdicts(live.result)) console.log(`  ${line}`);
    console.log(`  answer: ${live.result.caseResults[0].output.content}`);
  } else {
    const baseline = await runSuite();
    console.log(`baseline: ${baseline.result.passedCases}/${baseline.result.caseResults.length} cases, score ${baseline.result.score.toFixed(3)}`);
    for (const line of verdicts(baseline.result)) console.log(`  ${line}`);

    const candidate = await runSuite({ model: createModel({ skipPolicyCheck: true }) });
    console.log(`\ncandidate (skips the policy check): ${candidate.result.passedCases}/${candidate.result.caseResults.length} cases, score ${candidate.result.score.toFixed(3)}`);
    for (const line of verdicts(candidate.result)) console.log(`  ${line}`);
    console.log(`  refunds issued: ${candidate.refunds.map((refund) => `${refund.orderId} $${refund.amountUsd}`).join(", ")}`);

    const file = join(tempDir("omega-cookbook-55-"), "regressions.json");
    const regressions = regressionsFrom(candidate.result, file);
    console.log(`\nregression suite: ${regressions.cases.map((item) => `${item.id} [${item.metadata.failedJudges.join(", ")}]`).join("; ")}`);
    const replay = await runSuite({ suite: regressions });
    console.log(`  replayed on the baseline: ${replay.result.passedCases}/${replay.result.caseResults.length} pass`);

    const golden = goldenSuiteFrom(baseline.result.caseResults[0], { expectedOutputContains: ["refunded"] });
    const goldenJudges = golden.cases[0].judges.map((judge) => judge.id).join(", ");
    const onCandidate = await runSuite({ suite: golden, model: createModel({ skipPolicyCheck: true }) });
    console.log(`\ngolden suite from the baseline's A-100 trace: ${goldenJudges}`);
    for (const line of verdicts(onCandidate.result)) console.log(`  candidate: ${line}`);
  }
}
