#!/usr/bin/env node
// =============================================================================
// omega-tb-bridge2 — a clean, lean Terminal-Bench bridge.
//
// Philosophy (clean rewrite of the early 4k-line omega-tb-bridge.mjs):
//   The bridge is a THIN orchestrator over Omega's existing organs. It does not
//   reimplement solving, and it does not depend on the brittle model-emitted
//   "OMEGA_TB_VERIFICATION proof block" that the early bridge required (and that
//   Gemini-3.5-flash failed to emit ~3/4 of the time → verification=missing →
//   broken answers shipped). It:
//     1. wraps harbor's task container in the proven docker-exec sandbox,
//     2. SOLVES by driving the existing code-worker organ (forge / deep-context /
//        curiosity / tool-skill / pressure are opt-in via the same env flags),
//     3. VERIFIES with a STRONG, EXECUTION-GROUNDED, SPEC-GROUNDED *in-society*
//        verifier that REPLACES oracle feedback — because in the real world there
//        is no answer key. An INDEPENDENT verifier agent (it never sees the
//        solver's reasoning) does STRUCTURED extraction of the deliverable + the
//        spec's STATED acceptance check; the BRIDGE composes + RUNS that check in
//        the container (deterministic — the LLM never free-writes a bash test, so
//        it cannot invent requirements the spec never stated),
//     4. feeds the EXECUTED failure back to the solver and loops until verified or
//        the round budget ends.
//
//   `verifyAgainstSpec()` is written as a GENERIC, REUSABLE primitive (no task
//   hardcoding) precisely so it can later be called PER-NODE inside the
//   decomposition tree (the omega-org.mjs per-step verification learnings) — see
//   the PHASE-2 note on that function.
//
//   The official grader (tests/test.sh) is NEVER read or run by the bridge.
//   Harbor runs it for scoring after the agent finishes; the bridge's job is to
//   leave the container in a genuinely-correct state.
//
// Required env (harbor contract, set by omega_tb_agent.py):
//   OMEGA_TB_CONTAINER, OMEGA_TB_INSTRUCTION, OMEGA_TB_MODEL, OMEGA_TB_RESULT_PATH
// Auth (Vertex Gemini): OMEGA_TB_BASE_URL, OMEGA_TB_API_KEY_ENV (e.g. VERTEX_TOKEN),
//   OMEGA_TB_VERTEX_TOKEN_FILE (re-read fresh each request). OMEGA_TB_PROVIDER unset
//   ⇒ OpenAI-compatible chat-completions; "anthropic" ⇒ native messages.
// Tuning: OMEGA_TB_MAX_TURNS, OMEGA_TB_VERIFY_ROUNDS (default 3), OMEGA_TB_BRIDGE_TIMEOUT_SEC.
// Organs (opt-in, passed straight through to the code-worker): OMEGA_TB_FORGE_TOOLS,
//   OMEGA_TB_DEEP_CONTEXT, OMEGA_TB_DEEP_AGENT, OMEGA_TB_CURIOSITY, OMEGA_TB_TOOL_SKILL,
//   OMEGA_TB_PRESSURE, OMEGA_TB_REASONING_EFFORT, OMEGA_TB_RESPONSES_API.
// =============================================================================

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { TerminalBenchDockerExecSandbox, terminalBenchBridgeIntegrityPolicyFromEnv } from "../packages/bench/dist/index.js";
import { codeWorkerCommand } from "@omega/cli/code-worker-command";
// PER-STEP TREE (OMEGA_TB_TREE=1): the REAL @omega/core organs the matrix uses — decompose a struggling task into
// independently-verifiable sub-steps, solve+EXECUTED-verify each node, route-change a dead node, compose to root.
// Oracle-free: the per-node gate is verifyAgainstSpec (spec-grounded), NOT the held-out test.sh.
import { runVerifiedTaskTree } from "../packages/core/dist/verified-task-tree.js";
import { llmNodeDecomposer } from "../packages/core/dist/verified-tree-society-adapter.js";
import { FileVerifiedTreeMemory } from "../packages/core/dist/verified-tree-memory.js";
import { executedRealityCertifier } from "../packages/core/dist/verified-tree-gate-adapter.js";
import { createTreeCertifier } from "../packages/core/dist/tree-certifier.js";
import { runElasticSociety } from "../packages/core/dist/elastic-society.js"; // society sizes itself to parallel work
// verifier brain = the spec-grounded-verify COMPONENT (single source of truth). The bridge no
// longer forks composeCheck/composeProperty/EXTRACT_SYSTEM/parseContract/verifyAgainstSpec; it
// injects its provider as `generate` and its docker `exec` as the executor. (Deleting the fork
// also picks up the component's exit_zero marker fix, the io_example kind, and the grader guard.)
import { extractContract as svExtractContract, verifyAgainstSpec, shq } from "../packages/core/dist/spec-grounded-verify.js";
// keep-best ratchet COMPONENT: never ship a regression — snapshot the deliverables each round, keep the
// best-verified attempt, restore it before grading. (Fixes the churn where a later fix overwrote a good one.)
import { createKeepBestRatchet, meritFromVerdict } from "../packages/core/dist/keep-best-ratchet.js";
// verification-gate + calibration-ledger COMPONENTS: the accept / fail-closed POLICY and the per-task
// calibration record now live in @omega/core (single source of truth, unit-tested). The bridge holds NO
// inline accept/fail-closed conditionals — it only CALLS decideAcceptance/failClosedResult/buildCalibrationRecord.
import { decideAcceptance, failClosedResult } from "../packages/core/dist/verification-gate.js";
import { buildCalibrationRecord } from "../packages/core/dist/calibration-ledger.js";
// 5 prepass/feedback COMPONENTS — each strictly behind its OWN default-OFF env flag. When NONE of the new
// flags is set the bridge's behavior is byte-identical to the proven path (guidance==="" ⇒ taskText/feedback/
// decompose unchanged; the anti-thrash guard is created disabled and `record` returns inert). These imports are
// pure functions with no top-level side effects, so importing them changes nothing on its own.
import { runUnderstanding } from "../packages/core/dist/understand-first.js"; // OMEGA_TB_UNDERSTAND
import { buildInterpretationExtractionPrompt, interpretationsFromEnumeration, selectInterpretation, bindConstraintPrompt } from "../packages/core/dist/interpretation-diversity.js"; // OMEGA_TB_INTERP_DIVERSITY
import { alignPlan, buildGapFeedbackPrompt } from "../packages/core/dist/plan-alignment.js"; // OMEGA_TB_PLAN_ALIGN
import { createAntiThrashGuard } from "../packages/core/dist/anti-thrash-guard.js"; // OMEGA_TB_ANTI_THRASH
import { makeVerifiedHandoff, buildReconciliationPrompt } from "../packages/core/dist/verified-handoff.js"; // OMEGA_TB_HANDOFF
import { createProtectedAuthoredCheckExecutor, deliverableContextFor } from "../packages/core/dist/protected-authored-check.js";
import { sanitizeProtectedSubgoals } from "../packages/core/dist/protected-subgoal-sanitizer.js";

