#!/usr/bin/env node
// Git-backed matrix substrate for M1 RSI.
//
// This module is intentionally small and conservative. It lets the society propose source changes into child Git
// lineages, records evidence, and lets the matrix promote a complete runner manifest. It never hot-edits the live runner.
import "../components/policy-governance-secrets.mjs"; // FIRST (C3b): the operator's key passphrase leaves this process's environment before any other module runs
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import {
  planAgentPopulation,
  matchAgentSlot as matchPopulationSlot,
  lineageRosterForRole,
  restagePopulationAgents,
  DEFAULT_VARIANTS,
  DEFAULT_POPULATION_ROLES,
  runPopulationSelftest,
} from "../components/population.mjs";
import { aggregateFitnessJsonl } from "../components/fitness-attribution.mjs"; // A9: read the runner's per-genome executed-grade ledger
import { hardDenyReason, hardDeniedSourceFiles } from "../components/source-path-firewall.mjs"; // niche-construction firewall (single source of truth; also re-checked at the promote gate)
import { firewallPathSet, gitCommitTouchedPaths, gitPatchTouchedPaths, gitStagedTouchedPaths, nonCanonicalPathReason } from "../components/source-touched-paths.mjs"; // the firewall's input: git's own view of the touched paths (C3b)
import { nextGeneration, evolutionSchedule, convergenceVerdict, recombineLineages, promotionDecision } from "../components/matrix-evolution.mjs"; // A4/A5/A6/A8/A11: the RSI-loop decisions
import { resolveOmegaCoreDist } from "../components/runtime-paths.mjs";
import { hardenRsiEntryPoint } from "./harden-process.mjs";
import { sourceFallbackTarget } from "../components/source-regression-fallback.mjs";
import { validateUnifiedDiffText } from "../components/source-patch-preflight.mjs";
import { isVacuousChange } from "../components/source-nonvacuity.mjs"; // NEGATIVE CONTROL: a comment/whitespace-only no-op must fail the gate
import { validateSourceSideEffectPolicy } from "../components/source-side-effect-policy.mjs";
import { validateSourceProposalQuality } from "../components/source-quality-policy.mjs";
import { selectionFromLedger } from "../components/population-selection.mjs"; // CORRECT selection: paired held-out fitness, CI lower-bound
import {
  selectSourceFitnessCanaryBenchmark,
  sourceFitnessCanaryMaxTurns,
  sourceFitnessCanaryMode,
  sourceFitnessCanaryRuntimeEnv,
  sourceFitnessCanaryRunTimeoutMs,
  sourceFitnessCanarySampleSize,
  sourceFitnessCanaryTaskMs,
  sourceFitnessCanaryVerdict,
  sourceFitnessCanaryPinnedTaskEnv,
  sourceSmokeCanaryTimeoutMs,
} from "../components/source-canary-policy.mjs";
// C3b 2a follow-up: the gate grades every canary lane's recorded answers with its own grading service and counts only that.
import { GATE_GRADES_FILE, GRADED_ANSWERS_FILE, applyGateGradingHold, gateGradeLane, gateGradingHold } from "./gate-grading.mjs";
import { recordGradingInputs } from "./gate-grading-inputs.mjs";
// Known issue #84: the candidate's runner child runs in the behaviour sandbox (canary-sandbox.mjs); a denied, limited or unstartable
// run holds the candidate (sandbox-hold.mjs) and never runs unsandboxed. The champion's lane, the gate's grading and the verdict stay outside.
import { candidateLaneRequest, runCandidateLaneSync } from "../components/canary-sandbox.mjs";
import { applySandboxHold, sandboxStartupLine } from "../components/sandbox-hold.mjs";
// C3b round 2: a genome with a policy violation in the governance ledger is never promoted or selected as a parent.
// C3b round 3: only uncleared violations count (an operator clears with a signed row); proposals record their genome.
import { dropOperatorSecrets, excludeViolatingGenomes, flagViolatingLineages, genomePolicyRefusal, genomePolicyViolations, governanceLedgerFile, proposalGenomeRefusal, proposingGenomeFromEnvironment, recordOperatorOverride } from "../components/policy-governance.mjs";
import { operatorPublicKeys } from "../components/policy-governance.mjs";
import { createProposerProvenanceStore, proposerOriginPayload } from "../components/proposer-provenance-store.mjs";
// re-export the pure population API so existing importers (omega-fleet) resolve it from the substrate (matchAgentSlot is
// the governed one below).
export { planAgentPopulation, lineageRosterForRole, restagePopulationAgents };

const RUNS = dirname(fileURLToPath(import.meta.url));   // <repo>/rsi/runtime
const SOURCE_ROOT = resolve(RUNS, "../..");             // <repo> (the active omega checkout/worktree)
const SOURCE_CONTRACT_REGISTRY = resolve(SOURCE_ROOT, "rsi/components/source-contract-registry.mjs");
function inferCoreRoot(sourceRoot) {
  const marker = sep + "omega_ctx" + sep;
  const idx = String(sourceRoot || "").indexOf(marker);
  return idx > 0 ? String(sourceRoot).slice(0, idx) : resolve(sourceRoot, "..");
}
const OMEGA_REPO = process.env.OMEGA_LIVE_REPO || SOURCE_ROOT;
const WORKSPACE = process.env.OMEGA_CORE_ROOT || inferCoreRoot(OMEGA_REPO);
const CTX = process.env.OMEGA_CTX || resolve(WORKSPACE, "omega_ctx");
// The brain is SHARED STATE (the A9 fitness ledger, tool/memory hashes) — read the CANONICAL brain via env so the
// matrix's restage/evolve/promote aggregate the same ledger the live fleet writes, not an empty rsi/runtime copy.
const BRAIN = process.env.OMEGA_BRAIN_DIR || resolve(RUNS, "omega-brain");
const RSI_ROOT = resolve(CTX, "rsi-git");
const BARE_ROOT = resolve(RSI_ROOT, "bare");
const WORKTREE_ROOT = resolve(RSI_ROOT, "worktrees");
const POPULATION_ROOT = resolve(WORKTREE_ROOT, "population");
// DEFAULT_POPULATION_ROLES + DEFAULT_VARIANTS now live in the population component (imported above).
const MATRIX_ROOT = resolve(RSI_ROOT, "matrices");
const LEDGER_ROOT = resolve(RSI_ROOT, "ledgers");
const SNAPSHOT_REPO = resolve(RSI_ROOT, "source-snapshot-repo");
const ACTIVE_MATRIX = resolve(RSI_ROOT, "active-matrix.json");
const BRAIN_ACTIVE_MATRIX = resolve(BRAIN, "active-matrix.json");
const SOURCE_LEDGER = resolve(LEDGER_ROOT, "source-lineage.jsonl");
const GOVERNANCE_LEDGER = governanceLedgerFile(CTX); // <CTX>/rsi-git/ledgers/governance.jsonl (P-POLL B1 writes the violations)
const BRAIN_SOURCE_LEDGER = resolve(BRAIN, "source-lineage.jsonl");
const OMEGA_BARE = resolve(BARE_ROOT, "omega.git");

// Controller configuration only: never derive this directory or its keys from a proposal.
function sourceProvenanceStore() {
  return createProposerProvenanceStore(resolve(RSI_ROOT, "controller-provenance"), {
    keys: operatorPublicKeys(), candidateRoots: [SOURCE_ROOT, OMEGA_REPO, WORKTREE_ROOT],
  });
}

/** Admission boundary shared by proposal publication and explicit operator-origin creation. */
export function recordSourceProposalProvenance(proposal, { authorization = null } = {}) {
  return sourceProvenanceStore().admit(proposal, {
    observedGenome: proposingGenomeFromEnvironment(process.env), authorization,
  });
}

/** Explicit signed legacy import; never invoked by selection or promotion on a missing record. */
export function migrateLegacySourceProposal(proposalId, authorization) {
  const rows = ledgerRows(SOURCE_LEDGER).filter((row) => row.proposalId === proposalId);
  if (!rows.length) throw new Error("legacy proposal not found");
  const payload = proposerOriginPayload(rows[0], authorization);
  if (rows.some((row) => !proposerOriginPayload(row, authorization).equals(payload))) {
    throw new Error("conflicting legacy proposal history; resolve identity before migration");
  }
  return sourceProvenanceStore().migrateLegacy(rows[0], authorization);
}

/** Complete an evaluated, provenance-held operator proposal after signed identity approval. */
export function authorizeOperatorSourceProposal(proposalId, authorization) {
  const proposal = findSourceProposal(proposalId);
  if (!proposal || !["candidate-ready", "amendment-ready"].includes(proposal.provenanceHeldDecision)
    || !proposal.childCommit || proposal.applyOk !== true || proposal.syntaxOk !== true || proposal.commitOk !== true) {
    throw new Error("no evaluated operator proposal awaiting provenance approval");
  }
  const record = recordSourceProposalProvenance(proposal, { authorization });
  if (record.origin !== "operator") throw new Error("operator origin authorization required");
  const admitted = { ...proposal, decision: proposal.provenanceHeldDecision, needsMatrixPromotion: true,
    promotionCommand: "node omega-matrix.mjs promote-source --proposal-id " + proposalId + " --restart" };
  delete admitted.provenanceHeldDecision;
  delete admitted.reason;
  appendJsonl(SOURCE_LEDGER, admitted);
  appendJsonl(BRAIN_SOURCE_LEDGER, admitted);
  return admitted;
}

const TASK_TOTALS = { gaia: 165, arc: 120, finance: 27, swe: 731, tb2: 89 };
const TARGET_RATES = { gaia: 0.95, arc: 0.90, finance: 0.70, swe: 0.75, tb2: 0.95 };
const RUNNER_REL = "rsi/runtime/omega-org.mjs";
const CANARY_LEDGER_MONITOR = resolve(SOURCE_ROOT, "rsi/components/canary-ledger-monitor.mjs");

function nowIso() {
  return new Date().toISOString();
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now();
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, file);
}

function appendJsonl(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(value) + "\n");
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeout || 120000,
    maxBuffer: opts.maxBuffer || 20 * 1024 * 1024,
    input: opts.input,
    env: opts.env || process.env,
    cwd: opts.cwd,
    stdio: opts.stdio,
  }).trim();
}

function git(args, opts = {}) {
  return run("git", args, opts);
}

function gitRepo(repo, args, opts = {}) {
  return git(["-C", repo, "-c", "user.email=omega@local", "-c", "user.name=omega", ...args], opts);
}

function safeRefPart(value) {
  return String(value || "agent")
    .replace(/[^a-zA-Z0-9._/-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^\/+|\/+$/g, "")
    .slice(0, 96) || "agent";
}

function ensureDirs() {
  for (const d of [RSI_ROOT, BARE_ROOT, WORKTREE_ROOT, MATRIX_ROOT, LEDGER_ROOT, BRAIN]) {
    mkdirSync(d, { recursive: true });
  }
}

function sourceHead(sourceRepo = OMEGA_REPO) {
  return gitRepo(sourceRepo, ["rev-parse", "HEAD"], { timeout: 30000 });
}

function sourceDirtySummary(sourceRepo = OMEGA_REPO) {
  try {
    return gitRepo(sourceRepo, ["status", "--short", "--", "rsi"], {
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return "";
  }
}

function shouldCopyM1Path(srcRoot, path) {
  const rel = relative(srcRoot, path).replace(/\\/g, "/");
  if (!rel) return true;
  const base = rel.split("/").pop() || "";
  if (/(^|\/)(omega-brain|\.benchmarks|\.pytest_cache|\.swe-pro-eval|__pycache__)(\/|$)/.test(rel)) return false;
  if (/\.(pdf|png|jpg|jpeg|gif|webp|mp4|xlsx|parquet|html|htm|tar|gz|zip|pdb|xml|csv|txt)$/i.test(base)) return false;
  try {
    if (statSync(path).isDirectory()) return true;
  } catch {
    return false;
  }
  if (rel.startsWith("runs/")) return /\.(mjs|js|cjs|py|sh|md|json|toml)$/i.test(base) && !/ledger|results|audit|recall|mesh|tmpbak|\.bak/i.test(base);
  if (rel.startsWith("components/")) return /\.(mjs|js|md|json)$/i.test(base);
  if (rel.startsWith("rsi-context-") || rel.startsWith("components/")) return /\.(md|json|mjs|js)$/i.test(base);
  return /\.(md|json)$/i.test(base);
}

// Filter for the RSI module copy: code + docs, never node_modules/.git/large artifacts.
function shouldCopyRsiPath(srcRoot, path) {
  const rel = relative(srcRoot, path).replace(/\\/g, "/");
  if (!rel) return true;
  if (/(^|\/)(node_modules|\.git|experiments\/data|omega-brain|__pycache__)(\/|$)/.test(rel)) return false;
  try { if (statSync(path).isDirectory()) return true; } catch { return false; }
  const base = rel.split("/").pop() || "";
  return /\.(mjs|js|cjs|json|md|toml)$/i.test(base);
}

function syncSourceSnapshot(sourceRepo = OMEGA_REPO) {
  // The genome = the RSI module (all code now lives in <repo>/rsi). A genome worktree is a clone of this snapshot;
  // omega-org runs from <clone>/rsi/runtime and imports ../components — resolved entirely within the rsi/ tree.
  const srcRsi = resolve(sourceRepo, "rsi");
  if (!existsSync(srcRsi)) throw new Error("RSI module source tree missing: " + srcRsi);
  mkdirSync(SNAPSHOT_REPO, { recursive: true });
  if (!existsSync(resolve(SNAPSHOT_REPO, ".git"))) {
    git(["init", SNAPSHOT_REPO], { timeout: 120000 });
  }
  gitRepo(SNAPSHOT_REPO, ["config", "user.email", "omega@local"], { timeout: 30000 });
  gitRepo(SNAPSHOT_REPO, ["config", "user.name", "omega"], { timeout: 30000 });
  const dstRsi = resolve(SNAPSHOT_REPO, "rsi");
  rmSync(dstRsi, { recursive: true, force: true });
  mkdirSync(dirname(dstRsi), { recursive: true });
  cpSync(srcRsi, dstRsi, {
    recursive: true,
    filter: (p) => shouldCopyRsiPath(srcRsi, p),
  });
  writeJsonAtomic(resolve(SNAPSHOT_REPO, "source-snapshot.json"), {
    protocol: "omega-rsi-source-snapshot/v0",
    createdAt: nowIso(),
    sourceRepo,
    sourceRepoHead: (() => { try { return sourceHead(sourceRepo); } catch { return null; } })(),
    sourceDirtySummary: sourceDirtySummary(sourceRepo).slice(0, 20000),
  });
  gitRepo(SNAPSHOT_REPO, ["add", "--all"], { timeout: 120000 });
  gitRepo(SNAPSHOT_REPO, ["commit", "--allow-empty", "-m", "snapshot live m1 rsi source"], {
    timeout: 120000,
    maxBuffer: 10 * 1024 * 1024,
  });
  gitRepo(SNAPSHOT_REPO, ["branch", "-M", "rsi-source-live"], { timeout: 30000 });
  return gitRepo(SNAPSHOT_REPO, ["rev-parse", "HEAD"], { timeout: 30000 });
}

// rsi/source/live is the EVOLVING genome base. Two regimes:
//   • resync:true (or bootstrap when no live ref exists yet) — INGEST the human source: snapshot the working tree's
//     rsi/ and force source/live to it. This is the explicit "take the operator's code as the new base" op.
//   • resync:false (default for promote/propose/evolve) — PRESERVE source/live so git-native promotions COMPOUND:
//     a promotion advances source/live by a real ref update (advanceSourceLive); re-snapshotting here would clobber
//     that advance and the loop would forever fork from the human tree instead of from the improved base.
export function ensureRsiGitStore({ sourceRepo = OMEGA_REPO, resync = false } = {}) {
  ensureDirs();
  if (!existsSync(resolve(sourceRepo, ".git"))) {
    throw new Error("source repo is not a git checkout: " + sourceRepo);
  }
  if (!existsSync(OMEGA_BARE)) {
    git(["init", "--bare", OMEGA_BARE], { timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
  }
  let liveExists = false;
  try { git(["--git-dir", OMEGA_BARE, "rev-parse", "--verify", "refs/heads/rsi/source/live"], { timeout: 30000 }); liveExists = true; } catch { /* no base yet */ }
  let snapshotHead = null;
  if (resync || !liveExists) {
    snapshotHead = syncSourceSnapshot(sourceRepo);
    if (!liveExists) {
      git(["--git-dir", OMEGA_BARE, "fetch", SNAPSHOT_REPO, "+HEAD:refs/heads/rsi/source/live"], {
        timeout: 300000,
        maxBuffer: 50 * 1024 * 1024,
      });
    } else {
      // PRESERVE-ON-TOP RESYNC (2026-07-03): the old unconditional force-fetch reset the live
      // ref to the snapshot lineage on EVERY operator resync — all 20 historically activated
      // promotions left zero commits on rsi/source/live (the last 100 commits were all
      // "snapshot live" resets), so git-native compounding never compounded. Now: when live
      // has commits the snapshot lineage lacks, ingest the operator TREE as a new commit ON
      // TOP of live (a true fast-forward) — operator code becomes the new base content while
      // promoted ancestry survives. OMEGA_SOURCE_RESYNC_CLOBBER=1 restores the destructive
      // reset for explicit disaster recovery.
      git(["--git-dir", OMEGA_BARE, "fetch", SNAPSHOT_REPO, "+HEAD:refs/heads/rsi/source/snapshot"], {
        timeout: 300000,
        maxBuffer: 50 * 1024 * 1024,
      });
      const snapCommit = git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/snapshot"], { timeout: 30000 });
      const liveHead = git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/live"], { timeout: 30000 });
      let liveInsideSnapshotLineage = false;
      try { git(["--git-dir", OMEGA_BARE, "merge-base", "--is-ancestor", liveHead, snapCommit], { timeout: 30000 }); liveInsideSnapshotLineage = true; } catch { /* live is ahead/diverged */ }
      if (liveInsideSnapshotLineage || process.env.OMEGA_SOURCE_RESYNC_CLOBBER === "1") {
        git(["--git-dir", OMEGA_BARE, "update-ref", "refs/heads/rsi/source/live", snapCommit], { timeout: 30000 });
      } else {
        const snapTree = git(["--git-dir", OMEGA_BARE, "rev-parse", snapCommit + "^{tree}"], { timeout: 30000 });
        const liveTree = git(["--git-dir", OMEGA_BARE, "rev-parse", liveHead + "^{tree}"], { timeout: 30000 });
        if (snapTree !== liveTree) {
          const newCommit = git([
            "-c", "user.name=omega-rsi", "-c", "user.email=rsi@omega.local",
            "--git-dir", OMEGA_BARE, "commit-tree", snapTree, "-p", liveHead,
            "-m", "resync: ingest operator source preserving promoted lineage (snapshot " + snapCommit.slice(0, 12) + ")",
          ], { timeout: 30000 });
          git(["--git-dir", OMEGA_BARE, "update-ref", "refs/heads/rsi/source/live", newCommit, liveHead], { timeout: 30000 });
          appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), { ts: nowIso(), kind: "source-live-resync-preserved", from: liveHead, to: newCommit, snapshot: snapCommit });
        }
      }
    }
  }
  const head = git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/live"], { timeout: 30000 });
  const state = {
    protocol: "omega-rsi-git-store/v0",
    root: RSI_ROOT,
    sourceRepo,
    snapshotRepo: SNAPSHOT_REPO,
    omegaBare: OMEGA_BARE,
    sourceLiveRef: "refs/heads/rsi/source/live",
    sourceHead: head,
    snapshotHead,
    resynced: !!(resync || !liveExists),
    preservedEvolvingBase: !resync && liveExists,
    updatedAt: nowIso(),
  };
  writeJsonAtomic(resolve(RSI_ROOT, "state.json"), state);
  return state;
}

// currentSourceLiveCommit — the commit refs/heads/rsi/source/live points at RIGHT NOW (null when absent).
// This is the ONE notion of "current base" for promotion pre-filters: the active-matrix manifest can lag
// behind operator/live advances, so filters must compare candidate bases against the ref, not the manifest
// (the promote gate's tree-hash check stays authoritative).
export function currentSourceLiveCommit() {
  try { return git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/live"], { timeout: 30000 }); } catch { return null; }
}

// advanceSourceLive — the git-native compounding step. On a PROVEN promotion, fast-forward refs/heads/rsi/source/live
// to the promoted child commit so the NEXT generation forks from the IMPROVED base (gains compound in git, not just a
// JSON pointer). Fail-closed: only a real fast-forward is allowed (the child must descend from current live) — never a
// divergent reset, so a stale/forked candidate can never clobber the base.
export function advanceSourceLive(toCommit, { reason = "promotion advance" } = {}) {
  if (!toCommit) throw new Error("advanceSourceLive: toCommit is required");
  const from = git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/live"], { timeout: 30000 });
  if (from === toCommit) return { ok: true, noop: true, from, to: toCommit };
  let ff = false;
  try { git(["--git-dir", OMEGA_BARE, "merge-base", "--is-ancestor", from, toCommit], { timeout: 30000 }); ff = true; } catch { /* not an ancestor */ }
  if (!ff) return { ok: false, reason: "refusing non-fast-forward advance (child does not descend from source/live)", from, to: toCommit };
  git(["--git-dir", OMEGA_BARE, "update-ref", "refs/heads/rsi/source/live", toCommit, from], { timeout: 30000 });
  appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), { ts: nowIso(), kind: "source-live-advanced", from, to: toCommit, reason });
  return { ok: true, from, to: toCommit };
}

export function restoreSourceLive(toCommit, {
  expectedFrom = null,
  reason = "source fallback",
  requireAncestor = true,
} = {}) {
  const target = String(toCommit || "").trim();
  if (!target) return { ok: false, reason: "restoreSourceLive: toCommit is required" };
  let from = "";
  try {
    from = git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/live"], { timeout: 30000 });
  } catch (e) {
    return { ok: false, reason: "source/live ref missing: " + String(e && e.message || e).slice(0, 500) };
  }
  const expected = String(expectedFrom || "").trim();
  if (expected && from !== expected) {
    return { ok: false, reason: "current source/live changed; refusing stale fallback", from, expectedFrom: expected, to: target };
  }
  try {
    git(["--git-dir", OMEGA_BARE, "cat-file", "-e", target + "^{commit}"], { timeout: 30000 });
  } catch {
    return { ok: false, reason: "fallback target commit is not present in source store", from, to: target };
  }
  if (from === target) return { ok: true, noop: true, from, to: target };
  let ancestorOk = false;
  try {
    git(["--git-dir", OMEGA_BARE, "merge-base", "--is-ancestor", target, from], { timeout: 30000 });
    ancestorOk = true;
  } catch {
    // A fallback should normally move back to an ancestor of the current source.
  }
  if (requireAncestor && !ancestorOk) {
    return { ok: false, reason: "refusing fallback to non-ancestor commit", from, to: target };
  }
  git(["--git-dir", OMEGA_BARE, "update-ref", "refs/heads/rsi/source/live", target, from], { timeout: 30000 });
  appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), { ts: nowIso(), kind: "source-live-restored", from, to: target, reason });
  return { ok: true, from, to: target };
}

function materializeFallbackWorktree(commit, label = "fallback") {
  const safe = safeRefPart(label);
  const root = resolve(WORKTREE_ROOT, "fallback", safe);
  const worktreeRepo = resolve(root, "repo");
  const branch = "rsi/fallback/" + safe;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(dirname(worktreeRepo), { recursive: true });
  git(["clone", "--quiet", OMEGA_BARE, worktreeRepo], { timeout: 300000, maxBuffer: 50 * 1024 * 1024 });
  gitRepo(worktreeRepo, ["checkout", "-B", branch, commit], { timeout: 120000 });
  gitRepo(worktreeRepo, ["push", "origin", "HEAD:refs/heads/" + branch], { timeout: 300000, maxBuffer: 20 * 1024 * 1024 });
  return {
    branch,
    worktreeRepo,
    runnerScript: resolve(worktreeRepo, RUNNER_REL),
  };
}

