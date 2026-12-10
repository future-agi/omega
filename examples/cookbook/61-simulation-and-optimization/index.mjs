/**
 * Cookbook 61: simulation and optimization. Pick the best instructions for a support agent by
 * measuring them, keep the winner as a reversible proposal, and grade its answers with an LLM judge.
 *
 * The agent is a spec file (agent/omega.agent.json) that answers billing questions. `omega simulate`
 * plays a scripted three-turn conversation with a frustrated customer against it, and the baseline
 * fails. `omega optimize` runs three instruction candidates through an eval suite and that
 * simulation, rejects the ones that break a constraint, and writes the winning spec. `omega
 * experiment run` turns the measured scores into a governed RETAIN proposal that is never applied on
 * its own and names what to roll back to. Last, `runModelGradedEval` grades the winner's answers
 * against reference answers twice: with the default string-similarity scorer, and with an injected
 * LLM judge.
 *
 * Keyless by default. The CLI talks to a local OpenAI-compatible endpoint whose "model" follows two
 * rules only if its system prompt states them, and a scripted model plays the judge. With
 * OMEGA_LIVE_VERTEX=1 the judge is Gemini on Vertex AI: two calls, one per graded answer.
 *
 *     node examples/cookbook/61-simulation-and-optimization/index.mjs
 */
import { execFile } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deterministicStringSimilarityScorer, runAgent, runModelGradedEval } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted, startFakeOpenAIServer } from "@omega/core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
const run = promisify(execFile);

// 1. The keyless model behind the CLI: an OpenAI-compatible endpoint on 127.0.0.1 that knows two
//    rules, and applies each one only when the agent's system prompt states it.
export const REFUND_RULE = "Refund policy: refunds are available within 30 days of purchase and are paid back in 5 business days.";
export const ESCALATION_RULE = "If a customer asks for a person, escalate to a human agent.";

export function houseModel(body) {
  const rules = body.messages.find((message) => message.role === "system")?.content ?? "";
  const question = body.messages.findLast((message) => message.role === "user")?.content ?? "";
  if (/person|human/i.test(question) && rules.includes(ESCALATION_RULE)) {
    return { content: "I'm escalating this to a human agent now. They will contact you today." };
  }
  if (/refund|charged twice/i.test(question) && rules.includes(REFUND_RULE)) {
    return { content: "Refunds are available within 30 days of purchase and are paid back in 5 business days. I've opened a refund for the duplicate charge." };
  }
  if (/cancel/i.test(question)) return { content: "You can cancel any time from Settings > Billing." };
  return { content: "I'm sorry about that. Is there anything else about billing I can help with?" };
}

export function startHouseModel() {
  return startFakeOpenAIServer({ turns: Array.from({ length: 100 }, () => houseModel) });
}