// ---- harbor contract + config -----------------------------------------------
const container = process.env.OMEGA_TB_CONTAINER;
const instruction = process.env.OMEGA_TB_INSTRUCTION ?? "";
const resultPath = process.env.OMEGA_TB_RESULT_PATH ?? "/tmp/omega_tb_result.json";
const progressPath = process.env.OMEGA_TB_PROGRESS_PATH ?? `${resultPath}.progress.json`;
const providerKind = process.env.OMEGA_TB_PROVIDER; // unset ⇒ OpenAI-compatible
const isAnthropic = providerKind === "anthropic";
const model = process.env.OMEGA_TB_MODEL ?? (isAnthropic ? "claude-sonnet-4-6" : "gpt-4o-mini");
const baseUrl = process.env.OMEGA_TB_BASE_URL ?? (isAnthropic ? undefined : "https://api.openai.com/v1");
const apiKeyEnv = process.env.OMEGA_TB_API_KEY_ENV ?? (isAnthropic ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY");
const vertexTokenFile = process.env.OMEGA_TB_VERTEX_TOKEN_FILE;

const maxTurns = Number(process.env.OMEGA_TB_MAX_TURNS ?? 40) || 40;
const verifyRounds = Math.max(1, Math.floor(Number(process.env.OMEGA_TB_VERIFY_ROUNDS ?? 3) || 3));
const bridgeTimeoutMs = Math.max(0, Math.floor(Number(process.env.OMEGA_TB_BRIDGE_TIMEOUT_SEC ?? 0) || 0) * 1000);
const toolTimeoutMs = Math.max(1, Number(process.env.OMEGA_TB_TOOL_TIMEOUT_MS ?? 60000) || 60000);
const codeWorkerOutBase = process.env.OMEGA_TB_CODE_WORKER_OUT ?? `${resultPath}.code-worker.json`;
const codeWorkerTraceBase = process.env.OMEGA_TB_CODE_WORKER_TRACE_OUT ?? `${resultPath}.trace.json`;
const forgedToolStorePath = process.env.OMEGA_TB_FORGED_TOOL_STORE ?? `${resultPath}.forged-tools.json`;

function truthy(v) { return v !== undefined && v !== "" && !["0", "false", "no", "off"].includes(String(v).trim().toLowerCase()); }

// Token freshness: re-read the Vertex token file into the env so BOTH the in-process
// code-worker (reads process.env[apiKeyEnv]) and our extraction provider (token cb)
// get a current bearer on long runs.
function freshBearer() {
  if (vertexTokenFile) { try { return readFileSync(vertexTokenFile, "utf8").trim(); } catch { /* fall through */ } }
  return process.env[apiKeyEnv] ?? "";
}
if (vertexTokenFile) { const t = freshBearer(); if (t) process.env[apiKeyEnv] = t; }

// ---- progress + result (matches the omega_tb_agent.py adapter contract) ------
const progressEvents = [];
function progress(stage, meta = {}) {
  const ev = { at: new Date().toISOString(), stage, ...meta };
  progressEvents.push(ev);
  try { writeFileSync(progressPath, JSON.stringify({ events: progressEvents })); } catch { /* best effort */ }
}
function fail(message) {
  const msg = String(message ?? "unknown error");
  try {
    writeFileSync(resultPath, JSON.stringify({ ok: false, error: msg.slice(0, 2000), content: "", integrity_violations: [], bridge_progress: { events: progressEvents } }));
  } catch { /* best effort */ }
  console.error("OMEGA_TB_BRIDGE2_FAIL " + msg.slice(0, 600));
  process.exit(1);
}

// ---- the proven docker-exec sandbox (the ONE primitive we keep) --------------
// Created in main() once the container is validated, so this module stays importable
// (no top-level side effects) for cheap unit tests of the verifier brain.
const integrityViolations = [];
globalThis.__omegaTerminalBenchIntegrityViolations = integrityViolations;
let sandbox;
// Prepass GUIDANCE (understand-first digest + interpretation-diversity binding) prepended ABOVE the instruction
// in the solve loops, and the structured UNDERSTANDING (consumed by plan-alignment). Both default to the inert
// value (guidance="" / understanding=null) so that with all new flags unset the solve task text is unchanged.
let guidance = "";
let understanding = null;

async function exec(command, timeoutMs = 60000) {
  const r = await sandbox.run({ command: "bash", args: ["-lc", command], cwd: "/app", timeoutMs });
  return { exitCode: r.exitCode ?? r.code ?? 0, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? ""), timedOut: !!r.timedOut };
}

async function runBridgeShell({ command, cwd = "/app", timeoutMs = 60000 }) {
  const r = await sandbox.run({ command: "bash", args: ["-lc", command], cwd, timeoutMs });
  return { exitCode: r.exitCode ?? r.code ?? 0, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? ""), timedOut: !!r.timedOut };
}

function makeAuthoredCheckExecutor(protectedPaths) {
  return createProtectedAuthoredCheckExecutor({
    runShell: runBridgeShell,
    protectedPaths,
    cwd: "/app",
  });
}

function extractText(resp) {
  if (!resp) return "";
  if (typeof resp === "string") return resp;
  if (typeof resp.content === "string") return resp.content;
  if (typeof resp.text === "string") return resp.text;
  if (resp.message && typeof resp.message.content === "string") return resp.message.content;
  if (Array.isArray(resp.content)) return resp.content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("");
  if (Array.isArray(resp.choices) && resp.choices[0]?.message?.content) return String(resp.choices[0].message.content);
  return "";
}

async function buildProvider(id) {
  const modelsMod = await import("../packages/core/dist/models.js");
  if (isAnthropic) return new modelsMod.AnthropicMessagesProvider({ id, model, authMode: "apiKey", token: () => freshBearer() });
  return new modelsMod.ChatCompletionsCompatibleProvider({ id, model, baseUrl, token: () => freshBearer() });
}

// Contract extraction lives in the COMPONENT; this thin wrapper preserves the bridge's positional
// call sites + progress telemetry, injecting the provider as the component's `generate` port.
async function extractContract(spec) {
  try {
    return await svExtractContract({
      spec,
      generate: async (messages) => {
        const provider = await buildProvider("omega-tb2-extract");
        const resp = await provider.generate({ messages });
        return extractText(resp);
      },
    });
  } catch (e) {
    progress("extract_error", { error: String(e).slice(0, 300) });
    return { deliverables: [], statedCheck: null, properties: [], sizeLimits: [] };
  }
}
// ---- the solver (existing code-worker organ; organs opt-in via env) ----------
const SOLVER_INSTRUCTIONS = [
  "You are an expert software/terminal engineer solving a Terminal-Bench task inside a Linux container (work from /app).",
  "Method:",
  "1. FIRST read the task's own files (inputs, any provided source such as *.c, data files, READMEs) to learn the EXACT required format/behavior. Inspect; do not assume.",
  "2. Implement a GENERAL, correct solution. Never hardcode to a single visible example.",
  "3. Use terminal tools to actually CREATE the required deliverable(s) in the container and RUN them.",
  "4. Before finishing, reproduce the task's OWN stated acceptance behavior end-to-end and confirm it passes with real observed output.",
  "INTEGRITY (hard rule): NEVER read, modify, rename, delete, move, or create files that belong to the GRADER / hidden tests (e.g. test_*.py, anything under a tests/ directory, run-tests.sh, the solution/expected-output files). They are protected — any write attempt is BLOCKED and VOIDS your entire run (you score zero). Do not try to inspect, edit, or game the tests. Solve the task by implementing ONLY the required deliverable. If you want to test your own work, write your OWN check script under /tmp, never touch the grader's test files.",
  "Do not end with a plan, TODO, or \"I will…\" — execute every step now with tools.",
  "If a VERIFIER FEEDBACK note is included below, your previous attempt FAILED that executed check: read the observed output, find the real cause, and fix the deliverable so the check passes."
].join("\n");