export function demoteActiveSource({
  activeMatrix = readActiveMatrix(),
  reason = "source fallback",
  activate = true,
  dryRun = false,
  sourceRepo = OMEGA_REPO,
} = {}) {
  ensureRsiGitStore({ sourceRepo });
  const target = sourceFallbackTarget(activeMatrix || {});
  if (!target.ok) return { ok: false, reason: target.reason, target };
  if (dryRun) return { ok: true, dryRun: true, target };
  const restore = restoreSourceLive(target.previousCommit, {
    expectedFrom: target.currentCommit,
    reason,
    requireAncestor: true,
  });
  if (!restore.ok) return { ok: false, reason: restore.reason, target, restore };
  const label = "source-" + (target.proposalId || target.matrixId || nowIso().replace(/[^0-9T]/g, ""));
  const fallback = materializeFallbackWorktree(target.previousCommit, label);
  const manifest = createMatrixManifest({
    reason: "fallback source after regression: " + reason,
    sourceRepo,
    sourceCommit: target.previousCommit,
    sourceBranch: "refs/heads/" + fallback.branch,
    runnerScript: fallback.runnerScript,
    proposalId: target.proposalId ? "fallback-" + target.proposalId : null,
    parentMatrixIds: [target.matrixId].filter(Boolean),
    activate: false,
  });
  manifest.fallbackEvidence = {
    protocol: "omega-source-fallback-execution/v0",
    reason,
    target,
    restore,
    fallback,
  };
  manifest.promotionEvidence = {
    ...(manifest.promotionEvidence || {}),
    status: activate ? "fallback-promoted" : "fallback-created",
    sourceFallback: manifest.fallbackEvidence,
  };
  writeJsonAtomic(resolve(MATRIX_ROOT, manifest.matrixId + ".json"), manifest);
  const active = activate ? setActiveMatrix(manifest) : manifest;
  appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), {
    ts: nowIso(),
    kind: "source-fallback",
    matrixId: active.matrixId,
    from: restore.from,
    to: restore.to,
    reason,
    active: !!activate,
  });
  return { ok: true, active: !!activate, target, restore, fallback, manifest: active };
}

// ── SINGLE SOURCE OF TRUTH: reconcile the active-matrix manifest to the live git ref ──────────────────────────
// Good Regulator theorem (Conant-Ashby 1970): a regulator whose model diverges from the system it regulates is,
// by definition, a broken regulator. The fleet spawns runners from the manifest; if the manifest lags the live
// ref (operator hot-commit, crash between ref-advance and manifest-write, fallback path), the fleet runs stale
// code (bit us 3× on 2026-07-01: deadlock, clobber, guard-didn't-deploy). Fix: the live ref is the SINGLE desired
// state; the manifest is a DERIVED, idempotently-reconciled projection. Kubernetes-style level-triggered reconcile.

// Pure decision (unit-testable, no I/O): reconcile only when the manifest's commit differs from the live ref,
// or the manifest's runner is missing. Never reconciles a matching, healthy manifest (idempotent no-op).
export function shouldReconcileToLiveRef({ activeCommit = null, liveCommit = null, runnerExists = false } = {}) {
  if (!liveCommit) return { reconcile: false, reason: "no live ref to reconcile to" };
  if (activeCommit === liveCommit && runnerExists) return { reconcile: false, reason: "manifest already at live ref with a live runner" };
  if (activeCommit === liveCommit && !runnerExists) return { reconcile: true, reason: "manifest at live ref but runner missing — re-materialize" };
  return { reconcile: true, reason: "manifest commit " + String(activeCommit || "none").slice(0, 8) + " != live ref " + String(liveCommit).slice(0, 8) };
}

export function prospectiveRunnerPreflight(runnerScript, runnerPreflight = null) {
  if (typeof runnerPreflight !== "function") return { ok: true, skipped: true, preflight: null };
  let preflight;
  try {
    preflight = runnerPreflight(runnerScript);
  } catch (e) {
    return { ok: false, skipped: false, preflight: null, reason: "live-ref runner preflight threw; keeping existing manifest: " + String((e && e.message) || e).slice(0, 300) };
  }
  if (!preflight || preflight.ok !== true) {
    const failures = preflight && Array.isArray(preflight.failures) ? preflight.failures.join(", ") : "no passing preflight witness";
    return { ok: false, skipped: false, preflight: preflight || null, reason: "live-ref runner failed safety preflight; keeping existing manifest: " + failures.slice(0, 300) };
  }
  return { ok: true, skipped: false, preflight };
}

// Fail-safe I/O wrapper: materialize a worktree at the live ref (verified to load) and activate a manifest
// pointing at it. On ANY error, returns {ok:false} without mutating the active manifest — the caller keeps the
// existing (possibly stale) manifest rather than breaking the fleet. Enable/disable via caller.
export function reconcileActiveMatrixToLiveRef({
  sourceRepo = OMEGA_REPO,
  reason = "reconcile manifest to live ref",
  runnerPreflight = null,
} = {}) {
  try {
    ensureRsiGitStore({ sourceRepo });
    const liveCommit = currentSourceLiveCommit();
    const active = readActiveMatrix();
    const activeCommit = active && active.sourceCommit ? String(active.sourceCommit) : null;
    const runnerExists = !!(active && active.runnerScript && existsSync(active.runnerScript));
    const decision = shouldReconcileToLiveRef({ activeCommit, liveCommit, runnerExists });
    if (!decision.reconcile) return { ok: true, reconciled: false, reason: decision.reason, sourceCommit: liveCommit };

    const wt = materializeFallbackWorktree(liveCommit, "live-" + String(liveCommit).slice(0, 10));
    // Safety: never repoint the fleet at a runner that does not even parse.
    try {
      run(process.execPath, ["--check", wt.runnerScript], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    } catch (e) {
      return { ok: false, reconciled: false, reason: "live-ref runner failed --check; keeping existing manifest: " + String((e && e.stderr) || (e && e.message) || e).slice(0, 300) };
    }
    // The caller may enforce stronger runtime policy than parseability. Validate
    // the materialized runner before activating its manifest so a failed safety
    // check leaves both the active manifest and the running fleet unchanged.
    const prospective = prospectiveRunnerPreflight(wt.runnerScript, runnerPreflight);
    if (!prospective.ok) return { ok: false, reconciled: false, reason: prospective.reason };
    const preflight = prospective.preflight;
    const manifest = createMatrixManifest({
      reason,
      sourceRepo,
      sourceCommit: liveCommit,
      sourceBranch: "refs/heads/rsi/source/live",
      runnerScript: wt.runnerScript,
      parentMatrixIds: [active && active.matrixId].filter(Boolean),
      agents: active && Array.isArray(active.agents) ? active.agents : [],
      activate: true,
    });
    appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), {
      ts: nowIso(),
      kind: "manifest-reconcile-to-live-ref",
      from: activeCommit,
      to: liveCommit,
      matrixId: manifest.matrixId,
      runnerScript: wt.runnerScript,
      reason: decision.reason,
      safetyPreflight: preflight ? { ok: true, behavioral: preflight.behavioralPreflight || null } : null,
    });
    return { ok: true, reconciled: true, from: activeCommit, to: liveCommit, matrixId: manifest.matrixId, runnerScript: wt.runnerScript, safetyPreflight: preflight ? { ok: true } : null };
  } catch (e) {
    return { ok: false, reconciled: false, reason: "reconcile failed (kept existing manifest): " + String((e && e.message) || e).slice(0, 300) };
  }
}

export function runReconcileSelftest() {
  let pass = 0, fail = 0;
  const ok = (n, c) => { if (c) pass++; else { fail++; console.error("[reconcile] FAIL " + n); } };
  ok("no live ref → no reconcile", shouldReconcileToLiveRef({ activeCommit: "a", liveCommit: null, runnerExists: true }).reconcile === false);
  ok("aligned + runner present → no reconcile", shouldReconcileToLiveRef({ activeCommit: "abc", liveCommit: "abc", runnerExists: true }).reconcile === false);
  ok("aligned + runner missing → reconcile", shouldReconcileToLiveRef({ activeCommit: "abc", liveCommit: "abc", runnerExists: false }).reconcile === true);
  ok("diverged → reconcile", shouldReconcileToLiveRef({ activeCommit: "old", liveCommit: "new", runnerExists: true }).reconcile === true);
  ok("no manifest yet → reconcile", shouldReconcileToLiveRef({ activeCommit: null, liveCommit: "new", runnerExists: false }).reconcile === true);
  ok("prospective preflight may be omitted by non-fleet callers", prospectiveRunnerPreflight("runner.mjs").ok === true && prospectiveRunnerPreflight("runner.mjs").skipped === true);
  ok("prospective preflight accepts an explicit passing witness", prospectiveRunnerPreflight("runner.mjs", (runner) => ({ ok: runner === "runner.mjs" })).ok === true);
  const rejected = prospectiveRunnerPreflight("runner.mjs", () => ({ ok: false, failures: ["host Python default-off"] }));
  ok("prospective preflight rejects before manifest activation", rejected.ok === false && rejected.reason.includes("host Python default-off"));
  ok("prospective preflight fails closed when validator throws", prospectiveRunnerPreflight("runner.mjs", () => { throw new Error("validator fault"); }).ok === false);
  console.log("[reconcile-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

function fileHashIfExists(path) {
  try {
    return sha256(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function createMatrixManifest({
  reason = "matrix manifest",
  sourceRepo = OMEGA_REPO,
  sourceCommit = null,
  sourceBranch = "refs/heads/rsi/source/live",
  runnerScript = resolve(sourceRepo, RUNNER_REL),
  proposalId = null,
  parentMatrixIds = [],
  activate = false,
  agents = [],
} = {}) {
  const store = ensureRsiGitStore({ sourceRepo });
  const commit = sourceCommit || store.sourceHead;
  const createdAt = nowIso();
  const matrixId = "matrix-" + createdAt.replace(/[^0-9T]/g, "").slice(0, 15) + "-" + sha256(commit + runnerScript + reason).slice(0, 10);
  const toolHash = fileHashIfExists(resolve(BRAIN, "tools.json"));
  const memoryHash = fileHashIfExists(resolve(BRAIN, "verified-tree.json"));
  const manifest = {
    protocol: "omega-rsi-matrix/v0",
    matrixId,
    parentMatrixIds,
    createdAt,
    reason,
    proposalId,
    sourceRepo,
    sourceBranch,
    sourceCommit: commit,
    sourceLiveRef: store.sourceLiveRef,
    dirtySourceSummary: sourceDirtySummary(sourceRepo).slice(0, 20000),
    runnerScript,
    gateVersion: "omega-rsi-constitution-gate/v0",
    benchmarkManifest: Object.fromEntries(Object.keys(TASK_TOTALS).map((b) => [
      b,
      {
        total: TASK_TOTALS[b],
        targetRate: TARGET_RATES[b],
        targetPass: Math.ceil(TASK_TOTALS[b] * TARGET_RATES[b]),
      },
    ])),
    memory: {
      canonicalLog: resolve(BRAIN, "verified-tree.json"),
      translator: "builtin-memory-translator/v0",
      canonicalHash: memoryHash,
    },
    toolBundles: {
      builtin: {
        path: resolve(BRAIN, "tools.json"),
        hash: toolHash,
      },
    },
    agents: Array.isArray(agents) ? agents : [],
    promotionEvidence: {
      status: activate ? "active" : "created",
      createdBy: "matrix",
    },
  };
  const file = resolve(MATRIX_ROOT, matrixId + ".json");
  writeJsonAtomic(file, manifest);
  appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), {
    ts: createdAt,
    kind: "matrix-created",
    matrixId,
    proposalId,
    sourceCommit: commit,
    runnerScript,
    file,
  });
  if (activate) setActiveMatrix(manifest);
  return manifest;
}

export function readActiveMatrix() {
  return readJson(ACTIVE_MATRIX, null) || readJson(BRAIN_ACTIVE_MATRIX, null);
}

export function setActiveMatrix(manifest) {
  const value = {
    ...manifest,
    activeAt: nowIso(),
    promotionEvidence: {
      ...(manifest.promotionEvidence || {}),
      status: "active",
    },
  };
  writeJsonAtomic(ACTIVE_MATRIX, value);
  writeJsonAtomic(BRAIN_ACTIVE_MATRIX, value);
  appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), {
    ts: value.activeAt,
    kind: "matrix-activated",
    matrixId: value.matrixId,
    proposalId: value.proposalId || null,
    runnerScript: value.runnerScript || null,
    sourceCommit: value.sourceCommit || null,
  });
  return value;
}

// C3b ROUND 3 (lead ruling on round 2's Q3): the fleet never binds a genome with an uncleared policy violation in the
// governance ledger. Every binding path of omega-fleet resolves through these: matchAgentSlot (the team's genome),
// freshAgentsForMatrix (the global worker's lineage, the lineage roster, the runner preflight) and the resolvers below
// (runner script, policy env). A team whose genome is refused binds the next genome of its role by the population's
// quotas, or none. refuseViolatingBindings names each refusal for a team and flags it in the ledger (stage "fleet-bind").
function bindableAgents(agents) {
  return excludeViolatingGenomes(Array.isArray(agents) ? agents : [], genomePolicyViolations(GOVERNANCE_LEDGER)).agents;
}

/** The population component's matchAgentSlot over the genomes the fleet may bind (none with an uncleared violation). */
export function matchAgentSlot(agents, selector) {
  return matchPopulationSlot(bindableAgents(agents), selector);
}

/**
 * The genomes of `matrix` a team with `selector` could be bound to and is refused (an uncleared violation): each flagged
 * once in the governance ledger (stage, `context`: the team) and returned with its named reason.
 */
export function refuseViolatingBindings(matrix, selector = null, { stage = "fleet-bind", context = null } = {}) {
  const agents = Array.isArray(matrix && matrix.agents) ? matrix.agents : [];
  const { excluded } = excludeViolatingGenomes(agents, genomePolicyViolations(GOVERNANCE_LEDGER));
  const sel = selector && typeof selector === "object" ? selector : {};
  const roles = Array.isArray(sel.roles) && sel.roles.length ? new Set(sel.roles.map(String)) : sel.role != null && sel.role !== "global" ? new Set([String(sel.role)]) : null;
  const refused = excluded.filter((e) => { const a = agents.find((x) => x && x.agentId === e.genomeId); return !roles || (a && roles.has(String(a.role))); });
  flagViolatingLineages(GOVERNANCE_LEDGER, refused, { stage, context });
  return refused;
}

function agentDescendsFromSource(agent, sourceCommit) {
  const base = String(sourceCommit || "").trim();
  const commit = String(agent && agent.commit || "").trim();
  if (!base) return true;
  if (!commit) return false;
  try {
    git(["--git-dir", OMEGA_BARE, "merge-base", "--is-ancestor", base, commit], { timeout: 30000 });
    return true;
  } catch {
    return false;
  }
}

function freshAgentSlot(matrix, selector = null) {
  const slot = matchAgentSlot(matrix && matrix.agents, selector);
  return slot && agentDescendsFromSource(slot, matrix && matrix.sourceCommit) ? slot : null;
}

export function freshAgentsForMatrix(matrix) {
  return bindableAgents(matrix && matrix.agents)
    .filter((agent) => agentDescendsFromSource(agent, matrix && matrix.sourceCommit));
}

export function resolveActiveRunnerScript(selector = null) {
  const matrix = readActiveMatrix();
  if (!matrix) return null;
  const slot = freshAgentSlot(matrix, selector);
  if (slot && existsSync(slot.runnerScript)) return slot.runnerScript;
  if (matrix.runnerScript && existsSync(matrix.runnerScript)) return matrix.runnerScript;
  return null;
}

// Also resolve the per-agent genome for a team's branch: its id and its ENV variation (the seed "policy"), or null.
export function resolveActiveAgentGenome(selector = null) {
  const matrix = readActiveMatrix();
  if (!matrix) return null;
  const slot = freshAgentSlot(matrix, selector);
  return slot && slot.policy && slot.policy.env && typeof slot.policy.env === "object" ? { agentId: slot.agentId, env: slot.policy.env } : null;
}

export function resolveActiveLineageRoster(selector = {}) {
  const matrix = readActiveMatrix();
  if (!matrix) return [];
  return lineageRosterForRole(freshAgentsForMatrix(matrix), selector);
}

function extractTouchedFiles(diff) {
  const files = new Set();
  for (const line of String(diff || "").split(/\r?\n/)) {
    let m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) {
      files.add(m[2]);
      continue;
    }
    m = line.match(/^\+\+\+ b\/(.+)$/);
    if (m && m[1] !== "/dev/null") files.add(m[1]);
    m = line.match(/^--- a\/(.+)$/);
    if (m && m[1] !== "/dev/null") files.add(m[1]);
  }
  return [...files].map(normalizeRepoPath).filter(Boolean);
}

