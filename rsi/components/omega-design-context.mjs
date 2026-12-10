#!/usr/bin/env node
// omega-design-context - large architecture-aware system context for Omega members.
//
// The transcript bible is megabytes long. Replaying it verbatim on every model
// call would crowd out the current task and exact evidence. This component builds
// a large, bounded constitution block from the canonical architecture docs plus
// transcript pointers/excerpts, so Society and Matrix know the design while still
// preserving context-budget control.

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { organCatalogEdges, societyOrganCatalog, summarizeOrganCatalog } from "./organ-catalog.mjs";

export const OMEGA_DESIGN_CONTEXT_PROTOCOL = "omega-design-context/v0";

const DEFAULT_REAL_MAX_CHARS = 750000;
const DEFAULT_SMOKE_MAX_CHARS = 12000;
const DEFAULT_CONTEXT_WINDOW_MAX_TOKENS = 1000000;
const DEFAULT_ADAPTIVE_WINDOW_FRACTION = 0.6;

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

function envFlag(env = {}, key = "", fallback = true) {
  const raw = env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function envNum(env = {}, key = "", fallback = 0) {
  const raw = env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function repoRootFromHere() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

function readMaybe(root, rel) {
  const file = resolve(root, rel);
  if (!existsSync(file)) return "";
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

function clipHeadTail(text = "", maxChars = 1000, mode = "middle") {
  const s = String(text || "").trim();
  const max = Math.max(0, Number(maxChars) || 0);
  if (!max || s.length <= max) return s;
  const marker = "\n\n[... clipped by omega-design-context; inspect the referenced file for full text ...]\n\n";
  if (max <= marker.length + 40) return s.slice(0, max);
  if (mode === "tail") return marker + s.slice(-(max - marker.length));
  if (mode === "head") return s.slice(0, max - marker.length) + marker;
  const head = Math.floor((max - marker.length) * 0.58);
  const tail = Math.max(0, max - marker.length - head);
  return s.slice(0, head) + marker + s.slice(-tail);
}

function section(title, rel, body, maxChars, mode = "middle") {
  const clipped = clipHeadTail(body, maxChars, mode);
  if (!clipped) return "";
  return [
    "## " + title,
    "Source: `" + rel + "`",
    "",
    clipped,
  ].join("\n");
}

function generatedSection(title, source, body, maxChars, mode = "middle") {
  const clipped = clipHeadTail(body, maxChars, mode);
  if (!clipped) return "";
  return [
    "## " + title,
    "Generated from: `" + source + "`",
    "",
    clipped,
  ].join("\n");
}

function organById(organs = []) {
  return new Map((organs || []).filter(Boolean).map((organ) => [organ.id, organ]));
}

function edgeKind(edges = [], from, to) {
  const hit = (edges || []).find((edge) => edge && edge.from === from && edge.to === to);
  return hit ? hit.kind : "then";
}

function flowLine(name, ids = [], organs = [], edges = []) {
  const byId = organById(organs);
  const parts = [];
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const organ = byId.get(id);
    parts.push(id + (organ ? " [" + organ.layer + "]" : ""));
    if (i < ids.length - 1) parts.push("--" + edgeKind(edges, id, ids[i + 1]) + "-->");
  }
  return "- " + name + ": " + parts.join(" ");
}

export function buildOmegaOrganFlowGuide({ profile = "" } = {}) {
  const organs = societyOrganCatalog({ profile });
  const edges = organCatalogEdges(organs);
  const summary = summarizeOrganCatalog(organs);
  const layerOrder = [
    "society", "task-ecology", "artifact-contract", "reasoning", "verification",
    "memory", "tools", "self-observation", "self-modification", "selection",
    "lineage", "runtime", "self-description", "control", "task-profile",
  ];
  const byLayer = new Map();
  for (const organ of organs) {
    const layer = organ.layer || "unknown";
    if (!byLayer.has(layer)) byLayer.set(layer, []);
    byLayer.get(layer).push(organ);
  }

  const lines = [
    "OMEGA ORGAN AND FLOW GUIDE",
    "Purpose: every task cell/member should know the organs available, when to use them, and the normal execution flows.",
    "Catalog protocol: generated from `rsi/components/organ-catalog.mjs`; do not hand-maintain a duplicate organ list.",
    "",
    "Layer counts: " + Object.keys(summary).sort().map((layer) => layer + "=" + summary[layer]).join(", "),
    "",
    "When to use layers:",
    "- society: choose and grow roles/specialists for the current task need.",
    "- task-ecology: create/rotate N task cells, allocate inner cells, schedule role waves, and coordinate over mesh.",
    "- reasoning: decompose the task and turn curiosity into falsifiable checks.",
    "- artifact-contract: force each role/team to leave a gradeable artifact, proof, or oracle-visible failure.",
    "- verification: execute, refute, triangulate, and certify; never let the producer grade itself.",
    "- memory: recall/share reusable lessons while filtering exact answer or patch replay.",
    "- tools: use existing host/web/file/python tools, repair them, or forge reusable tools when repeated work demands it.",
    "- self-observation: turn logs/traces/activation gaps into issue candidates.",
    "- self-modification: route reusable code/organs/memory/tool fixes through gated source lineage and promotion.",
    "- selection: credit real fresh wins to lineage/cell DNA and decide promotion/recombination.",
    "- lineage: run members through their branch/worktree ABI and record tamper-evident succession.",
    "- runtime: protect long TB2/SWE walls, timeboxes, and canonical paths.",
    "",
    "Normal flows:",
    flowLine("Task intake to committee", ["benchmark-selection", "benchmark-fair-queue", "society-workboard", "task-batch-tree", "elastic-task-tree", "task-cell-capacity", "task-cell-context", "society-cell-committee"], organs, edges),
    flowLine("Committee to mesh/artifact", ["society-cell-committee", "cell-staffing-policy", "task-cell-scheduler", "task-cell-mesh-protocol", "delegate-discipline", "task-cell-role-evidence", "task-cell-artifact-policy"], organs, edges),
    flowLine("Artifact to certification", ["task-cell-artifact-policy", "artifact-finalizer", "candidate-artifact-repair", "candidate-oracle-readiness", "acceptance-gate", "verify-by-execution", "triangulate", "certification-policy"], organs, edges),
    flowLine("Heavy-task proof lane", ["producer-proof-obligation", "producer-smoke-proof", "candidate-oracle-readiness", "acceptance-gate"], organs, edges),
    flowLine("Memory lane", ["brain-memory", "runtime-recall-bridge", "member-context-manager", "context-pruning", "delegate-discipline"], organs, edges),
    flowLine("Generic memory transfer", ["memory-transfer-filter", "runtime-recall-bridge", "member-context-manager"], organs, edges),
    flowLine("Tool emergence lane", ["basic-tools", "tool-forge-exposure-policy", "tool-use-pressure", "tool-lifecycle", "tool-compounding", "organ-forge", "tool-lifecycle"], organs, edges),
    flowLine("Issue observation to Matrix feedback", ["self-witness", "organ-activation-proof", "autonomy-trace-observer", "society-improvement-organ", "matrix-feedback-loop", "society-mutation-queue"], organs, edges),
    flowLine("Source self-improvement gate", ["society-mutation-queue", "society-mutation-actuator", "society-mutation-evaluator", "safe-modify", "matrix-evolution"], organs, edges),
    flowLine("Source patch preflight", ["source-contract-registry", "source-edit-contract-context", "source-diff-builder", "source-patch-preflight", "source-nonvacuity", "source-side-effect-policy", "source-quality-policy", "source-canary-policy"], organs, edges),
    flowLine("Regression fallback", ["source-regression-fallback", "safe-modify"], organs, edges),
    flowLine("Lineage execution", ["global-worker-lineage", "lineage-society", "lineage-execution", "lineage-ledger", "lineage-memory"], organs, edges),
    flowLine("Selection/promotion", ["fitness-attribution", "honest-scoreboard", "matrix-evolution", "genome-evolution", "population", "population-selection", "global-worker-lineage"], organs, edges),
    "",
    "Catalog organs by layer:",
  ];

  const orderedLayers = [
    ...layerOrder.filter((layer) => byLayer.has(layer)),
    ...[...byLayer.keys()].filter((layer) => !layerOrder.includes(layer)).sort(),
  ];
  for (const layer of orderedLayers) {
    lines.push("");
    lines.push("[" + layer + "]");
    for (const organ of (byLayer.get(layer) || []).sort((a, b) => a.id.localeCompare(b.id))) {
      lines.push("- " + organ.id + " (`" + organ.component + "`): " + cleanText(organ.purpose, 220) + " | evidence=" + (organ.evidence || "?") + " | mutable=" + (organ.mutable ? "yes" : "no") + (organ.protected ? " | protected=yes" : ""));
    }
  }

  return lines.join("\n");
}

function defaultMaxChars(env = {}) {
  const explicit = Number(env.OMEGA_ORG_DESIGN_CONTEXT_CHARS || env.OMEGA_DESIGN_CONTEXT_CHARS || 0);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const smoke = envFlag(env, "OMEGA_ORG_SMOKE", false) || envFlag(env, "OMEGA_SMOKE", false);
  return smoke ? DEFAULT_SMOKE_MAX_CHARS : DEFAULT_REAL_MAX_CHARS;
}

export function resolveOmegaDesignContextBudget({ env = process.env, maxChars = null } = {}) {
  const requestedMaxChars = maxChars == null ? defaultMaxChars(env) : Math.max(0, Number(maxChars) || 0);
  const rawMode = String(env && (env.OMEGA_ORG_DESIGN_CONTEXT_MODE || env.OMEGA_DESIGN_CONTEXT_MODE) || "adaptive").trim().toLowerCase();
  const mode = ["force", "forced", "full"].includes(rawMode) ? "force" : "adaptive";
  const windowMaxTokens = Math.floor(envNum(env, "OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS", DEFAULT_CONTEXT_WINDOW_MAX_TOKENS));
  const windowFraction = Math.min(0.9, Math.max(0.05, envNum(env, "OMEGA_ORG_DESIGN_CONTEXT_WINDOW_FRACTION", DEFAULT_ADAPTIVE_WINDOW_FRACTION)));
  const adaptiveMaxChars = Math.max(DEFAULT_SMOKE_MAX_CHARS, Math.floor(windowMaxTokens * 4 * windowFraction));
  const effectiveMaxChars = mode === "force" ? requestedMaxChars : Math.min(requestedMaxChars, adaptiveMaxChars);
  return {
    mode,
    requestedMaxChars,
    effectiveMaxChars,
    maxChars: effectiveMaxChars,
    windowMaxTokens,
    windowFraction,
    adaptiveMaxChars,
    reason: mode === "force"
      ? "forced"
      : (effectiveMaxChars < requestedMaxChars ? "capped-to-context-window" : "within-context-window"),
  };
}

function sourceBudget(maxChars) {
  const max = Math.max(2000, Number(maxChars) || DEFAULT_REAL_MAX_CHARS);
  return {
    architectureMemory: Math.min(90000, Math.floor(max * 0.15)),
    organFlowGuide: Math.min(120000, Math.floor(max * 0.2)),
    promptPatternAudit: Math.min(70000, Math.floor(max * 0.08)),
    transcriptAlignment: Math.min(120000, Math.floor(max * 0.16)),
    architecture: Math.min(160000, Math.floor(max * 0.24)),
    omega: Math.min(120000, Math.floor(max * 0.16)),
    problems: Math.min(120000, Math.floor(max * 0.18)),
    transcriptManifest: Math.min(30000, Math.floor(max * 0.05)),
    transcriptTail: Math.min(160000, Math.floor(max * 0.22)),
  };
}

export function buildOmegaDesignContext({
  sourceRoot = repoRootFromHere(),
  env = process.env,
  maxChars = null,
} = {}) {
  const root = resolve(sourceRoot || repoRootFromHere());
  const budget = resolveOmegaDesignContextBudget({ env, maxChars });
  const max = budget.effectiveMaxChars;
  if (!envFlag(env, "OMEGA_ORG_DESIGN_CONTEXT", true) || !max) {
    return { protocol: OMEGA_DESIGN_CONTEXT_PROTOCOL, enabled: false, maxChars: max, requestedMaxChars: budget.requestedMaxChars, budget, sections: [], text: "" };
  }
  const b = sourceBudget(max);
  const rel = {
    architectureMemory: "docs/programs/omega-self-improvement/rsi/ARCHITECTURE-MEMORY.md",
    promptPatternAudit: "docs/programs/omega-self-improvement/rsi/PROMPT_PATTERN_AUDIT_2026-07-05.md",
    transcriptAlignment: "docs/programs/omega-self-improvement/rsi/TRANSCRIPT_ALIGNMENT_2026-07-02.md",
    architecture: "docs/programs/omega-self-improvement/rsi/ARCHITECTURE.md",
    omega: "docs/programs/omega-self-improvement/rsi/OMEGA.md",
    problems: "docs/programs/omega-self-improvement/rsi/PROBLEMS.md",
    transcriptManifest: "docs/programs/omega-self-improvement/transcripts/user-message-bible.manifest.json",
    transcriptBible: "docs/programs/omega-self-improvement/transcripts/user-message-bible.md",
  };

  const preamble = [
    "OMEGA DESIGN CONTEXT (" + OMEGA_DESIGN_CONTEXT_PROTOCOL + ")",
    "This is architecture/constitution context, not benchmark evidence.",
    "",
    "Non-negotiable design invariants:",
    "- One global society accepts N tasks/prompts, builds an elastic task tree, and forms task-cell teams.",
    "- Multiple members/cells should work together on hard tasks; roles and specialists can emerge from need.",
    "- Shared memory/tools/mesh transfer reusable methods, not exact answer replay across tasks.",
    "- Scores are fresh pass@1 oracle wins; memory replay and retries do not count as new solves.",
    "- Society owns intelligence: observe traces/logs, classify issues, propose organs/tools/memory/source improvements, and learn from outcomes.",
    "- Matrix owns kernel/governance: process life, append-only logs, gates, promotion/demotion, rollback, and fallback.",
    "- Self-edits go through source lineage, protected gates, canaries, and promotion; no organ writes its own success criterion.",
    "- Keep code modular in reusable components under `rsi/components/`; do not grow `omega-org.mjs` as a monolith.",
    "- Before changing code, inspect existing components and wire/reuse them instead of recreating them.",
    "- Current active proof focus is TB2 + SWE unless explicitly overridden.",
    "",
    "Cell organ awareness quick map (full generated catalog guide follows below):",
    "- Task intake to committee: benchmark-selection -> benchmark-fair-queue -> society-workboard -> task-batch-tree -> elastic-task-tree -> society-cell-committee.",
    "- Same-task collaboration: cell-staffing-policy -> task-cell-scheduler -> task-cell-mesh-protocol -> delegate-discipline -> task-cell-role-evidence.",
    "- Artifact/certification: task-cell-artifact-policy -> artifact-finalizer -> candidate-artifact-repair -> candidate-oracle-readiness -> acceptance-gate -> verify-by-execution -> certification-policy.",
    "- [verification] use verify-by-execution, independent-verify, adversarial-refutation, triangulate, verifier-fabric, and certification-policy when truth/evidence is needed.",
    "- [memory] use brain-memory, runtime-recall-bridge, member-context-manager, context-pruning, lineage-memory, and memory-transfer-filter for reusable lessons without answer replay.",
    "- [self-modification] use autonomy-trace-observer -> society-improvement-organ -> matrix-feedback-loop -> society-mutation-queue, then source-contract-registry/source-diff-builder/source-patch-preflight/source-nonvacuity/source-side-effect-policy/source-quality-policy/source-canary-policy.",
    "- [tools] use basic-tools/python-runtime first; use tool-forge-exposure-policy to keep forge_tool/improve_tool/search_tools visible, use tool-use-pressure when ledger/store evidence shows tool-starvation, then tool-lifecycle/tool-compounding/organ-forge when a reusable tool is missing or unhealthy.",
    "- [selection/lineage] use fitness-attribution, honest-scoreboard, matrix-evolution, genome-evolution, population-selection, lineage-execution, lineage-ledger, and lineage-memory for real promotion credit.",
    "",
    "Long-horizon operating scaffold:",
    "- Treat this as one ambitious autonomous project: scope, execute, verify, and continue until completion or a real blocker.",
    "- Ground every progress/status claim in fresh tool, oracle, ledger, audit, or file evidence from the current run.",
    "- If the user is asking for assessment/QC, report findings and stop; if they ask for a change, implement the scoped change end to end.",
    "- Before ending, check whether the last planned action was actually executed; do not end on a promise to do work next.",
    "- Use parallel/long-lived task cells for independent subtasks; keep working while they run and intervene when context or evidence is missing.",
    "- Use fresh-context verification roles/subagents on a cadence for hard tasks; self-critique alone is not certification.",
    "- Tool/organ definitions are not enough: explicitly choose and call the relevant tool, verifier, memory, mesh, or source-lineage organ when it can provide evidence or make progress.",
    "- Store compact reusable lessons in memory with why they matter; update/delete stale lessons instead of duplicating chat or repo facts.",
    "- Do not stop, summarize, or shrink the task merely because context is large; use the design-context and memory layers intentionally.",
    "- Give each member the why, not only the instruction: the larger goal is a generic self-learning/self-improving task solver.",
    "- Communicate outcomes plainly: lead with what happened, then evidence and next required action; do not expose hidden reasoning.",
    "",
    "<omega_prompt_structure>",
    "<runtime_budget>",
    "- The design block is large by default but bounded; current evidence and task artifacts outrank generic doctrine.",
    "- Spend long walls on TB2/SWE when configured; do not shrink a hard task just because it is slow.",
    "- Ledger every completed attempt, including fail/wall/skip, so selection has a real signal.",
    "</runtime_budget>",
    "",
    "<behavior_contract>",
    "- Preserve Omega identity: generic autonomous task-solver first, benchmark worker second.",
    "- Treat user corrections as architecture constraints; update reusable components and docs when the correction is confirmed.",
    "- Stay evenhanded under failure: report what is working, what is not proven, and the next falsifiable check.",
    "- Do not simulate tool output, oracle wins, file edits, commits, memory writes, mesh traffic, or agent collaboration.",
    "</behavior_contract>",
    "",
    "<memory_contract>",
    "- Apply memory as shared working knowledge, not as a quoted transcript dump.",
    "- Use memory for architecture continuity, task history, known failure modes, and reusable tactics.",
    "- Keep exact benchmark answers, patches, and one-off commands out of transferable memory unless they are attached to their original task evidence.",
    "- When the user asks what is remembered or implemented, answer from manifest/docs/ledgers with paths.",
    "</memory_contract>",
    "",
    "<tool_and_organ_contract>",
    "- Before inventing a component, search the organ catalog, RSI exports, runtime imports, docs, ledgers, and transcripts.",
    "- Treat existing component docs, SKILL.md files, benchmark adapters, and organ selftests as local skills: read the relevant one before code/write/run work.",
    "- Prefer existing organs/tools when they match the task category; absence of a perfect fit is a signal for emergence or source-improvement planning.",
    "- For file/code tasks, inspect relevant files first, then patch through scoped reusable components.",
    "- For source self-improvement, use source-lineage proposal, nonvacuity, contract registry, side-effect policy, quality policy, canary, and promotion gates.",
    "</tool_and_organ_contract>",
    "",
    "<request_evaluation_checklist>",
    "- Classify the request: assessment only, code change, run/monitor, benchmark solve, source improvement, memory/doc update, or user-facing explanation.",
    "- Identify the acceptance evidence before acting: oracle verdict, tests, syntax check, CSV proof, audit row, ledger row, commit/branch, or direct file diff.",
    "- Pick the task profile and artifact contract before solving: TB2 script/state proof, SWE patch/test proof, ARC candidate grid/code proof, or generic product deliverable.",
    "- Decide whether the task needs one member, a task-cell committee, specialist emergence, mesh exchange, or Matrix source lane.",
    "</request_evaluation_checklist>",
    "",
    "<context_window_management>",
    "- Keep a compact anchor: current goal, active run, benchmark selection, live files, latest scores, open gaps, and proof paths.",
    "- If context is pruned, preserve decisions and evidence, not verbose reasoning.",
    "- When resuming after interruption, sanity-check the newest user request against the active goal before acting.",
    "</context_window_management>",
    "",
    "<error_handling_and_fallback>",
    "- If an organ or tool fails, capture the error, classify whether it is infra/task/model/source, and either repair, rotate, or ledger the failure.",
    "- If a child/source version regresses, hold or demote it; do not let a broken self-edit become the live kernel.",
    "- If progress stalls on one hard task, rotate fairly and revisit with accumulated lessons rather than consuming all capacity.",
    "</error_handling_and_fallback>",
    "",
    "<omega_examples>",
    "<example name=\"status-report\">GOOD: read fresh logs/ledgers, report unique wins, active cells, current task, and gaps. BAD: say the system is improving without evidence.</example>",
    "<example name=\"task-solving\">GOOD: form a task-cell committee, exchange mesh intents/outcomes, produce a gradeable artifact, verify, and ledger. BAD: let one isolated member narrate without artifact or oracle.",
    "</example>",
    "<example name=\"source-self-improvement\">GOOD: create a child source proposal with contract evidence, run gates/canary, then promote or hold. BAD: directly patch live source and call it RSI.",
    "</example>",
    "<example name=\"memory\">GOOD: save compact reusable lessons with evidence and remove stale wrong lessons. BAD: replay exact benchmark answers or duplicate transcript text.",
    "</example>",
    "</omega_examples>",
    "</omega_prompt_structure>",
    "",
    "Prompt-pattern source note: adapted from public long-context agent prompt disclosures at a structural level: budget block, behavior block, memory system, tool contracts, request checklist, context management, and error handling. Do not copy third-party prompt text verbatim.",
    "",
    "Full raw owner-message bible path: `" + rel.transcriptBible + "`.",
    "Use the excerpts below for standing doctrine; inspect the full source files when changing architecture.",
  ].join("\n");

  const sections = [
    preamble,
    generatedSection("Organ And Flow Guide", "rsi/components/organ-catalog.mjs", buildOmegaOrganFlowGuide(), b.organFlowGuide),
    section("Current Architecture Memory", rel.architectureMemory, readMaybe(root, rel.architectureMemory), b.architectureMemory),
    section("Prompt Pattern Audit", rel.promptPatternAudit, readMaybe(root, rel.promptPatternAudit), b.promptPatternAudit),
    section("Transcript Alignment Requirements", rel.transcriptAlignment, readMaybe(root, rel.transcriptAlignment), b.transcriptAlignment),
    section("Git-Matrix RSI Architecture", rel.architecture, readMaybe(root, rel.architecture), b.architecture),
    section("Omega Master Doctrine", rel.omega, readMaybe(root, rel.omega), b.omega),
    section("Current Problems And Acceptance Bars", rel.problems, readMaybe(root, rel.problems), b.problems, "tail"),
    section("Transcript Bible Manifest", rel.transcriptManifest, readMaybe(root, rel.transcriptManifest), b.transcriptManifest, "head"),
    section("Recent Raw Owner Messages", rel.transcriptBible, readMaybe(root, rel.transcriptBible), b.transcriptTail, "tail"),
  ].filter(Boolean);

  const joined = sections.join("\n\n---\n\n");
  let text = joined;
  if (joined.length > max) {
    const body = sections.slice(1).join("\n\n---\n\n");
    const sep = "\n\n---\n\n";
    const remaining = max - preamble.length - sep.length;
    text = remaining > 200
      ? preamble + sep + clipHeadTail(body, remaining, "middle")
      : clipHeadTail(preamble, max, "head");
  }
  return {
    protocol: OMEGA_DESIGN_CONTEXT_PROTOCOL,
    enabled: true,
    maxChars: max,
    requestedMaxChars: budget.requestedMaxChars,
    budgetMode: budget.mode,
    windowMaxTokens: budget.windowMaxTokens,
    windowFraction: budget.windowFraction,
    adaptiveMaxChars: budget.adaptiveMaxChars,
    budgetReason: budget.reason,
    budget,
    sourceRoot: root,
    sections: sections.map((s) => s.slice(0, 80).replace(/\s+/g, " ")),
    text,
    chars: text.length,
  };
}

export function renderOmegaDesignContext(args = {}) {
  const ctx = buildOmegaDesignContext(args);
  return ctx.text || "";
}

export function appendOmegaDesignContextToInstructions(spec = {}, args = {}) {
  const block = renderOmegaDesignContext(args);
  if (!block) return spec || {};
  const prior = cleanText(spec && spec.instructions, 200000);
  return {
    ...(spec || {}),
    instructions: [block, prior].filter(Boolean).join("\n\n"),
  };
}

export function runOmegaDesignContextSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[omega-design-context] FAIL " + name);
    }
  };

  const root = mkdtempSync(resolve(tmpdir(), "omega-design-context-"));
  try {
    const docs = resolve(root, "docs/programs/omega-self-improvement/rsi");
    const transcripts = resolve(root, "docs/programs/omega-self-improvement/transcripts");
    mkdirSync(docs, { recursive: true });
    mkdirSync(transcripts, { recursive: true });
    writeFileSync(resolve(docs, "ARCHITECTURE-MEMORY.md"), "# Memory\nOne global society over N tasks.\n", "utf8");
    writeFileSync(resolve(docs, "PROMPT_PATTERN_AUDIT_2026-07-05.md"), "# Prompt Pattern Audit\nSectioned contracts, tool elicitation, examples, and context management.\n", "utf8");
    writeFileSync(resolve(docs, "TRANSCRIPT_ALIGNMENT_2026-07-02.md"), "# Alignment\nSociety owns intelligence. Matrix owns kernel.\n", "utf8");
    writeFileSync(resolve(docs, "ARCHITECTURE.md"), "# Architecture\nGit lineage and matrix promotion.\n", "utf8");
    writeFileSync(resolve(docs, "OMEGA.md"), "# Omega\nNo organ grades itself.\n", "utf8");
    writeFileSync(resolve(docs, "PROBLEMS.md"), "# Problems\nAcceptance bar: one society-authored source proposal improves pass@1.\n", "utf8");
    writeFileSync(resolve(transcripts, "user-message-bible.manifest.json"), "{\"messageCount\":7720}\n", "utf8");
    writeFileSync(resolve(transcripts, "user-message-bible.md"), "## msg\nmake reusable components, not monoliths\n", "utf8");

    const rendered = renderOmegaDesignContext({ sourceRoot: root, env: {}, maxChars: DEFAULT_SMOKE_MAX_CHARS });
    ok("renders protocol header", rendered.includes(OMEGA_DESIGN_CONTEXT_PROTOCOL));
    ok("renders owner invariants", rendered.includes("One global society") && rendered.includes("Society owns intelligence"));
    ok("renders organ flow guide", rendered.includes("OMEGA ORGAN AND FLOW GUIDE") && rendered.includes("Task intake to committee"));
    ok("renders organ layer map", rendered.includes("[verification]") && rendered.includes("verify-by-execution") && rendered.includes("[self-modification]"));
    ok("renders evidence-grounded long-run scaffold", rendered.includes("Ground every progress/status claim") && rendered.includes("fresh-context verification"));
    ok("renders tool elicitation scaffold", rendered.includes("Tool/organ definitions are not enough") && rendered.includes("source-lineage organ"));
    ok("renders structured Omega prompt map", rendered.includes("<omega_prompt_structure>") && rendered.includes("<request_evaluation_checklist>"));
    ok("renders prompt-pattern-derived contracts", rendered.includes("<memory_contract>") && rendered.includes("<context_window_management>") && rendered.includes("<error_handling_and_fallback>"));
    ok("renders local skill discovery", rendered.includes("SKILL.md") && rendered.includes("organ selftests"));
    ok("renders prompt pattern audit source", rendered.includes("Prompt Pattern Audit"));
    ok("renders compact good/bad examples", rendered.includes("<omega_examples>") && rendered.includes("BAD: directly patch live source"));
    ok("renders memory hygiene", rendered.includes("compact reusable lessons") && rendered.includes("update/delete stale lessons"));
    ok("renders transcript pointer", rendered.includes("user-message-bible.md"));
    ok("respects max chars", rendered.length <= DEFAULT_SMOKE_MAX_CHARS);

    const defaultBudget = buildOmegaDesignContext({ sourceRoot: root, env: {} });
    ok("default design context is large-context by default", defaultBudget.requestedMaxChars === DEFAULT_REAL_MAX_CHARS && defaultBudget.maxChars >= 600000 && defaultBudget.windowMaxTokens === 1000000);
    const adaptiveBudget = buildOmegaDesignContext({ sourceRoot: root, env: { OMEGA_ORG_DESIGN_CONTEXT_CHARS: "100000" } });
    ok("default long-context budget preserves 100k design context", adaptiveBudget.requestedMaxChars === 100000 && adaptiveBudget.maxChars === 100000 && adaptiveBudget.budgetReason === "within-context-window");
    ok("adaptive budget keeps organ awareness", adaptiveBudget.text.includes("Cell organ awareness quick map") && adaptiveBudget.text.includes("<omega_prompt_structure>"));
    const smallWindowBudget = buildOmegaDesignContext({ sourceRoot: root, env: { OMEGA_ORG_DESIGN_CONTEXT_CHARS: "100000", OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS: "32000" } });
    ok("adaptive budget still caps under explicitly small 32k window", smallWindowBudget.maxChars < 100000 && smallWindowBudget.budgetReason === "capped-to-context-window");
    const forcedBudget = buildOmegaDesignContext({ sourceRoot: root, env: { OMEGA_ORG_DESIGN_CONTEXT_CHARS: "100000", OMEGA_ORG_DESIGN_CONTEXT_MODE: "force" } });
    ok("force mode preserves requested design-context budget", forcedBudget.maxChars === 100000 && forcedBudget.budgetReason === "forced");
    const largeWindowBudget = buildOmegaDesignContext({ sourceRoot: root, env: { OMEGA_ORG_DESIGN_CONTEXT_CHARS: "100000", OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS: "200000" } });
    ok("large member window preserves 100k design-context budget", largeWindowBudget.maxChars === 100000 && largeWindowBudget.budgetReason === "within-context-window");

    const appended = appendOmegaDesignContextToInstructions({ instructions: "ROLE INSTRUCTION" }, { sourceRoot: root, env: {}, maxChars: 5000 });
    ok("appends before role instructions", appended.instructions.includes("OMEGA DESIGN CONTEXT") && appended.instructions.trim().endsWith("ROLE INSTRUCTION"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log("[omega-design-context-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runOmegaDesignContextSelftest() ? 0 : 1;
}