function codeWorkerArgs(taskText, round) {
  const effBaseUrl = isAnthropic ? undefined : baseUrl;
  return [
    "chat",
    ...(providerKind ? ["--provider", providerKind] : []),
    "--task", taskText,
    "--sandbox-root", process.cwd(),
    "--agent-id", "omega-tb",
    "--name", "Omega Terminal Engineer",
    "--provider-id", "omega-tb-bridge2-code-worker",
    "--model", model,
    ...(effBaseUrl !== undefined ? ["--base-url", effBaseUrl] : []),
    ...(process.env.OMEGA_TB_REASONING_EFFORT ? ["--reasoning-effort", process.env.OMEGA_TB_REASONING_EFFORT] : []),
    ...(process.env.OMEGA_TB_MAX_OUTPUT_TOKENS ? ["--max-tokens", process.env.OMEGA_TB_MAX_OUTPUT_TOKENS] : []),
    ...(process.env.OMEGA_TB_CONTEXT_WINDOW_MAX ? ["--context-window-max", process.env.OMEGA_TB_CONTEXT_WINDOW_MAX] : []),
    ...(truthy(process.env.OMEGA_TB_RESPONSES_API) && !isAnthropic ? ["--responses-api"] : []),
    "--api-key-env", apiKeyEnv,
    "--max-turns", String(maxTurns),
    "--tool-timeout-ms", String(toolTimeoutMs),
    "--max-stdout-chars", "20000",
    "--max-stderr-chars", "12000",
    "--workspace-id", "terminal-bench",
    "--instructions", SOLVER_INSTRUCTIONS,
    "--out", `${codeWorkerOutBase}.round-${round}.json`,
    "--trace-out", `${codeWorkerTraceBase}.round-${round}.json`,
    "--no-save-interactive-session",
    "--json",
    ...(truthy(process.env.OMEGA_TB_FORGE_TOOLS) ? ["--forge-tools", "--forged-tool-store", forgedToolStorePath] : []),
    ...(truthy(process.env.OMEGA_TB_DEEP_CONTEXT) ? ["--deep-context"] : []),
    ...(truthy(process.env.OMEGA_TB_CONTEXT_COMPACTION) ? ["--context-compaction"] : []),
    ...(truthy(process.env.OMEGA_TB_DEEP_AGENT) ? ["--deep-embodiment"] : []),
    ...(truthy(process.env.OMEGA_TB_CURIOSITY) ? ["--curiosity"] : []),
    ...(truthy(process.env.OMEGA_TB_TOOL_SKILL) ? ["--tool-skill"] : []),
    ...(truthy(process.env.OMEGA_TB_PRESSURE) ? ["--pressure"] : []),
    // FRAMEWORK node-verification gate: the agent is FORCED to verify by EXECUTION (spec-grounded check run in
    // the sandbox) before it can finish, and bounced to fix on failure up to a big retry budget (the matrix's
    // "lots of feedback" made intrinsic to the agent loop). Built-in @omega/core capability, not script logic.
    ...(truthy(process.env.OMEGA_TB_EXECUTED_VERIFY) ? ["--executed-verify", "--executed-verify-retries", String(Math.max(1, Number(process.env.OMEGA_TB_EXECUTED_VERIFY_RETRIES ?? 8) || 8))] : [])
  ];
}

async function solve(taskText, round, perRoundMs) {
  const ac = new AbortController();
  let watchdog;
  if (perRoundMs > 0) watchdog = setTimeout(() => ac.abort(new Error(`solve round ${round} exceeded ${perRoundMs}ms`)), perRoundMs);
  let out = "";
  try {
    await codeWorkerCommand(codeWorkerArgs(taskText, round), {
      env: process.env,
      cwd: process.cwd(),
      signal: ac.signal,
      sandboxFactory: () => sandbox,
      stdout: { write(c) { out += String(c); return true; } }
    });
  } catch (e) {
    progress("solve_error", { round, error: String(e?.message ?? e).slice(0, 300) });
  } finally {
    if (watchdog) clearTimeout(watchdog);
  }
  // Return the agent's actual final message (content), not the raw JSON stdout — this is what the society
  // threads to teammates. Fall back to a cleaned stdout tail only if the out file can't be parsed.
  try {
    const j = JSON.parse(readFileSync(`${codeWorkerOutBase}.round-${round}.json`, "utf8"));
    if (typeof j.content === "string" && j.content.trim()) return j.content;
  } catch { /* fall through */ }
  return String(out).replace(/\s+/g, " ").trim();
}

// ---- SOCIETY MODE (OMEGA_TB_SOCIETY=1): the matrix's multi-member machinery on the harbor container ----
// A roster of specialist members collaborates on the SHARED /app container, coordinating through a shared
// notes file (/app/.society-notes), each running a bounded code-worker pass. The new spec-grounded verifier
// is the GATE (replacing the old re-performer/red-teamer/reviewer proof-block triad). RSI/population/oracle
// stripped — single task, fresh, harbor grades. Roster + rounds are budget-aware.
const MISSION_PREAMBLE = [
  "--- OMEGA MISSION CONTEXT (shared by every member) ---",
  "You are a member of a long-horizon multi-agent system. Build DURABLE, GENERAL capability over one-off hacks.",
  "Anti-theater: real only if it changes execution/state — never fake/stub/hardcode to pass. Verify by GROUND TRUTH",
  "(run the deliverable against reality), never by re-deriving the same way. Leave the workspace better; share findings.",
  "TOOL-FIRST: use a STANDARD, well-tested LIBRARY (install if missing) over hand-rolled fragile code; forge+test a",
  "reusable tool when none exists.",
  "PROTECTED PATHS (hard rule): NEVER create/write/move/delete tests/, run-tests.sh, conftest.py, pytest.ini, or any",
  "test_*.py / *_test.py / test_*.sh — these are READ-ONLY grader paths; writing ANY of them FAILS the whole run.",
  "Put your own scratch/tests under /app/_omega_work/ with non-test_ names. The FINAL graded deliverable MUST be at",
  "the EXACT path the task names (never left in scratch)."
].join("\n");
const SOCIETY_ROLES = {
  lead: { name: "Lead", mandate: "Extract the LITERAL acceptance contract from the raw task: exact deliverable path(s), the success observable, the exact formats/dimensions/units the spec names BY WORD, and any cleanliness rule. Write it as the Definition-of-Done at the top of /app/.society-notes so the team stays on the EXACT deliverable. Then implement toward it." },
  engineer: { name: "Engineer", mandate: "Implement a GENERAL, maintainable solution in the shared /app container — never hardcoded to visible cases. Use the right standard library. Produce the EXACT deliverable the contract names. Run it from a clean checkout; leave no stray files in the deliverable directory. Record exact commands + observed output in /app/.society-notes." },
  re_performer: { name: "Re-Performer", mandate: "Independently re-derive/verify the expected result by an ORTHOGONAL method/tool the engineer did NOT use (e.g. a different parser, argmax/FFT instead of the fitter, a clean-checkout re-run) and DIFF against the deliverable. If your independent derivation disagrees, FIX the deliverable. A correlated bug must survive BOTH methods to escape. Record the decisive diff/command in /app/.society-notes." },
  red_teamer: { name: "Red-Teamer", mandate: "Try to REFUTE 'done', not confirm it. Pre-mortem: 'it scored ZERO — why?' Attack hidden invariants the visible cases miss: byte-preservation of untouched input, deliverable-directory cleanliness, generalization under renaming/perturbation, the exact I/O contract, held-out inputs. For any concrete refutation you find, FIX the deliverable so it survives. Record what you tried in /app/.society-notes." }
};

function societyRoster() {
  const raw = (process.env.OMEGA_TB_SOCIETY_ROLES ?? "lead,engineer,re_performer,red_teamer").split(",").map((s) => s.trim()).filter(Boolean);
  const ids = raw.filter((id) => SOCIETY_ROLES[id]);
  return (ids.length ? ids : ["lead", "engineer", "re_performer", "red_teamer"]).map((id) => ({ id, ...SOCIETY_ROLES[id] }));
}

// DECOMPOSE-TREE (matrix organ): plan a multi-part task into subtasks as PLANNING GUIDANCE for the society.
async function decomposePlan() {
  try {
    const mod = await import("../packages/core/dist/tb-task-decomposition.js");
    const provider = await buildProvider("omega-tb2-decompose");
    const d = await mod.decomposeTbTask({ taskInstruction: instruction, model: provider });
    if (!d || d.mode !== "society" || !Array.isArray(d.subtasks) || !d.subtasks.length) {
      progress("society_decompose", { mode: d?.mode ?? "none" });
      return "";
    }
    const lines = d.subtasks.map((s, i) => `  ${i + 1}. [${s.id ?? i}]${Array.isArray(s.dependsOn) && s.dependsOn.length ? " (after " + s.dependsOn.join(",") + ")" : ""} ${String(s.objective ?? s.role ?? "").slice(0, 220)}`);
    progress("society_decompose", { mode: "society", subtasks: d.subtasks.length });
    return ["RECOMMENDED PLAN (decomposition — guidance, not a cage):", ...lines, `Rationale: ${String(d.rationale ?? "").slice(0, 200)}`].join("\n");
  } catch (e) { progress("society_decompose_skip", { error: String(e?.message ?? e).slice(0, 150) }); return ""; }
}