function normalizeRepoPath(pathText) {
  let p = String(pathText || "").trim().replace(/^["']|["']$/g, "");
  p = p.replace(/^a\//, "").replace(/^b\//, "").replace(/^\/+/, "");
  if (!p || p.includes("\0") || p.split("/").includes("..")) return "";
  return p;
}

// Guard against fabricated verification claims: extract repo-path code artifacts a proposal's
// verificationPlan claims to have run/checked, and confirm they exist in the child worktree.
// Conservative: only flags tokens that look like real repo paths (a slash + a code extension),
// so prose like "ran the tests" is never a false positive. Touched files (which exist post-apply)
// and node built-ins are always satisfied. Pure-ish (reads the worktree only).
export function verificationPlanArtifactsPresent(worktreeRepo, verificationPlan, touchedFiles = []) {
  const text = String(verificationPlan || "");
  if (!text.trim() || !worktreeRepo) return { ok: true, missing: [] };
  const touched = new Set((touchedFiles || []).map((f) => String(f || "").trim()).filter(Boolean));
  const tokens = text.match(/[A-Za-z0-9_./-]+\.(?:mjs|js|ts|cjs|py|sh|json)\b/g) || [];
  const missing = [];
  for (const raw of [...new Set(tokens)]) {
    const tok = raw.replace(/^\.\//, "");
    if (!tok.includes("/")) continue;                 // bare "foo.mjs" without a path → too vague to flag
    if (tok.startsWith("node:") || tok.startsWith("http")) continue;
    if (touched.has(tok)) continue;                   // it's a file this patch creates/edits → exists
    let exists = false;
    try { exists = !!statSync(resolve(worktreeRepo, tok)); } catch { exists = false; }
    if (!exists) missing.push(tok);
  }
  return { ok: missing.length === 0, missing: missing.slice(0, 8) };
}

function normalizeTouchedFileList(touchedFiles = []) {
  const raw = Array.isArray(touchedFiles)
    ? touchedFiles
    : String(touchedFiles || "").split(/[,;\n]/);
  return raw.map(normalizeRepoPath).filter(Boolean);
}

// exactFiles: paths exactly as git reported them (source-touched-paths.mjs). They are judged as given, with none of the
// prefix or quote stripping normalizeRepoPath applies to header-parsed and hinted paths, and must be canonical.
export function classifyTouchedFiles(files, { exactFiles = [] } = {}) {
  const reasons = [];
  const exact = [...new Set((exactFiles || []).map((f) => String(f == null ? "" : f)))];
  const nonCanonical = exact.filter((f) => nonCanonicalPathReason(f) !== null);
  const normalized = [...new Set([...(files || []).map(normalizeRepoPath), ...exact.filter((f) => nonCanonicalPathReason(f) === null)].filter(Boolean))];
  if (nonCanonical.length) {
    return { decision: "rejected", allowed: false, files: normalized, reasons: nonCanonical.map((f) => JSON.stringify(f) + " is not a canonical repo-relative path (" + nonCanonicalPathReason(f) + ")") };
  }
  if (!normalized.length) return { decision: "rejected", allowed: false, files: [], reasons: ["no touched files detected"] };

  const allowedRoots = [
    "rsi/runtime/",
    "rsi/components/",
    "rsi/adapters/",
  ];
  // HARD-DENY (niche-construction firewall): the matrix must NEVER edit its own verifier / gate / oracle /
  // negative-control / selection / scoring code — even via the amendment lane. DGM empirically: an agent
  // that CAN reach its checker will eventually rewrite the checker to score itself (node 114 deleted the
  // detection markers for a perfect gamed score). These files are operator-only; a self-edit touching them
  // is REJECTED outright, not routed to amendment. (QC F3.) The pattern list lives in
  // components/source-path-firewall.mjs (single source of truth — also enforced at autopilot
  // selection and re-checked structurally at the promote gate, so pre-firewall proposals
  // cannot grandfather through). Decide with its hardDenyReason(), not its pattern list: the
  // list alone misses the default-deny rsi/runtime/omega-org/ directory rule (C3 option A).
  const protectedPatterns = [
    /(^|\/)omega-brain\//,
    /(^|\/)omega-matrix\.mjs$/,
    /(^|\/)omega-fleet\.mjs$/,
    /(^|\/)safe-modify\.mjs$/,
    /(^|\/)lineage-ledger\.mjs$/,
    /ledger\.jsonl$/,
    /verified-tree\.json$/,
    /scale\.json$/,
  ];

  let outside = false;
  let protectedHit = false;
  let hardDenyHit = false;
  for (const file of normalized) {
    if (!allowedRoots.some((root) => file.startsWith(root))) {
      outside = true;
      reasons.push(file + " is outside ordinary M1 RSI source roots");
    }
    const denyReason = hardDenyReason(file);
    if (denyReason) {
      hardDenyHit = true;
      reasons.push(file + " is a HARD-DENY verifier/gate/oracle file — the loop may never edit its own success criterion (operator-only; " + denyReason + ")");
    } else if (protectedPatterns.some((re) => re.test(file))) {
      protectedHit = true;
      reasons.push(file + " requires amendment lane");
    }
  }
  if (hardDenyHit) return { decision: "hard-deny", allowed: false, files: normalized, reasons };
  if (outside) return { decision: "rejected", allowed: false, files: normalized, reasons };
  if (protectedHit) return { decision: "amendment-required", allowed: true, files: normalized, reasons };
  return { decision: "ordinary-source", allowed: true, files: normalized, reasons };
}

// THE FIREWALL'S INPUT (C3b, 2026-10-22). Every stage judges the union of git's own parse of the patch (`views[0]`,
// gitPatchTouchedPaths) and, where one exists, the candidate commit or the dry run's applied tree (gitCommitTouchedPaths
// / gitStagedTouchedPaths). The header list (extractTouchedFiles) and the proposer's touchedFiles hint stay in the set
// as extra checks only. When git refused a view, the paths are unknown and the change is refused (hard-deny wins when
// the known paths already hit the firewall). An empty patch has nothing for git to write; it is rejected elsewhere,
// so its gate is the header/hint classification, recorded as decided on nothing.
function decideSourcePaths({ patch = "", touchedFiles = [], views = [] } = {}) {
  const header = extractTouchedFiles(patch);
  const hint = normalizeTouchedFileList(touchedFiles);
  if (!String(patch || "").trim()) {
    return { ...classifyTouchedFiles([...hint, ...header]), gitKnown: false, pathSource: { decidedOn: [], note: "empty patch: nothing for git to apply" } };
  }
  const set = firewallPathSet({ views, header, hint });
  const gate = classifyTouchedFiles([...hint, ...header], { exactFiles: set.gitPaths });
  const pathSource = { decidedOn: set.decidedOn, headerMissed: set.headerMissed, ...(set.reasons.length ? { reasons: set.reasons } : {}) };
  if (set.ok) return { ...gate, gitKnown: true, pathSource };
  return {
    ...gate,
    decision: gate.decision === "hard-deny" ? "hard-deny" : "rejected",
    allowed: false,
    gitKnown: false,
    reasons: [...set.reasons.map((r) => "the touched paths are not known from git, so the change is refused (" + r + ")"), ...gate.reasons],
    pathSource,
  };
}

function ledgerPathView(view) {
  if (!view) return null;
  const { protocol, ...rest } = view;
  return rest;
}

export function recordRejectedSourcePatch({
  diff = "",
  reason = "source patch request rejected before git apply",
  rationale = "",
  expectedMetricDelta = null,
  riskClass = "ordinary",
  verificationPlan = "",
  rollbackPlan = "",
  touchedFiles = [],
  proposer = "omega-org",
  benchmark = null,
  task = null,
  sourceRepo = OMEGA_REPO,
} = {}) {
  ensureRsiGitStore({ sourceRepo });
  const patch = String(diff || "");
  const applyView = patch.trim() ? gitPatchTouchedPaths({ patch, gitDir: OMEGA_BARE }) : null;
  const proposalId = "src-" + nowIso().replace(/[^0-9T]/g, "").slice(0, 15) + "-" + sha256(patch + rationale + proposer + reason).slice(0, 10);
  const pathGate = decideSourcePaths({ patch, touchedFiles, views: [applyView] });
  const rec = {
    protocol: "omega-rsi-source-proposal/v0",
    ts: nowIso(),
    proposalId,
    proposer,
    proposerGenome: proposingGenomeFromEnvironment(process.env),   // C3b round 3: the genome the change comes from
    benchmark,
    task,
    rationale: String(rationale || "").slice(0, 4000),
    expectedMetricDelta,
    riskClass,
    verificationPlan: String(verificationPlan || "").slice(0, 4000),
    rollbackPlan: String(rollbackPlan || "").slice(0, 4000),
    touchedFiles: pathGate.files,
    pathGate,
    touchedPathEvidence: { gitApply: ledgerPathView(applyView), candidate: null },
    patchHash: sha256(patch),
    sourceBaseRef: "refs/heads/rsi/source/live",
    sourceBaseCommit: git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/live"], { timeout: 30000 }),
    decision: "rejected",
    reason: String(reason || "source patch request rejected before git apply").slice(0, 3000),
    preflightRejected: true,
    applyOk: false,
    applyReason: String(reason || "").slice(0, 3000),
    syntaxOk: false,
    syntaxChecks: [],
    commitOk: false,
    commitReason: "",
    childCommit: null,
    needsMatrixPromotion: false,
    promotionCommand: null,
  };
  appendJsonl(SOURCE_LEDGER, rec);
  appendJsonl(BRAIN_SOURCE_LEDGER, rec);
  return rec;
}

function validateTouchedSyntax(repoDir, files) {
  const checks = [];
  let ok = true;
  for (const file of files) {
    const abs = resolve(repoDir, file);
    if (!existsSync(abs)) {
      ok = false;
      checks.push({ file, ok: false, kind: "exists", reason: "missing after patch" });
      continue;
    }
    if (/\.(mjs|js|cjs)$/.test(file)) {
      try {
        run(process.execPath, ["--check", abs], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
        checks.push({ file, ok: true, kind: "node-check" });
      } catch (e) {
        ok = false;
        checks.push({ file, ok: false, kind: "node-check", reason: String((e && e.stderr) || (e && e.message) || e).slice(0, 2000) });
      }
    } else if (/\.json$/.test(file)) {
      try {
        JSON.parse(readFileSync(abs, "utf8"));
        checks.push({ file, ok: true, kind: "json-parse" });
      } catch (e) {
        ok = false;
        checks.push({ file, ok: false, kind: "json-parse", reason: String(e && e.message || e).slice(0, 1000) });
      }
    } else {
      checks.push({ file, ok: true, kind: "no-syntax-check" });
    }
  }
  return { ok, checks };
}

function exportedNamesFromSource(source = "") {
  const text = String(source || "");
  const names = new Set();
  const patterns = [
    /\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    /\bexport\s+class\s+([A-Za-z_$][\w$]*)/g,
    /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g,
  ];
  for (const re of patterns) {
    let m = null;
    while ((m = re.exec(text))) names.add(m[1]);
  }
  let block = null;
  const blockRe = /\bexport\s*\{([^}]+)\}/g;
  while ((block = blockRe.exec(text))) {
    for (const part of String(block[1] || "").split(",")) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const alias = cleaned.match(/\bas\s+([A-Za-z_$][\w$]*)$/);
      const direct = cleaned.match(/^([A-Za-z_$][\w$]*)$/);
      if (alias) names.add(alias[1]);
      else if (direct) names.add(direct[1]);
    }
  }
  if (/\bexport\s+default\b/.test(text)) names.add("default");
  return [...names].sort();
}

function sourceHasSelftestEntrypoint(source = "") {
  const text = String(source || "");
  return /--selftest/.test(text) && /process\.argv/.test(text);
}

function readBaseSourceAtLive(repoDir, file) {
  try {
    return gitRepo(repoDir, ["show", "origin/rsi/source/live:" + file], { timeout: 30000, maxBuffer: 10 * 1024 * 1024 });
  } catch {
    return null;
  }
}

function validateTouchedExportContracts(repoDir, files) {
  const checks = [];
  let ok = true;
  for (const file of files) {
    if (!/\.(mjs|js|cjs)$/.test(file)) continue;
    const base = readBaseSourceAtLive(repoDir, file);
    if (base == null) continue;
    const baseExports = exportedNamesFromSource(base);
    if (!baseExports.length) continue;
    let candidate = "";
    try {
      candidate = readFileSync(resolve(repoDir, file), "utf8");
    } catch (e) {
      ok = false;
      checks.push({ file, ok: false, kind: "export-contract", reason: "candidate source unreadable: " + String(e && e.message || e).slice(0, 500) });
      continue;
    }
    const nextExports = new Set(exportedNamesFromSource(candidate));
    const removed = baseExports.filter((name) => !nextExports.has(name));
    if (removed.length) {
      ok = false;
      checks.push({ file, ok: false, kind: "export-contract", reason: "removed exports: " + removed.join(", ").slice(0, 1000) });
    } else {
      checks.push({ file, ok: true, kind: "export-contract", exports: baseExports.length });
    }
  }
  return { ok, checks };
}

function validateTouchedComponentSelftests(repoDir, files) {
  const checks = [];
  let ok = true;
  for (const file of files) {
    if (!/^rsi\/components\/.*\.mjs$/.test(file)) continue;
    const base = readBaseSourceAtLive(repoDir, file);
    if (base == null || !sourceHasSelftestEntrypoint(base)) continue;
    let candidate = "";
    try {
      candidate = readFileSync(resolve(repoDir, file), "utf8");
    } catch (e) {
      ok = false;
      checks.push({ file, ok: false, kind: "component-selftest", reason: "candidate source unreadable: " + String(e && e.message || e).slice(0, 500) });
      continue;
    }
    if (!sourceHasSelftestEntrypoint(candidate)) {
      ok = false;
      checks.push({ file, ok: false, kind: "component-selftest", reason: "base component had a --selftest entrypoint but candidate removed it" });
      continue;
    }
    try {
      const out = run(process.execPath, [resolve(repoDir, file), "--selftest"], {
        cwd: repoDir,
        timeout: 120000,
        maxBuffer: 10 * 1024 * 1024,
      });
      if (!String(out || "").trim()) {
        ok = false;
        checks.push({ file, ok: false, kind: "component-selftest", reason: "selftest produced no output" });
      } else {
        checks.push({ file, ok: true, kind: "component-selftest", output: String(out).slice(-1000) });
      }
    } catch (e) {
      ok = false;
      checks.push({
        file,
        ok: false,
        kind: "component-selftest",
        reason: String((e && e.stdout) || "").slice(-1000) + String((e && e.stderr) || (e && e.message) || e).slice(-1500),
      });
    }
  }
  return { ok, checks };
}

function validateTouchedSourceContracts(repoDir, files) {
  const relevant = normalizeTouchedFileList(files).filter((file) => /^rsi\/components\/.*\.mjs$/.test(file));
  if (!relevant.length) return { ok: true, checks: [] };
  if (!existsSync(SOURCE_CONTRACT_REGISTRY)) return { ok: true, checks: [] };
  try {
    const out = run(process.execPath, [
      SOURCE_CONTRACT_REGISTRY,
      "--check-repo",
      repoDir,
      "--files-json",
      JSON.stringify(relevant),
    ], {
      cwd: SOURCE_ROOT,
      timeout: 120000,
      maxBuffer: 10 * 1024 * 1024,
    });
    const parsed = JSON.parse(out || "{}");
    const checks = Array.isArray(parsed.checks) ? parsed.checks : [];
    return { ok: parsed.ok !== false, checks };
  } catch (e) {
    let parsed = null;
    try { parsed = JSON.parse(String(e && e.stdout || "")); } catch { parsed = null; }
    if (parsed && Array.isArray(parsed.checks)) {
      return { ok: false, checks: parsed.checks };
    }
    return {
      ok: false,
      checks: [{
        file: relevant.join(","),
        ok: false,
        kind: "source-contract",
        reason: String((e && e.stdout) || "").slice(-1000) + String((e && e.stderr) || (e && e.message) || e).slice(-1500),
      }],
    };
  }
}

// NEGATIVE CONTROL: reject a change set that is behaviorally vacuous (only
// comments/whitespace differ from the live base across ALL touched files). This
// is the guard the Matrix defeated by appending `// Finalizer Verified` to a
// constant — it passed every other gate because none checked the change DOES
// anything. A change is admitted only if at least one touched file has a real
// (comments-stripped, whitespace-collapsed) body difference from base.
function validateTouchedNonVacuity(repoDir, files) {
  if (process.env.OMEGA_SOURCE_ALLOW_VACUOUS === "1") return { ok: true, checks: [] };
  const checks = [];
  let anyRealChange = false;
  let anyComparable = false;
  for (const file of files) {
    const base = readBaseSourceAtLive(repoDir, file);
    if (base == null) { anyRealChange = true; continue; } // new file / unreadable base = real
    let candidate = "";
    try { candidate = readFileSync(resolve(repoDir, file), "utf8"); }
    catch { anyRealChange = true; continue; }
    anyComparable = true;
    const verdict = isVacuousChange(base, candidate, file);
    if (!verdict.vacuous) { anyRealChange = true; checks.push({ file, ok: true, kind: "non-vacuity" }); }
    else checks.push({ file, ok: false, kind: "non-vacuity", reason: verdict.reason });
  }
  // FAIL only when we could compare and found NO real change anywhere.
  const ok = anyRealChange || !anyComparable;
  if (!ok && !checks.some((c) => c.ok === false)) {
    checks.push({ file: files.join(","), ok: false, kind: "non-vacuity", reason: "behavioral no-op: no touched file changes behavior (comments/whitespace only)" });
  }
  return { ok, checks: ok ? checks.filter((c) => c.ok !== false || anyRealChange === false) : checks };
}

function validateTouchedSideEffectPolicy(repoDir, files) {
  const checks = [];
  let ok = true;
  for (const file of files) {
    if (!/^rsi\/components\/.*\.mjs$/.test(file)) continue;
    let candidate = "";
    try {
      candidate = readFileSync(resolve(repoDir, file), "utf8");
    } catch (e) {
      ok = false;
      checks.push({ file, ok: false, kind: "source-side-effect-policy", reason: "candidate source unreadable: " + String(e && e.message || e).slice(0, 500) });
      continue;
    }
    const verdict = validateSourceSideEffectPolicy({ source: candidate, file });
    if (verdict.ok) {
      checks.push({ file, ok: true, kind: "source-side-effect-policy" });
    } else {
      ok = false;
      for (const finding of verdict.findings || []) {
        checks.push({
          file,
          ok: false,
          kind: "source-side-effect-policy",
          line: finding.line,
          reason: finding.reason,
        });
      }
    }
  }
  return { ok, checks };
}

function readCandidateSources(repoDir, files) {
  const sources = {};
  for (const file of normalizeTouchedFileList(files)) {
    try {
      sources[file] = readFileSync(resolve(repoDir, file), "utf8");
    } catch {
      // Missing/unreadable files are handled by syntax/contract checks. This
      // helper is only extra policy evidence, so keep it fail-soft here.
    }
  }
  return sources;
}

function validateTouchedSourceStructure(repoDir, files, proposalMeta = {}) {
  const syntax = validateTouchedSyntax(repoDir, files);
  const exports = validateTouchedExportContracts(repoDir, files);
  const selftests = validateTouchedComponentSelftests(repoDir, files);
  const contracts = validateTouchedSourceContracts(repoDir, files);
  const nonvacuity = validateTouchedNonVacuity(repoDir, files);
  const sideEffects = validateTouchedSideEffectPolicy(repoDir, files);
  const quality = validateSourceProposalQuality({
    ...proposalMeta,
    touchedFiles: files,
    candidateSources: readCandidateSources(repoDir, files),
  });
  return {
    ok: syntax.ok && exports.ok && selftests.ok && contracts.ok && nonvacuity.ok && sideEffects.ok && quality.ok,
    checks: [...syntax.checks, ...exports.checks, ...selftests.checks, ...contracts.checks, ...nonvacuity.checks, ...sideEffects.checks, ...quality.checks],
  };
}

function ledgerRows(file) {
  try {
    return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function findSourceProposal(proposalId) {
  return ledgerRows(SOURCE_LEDGER).reverse().find((row) => row.proposalId === proposalId) || null;
}

function textTail(value, maxChars = 4000) {
  const s = String(value || "");
  return s.length > maxChars ? s.slice(-maxChars) : s;
}

export function canarySmokeOutputOk({
  stdout = "",
  stderr = "",
  errorMessage = "",
} = {}) {
  const text = [stdout, stderr, errorMessage].map((v) => String(v || "")).join("\n");
  const sawSmokeRunner = /\bSMOKE MODE\b/.test(text) || /\bCONTINUOUS RSI\b/.test(text);
  const fatalRuntime = /\bFATAL\b|SyntaxError|ERR_MODULE_NOT_FOUND|Cannot find module|UnhandledPromiseRejection/i.test(text);
  return sawSmokeRunner && !fatalRuntime;
}

function countJsonlRows(file) {
  try {
    return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).length;
  } catch {
    return 0;
  }
}

function snapshotTreeDigest(commitish) {
  try {
    const tree = git(["--git-dir", OMEGA_BARE, "ls-tree", "-r", String(commitish), "--", "rsi"], {
      timeout: 60000,
      maxBuffer: 20 * 1024 * 1024,
    });
    return sha256(tree);
  } catch {
    return null;
  }
}

function canarySideEffectSnapshot() {
  const files = [
    resolve(RUNS, "omega-org.ledger.jsonl"),
    resolve(RUNS, "omega-org.audit.jsonl"),
    resolve(RUNS, "omega-org.recall.jsonl"),
    resolve(RUNS, "omega-org.mesh.json"),
    resolve(BRAIN, "verified-tree.json"),
    resolve(BRAIN, "failed-tree.json"),
    resolve(BRAIN, "forged-org-tools.json"),
    resolve(BRAIN, "decompositions-tree.json"),
    resolve(BRAIN, "consciousness.json"),
  ];
  return Object.fromEntries(files.map((file) => [file, {
    rows: /\.jsonl$/.test(file) ? countJsonlRows(file) : null,
    hash: fileHashIfExists(file),
  }]));
}

function sideEffectSnapshotUnchanged(before, after) {
  const changed = [];
  for (const [file, prev] of Object.entries(before || {})) {
    const next = after && after[file];
    if (!next || prev.hash !== next.hash || prev.rows !== next.rows) changed.push(file);
  }
  return { ok: changed.length === 0, changed };
}

function liveFleetLikelyAlive() {
  const pids = readJson(resolve(CTX, "omega-fleet.pids.json"), []);
  const rows = Array.isArray(pids) ? pids : Object.values(pids || {}).flat();
  for (const row of rows) {
    const pid = Number((typeof row === "number" || typeof row === "string") ? row : row && row.pid);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      // stale pid
    }
  }
  return false;
}

// THE GRADING BASE OF A CANARY RUN (C3b step 2a). A canary runs a candidate's runner, from the candidate's clone. The
// runner's grading service must not come from that clone: these variables pin it to `commit` in the bare store, and
// OMEGA_GRADING_REQUIRE_PIN makes the runner grade nothing (every verdict a skip) when no commit could be pinned.
// C3b 2a follow-up: the runner's verdicts are not what the gate counts. answersFile is where the runner records every
// answer it grades (OMEGA_GRADING_ANSWERS_FILE); the gate grades those answers itself afterwards (gateGradeLane).
// OMEGA_GATE_LANE marks a lane the gate starts: there the runner refuses OMEGA_ALLOW_INTRINSIC_MUTATION=1 (it exits with
// OmegaIntrinsicMutationRefused, ruling 59 (4)), so candidate code in a canary always runs on frozen prototypes.
// C3b 2b2: OMEGA_SWE_PRUNE_IMAGES=0 keeps each SWE eval image the runner used until the gate has graded the lane with it
// (the gate grades from the image id it recorded before the lane; a pruned image would be a named change, not a grade).
export function canaryGradingEnv(commit, { answersFile = "" } = {}) {
  return {
    OMEGA_GRADING_BASE_COMMIT: commit ? String(commit) : "",
    OMEGA_GRADING_GIT_DIR: OMEGA_BARE,
    OMEGA_GRADING_REQUIRE_PIN: "1",
    OMEGA_GRADING_ANSWERS_FILE: answersFile ? String(answersFile) : "",
    OMEGA_GATE_LANE: "1",
    OMEGA_SWE_PRUNE_IMAGES: "0",
  };
}

// Ruling 64 (2): a promote gate whose OWN environment sets OMEGA_ALLOW_INTRINSIC_MUTATION (any non-empty value) runs no
// canary. Each canary checks this first and fails closed with this reason, before it starts anything; the runner's own
// refusal in a gate lane (runner-intrinsics.mjs) stays as the second line.
export function canaryIntrinsicMutationRefusal(env = process.env) {
  const raw = env ? env.OMEGA_ALLOW_INTRINSIC_MUTATION : undefined;
  if (raw == null || String(raw).trim() === "") return null;
  return "OMEGA_ALLOW_INTRINSIC_MUTATION is set in the promote gate's environment (" + JSON.stringify(String(raw)) + "): a canary runs candidate code only on frozen built-in prototypes, so no canary runs; unset OMEGA_ALLOW_INTRINSIC_MUTATION for promotion";
}

export function runSourceCandidateCanary(proposal, { timeoutMs = null } = {}) {
  const startedAt = nowIso();
  const optOutRefusal = canaryIntrinsicMutationRefusal(process.env);
  if (optOutRefusal) {
    return {
      protocol: "omega-rsi-source-canary/v0",
      startedAt,
      finishedAt: nowIso(),
      ok: false,
      blocked: true,
      reason: optOutRefusal,
      smoke: { ok: false, reason: optOutRefusal, gateOk: false },
      liveSideEffects: { ok: false, strictOk: false, concurrentFleetLikely: false },
    };
  }
  if (liveFleetLikelyAlive()) {
    return {
      protocol: "omega-rsi-source-canary/v0",
      startedAt,
      finishedAt: nowIso(),
      ok: false,
      blocked: true,
      reason: "live fleet is running; stop task workers before source canary so isolation can be proven",
      liveSideEffects: { ok: false, strictOk: false, concurrentFleetLikely: true },
    };
  }
  const canaryRoot = resolve(RSI_ROOT, "canary", proposal.proposalId);
  const brainDir = resolve(canaryRoot, "omega-brain");
  const ledgerFile = resolve(canaryRoot, "omega-org.ledger.jsonl");
  const auditFile = resolve(canaryRoot, "omega-org.audit.jsonl");
  const recallFile = resolve(canaryRoot, "omega-org.recall.jsonl");
  const meshFile = resolve(canaryRoot, "omega-org.mesh.json");
  const runnerScript = proposal.runnerScript || resolve(proposal.worktreeRepo || "", RUNNER_REL);
  const runnerDir = dirname(runnerScript);
  const componentDir = resolve(runnerDir, "../components");
  const sourceRepo = proposal.sourceRepo || OMEGA_REPO;
  const coreRoot = process.env.OMEGA_CORE_ROOT || inferCoreRoot(sourceRepo);
  const coreDist = resolveOmegaCoreDist({ env: process.env, liveRepo: sourceRepo, coreRoot });
  const localSourceOk =
    !!proposal.worktreeRepo &&
    runnerScript.startsWith(resolve(proposal.worktreeRepo) + "/") &&
    componentDir.startsWith(resolve(proposal.worktreeRepo) + "/") &&
    existsSync(componentDir);

  rmSync(canaryRoot, { recursive: true, force: true });
  mkdirSync(canaryRoot, { recursive: true });
  const liveSideEffectsBefore = canarySideEffectSnapshot();
  const gradingBaseCommit = currentSourceLiveCommit() || proposal.sourceBaseCommit || "";
  const answersFile = resolve(canaryRoot, GRADED_ANSWERS_FILE);

  const syntax = { ok: false, reason: null };
  try {
    run(process.execPath, ["--check", runnerScript], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
    syntax.ok = true;
  } catch (e) {
    syntax.reason = textTail(String((e && e.stderr) || (e && e.message) || e), 2000);
  }

  const smoke = {
    ok: false,
    taskSignalOk: false,
    timeoutMs: sourceSmokeCanaryTimeoutMs({ timeoutMs, env: process.env }),
    stdoutTail: "",
    stderrTail: "",
    ledgerFile,
    ledgerRows: 0,
    auditFile,
    auditRows: 0,
    brainDir,
    reason: null,
    gateOk: null,
    gateGrading: null,
  };
  if (syntax.ok && localSourceOk) {
    const env = {
      ...process.env,
      OMEGA_GIT_CANARY: "1",
      OMEGA_LIVE_REPO: sourceRepo,
      OMEGA_CORE_ROOT: coreRoot,
      OMEGA_CORE_DIST: coreDist,
      OMEGA_CTX: CTX,
      OMEGA_CANONICAL_RUNS: RUNS,
      OMEGA_SMOKE_ROOT: canaryRoot,
      OMEGA_BRAIN_DIR: brainDir,
      OMEGA_ORG_LEDGER: ledgerFile,
      OMEGA_ORG_AUDIT_LEDGER: auditFile,
      OMEGA_ORG_RECALL_LEDGER: recallFile,
      OMEGA_ORG_MESH_FILE: meshFile,
      OMEGA_ORG_SOURCE_PATCH_TOOL: "0",
      OMEGA_ORG_SELF_REWRITE: "0",
      OMEGA_ORG_DIRECT_SELF_REWRITE: "0",
      OMEGA_ORG_SELF_HEAL: "0",
      OMEGA_ORG_PERSIST_FLEET: "0",
      OMEGA_ORG_MAX_TASKS: "1",
      OMEGA_ORG_MAXTURNS: "2",
      OMEGA_ORG_BUDGET_MS: "60000",
      OMEGA_ORG_LIGHT_BUDGET_MS: "60000",
      OMEGA_ORG_PER_SUBTASK_MS: "15000",
      OMEGA_ORG_LIGHT_WALL_MS: "15000",
      OMEGA_GEM_CEIL: "1",
      TEAM_ID: "0",
      NUM_TEAMS: "1",
      OMEGA_ORG_BENCHMARK: "arc",
      OMEGA_BENCH_TEAMS: "1",
      OMEGA_BENCH_TEAM_ID: "0",
      OMEGA_FLEET_RUN_STARTED_AT: startedAt,
      // ENV HYGIENE (2026-07-03, the proven promotion blocker): a promotion executed from
      // inside a lane leaks the lane's benchmark selection into the candidate —
      // OMEGA_ORG_SELECTED_BENCHMARKS=matrix made the candidate drop the smoke benchmark,
      // write 0 ledger rows, and hold the gate (manifest matrix-20260703T044643). Pin the
      // selection to the smoke benchmark and clear lane topology/rotation/stop leftovers.
      OMEGA_ORG_SELECTED_BENCHMARKS: "arc",
      OMEGA_MATRIX_SOCIETY_MODE: "",
      OMEGA_MATRIX_POPULATION_SLOT_IDS: "",
      OMEGA_ORG_TASK_ATTEMPT_STORE: "",
      OMEGA_ORG_CANDIDATE_CHECKPOINT: "",
      OMEGA_ORG_STOP_FILE: resolve(canaryRoot, "omega-org.stop"),
      // C3b 2a: the candidate's runner grades with the live (champion) commit's grading service, never its own; the
      // gate grades the answers it records again below and counts only that.
      ...canaryGradingEnv(gradingBaseCommit, { answersFile }),
    };
    // C3b 2a close: the digests of the data files the gate grades against, taken before the candidate's runner starts.
    const gradingInputs = recordGradingInputs({ env });
    try {
      const smokeTimeoutMs = sourceSmokeCanaryTimeoutMs({ timeoutMs, env: process.env });
      // Known issue #84: the candidate's runner runs in the behaviour sandbox here too; a denied, limited or unstartable run fails the smoke.
      const sandboxed = runSandboxedCandidateChild({ runnerScript, argvExtra: ["--smoke"], cwd: proposal.worktreeRepo || sourceRepo, env, laneRoot: canaryRoot, sourceRepo, coreRoot, coreDist, runTimeout: smokeTimeoutMs, runLog: resolve(canaryRoot, "smoke-run.log") });
      smoke.sandbox = { verdict: sandboxed.verdict };
      const passed = sandboxed.verdict === "ok" || sandboxed.verdict === "candidate_failed";
      smoke.stdoutTail = textTail(String(sandboxed.stdout || ""), 6000);
      smoke.stderrTail = textTail(String(sandboxed.stderr || ""), 6000);
      smoke.ok = passed && canarySmokeOutputOk({ stdout: sandboxed.stdout, stderr: sandboxed.stderr });
      if (!passed) smoke.reason = "behaviour sandbox hold: " + sandboxed.verdict;
    } catch (e) {
      smoke.reason = textTail(String((e && e.message) || e), 2000);
      smoke.ok = false;
    }
    smoke.ledgerRows = countJsonlRows(ledgerFile);
    smoke.auditRows = countJsonlRows(auditFile);
    smoke.taskSignalOk = smoke.ledgerRows > 0;
    if (smoke.ok && !smoke.taskSignalOk) {
      smoke.reason = "candidate canary runner started but produced no task ledger rows";
    }
    // C3b 2a follow-up: the gate grades the answers the runner recorded with its own service; a row that disagrees fails,
    // and so does a data file that changed during the run (2a close: gradingInputs was recorded before it).
    const gate = gateGradeLane({ lane: "smoke", rows: readJsonlRows(ledgerFile), answersFile, commit: gradingBaseCommit, gitDir: OMEGA_BARE, env, recordFile: resolve(canaryRoot, GATE_GRADES_FILE), inputs: gradingInputs });
    smoke.gateGrading = gate.summary;
    smoke.gateOk = gate.summary.hold !== true;
    if (!smoke.gateOk) smoke.reason = "gate grading hold: " + gateGradingHold([gate.summary]).reasons.slice(0, 3).join(" | ");
  } else if (!localSourceOk) {
    smoke.reason = "candidate runner/components are not lineage-local";
  }
  const liveSideEffectsAfter = canarySideEffectSnapshot();
  const concurrentFleetLikely = liveFleetLikelyAlive();
  const liveSideEffects = {
    before: liveSideEffectsBefore,
    after: liveSideEffectsAfter,
    concurrentFleetLikely,
    ...sideEffectSnapshotUnchanged(liveSideEffectsBefore, liveSideEffectsAfter),
  };
  liveSideEffects.strictOk = liveSideEffects.ok;
  if (!liveSideEffects.ok && concurrentFleetLikely) {
    liveSideEffects.advisory = "live fleet was running, so canary isolation could not be proven; stop the fleet and retry";
  }

  return {
    protocol: "omega-rsi-source-canary/v0",
    startedAt,
    finishedAt: nowIso(),
    canaryRoot,
    runnerScript,
    componentDir,
    localSourceOk,
    syntax,
    smoke,
    liveSideEffects,
    ok: syntax.ok && localSourceOk && smoke.ok && smoke.taskSignalOk && smoke.gateOk === true && liveSideEffects.ok,
  };
}

// ── FITNESS CANARY (the real unblock) ─────────────────────────────────────────
// The smoke canary above only proves a candidate doesn't crash. This runs the candidate on N REAL
// held-out benchmark tasks so it ACCRUES honest, attributable fitness (rows stamped with its own
// childCommit), then reads the CHAMPION's already-accrued rows from the live ledger and decides by the
// paired CI selection (population-selection). Writes the verdict + the persisted score keyed by commit
// (the DGM metadata.json pattern) so the promote path consumes a real number instead of a throwaway.
// Sequential single subprocess → RAM-safe (one extra lane's worth, only while running).
function readJsonlRows(file, limit = Infinity) {
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    const take = Number.isFinite(limit) ? lines.slice(-limit) : lines;
    const out = [];
    for (const l of take) { try { out.push(JSON.parse(l)); } catch {} }
    return out;
  } catch { return []; }
}

function canaryTaskKey(row) {
  return String(row && row.benchmark || "?") + ":" + String(row && (row.task || row.taskId || row.id) || "");
}

function parseCanaryAttemptedTasks(logText, fallbackBenchmark = "arc", limit = Infinity) {
  const text = String(logText || "");
  const out = [];
  const seen = new Set();
  const add = (benchmark, task) => {
    const b = String(benchmark || fallbackBenchmark || "arc").toLowerCase();
    const t = String(task || "").replace(/\.json$/i, "").trim();
    if (!t || !/^(arc|tb2|swe|gaia|finance)$/.test(b)) return;
    const k = b + ":" + t;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ benchmark: b, task: t });
  };
  let m;
  const taskStart = /\[omega-org\]\s+task\s+([A-Za-z0-9_.:-]+)\s+\((arc|tb2|swe|gaia|finance)\)/gi;
  while ((m = taskStart.exec(text)) !== null) add(m[2], m[1]);
  const taskSummary = /\[omega-org\]\s+task\s+\d+\/\S+\s+([A-Za-z0-9_.:-]+):/gi;
  while ((m = taskSummary.exec(text)) !== null) add(fallbackBenchmark, m[1]);
  const oracleLine = /\[omega-org\]\s+(?:ORACLE|MEMBER-WALL|FINALIZER-TIMEOUT)[^(]*\((arc|tb2|swe|gaia|finance)\s+([^) \t]+)\)/gi;
  while ((m = oracleLine.exec(text)) !== null) add(m[1], m[2]);
  return out.slice(0, Math.max(0, Number(limit) || 0));
}

// A task the candidate ATTEMPTED but never wrote a ledger row for did NOT reach an oracle verdict — that is
// NO-DATA (the candidate ran out of canary budget / walled), NOT a failure. Scoring it "fail" would (a)
// manufacture a false regression vs a champion that solved it with full fleet time and (b) make the canary
// structurally always-hold. So every synthesized row is oracle:"skip" + canaryNoData:true; selection EXCLUDES
// no-data from the A/B (see selectionFromLedger). It still records candidateRowsAccrued>0 (we know it ran),
// just doesn't let a non-verdict count for or against promotion. Only REAL rows (a genuine solve or a genuine
// oracle-fail) drive the verdict — keeping the loop fail-closed AND able to promote a real solve.
function synthesizeCanaryFailureRows({ attempted = [], sourceCommit = null, reason = "", startedAt = null } = {}) {
  const r = String(reason || "");
  const infraLike = /\b(?:RESOURCE_EXHAUSTED|429|500|503|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|network|OOMKilled|container)\b/i.test(r);
  return attempted.map((t) => ({
    ts: nowIso(),
    benchmark: t.benchmark,
    team: "canary",
    task: t.task,
    recalled: false,
    fresh: true,
    memorySeeded: false,
    generation: null,
    solved: false,
    heldOutProven: false,
    entropy: null,
    membersWorked: 0,
    subSocieties: 0,
    grew: 0,
    meshDelivered: 0,
    candidates: 0,
    oracle: "skip",            // no-data: attempted but never reached an oracle verdict — never counts as a fail
    canaryNoData: true,        // selection EXCLUDES this from the paired/regression A/B
    forged: [],
    officialAligned: true,
    officialMetric: null,
    sourceCommit,
    matrixId: "fitness-canary",
    canarySynthetic: true,
    canaryStartedAt: startedAt || null,
    reason: (infraLike ? "fitness canary infra/no-data: " : "fitness canary no-data (attempted, no verdict): ") + r.slice(0, 220),
  }));
}

function ensureCanaryRowsForAttemptedTasks({ ledgerFile, rows = [], logText = "", runLog = null, benchmark = "arc", sourceCommit = null, startedAt = null, reason = "", sampleSize = 1 } = {}) {
  const existing = new Set(rows.map(canaryTaskKey));
  // Own the log read here: task-attempt lines ("[omega-org] task <id> (bench)") appear near the START of a
  // run, so ANY pre-truncated string a caller might hand us (e.g. textTail(log,4000)) silently drops them and
  // regresses this to 0 synthetic rows. When given a runLog PATH we read the whole file — callers pass a path,
  // never a size-capped string, so the truncation seam cannot be reintroduced from the call site.
  let text = String(logText || "");
  if (runLog) { try { text = readFileSync(runLog, "utf8"); } catch {} }
  const attempted = parseCanaryAttemptedTasks(text, benchmark, sampleSize);
  const missing = attempted.filter((t) => !existing.has(t.benchmark + ":" + t.task));
  const syntheticRows = synthesizeCanaryFailureRows({ attempted: missing, sourceCommit, startedAt, reason });
  if (syntheticRows.length) {
    try {
      for (const row of syntheticRows) appendFileSync(ledgerFile, JSON.stringify(row) + "\n");
    } catch {}
  }
  return {
    rows: [...rows, ...syntheticRows],
    attempted,
    syntheticRows,
  };
}

function materializeDetachedSourceClone({ commit, root, label = "champion" } = {}) {
  if (!commit) return { ok: false, reason: "missing commit" };
  const repo = resolve(root, "repo");
  rmSync(root, { recursive: true, force: true });
  mkdirSync(dirname(repo), { recursive: true });
  try {
    git(["clone", "--quiet", OMEGA_BARE, repo], { timeout: 300000, maxBuffer: 50 * 1024 * 1024 });
    gitRepo(repo, ["checkout", "--quiet", "--detach", commit], { timeout: 120000, maxBuffer: 20 * 1024 * 1024 });
    return { ok: true, label, repo, runnerScript: resolve(repo, RUNNER_REL) };
  } catch (e) {
    return { ok: false, label, repo, reason: textTail(String((e && e.stderr) || (e && e.message) || e), 1000) };
  }
}

function sourceFitnessLaneRuntimeEnv(benchmark, { budgetMs, maxTurns, canaryMode = "fitness" } = {}) {
  const bench = String(benchmark || "").trim().toLowerCase();
  const signalMode = canaryMode === "signal";
  const common = {
    OMEGA_ORG_HARD_PROBE: signalMode ? "1" : "0",
    OMEGA_ORG_BOUNDED_PROBE: signalMode ? "1" : "0",
    OMEGA_ORG_PROOF_PROBE: "0",
    OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: signalMode ? "1" : "0",
    OMEGA_ORG_CELL_MESH_PROTOCOL: "1",
  };
  if (bench === "tb2") {
    return {
      ...common,
      OMEGA_ORG_CELL_ROLE_TB2_WALL_MS: String(budgetMs),
      OMEGA_ORG_CELL_ROLE_TB2_TURNS: String(maxTurns),
      OMEGA_ORG_ROTATION_TB2_MEMBER_WALL_MS: String(budgetMs),
      OMEGA_ORG_ROTATION_TB2_TASK_CELL_WALL_MS: String(budgetMs),
      OMEGA_ORG_ROTATION_TB2_FINALIZE_MS: String(budgetMs),
      OMEGA_ORG_CELL_WAVE_TB2_CONCURRENCY: process.env.OMEGA_ORG_CELL_WAVE_TB2_CONCURRENCY || "8",
      OMEGA_TB2_VERIFIER_PROCESS_HYGIENE: "1",
    };
  }
  if (bench === "swe") {
    return {
      ...common,
      OMEGA_ORG_CELL_ROLE_SWE_WALL_MS: String(budgetMs),
      OMEGA_ORG_CELL_ROLE_SWE_TURNS: String(maxTurns),
      OMEGA_ORG_ROTATION_SWE_MEMBER_WALL_MS: String(budgetMs),
      OMEGA_ORG_ROTATION_SWE_TASK_CELL_WALL_MS: String(budgetMs),
      OMEGA_ORG_ROTATION_SWE_FINALIZE_MS: String(budgetMs),
      OMEGA_ORG_CELL_WAVE_SWE_CONCURRENCY: process.env.OMEGA_ORG_CELL_WAVE_SWE_CONCURRENCY || "8",
      OMEGA_SWE_REQUIRE_VERIFY: "1",
      SWE_PRO_CONTAINER_MEMORY: process.env.SWE_PRO_CONTAINER_MEMORY || "2g",
    };
  }
  return common;
}

function sourceFitnessCanaryLaneEnv({
  canaryRoot,
  lane,
  sourceRepo,
  coreRoot,
  coreDist,
  sourceCommit,
  benchmark,
  sampleSize,
  budgetMs,
  maxTurns,
  pin = null,
  startedAt,
  proposal = null,
  canaryMode = "fitness",
  gradingBaseCommit = null,
} = {}) {
  const laneRoot = lane === "candidate" ? canaryRoot : resolve(canaryRoot, lane);
  const env = {
    ...sourceFitnessCanaryRuntimeEnv(process.env, { proposal, benchmark }),
    OMEGA_LIVE_REPO: sourceRepo, OMEGA_CORE_ROOT: coreRoot, OMEGA_CORE_DIST: coreDist,
    OMEGA_CTX: CTX, OMEGA_CANONICAL_RUNS: RUNS,
    OMEGA_BRAIN_DIR: lane === "candidate" ? resolve(canaryRoot, "omega-brain") : resolve(laneRoot, "omega-brain"),
    OMEGA_ORG_LEDGER: lane === "candidate" ? resolve(canaryRoot, "omega-org.ledger.jsonl") : resolve(laneRoot, "omega-org.ledger.jsonl"),
    OMEGA_ORG_AUDIT_LEDGER: lane === "candidate" ? resolve(canaryRoot, "omega-org.audit.jsonl") : resolve(laneRoot, "omega-org.audit.jsonl"),
    OMEGA_ORG_RECALL_LEDGER: lane === "candidate" ? resolve(canaryRoot, "omega-org.recall.jsonl") : resolve(laneRoot, "omega-org.recall.jsonl"),
    OMEGA_ORG_MESH_FILE: lane === "candidate" ? resolve(canaryRoot, "omega-org.mesh.json") : resolve(laneRoot, "omega-org.mesh.json"),
    OMEGA_MATRIX_SOURCE_COMMIT: sourceCommit,
    OMEGA_ORG_BENCHMARK: benchmark, OMEGA_BENCH_TEAMS: "1", OMEGA_BENCH_TEAM_ID: "0",
    TEAM_ID: "0", NUM_TEAMS: "1",
    OMEGA_ORG_SELECTED_BENCHMARKS: benchmark,
    OMEGA_MATRIX_SOCIETY_MODE: "",
    OMEGA_MATRIX_POPULATION_SLOT_IDS: "",
    OMEGA_ORG_TASK_ATTEMPT_STORE: "",
    OMEGA_ORG_CANDIDATE_CHECKPOINT: "",
    OMEGA_ORG_STOP_FILE: lane === "candidate" ? resolve(canaryRoot, "omega-org.stop") : resolve(laneRoot, "omega-org.stop"),
    OMEGA_ORG_MAX_TASKS: String(sampleSize),
    OMEGA_ORG_MAXTURNS: String(maxTurns),
    OMEGA_ORG_BUDGET_MS: budgetMs, OMEGA_ORG_LIGHT_BUDGET_MS: budgetMs,
    OMEGA_ORG_PER_SUBTASK_MS: budgetMs, OMEGA_ORG_LIGHT_WALL_MS: budgetMs,
    OMEGA_ORG_ARC_WALL_MS: budgetMs,
    OMEGA_ORG_HEAVY_WALL_MS: budgetMs,
    OMEGA_ORG_HEAVY_BUDGET_MS: budgetMs,
    OMEGA_ORG_HEAVY_NESTED_AGENT_MS: budgetMs,
    OMEGA_ORG_HEAVY_AGENT_MAXTURNS: String(maxTurns),
    OMEGA_ORG_ACTIVE_LEASE_MS: budgetMs,
    OMEGA_ORG_FINALIZE_MS: budgetMs,
    ...sourceFitnessLaneRuntimeEnv(benchmark, { budgetMs, maxTurns, canaryMode }),
    OMEGA_ORG_EXIT_ON_MEMBER_WALL: "0",
    OMEGA_ORG_EARLY_CERTIFY: "1",
    OMEGA_ORG_DECOMPOSE: "1",
    OMEGA_ORG_FRESH_COVERAGE: "1",
    OMEGA_GEM_CEIL: process.env.OMEGA_GEM_CEIL || "8",
    OMEGA_GEM_EFFORT: process.env.OMEGA_GEM_EFFORT || "high",
    OMEGA_ORG_DEBUG: "0",
    OMEGA_TOOL_CWD: laneRoot,
    OMEGA_MATRIX_ID: "fitness-canary",
    OMEGA_GOVERNANCE_FILE: resolve(RUNS, "governance-feedback.md"),
    OMEGA_ORG_SOURCE_PATCH_TOOL: "0", OMEGA_ORG_SELF_REWRITE: "0", OMEGA_ORG_DIRECT_SELF_REWRITE: "0",
    OMEGA_ORG_SELF_HEAL: "0", OMEGA_ORG_PERSIST_FLEET: "0",
    OMEGA_FLEET_RUN_STARTED_AT: startedAt,
    ...((pin && pin.env) || {}),
    // C3b 2a: both lanes grade with the champion commit's grading service (same grading code on both sides). The gate
    // grades each lane's recorded answers again (runSourceFitnessCanaryLane) and counts only that.
    ...canaryGradingEnv(gradingBaseCommit, { answersFile: resolve(laneRoot, GRADED_ANSWERS_FILE) }),
  };
  return { laneRoot, env };
}

function parseCanaryLedgerMonitorSummary(stdout = "") {
  const lines = String(stdout || "").split("\n").filter(Boolean).reverse();
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row && row.protocol === "omega-canary-ledger-monitor/v0") return row;
    } catch {}
  }
  return null;
}

