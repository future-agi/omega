// ROLE-MANDATE CANDIDATE LOOP — generate JSON and score a selected benchmark task.
//
// The model receives the current role mandates, a goal, and retrieved project text.
// The evaluator writes candidate JSON to society-roles.json, launches Terminal-Bench,
// and reads a task reward from the newest job directory. The function-string API
// selects candidates by that score; its metadata fields are plain records.
// The final JSON is written back and a git commit is attempted.
// This loop does not establish transfer to other tasks or general task performance.
//
// Usage: node examples/rsi/society-improve.mjs <task> [maxGenerations]
// Use a disposable checkout and run one at a time; evaluations call a model-backed
// benchmark and can change repository files and git state.

import { recursivelySelfImprove, ChatCompletionsCompatibleProvider, hashSource } from "../../packages/core/dist/index.js";
import { recallKnowledge } from "../knowledge/knowledge-recall.mjs";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = process.env.OMEGA_REPO_ROOT ?? fileURLToPath(new URL("../..", import.meta.url));
const ROLES_FILE = `${ROOT}/examples/terminal-bench/society-roles.json`;
const ENV_FILE = process.env.OMEGA_ENV_FILE;
if (!ENV_FILE) throw new Error("OMEGA_ENV_FILE is required for the RSI OpenAI credentials file.");
const task = process.argv[2] || "password-recovery";
const maxGenerations = Math.max(1, Number(process.argv[3] || "2"));