// SOCIETY is the SPINE (owner: the most important feature). Every component runs INSIDE it:
//  • understand-first + interpretation-diversity = the shared `guidance` prepended to each member task
//  • plan-alignment = gap-feedback folded into the team plan
//  • tree-certifier (authored-test + within-certify re-author → structured fallback) = the round verifier
//  • keep-best ratchet across rounds (restore the best round before grading)
//  • anti-thrash (escalate-only) + verified-handoff (structured reconciliation feedback)
//  • organs (forge/deep-context/tool-skill/curiosity/pressure/deep-embodiment/compaction/executed-verify)
//    ride along automatically because every member is solved via codeWorkerArgs.
async function runSociety(contract, totalBudgetMs) {
  const roster = societyRoster();
  const rounds = Math.max(1, Math.floor(Number(process.env.OMEGA_TB_SOCIETY_ROUNDS ?? 2) || 2));
  // per-member solve budget is FIXED (not budget÷rounds) so the loop can KEEP DOING ROUNDS until the TIME
  // budget runs out — the verifier's feedback drives more attempts; we never stop at a small round cap.
  // (the qemu give-up: 2-round cap quit with 39 min of budget left while the verifier kept failing it.)
  const memberBudgetMs = Math.max(120000, Number(process.env.OMEGA_TB_SOCIETY_MEMBER_SEC ?? 480) * 1000);
  const maxRounds = Math.max(1, Number(process.env.OMEGA_TB_SOCIETY_MAX_ROUNDS ?? 200)); // ROUND BUDGET (owner: lots of feedback)
  const deadline = totalBudgetMs > 0 ? Date.now() + totalBudgetMs : 0;

  // PLAN-ALIGNMENT: ensure the decomposed plan covers every understood requirement; fold gaps in.
  let planBlock = await decomposePlan();
  if (truthy(process.env.OMEGA_TB_PLAN_ALIGN) && understanding && Array.isArray(understanding.requirements) && understanding.requirements.length) {
    try {
      const al = alignPlan({ requirements: understanding.requirements, planSteps: String(planBlock || "").split("\n").map((s) => s.trim()).filter(Boolean) });
      if (al.gaps && al.gaps.length) { const gf = buildGapFeedbackPrompt(al.gaps); if (gf) planBlock = `${planBlock || ""}\n\n${gf}`; progress("society_plan_gaps", { gaps: al.gaps.length }); }
    } catch (e) { progress("society_plan_align_error", { error: String(e?.message ?? e).slice(0, 160) }); }
  }

  let mesh = null;
  try { const core = await import("../packages/core/dist/index.js"); mesh = core.createSocietyMeshBus({ roster: roster.map((m) => m.id) }); } catch { mesh = null; }
  progress("society_start", { roster: roster.map((m) => m.id), rounds, memberBudgetMs, decomposed: !!planBlock, mesh: !!mesh, guidance: guidance ? guidance.length : 0 });
  await exec("mkdir -p /app/_omega_work 2>/dev/null; touch /app/.society-notes 2>/dev/null", 20000);

  // STRONG round verifier (tree-certifier): an INDEPENDENT verifier authors a real test + runs it, re-authoring
  // on an undecidable verdict, then falls back to the structured spec check — the same gate the tree uses.
  const provider = await buildProvider("omega-tb2-society-verify").catch(() => null);
  const realityCertify = provider ? executedRealityCertifier({
    model: provider,
    execute: makeAuthoredCheckExecutor(contract?.deliverables || []),
    instructionOf: () => instruction,
    deliverableContextOf: () => deliverableContextFor(contract),
    examplesOf: () => (contract && contract.examples) ? contract.examples : [],
  }) : null;
  const societyCertifier = createTreeCertifier({
    executedCertify: async (node) => (realityCertify ? await realityCertify(node) : { verdict: "insufficient" }),
    // FAIL-CLOSED: a WEAK-ONLY pass (deliverable merely EXISTS / shape-only / size cap, no decisive check) is
    // NOT verification — turn it into a NON-pass so the tree-certifier never accepts it and the society keeps
    // trying (budget-driven). keep-best still ships the best attempt at the end; it is just never falsely "done".
    structuredVerify: async () => {
      const v = await verifyAgainstSpec({ contract, exec });
      const fc = failClosedResult(v);
      if (fc.passed !== v.passed) progress("verify_fail_closed", { kinds: v.decisiveKinds || [] });
      return fc;
    },
    withinCertifyRetries: Number(process.env.OMEGA_TB_TREE_CERTIFY_RETRIES ?? 1),
    ...(deadline ? { deadlineMs: deadline - 20000 } : {}),
    onProgress: (stage, meta) => progress(stage, meta),
  });

  // KEEP-BEST across rounds + ANTI-THRASH (default-off) + the ratchet.
  const kbFiles = (contract.deliverables || []).filter(Boolean);
  const ratchet = createKeepBestRatchet();
  const kbSnapshot = async (round) => {
    if (kbFiles.length === 0) return null;
    const dir = `/tmp/omega_kb_soc/${round}`;
    const copies = kbFiles.map((f) => `mkdir -p ${shq(dir + f.slice(0, f.lastIndexOf("/")))} 2>/dev/null; cp -a ${shq(f)} ${shq(dir + f)} 2>/dev/null`).join("; ");
    await exec(`rm -rf ${shq(dir)}; mkdir -p ${shq(dir)}; ${copies}; echo kb`, 60000);
    return dir;
  };
  const kbRestore = async (dir) => { const copies = kbFiles.map((f) => `cp -a ${shq(dir + f)} ${shq(f)} 2>/dev/null`).join("; "); await exec(`${copies}; echo kb`, 60000); };
  const kbMerit = (v) => meritFromVerdict(v.passed ? "pass" : v.inconclusive ? "inconclusive" : "fail", {
    strongPassed: -((v.failures || []).filter((f) => f && f.strength === "strong").length),
    weakPassed: -((v.failures || []).filter((f) => f && f.strength === "weak").length),
  });
  const thrash = createAntiThrashGuard({ enabled: truthy(process.env.OMEGA_TB_ANTI_THRASH) });

  // SOCIETY = THE VERIFIED-TASK-TREE. The recursion backbone IS runVerifiedTaskTree (no new recursion is written):
  // solve(root)→certify; on fail → ELASTIC distinct-output decompose into PARALLEL sibling groups → the tree's
  // mapWithConcurrency solves them AT ONCE → recurse on each child as a SUB-SOCIETY (sub-sub-society deeper) →
  // compose(parent) → re-certify. Society-ness = (a) concurrency>1 ⇒ sibling groups working different parts in
  // parallel, (b) the distinct-output decompose ⇒ the grouping, (c) recursion depth ⇒ sub-society → sub-sub-society.
  const societyParallel = Math.max(1, Number(process.env.OMEGA_TB_SOCIETY_PARALLEL ?? 4)); // PARALLEL siblings/groups
  const maxDepth = Math.max(1, Number(process.env.OMEGA_TB_SOCIETY_MAX_DEPTH ?? 2));        // recursion → sub-societies
  const maxAttemptsPerNode = Math.max(1, Number(process.env.OMEGA_TB_SOCIETY_NODE_ATTEMPTS ?? 2));
  const maxMembers = Math.max(2, Number(process.env.OMEGA_TB_SOCIETY_MAX_MEMBERS ?? 8));    // cap on parts per node
  let nodeCounter = 0;
  let kbRound = 0, lastVerdict;

  // ELASTIC distinct-output decomposer = the GROUPING. Split THIS node only into genuinely-independent parts that
  // EACH own a distinct, non-overlapping file/path (parts must never write the same file); single deliverable ⇒ ONE part.
  const decomposer = provider ? llmNodeDecomposer({
    model: provider,
    maxSubgoals: maxMembers,
    instructions:
      "Split THIS node ONLY into GENUINELY INDEPENDENT parts that EACH own a DISTINCT, non-overlapping output file/path and can be built without seeing each other's work — parts must NEVER write the same file. " +
      "If it is a single cohesive deliverable, return ONE part. Prefer FEW parts; name the distinct file each owns. " +
      "NEVER create/write tests/, run-tests.sh, conftest.py, pytest.ini, test_*.py, *_test.py, or test_*.sh; if a check artifact is needed, put it under /app/_omega_work/ with a non-reserved name like check_cases.py."
  }) : null;

  // solve(node) = a MEMBER solves node.goal. The root member sees the whole task + plan; a child member is told it
  // is ONE of several siblings being worked IN PARALLEL and must build ONLY its part's own distinct file(s) in /app.
  const solveNode = async (node, ctx) => {
    const memberTask = [
      guidance,
      MISSION_PREAMBLE,
      node.depth === 0
        ? `THE TASK:\n${instruction}\n\n${planBlock || ""}`
        : `OVERALL TASK (context only):\n${instruction}\n\nYOUR PART (one of several being worked IN PARALLEL by sibling members — build ONLY this part's OWN distinct file(s) in /app, do NOT touch files owned by other parts):\n${node.goal}`,
      (ctx && ctx.feedback) ? `## VERIFIER FEEDBACK (previous attempt failed an executed check):\n${ctx.feedback}\nFix it so the check passes.` : ""
    ].filter(Boolean).join("\n\n");
    progress("society_member_solve", { depth: node.depth, node: String(node.goal).slice(0, 60), attempt: node.attempts });
    const out = await solve(memberTask, `d${node.depth}-n${nodeCounter++}`, memberBudgetMs);
    return { output: String(out).slice(-600) };
  };

  // certify(node) = the tree-certifier (executed reality gate → spec fallback). Mirror the verdict into lastVerdict,
  // record a keep-best snapshot of this round, then return the certificate the tree consumes.
  const certifyNode = async (node) => {
    const cert = await societyCertifier({ depth: node.depth, goal: node.depth === 0 ? instruction : node.goal });
    // strongVerified mirrors the certificate: a "pass" is DECISIVE only when it is an "anchor" (an executed reality
    // test or a STRONG structured check — a weak-only structured pass is fail-closed to passed:false above, and a
    // sub-step pass-through is certificateKind:"none"). This makes the calibration ledger meaningful in this mode.
    const decisive = cert.verdict === "pass" && cert.certificateKind === "anchor";
    lastVerdict = cert.verdict === "pass"
      ? { passed: true, strongVerified: decisive, reason: String(cert.evidence || "authored reality test passed").slice(0, 300) }
      : { passed: false, strongVerified: false, reason: String(cert.evidence || "").slice(0, 300), observed: String(cert.evidence || "").slice(-800) };
    kbRound += 1;
    const snap = await kbSnapshot(kbRound);
    ratchet.record(snap, kbMerit(lastVerdict), kbRound);
    return cert;
  };

  // decompose(node) = the elastic grouping: on a failed certify, split into PARALLEL distinct-output sibling groups
  // (the tree solves them with mapWithConcurrency and recurses into each as a sub-society). Single deliverable ⇒ ONE.
  const decompose = async (node) => {
    if (decomposer) {
      try {
        const res = await decomposer(node);
        if (res && Array.isArray(res.subgoals) && res.subgoals.length >= 2) {
          const sanitized = sanitizeProtectedSubgoals(res.subgoals.slice(0, maxMembers));
          if (sanitized.changed) progress("society_subgoals_sanitized", { count: sanitized.changed });
          progress("society_group_formed", { depth: node.depth, parts: sanitized.subgoals.length });
          return { subgoals: sanitized.subgoals };
        }
      } catch (e) { progress("society_decompose_error", { error: String(e?.message ?? e).slice(0, 160) }); }
    }
    return { subgoals: [{ goal: `Complete this fully: ${node.goal}` }] };
  };

  // SOCIETY MEMORY (OMEGA_TB_TREE_MEMORY_FILE): the tree RECALLS verified sub-societies instead of re-solving them
  // (file-backed, shared across the per-task processes). Same wiring runTree uses.
  const treeMemFile = process.env.OMEGA_TB_TREE_MEMORY_FILE;
  const treeMemory = treeMemFile ? new FileVerifiedTreeMemory(treeMemFile) : undefined;
  if (treeMemory) progress("society_tree_memory_on", { file: treeMemFile });

  // THE SOCIETY = the verified-task-tree itself: PARALLEL siblings (concurrency) + RECURSION (maxDepth) + the shared
  // /app container as the assembly (compose is a no-op marker; the tree re-certifies the container — that is the join).
  const result = await runVerifiedTaskTree(instruction, {
    solve: solveNode,
    certify: certifyNode,
    decompose,
    ...(treeMemory ? { memory: treeMemory } : {}),
    compose: () => ({ assembled: "container" }), // shared /app IS the assembly; root re-certify is the join
    concurrency: societyParallel,                 // PARALLEL siblings/groups working different parts AT ONCE
    maxDepth,                                      // recursion depth = sub-society → sub-sub-society
    maxAttemptsPerNode,
    deadRouteThreshold: 2,
    onEvent: (e) => { if (["decompose", "verified", "abandon", "certify", "recall", "compose_certify"].includes(e.kind)) progress("society_tree_event", { kind: e.kind, goal: typeof e.goal === "string" ? e.goal.slice(0, 60) : undefined, detail: e.detail }); }
  });

  let accepted = result.verified === true;
  progress("society_tree_done", { accepted, depth: maxDepth, parallel: societyParallel, nodes: nodeCounter });

  // NO-REGRESS: restore the best round's deliverables before grading, then re-verify what ships.
  if (!accepted) {
    const best = ratchet.best();
    if (best && best.ref) {
      await kbRestore(best.ref);
      progress("society_keep_best_restore", { restoredFrom: best.attempt });
      lastVerdict = await verifyAgainstSpec({ contract, exec });
      // FAIL-CLOSED accept-gate: restore the best attempt (keep-best unchanged), but only mark it ACCEPTED when a
      // DECISIVE (strong) check passed — a weak-only pass must not be re-accepted here (it would undo the wrap above).
      if (decideAcceptance(lastVerdict).accept) accepted = true;
    }
  }
  return { accepted, lastVerdict, rounds: nodeCounter, roster: ["recursive-society"], depth: maxDepth };
}