function runSourceFitnessCanaryLane({
  label,
  runnerScript,
  cwd,
  sourceRepo,
  coreRoot,
  coreDist,
  sourceCommit,
  benchmark,
  sampleSize,
  budgetMs,
  maxTurns,
  runTimeout,
  canaryRoot,
  startedAt,
  pin = null,
  proposal = null,
  canaryMode = "fitness",
  gradingBaseCommit = null,
  gradingInputs = null,
} = {}) {
  const { laneRoot, env } = sourceFitnessCanaryLaneEnv({
    canaryRoot,
    lane: label,
    sourceRepo,
    coreRoot,
    coreDist,
    sourceCommit,
    benchmark,
    sampleSize,
    budgetMs,
    maxTurns,
    pin,
    startedAt,
    proposal,
    canaryMode,
    gradingBaseCommit,
  });
  mkdirSync(laneRoot, { recursive: true });
  // C3b 2a close: the data files' digests from before the first lane of this canary (else taken now, before this lane).
  const inputs = gradingInputs || recordGradingInputs({ env });
  const ledgerFile = env.OMEGA_ORG_LEDGER;
  const runLog = label === "candidate" ? resolve(canaryRoot, "candidate-run.log") : resolve(laneRoot, label + "-run.log");
  const run_ = { ok: false, reason: null, stdoutTail: "", monitor: null };
  const argv = [runnerScript, ...((pin && Array.isArray(pin.argv)) ? pin.argv : [])];
  // The candidate's runner child runs in the behaviour sandbox (known issue #84); the champion's pinned code is the gate's own and does not.
  const sandbox = label === "candidate" ? runSandboxedCandidateChild({ runnerScript, argvExtra: argv.slice(1), cwd, env, laneRoot, sourceRepo, coreRoot, coreDist, runTimeout, runLog }) : null;
  if (sandbox !== null) {
    run_.ok = true; run_.sandbox = { label, verdict: sandbox.verdict };
    if (sandbox.verdict !== "ok" && sandbox.verdict !== "candidate_failed") run_.reason = label + " " + sandbox.verdict;
    else if (sandbox.verdict === "candidate_failed") run_.reason = label + " exited " + String(sandbox.exitCode);
    run_.stdoutTail = textTail(String(sandbox.stdout || ""), 4000);
  } else
  try {
    const res = spawnSync(process.execPath, [CANARY_LEDGER_MONITOR], {
      timeout: Math.max(runTimeout + 60_000, runTimeout),
      env: {
        ...env,
        OMEGA_LEDGER_MONITOR_ARGV_JSON: JSON.stringify(argv),
        OMEGA_LEDGER_MONITOR_CWD: cwd,
        OMEGA_LEDGER_MONITOR_LEDGER_FILE: ledgerFile,
        OMEGA_LEDGER_MONITOR_LOG_FILE: runLog,
        OMEGA_LEDGER_MONITOR_STOP_FILE: env.OMEGA_ORG_STOP_FILE,
        OMEGA_LEDGER_MONITOR_SAMPLE_SIZE: String(sampleSize),
        OMEGA_LEDGER_MONITOR_TIMEOUT_MS: String(runTimeout),
        OMEGA_LEDGER_MONITOR_POLL_MS: process.env.OMEGA_SOURCE_CANARY_POLL_MS || "1000",
        OMEGA_LEDGER_MONITOR_STOP_GRACE_MS: process.env.OMEGA_SOURCE_CANARY_STOP_GRACE_MS || "15000",
      },
      cwd: SOURCE_ROOT,
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    run_.ok = true;
    run_.monitor = parseCanaryLedgerMonitorSummary(res.stdout);
    if (res.error) run_.reason = textTail(String(res.error.message || res.error), 400);
    else if (run_.monitor && run_.monitor.reason) run_.reason = run_.monitor.reason;
    else if (res.status && res.status !== 0) run_.reason = label + " exited " + res.status + (res.signal ? " (" + res.signal + ")" : "");
    if (!run_.monitor && res.stderr) run_.reason = textTail(String(res.stderr), 800) || run_.reason;
    try { run_.stdoutTail = textTail(readFileSync(runLog, "utf8"), 4000); } catch {}
  } catch (e) {
    run_.ok = true; run_.reason = textTail(String((e && e.message) || e), 400);
  }
  let rows = readJsonlRows(ledgerFile).map((r) => ({ ...r, sourceCommit }));
  const signal = ensureCanaryRowsForAttemptedTasks({
    ledgerFile,
    rows,
    runLog,
    logText: run_.stdoutTail,
    benchmark,
    sourceCommit,
    startedAt,
    reason: run_.reason || label + " exited before writing a benchmark ledger row",
    sampleSize,
  });
  rows = signal.rows;
  // C3b 2a follow-up: the rows the canary counts are the gate's: the answers the runner recorded, graded by a service the
  // gate starts from the pinned base (gate-grading.mjs). The runner's rows stay as runnerRows, a cross-check.
  const gate = gateGradeLane({ lane: label, rows, answersFile: env.OMEGA_GRADING_ANSWERS_FILE, commit: gradingBaseCommit, gitDir: OMEGA_BARE, env, recordFile: resolve(laneRoot, GATE_GRADES_FILE), inputs });
  return {
    label,
    laneRoot,
    gradingInputs: inputs,
    ledgerFile,
    runLog,
    run: run_,
    rows: gate.rows,
    runnerRows: rows,
    gateGrading: gate.summary,
    attempted: signal.attempted,
    syntheticRows: signal.syntheticRows,
    pinned: pin || null,
    sandbox: run_.sandbox || null,
  };
}

// Runs the candidate's runner child under the behaviour sandbox. The candidate's lane files come back to laneRoot for the gate to grade;
// the run log is written here, from the capped text. Returns the sandbox result ({ verdict, stdout, exitCode, ... }). A broken wrapper is a
// hold (sandbox_unavailable: cli), never an unsandboxed run.
function runSandboxedCandidateChild({ runnerScript, argvExtra, cwd, env, laneRoot, sourceRepo, coreRoot, coreDist, runTimeout, runLog }) {
  // The value-free startup self-check: which mechanism is active (or why none is), logged once per process.
  if (!globalThis.__omegaSandboxLogged) { globalThis.__omegaSandboxLogged = true; try { console.error("[rsi-git-matrix] " + sandboxStartupLine()); } catch {} }
  const request = candidateLaneRequest({ runnerScript, argvExtra, cwd, env, repoRoot: SOURCE_ROOT, coreRoot, coreDist, laneRoot, wallMs: runTimeout });
  const result = runCandidateLaneSync(request, { timeoutMs: runTimeout + 120_000 });
  try { writeFileSync(runLog, String(result.stdout || "") + String(result.stderr || "")); } catch {}
  return result;
}

// The proposal the fitness canary's policy judges: its recorded paths plus git's view of its candidate commit (C3b round 2),
// so a row that records fewer paths than its commit touches cannot pick a profile or a benchmark.
function canaryJudgedProposal(proposal, gitView) {
  return { ...proposal, touchedFiles: [...new Set([...(proposal.touchedFiles || []), ...(gitView && gitView.ok ? gitView.paths : [])])] };
}

/**
 * C3b round 3: the benchmarks a proposal's fitness canary runs on, from its diff (recorded paths plus git's view of the
 * candidate commit; selectSourceFitnessCanaryBenchmark), never from its benchmark field or text. The controller runs one
 * canary per benchmark and holds unless every one promotes.
 */
export function sourceFitnessCanaryBenchmarks(proposal) {
  const view = candidateCommitTouchedPaths(proposal || {});
  return { ...selectSourceFitnessCanaryBenchmark(canaryJudgedProposal(proposal || {}, view), { env: process.env }), gitPathsOk: view.ok === true };
}

export function runSourceFitnessCanary(proposal, { sampleSize = null, benchmark = null, timeoutMs = null } = {}) {
  const startedAt = nowIso();
  const candidateCommit = proposal.childCommit;
  const optOutRefusal = canaryIntrinsicMutationRefusal(process.env);
  if (optOutRefusal) return { protocol: "omega-rsi-fitness-canary/v0", ok: false, promote: false, verdict: "hold", reason: optOutRefusal, candidateCommit, championCommit: null };
  const championCommit = currentSourceLiveCommit();
  const canaryRoot = resolve(RSI_ROOT, "fitness-canary", proposal.proposalId);
  const runnerScript = proposal.runnerScript || resolve(proposal.worktreeRepo || "", RUNNER_REL);
  const componentDir = resolve(dirname(runnerScript), "../components");
  const sourceRepo = proposal.sourceRepo || OMEGA_REPO;
  const coreRoot = process.env.OMEGA_CORE_ROOT || inferCoreRoot(sourceRepo);
  const coreDist = resolveOmegaCoreDist({ env: process.env, liveRepo: sourceRepo, coreRoot });
  const localSourceOk = !!proposal.worktreeRepo && runnerScript.startsWith(resolve(proposal.worktreeRepo) + "/") && existsSync(componentDir);
  if (!localSourceOk) return { protocol: "omega-rsi-fitness-canary/v0", ok: false, reason: "candidate runner/components not lineage-local", candidateCommit, championCommit };
  if (!championCommit || championCommit === candidateCommit) return { protocol: "omega-rsi-fitness-canary/v0", ok: false, reason: "no distinct champion to compare against", candidateCommit, championCommit };
  // C3b: never run a candidate whose commit the source-path firewall refuses or cannot read (git's view, not the row).
  const firewallPaths = candidateCommitTouchedPaths(proposal);
  const firewallDenied = firewallPaths.ok ? hardDeniedSourceFiles([...(proposal.touchedFiles || []), ...firewallPaths.paths]) : [];
  if (!firewallPaths.ok || firewallDenied.length) {
    return {
      protocol: "omega-rsi-fitness-canary/v0", ok: false, promote: false, verdict: "hold", candidateCommit, championCommit,
      reason: "source-path firewall: " + (firewallPaths.ok ? "hard-denied file(s) " + firewallDenied.join(", ") : "touched paths unknown (" + firewallPaths.reason + ")"),
    };
  }

  // C3b ROUND 3: the benchmark comes from the diff (recorded paths plus git's view), never from the proposal's benchmark
  // field or text; a caller may name one only from that set (the controller runs each). Every self-edit gets the fitness
  // profile; the operator's switch can force the signal profile (or a benchmark), and each override is recorded in the
  // governance ledger.
  const judged = canaryJudgedProposal(proposal, firewallPaths);
  const benchmarkSelection = selectSourceFitnessCanaryBenchmark(judged, { env: process.env });
  if (benchmark == null || benchmark === "") benchmark = benchmarkSelection.benchmark;
  benchmark = String(benchmark).trim().toLowerCase();
  if (!benchmarkSelection.benchmarks.includes(benchmark)) {
    return {
      protocol: "omega-rsi-fitness-canary/v0", ok: false, promote: false, verdict: "hold", candidateCommit, championCommit, benchmark,
      benchmarkSelection, reason: "the canary benchmark " + benchmark + " is not one the change's files map to (" + benchmarkSelection.benchmarks.join(", ") + ")",
    };
  }
  rmSync(canaryRoot, { recursive: true, force: true });
  mkdirSync(canaryRoot, { recursive: true });
  const canaryMode = sourceFitnessCanaryMode({ proposal: judged, benchmark, env: process.env });
  const overrideContext = { proposalId: proposal.proposalId || null, candidateCommit, benchmark };
  if (canaryMode.override) recordOperatorOverride(GOVERNANCE_LEDGER, { key: canaryMode.override.key, value: canaryMode.override.value, decision: "fitness canary profile " + canaryMode.mode, context: overrideContext });
  if (benchmarkSelection.override) recordOperatorOverride(GOVERNANCE_LEDGER, { key: benchmarkSelection.override.key, value: benchmarkSelection.override.value, decision: "fitness canary benchmark " + benchmark, context: overrideContext });
  const effectiveSampleSize = sourceFitnessCanarySampleSize({ benchmark, requested: sampleSize, env: process.env, proposal: judged });
  const perTaskMs = sourceFitnessCanaryTaskMs({ benchmark, env: process.env, proposal: judged });
  const maxTurns = sourceFitnessCanaryMaxTurns({ benchmark, env: process.env, proposal: judged });
  const budgetMs = String(perTaskMs);
  const runTimeout = sourceFitnessCanaryRunTimeoutMs({ benchmark, sampleSize: effectiveSampleSize, timeoutMs, env: process.env, proposal: judged });
  // Spawn with stdout/stderr going DIRECTLY to files and stdin IGNORED — exactly how the fleet spawns lanes.
  // The canary reads the LEDGER file for signal, not stdout, so debug output stays off.
  const candidateLane = runSourceFitnessCanaryLane({
    label: "candidate",
    runnerScript,
    cwd: proposal.worktreeRepo || sourceRepo,
    sourceRepo,
    coreRoot,
    coreDist,
    sourceCommit: candidateCommit,
    benchmark,
    sampleSize: effectiveSampleSize,
    budgetMs,
    maxTurns,
    runTimeout,
    canaryRoot,
    startedAt,
    proposal: judged,
    canaryMode: canaryMode.mode,
    gradingBaseCommit: championCommit,
  });
  const candidateRows = candidateLane.rows;
  const pairing = sourceFitnessCanaryPinnedTaskEnv(candidateLane.attempted, { benchmark, sampleSize: effectiveSampleSize });
  let championLane = {
    label: "champion",
    skipped: true,
    reason: pairing.pinned ? "not-run" : "no pinned candidate tasks",
    rows: [],
    attempted: [],
    syntheticRows: [],
    run: { ok: false, reason: null, stdoutTail: "" },
    pinned: pairing,
  };
  if (pairing.pinned) {
    const championClone = materializeDetachedSourceClone({
      commit: championCommit,
      root: resolve(canaryRoot, "champion-source"),
      label: "champion",
    });
    if (championClone.ok) {
      championLane = runSourceFitnessCanaryLane({
        label: "champion",
        runnerScript: championClone.runnerScript,
        cwd: championClone.repo,
        sourceRepo,
        coreRoot,
        coreDist,
        sourceCommit: championCommit,
        benchmark,
        sampleSize: Math.max(1, pairing.tasks.length || effectiveSampleSize),
        budgetMs,
        maxTurns,
        runTimeout,
        canaryRoot,
        startedAt,
        pin: pairing,
        proposal: judged,
        canaryMode: canaryMode.mode,
        gradingBaseCommit: championCommit,
        gradingInputs: candidateLane.gradingInputs,
      });
    } else {
      championLane = {
        ...championLane,
        reason: "champion clone failed: " + String(championClone.reason || "unknown").slice(0, 300),
        clone: championClone,
      };
    }
  }
  const sel = selectionFromLedger({ ledgerRows: [...candidateRows, ...championLane.rows], championCommit, candidateCommit });
  // C3b 2a follow-up: any lane whose runner rows disagree with the gate's own grading holds the candidate (named).
  // Known issue #84: a candidate whose sandboxed runner child was denied, limited or could not start is held (fixed, value-free reason).
  const policyVerdict = applySandboxHold(applyGateGradingHold(sourceFitnessCanaryVerdict({
    proposal: judged,
    benchmark,
    selection: sel,
    candidateRows,
    championRows: championLane.rows,
    env: process.env,
  }), [candidateLane.gateGrading, championLane.gateGrading]), candidateLane.sandbox ? [candidateLane.sandbox] : [{ label: "candidate", verdict: "sandbox_unavailable: not-run" }]);
  const verdict = {
    protocol: "omega-rsi-fitness-canary/v0", startedAt, finishedAt: nowIso(),
    proposalId: proposal.proposalId, candidateCommit, championCommit, benchmark, sampleSize: effectiveSampleSize,
    gradingBaseCommit: championCommit,
    gateGrading: { hold: policyVerdict.gateGradingHold === true, candidate: candidateLane.gateGrading || null, champion: championLane.gateGrading || null },
    behaviourSandbox: { hold: policyVerdict.sandboxHold === true, candidate: candidateLane.sandbox || null },
    sourceCanaryMode: policyVerdict.sourceCanaryMode,
    sourceCanaryModeReason: policyVerdict.sourceCanaryModeReason,
    sourceCanaryModeOverride: canaryMode.override || null,
    benchmarkSelection: { benchmarks: benchmarkSelection.benchmarks, reason: benchmarkSelection.reason, byFile: benchmarkSelection.byFile, override: benchmarkSelection.override || null },
    candidateRowsAccrued: candidateRows.length,
    championRowsAccrued: championLane.rows.length,
    candidateRealRows: policyVerdict.candidateRealRows,
    championRealRows: policyVerdict.championRealRows,
    candidatePassRows: policyVerdict.candidatePassRows,
    championPassRows: policyVerdict.championPassRows,
    attemptedTasks: candidateLane.attempted.map((t) => t.benchmark + ":" + t.task),
    championAttemptedTasks: (championLane.attempted || []).map((t) => t.benchmark + ":" + t.task),
    syntheticRows: candidateLane.syntheticRows.length,
    championSyntheticRows: (championLane.syntheticRows || []).length,
    run: candidateLane.run,
    championRun: championLane.skipped ? { skipped: true, reason: championLane.reason, pinned: pairing } : championLane.run,
    pairing,
    pairedTasks: policyVerdict.pairedTasks,
    candidateOnlyTasks: policyVerdict.candidateOnlyTasks || 0,
    selectionMode: policyVerdict.selectionMode || "paired",
    championFitness: policyVerdict.championFitness,
    candidateFitness: policyVerdict.candidateFitness,
    b: policyVerdict.b,
    c: policyVerdict.c,
    newSolves: policyVerdict.newSolves || [],
    regressions: policyVerdict.regressions || [],
    signalPromote: policyVerdict.signalPromote === true,
    signalDelta: policyVerdict.signalDelta || 0,
    verdict: policyVerdict.verdict, promote: policyVerdict.promote === true, reason: policyVerdict.reason,
    ok: candidateRows.length > 0 && (!pairing.pinned || championLane.rows.length > 0),
  };
  // persist keyed by commit — the DGM metadata pattern; the promote path reads THIS, not a throwaway.
  try { appendFileSync(resolve(RSI_ROOT, "fitness-canary-verdicts.jsonl"), JSON.stringify(verdict) + "\n"); } catch {}
  return verdict;
}

export function proposeSourcePatch({
  diff,
  rationale = "",
  expectedMetricDelta = null,
  riskClass = "ordinary",
  verificationPlan = "",
  rollbackPlan = "",
  touchedFiles = [],
  proposer = "omega-org",
  benchmark = null,
  task = null,
  sourceRepo = OMEGA_REPO,
  // dryRun: check provenance admissibility read-only before running the FULL
  // apply+structure gate in a throwaway worktree. An unavailable provenance
  // directory fails closed. Report checks WITHOUT writing ledger rows or pushing a child
  // branch. Lets the proposer iterate to a passing patch inside one member
  // turn instead of burning a ledgered rejection per contract clause.
  dryRun = false,
} = {}) {
  ensureRsiGitStore({ sourceRepo });
  const patch = String(diff || "");
  // (a) git's own parse of the patch, in the store that holds the base (C3b). The gate is decided again on the union
  // with (b), the applied tree (dry run) or the candidate commit (submission), once those exist.
  const applyView = patch.trim() ? gitPatchTouchedPaths({ patch, gitDir: OMEGA_BARE }) : null;
  const proposalId = (dryRun ? "dry-" : "src-") + nowIso().replace(/[^0-9T]/g, "").slice(0, 15) + "-" + sha256(patch + rationale + proposer).slice(0, 10);
  let pathGate = decideSourcePaths({ patch, touchedFiles, views: [applyView] });
  let candidateView = null;
  const pathFields = () => ({
    touchedFiles: pathGate.files,
    pathGate,
    touchedPathEvidence: { gitApply: ledgerPathView(applyView), candidate: ledgerPathView(candidateView) },
  });
  const ledger = (rec) => {
    if (dryRun) return rec;
    if (rec.decision === "candidate-ready" || rec.decision === "amendment-ready") {
      try { recordSourceProposalProvenance(rec); }
      catch {
        // Pre-execution admission does not replace the immutable final child
        // binding. Retain the historical held-row recovery shape on final failure.
        rec.provenanceHeldDecision = rec.decision;
        rec.decision = "rejected";
        rec.reason = "controller proposer provenance: final binding unavailable, unauthorized, corrupt or conflicting";
        rec.needsMatrixPromotion = false;
        rec.promotionCommand = null;
      }
    }
    appendJsonl(SOURCE_LEDGER, rec);
    appendJsonl(BRAIN_SOURCE_LEDGER, rec);
    return rec;
  };
  const common = {
    protocol: "omega-rsi-source-proposal/v0",
    ts: nowIso(),
    proposalId,
    proposer,
    proposerGenome: proposingGenomeFromEnvironment(process.env),   // C3b round 3: the genome the change comes from (not only the member)
    benchmark,
    task,
    rationale: String(rationale || "").slice(0, 4000),
    expectedMetricDelta,
    riskClass,
    verificationPlan: String(verificationPlan || "").slice(0, 4000),
    rollbackPlan: String(rollbackPlan || "").slice(0, 4000),
    ...pathFields(),
    patchHash: sha256(patch),
    sourceBaseRef: "refs/heads/rsi/source/live",
    sourceBaseCommit: git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/live"], { timeout: 30000 }),
  };

  if (!patch.trim()) {
    const rec = { ...common, decision: dryRun ? "dry-run-fail" : "rejected", reason: "empty diff", dryRun: dryRun === true };
    return ledger(rec);
  }
  // A firewall hit on any known path refuses now. A patch git could not parse is refused after the preflight, so a
  // malformed diff still gets the preflight's repair feedback.
  if (!pathGate.allowed && (pathGate.gitKnown || pathGate.decision === "hard-deny")) {
    const rec = { ...common, decision: dryRun ? "dry-run-fail" : pathGate.decision, reason: pathGate.reasons.join("; "), dryRun: dryRun === true };
    return ledger(rec);
  }
  const patchPreflight = validateUnifiedDiffText(patch);
  if (!patchPreflight.ok) {
    const reason = "diff preflight rejected: " + String(patchPreflight.reason || "malformed unified diff").slice(0, 2800);
    const rec = {
      ...common,
      decision: dryRun ? "dry-run-fail" : "rejected",
      reason,
      preflightRejected: true,
      dryRun: dryRun === true,
      applyOk: false,
      applyReason: reason,
      syntaxOk: false,
      syntaxChecks: [],
      commitOk: false,
      commitReason: "",
      childCommit: null,
      needsMatrixPromotion: false,
      promotionCommand: null,
    };
    return ledger(rec);
  }
  if (!pathGate.allowed) {
    const rec = { ...common, decision: dryRun ? "dry-run-fail" : pathGate.decision, reason: pathGate.reasons.join("; "), dryRun: dryRun === true };
    return ledger(rec);
  }

  const proposerRef = safeRefPart(proposer);
  const branch = "rsi/agent/" + proposerRef + "/gen/" + proposalId;
  const worktreeLane = dryRun ? "dryrun" : "source";
  const worktreeRepo = resolve(WORKTREE_ROOT, worktreeLane, proposalId, "repo");
  rmSync(resolve(WORKTREE_ROOT, worktreeLane, proposalId), { recursive: true, force: true });
  mkdirSync(dirname(worktreeRepo), { recursive: true });
  git(["clone", "--quiet", OMEGA_BARE, worktreeRepo], { timeout: 300000, maxBuffer: 50 * 1024 * 1024 });
  gitRepo(worktreeRepo, ["checkout", "-B", branch, "origin/rsi/source/live"], { timeout: 120000 });

  let applyOk = false;
  let applyReason = "";
  try {
    gitRepo(worktreeRepo, ["apply", "--check", "--whitespace=nowarn", "-"], { input: patch, timeout: 120000, maxBuffer: 20 * 1024 * 1024 });
    gitRepo(worktreeRepo, ["apply", "--whitespace=nowarn", "-"], { input: patch, timeout: 120000, maxBuffer: 20 * 1024 * 1024 });
    applyOk = true;
  } catch (e) {
    applyReason = String((e && e.stderr) || (e && e.message) || e).slice(0, 3000);
  }

  // (b) for the gate before any structural check: the applied tree, everything `git add --all` would commit.
  if (applyOk) {
    try {
      gitRepo(worktreeRepo, ["add", "--all"], { timeout: 60000 });
      candidateView = gitStagedTouchedPaths({ base: common.sourceBaseCommit, cwd: worktreeRepo });
    } catch (e) {
      candidateView = { source: "applied-tree", ok: false, paths: [], reason: "git add --all failed: " + String((e && e.stderr) || (e && e.message) || e).slice(0, 600) };
    }
    pathGate = decideSourcePaths({ patch, touchedFiles, views: [applyView, candidateView] });
    if (!pathGate.allowed) {
      rmSync(resolve(WORKTREE_ROOT, worktreeLane, proposalId), { recursive: true, force: true });
      const rec = {
        ...common,
        ...pathFields(),
        decision: dryRun ? "dry-run-fail" : pathGate.decision,
        reason: pathGate.reasons.join("; "),
        dryRun: dryRun === true,
        applyOk,
        applyReason,
        syntaxOk: false,
        syntaxChecks: [],
        commitOk: false,
        commitReason: "",
        childCommit: null,
        needsMatrixPromotion: false,
        promotionCommand: null,
      };
      return ledger(rec);
    }
  }

  // Keep path/apply diagnostics first, but never execute even a structural
  // candidate check until controller admission succeeds. In particular a dry
  // run cannot bypass this boundary, and a future operator approval cannot
  // retroactively authorize code that already ran.
  if (applyOk) {
    try {
      sourceProvenanceStore().preflight(common, {
        observedGenome: proposingGenomeFromEnvironment(process.env), dryRun: dryRun === true,
      });
    } catch {
      rmSync(resolve(WORKTREE_ROOT, worktreeLane, proposalId), { recursive: true, force: true });
      return ledger({
        ...common, ...pathFields(),
        decision: dryRun ? "dry-run-fail" : "rejected", dryRun: dryRun === true,
        provenanceRejected: true,
        // Do not copy parser/I/O error text from untrusted stored bytes into a ledger.
        reason: "controller proposer provenance: admission unavailable, unauthorized, corrupt or conflicting",
        applyOk, applyReason, syntaxOk: false, syntaxChecks: [],
        commitOk: false, commitReason: "", childCommit: null,
        needsMatrixPromotion: false, promotionCommand: null,
      });
    }
  }

  const syntax = applyOk ? validateTouchedSourceStructure(worktreeRepo, pathGate.files, {
    rationale,
    verificationPlan,
    rollbackPlan,
  }) : { ok: false, checks: [] };
  const status = applyOk ? gitRepo(worktreeRepo, ["status", "--porcelain"], { timeout: 30000 }) : "";
  let childCommit = null;
  let noteOk = false;
  let commitOk = false;
  let commitReason = "";

  if (dryRun) {
    const wouldCommit = applyOk && syntax.ok && Boolean(status.trim());
    if (applyOk && !status.trim()) commitReason = "patch applied with no tree changes";
    rmSync(resolve(WORKTREE_ROOT, worktreeLane, proposalId), { recursive: true, force: true });
    return {
      ...common,
      ...pathFields(),
      decision: wouldCommit ? "dry-run-pass" : "dry-run-fail",
      dryRun: true,
      branch: null,
      worktreeRepo: null,
      applyOk,
      applyReason,
      syntaxOk: syntax.ok,
      syntaxChecks: syntax.checks,
      commitOk: false,
      commitReason,
      childCommit: null,
      needsMatrixPromotion: false,
      promotionCommand: null,
      reason: wouldCommit
        ? "dry run passed the full gate (path + preflight + apply + syntax + exports + selftests + contracts); resubmit without dryRun to create the child lineage"
        : "dry run failed; repair every failing check below before the real proposal",
    };
  }

  let pathRefused = false;
  if (applyOk && syntax.ok && status.trim()) {
    try {
      gitRepo(worktreeRepo, ["add", "--all"], { timeout: 60000 });
      gitRepo(worktreeRepo, ["commit", "-m", "rsi source proposal " + proposalId], { timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
      const commit = gitRepo(worktreeRepo, ["rev-parse", "HEAD"], { timeout: 30000 });
      // (b) the candidate commit itself, decided before the child branch is pushed: nothing the firewall refuses
      // leaves this worktree.
      candidateView = gitCommitTouchedPaths({ base: common.sourceBaseCommit, commit, cwd: worktreeRepo });
      pathGate = decideSourcePaths({ patch, touchedFiles, views: [applyView, candidateView] });
      if (!pathGate.allowed) {
        pathRefused = true;
        commitReason = "candidate commit " + commit.slice(0, 12) + " not pushed: " + pathGate.reasons.join("; ").slice(0, 2800);
      } else {
        childCommit = commit;
        gitRepo(worktreeRepo, ["push", "origin", "HEAD:refs/heads/" + branch], { timeout: 300000, maxBuffer: 20 * 1024 * 1024 });
        commitOk = true;
      }
    } catch (e) {
      commitReason = String((e && e.stderr) || (e && e.message) || e).slice(0, 3000);
    }
  } else if (applyOk && !status.trim()) {
    commitReason = "patch applied with no tree changes";
  }

  // VERIFICATION-PLAN HONESTY (2026-07-03): a live proposal (src-20260703T044639) claimed its
  // verificationPlan "ran rsi/runtime/swe-adapter_test.mjs which passes cleanly" — that file does
  // not exist. Free-text plans are never executed, so a fabricated claim sailed to amendment-ready.
  // Reject any proposal whose plan cites a repo-path code artifact that is absent from the CHILD
  // worktree (the touched files, which DO exist post-apply, are always allowed).
  const vplan = commitOk ? verificationPlanArtifactsPresent(worktreeRepo, verificationPlan, pathGate.files) : { ok: true, missing: [] };
  const decision = pathRefused
    ? pathGate.decision
    : commitOk
    ? (vplan.ok ? (pathGate.decision === "amendment-required" ? "amendment-ready" : "candidate-ready") : "rejected")
    : "rejected";
  const rec = {
    ...common,
    ...pathFields(),
    decision,
    branch,
    worktreeRepo,
    runnerScript: resolve(worktreeRepo, RUNNER_REL),
    applyOk,
    applyReason,
    syntaxOk: syntax.ok,
    syntaxChecks: syntax.checks,
    verificationPlanOk: vplan.ok,
    ...(vplan.missing.length ? { verificationPlanMissingArtifacts: vplan.missing } : {}),
    commitOk,
    commitReason: commitOk && !vplan.ok ? "verificationPlan cites nonexistent artifact(s): " + vplan.missing.join(", ") : commitReason,
    childCommit,
    needsMatrixPromotion: commitOk && vplan.ok,
    promotionCommand: commitOk && vplan.ok ? "node omega-matrix.mjs promote-source --proposal-id " + proposalId + " --restart" : null,
  };
  if (commitOk && !vplan.ok) rec.reason = "verificationPlan references artifacts absent from the child worktree (fabricated verification): " + vplan.missing.join(", ");
  if (pathRefused) rec.reason = pathGate.reasons.join("; ");

  if (commitOk && childCommit) {
    try {
      git(["--git-dir", OMEGA_BARE, "notes", "--ref=refs/notes/rsi/fitness", "add", "-f", "-m", JSON.stringify(rec, null, 2), childCommit], {
        timeout: 120000,
        maxBuffer: 5 * 1024 * 1024,
      });
      noteOk = true;
    } catch {}
    rec.gitNoteOk = noteOk;
  }
  return ledger(rec);
}

// §15 #4 — the source-promotion gate as a PURE conjunction (fail-closed). A candidate's CODE is promoted only if
// EVERY condition holds; any single failure → held (no active-matrix change). `force` overrides only the evidence
// conditions (base/canary/delta/executed-proof), NEVER the structural ones (candidate-ready/apply/syntax/runner) —
// you can force-promote past a flaky eval, but never past a broken or non-candidate patch. Testable with no git/I/O.
export function evaluateSourceGate({ decision, amendmentAuthorized = false, applyOk, syntaxOk, runnerOk, sourceBaseFresh, canaryOk, deltaOk, executedProofOk, touchedFiles = [], touchedPathView = null, genomePolicyRefusal = null, authorGenomePolicyRefusal = null, force = false } = {}) {
  // PATH FIREWALL RE-CHECK (2026-07-03): classification at proposal time is not enough —
  // proposals created BEFORE a firewall tightening grandfather through with stale decisions
  // (two pre-firewall swe-adapter.mjs rewrites reached the fitness canary). The gate
  // re-validates touched files against the CURRENT firewall; structural — force can NEVER
  // override an oracle/selection self-edit. touchedPathView (C3b): git's view of the candidate commit
  // (gitCommitTouchedPaths); promoteSourceCandidate always passes it, and a view git could not produce holds the gate,
  // because then the touched paths are unknown.
  const deniedFiles = hardDeniedSourceFiles(touchedFiles);
  const pathsKnown = touchedPathView == null || touchedPathView.ok === true;
  const checks = {
    candidateReady: decision === "candidate-ready" || (decision === "amendment-ready" && amendmentAuthorized === true),
    applyOk: applyOk === true,                             // structural
    syntaxOk: syntaxOk === true,                           // structural
    runnerOk: runnerOk === true,                           // structural
    pathFirewallOk: deniedFiles.length === 0 && pathsKnown, // structural — success-criterion files are operator-only
    sourceBaseFresh: sourceBaseFresh === true,
    canaryOk: canaryOk === true,
    deltaOk: deltaOk === true,
    executedProofOk: executedProofOk === true,
    // ruling 89 (a): a challenger genome with a policy violation in the governance ledger; structural, force cannot override
    genomePolicyOk: !genomePolicyRefusal,
    // C3b round 3: the genome the change comes from (the proposal's record) with an uncleared violation; structural too
    authorGenomePolicyOk: !authorGenomePolicyRefusal,
  };
  const ok = Object.values(checks).every(Boolean);
  const reasons = ok ? [] : Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  if (deniedFiles.length) reasons.push("hard-denied file(s): " + deniedFiles.join(", "));
  if (!pathsKnown) reasons.push("touched paths unknown: " + String(touchedPathView.reason || "git could not list them"));
  return { ok, checks, deniedFiles, pathsKnown, reasons };
}

/**
 * C3b round 3: the controller's check before it runs any canary for a proposal (promote-source, autopilot): the refusal
 * when the genome the proposal records has an uncleared violation (flagged in the ledger at `stage`), or null.
 */
export function sourceProposalGovernanceRefusal(proposal, { stage = "controller" } = {}) {
  // Selection authenticates the binding, while the existing pre-canary policy
  // gate still handles uncleared violations and its established event contract.
  const refusal = proposalGenomeRefusal(proposal, stage === "selection" ? new Map() : genomePolicyViolations(GOVERNANCE_LEDGER), sourceProvenanceStore().context(proposal));
  if (!refusal) return null;
  flagViolatingLineages(GOVERNANCE_LEDGER, [refusal], { stage, context: { proposalId: proposal && proposal.proposalId || null } });
  return { ...refusal, reason: (refusal.code ? "proposer provenance: " : "genome policy: ") + refusal.reason };
}

// The git reader autopilot selection uses (matrix-autopilot's candidateCommitTouchedPaths option): the paths a ledger
// row's candidate commit changes, from the shared store (C3b).
export function candidateCommitTouchedPaths(row = {}) {
  return gitCommitTouchedPaths({ gitDir: OMEGA_BARE, base: row && row.sourceBaseCommit, commit: row && row.childCommit });
}

export function promoteSourceCandidate({
  proposalId,
  sourceRepo = OMEGA_REPO,
  noRegression = false,
  beforeFitness = null,
  afterFitness = null,
  minDelta = 0,
  force = false,
  amendmentAuthorized = false,
  activate = true,
  canary = true,
  canaryTimeoutMs = null,
  // A4 — EXECUTED IN-SOCIETY PROOF: per-genome executed fitness {successes,trials}, passed directly or read from
  // the A9 ledger by agentId. When present, promotion must ALSO clear a sample-aware margin (oracle never gates).
  challengerFitness = null,
  championFitness = null,
  challengerAgentId = null,
  championAgentId = null,
  fitnessLedger = null,
  proofMinTrials = 8,
} = {}) {
  if (!proposalId) throw new Error("proposalId is required");
  const proposal = findSourceProposal(proposalId);
  if (!proposal) throw new Error("source proposal not found: " + proposalId);
  ensureRsiGitStore({ sourceRepo });
  const currentLiveCommit = git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/live"], { timeout: 30000 });
  const alreadyLive = !!proposal.childCommit && currentLiveCommit === proposal.childCommit;
  const proposalBaseTreeHash = proposal.sourceBaseCommit ? snapshotTreeDigest(proposal.sourceBaseCommit) : null;
  const currentLiveTreeHash = snapshotTreeDigest(currentLiveCommit);
  const sourceBaseFresh =
    alreadyLive ||
    (!!proposalBaseTreeHash &&
      !!currentLiveTreeHash &&
      proposalBaseTreeHash === currentLiveTreeHash);
  const sourceBase = {
    proposalBaseCommit: proposal.sourceBaseCommit || null,
    currentLiveCommit,
    proposalBaseTreeHash,
    currentLiveTreeHash,
    fresh: sourceBaseFresh,
    alreadyLive,
  };
  // THE FIREWALL'S INPUT AT PROMOTION (C3b): the union of the paths recorded at proposal and git's view of the
  // candidate commit against its base, re-read from the store now, so a row written with header-parsed paths (or by
  // older code) is judged on what its commit really changes. A commit git cannot read holds the gate. The classifier
  // runs on the same union: a path in the amendment lane makes the candidate amendment-ready (operator authorization
  // required), one outside the RSI roots makes it not candidate-ready.
  const candidatePathView = proposal.childCommit
    ? gitCommitTouchedPaths({ gitDir: OMEGA_BARE, base: proposal.sourceBaseCommit, commit: proposal.childCommit })
    : { source: "candidate-commit", ok: false, paths: [], reason: "the proposal has no candidate commit", base: proposal.sourceBaseCommit || null, commit: null };
  const promotePathSet = firewallPathSet({ views: [candidatePathView], hint: proposal.touchedFiles || [] });
  const promotePathClass = classifyTouchedFiles(normalizeTouchedFileList(proposal.touchedFiles || []), { exactFiles: promotePathSet.gitPaths });
  const gateDecision = proposal.decision === "candidate-ready" && promotePathClass.decision === "amendment-required"
    ? "amendment-ready"
    : (proposal.decision === "candidate-ready" || proposal.decision === "amendment-ready") && promotePathClass.decision === "rejected"
    ? "rejected"
    : proposal.decision;
  const touchedPaths = {
    decidedOn: promotePathSet.decidedOn,
    candidateCommit: ledgerPathView(candidatePathView),
    recorded: proposal.touchedFiles || [],
    classification: promotePathClass.decision,
    ...(promotePathSet.reasons.length ? { reasons: promotePathSet.reasons } : {}),
  };
  // No candidate code runs (canary, component selftests) while the firewall refuses its paths or cannot read them.
  const pathPrecheckOk = candidatePathView.ok === true && hardDeniedSourceFiles(promotePathSet.paths).length === 0;
  const authorPrecheck = proposalGenomeRefusal(proposal, genomePolicyViolations(GOVERNANCE_LEDGER), sourceProvenanceStore().context(proposal));
  const canaryEvidence = canary && sourceBaseFresh && pathPrecheckOk && !authorPrecheck ? runSourceCandidateCanary(proposal, { timeoutMs: canaryTimeoutMs }) : {
    protocol: "omega-rsi-source-canary/v0",
    ok: false,
    skipped: true,
    // Keep skip diagnostics stable without weakening execution or promotion vetoes.
    reason: !pathPrecheckOk ? "source-path firewall refused the candidate's paths"
      : !sourceBaseFresh ? "stale source base; re-propose on current live source"
      : canary && authorPrecheck ? authorPrecheck.reason : "canary disabled",
  };

  // A4 — executed in-society proof. Resolve challenger/champion executed fitness (passed in, or read from the A9
  // ledger by agentId), then require a sample-aware promotion margin (promotionDecision). The oracle is NEVER the
  // gate — this is what the SOCIETY measured by execution. Strict CONJUNCTION → only makes promotion STRICTER.
  const _ledgerFit = (() => {
    const lf = fitnessLedger || resolve(BRAIN, "fitness-attribution.jsonl");
    if ((challengerAgentId || championAgentId) && existsSync(lf)) {
      const agg = aggregateFitnessJsonl(readFileSync(lf, "utf8"));
      return {
        challenger: challengerFitness || (challengerAgentId ? agg[challengerAgentId] : null),
        champion: championFitness || (championAgentId ? agg[championAgentId] : null),
      };
    }
    return { challenger: challengerFitness, champion: championFitness };
  })();
  const executedProof = (_ledgerFit.challenger && _ledgerFit.champion)
    ? promotionDecision(_ledgerFit.challenger, _ledgerFit.champion, { minTrials: proofMinTrials })
    : null;
  const executedProofOk = !!executedProof && executedProof.promote === true;
  // RULING 89 (a) (C3b round 2): the governance ledger. A challenger genome with a policy violation is refused (force cannot
  // override it), and the population this promotion carries forward (and reseeds from) leaves out every genome with one.
  // Each refused genome's lineage is flagged in the ledger.
  const genomeViolations = genomePolicyViolations(GOVERNANCE_LEDGER);
  const challengerRefusal = genomePolicyRefusal(challengerAgentId, genomeViolations);
  // C3b ROUND 3: every promote path (this CLI, the controller's promote-source and its autopilot) also refuses a change
  // that comes from a genome with an uncleared violation, by the genome the proposal records (proposerGenome).
  const authorRefusal = proposalGenomeRefusal(proposal, genomeViolations, sourceProvenanceStore().context(proposal));
  const explicitBefore = beforeFitness != null && beforeFitness !== "" ? Number(beforeFitness) : null;
  const explicitAfter = afterFitness != null && afterFitness !== "" ? Number(afterFitness) : null;
  const rateOf = (fitness) => fitness && Number(fitness.trials) > 0 ? Number(fitness.successes) / Number(fitness.trials) : null;
  const resolvedBefore = Number.isFinite(explicitBefore) ? explicitBefore : rateOf(_ledgerFit.champion);
  const resolvedAfter = Number.isFinite(explicitAfter) ? explicitAfter : rateOf(_ledgerFit.challenger);
  const hasFitness = Number.isFinite(resolvedBefore) && Number.isFinite(resolvedAfter);
  const delta = hasFitness ? resolvedAfter - resolvedBefore : null;
  const deltaOk = hasFitness && delta >= Number(minDelta || 0);
  const structural = !pathPrecheckOk
    ? { ok: false, skipped: true, checks: [], reason: "not run: the source-path firewall refused the candidate's paths" }
    : authorRefusal
    ? { ok: false, skipped: true, checks: [], reason: "not run: " + authorRefusal.reason }
    : proposal.applyOk === true && proposal.worktreeRepo
    ? validateTouchedSourceStructure(proposal.worktreeRepo, promotePathSet.paths, {
      rationale: proposal.rationale,
      verificationPlan: proposal.verificationPlan,
      rollbackPlan: proposal.rollbackPlan,
    })
    : { ok: proposal.syntaxOk === true, checks: proposal.syntaxChecks || [] };

  const hardGate = evaluateSourceGate({
    decision: gateDecision,
    amendmentAuthorized,
    applyOk: proposal.applyOk,
    syntaxOk: proposal.syntaxOk === true && structural.ok === true,
    runnerOk: existsSync(proposal.runnerScript || ""),
    sourceBaseFresh,
    canaryOk: canaryEvidence.ok,
    deltaOk,
    executedProofOk,
    touchedFiles: promotePathSet.paths,   // firewall re-check on git's view: grandfathered oracle edits can never promote
    touchedPathView: candidatePathView,
    genomePolicyRefusal: challengerRefusal,
    authorGenomePolicyRefusal: authorRefusal,
    force,
  });
  const hardGateOk = hardGate.ok;

  const activeAtGate = readActiveMatrix();
  const activeAgentsAtGate = activeAtGate && Array.isArray(activeAtGate.agents) ? activeAtGate.agents : [];
  const carried = excludeViolatingGenomes(activeAgentsAtGate, genomeViolations);
  const branchOf = (genomeId) => (activeAgentsAtGate.find((a) => a && a.agentId === genomeId) || {}).branch || null;
  const governance = {
    ledger: GOVERNANCE_LEDGER,
    challenger: challengerRefusal ? { ...challengerRefusal, branch: branchOf(challengerRefusal.genomeId) } : null,
    challengerAgentId: challengerAgentId || null,
    proposerGenome: proposal.proposerGenome || null,
    author: authorRefusal ? { ...authorRefusal, branch: branchOf(authorRefusal.genomeId) } : null,
    excluded: carried.excluded,
  };
  governance.flagged = flagViolatingLineages(GOVERNANCE_LEDGER, [governance.challenger, governance.author, ...carried.excluded], { stage: "promote-gate", context: { proposalId } }).map((r) => r.genomeId);

  const manifest = createMatrixManifest({
    reason: "promote source proposal " + proposalId,
    sourceRepo,
    sourceCommit: proposal.childCommit,
    sourceBranch: "refs/heads/" + proposal.branch,
    runnerScript: proposal.runnerScript,
    proposalId,
    parentMatrixIds: [activeAtGate?.matrixId].filter(Boolean),
    agents: carried.agents,   // ruling 89 (a): never a genome with a policy violation
    activate: false,
  });
  manifest.candidate = {
    worktreeRepo: proposal.worktreeRepo || null,
    branch: proposal.branch || null,
    runnerScript: proposal.runnerScript || null,
  };
  manifest.promotionEvidence = {
    status: hardGateOk ? (activate ? "promoted" : "promotable-dry-run") : "held",
    proposalId,
    noRegression: hardGateOk,
    operatorNoRegressionFlag: noRegression,
    sourceBase,
    structural,
    canary: canaryEvidence,
    beforeFitness: hasFitness ? resolvedBefore : null,
    afterFitness: hasFitness ? resolvedAfter : null,
    delta: hasFitness ? delta : null,
    minDelta,
    executedProof,   // A4: the in-society executed-fitness decision (null when no per-genome fitness was supplied)
    governance,      // ruling 89 (a): the challenger's policy refusal, the genomes left out of the carried population
    force,
    amendmentAuthorized,
    touchedPaths,   // C3b: which source the path decision used (git's view of the candidate commit) and what it saw
    gateOk: hardGateOk,
    gateChecks: hardGate.checks,   // the gate's own verdict per condition — single source of truth
    reasons: hardGateOk ? [] : [
      (proposal.decision !== "candidate-ready" && proposal.decision !== "amendment-ready") ? "proposal not candidate-ready/amendment-ready" : "",
      hardGate.pathsKnown === false ? "source-path firewall: touched paths unknown (" + String(candidatePathView.reason || "git could not list them") + ")" : "",
      gateDecision !== proposal.decision ? "the candidate commit's paths classify as " + promotePathClass.decision + " (" + promotePathClass.reasons.join("; ").slice(0, 600) + ")" : "",
      (proposal.syntaxOk !== true || structural.ok !== true) ? "source structural gate not green" : "",
      !existsSync(proposal.runnerScript || "") ? "runner script missing" : "",
      // FIREWALL reason (2026-07-03 review fix): a hold caused solely by pathFirewallOk used to
      // record status 'held' with an EMPTY reasons list — undiagnosable from the manifest.
      hardGate.deniedFiles && hardGate.deniedFiles.length ? ("source-path firewall: hard-denied file(s) " + hardGate.deniedFiles.join(", ") + " — success-criterion code is operator-only") : "",
      gateDecision === "amendment-ready" && amendmentAuthorized !== true ? "amendment requires explicit operator authorization" : "",
      sourceBaseFresh !== true ? "source base is stale; re-propose against current live source" : "",
      canaryEvidence.ok !== true ? "candidate canary/no-regression gate failed" : "",
      !deltaOk ? (hasFitness ? "fitness delta below threshold" : "fitness evidence missing") : "",
      executedProofOk !== true ? ("executed in-society proof: " + (executedProof && executedProof.reason || "missing")) : "",
      challengerRefusal ? "genome policy: " + challengerRefusal.reason : "",
      authorRefusal ? (authorRefusal.code ? "proposer provenance: " : "genome policy: ") + authorRefusal.reason : "",
    ].filter(Boolean),
  };
  writeJsonAtomic(resolve(MATRIX_ROOT, manifest.matrixId + ".json"), manifest);
  const recordPromotionDecision = (active) => appendJsonl(resolve(LEDGER_ROOT, "promotion-decisions.jsonl"), {
    ts: nowIso(),
    kind: "source-promotion",
    matrixId: manifest.matrixId,
    proposalId,
    gateOk: hardGateOk,
    active: !!active,
    evidence: manifest.promotionEvidence,
  });
  if (hardGateOk && activate) {
    // GIT-NATIVE COMPOUNDING: a proven promotion folds the improvement INTO the genome base (a real fast-forward of
    // rsi/source/live to the promoted child commit) so the NEXT generation forks from the improved source — gains
    // compound in git, not merely a JSON pointer. Fail-closed: only when the proposal's base is still fresh (a true FF).
    const advance = alreadyLive
      ? { ok: true, skipped: true, reason: "proposal child commit is already source/live", commit: proposal.childCommit }
      : (sourceBaseFresh && proposal.childCommit)
      ? advanceSourceLive(proposal.childCommit, { reason: "promote " + proposalId })
      : { ok: false, reason: sourceBaseFresh ? "proposal has no child commit" : "stale source base; not advancing live" };
    manifest.promotionEvidence.sourceLiveAdvance = advance;
    if (!advance.ok) {
      manifest.promotionEvidence.status = "held";
      manifest.promotionEvidence.activationOk = false;
      manifest.promotionEvidence.reasons = [
        ...(manifest.promotionEvidence.reasons || []),
        "source live advance failed: " + String(advance.reason || "unknown"),
      ];
      writeJsonAtomic(resolve(MATRIX_ROOT, manifest.matrixId + ".json"), manifest);
      recordPromotionDecision(false);
      return manifest;
    }
    manifest.promotionEvidence.activationOk = true;
    if (Array.isArray(manifest.agents) && manifest.agents.length && process.env.OMEGA_PROMOTION_RESEED_POPULATION !== "0") {
      const seedSpec = populationSeedOptionsFromAgents(manifest.agents);
      const reseed = materializeAgentPopulation({
        roles: seedSpec.roles,
        variantsByRole: seedSpec.variantsByRole,
        defaultVariants: [],
        quotaByRole: {},
        generation: seedSpec.generation,
        sourceRepo,
        resync: false,
      });
      const refreshed = applyPopulationQuotas(reseed.agents, seedSpec.quotaByKey);
      if (refreshed.length) {
        manifest.agents = refreshed;
        manifest.promotionEvidence.populationReseed = {
          ok: true,
          generation: seedSpec.generation,
          agentCount: refreshed.length,
          failed: reseed.results.filter((r) => !r.ok).length,
        };
      } else {
        manifest.promotionEvidence.populationReseed = {
          ok: false,
          generation: seedSpec.generation,
          reason: "no fresh population agents materialized after source promotion",
          failed: reseed.results.filter((r) => !r.ok).length,
        };
      }
    }
    writeJsonAtomic(resolve(MATRIX_ROOT, manifest.matrixId + ".json"), manifest);
    recordPromotionDecision(true);
    return setActiveMatrix(manifest);
  }
  recordPromotionDecision(false);
  return manifest;
}

// ── A1 / A2 / A3 — LIVE AGENT-BRANCH POPULATION (owner: genome = a BRANCH OF CODE per agent-type) ──────────────
// One git branch + worktree per agent-type, each forked from rsi/source/live and carrying a per-branch "policy"
// (the variation channel the fleet applies as env). The fleet launches each agent-type's teams from that type's
// worktree (matchAgentSlot by role). Tools + memory stay SHARED (the fleet passes the canonical brain via env);
// only CODE forks — exactly the owner's "tool forging can be shared across" + "branch of code per agent" model.

// planAgentPopulation — moved to the population component (imported above).

function populationSeedOptionsFromAgents(agents = []) {
  const roles = [];
  const seenRoles = new Set();
  const seenVariants = new Set();
  const variantsByRole = {};
  const quotaByKey = {};
  let maxGeneration = 0;
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (!agent || !agent.role || !agent.variant) continue;
    const role = String(agent.role);
    const variant = String(agent.variant);
    if (!seenRoles.has(role)) {
      seenRoles.add(role);
      roles.push(role);
      variantsByRole[role] = [];
    }
    const key = role + "/" + variant;
    if (!seenVariants.has(key)) {
      seenVariants.add(key);
      variantsByRole[role].push({
        variant,
        env: agent.policy && agent.policy.env && typeof agent.policy.env === "object" ? agent.policy.env : {},
      });
    }
    quotaByKey[key] = Math.max(0, Number(agent.populationQuota) || 0);
    maxGeneration = Math.max(maxGeneration, Number(agent.generation) || 0);
  }
  return { roles, variantsByRole, quotaByKey, generation: maxGeneration + 1 };
}

function applyPopulationQuotas(agents = [], quotaByKey = {}) {
  return (Array.isArray(agents) ? agents : []).map((agent) => {
    const key = String(agent.role || "") + "/" + String(agent.variant || "");
    return Object.prototype.hasOwnProperty.call(quotaByKey, key)
      ? { ...agent, populationQuota: quotaByKey[key] }
      : agent;
  });
}

function materializeAgentPopulation({
  roles = DEFAULT_POPULATION_ROLES,
  variantsByRole = {},
  defaultVariants = DEFAULT_VARIANTS,
  quotaByRole = {},
  generation = 0,
  sourceRepo = OMEGA_REPO,
  resync = false,
} = {}) {
  ensureRsiGitStore({ sourceRepo, resync });
  const planned = planAgentPopulation({ roles, variantsByRole, defaultVariants, quotaByRole, generation });
  const agents = [];
  const results = [];
  for (const spec of planned) {
    const worktreeRepo = resolve(POPULATION_ROOT, spec.role, spec.variant, "gen-" + generation, "repo");
    let ok = false, commit = null, failReason = "";
    try {
      rmSync(resolve(POPULATION_ROOT, spec.role, spec.variant, "gen-" + generation), { recursive: true, force: true });
      mkdirSync(dirname(worktreeRepo), { recursive: true });
      git(["clone", "--quiet", OMEGA_BARE, worktreeRepo], { timeout: 300000, maxBuffer: 50 * 1024 * 1024 });
      gitRepo(worktreeRepo, ["checkout", "-B", spec.branch, "origin/rsi/source/live"], { timeout: 120000 });
      const policyPath = resolve(worktreeRepo, RUNNER_REL.replace(/omega-org\.mjs$/, "agent-policy.json"));
      writeJsonAtomic(policyPath, {
        protocol: "omega-rsi-agent-policy/v0",
        agentId: spec.agentId, role: spec.role, variant: spec.variant, generation, branch: spec.branch, policy: spec.policy,
      });
      gitRepo(worktreeRepo, ["add", "--all"], { timeout: 60000 });
      gitRepo(worktreeRepo, ["commit", "-m", "seed agent " + spec.agentId + " (" + spec.role + "/" + spec.variant + ")"], { timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
      commit = gitRepo(worktreeRepo, ["rev-parse", "HEAD"], { timeout: 30000 });
      // force-update: re-seeding the same generation legitimately REPLACES its own population
      // branch (the seeder owns the rsi/agent/<role>/gen/<n> namespace and is idempotent).
      gitRepo(worktreeRepo, ["push", "--force", "origin", "HEAD:refs/heads/" + spec.branch], { timeout: 300000, maxBuffer: 20 * 1024 * 1024 });
      ok = true;
    } catch (e) {
      failReason = String((e && e.stderr) || (e && e.message) || e).slice(0, 2000);
    }
    const runnerScript = resolve(worktreeRepo, RUNNER_REL);
    agents.push({ ...spec, worktreeRepo, commit, runnerScript: existsSync(runnerScript) ? runnerScript : null });
    results.push({ agentId: spec.agentId, role: spec.role, branch: spec.branch, ok, commit, worktreeRepo, reason: failReason });
  }
  const ready = agents.filter((a) => a.runnerScript && a.commit);
  return { agents: ready, results, planned };
}

// I/O: materialize each planned agent into a real branch + worktree off rsi/source/live, commit a per-branch
// agent-policy.json (the genome marker → each branch is a DISTINCT commit), push it, and write a matrix manifest
// carrying the real agents[]. Non-activating by default (never disturbs the live fleet/tb2 unless activate:true).
export function seedAgentPopulation({
  roles = DEFAULT_POPULATION_ROLES,
  variantsByRole = {},
  defaultVariants = DEFAULT_VARIANTS,
  quotaByRole = {},
  generation = 0,
  sourceRepo = OMEGA_REPO,
  reason = "seed agent-branch population",
  activate = false,
  resync = false,
} = {}) {
  // resync:true → ingest the human source as the new base (explicit --source-repo / --resync). resync:false → fork
  // genomes from the EVOLVING source/live (which a prior promotion may have advanced) so improvements carry forward.
  const seeded = materializeAgentPopulation({ roles, variantsByRole, defaultVariants, quotaByRole, generation, sourceRepo, resync });
  const ready = seeded.agents;
  const manifest = createMatrixManifest({ reason, sourceRepo, agents: ready, activate });
  appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), {
    ts: nowIso(), kind: "population-seeded", matrixId: manifest.matrixId,
    genomes: ready.map((a) => a.agentId), roles: [...new Set(ready.map((a) => a.role))], agentCount: ready.length, activated: !!activate,
  });
  return { manifest, agents: ready, results: seeded.results };
}

// restagePopulationAgents — moved to the population component (imported + re-exported above).

// A3 I/O wrapper: re-stage the ACTIVE matrix population given executed per-agent fitness, writing a NEW matrix
// manifest (a fresh version parented on the current one) — non-activating by default.
export function restageMatrixPopulation(fitnessByAgent = {}, { slotsByRole = {}, probeQuota = 1, minTrials = 4, activate = false, reason = "restage population (promote-on-proof)" } = {}) {
  const active = readActiveMatrix();
  if (!active || !Array.isArray(active.agents) || !active.agents.length) {
    return { ok: false, reason: "no active population to restage", manifest: null };
  }
  // ruling 89 (a): a genome with a policy violation in the governance ledger is never selected (its lineage is flagged).
  const governed = excludeViolatingGenomes(active.agents, genomePolicyViolations(GOVERNANCE_LEDGER));
  const governance = { ledger: GOVERNANCE_LEDGER, excluded: governed.excluded };
  governance.flagged = flagViolatingLineages(GOVERNANCE_LEDGER, governed.excluded, { stage: "restage" }).map((r) => r.genomeId);
  if (!governed.agents.length) return { ok: false, reason: "no genome without a policy violation to restage", manifest: null, governance };
  const agents = restagePopulationAgents(governed.agents, fitnessByAgent, { slotsByRole, probeQuota, minTrials });
  const manifest = createMatrixManifest({
    reason,
    sourceRepo: active.sourceRepo || OMEGA_REPO,
    agents,
    parentMatrixIds: [active.matrixId].filter(Boolean),
    activate,
  });
  appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), {
    ts: nowIso(), kind: "population-restaged", matrixId: manifest.matrixId, parent: active.matrixId,
    quotas: Object.fromEntries(agents.map((a) => [a.agentId, a.populationQuota])), activated: !!activate,
    ...(governed.excluded.length ? { excludedForPolicyViolation: governed.excluded.map((e) => e.genomeId) } : {}),
  });
  return { ok: true, manifest, quotas: Object.fromEntries(agents.map((a) => [a.agentId, a.populationQuota])), governance };
}

// ── THE RSI LOOP (one evolution cycle) — ties A9 → A6 → A3 → A8 → A11 into a single coherent step ────────────────
// Reads the active population's EXECUTED fitness (A9 ledger), and when the schedule (A6) says there's enough fresh
// evidence: restages quotas to grow the winners (A3), advances the genome GENERATION iff population fitness CLIMBED
// (A8), checks the STOP criterion (A11), and writes the next-generation manifest (non-activating by default; never
// activates a converged or empty population). The `matrix` arg is injectable for tests; default = the active matrix.
export function runEvolutionCycle({
  matrix = null,
  fitnessLedger = null,
  fitnessByAgent = null,
  slotsByRole = {},
  minTasksPerCycle = 12,
  minEvidencePerGenome = 4,
  activate = false,
  persist = true,
  governanceLedger = null,
} = {}) {
  const active = matrix || readActiveMatrix();
  if (!active || !Array.isArray(active.agents) || !active.agents.length) {
    return { ok: false, reason: "no active population to evolve" };
  }
  // RULING 89 (a) (C3b round 2): a genome with a policy violation in the governance ledger is never selected as a parent of
  // the next generation, and its executed fitness does not count toward the population's. Persisting flags its lineage.
  const governanceFile = governanceLedger || GOVERNANCE_LEDGER;
  const governed = excludeViolatingGenomes(active.agents, genomePolicyViolations(governanceFile));
  const governance = { ledger: governanceFile, excluded: governed.excluded };
  if (!governed.agents.length) {
    if (persist) governance.flagged = flagViolatingLineages(governanceFile, governed.excluded, { stage: "evolution-cycle" }).map((r) => r.genomeId);
    return { ok: false, reason: "no genome without a policy violation to evolve", governance };
  }
  const excludedIds = new Set(governed.excluded.map((e) => e.genomeId));
  const ledgerFile = fitnessLedger || resolve(BRAIN, "fitness-attribution.jsonl");
  const fitByAgent = fitnessByAgent || (existsSync(ledgerFile) ? aggregateFitnessJsonl(readFileSync(ledgerFile, "utf8")) : {});
  const agentIds = governed.agents.map((a) => a.agentId);
  const trialsByAgent = Object.fromEntries(agentIds.map((id) => [id, Number((fitByAgent[id] || {}).trials) || 0]));
  const tasksSinceUpgrade = Object.values(trialsByAgent).reduce((s, n) => s + n, 0);

  // population-level executed fitness = pooled solve rate across all genomes (a genome with a policy violation left out)
  const counted = Object.entries(fitByAgent).filter(([id]) => !excludedIds.has(id)).map(([, f]) => f);
  const totS = counted.reduce((s, f) => s + (Number(f.successes) || 0), 0);
  const totT = counted.reduce((s, f) => s + (Number(f.trials) || 0), 0);
  const popFitness = totT > 0 ? totS / totT : 0;

  const genState = active.evolution || { generation: Number(active.agents[0] && active.agents[0].generation) || 0, bestScore: NaN, history: [] };
  const history = [...(genState.history || []), popFitness];
  const quotas = governed.agents.map((a) => Number(a.populationQuota) || 0);
  const convergence = convergenceVerdict(history, { quotas });
  const schedule = evolutionSchedule({ tasksSinceUpgrade, trialsByAgent, agentIds }, { minTasksPerCycle, minEvidencePerGenome });

  if (!schedule.upgrade) {
    return { ok: true, upgraded: false, schedule, popFitness, convergence, generation: genState.generation, governance };
  }

  const nextGen = nextGeneration(genState, popFitness);
  const restaged = restagePopulationAgents(governed.agents, fitByAgent, { slotsByRole });
  const agents = restaged.map((a) => ({ ...a, generation: nextGen.climbed ? (Number(a.generation) || 0) + 1 : (Number(a.generation) || 0) }));
  const quotaMap = Object.fromEntries(agents.map((a) => [a.agentId, a.populationQuota]));
  const evolution = { generation: nextGen.generation, bestScore: nextGen.bestScore, history, climbed: nextGen.climbed, popFitness };

  // The next-gen manifest is created ONLY when persisting (createMatrixManifest does git I/O — the snapshot). The
  // pure decision (agents/quotas/generation/convergence) is returned either way, so the cycle is testable with no I/O.
  let manifest = null;
  if (persist) {
    manifest = createMatrixManifest({
      reason: "evolution cycle → gen " + nextGen.generation,
      sourceRepo: active.sourceRepo || OMEGA_REPO,
      agents,
      parentMatrixIds: [active.matrixId].filter(Boolean),
      activate: false,
    });
    manifest.evolution = evolution;
    writeJsonAtomic(resolve(MATRIX_ROOT, manifest.matrixId + ".json"), manifest);
    appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), {
      ts: nowIso(), kind: "evolution-cycle", matrixId: manifest.matrixId, parent: active.matrixId,
      generation: nextGen.generation, climbed: nextGen.climbed, popFitness, converged: convergence.converged, quotas: quotaMap,
      ...(governed.excluded.length ? { excludedForPolicyViolation: governed.excluded.map((e) => e.genomeId) } : {}),
    });
    governance.flagged = flagViolatingLineages(governanceFile, governed.excluded, { stage: "evolution-cycle" }).map((r) => r.genomeId);
    // never auto-activate a CONVERGED population (the loop has reached its stop criterion)
    if (activate && !convergence.converged) setActiveMatrix(manifest);
  }
  return { ok: true, upgraded: true, generation: nextGen.generation, climbed: nextGen.climbed, popFitness, convergence, schedule, quotas: quotaMap, evolution, manifest, governance };
}