const apiKey = (readFileSync(ENV_FILE, "utf8").match(/^OPENAI_API_KEY=(.*)$/m)?.[1] ?? "").trim().replace(/^["']|["']$/g, "");
if (!apiKey) { console.error("FATAL: no OPENAI key in", ENV_FILE); process.exit(2); }
const baseUrl = process.env.OPENAI_BASE_URL ?? process.env.OMEGA_MODEL_BASE_URL ?? "https://api.openai.com/v1";
const codegenModel = new ChatCompletionsCompatibleProvider({ id: "rsi-codegen", model: process.env.OMEGA_MODEL ?? "gpt-5.5", baseUrl, apiKey });

// Use these seed mandates if the role-mandate file cannot be read.
const SEED = {
  lead: { name: "Lead", capabilities: "plan, decompose, coordinate, integrate", mandate: "You are the Lead. Break the task into the right pieces, keep the team on the EXACT required deliverable, integrate the parts." },
  engineer: { name: "Engineer", capabilities: "implement and run code/commands", mandate: "You are an Engineer. Implement the deliverable by writing and RUNNING real code/commands on the shared container until it works." },
  reviewer: { name: "Reviewer", capabilities: "independent verification by ground-truth execution", mandate: "You are an INDEPENDENT Reviewer. Do NOT trust prior work. PREFER GROUND-TRUTH EXECUTION: actually USE the deliverable against reality (run it, decrypt WITH the recovered password, run the tests) rather than re-deriving the answer the same way. End with SOCIETY_VERDICT: PASS or FAIL." }
};
function readSource() { try { return readFileSync(ROLES_FILE, "utf8"); } catch { return JSON.stringify(SEED, null, 2); } }
function writeSource(s) { writeFileSync(ROLES_FILE, s); }

function readNewestReward(taskName) {
  try {
    const dirs = execSync(`ls -dt ${ROOT}/jobs/*/ 2>/dev/null | head -1`, { encoding: "utf8" }).trim();
    const job = dirs.replace(/\/$/, "");
    const tdir = execSync(`ls -d ${job}/${taskName}__* 2>/dev/null | head -1`, { encoding: "utf8" }).trim();
    const r = JSON.parse(readFileSync(`${tdir}/result.json`, "utf8"));
    const v = r?.verifier_result?.rewards?.reward;
    return typeof v === "number" ? v : 0;
  } catch { return 0; }
}

const MISSION = (() => { try { return readFileSync(ROLES_FILE.replace("society-roles.json", "mission-context.md"), "utf8").trim(); } catch { return "Omega: a multi-agent framework; request concrete changes and check their outputs; no shortcuts."; } })();
const goal = `${MISSION}\n\nEvolve these society role MANDATES (JSON {roleId:{name,capabilities,mandate}}) so the Terminal-Bench task "${task}" PASSES (reward 1.0). Known failure mode to defeat: a same-model reviewer co-signs the implementer's WRONG answer because it RE-DERIVES the answer the same way (correlated error). Strengthen the mandates — especially the reviewer's — so the team produces a correct deliverable AND verifies it by GROUND-TRUTH EXECUTION (use the deliverable against reality), not re-derivation. MISSION ALIGNMENT: evolve mandates toward DURABLE, GENERAL working principles (situated awareness, build/reuse tools, ground-truth verification, no shortcuts) that transfer across tasks — NOT one-off instructions that overfit this single task. You may add/refine roles. Keep mandates concise and concrete.`;

const codegen = {
  improve: async (currentSource, goalText, priorFailures) => {
    // Retrieve matching project text and include it in the candidate-generation prompt.
    // Retrieval failure falls back to an empty string.
    let knowledge = "";
    try { knowledge = await recallKnowledge(`${goalText}\nTerminal-Bench task: ${task}\nsociety roles, mandates, growth, verification, mission`, { limit: 5, minScore: 2, maxChars: 3000 }); } catch { knowledge = ""; }
    if (knowledge) console.log(`[rsi] recalled ${knowledge.length} chars of project knowledge for codegen`);
    const prompt = [
      goalText,
      knowledge,
      `Current role mandates (JSON):\n${currentSource}`,
      priorFailures.length ? `What did NOT work before:\n${priorFailures.map((f) => `- ${f.phase}: ${f.reason}`).join("\n")}` : "",
      `Output ONLY the improved JSON object (same shape), nothing before or after it.`
    ].filter(Boolean).join("\n\n");
    const resp = await codegenModel.generate({ messages: [{ role: "user", content: prompt }] });
    const txt = typeof resp?.content === "string" ? resp.content : JSON.stringify(resp?.content ?? "");
    const json = (/\{[\s\S]*\}/.exec(txt) || ["{}"])[0];
    JSON.parse(json); // validate (a parse error throws out of recursivelySelfImprove and ends the run)
    console.log(`[rsi] codegen proposed new mandates (${json.length} chars)`);
    return { source: json };
  }
};

const evaluator = {
  evaluate: async (source) => {
    writeSource(source); // the bridge reads ROLES_FILE; write the candidate before the run
    console.log(`[rsi] EVALUATE: running TB task "${task}" with the candidate mandates (real run, be patient)...`);
    const dockerHost = process.env.DOCKER_HOST ? `DOCKER_HOST=${JSON.stringify(process.env.DOCKER_HOST)} ` : "";
    const cmd = `cd ${ROOT} && ${dockerHost}TB_BACKEND=openai TB_MODEL=gpt-5.5 OMEGA_TB_OPENAI_KEY_FILE=${ENV_FILE} OMEGA_TB_RESPONSES_API=0 TB_AGENT_TIMEOUT_MULT=6 OMEGA_TB_BRIDGE_TIMEOUT_SEC=4800 OMEGA_TB_CODE_WORKER_ATTEMPT_TIMEOUT_MS=1500000 OMEGA_TB_SOCIETY=1 OMEGA_TB_GUARD_NO_PRUNE=1 OMEGA_TB_ADVERSARIAL_VERIFY=1 OMEGA_TB_DEEP_CONTEXT=1 OMEGA_TB_CURIOSITY=1 OMEGA_TB_TOOL_SKILL=1 bash examples/terminal-bench/run-tb2.sh -n 1 -i "${task}" >/tmp/rsi-eval.log 2>&1`;
    try { execSync(cmd, { stdio: "ignore", timeout: 75 * 60 * 1000 }); } catch { /* harbor exit code ignored; we read the reward */ }
    const reward = readNewestReward(task);
    console.log(`[rsi] EVALUATE result: ${task} reward=${reward}`);
    return { passes: reward >= 1, fitness: reward };
  }
};

const consciousness = { memory: [`society-rsi born for ${task}`], learnings: [], identity: { role: "society-rsi-supervisor", task }, generation: 0 };

console.log(`[rsi] === ROLE-MANDATE CANDIDATE LOOP for "${task}" | maxGenerations=${maxGenerations} ===`);
const result = await recursivelySelfImprove(
  { codegen, evaluator, artifact: { readSource, writeSource }, consciousness, goal, priorFailures: [] },
  // Stop before code generation when the initial evaluation reports passes=true.
  // Here passes means recorded reward >= 1; this option avoids another candidate attempt.
  { maxGenerations, budget: maxGenerations, stopWhenInitialPasses: true }
);

writeSource(result.finalSource); // ensure the file holds the best adopted mandates
console.log(`\n[rsi] === DONE: stopped=${result.stoppedReason} finalFitness=${result.finalFitness} ===`);
console.log(`[rsi] lineage (generation:fitness):`);
for (const l of result.lineage) console.log(`   gen ${l.generation}: fitness=${l.fitness} sha=${l.sourceHash.slice(0, 10)}`);
console.log(`[rsi] final metadata generation: ${result.finalConsciousness.generation}`);
// Attempt to record the selected role-mandate file in git; commit success is not checked.
try {
  execSync(`cd ${ROOT} && git add examples/terminal-bench/society-roles.json && git commit -q -m "rsi(society): evolve role mandates for ${task} → fitness ${result.finalFitness} (gen ${result.finalConsciousness.generation})" || true`, { stdio: "inherit" });
  console.log(`[rsi] role-mandate commit command completed; commit success is not checked.`);
} catch { /* commit best-effort */ }
console.log(`[rsi] The bridge attempts to load role entries from society-roles.json; only object entries with a mandate string longer than 10 characters are overlaid.`);