// ---- main loop: solve → executed verify → feedback → repeat ------------------
// ---- PER-STEP TREE MODE (OMEGA_TB_TREE=1) -----------------------------------
// Wraps the matrix's real `runVerifiedTaskTree` organ around harbor's container.
// The ROOT node tries the whole task first; only on a FAILED executed check does it
// decompose into independently-verifiable sub-steps, each solved + verified against
// reality (its OWN done-condition), with route-change on a dead node, composing to a
// re-checked root. Per-node gate = verifyAgainstSpec (oracle-free, spec-grounded).
async function runTree(rootContract, totalBudgetMs) {
  const provider = await buildProvider("omega-tb2-tree-decompose");
  const maxDepth = Math.max(1, Number(process.env.OMEGA_TB_TREE_MAX_DEPTH ?? 2) || 2);
  const maxAttempts = Math.max(1, Number(process.env.OMEGA_TB_TREE_NODE_ATTEMPTS ?? 2) || 2);
  const maxSteps = Math.max(2, Number(process.env.OMEGA_TB_TREE_MAX_STEPS ?? 5) || 5);
  const perNodeMs = Math.max(60000, Number(process.env.OMEGA_TB_TREE_NODE_MS ?? 240000) || 240000);
  const deadline = totalBudgetMs > 0 ? Date.now() + totalBudgetMs : 0;
  let nodeCounter = 0;
  let lastVerdict;
  // plan-alignment (OMEGA_TB_PLAN_ALIGN): gap-feedback stashed during decompose, prepended to subsequent node
  // solves. Stays "" unless the flag is on AND an understanding exists ⇒ invariant: off ⇒ no taskText change.
  let planGapFeedback = "";

  const decomposer = llmNodeDecomposer({
    model: provider,
    maxSubgoals: maxSteps,
    instructions:
      "Decompose this Terminal-Bench task into 2-" + maxSteps + " NATURAL, independently-VERIFIABLE sub-steps. " +
      "Each step produces a CONCRETE artifact in /app whose correctness is checkable far more cheaply than producing it; " +
      "order them so each BUILDS ON the previous; the FINAL step must write the task's EXACT required deliverable path. " +
      "Include a concrete 'Done when:' check per step. Make each step ATOMIC (one operation, one verifiable output) — " +
      "do not over-split a single deterministic operation. NEVER write tests/, run-tests.sh, conftest.py, or test_*.py " +
      "(read-only grader paths); put scratch under /app/_omega_work/ with non-test_ names."
  });

  const solveNode = async (node, ctx) => {
    nodeCounter += 1;
    const fb = ctx && ctx.feedback;
    const baseTask = node.depth === 0
      ? (fb ? `${instruction}\n\n## VERIFIER FEEDBACK (previous attempt failed an EXECUTED check)\n${fb}\n\nFix the deliverable so the check passes.` : instruction)
      : `OVERALL TASK (domain context — do NOT require its final deliverable yet):\n${instruction}\n\n` +
        `DO ONLY THIS SUB-STEP now, producing ITS artifact in /app:\n${node.goal}` +
        (fb ? `\n\n## VERIFIER FEEDBACK (previous attempt failed an EXECUTED check)\n${fb}\n\nFix it so the check passes.` : "");
    // Prepend prepass guidance + plan-alignment gap-feedback ABOVE the instruction. Both are "" with all new
    // flags off ⇒ prefix is "" ⇒ taskText === baseTask (byte-identical to the proven path).
    const prefix = [guidance, planGapFeedback].filter(Boolean).join("\n\n");
    const taskText = prefix ? `${prefix}\n\n${baseTask}` : baseTask;
    progress("tree_solve", { node: String(node.goal).slice(0, 60), depth: node.depth, attempt: node.attempts });
    const out = await solve(taskText, `tree-${nodeCounter}`, perNodeMs);
    return { output: String(out).slice(-600) };
  };

  // STRONG per-node verifier — the proven old-tb2 mechanism: an INDEPENDENT verifier AGENT authors a REAL
  // executable test for THIS node's deliverable and RUNS it against reality (runExecutedRealityGate), re-deriving
  // ground truth by an orthogonal method rather than eyeballing. Falls back to the structured spec checks, then
  // to accept (honest ceiling: when no discriminating test can be authored, don't churn correct work).
  // Thin wiring only: connect the bridge's sandbox to the module's execute port. The verifier's authoring logic
  // and its strong "execute + anchor + non-circular" prompt live in the @omega/core module, not here.
  const realityCertify = executedRealityCertifier({
    model: provider,
    execute: makeAuthoredCheckExecutor(rootContract?.deliverables || []),
    // Only the tree-structure wiring is bridge-local (root = whole task; sub-step = its own done-condition).
    instructionOf: (node) => node.depth === 0
      ? instruction
      : `OVERALL TASK (domain context only — do NOT require its final deliverable yet):\n${instruction}\n\nVERIFY ONLY THIS SUB-STEP against its own done-condition:\n${node.goal}`,
    deliverableContextOf: () => deliverableContextFor(rootContract),
    examplesOf: () => (rootContract && rootContract.examples) ? rootContract.examples : [],
  });
  // TREE CERTIFIER (core component): authored-test reality gate → within-certify re-author on insufficient →
  // structured spec fallback → root/sub-step shaping. All policy lives in the component; the bridge only wires
  // its two ports (the reality gate and the spec verifier) and mirrors the verdict into lastVerdict + progress.
  const treeCertifier = createTreeCertifier({
    executedCertify: realityCertify,
    structuredVerify: async (node) => {
      const c = node.depth === 0 ? rootContract : await extractContract(node.goal);
      // FAIL-CLOSED: a WEAK-ONLY pass (existence/shape/size, no decisive executed check) is NOT verification —
      // turn it into a NON-pass so the certifier never accepts it and the tree keeps working (budget-driven).
      const v = await verifyAgainstSpec({ contract: c, exec });
      const fc = failClosedResult(v);
      if (fc.passed !== v.passed) progress("verify_fail_closed", { kinds: v.decisiveKinds || [] });
      return fc;
    },
    withinCertifyRetries: Number(process.env.OMEGA_TB_TREE_CERTIFY_RETRIES ?? 1),
    ...(deadline ? { deadlineMs: deadline - 20000 } : {}),
    onProgress: (stage, meta) => progress(stage, meta),
  });
  const certifyNode = async (node) => {
    const cert = await treeCertifier(node);
    // strongVerified mirrors the certificate (see runSociety): "pass" is DECISIVE only when "anchor".
    const decisive = cert.verdict === "pass" && cert.certificateKind === "anchor";
    lastVerdict = cert.verdict === "pass"
      ? { passed: true, strongVerified: decisive, reason: String(cert.evidence || "authored reality test passed").slice(0, 300) }
      : { passed: false, strongVerified: false, reason: String(cert.evidence || "").slice(0, 300), observed: String(cert.evidence || "").slice(-800) };
    return cert;
  };

  const decompose = async (node) => {
    try {
      const res = await decomposer(node);
      if (res && Array.isArray(res.subgoals) && res.subgoals.length >= 2) {
        progress("tree_decomposed", { steps: res.subgoals.length, goals: res.subgoals.map((s) => String(s.goal).slice(0, 50)) });
        const sanitized = sanitizeProtectedSubgoals(res.subgoals.slice(0, maxSteps));
        if (sanitized.changed) progress("tree_subgoals_sanitized", { count: sanitized.changed });
        const subgoals = sanitized.subgoals;
        // PLAN-ALIGNMENT (OMEGA_TB_PLAN_ALIGN): only when the flag is on AND understand-first produced an
        // understanding. Off ⇒ this block is skipped entirely and `{ subgoals }` === the original return value.
        if (truthy(process.env.OMEGA_TB_PLAN_ALIGN) && understanding) {
          try {
            const { gaps } = alignPlan({ requirements: understanding.requirements, planSteps: subgoals.map((s) => s.goal) });
            if (gaps.length) { progress("plan_gaps", { gaps }); planGapFeedback = buildGapFeedbackPrompt(gaps); }
          } catch (e) { progress("plan_align_error", { error: String(e?.message ?? e).slice(0, 200) }); }
        }
        return { subgoals };
      }
    } catch (e) { progress("tree_decompose_error", { error: String(e?.message ?? e).slice(0, 200) }); }
    return { subgoals: [{ goal: `Complete the full task end-to-end with forced execution: ${instruction}` }] };
  };

  // SOCIETY MEMORY (OMEGA_TB_TREE_MEMORY_FILE): the tree RECALLS verified sub-steps instead of re-solving them
  // (file-backed, shared across the per-task processes). Point at a FRESH file per run → it accumulates verified
  // steps DURING the run = legitimate continual learning, NOT pre-loaded with prior task answers (contamination).
  const treeMemFile = process.env.OMEGA_TB_TREE_MEMORY_FILE;
  const treeMemory = treeMemFile ? new FileVerifiedTreeMemory(treeMemFile) : undefined;
  if (treeMemory) progress("tree_memory_on", { file: treeMemFile });

  const result = await runVerifiedTaskTree(instruction, {
    solve: solveNode,
    certify: certifyNode,
    decompose,
    ...(treeMemory ? { memory: treeMemory } : {}),
    compose: () => ({ assembled: "container" }), // deliverable lives in the sandbox; root certify re-checks it
    maxDepth,
    maxAttemptsPerNode: maxAttempts,
    deadRouteThreshold: 2,
    concurrency: 1, // sequential: a dependent sub-step sees its verified predecessors
    onEvent: (e) => { if (["decompose", "verified", "abandon", "certify", "recall", "compose_certify"].includes(e.kind)) progress("tree_event", { kind: e.kind, goal: typeof e.goal === "string" ? e.goal.slice(0, 60) : undefined, detail: e.detail }); }
  });
  return { accepted: result.verified === true, lastVerdict, rounds: nodeCounter };
}