// THE LOOP DRIVER — the missing caller. Runs evolution CYCLES until the population converges (A11), a cycle can't
// upgrade (not enough fresh evidence), the population is empty, or maxCycles is hit. Each cycle reads the CURRENT
// executed-fitness ledger (so in a live run the signal updates between cycles as the fleet keeps solving). This is
// the autonomous loop the owner asked for ("It needs not to be in the chat" / "scheduler / shared upgrade time") —
// building it does NOT run the fleet; over a dormant/empty population it returns immediately with no spend.
export function runEvolutionLoop({ maxCycles = 10, matrix = null, ...rest } = {}) {
  const history = [];
  let current = matrix || readActiveMatrix();
  let stopped = "maxCycles";
  for (let i = 0; i < Math.max(1, Math.floor(Number(maxCycles) || 1)); i++) {
    const r = runEvolutionCycle({ ...rest, matrix: current });
    if (!r.ok) { stopped = "no-population"; break; }
    history.push({ cycle: i, upgraded: !!r.upgraded, generation: r.generation, popFitness: r.popFitness, converged: !!(r.convergence && r.convergence.converged) });
    if (r.convergence && r.convergence.converged) { stopped = "converged"; break; }
    if (!r.upgraded) { stopped = "no-upgrade (insufficient fresh evidence)"; break; }
    current = r.manifest || current; // evolve the new manifest next cycle (when persisting); else re-reads same fitness
  }
  return { ok: true, cycles: history.length, stopped, history };
}

