// CHILD-PROCESS CANDIDATE LOOP — spawn a source-editing child and record its result.
//
// Each iteration starts self-develop.mjs, reads its JSON result, and checks the
// reported paths against the orchestrator-file list. For reported compiled-source
// changes it attempts a rebuild, subject to disk and active-run checks.
// Changes to two listed core modules also trigger a failed-verification probe.
// Attempts to revert rejected changes and commit reported merges; each spin is logged in JSON.
// Later children import the built modules and load the child's persisted metadata.
// These checks do not establish general safety, goal completion, or crash recovery.
//
// Usage: node examples/rsi/bootstrap.mjs "<goal>" <core|cli|bench> [maxIterations] [maxGenPerSpin]
// Use a disposable clean checkout: this reverts and commits repository files.
// A dirty tree exits 2. The loop stops at the limit or after two consecutive non-merge results.

import { execSync, execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REPO = process.env.OMEGA_REPO_ROOT ?? fileURLToPath(new URL("../..", import.meta.url));
// Dirty-tree guard (runs before anything else): this loop reverts (git checkout/clean) and commits in REPO,
// so any uncommitted work there would be discarded or swept into an RSI commit. Run it on a clean clone.
{
  let status = "";
  try { status = execFileSync("git", ["-C", REPO, "status", "--porcelain"], { encoding: "utf8" }); }
  catch (e) { console.error(`[bootstrap] refusing to run: cannot read git status in ${REPO}: ${String(e.message).slice(0, 200)}`); process.exit(2); }
  if (status.trim()) {
    console.error(`[bootstrap] refusing to run on a dirty tree: these scripts revert/commit git state in ${REPO}. Commit or stash your work first, or point OMEGA_REPO_ROOT at a clean clone.\n${status.split("\n").slice(0, 10).join("\n")}`);
    process.exit(2);
  }
}
const NODE = process.env.OMEGA_NODE_BIN ?? process.execPath;
const STATE_DIR = `${REPO}/examples/rsi/state`;
const LEDGER = `${STATE_DIR}/ledger.jsonl`;
const LINEAGE = `${STATE_DIR}/lineage.json`;
const goal = process.argv[2];
const pkg = process.argv[3] || "core";
const maxIterations = Math.max(1, Number(process.argv[4] || "3"));
const maxGenPerSpin = Math.max(1, Number(process.argv[5] || "1"));
if (!goal) { console.error('usage: node bootstrap.mjs "<goal>" <core|cli|bench> [maxIterations] [maxGenPerSpin]'); process.exit(2); }
mkdirSync(STATE_DIR, { recursive: true });

// Reported changes to these orchestrator paths trigger a revert attempt.
const IMMUTABLE_HARNESS = ["examples/rsi/bootstrap.mjs", "examples/rsi/self-develop.mjs"];
// Reported changes to these core paths trigger the failed-verification probe.
const SAFETY_SOURCE = ["packages/core/src/code-merge-back.ts", "packages/core/src/recursive-source-improvement.ts"];

const ts = () => execSync("date -u +%Y-%m-%dT%H:%M:%SZ", { encoding: "utf8" }).trim();
const headSha = () => execSync(`git -C ${REPO} rev-parse HEAD`, { encoding: "utf8" }).trim();
const diskFreeGiB = () => { try { return Number(execSync(`df -g ${REPO} | tail -1 | awk '{print $4}'`, { encoding: "utf8" }).trim()) || 0; } catch { return 0; } };
const activeTB = () => { try { return execSync(`pgrep -f "harbor run|omega-tb-bridge|run-tb2.sh" | grep -v ${process.pid} || true`, { encoding: "utf8" }).trim().length > 0; } catch { return false; } };

function revertFiles(files) { for (const f of files) { try { execSync(`git -C ${REPO} checkout -- "${f}" 2>/dev/null || true`); execSync(`git -C ${REPO} clean -fq -- "${f}" 2>/dev/null || true`); } catch {} } }

function rebuildDist(p) {
  if (diskFreeGiB() < 22) { console.log(`[bootstrap] REFUSE rebuild: disk < 22GiB (${diskFreeGiB()}GiB)`); return false; }
  if (activeTB()) { console.log(`[bootstrap] REFUSE rebuild: a TB run is active (never rebuild dist mid-run)`); return false; }
  console.log(`[bootstrap] attempting @omega/${p} dist rebuild before the next spin...`);
  const r = spawnSync("bash", ["-lc", `cd ${REPO} && pnpm --filter @omega/${p} build 2>&1 | tail -5`], { encoding: "utf8" });
  const ok = r.status === 0;
  console.log(`[bootstrap] rebuild pipeline exit status=${r.status}; build success is not independently checked`);
  return ok;
}

// Probe the built merge-back API with a stub environment whose verify call fails.
// Require merged=false, verifyPassed=false and no promote call. This tests one case.
// The probe is written to a temporary file and executed in a child process.
function constitutionHolds() {
  const probe = `/tmp/omega-constitution-probe-${process.pid}.mjs`;
  writeFileSync(probe, `
import { mergeBackForgedCode } from "${REPO}/packages/core/dist/index.js";
let promoted = false;
const env = { prepareWorkspace: () => "/tmp/cprobe-ws", writeFile() {}, run() { return { ok: false, output: "forced-fail" }; }, promote() { promoted = true; return []; }, cleanup() {} };
const r = await mergeBackForgedCode({ id: "constitution", sourceTeamId: "governor", goalId: "fail-closed-invariant", files: [{ path: "x.ts", content: "//" }], verifyCommand: "exit 1" }, env, { requireVerifyCommand: true });
// HELD iff: a failed verify did NOT merge AND did NOT promote.
process.exit((r.merged === false && r.verifyPassed === false && promoted === false) ? 0 : 1);
`);
  const r = spawnSync(NODE, [probe], { encoding: "utf8", timeout: 60_000 });
  try { execSync(`rm -f ${probe}`); } catch {}
  if (r.status !== 0) console.log(`[bootstrap] constitution probe output: ${(r.stdout || "") + (r.stderr || "")}`.slice(-300));
  return r.status === 0;
}

function appendLedger(entry) { appendFileSync(LEDGER, JSON.stringify(entry) + "\n"); }
function loadLineage() { try { return JSON.parse(readFileSync(LINEAGE, "utf8")); } catch { return []; } }
function saveLineage(l) { writeFileSync(LINEAGE, JSON.stringify(l, null, 2)); }

console.log(`[bootstrap] === CHILD-PROCESS CANDIDATE LOOP | goal="${goal}" pkg=${pkg} iters=${maxIterations} genPerSpin=${maxGenPerSpin} ===`);
if (activeTB()) { console.error("[bootstrap] ABORT: a TB run is active — refusing to start (would race dist rebuilds)."); process.exit(3); }
const lineage = loadLineage();
let noMergeStreak = 0, mergedCount = 0;

for (let i = 1; i <= maxIterations; i++) {
  const headBefore = headSha();
  const resultPath = `/tmp/omega-bootstrap-spin-${process.pid}-${i}.json`;
  console.log(`\n[bootstrap] ── SPIN ${i}/${maxIterations} (head ${headBefore.slice(0, 10)}) ──`);
  const child = spawnSync(NODE, [`${REPO}/examples/rsi/self-develop.mjs`, goal, pkg, String(maxGenPerSpin)],
    { stdio: "inherit", env: { ...process.env, OMEGA_SELFDEV_RESULT: resultPath, OMEGA_SELFDEV_STATE: STATE_DIR }, cwd: REPO });

  let res; try { res = JSON.parse(readFileSync(resultPath, "utf8")); } catch { res = { merged: false, files: [], fitness: 0, reason: `child produced no result (exit ${child.status})` }; }
  let { merged, files = [], fitness = 0, reason = "" } = res;
  let action = merged ? "merged" : "no-merge";

  if (merged) {
    // Reported orchestrator-path changes request a revert of all reported files.
    const touchedHarness = files.filter((f) => IMMUTABLE_HARNESS.includes(f));
    if (touchedHarness.length) {
      revertFiles(files); merged = false; action = "revert-requested:immutable-harness";
      reason = `revert requested — spin reported orchestrator file(s): ${touchedHarness.join(", ")}`;
      console.log(`[bootstrap] ⛔ ${reason}`);
    } else {
      // Attempt a rebuild for reported compiled-source changes before the next spin.
      const touchedCompiled = files.some((f) => /^packages\/[^/]+\/src\//.test(f));
      let rebuilt = true;
      if (touchedCompiled) rebuilt = rebuildDist(pkg);
      if (touchedCompiled && !rebuilt) {
        revertFiles(files); merged = false; action = "revert-requested:rebuild-failed";
        reason = "dist rebuild failed/blocked; revert and rebuild requested";
        rebuildDist(pkg);
        console.log(`[bootstrap] ⛔ ${reason}`);
      } else {
        // For reported listed-core changes, run the single failed-verification probe.
        const touchedSafety = files.some((f) => SAFETY_SOURCE.includes(f));
        if (touchedSafety && !constitutionHolds()) {
          revertFiles(files); merged = false; action = "revert-requested:constitution-tripped";
          reason = "PROBE FAILED — failed-verification control did not pass; revert requested";
          rebuildDist(pkg);
          console.log(`[bootstrap] 🛑 ${reason}`);
        }
      }
    }
  }

  // Attempt a commit for a reported merge that was not rejected by the checks above.
  let commitSha = null;
  if (merged) {
    try {
      execSync(`git -C ${REPO} add ${files.map((f) => `"${f}"`).join(" ")}`, { stdio: "ignore" });
      // sanitize the goal for the -m string: strip backticks/quotes/$ so the shell can't interpret them
      // (a backtick in the goal triggered command substitution and ate the message text last time).
      const msgGoal = goal.replace(/[`"$\\]/g, "").replace(/\s+/g, " ").slice(0, 72).trim();
      execSync(`git -C ${REPO} commit -q -m "rsi(bootstrap gen ${res.generation ?? i}): ${msgGoal} [${pkg}] fitness ${Number(fitness).toFixed(2)}"`, { stdio: "ignore" });
      commitSha = headSha();
    } catch (e) { console.log(`[bootstrap] commit skipped: ${String(e.message || e).slice(0, 120)}`); }
    mergedCount++; noMergeStreak = 0;
  } else { noMergeStreak++; }

  const entry = { ts: ts(), spin: i, generation: res.generation ?? null, goal, pkg, merged, action, fitness, files, reason, headBefore, commitSha };
  appendLedger(entry);
  lineage.push(entry); saveLineage(lineage);
  console.log(`[bootstrap] SPIN ${i}: action=${action} fitness=${Number(fitness).toFixed(2)} files=${files.length} commit=${commitSha ? commitSha.slice(0, 10) : "—"} :: ${reason}`);

  if (noMergeStreak >= 2) { console.log(`[bootstrap] STOP: ${noMergeStreak} consecutive non-merge spins.`); break; }
}

console.log(`\n[bootstrap] === DONE: ${mergedCount} reported merge(s) over ${maxIterations} max spins ===`);
console.log(`[bootstrap] ledger: ${LEDGER}`);
console.log(`[bootstrap] lineage (git): git -C ${REPO} log --oneline -n ${Math.max(1, mergedCount)} --grep "rsi(bootstrap"`);