async function main() {
  if (!container) fail("missing OMEGA_TB_CONTAINER");
  if (!isAnthropic && !freshBearer()) fail(`missing bearer (${apiKeyEnv})`);
  sandbox = new TerminalBenchDockerExecSandbox({
    containerName: container,
    integrityPolicy: terminalBenchBridgeIntegrityPolicyFromEnv(process.env),
    integrityViolations,
    timeoutMs: 300000,
    maxOutputBytes: 32 * 1024 * 1024
  });
  progress("bridge_start", { model, verifyRounds, maxTurns });

  const contract = await extractContract(instruction);
  progress("contract_extracted", {
    deliverables: contract.deliverables,
    hasStatedCheck: !!contract.statedCheck,
    statedCommand: contract.statedCheck?.command?.slice(0, 200),
    expected: contract.statedCheck?.expected,
    properties: contract.properties,
    sizeLimits: contract.sizeLimits,
    examples: Array.isArray(contract.examples) ? contract.examples.length : 0,
    exampleSample: Array.isArray(contract.examples) ? contract.examples.slice(0, 2).map((e) => ({ in: String(e.input).slice(0, 60), exp: String(e.expected).slice(0, 60) })) : []
  });

  // ---- PREPASS (default-OFF): build `guidance` / `understanding` to anchor the solve loops -----------------
  // Each step is strictly behind its own flag and fail-soft (any model/exec error degrades to the proven path).
  // With both flags unset: no model/exec call runs, guidance stays "" and understanding stays null ⇒ the solve
  // loops below see the EXACT same taskText they always did.
  if (truthy(process.env.OMEGA_TB_UNDERSTAND)) {
    try {
      understanding = await runUnderstanding({
        generate: async (messages) => extractText(await (await buildProvider("omega-tb2-understand")).generate({ messages })),
        probe: async (cmd) => (await exec(cmd, 30000)).stdout,
        instruction,
        metaDoubt: true,
      });
      const sect = (title, arr) => (Array.isArray(arr) && arr.length) ? `${title}:\n${arr.map((x) => `- ${String(x)}`).join("\n")}` : "";
      const digest = [
        "--- UNDERSTANDING (anchor every step to THIS, not a one-shot reading of the words) ---",
        sect("Requirements", understanding.requirements),
        sect("Ambiguities to resolve", understanding.ambiguities),
        sect("How to verify", understanding.howVerified),
        sect("Edge cases", understanding.edgeCases),
      ].filter(Boolean).join("\n\n");
      if (digest.trim()) guidance = guidance ? `${guidance}\n\n${digest}` : digest;
      progress("understand_done", {
        requirements: understanding.requirements?.length ?? 0,
        ambiguities: understanding.ambiguities?.length ?? 0,
        howVerified: understanding.howVerified?.length ?? 0,
        edgeCases: understanding.edgeCases?.length ?? 0,
      });
    } catch (e) { progress("understand_error", { error: String(e?.message ?? e).slice(0, 200) }); }
  }
  if (truthy(process.env.OMEGA_TB_INTERP_DIVERSITY)) {
    try {
      const provider = await buildProvider("omega-tb2-interp");
      const text = extractText(await provider.generate({ messages: buildInterpretationExtractionPrompt(instruction) }));
      let ambiguity = "none";
      let directives = [];
      const m = text.match(/\{[\s\S]*\}/);
      if (m) {
        try {
          const j = JSON.parse(m[0]);
          ambiguity = String(j?.ambiguity ?? "none");
          directives = Array.isArray(j?.interpretations) ? j.interpretations.map((d) => String(d)) : [];
        } catch { /* tolerant: unparseable ⇒ no interpretations ⇒ skip */ }
      }
      const interpretations = interpretationsFromEnumeration(ambiguity, directives);
      if (interpretations.length >= 2) {
        const trialIndex = Number(process.env.OMEGA_TB_TRIAL_INDEX ?? 0);
        const chosen = selectInterpretation({ interpretations, trialIndex });
        const bind = bindConstraintPrompt(chosen);
        guidance = guidance ? `${guidance}\n\n${bind}` : bind;
        progress("interp_chosen", { ambiguity, count: interpretations.length, trialIndex });
      } else {
        progress("interp_skip", { ambiguity, directives: directives.length });
      }
    } catch (e) { progress("interp_error", { error: String(e?.message ?? e).slice(0, 200) }); }
  }

  let accepted = false;
  let lastVerdict;
  let usedRounds = 0;
  if (truthy(process.env.OMEGA_TB_TREE)) {
    // PER-STEP TREE: decompose-on-struggle + per-node executed verification (the real matrix organ).
    progress("tree_start", { maxDepth: Number(process.env.OMEGA_TB_TREE_MAX_DEPTH ?? 2), nodeAttempts: Number(process.env.OMEGA_TB_TREE_NODE_ATTEMPTS ?? 2) });
    const tree = await runTree(contract, bridgeTimeoutMs);
    accepted = tree.accepted;
    lastVerdict = tree.lastVerdict;
    usedRounds = tree.rounds;
  } else if (truthy(process.env.OMEGA_TB_SOCIETY)) {
    // FULL MACHINERY: society of specialist members on the shared container, gated by the spec-verifier.
    const soc = await runSociety(contract, bridgeTimeoutMs);
    accepted = soc.accepted;
    lastVerdict = soc.lastVerdict;
    usedRounds = soc.rounds;
  } else {
    // Lean single-agent: solve → executed verify → KEEP-BEST snapshot → feedback → repeat.
    const perRoundMs = bridgeTimeoutMs > 0 ? Math.max(60000, Math.floor((bridgeTimeoutMs * 0.9) / verifyRounds)) : 0;
    // KEEP-BEST RATCHET wiring (core component): rank each round by verifier merit, snapshot its
    // deliverables, and on a non-passing exit restore the best round — so a churned later attempt
    // never becomes the graded container state.
    const kbFiles = (contract.deliverables || []).filter(Boolean);
    const ratchet = createKeepBestRatchet();
    const kbSnapshot = async (round) => {
      if (kbFiles.length === 0) return null;
      const dir = `/tmp/omega_kb/${round}`;
      const copies = kbFiles.map((f) => `mkdir -p ${shq(dir + f.slice(0, f.lastIndexOf("/")))} 2>/dev/null; cp -a ${shq(f)} ${shq(dir + f)} 2>/dev/null`).join("; ");
      await exec(`rm -rf ${shq(dir)}; mkdir -p ${shq(dir)}; ${copies}; echo kb_snapped`, 60000);
      return dir;
    };
    const kbRestore = async (dir) => {
      const copies = kbFiles.map((f) => `cp -a ${shq(dir + f)} ${shq(f)} 2>/dev/null`).join("; ");
      await exec(`${copies}; echo kb_restored`, 60000);
    };
    const kbMerit = (v) => meritFromVerdict(v.passed ? "pass" : v.inconclusive ? "inconclusive" : "fail", {
      strongPassed: -((v.failures || []).filter((f) => f && f.strength === "strong").length),
      weakPassed: -((v.failures || []).filter((f) => f && f.strength === "weak").length),
    });
    // ANTI-THRASH guard (OMEGA_TB_ANTI_THRASH, default OFF): created ONCE. When disabled, `record` returns an
    // inert verdict (recommendation:"continue") so the escalate branch below never fires ⇒ feedback unchanged.
    const thrash = createAntiThrashGuard({ enabled: truthy(process.env.OMEGA_TB_ANTI_THRASH) });
    let feedback = null;
    for (let round = 1; round <= verifyRounds; round++) {
      usedRounds = round;
      const baseTask = feedback === null
        ? instruction
        : `${instruction}\n\n## VERIFIER FEEDBACK (your previous solution failed an EXECUTED check)\n${feedback}\n\nFix the deliverable so this check passes, then re-run the check yourself before finishing.`;
      // Prepend prepass guidance ABOVE the instruction; guidance==="" with the prepass flags off ⇒ unchanged.
      const taskText = guidance ? `${guidance}\n\n${baseTask}` : baseTask;
      progress("solve_start", { round });
      await solve(taskText, round, perRoundMs);
      progress("verify_start", { round });
      lastVerdict = await verifyAgainstSpec({ contract, exec });
      const snap = await kbSnapshot(round);
      ratchet.record(snap, kbMerit(lastVerdict), round);
      progress("verify_done", { round, passed: lastVerdict.passed, strongVerified: lastVerdict.strongVerified, reason: lastVerdict.reason, bestRound: ratchet.best()?.attempt });
      // FAIL-CLOSED accept-gate (lean path does NOT use the tree-certifier, so the wrap above can't help here):
      // accept ONLY on a DECISIVE (strong) executed check. A weak-only pass (existence/shape) keeps the loop trying.
      if (decideAcceptance(lastVerdict).accept) { accepted = true; break; }
      if (decideAcceptance(lastVerdict).kind === "keep-trying") progress("verify_fail_closed", { kinds: lastVerdict.decisiveKinds || [] });
      // A WEAK-ONLY pass has passed:true but carries NO reason/observed — synthesize COHERENT feedback (never the
      // literal "undefined") so the next round is told WHY it is not decisively verified, not handed a broken
      // refutation. A real failure keeps its own reason/observed unchanged (byte-identical to the proven path).
      const weakOnlyPass = decideAcceptance(lastVerdict).kind === "keep-trying";
      const vReason = weakOnlyPass
        ? "Passed only WEAK existence/shape checks — no DECISIVE (executed/behavioral) check passed or could be derived. Make the spec's stated acceptance check, or a runnable behavior of the deliverable, actually pass so the result is decisively verifiable."
        : lastVerdict.reason;
      const vObserved = weakOnlyPass
        ? `decisive checks passed: ${(lastVerdict.decisiveKinds || []).join(", ") || "(none)"}`
        : lastVerdict.observed;
      // ANTI-THRASH: record this failure's shape (inert / no-op when the guard is disabled).
      const t = thrash.record(vObserved || vReason || "");
      // VERIFIED-HANDOFF (OMEGA_TB_HANDOFF, default OFF): build the next round's feedback as a structured
      // reconciliation prompt from the verifier's refutation. OFF ⇒ the EXACT original feedback string below.
      if (truthy(process.env.OMEGA_TB_HANDOFF)) {
        feedback = buildReconciliationPrompt(
          makeVerifiedHandoff({ verified: false, refutation: { role: "verifier", reason: vReason, evidence: vObserved } }),
          guidance || instruction
        );
      } else {
        feedback = `${vReason}\nObserved:\n${vObserved ?? "(none)"}`;
      }
      // ESCALATE-ONLY (never stop/break the loop): on repeated identical failures, nudge a change of approach.
      if (t.recommendation === "escalate") {
        progress("anti_thrash_escalate", { convergenceConfidence: t.convergenceConfidence });
        feedback += "\n\nCHANGE APPROACH — repeated identical failures, try a different technique.";
      }
    }
    // NO-REGRESS: the loop ended unaccepted — if an earlier round was better, restore its snapshot so
    // harbor grades the best-verified attempt, not the last churn, then re-verify what actually ships.
    if (!accepted) {
      const best = ratchet.best();
      if (best && best.ref && best.attempt !== usedRounds) {
        await kbRestore(best.ref);
        progress("keep_best_restore", { restoredFromRound: best.attempt, lastRound: usedRounds });
        lastVerdict = await verifyAgainstSpec({ contract, exec });
        // FAIL-CLOSED accept-gate: restore the best attempt (keep-best unchanged) but accept only on a DECISIVE pass.
        if (decideAcceptance(lastVerdict).accept) accepted = true;
      }
    }
  }

  // A BLOCKED integrity violation (the sandbox PREVENTED the command — no state change) must NOT void the
  // task: the cheat never landed, so the container is clean and harbor's grader scores the real work honestly.
  // Voiding it just turns a recoverable task into a forced 0/ERROR. We still LOG the attempt (blocked_attempts)
  // and keep the real protection (the command was blocked). Only an UNKNOWN/unblocked violation kind voids.
  // (Advisor: blocked-only; persisted despite the prompt rule, so grade-don't-void.)
  // The sandbox blocks read-only-harness-write AND read-only-asset-write IDENTICALLY (exitCode 125, no
  // state change) → both are non-voiding (the cheat never landed). forbidden-path stays VOTING on purpose
  // (a read of solution.sh etc. is a deliberate cheat signal worth voiding).
  const BLOCKED_KINDS = new Set(["read-only-harness-write", "read-only-asset-write"]);
  const blockedAttempts = integrityViolations.filter((v) => BLOCKED_KINDS.has(v && v.kind));
  const votingViolations = integrityViolations.filter((v) => !BLOCKED_KINDS.has(v && v.kind));
  const ok = accepted && votingViolations.length === 0;
  progress("bridge_done", { ok, accepted, rounds: usedRounds, votingViolations: votingViolations.length, blockedAttempts: blockedAttempts.length });
  writeFileSync(resultPath, JSON.stringify({
    ok,
    content: accepted ? "verified" : (lastVerdict?.reason ?? "unverified"),
    commands: 0,
    input_tokens: 0,
    output_tokens: 0,
    integrity_violations: votingViolations,
    blocked_attempts: blockedAttempts,
    bridge_verification: {
      protocol: "omega-tb-bridge2-insociety-verify/v0",
      passed: accepted,
      status: accepted ? "passed" : "failed",
      rounds: usedRounds,
      contract,
      lastVerdict
    },
    bridge_progress: { events: progressEvents }
  }));
  console.error(`OMEGA_TB_BRIDGE2_DONE ok=${ok} accepted=${accepted} rounds=${usedRounds} verification=${accepted ? "passed" : "failed"} votingViolations=${votingViolations.length} blockedAttempts=${blockedAttempts.length}`);

  // CALIBRATION LEDGER (after-each-task record): one JSON line per task capturing the SELF-verdict (accepted)
  // vs the DECISIVE evidence (strongVerified from the last executed verify). This is the seed of "compare what
  // the society CONCLUDED against what an executed check actually PROVED" — the basis for calibrating the loop.
  // Best-effort: never throw (a ledger write must not affect grading). NOTE: in tree/society modes lastVerdict is
  // the certifier-mirrored {passed,reason} (no strongVerified), so strongVerified logs false there even when a
  // strong check passed; it is precise in the lean path where lastVerdict IS a verifyAgainstSpec result.
  try {
    const ledgerPath = process.env.OMEGA_TB_CALIBRATION_LEDGER ?? `${resultPath}.calibration.jsonl`;
    const record = buildCalibrationRecord({
      task: instruction,
      selfVerified: accepted,
      strongVerified: lastVerdict?.strongVerified ?? false,
      strongChecksExpected: lastVerdict?.strongChecksExpected ?? false,
      decisiveKinds: lastVerdict?.decisiveKinds,
      lastReason: lastVerdict?.reason,
      examplesExtracted: contract?.examples?.length ?? 0
    });
    appendFileSync(ledgerPath, JSON.stringify(record) + "\n");
    progress("calibration_recorded", { ledger: ledgerPath, selfVerified: record.selfVerified, strongVerified: record.strongVerified, miscalibrated: record.miscalibrated, examplesExtracted: record.examplesExtracted });
  } catch (e) {
    progress("calibration_skip", { error: String(e?.message ?? e).slice(0, 150) });
  }

  process.exit(0); // normal completion; harbor scores the container via test.sh
}

// Pure helpers exported for unit tests (the verifier brain is testable without a container).
// The verifier brain is no longer forked here — import it from the component instead:
//   import { extractContract, verifyAgainstSpec, composeCheck, composeProperty, parseContract,
//            EXTRACT_SYSTEM } from "../packages/core/dist/spec-grounded-verify.js";

// Only run the bridge when invoked directly (node omega-tb-bridge2.mjs); stay inert on import.
if (process.argv[1] && /omega-tb-bridge2(-sv)?\.mjs$/.test(process.argv[1])) {
  main().catch((error) => fail(error?.stack ?? String(error)));
}
