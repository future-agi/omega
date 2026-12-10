// CODE-WORKER CANDIDATE LOOP — edit source in a separate git worktree and run tests.
//
// The worker receives a goal and package name. The evaluator scores its working tree:
// score 1 requires changed regular files and an exit-0 package test command; otherwise 0.
// That score does not independently establish that the requested goal was met.
// mergeBackForgedCode runs verification in a second worktree before copying files
// into the target checkout. JSON metadata and result-file writes are attempted below.
// These are mechanisms, not evidence of successful framework changes or recovery.
//
// Usage: node examples/rsi/self-develop.mjs "<goal>" <core|cli|bench> [maxGenerations]
// Use a disposable checkout: the script creates worktrees and can copy files back.

import { recursivelySelfImprove, mergeBackForgedCode } from "../../packages/core/dist/index.js";
import { codeWorkerCommand } from "../../packages/cli/dist/code-worker-command.js";
import { execSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REPO = process.env.OMEGA_REPO_ROOT ?? fileURLToPath(new URL("../..", import.meta.url));
const ENV_FILE = process.env.OMEGA_ENV_FILE;
if (!ENV_FILE) throw new Error("OMEGA_ENV_FILE is required for the RSI OpenAI credentials file.");
const goal = process.argv[2];
const pkg = process.argv[3] || "core";
const maxGenerations = Math.max(1, Number(process.argv[4] || "2"));
if (!goal) { console.error('usage: node self-develop.mjs "<goal>" <core|cli|bench> [maxGen]'); process.exit(2); }
const KEY = (readFileSync(ENV_FILE, "utf8").match(/^OPENAI_API_KEY=(.*)$/m)?.[1] ?? "").trim().replace(/^["']|["']$/g, "");
if (!KEY) { console.error("FATAL: no OPENAI key"); process.exit(2); }

const id = `selfdev-${pkg}-${process.pid}`;
const WT = `/tmp/omega-${id}`;

// NODE PATH CONFIGURATION: prepend a configured directory to PATH.
// The script does not inspect or verify the Node version at that location.
// Package tests run through bash with this PATH prefix.
// Symlink creation below is best-effort; errors are ignored.
// NODE_BIN is the configured directory, not an attested runtime version.
const NODE_BIN = "/opt/homebrew/bin";
const PATHFIX = `export PATH="${NODE_BIN}:$PATH";`;
process.env.PATH = `${NODE_BIN}:${process.env.PATH}`;

// ── ISOLATION: detached worktree off the CURRENT HEAD (explicit HEAD avoids the stale-base worktree hazard) ──
const HEAD = execSync(`git -C ${REPO} rev-parse HEAD`, { encoding: "utf8" }).trim();
try { execSync(`git -C ${REPO} worktree remove --force ${WT}`, { stdio: "ignore" }); } catch {}
execSync(`git -C ${REPO} worktree add --detach ${WT} ${HEAD}`, { stdio: "inherit" });
// Attempt to symlink dependency directories into the new worktree.
// Symlink errors are ignored; dependency resolution is not established here.
try { execSync(`ln -sfn ${REPO}/node_modules ${WT}/node_modules`, { stdio: "ignore" }); } catch {}
for (const p of ["core", "cli", "bench"]) { try { if (existsSync(`${REPO}/packages/${p}/node_modules`)) execSync(`ln -sfn ${REPO}/packages/${p}/node_modules ${WT}/packages/${p}/node_modules`, { stdio: "ignore" }); } catch {} }
// Attempt to point node_modules/.bin/node at the configured executable.
// This changes a path in the target checkout and ignores command errors.
// No runtime-version or complete process-resolution guarantee is made.
try { execSync(`ln -sfn ${NODE_BIN}/node ${REPO}/node_modules/.bin/node`, { stdio: "ignore" }); } catch {}
console.log(`[selfdev] worktree created at ${WT} off ${HEAD.slice(0,10)}; dependency and node symlinks attempted using ${NODE_BIN}`);

const runInWT = (cmd) => { try { return { ok: true, out: execFileSync("bash", ["-lc", `${PATHFIX} ${cmd}`], { cwd: WT, encoding: "utf8", timeout: 1_800_000 }) }; } catch (e) { return { ok: false, out: `${e.stdout || ""}${e.stderr || ""}`.slice(-4000) }; } };
const isWtFile = (p) => { try { return statSync(`${WT}/${p}`).isFile(); } catch { return false; } };
// changed = git-status paths that are REGULAR FILES (skip directories + the node_modules symlink, which
// would EISDIR on read). Handles rename "old -> new" by taking the post-arrow path.
const changedFiles = () => execSync(`git -C ${WT} status --porcelain`, { encoding: "utf8" })
  .split("\n").filter(Boolean)
  .map((l) => { const p = l.slice(3).trim(); return p.includes(" -> ") ? p.split(" -> ")[1] : p; })
  .filter((p) => p && !p.startsWith("node_modules") && !p.includes("/node_modules") && isWtFile(p));
const snapshot = () => JSON.stringify(changedFiles().map((p) => ({ path: p, content: readFileSync(`${WT}/${p}`, "utf8") })));
const applyManifest = (manifest) => { try { for (const f of JSON.parse(manifest)) writeFileSync(`${WT}/${f.path}`, f.content); } catch {} };

// The test command exit status supplies the suite-green flag used by the evaluator.
// It is not a passing-test ratio or an independent check of the requested goal.
// `set -o pipefail` is LOAD-BEARING: without it the pipeline exit code is `tail`'s (always 0), so a RED
// suite would report green — fail-OPEN fitness. With pipefail the pipe surfaces vitest's real non-zero exit.
const suiteGreen = () => runInWT(`set -o pipefail; pnpm --filter @omega/${pkg} test 2>&1 | tail -6`).ok;

const codegen = { improve: async (_src, goalText, priorFailures) => {
  const task = [
    goalText,
    `You are editing the Omega framework source under this sandbox root (a git worktree). Implement the change AND add or extend a vitest test that proves it. Run \`pnpm --filter @omega/${pkg} test\` until GREEN. Your LAST output line must be the OMEGA_TB_VERIFICATION proof block with the test command you actually ran.`,
    priorFailures?.length ? `Do NOT repeat these rejected attempts:\n${priorFailures.map((f) => `- ${f.phase}: ${f.reason}`).join("\n")}` : ""
  ].filter(Boolean).join("\n\n");
  const runJson = `/tmp/${id}-gen.json`;
  const exit = await codeWorkerCommand(
    ["chat", "--task", task, "--sandbox-root", WT, "--provider", "openai", "--model", "gpt-5.5", "--api-key-env", "OMEGA_KEY", "--max-turns", "24", "--out", runJson, "--json"],
    { env: { ...process.env, OMEGA_KEY: KEY }, cwd: WT }
  );
  let content = "";
  try { content = String(JSON.parse(readFileSync(runJson, "utf8")).content ?? ""); } catch {}
  console.log(`[selfdev] code-worker exit=${exit}; changed ${changedFiles().length} files; proof=${content.includes("OMEGA_TB_VERIFICATION")}`);
  return { source: snapshot() };
}};

// Binary score: 1 for a nonempty changed-file set with an exit-0 package test command,
// otherwise 0. This does not check whether the requested goal was implemented.
const evaluator = { evaluate: async (manifest) => {
  applyManifest(manifest);
  const green = suiteGreen();
  const changes = changedFiles().length;
  const fitness = (changes > 0 && green) ? 1 : 0; // binary changed-files/test-exit score
  console.log(`[selfdev]   eval: suiteGreen=${green} changedFiles=${changes} -> fitness=${fitness}`);
  return { passes: green, fitness };
}};

// Load JSON metadata if present, increment its generation and set goal/package fields.
// A read or parse failure falls back to a new record. Writes below are best-effort.
const STATE_DIR = process.env.OMEGA_SELFDEV_STATE || `${REPO}/examples/rsi/state`;
const CONSC_FILE = `${STATE_DIR}/consciousness.json`;
try { mkdirSync(STATE_DIR, { recursive: true }); } catch {}
const consciousness = (() => {
  try { const c = JSON.parse(readFileSync(CONSC_FILE, "utf8")); c.generation = (c.generation ?? 0) + 1; c.identity = { ...c.identity, goal, pkg }; return c; } catch {}
  return { memory: [`self-develop born: ${goal}`], learnings: [], identity: { role: "self-developer", goal, pkg }, generation: 0 };
})();
console.log(`[selfdev] metadata gen=${consciousness.generation} memories=${consciousness.memory.length} recorded notes=${consciousness.learnings.length}`);
const baselineGreen = suiteGreen();
console.log(`[selfdev] baseline @omega/${pkg} suiteGreen=${baselineGreen} (initial fitness set to 0)`);

const result = await recursivelySelfImprove(
  { codegen, evaluator, artifact: { readSource: snapshot, writeSource: applyManifest }, consciousness, goal, priorEvaluation: { passes: baselineGreen, fitness: 0 } },
  { maxGenerations, budget: maxGenerations, stopWhenInitialPasses: false }
);
console.log(`[selfdev] candidate loop stopped=${result.stoppedReason} finalFitness=${result.finalFitness.toFixed(3)} (initial fitness set to 0)`);

// ADOPT: request verification in a second worktree, then copy reported files on success.
//
// The custom environment below creates another detached worktree.
// It attempts to symlink dependencies instead of copying the working directory.
// The implementation does not measure a checkout-size or dependency-resolution result.
// It uses the same HEAD and shares dependency directories with the target checkout.
// Verification runs there, but this is not a security-isolated environment.
// File promotion is sequential; a later failure can leave earlier copies in place.
function worktreeMergeBackEnv() {
  return {
    prepareWorkspace(artifactId) {
      const ws = `/tmp/omega-mb-${artifactId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      try { execSync(`git -C ${REPO} worktree remove --force ${ws}`, { stdio: "ignore" }); } catch {}
      execSync(`git -C ${REPO} worktree add --detach ${ws} ${HEAD}`, { stdio: "ignore" });
      try { execSync(`ln -sfn ${REPO}/node_modules ${ws}/node_modules`, { stdio: "ignore" }); } catch {}
      for (const p of ["core", "cli", "bench"]) { try { if (existsSync(`${REPO}/packages/${p}/node_modules`)) execSync(`ln -sfn ${REPO}/packages/${p}/node_modules ${ws}/packages/${p}/node_modules`, { stdio: "ignore" }); } catch {} }
      return ws;
    },
    writeFile(ws, path, content) { const dest = `${ws}/${path}`; execSync(`mkdir -p "$(dirname "${dest}")"`, { stdio: "ignore" }); writeFileSync(dest, content); },
    run(ws, command) { try { return { ok: true, output: String(execFileSync("bash", ["-lc", `${PATHFIX} ${command}`], { cwd: ws, timeout: 1_800_000, encoding: "utf8" })).slice(-8000) }; } catch (e) { return { ok: false, output: `${e.stdout || ""}${e.stderr || ""}`.slice(-8000) || (e.message ?? "verify failed") }; } },
    promote(ws, files) { const written = []; for (const f of files) { const dest = `${REPO}/${f.path}`; execSync(`mkdir -p "$(dirname "${dest}")"`, { stdio: "ignore" }); execSync(`cp "${ws}/${f.path}" "${dest}"`, { stdio: "ignore" }); written.push(dest); } return written; },
    cleanup(ws) { try { execSync(`git -C ${REPO} worktree remove --force ${ws}`, { stdio: "ignore" }); } catch {} }
  };
}

let merged = false, mergedFiles = [], mergeReason = "no candidate";
if (result.finalFitness > 0 && changedFiles().length > 0 && result.stoppedReason !== "no_improvement") {
  const files = changedFiles().map((p) => ({ path: p, content: readFileSync(`${WT}/${p}`, "utf8") }));
  const mb = await mergeBackForgedCode(
    { id, sourceTeamId: "self-developer", goalId: goal, files, verifyCommand: `pnpm --filter @omega/${pkg} test`, claimedFitness: result.finalFitness },
    worktreeMergeBackEnv(), { requireVerifyCommand: true }
  );
  merged = mb.merged; mergeReason = mb.reason;
  if (mb.merged) mergedFiles = files.map((f) => f.path);
  console.log(`[selfdev] MERGE-BACK merged=${mb.merged} verifyPassed=${mb.verifyPassed} reason="${mb.reason}" files=${mb.filesWritten.length}`);
} else {
  await result.rollback();
  mergeReason = result.stoppedReason === "no_improvement" ? "no improvement" : "no verified change";
  console.log("[selfdev] merge-back not attempted — rollback requested");
}
try { execSync(`git -C ${REPO} worktree remove --force ${WT}`, { stdio: "ignore" }); } catch {}

// Append outcome strings to metadata and attempt to write the JSON record.
if (merged) consciousness.learnings.push(`gen${consciousness.generation}: merged ${mergedFiles.length} file(s) for "${goal.slice(0,80)}" (fitness ${result.finalFitness.toFixed(2)})`);
consciousness.memory.push(`gen${consciousness.generation} [${pkg}] merged=${merged} fitness=${result.finalFitness.toFixed(2)} :: ${mergeReason}`);
if (consciousness.memory.length > 200) consciousness.memory = consciousness.memory.slice(-200);
try { writeFileSync(CONSC_FILE, JSON.stringify(consciousness, null, 2)); } catch {}

// ── Structured result for the bootstrap orchestrator (it reads this to ledger/lineage + decide rebuild) ──
const RESULT_PATH = process.env.OMEGA_SELFDEV_RESULT || `/tmp/${id}-result.json`;
try { writeFileSync(RESULT_PATH, JSON.stringify({ merged, files: mergedFiles, fitness: result.finalFitness, stoppedReason: result.stoppedReason, reason: mergeReason, goal, pkg, generation: consciousness.generation, head: HEAD }, null, 2)); } catch {}
console.log(`[selfdev] DONE reported merged=${merged}; inspect target-checkout changes before committing.`);