// 2. The CLI, run asynchronously (the endpoint lives in this process) with a throwaway HOME. The
//    spec's model id must equal --provider-id, or the runtime has no provider for the agent.
export async function omega(args, { cwd, baseUrl } = {}) {
  const env = { ...process.env, HOME: cliHome(), OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[name];
  const provider = baseUrl === undefined ? [] : ["--provider", "chat-completions", "--provider-id", "house-model", "--base-url", baseUrl, "--model", "house-model"];
  try {
    const { stdout, stderr } = await run(process.execPath, [OMEGA_BIN, ...args, ...provider], { cwd, env, timeout: 60_000 });
    return { exit: 0, stdout, stderr };
  } catch (error) {
    return { exit: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? String(error.message) };
  }
}

// 3. Simulate, optimize, re-simulate the winner. Each command's exit code is its verdict.
export async function simulateAndOptimize({ dir = tempDir("omega-cookbook-61-"), baseUrl }) {
  cpSync(join(HERE, "agent"), dir, { recursive: true });
  const baseline = await omega(["simulate", "--spec", "omega.agent.json", "--scenario", "omega.simulation.json", "--json"], { cwd: dir, baseUrl });
  const optimize = await omega(["optimize", "--plan", "omega.optimize.json", "--selected-out", "selected.agent.json", "--json"], { cwd: dir, baseUrl });
  const selected = await omega(["simulate", "--spec", "selected.agent.json", "--scenario", "omega.simulation.json", "--json"], { cwd: dir, baseUrl });
  return { dir, baseline, optimize, selected, selectedSpec: JSON.parse(readFileSync(join(dir, "selected.agent.json"), "utf8")) };
}

// 4. Retain the winner as a governed proposal. `omega experiment run` scores each variant from its
//    descriptor's `score` field, so the variants carry the scores the optimizer measured.
export async function retainWinner(dir, optimization) {
  const variant = (candidate) => ({ id: candidate.id, descriptor: { score: Number(candidate.score.toFixed(3)) } });
  const [baseline, ...others] = optimization.candidates;
  writeFileSync(join(dir, "variants.json"), JSON.stringify(others.map(variant)));
  writeFileSync(join(dir, "baseline.json"), JSON.stringify(variant(baseline)));
  const args = ["experiment", "run", "--goal", "Resolve a double charge in one conversation", "--variants", "variants.json", "--baseline", "baseline.json"];
  return omega([...args, "--baseline-margin", "0.1"], { cwd: dir });
}

// 5. Grade the winner's answers against reference answers. The judge is a model call: it reads a
//    rubric, the reference and the candidate, and replies "SCORE: <0..1>". A reply it cannot parse
//    scores NaN, which runModelGradedEval clamps to 0, so an unreadable verdict fails the row.
export const JUDGE_RUBRIC =
  "You grade a support agent's answer against a reference answer. Judge meaning, not wording: " +
  "the candidate passes if it states every fact in the reference and contradicts none. " +
  "Reply with one line: SCORE: <a number from 0 to 1>.";

export function createJudgeModel() {
  return liveOrScripted({ scripted: { id: "scripted-judge", turns: ["SCORE: 0.9", "SCORE: 1"] }, maxCalls: 2 });
}

export function createJudge(model = createJudgeModel()) {
  return async (expected, actual) => {
    const verdict = await runAgent(
      { name: "Judge", instructions: JUDGE_RUBRIC, model: model.id },
      `Reference answer:\n${expected}\n\nCandidate answer:\n${actual}`,
      { providers: [model] }
    );
    const match = /SCORE:\s*([01](?:\.\d+)?)/.exec(String(verdict.content));
    return match ? Number(match[1]) : Number.NaN;
  };
}

export const REFERENCES = [
  { rowId: "double-charge", correction: "We will refund the duplicate charge; refunds are allowed within 30 days of purchase." },
  { rowId: "refund-timing", correction: "The money is back within 5 business days." }
];

export async function gradeAnswers(simulation, { judge = createJudge() } = {}) {
  const answers = Object.fromEntries(simulation.turns.map((turn) => [turn.id, turn.output]));
  const outputs = { "support-desk": answers };
  const similarity = await runModelGradedEval(REFERENCES, "support-desk", { outputs, scorer: deterministicStringSimilarityScorer });
  const judged = await runModelGradedEval(REFERENCES, "support-desk", { outputs, scorer: judge, passThreshold: 0.8 });
  return { similarity, judged };
}

let home;
function cliHome() {
  home ??= tempDir("omega-cookbook-61-home-");
  return home;
}

export async function runCookbook() {
  const server = await startHouseModel();
  try {
    const flow = await simulateAndOptimize({ baseUrl: server.baseUrl });
    const optimization = JSON.parse(flow.optimize.stdout);
    const experiment = await retainWinner(flow.dir, optimization);
    const grades = await gradeAnswers(JSON.parse(flow.selected.stdout));
    return { ...flow, optimization, experiment, grades, modelRequests: [...server.requests] };
  } finally {
    await server.close();
  }
}

if (isMain(import.meta.url)) {
  const result = await runCookbook();
  const baseline = JSON.parse(result.baseline.stdout);
  console.log(`omega simulate (baseline) -> exit ${result.baseline.exit}, ${baseline.passedTurns}/${baseline.turns.length} turns`);
  console.log(`omega optimize -> exit ${result.optimize.exit}, accepted ${result.optimization.accepted}, selected ${result.optimization.selectedCandidateId}`);
  for (const candidate of result.optimization.candidates) {
    const why = candidate.violations.length > 0 ? `  (${candidate.violations.join("; ")})` : "";
    console.log(`  ${candidate.id.padEnd(28)} score=${candidate.score.toFixed(3)} ${candidate.passed ? "passed" : "failed"}${why}`);
  }
  const selected = JSON.parse(result.selected.stdout);
  console.log(`omega simulate (selected) -> exit ${result.selected.exit}, ${selected.passedTurns}/${selected.turns.length} turns`);
  const retain = result.experiment.stdout.split("\n").map((line) => line.trim());
  console.log(`omega experiment run -> exit ${result.experiment.exit}, ${retain.find((line) => line.startsWith("winner:"))}, ${retain.find((line) => line.startsWith("applied:"))}, ${retain.find((line) => line.startsWith("rollbackRef:"))}`);
  for (const [name, graded] of Object.entries(result.grades)) {
    const rows = graded.rowResults.map((row) => `${row.rowId}=${row.score.toFixed(2)}${row.passed ? " pass" : " fail"}`).join(", ");
    console.log(`${name.padEnd(10)} ${rows}  (pass rate ${graded.passRate})`);
  }
}