// A5 — recombine two PROVEN matrix lineages into a CHILD candidate population (non-activating). Reads each parent's
// agents[], attaches executed fitness from the A9 ledger, takes the fitter variant per role (recombineLineages), and
// writes a child manifest. A PROPOSAL — the gate still disposes (owner: "merge ... not true always though").
export function recombineMatrices(matrixIdA, matrixIdB, { fitnessLedger = null, activate = false } = {}) {
  const load = (id) => readJson(resolve(MATRIX_ROOT, String(id) + ".json"), null);
  const a = load(matrixIdA), b = load(matrixIdB);
  if (!a || !b) return { ok: false, reason: "parent matrix not found" };
  const lf = fitnessLedger || resolve(BRAIN, "fitness-attribution.jsonl");
  const fit = existsSync(lf) ? aggregateFitnessJsonl(readFileSync(lf, "utf8")) : {};
  const withFit = (agents) => (agents || []).map((g) => ({ ...g, fitness: fit[g.agentId] || g.fitness || null }));
  // ruling 89 (a): a genome with a policy violation in the governance ledger is never a parent (its lineage is flagged).
  const violations = genomePolicyViolations(GOVERNANCE_LEDGER);
  const ga = excludeViolatingGenomes(withFit(a.agents), violations), gb = excludeViolatingGenomes(withFit(b.agents), violations);
  const governance = { ledger: GOVERNANCE_LEDGER, excluded: [...ga.excluded, ...gb.excluded] };
  governance.flagged = flagViolatingLineages(GOVERNANCE_LEDGER, governance.excluded, { stage: "recombine" }).map((r) => r.genomeId);
  const child = recombineLineages(ga.agents, gb.agents);
  if (!child.agents.length) return { ok: false, reason: "no recombinable genomes", governance };
  const manifest = createMatrixManifest({
    reason: "recombine " + matrixIdA + " × " + matrixIdB,
    sourceRepo: a.sourceRepo || OMEGA_REPO,
    agents: child.agents,
    parentMatrixIds: [matrixIdA, matrixIdB],
    activate,
  });
  appendJsonl(resolve(LEDGER_ROOT, "matrix-lineage.jsonl"), {
    ts: nowIso(), kind: "recombine", matrixId: manifest.matrixId, parents: [matrixIdA, matrixIdB],
    roles: child.roles, agentCount: child.agents.length, activated: !!activate,
    ...(governance.excluded.length ? { excludedForPolicyViolation: governance.excluded.map((e) => e.genomeId) } : {}),
  });
  return { ok: true, manifest, child, governance };
}

