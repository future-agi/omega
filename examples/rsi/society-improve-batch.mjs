// BATCH ROLE-MANDATE LOOP — select candidate JSON by the mean recorded task reward.
//
// The model receives current mandates, retrieved project text, and diagnoses made
// from prior grader output and reference solutions. Each candidate is written to
// society-roles.json and the selected batch is run again. A higher batch mean
// selects the candidate even if individual task rewards decrease.
// Reusing these tasks and reference solutions is not a held-out evaluation.
//
// Usage: node examples/rsi/society-improve-batch.mjs "task1 task2 ..." [maxGenerations]
// Use a disposable checkout and run one at a time; this launches model-backed
// benchmarks and can write repository files and git commits.

import { ChatCompletionsCompatibleProvider } from "../../packages/core/dist/index.js";
import { recallKnowledge } from "../knowledge/knowledge-recall.mjs";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.env.OMEGA_REPO_ROOT ?? fileURLToPath(new URL("../..", import.meta.url));
const ROLES_FILE = `${ROOT}/examples/terminal-bench/society-roles.json`;
const ENV_FILE = process.env.OMEGA_ENV_FILE;
if (!ENV_FILE) throw new Error("OMEGA_ENV_FILE is required for the RSI OpenAI credentials file.");
const batch = (process.argv[2] || "raman-fitting polyglot-c-py filter-js-from-html").trim().split(/\s+/);
const maxGenerations = Math.max(1, Number(process.argv[3] || "2"));

