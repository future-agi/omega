/**
 * Cookbook 58: Gated change proposals: held-out evaluation before promotion.
 * Measured tool failures produce one typed spec-change proposal.
 * By default, promote a proposed spec only when held-out results have no regressions and at least one additional passing task.
 *
 * A support bot answers from a knowledge base that is partly down. Its runs are traced to a file.
 * `omega learning` turns a failed run's trace into a learning item, plans review work from it, and
 * queues that work for a person, who approves it and applies a runbook entry. From the measured tool
 * failures, `proposeAgentSpecModification` proposes one typed change: add a fallback tool. The
 * recipe measures that candidate on the same held-out questions, and `omega learn gate` promotes it
 * (exit 0). A different candidate that fixes three questions but breaks the one that used to pass is
 * rejected (exit 1). `applyAgentSpecModification` then produces the new spec, and
 * `rollbackAgentSpecModification` restores the old one exactly.
 *
 * Keyless: a scripted model plays the LLM. There is no live mode (see the README).
 *
 *     node examples/cookbook/58-governed-self-improvement/index.mjs
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileTraceSink,
  applyAgentSpecModification,
  proposeAgentSpecModification,
  rollbackAgentSpecModification,
  runAgent,
  tool
} from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { scriptedModel, toolOutputs } from "@omega/core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
const PROPOSED_AT = "2026-09-24T09:00:00.000Z";

// 1. Two lookup tools. The knowledge base is partly down: every billing article times out. The FAQ
//    cache has the billing answers but not the account ones.
const KB = { "reset-password": "Use Forgot password on the sign-in page; the link is valid for 1 hour." };
const FAQ_CACHE = {
  "refund-window": "Refunds are available within 30 days of purchase.",
  cancel: "Cancel any time from Settings > Billing.",
  invoice: "Download invoices from Billing > Invoices."
};
const TOPICS = ["reset-password", "refund-window", "cancel", "invoice"];

export const searchKb = tool({
  name: "search_kb",
  description: "Look up a help-center article by topic.",
  inputSchema: { topic: { type: "string", enum: TOPICS } },
  execute: ({ topic }) => {
    if (KB[topic] === undefined) throw new Error("knowledge base timed out after 5000 ms");
    return { topic, answer: KB[topic] };
  }
});

export const searchFaqCache = tool({
  name: "search_faq_cache",
  description: "Look up a cached FAQ answer by topic.",
  inputSchema: { topic: { type: "string", enum: TOPICS } },
  execute: ({ topic }) => ({ topic, answer: FAQ_CACHE[topic] ?? null })
});

// 2. The agent as a spec. Declaring a sandbox keeps its contract "ready"; without one, every trace
//    also carries a contract warning, which the learning step would turn into a second item.
export function supportSpec(root, tools = ["search_kb"]) {
  return {
    id: "support-bot",
    name: "Support bot",
    instructions: "Answer help-center questions from your lookup tools only. If no tool has the answer, say so.",
    model: "scripted-support",
    tools,
    sandbox: { mode: "local", root }
  };
}

// 3. Held-out questions and how each is graded. The scripted model knows which topic a question is
//    about; the answer itself has to come from a tool. It tries each lookup tool it is offered, in
//    order, until one returns an answer.
export const HOLDOUT = [
  { id: "reset-password", question: "How do I reset my password?", expect: "Forgot password" },
  { id: "refund-window", question: "How long do I have to ask for a refund?", expect: "30 days" },
  { id: "cancel", question: "How do I cancel my plan?", expect: "Settings > Billing" },
  { id: "invoice", question: "Where do I find my invoices?", expect: "Billing > Invoices" }
];

function lookupPolicy(topic) {
  return (request) => {
    const results = toolOutputs(request);
    const found = results.find((item) => typeof item.output?.answer === "string");
    if (found) return found.output.answer;
    const tried = new Set(results.map((item) => item.name));
    const next = ["search_kb", "search_faq_cache"].find((name) => request.tools.some((schema) => schema.name === name) && !tried.has(name));
    if (next) return { content: "", toolCalls: [{ id: `${next}-${topic}`, name: next, arguments: { topic } }] };
    return "I could not find that in my sources.";
  };
}

export async function runOnHoldout(spec, { trace } = {}) {
  const results = {};
  const runs = [];
  for (const task of HOLDOUT) {
    const model = scriptedModel({ id: spec.model, turns: [1, 2, 3].map(() => lookupPolicy(task.id)) });
    const output = await runAgent({ spec, tools: [searchKb, searchFaqCache] }, task.question, { providers: [model], ...(trace ? { trace } : {}) });
    results[task.id] = { passed: String(output.content).includes(task.expect) };
    runs.push({ task, output });
  }
  return { results, runs };
}

// 4. Learning from a trace, through the CLI: capture, plan, materialize, queue for review, approve,
//    apply. Every step writes its store under .omega/ in the working directory.
let home;
export function omega(args, cwd) {
  home ??= tempDir("omega-cookbook-58-home-");
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[name];
  const run = spawnSync(process.execPath, [OMEGA_BIN, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  const json = () => JSON.parse(run.stdout);
  return { exit: run.status, stdout: run.stdout, stderr: run.stderr, json };
}

export function learnFromTrace(dir, traceId) {
  const learning = (...args) => omega(["learning", ...args, "--json"], dir);
  const feedback = learning("feedback-from-trace", traceId, "--spec", "omega.agent.json", "--trace-file", "traces.json").json();
  const item = feedback.capture.items[0];
  const plan = learning("artifact-plan", item.id, "--spec", "omega.agent.json", "--out", "plan.json").json().plan;
  const materialized = learning("materialize-plan", "plan.json", "--out", "materialized.json").json().materialization;
  const queued = learning("queue-reviews", "materialized.json").json().reviews;
  const applied = queued.map((review) => {
    learning("review-approve", review.id, "--reviewer-id", "support-lead", "--notes", "Checked against the incident.");
    return learning("review-apply", review.id, "--applied-by", "support-lead").json().application;
  });
  const runbooks = learning("runbook-list").json().runbooks;
  return { feedback, item, plan, materialized, queued, applied, runbooks };
}

// 5. From measured signals to a typed proposal. Criteria decide which signals may propose a change;
//    nothing is applied here.
export const CRITERIA = { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } };

export function signalsFrom(runs) {
  const toolFailures = {};
  for (const { output } of runs) {
    for (const result of output.toolResults) if (!result.ok) toolFailures[result.name] = (toolFailures[result.name] ?? 0) + 1;
  }
  return { toolFailures };
}

// Omega builds the modified spec only after the gate says promote, so to measure the candidate first
// you build it from the proposal's typed changes yourself. This preview handles the one change here.
export function previewCandidate(spec, proposal) {
  return proposal.changes.reduce((next, change) => {
    if (change.detail.kind !== "add_fallback_tool") throw new Error(`previewCandidate handles add_fallback_tool only, not ${change.kind}`);
    return { ...next, tools: [...(next.tools ?? []), change.detail.fallbackTool] };
  }, spec);
}

// 6. The gate: the same held-out questions, baseline against candidate. `omega learn gate` exits 0
//    to promote and 1 to reject; applyAgentSpecModification runs the same gate in code.
export function learnGate(dir, name, baseline, candidate) {
  writeFileSync(join(dir, "baseline.results.json"), JSON.stringify(baseline));
  writeFileSync(join(dir, `${name}.results.json`), JSON.stringify(candidate));
  const gate = omega(["learn", "gate", "--baseline", "baseline.results.json", "--candidate", `${name}.results.json`, "--label", name, "--json"], dir);
  return { exit: gate.exit, gate: gate.json() };
}

export async function improve(dir = tempDir("omega-cookbook-58-")) {
  const baselineSpec = supportSpec(dir);
  writeFileSync(join(dir, "omega.agent.json"), JSON.stringify(baselineSpec, null, 2));
  const baseline = await runOnHoldout(baselineSpec, { trace: new FileTraceSink(join(dir, "traces.json")) });
  const failedRun = baseline.runs.find(({ output }) => output.toolResults.some((result) => !result.ok)).output;
  const learned = learnFromTrace(dir, failedRun.traceId);

  const signals = signalsFrom(baseline.runs);
  const proposal = proposeAgentSpecModification(baselineSpec, signals, CRITERIA, { proposedAt: PROPOSED_AT });
  const candidateSpec = previewCandidate(baselineSpec, proposal);
  const candidate = await runOnHoldout(candidateSpec);
  const cacheOnly = await runOnHoldout(supportSpec(dir, ["search_faq_cache"]));

  const gates = {
    fallback: learnGate(dir, "fallback", baseline.results, candidate.results),
    "cache-only": learnGate(dir, "cache-only", baseline.results, cacheOnly.results)
  };
  const applied = applyAgentSpecModification(baselineSpec, proposal, { baseline: baseline.results, candidate: candidate.results, at: PROPOSED_AT });
  const restored = rollbackAgentSpecModification(applied);
  return { dir, baselineSpec, baseline, learned, signals, proposal, candidateSpec, candidate, cacheOnly, gates, applied, restored };
}

const passCount = (results) => `${Object.values(results).filter((result) => result.passed).length}/${Object.keys(results).length}`;

if (isMain(import.meta.url)) {
  const run = await improve();
  const { learned } = run;
  console.log(`baseline on ${HOLDOUT.length} held-out questions: ${passCount(run.baseline.results)} passed; search_kb failed ${run.signals.toolFailures.search_kb} times`);
  console.log(`omega learning feedback-from-trace -> ${learned.feedback.capture.items.length} item (${learned.item.status}): ${learned.item.content.replace(/trace_[0-9a-f-]+/, "<traceId>")}`);
  console.log(`omega learning artifact-plan -> ${learned.plan.items.map((item) => item.kind).join(", ")} (risk ${learned.plan.risk})`);
  const byStatus = (status) => learned.materialized.records.filter((record) => record.status === status).map((record) => record.artifactKind).join(", ") || "none";
  console.log(`omega learning materialize-plan -> saved: ${byStatus("saved")}; drafted for review: ${byStatus("drafted")}`);
  console.log(`omega learning queue-reviews -> ${learned.queued.map((review) => `${review.artifactKind} (${review.status})`).join(", ")}`);
  console.log(`review-approve, review-apply -> ${learned.applied.map((result) => `${result.artifactKind}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`).join(", ")}`);
  console.log(`omega learning runbook-list -> ${learned.runbooks.length} runbook`);
  const [change] = run.proposal.changes;
  console.log(`proposal: ${change.kind} (${change.field}): ${change.reason}`);
  console.log(`candidate tools ${run.candidateSpec.tools.join(" + ")}: ${passCount(run.candidate.results)} passed`);
  for (const [name, { exit, gate }] of Object.entries(run.gates)) {
    console.log(`omega learn gate, ${name.padEnd(10)} -> exit ${exit}, ${gate.decision}: ${gate.reasons.join("; ")}`);
  }
  console.log(`applyAgentSpecModification -> ${run.applied.decision}, tools ${run.applied.spec.tools.join(", ")}`);
  console.log(`rollbackAgentSpecModification -> prior spec restored exactly: ${JSON.stringify(run.restored) === JSON.stringify(run.baselineSpec)}`);
}