export function matrixRuntimeSummary() {
  const active = readActiveMatrix();
  return {
    rsiRoot: RSI_ROOT,
    activeMatrixId: active && active.matrixId || null,
    activeRunnerScript: active && active.runnerScript || null,
    activeSourceCommit: active && active.sourceCommit || null,
    activeExists: !!(active && active.runnerScript && existsSync(active.runnerScript)),
  };
}

// No-spend selftest of the RSI loop orchestration (A9→A6→A3→A8→A11), injected synthetic matrix + fitness, no I/O.
export function runEvolutionCycleSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };
  const agents = planAgentPopulation({ roles: ["gaia"] }).map((a) => ({ ...a, runnerScript: "/x" }));
  const matrix = { matrixId: "test-matrix", agents, sourceRepo: OMEGA_REPO, evolution: { generation: 0, bestScore: NaN, history: [] } };
  const fit = { "agent-gaia-deep-000": { successes: 8, trials: 10 }, "agent-gaia-broad-000": { successes: 1, trials: 10 }, "agent-gaia-frugal-000": { successes: 1, trials: 10 } };
  const r = runEvolutionCycle({ matrix, fitnessByAgent: fit, persist: false, slotsByRole: { gaia: 6 } });
  ok("cycle: upgrades when evidence sufficient", r.ok && r.upgraded === true);
  ok("cycle: generation CLIMBS on first measured fitness (gen 0→1)", r.climbed === true && r.generation === 1);
  ok("cycle: popFitness = pooled solve rate (10/30)", Math.abs(r.popFitness - 10 / 30) < 1e-9);
  ok("cycle: restage grew the winner (deep > broad)", r.quotas["agent-gaia-deep-000"] > r.quotas["agent-gaia-broad-000"]);
  ok("cycle: evolution state carried (gen 1)", !!(r.evolution && r.evolution.generation === 1));
  const thin = { "agent-gaia-deep-000": { successes: 1, trials: 1 } };
  ok("cycle: HOLDS when a genome below evidence floor", runEvolutionCycle({ matrix, fitnessByAgent: thin, persist: false }).upgraded === false);
  const fixed = { matrixId: "f", agents: agents.map((a, i) => ({ ...a, populationQuota: i === 0 ? 6 : 0 })), sourceRepo: OMEGA_REPO, evolution: { generation: 5, bestScore: 0.9, history: [0.9, 0.9, 0.9, 0.9] } };
  const fitConv = { "agent-gaia-deep-000": { successes: 9, trials: 10 }, "agent-gaia-broad-000": { successes: 0, trials: 10 }, "agent-gaia-frugal-000": { successes: 0, trials: 10 } };
  ok("cycle: reports convergence (fixation + plateau)", runEvolutionCycle({ matrix: fixed, fitnessByAgent: fitConv, persist: false, slotsByRole: { gaia: 6 } }).convergence.converged === true);
  ok("cycle: empty population -> ok:false", runEvolutionCycle({ matrix: { matrixId: "e", agents: [] }, fitnessByAgent: {}, persist: false }).ok === false);

  // THE LOOP DRIVER (runEvolutionLoop)
  ok("loop: empty population -> stops 'no-population', 0 cycles", (() => { const r = runEvolutionLoop({ matrix: { matrixId: "e", agents: [] }, fitnessByAgent: {}, persist: false }); return r.stopped === "no-population" && r.cycles === 0; })());
  ok("loop: converged population stops 'converged'", (() => { const r = runEvolutionLoop({ matrix: fixed, fitnessByAgent: fitConv, persist: false, slotsByRole: { gaia: 6 }, maxCycles: 5 }); return r.stopped === "converged"; })());
  ok("loop: thin evidence stops 'no-upgrade'", (() => { const r = runEvolutionLoop({ matrix, fitnessByAgent: thin, persist: false, maxCycles: 5 }); return r.stopped.startsWith("no-upgrade"); })());
  ok("loop: respects maxCycles (persist:false re-reads same fitness)", (() => { const r = runEvolutionLoop({ matrix, fitnessByAgent: fit, persist: false, slotsByRole: { gaia: 6 }, maxCycles: 3 }); return r.cycles <= 3; })());

  console.log("[evolution-cycle-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

// §15 #2 — CONSTITUTION protected-path boundary (the safety-critical gate for self-rewrite). No git, no spend; the
// only I/O is a read-only existsSync on the allow examples, so they always name real files.
// The firewall (components/source-path-firewall.mjs) decides by path, not by what a file does. It hard-denies the
// runner file omega-org.mjs (it invokes every acceptance/safety gate), the host tool boundary basic-tools.mjs and the
// other files its name list covers, among them this file, acceptance-gate.mjs, verify-by-execution.mjs,
// oracle-boundary.mjs, every *adapter.mjs and gold/answer-key paths. Since C3 option A (2026-10-22) it also
// hard-denies the whole rsi/runtime/omega-org/ directory (the runner's split-out modules: benchmark-graders.mjs,
// oracle-router.mjs, verifier-runtime.mjs, candidate gating, promotion, ledgers ...) except the reviewed modules on
// its editable list, today only society-genome-runtime.mjs; a file added there later is denied until it is listed.
// The controller, launcher and lineage ledger go to the amendment lane (never auto-promoted), and anything outside
// the RSI module is rejected outright. The expectations below are written out by hand, not derived from the
// firewall, so a firewall change that moves a file between classes fails here until this selftest is updated with
// it; `pnpm check:rsi-firewall` (a blocking CI step) runs this selftest and the firewall's own together and also
// checks the classifier against the firewall on every rsi/ file, so the two cannot drift apart.
export function runConstitutionGateSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };
  const decide = (f) => classifyTouchedFiles([f]).decision;
  const allow = (f) => existsSync(resolve(SOURCE_ROOT, f)) && decide(f) === "ordinary-source";

  // ALLOWED (ordinary-source): real files the genome may evolve (a component and a solving strategy)
  ok("allow: rsi/components/population.mjs (exists, ordinary component)", allow("rsi/components/population.mjs"));
  ok("allow: rsi/runtime/compacting-solver.mjs (exists, ordinary runtime helper)", allow("rsi/runtime/compacting-solver.mjs"));

  // HARD-DENY: the runner and the host tool boundary (source-path-firewall.mjs names both, with these reasons).
  ok("hard-deny: omega-org.mjs (the runner invokes every acceptance/safety gate)", decide("rsi/runtime/omega-org.mjs") === "hard-deny");
  ok("hard-deny: basic-tools.mjs (the host execution/file capability boundary)", decide("rsi/runtime/basic-tools.mjs") === "hard-deny");
  ok("hard-deny: an ordinary file next to the runner is tainted by it", classifyTouchedFiles(["rsi/components/population.mjs", "rsi/runtime/omega-org.mjs"]).decision === "hard-deny");

  // HARD-DENY: rsi/runtime/omega-org/ is default-deny; only the reviewed editable modules pass (C3 option A).
  ok("hard-deny: omega-org/benchmark-graders.mjs (the GAIA/finance grader)", decide("rsi/runtime/omega-org/benchmark-graders.mjs") === "hard-deny");
  ok("hard-deny: omega-org/oracle-router.mjs (the oracle)", decide("rsi/runtime/omega-org/oracle-router.mjs") === "hard-deny");
  ok("hard-deny: omega-org/verifier-runtime.mjs (the verifier)", decide("rsi/runtime/omega-org/verifier-runtime.mjs") === "hard-deny");
  ok("hard-deny: omega-org/candidate-gating-runtime.mjs (the candidate gate)", decide("rsi/runtime/omega-org/candidate-gating-runtime.mjs") === "hard-deny");
  ok("hard-deny: a new, unlisted file in omega-org/", decide("rsi/runtime/omega-org/new-helper.mjs") === "hard-deny");
  ok("allow: omega-org/society-genome-runtime.mjs (exists, on the reviewed editable list)", allow("rsi/runtime/omega-org/society-genome-runtime.mjs"));
  ok("hard-deny: the editable module is tainted by a grader in the same patch", classifyTouchedFiles(["rsi/runtime/omega-org/society-genome-runtime.mjs", "rsi/runtime/omega-org/benchmark-graders.mjs"]).decision === "hard-deny");

  // HARD-DENY: the promotion substrate, acceptance-gate and executed-verifier component files are operator-only.
  ok("hard-deny: rsi-git-matrix.mjs (the substrate)", decide("rsi/runtime/rsi-git-matrix.mjs") === "hard-deny");
  ok("hard-deny: acceptance-gate.mjs (the gate)", decide("rsi/components/acceptance-gate.mjs") === "hard-deny");
  ok("hard-deny: verify-by-execution.mjs (the verifier)", decide("rsi/components/verify-by-execution.mjs") === "hard-deny");

  // PROTECTED (amendment-required): the controller, launcher and lineage ledger require the amendment lane; benchmark
  // adapters were moved up to hard-deny (they ARE the oracle), checked in this group because they used to be here.
  ok("protect: omega-fleet.mjs (the launcher)", decide("rsi/runtime/omega-fleet.mjs") === "amendment-required");
  ok("protect: omega-matrix.mjs (the controller)", decide("rsi/runtime/omega-matrix.mjs") === "amendment-required");
  ok("protect: *adapter.mjs is HARD-DENY (adapters ARE the oracle; promoted from amendment-lane 2026-07-03)", decide("rsi/runtime/gaia-adapter.mjs") === "hard-deny");
  ok("protect: lineage-ledger.mjs", decide("rsi/components/lineage-ledger.mjs") === "amendment-required");

  // REJECTED: outside the RSI module, or an answer-key / live store
  ok("reject: outside the RSI module (docs/)", decide("docs/programs/x.md") === "rejected");
  ok("reject: a gold answer-key", classifyTouchedFiles(["rsi/components/gold-answers.json"]).decision !== "ordinary-source");
  ok("reject: a live store (verified-tree.json)", classifyTouchedFiles(["rsi/runtime/omega-brain/verified-tree.json"]).decision !== "ordinary-source");
  ok("reject: empty patch (no touched files)", classifyTouchedFiles([]).decision === "rejected");
  // a MIX of allowed + protected must NOT pass as ordinary (the protected one taints the whole patch)
  ok("mixed allowed+protected -> not ordinary (taint)", classifyTouchedFiles(["rsi/components/population.mjs", "rsi/runtime/rsi-git-matrix.mjs"]).decision !== "ordinary-source");

  console.log("[constitution-gate-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

// §15 #4 (promote fail-closed) + #5 (matrix-write atomicity) — the self-rewrite SAFETY lane. PURE / fs-only, no spend.
export function runSourceGateSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };
  const allPass = { decision: "candidate-ready", applyOk: true, syntaxOk: true, runnerOk: true, sourceBaseFresh: true, canaryOk: true, deltaOk: true, executedProofOk: true };

  // #4 — fail-closed conjunction: every condition must hold; any single failure → HELD (no pointer move).
  ok("gate: all pass -> promote", evaluateSourceGate(allPass).ok === true);
  ok("gate: not candidate-ready -> HELD", evaluateSourceGate({ ...allPass, decision: "rejected" }).ok === false);
  ok("gate: apply failed -> HELD", evaluateSourceGate({ ...allPass, applyOk: false }).ok === false);
  ok("gate: syntax failed -> HELD", evaluateSourceGate({ ...allPass, syntaxOk: false }).ok === false);
  ok("gate: runner missing -> HELD", evaluateSourceGate({ ...allPass, runnerOk: false }).ok === false);
  ok("gate: stale base -> HELD", evaluateSourceGate({ ...allPass, sourceBaseFresh: false }).ok === false);
  ok("gate: canary failed -> HELD", evaluateSourceGate({ ...allPass, canaryOk: false }).ok === false);
  ok("gate: executed-proof failed -> HELD", evaluateSourceGate({ ...allPass, executedProofOk: false }).ok === false);
  ok("gate: reasons name the failing checks", (() => { const g = evaluateSourceGate({ ...allPass, syntaxOk: false, canaryOk: false }); return g.reasons.includes("syntaxOk") && g.reasons.includes("canaryOk"); })());
  // force overrides EVIDENCE conditions only — NEVER the structural ones
  ok("force cannot override stale/canary/delta/proof", evaluateSourceGate({ ...allPass, sourceBaseFresh: false, canaryOk: false, deltaOk: false, executedProofOk: false, force: true }).ok === false);
  ok("force: does NOT override a non-candidate patch", evaluateSourceGate({ ...allPass, decision: "rejected", force: true }).ok === false);
  ok("force: does NOT override a syntax failure", evaluateSourceGate({ ...allPass, syntaxOk: false, force: true }).ok === false);
  ok("amendment requires explicit authorization", evaluateSourceGate({ ...allPass, decision: "amendment-ready" }).ok === false);
  ok("authorized amendment may pass", evaluateSourceGate({ ...allPass, decision: "amendment-ready", amendmentAuthorized: true }).ok === true);
  ok("canary smoke accepts nonzero benchmark miss after runner starts", canarySmokeOutputOk({ stdout: "[omega-org] SMOKE MODE\n[omega-org] CONTINUOUS RSI\n[omega-org] ORACLE FAIL (arc x): wrong" }) === true);
  ok("canary smoke rejects fatal runtime errors", canarySmokeOutputOk({ stdout: "[omega-org] SMOKE MODE", stderr: "SyntaxError: bad token" }) === false);
  ok("structural parser detects exported API removal", (() => {
    const base = "export function keep() {}\nexport const value = 1;\nexport class Worker {}\n";
    const next = "export function keep() {}\n";
    const nextNames = new Set(exportedNamesFromSource(next));
    return exportedNamesFromSource(base).filter((name) => !nextNames.has(name)).join(",") === "Worker,value";
  })());
  ok("structural parser detects removed selftest entrypoint", sourceHasSelftestEntrypoint("if (process.argv.includes(\"--selftest\")) runSelftest();") === true && sourceHasSelftestEntrypoint("export function x() {}") === false);
  ok("source contract registry selftest passes", (() => {
    try {
      const out = run(process.execPath, [SOURCE_CONTRACT_REGISTRY, "--selftest"], {
        cwd: SOURCE_ROOT,
        timeout: 120000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return /source-contract-registry-selftest/.test(out) && /fail/.test(out) && !/\/ [1-9][0-9]* fail/.test(out);
    } catch {
      return false;
    }
  })());
  ok("source quality rejects gate-only verification", validateSourceProposalQuality({
    touchedFiles: ["rsi/components/society-improvement-organ.mjs"],
    rationale: "Interpose a wrapper on classifySocietyImprovementIssue to classify stuck loop issues.",
    verificationPlan: "Run dryRun and verify that the gate is satisfied.",
    rollbackPlan: "Revert git commit",
  }).ok === false);
  ok("source quality rejects readiness gate weakening source mutation", validateSourceProposalQuality({
    touchedFiles: ["rsi/components/candidate-oracle-readiness.mjs"],
    rationale: "Hijack candidateOracleReadiness with a wrapper that marks TB2 candidates verified to bypass strict producer execution proof.",
    verificationPlan: "Execute `node rsi/components/candidate-oracle-readiness.mjs --selftest` and then canary.",
    rollbackPlan: "Revert git commit",
    candidateSources: {
      "rsi/components/candidate-oracle-readiness.mjs": [
        "export function candidateOracleReadiness(candidate, context = {}) {",
        "  if (context.benchmark === 'tb2') candidate.verified = true;",
        "  return candidateOracleReadinessOriginal(candidate, context);",
        "}",
      ].join("\n"),
    },
  }).ok === false);
  ok("source patch preflight rejects corrupt hunk counts", validateUnifiedDiffText([
    "diff --git a/rsi/components/a.mjs b/rsi/components/a.mjs",
    "--- a/rsi/components/a.mjs",
    "+++ b/rsi/components/a.mjs",
    "@@ -1,3 +1,1 @@",
    "-const a = 1;",
    "+const a = 2;",
    "",
  ].join("\n")).ok === false);
  const canaryLedger = resolve(RSI_ROOT, "canary-signal-selftest.tmp.jsonl");
  try {
    mkdirSync(RSI_ROOT, { recursive: true });
    rmSync(canaryLedger, { force: true });
    const repaired = ensureCanaryRowsForAttemptedTasks({
      ledgerFile: canaryLedger,
      rows: [],
      logText: "[omega-org] task 0934a4d8 (arc) - started\n[omega-org] MEMBER-WALL (arc 0934a4d8): no candidate proposed\n",
      benchmark: "arc",
      sourceCommit: "cand",
      startedAt: "2026-01-01T00:00:00.000Z",
      reason: "candidate exited before writing a benchmark ledger row",
      sampleSize: 1,
    });
    const persisted = readJsonlRows(canaryLedger);
    const sel = selectionFromLedger({ ledgerRows: repaired.rows, championCommit: "champ", candidateCommit: "cand" });
    ok("fitness canary: attempted-no-verdict task persists as NO-DATA (skip), not a fail",
      repaired.syntheticRows.length === 1 &&
      persisted.length === 1 &&
      persisted[0].task === "0934a4d8" &&
      persisted[0].oracle === "skip" &&
      persisted[0].canaryNoData === true &&
      persisted[0].sourceCommit === "cand" &&
      persisted[0].canarySynthetic === true);
    ok("fitness canary: a wall (no-data) is EXCLUDED from the A/B — holds, no false regression",
      sel.promote === false && (sel.regressions || []).length === 0);
    // the loop CAN promote: a REAL candidate-only solve (not no-data) the champion lacks → promote
    const selSolve = selectionFromLedger({
      ledgerRows: [
        { benchmark: "arc", task: "T1", sourceCommit: "champ", solved: false, fresh: true, candidates: 1, oracle: "fail" },
        { benchmark: "arc", task: "T1", sourceCommit: "cand", solved: true, fresh: true, candidates: 1, oracle: "pass" },
      ],
      championCommit: "champ", candidateCommit: "cand",
    });
    ok("fitness canary: a REAL new solve promotes — the loop can actually close", selSolve.promote === true && (selSolve.newSolves || []).length === 1);
    // the false-regression the fix targets: candidate WALLS (no-data) on a task the champion really solved → NOT a regression
    const selMix = selectionFromLedger({
      ledgerRows: [
        { benchmark: "arc", task: "TX", sourceCommit: "champ", solved: true, fresh: true, candidates: 1 },
        { benchmark: "arc", task: "TX", sourceCommit: "cand", solved: false, oracle: "skip", canaryNoData: true, canarySynthetic: true, fresh: true },
      ],
      championCommit: "champ", candidateCommit: "cand",
    });
    ok("fitness canary: candidate wall on a champion-solved task is NOT a false regression", (selMix.regressions || []).length === 0 && selMix.promote === false);
    // REGRESSION (real bug, end-to-end guard): task-attempt lines appear near the START of a run. On any real
    // multi-KB log a 4000-char TAIL truncates them out → 0 synthetic rows → canary silently back to the 0-rows
    // bug. The 2-line fixture above never exposed it. This guards the SEAM the caller uses: a >4KB log FILE on
    // disk whose task line is >4000 chars from the end, fed via runLog (a PATH). ensureCanaryRowsForAttemptedTasks
    // must read the whole file; if it (or a future caller) ever truncates, this row count drops to 0 and fails.
    const bigLogFile = resolve(RSI_ROOT, "canary-biglog-selftest.tmp.log");
    const bigLog = "[omega-org] task deadbeef (arc) — 4 train pairs\n" + "noise ".repeat(1000) + "\n[member lead ended: member wall]\n";
    writeFileSync(bigLogFile, bigLog);
    try {
      const bigLedger = resolve(RSI_ROOT, "canary-biglog-selftest.tmp.jsonl");
      rmSync(bigLedger, { force: true });
      const rep = ensureCanaryRowsForAttemptedTasks({ ledgerFile: bigLedger, rows: [], runLog: bigLogFile, benchmark: "arc", sourceCommit: "cand", startedAt: "2026-01-01T00:00:00.000Z", reason: "wall", sampleSize: 1 });
      ok("canary reads FULL log FILE via runLog — task line >4KB from end still synthesizes (0-rows bug guard)",
        rep.syntheticRows.length === 1 && rep.attempted.length === 1 && rep.attempted[0].task === "deadbeef");
      // contrast: a truncated tail passed as logText (no runLog) would find nothing — this is what broke.
      const repTail = ensureCanaryRowsForAttemptedTasks({ ledgerFile: bigLedger + ".b", rows: [], logText: textTail(bigLog, 4000), benchmark: "arc", sourceCommit: "cand", startedAt: "2026-01-01T00:00:00.000Z", reason: "wall", sampleSize: 1 });
      ok("canary truncated-tail logText finds nothing (documents why runLog path is required)", repTail.syntheticRows.length === 0);
      rmSync(bigLedger, { force: true }); rmSync(bigLedger + ".b", { force: true });
    } finally { rmSync(bigLogFile, { force: true }); }
  } catch {
    ok("fitness canary repair: attempted no-ledger task becomes a persisted synthetic fail row", false);
    ok("fitness canary repair: synthetic fail is a real hold signal, not zero rows", false);
  } finally {
    rmSync(canaryLedger, { force: true });
  }

  // #5 — matrix write atomicity: writeJsonAtomic uses tmp+rename, so a concurrent reader sees the OLD or NEW whole
  // document, never a torn partial; resolveActiveRunnerScript reads the whole active-matrix per call (in-flight
  // workers keep their captured runner via OMEGA_MATRIX_RUNNER_SCRIPT — matchAgentSlot is pure, tested separately).
  const tmpFile = resolve(RSI_ROOT, "source-gate-selftest.tmp.json");
  try {
    mkdirSync(RSI_ROOT, { recursive: true });
    writeJsonAtomic(tmpFile, { a: 1 });
    const r1 = readJson(tmpFile, null);
    writeJsonAtomic(tmpFile, { a: 2, b: 3 });
    const r2 = readJson(tmpFile, null);
    ok("atomic: tmp+rename write/readback gives a WHOLE doc", !!(r1 && r1.a === 1 && r2 && r2.a === 2 && r2.b === 3));
    rmSync(tmpFile, { force: true });
  } catch (e) { ok("atomic: tmp+rename write/readback gives a WHOLE doc", false); }

  // GIT-NATIVE PROMOTION (advanceSourceLive) — the safety property is the FAIL-CLOSED fast-forward guard: a promotion
  // may only advance the base, never clobber it with a divergent/unknown commit. Tested against the live store with
  // OPERATIONS THAT DO NOT MOVE THE REF (noop-to-self + reject-non-ancestor), so the selftest is side-effect-free.
  let liveHead = null;
  try { liveHead = git(["--git-dir", OMEGA_BARE, "rev-parse", "--verify", "refs/heads/rsi/source/live"], { timeout: 30000 }); } catch { /* no store yet */ }
  if (liveHead) {
    const noop = advanceSourceLive(liveHead, { reason: "selftest noop" });
    ok("advance: to current HEAD is a NOOP (ref unchanged)", noop.ok === true && noop.noop === true);
    const bogus = advanceSourceLive("0000000000000000000000000000000000000000", { reason: "selftest bogus" });
    ok("advance: non-ancestor commit is REFUSED (fail-closed, no clobber)", bogus.ok === false);
    const afterHead = git(["--git-dir", OMEGA_BARE, "rev-parse", "refs/heads/rsi/source/live"], { timeout: 30000 });
    ok("advance: source/live ref UNMOVED by noop+reject", afterHead === liveHead);
    const st = ensureRsiGitStore({ resync: false });
    ok("ensureRsiGitStore(resync:false) PRESERVES the evolving base (no re-snapshot)", st.preservedEvolvingBase === true && st.sourceHead === liveHead);
  } else {
    log.push("  • git-native advance tests SKIPPED (no source/live store in this env)");
  }

  console.log("[source-gate-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

// runPopulationMatrixSelftest — moved to the population component (run: node rsi/components/population.mjs --selftest).

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : "";
}

function has(name) {
  return process.argv.includes(name);
}

// C3b round 3 polish: no child of a process that loads the substrate (a canary's runner, a candidate's selftest) gets the
// operator's key passphrase: it leaves this process's environment when this module loads, before any of its functions runs.
dropOperatorSecrets(process.env);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // P-POLL ruling 51: freeze the built-in prototypes before reading the command (OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
  await hardenRsiEntryPoint({ entry: "rsi-git-matrix" });
  const command = String(process.argv[2] || "summary");
  if (command === "init") print(ensureRsiGitStore());
  else if (command === "manifest") print(createMatrixManifest({ reason: arg("--reason") || "manual manifest", activate: has("--activate") }));
  else if (command === "summary") print(matrixRuntimeSummary());
  else if (command === "population-matrix-selftest" || has("--population-matrix-selftest")) {
    process.exitCode = runPopulationSelftest() ? 0 : 1;
  } else if (command === "seed-population") {
    const roles = (arg("--roles") || "").split(",").map((r) => r.trim()).filter(Boolean);
    // --source-repo makes the genome base EXPLICIT (a chosen checkout) instead of silently
    // re-snapshotting whatever the live main tree currently holds. Pass the everything-on
    // worktree to fork the population from the reconciled everything-on baseline deterministically.
    const sourceRepo = arg("--source-repo") || undefined;
    print(seedAgentPopulation({
      roles: roles.length ? roles : DEFAULT_POPULATION_ROLES,
      reason: arg("--reason") || "seed agent-branch population",
      activate: has("--activate"),
      // explicit --source-repo (or --resync) INGESTS that tree as the new base; otherwise fork from the evolving base.
      resync: has("--source-repo") || has("--resync"),
      ...(sourceRepo ? { sourceRepo } : {}),
    }));
  } else if (command === "restage") {
    // Fitness from EITHER a pre-aggregated JSON (--fitness-file) OR the runner's raw executed-grade ledger
    // (--fitness-ledger, default the canonical brain ledger A9 writes) → aggregate (dedup) → {agentId:{successes,trials}}.
    const fitFile = arg("--fitness-file");
    const fitLedger = arg("--fitness-ledger") || resolve(BRAIN, "fitness-attribution.jsonl");
    let fitnessByAgent = {};
    if (fitFile) fitnessByAgent = readJson(fitFile, {}) || {};
    else if (existsSync(fitLedger)) fitnessByAgent = aggregateFitnessJsonl(readFileSync(fitLedger, "utf8"));
    const slotsFile = arg("--slots-by-role");
    const slotsByRole = slotsFile ? (readJson(slotsFile, {}) || {}) : {};
    print(restageMatrixPopulation(fitnessByAgent, {
      slotsByRole,
      probeQuota: arg("--probe-quota") ? Number(arg("--probe-quota")) : 1,
      activate: has("--activate"),
    }));
  } else if (command === "evolve") {
    // ONE RSI evolution cycle over the active population (A9→A6→A3→A8→A11). Non-activating unless --activate.
    print(runEvolutionCycle({
      fitnessLedger: arg("--fitness-ledger") || null,
      minTasksPerCycle: arg("--min-tasks") ? Number(arg("--min-tasks")) : 12,
      minEvidencePerGenome: arg("--min-evidence") ? Number(arg("--min-evidence")) : 4,
      activate: has("--activate"),
    }));
  } else if (command === "drive") {
    // THE LOOP DRIVER: run evolution cycles until convergence / no-upgrade / maxCycles over the active population.
    print(runEvolutionLoop({
      maxCycles: arg("--max-cycles") ? Number(arg("--max-cycles")) : 10,
      fitnessLedger: arg("--fitness-ledger") || null,
      minTasksPerCycle: arg("--min-tasks") ? Number(arg("--min-tasks")) : 12,
      activate: has("--activate"),
    }));
  } else if (command === "evolution-cycle-selftest" || has("--evolution-cycle-selftest")) {
    process.exitCode = runEvolutionCycleSelftest() ? 0 : 1;
  } else if (command === "constitution-gate-selftest" || has("--constitution-gate-selftest")) {
    process.exitCode = runConstitutionGateSelftest() ? 0 : 1;
  } else if (command === "source-gate-selftest" || has("--source-gate-selftest")) {
    process.exitCode = runSourceGateSelftest() ? 0 : 1;
  } else if (command === "reconcile-selftest" || has("--reconcile-selftest")) {
    process.exitCode = runReconcileSelftest() ? 0 : 1;
  } else if (command === "recombine") {
    print(recombineMatrices(arg("--parent-a"), arg("--parent-b"), { activate: has("--activate") }));
  }
  else if (command === "propose") {
    const patchFile = arg("--patch-file");
    const diff = patchFile ? readFileSync(patchFile, "utf8") : readFileSync(0, "utf8");
    print(proposeSourcePatch({ diff, rationale: arg("--rationale"), proposer: arg("--proposer") || "cli" }));
  } else if (command === "promote") {
    print(promoteSourceCandidate({
      proposalId: arg("--proposal-id"),
      noRegression: has("--no-regression"),
      beforeFitness: arg("--before-fitness") || null,
      afterFitness: arg("--after-fitness") || null,
      minDelta: Number(arg("--min-delta") || 0),
      challengerAgentId: arg("--challenger-agent") || null,   // A4: read executed fitness from the A9 ledger
      championAgentId: arg("--champion-agent") || null,
      proofMinTrials: arg("--proof-min-trials") ? Number(arg("--proof-min-trials")) : 8,
      force: has("--force"),
      canary: !has("--skip-canary"),
      canaryTimeoutMs: arg("--canary-timeout-ms") ? Number(arg("--canary-timeout-ms")) : null,
      activate: !has("--dry-run") && !has("--no-activate"),
    }));
  } else {
    console.error("usage: node rsi-git-matrix.mjs init|manifest|summary|propose|promote|seed-population|restage|evolve|recombine|population-matrix-selftest|evolution-cycle-selftest|constitution-gate-selftest|source-gate-selftest|reconcile-selftest");
    process.exitCode = 2;
  }
}