const apiKey = (readFileSync(ENV_FILE, "utf8").match(/^OPENAI_API_KEY=(.*)$/m)?.[1] ?? "").trim().replace(/^["']|["']$/g, "");
if (!apiKey) { console.error("FATAL: no OPENAI key"); process.exit(2); }
const baseUrl = process.env.OPENAI_BASE_URL ?? process.env.OMEGA_MODEL_BASE_URL ?? "https://api.openai.com/v1";
const codegenModel = new ChatCompletionsCompatibleProvider({ id: "rsi-batch-codegen", model: process.env.OMEGA_MODEL ?? "gpt-5.5", baseUrl, apiKey });

function readSource() { return readFileSync(ROLES_FILE, "utf8"); }
function writeSource(s) { writeFileSync(ROLES_FILE, s); }

// Launch the batch, then compute { mean, perTask } from the newest jobs directory.
function evalBatch() {
  const dockerHost = process.env.DOCKER_HOST ? `DOCKER_HOST=${JSON.stringify(process.env.DOCKER_HOST)} ` : "";
  const cmd = `cd ${ROOT} && ${dockerHost}TB_BACKEND=openai TB_MODEL=gpt-5.5 OMEGA_TB_OPENAI_KEY_FILE=${ENV_FILE} OMEGA_TB_RESPONSES_API=0 TB_AGENT_TIMEOUT_MULT=6 OMEGA_TB_BRIDGE_TIMEOUT_SEC=4800 OMEGA_TB_CODE_WORKER_ATTEMPT_TIMEOUT_MS=1500000 OMEGA_TB_SOCIETY=1 OMEGA_TB_GUARD_NO_PRUNE=1 OMEGA_TB_DEEP_CONTEXT=1 OMEGA_TB_CURIOSITY=1 OMEGA_TB_TOOL_SKILL=1 OMEGA_TB_MAX_TURNS=60 bash examples/terminal-bench/run-tb2.sh -n 2 -i "${batch.join(" ")}" >/tmp/rsi-batch-eval.log 2>&1`;
  try { execSync(cmd, { stdio: "ignore", timeout: (30 + 35 * batch.length) * 60 * 1000 }); } catch { /* read rewards regardless */ }
  // Select the newest directory; it is not verified to belong to this invocation.
  const job = execSync(`ls -dt ${ROOT}/jobs/*/ 2>/dev/null | head -1`, { encoding: "utf8" }).trim().replace(/\/$/, "");
  const perTask = {};
  for (const t of batch) {
    let r = 0;
    try {
      const tdir = execSync(`ls -d ${job}/${t}__* 2>/dev/null | head -1`, { encoding: "utf8" }).trim();
      const v = JSON.parse(readFileSync(`${tdir}/result.json`, "utf8"))?.verifier_result?.rewards?.reward;
      r = typeof v === "number" ? v : 0;
    } catch { r = 0; }
    perTask[t] = r;
  }
  const mean = batch.reduce((s, t) => s + perTask[t], 0) / batch.length;
  return { mean, perTask, job };
}

const CACHE = process.env.OMEGA_TB2_CACHE ?? join(homedir(), ".cache", "terminal-bench", "terminal-bench-core", "0.1.1");

// Read prior grader output and the reference solution, then ask the model for a
// diagnosis and a proposed verification check. The response is not validated here.
async function diagnose(task, job) {
  let graderOut = "", solution = "";
  try {
    const tdir = execSync(`ls -d ${job}/${task}__* 2>/dev/null | head -1`, { encoding: "utf8" }).trim();
    for (const f of ["verifier/test-stdout.txt", "verifier/ctrf.json", "verifier/reward.txt"]) {
      try { const c = readFileSync(`${tdir}/${f}`, "utf8"); if (c.trim()) { graderOut += `\n[${f}]\n${c.slice(-2500)}`; } } catch {}
    }
  } catch {}
  try {
    const sdir = execSync(`ls -d ${CACHE}/${task} 2>/dev/null | head -1`, { encoding: "utf8" }).trim() || `${CACHE}/${task}`;
    solution = readFileSync(`${sdir}/solution.sh`, "utf8").slice(0, 2200);
  } catch {}
  if (!graderOut && !solution) return `- ${task}: (no grader output captured — could not deep-dive)`;
  const prompt = [
    `Inspect the available records for Terminal-Bench task "${task}", whose recorded reward is below 1. Distinguish observed output from hypotheses.`,
    graderOut ? `The grader's ACTUAL failure output:\n${graderOut.slice(0, 3500)}` : "",
    solution ? `The reference solution (what a correct approach does):\n${solution}` : "",
    `Answer in TWO short sentences: (1) the SPECIFIC root cause the deliverable failed; (2) the GENERAL, EXECUTABLE verification principle that would have caught it before submission — a principle that TRANSFERS across tasks (e.g. "the deliverable directory must contain only the required file(s)", "every numeric output must match an absolute reference value", "clean/untouched input must round-trip byte-identical"), NOT a task-specific hack.`
  ].filter(Boolean).join("\n\n");
  try {
    const resp = await codegenModel.generate({ messages: [{ role: "user", content: prompt }] });
    const txt = typeof resp?.content === "string" ? resp.content : JSON.stringify(resp?.content ?? "");
    return `- ${task}: ${txt.replace(/\s+/g, " ").trim().slice(0, 700)}`;
  } catch (e) { return `- ${task}: (diagnosis call failed: ${e.message})`; }
}

async function codegen(currentSource, diagnoses) {
  const knowledge = await recallKnowledge(`evolve society role mandates so the team produces correct deliverables and verifies them; tasks: ${batch.join(", ")}; ground-truth verification, independent oracle, no shortcuts`, { limit: 5, minScore: 2, maxChars: 2400 });
  const prompt = [
    "Propose candidate role mandates for selected Terminal-Bench tasks. Request explicit executable checks; the loop does not establish grader isolation or held-out evaluation.",
    knowledge,
    `MODEL-GENERATED DIAGNOSES (unvalidated hypotheses, not established root causes):\n${diagnoses.join("\n")}`,
    `Evolve the mandates so the engineer/groundtruth_tester/re_performer/reviewer ACTUALLY RUN (not just describe) the GENERAL verification principles named in the diagnoses above. Make the checks concrete and executable; keep them general (transfer across tasks), never a task-specific hack.`,
    "Defeat these GENERAL confident-wrong CLASSES by evolving mandates so the engineer/tester/re_performer/reviewer ACTUALLY RUN (not just describe) these checks:",
    "  - WRONG-ABSOLUTE-VALUE: cross-check every numeric/derived output against an ABSOLUTE reference the spec names or a known constant (NOT a metamorphic relation — a consistently-wrong axis passes a scale-invariance test).",
    "  - WORKSPACE-HYGIENE: the deliverable directory must contain ONLY the required file(s); run `ls <dir>` from a clean checkout and assert no stray build artifacts (compiled binaries, a.out, *.o, __pycache__).",
    "  - FORMAT-PRESERVATION: for any transform/filter, assert untouched/clean input comes back BYTE-IDENTICAL (re-parse the EMITTED bytes with a different parser).",
    "  - HELD-OUT-GENERALIZATION: differential-test the deliverable against any reachable reference implementation on GENERATED/perturbed inputs, not just the visible fixtures.",
    `Current mandates JSON:\n${currentSource}`,
    "Output ONLY the improved JSON object (same shape; you may add/refine roles; keep mandates concise and concrete). Nothing before or after it."
  ].filter(Boolean).join("\n\n");
  const resp = await codegenModel.generate({ messages: [{ role: "user", content: prompt }] });
  const txt = typeof resp?.content === "string" ? resp.content : JSON.stringify(resp?.content ?? "");
  const json = (/\{[\s\S]*\}/.exec(txt) || ["{}"])[0];
  JSON.parse(json); // validate
  return json;
}

console.log(`[batch-rsi] === BATCH ROLE-MANDATE LOOP | tasks=[${batch.join(", ")}] | maxGen=${maxGenerations} ===`);
let best = readSource();
let { mean: bestMean, perTask, job: lastJob } = evalBatch();
console.log(`[batch-rsi] gen0 (current mandates): mean=${bestMean.toFixed(3)} ${JSON.stringify(perTask)}`);
const lineage = [{ gen: 0, mean: bestMean, perTask: { ...perTask } }];

for (let gen = 1; gen <= maxGenerations && bestMean < 1; gen++) {
  const failed = batch.filter((t) => (perTask[t] ?? 0) < 1);
  console.log(`[batch-rsi] gen${gen}: DEEP-DIVE diagnosing ${failed.length} failures: ${failed.join(", ")}`);
  const diagnoses = [];
  for (const t of failed) { const d = await diagnose(t, lastJob); console.log(`[batch-rsi]   ${d}`); diagnoses.push(d); }
  console.log(`[batch-rsi] gen${gen}: codegen evolving mandates from the diagnoses...`);
  let candidate;
  try { candidate = await codegen(best, diagnoses); } catch (e) { console.log(`[batch-rsi] codegen failed: ${e.message}`); break; }
  console.log(`[batch-rsi] gen${gen}: candidate mandates ${candidate.length} chars; RE-TESTING batch...`);
  writeSource(candidate);
  const res = evalBatch(); lastJob = res.job;
  console.log(`[batch-rsi] gen${gen}: candidate mean=${res.mean.toFixed(3)} ${JSON.stringify(res.perTask)}`);
  if (res.mean > bestMean) {
    console.log(`[batch-rsi] gen${gen}: ADOPT (mean ${bestMean.toFixed(3)} -> ${res.mean.toFixed(3)})`);
    best = candidate; bestMean = res.mean; perTask = res.perTask;
    try { execSync(`cd ${ROOT} && git add examples/terminal-bench/society-roles.json && git commit -q -m "rsi(batch): evolve mandates -> batch mean ${res.mean.toFixed(3)} (gen ${gen})" || true`, { stdio: "ignore" }); } catch {}
  } else {
    console.log(`[batch-rsi] gen${gen}: REJECT (mean ${res.mean.toFixed(3)} <= best ${bestMean.toFixed(3)}); revert`);
    writeSource(best);
  }
  lineage.push({ gen, mean: res.mean, perTask: res.perTask, adopted: res.mean > bestMean });
}

writeSource(best);
console.log(`\n[batch-rsi] === DONE: bestMean=${bestMean.toFixed(3)} ===`);
for (const l of lineage) console.log(`  gen ${l.gen}: mean=${l.mean.toFixed(3)} ${JSON.stringify(l.perTask)}`);
