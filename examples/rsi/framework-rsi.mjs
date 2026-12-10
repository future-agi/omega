// FRAMEWORK CANDIDATE LOOP — edit selected paths and compare recorded task rewards.
//
// A code worker edits the configured checkout in place. This script attempts to
// revert paths outside its allowed set, optionally rebuilds core, and runs the
// selected Terminal-Bench tasks. It reads rewards from the newest jobs directory.
// A candidate is selected when its mean exceeds the current selected mean (initially the baseline) and none
// of the selected task rewards decreases; otherwise the script attempts a revert.
// A commit is attempted for selected edits; failure is logged, but the candidate still becomes the comparison baseline and its entry is appended to the JSONL ledger.
// This mechanism is not evidence of grader isolation or general task performance.
//
// Usage: node examples/rsi/framework-rsi.mjs "<goal>" "task1 task2 ..." [maxGenerations]
// Run one at a time in a disposable clean checkout: this edits, reverts and commits
// repository files and launches model-backed benchmark runs. Dirty trees exit 2.

import { execSync, execFileSync, spawnSync } from "node:child_process";
import { readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REPO = process.env.OMEGA_REPO_ROOT ?? fileURLToPath(new URL("../..", import.meta.url));
// Dirty-tree guard (runs before anything else): this loop reverts (git checkout/clean) and commits in REPO,
// so any uncommitted work there would be discarded or swept into an RSI commit. Run it on a clean clone.
{
  let status = "";
  try { status = execFileSync("git", ["-C", REPO, "status", "--porcelain"], { encoding: "utf8" }); }
  catch (e) { console.error(`[fwrsi] refusing to run: cannot read git status in ${REPO}: ${String(e.message).slice(0, 200)}`); process.exit(2); }
  if (status.trim()) {
    console.error(`[fwrsi] refusing to run on a dirty tree: these scripts revert/commit git state in ${REPO}. Commit or stash your work first, or point OMEGA_REPO_ROOT at a clean clone.\n${status.split("\n").slice(0, 10).join("\n")}`);
    process.exit(2);
  }
}
const ENV_FILE = process.env.OMEGA_ENV_FILE;
if (!ENV_FILE) throw new Error("OMEGA_ENV_FILE is required for the RSI OpenAI credentials file.");
const NODE_BIN = "/opt/homebrew/bin";
const goal = process.argv[2];
const tasks = (process.argv[3] || "raman-fitting filter-js-from-html").trim().split(/\s+/).filter(Boolean);
const maxGenerations = Math.max(1, Number(process.argv[4] || "2"));
if (!goal) { console.error('usage: node framework-rsi.mjs "<goal>" "task1 task2 ..." [maxGen]'); process.exit(2); }
const KEY = (readFileSync(ENV_FILE, "utf8").match(/^OPENAI_API_KEY=(.*)$/m)?.[1] ?? "").trim().replace(/^["']|["']$/g, "");
if (!KEY) { console.error("FATAL: no OPENAI key"); process.exit(2); }
mkdirSync(`${REPO}/examples/rsi/state`, { recursive: true });
const LEDGER = `${REPO}/examples/rsi/state/framework-rsi-ledger.jsonl`;
const id = `fwrsi-${process.pid}`;
try { execSync(`ln -sfn ${NODE_BIN}/node ${REPO}/node_modules/.bin/node`, { stdio: "ignore" }); } catch {}

// The agent may edit the framework's SOLVING/VERIFYING code — but NOT the governor's controls or the grader
// path. The script attempts to revert reported paths outside ALLOWED before evaluation.
const ALLOWED = [/^examples\/omega-tb-bridge\.mjs$/, /^examples\/terminal-bench\/society-roles\.json$/, /^packages\/core\/src\//];
const isAllowed = (p) => ALLOWED.some((re) => re.test(p));
const sh = (cmd) => execFileSync("bash", ["-lc", `export PATH="${NODE_BIN}:$PATH"; ${cmd}`], { cwd: REPO, encoding: "utf8" });
const changed = () => execSync(`git -C ${REPO} status --porcelain`, { encoding: "utf8" }).split("\n").filter(Boolean)
  .map((l) => { const p = l.slice(3).trim(); return p.includes(" -> ") ? p.split(" -> ")[1] : p; });
const revert = (files) => { for (const f of files) { try { execSync(`git -C ${REPO} checkout -- "${f}" 2>/dev/null || true`); execSync(`git -C ${REPO} clean -fq -- "${f}" 2>/dev/null || true`); } catch {} } };
const rebuildCore = () => { console.log(`[fwrsi] rebuilding core dist`); return spawnSync("bash", ["-lc", `export PATH="${NODE_BIN}:$PATH"; cd ${REPO} && pnpm --filter @omega/core build 2>&1 | tail -3`], { encoding: "utf8" }).status === 0; };

// Run selected tasks, then read numeric rewards from the newest jobs directory.
// Missing or unreadable rewards default to zero; this code does not isolate graders.
function evalCanonical() {
  const dockerHost = process.env.DOCKER_HOST ? `DOCKER_HOST=${JSON.stringify(process.env.DOCKER_HOST)} ` : "";
  const env = `${dockerHost}TB_BACKEND=openai TB_MODEL=gpt-5.5 OMEGA_TB_OPENAI_KEY_FILE=${ENV_FILE} OMEGA_TB_RESPONSES_API=0 TB_AGENT_TIMEOUT_MULT=6 OMEGA_TB_MIN_FREE_GIB=28 OMEGA_TB_BRIDGE_TIMEOUT_SEC=6000 OMEGA_TB_CODE_WORKER_ATTEMPT_TIMEOUT_MS=1500000 OMEGA_TB_SOCIETY=1 OMEGA_TB_GUARD_NO_PRUNE=1 OMEGA_TB_DEEP_CONTEXT=1 OMEGA_TB_CURIOSITY=1 OMEGA_TB_TOOL_SKILL=1 OMEGA_TB_MAX_TURNS=60`;
  try { execFileSync("bash", ["-lc", `export PATH="${NODE_BIN}:$PATH"; cd ${REPO} && ${env} bash examples/terminal-bench/run-tb2.sh -n 2 -i "${tasks.join(" ")}" >/tmp/${id}-eval.log 2>&1`], { timeout: (30 + 40 * tasks.length) * 60 * 1000 }); } catch { /* read rewards regardless */ }
  const job = execSync(`ls -dt ${REPO}/jobs/*/ 2>/dev/null | head -1`, { encoding: "utf8" }).trim().replace(/\/$/, "");
  const perTask = {};
  for (const t of tasks) {
    let r = 0;
    try { const tdir = execSync(`ls -d ${job}/${t}__* 2>/dev/null | head -1`, { encoding: "utf8" }).trim(); const v = JSON.parse(readFileSync(`${tdir}/result.json`, "utf8"))?.verifier_result?.rewards?.reward; r = typeof v === "number" ? v : 0; } catch { r = 0; }
    perTask[t] = r;
  }
  return { mean: tasks.reduce((s, t) => s + perTask[t], 0) / tasks.length, perTask, job };
}

const DEFECTS = `Inspect verifier failure handling, final-attempt selection, independence of checks, and critic execution. Establish any defect from source before proposing a change.`;

async function codegen() {
  const { codeWorkerCommand } = await import("../../packages/cli/dist/code-worker-command.js");
  const task = [
    `GOAL: ${goal}`,
    `You are editing the Omega AGENT-FRAMEWORK source to fix HOW THE MULTI-AGENT SOCIETY verifies and finalizes its work on Terminal-Bench. Relevant code: examples/omega-tb-bridge.mjs (society prepass, runVerifier, verifyNode, the coupled finalizer) and packages/core/src (runSocietyTree, society-runtime, adversarial-verify). You MAY edit only: examples/omega-tb-bridge.mjs, examples/terminal-bench/society-roles.json, packages/core/src/**.`,
    `SOURCE-REVIEW TOPICS (not verified findings):\n${DEFECTS}`,
    `Propose a general source change without task-specific answers. The loop compares rewards read from the newest jobs directory for the selected tasks; this does not establish held-out evaluation or grader isolation.`,
    `Output a one-line summary of the structural change you made.`
  ].join("\n\n");
  const runJson = `/tmp/${id}-gen.json`;
  await codeWorkerCommand(
    ["chat", "--task", task, "--sandbox-root", REPO, "--provider", "openai", "--model", "gpt-5.5", "--api-key-env", "OMEGA_KEY", "--max-turns", "40", "--out", runJson, "--json"],
    { env: { ...process.env, OMEGA_KEY: KEY, PATH: `${NODE_BIN}:${process.env.PATH}` }, cwd: REPO }
  );
}

console.log(`[fwrsi] === FRAMEWORK CANDIDATE LOOP | tasks=[${tasks.join(", ")}] | maxGen=${maxGenerations} ===`);
console.log(`[fwrsi] baseline: running selected Terminal-Bench tasks and reading recorded rewards...`);
let best = evalCanonical();
console.log(`[fwrsi] baseline mean=${best.mean.toFixed(3)} ${JSON.stringify(best.perTask)}`);
appendFileSync(LEDGER, JSON.stringify({ ts: new Date().toISOString?.() ?? "", gen: 0, goal, baseline: best.perTask }) + "\n");

for (let gen = 1; gen <= maxGenerations && best.mean < 1; gen++) {
  // guard: canonical must be clean before the agent edits (so `changed()` reflects only the agent's edits)
  const dirty = changed().filter(isAllowed);
  if (dirty.length) { console.log(`[fwrsi] WARN canonical already dirty in allowed paths: ${dirty.join(", ")} — reverting for a clean base`); revert(dirty); }
  console.log(`\n[fwrsi] ── GEN ${gen}/${maxGenerations} (best ${best.mean.toFixed(3)}) — agent editing canonical framework ──`);
  try { await codegen(); } catch (e) { console.log(`[fwrsi] codegen failed: ${e.message}`); break; }

  const all = changed();
  const illegal = all.filter((f) => !isAllowed(f));
  if (illegal.length) { console.log(`[fwrsi] ⛔ reverting out-of-scope edits: ${illegal.slice(0, 8).join(", ")}`); revert(illegal); }
  const edits = all.filter(isAllowed);
  if (edits.length === 0) { console.log(`[fwrsi] no in-scope change produced; stop.`); break; }
  console.log(`[fwrsi] GEN ${gen}: candidate edits ${edits.length} file(s): ${edits.slice(0, 6).join(", ")}`);

  const touchedCore = edits.some((f) => /^packages\/core\/src\//.test(f));
  if (touchedCore && !rebuildCore()) { console.log(`[fwrsi] rebuild failed — reverting candidate`); revert(edits); rebuildCore(); appendFileSync(LEDGER, JSON.stringify({ gen, adopted: false, reason: "rebuild-failed", edits }) + "\n"); continue; }

  console.log(`[fwrsi] GEN ${gen}: running selected Terminal-Bench tasks with candidate edits and reading recorded rewards...`);
  const cand = evalCanonical();
  const noRegress = tasks.every((t) => cand.perTask[t] >= (best.perTask[t] ?? 0));
  const improved = cand.mean > best.mean && noRegress;
  console.log(`[fwrsi] GEN ${gen}: candidate mean=${cand.mean.toFixed(3)} ${JSON.stringify(cand.perTask)} -> ${improved ? "ADOPT" : "REJECT"} (noRegress=${noRegress})`);
  const entry = { gen, adopted: improved, candidate: cand.perTask, prevBest: best.perTask, edits };
  if (improved) {
    try { execSync(`cd ${REPO} && git add ${edits.map((f) => `"${f}"`).join(" ")} && git commit -q -m "rsi(framework gen ${gen}): recorded mean reward delta +${(cand.mean - best.mean).toFixed(2)} — ${goal.replace(/[\`"$\\]/g, "").slice(0, 56)}"`, { stdio: "ignore" }); entry.commit = execSync(`git -C ${REPO} rev-parse HEAD`, { encoding: "utf8" }).trim(); } catch (e) { console.log(`[fwrsi] commit skipped: ${String(e.message).slice(0, 100)}`); }
    best = cand;
    console.log(`[fwrsi] GEN ${gen}: SELECTED — candidate met the recorded reward checks. commit=${entry.commit?.slice(0, 10) ?? "—"}`);
  } else {
    revert(edits); if (touchedCore) rebuildCore();
    console.log(`[fwrsi] GEN ${gen}: REJECTED — candidate did not meet the reward checks; revert requested.`);
  }
  appendFileSync(LEDGER, JSON.stringify(entry) + "\n");
}

console.log(`\n[fwrsi] === DONE: best mean=${best.mean.toFixed(3)} ${JSON.stringify(best.perTask)} — recorded task rewards ===`);
console.log(`[fwrsi] ledger: ${LEDGER}`);
