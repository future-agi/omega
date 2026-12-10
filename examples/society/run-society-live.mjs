// run-society-live.mjs — LIVE proof that Omega's recursive society actually runs with a REAL model.
//
// Why this exists: the recursive holonic society (society-tree.ts / society-runtime.ts) was built,
// exported, and unit-tested ONLY against mock providers, and never wired into a live agent or run
// with a real LLM. This harness instantiates `runSocietyTree` with a REAL AnthropicMessagesProvider
// injected as the worker / decomposition / emergence model, on a composite goal, and prints exactly
// what happened — tree shape, expand/contract/escalate events, A2A message count, and the integrated
// result. NO mock providers anywhere. If the trace shows real delegation + a real merged artifact,
// the society ran for real. If it doesn't, we find out honestly instead of trusting in-jar tests.
//
// Usage:
//   node examples/society/run-society-live.mjs
// Env:
//   OMEGA_SOCIETY_MODEL   model id (default claude-opus-4-8)
//   ANTHROPIC_API_KEY     API key (or set OMEGA_ENV_FILE to load a dotenv-style file)
//   OMEGA_SOCIETY_STEPS   per-node step budget (default 6)
//   OMEGA_SOCIETY_DEPTH   root depthRemaining (default 2)
//   OMEGA_SOCIETY_SPAN    spanOfControl before expand() spawns a sub-society (default 3)

import { loadOptionalEnvFile } from "../load-env.mjs";

const core = await import("../../packages/core/dist/index.js");
const { AnthropicMessagesProvider, runSocietyTree } = core;

// ── Real Anthropic key (NEVER printed) ────────────────────────────────────────
loadOptionalEnvFile();
const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) { console.error("FATAL: set ANTHROPIC_API_KEY or OMEGA_ENV_FILE"); process.exit(2); }

const model = process.env.OMEGA_SOCIETY_MODEL ?? "claude-opus-4-8";
const steps = Number(process.env.OMEGA_SOCIETY_STEPS ?? "6");
const depthRemaining = Number(process.env.OMEGA_SOCIETY_DEPTH ?? "2");
const spanOfControl = Number(process.env.OMEGA_SOCIETY_SPAN ?? "3");

// ONE real provider, reused as worker + decomposition + emergence (the bridge's exact incantation).
const provider = new AnthropicMessagesProvider({
  id: "omega-society-live",
  model,
  authMode: "apiKey",
  token: () => apiKey,
});

// ── A composite goal that should decompose (and, with a small span, expand into sub-societies) ──
const rootCharter = {
  goal:
    "Build a small Python utility module `textkit.py` with TWO independent, fully-implemented, unit-tested " +
    "components: (1) parse_csv(text) that correctly handles quoted fields and commas inside quotes; " +
    "(2) pretty_json(obj, indent) that renders stable, sorted-key JSON. Deliver real code + tests for both.",
  successCriteria: [
    "parse_csv handles quoted fields with embedded commas",
    "pretty_json produces deterministic sorted-key output",
    "unit tests exist for both components",
  ],
  budget: { steps, depthRemaining },
  authorityScope: ["plan", "implement", "test", "delegate", "integrate"],
};

// Candidate pool — a manager (first) plus specialists; capabilities drive comparative-advantage bids.
const candidates = [
  { id: "agent:coordinator", name: "Coordinator", capabilities: "decomposition, delegation, integration, reviewing partial results into one deliverable" },
  { id: "agent:parser-eng", name: "ParserEngineer", capabilities: "string parsing, CSV/quoting edge cases, Python implementation" },
  { id: "agent:format-eng", name: "FormatEngineer", capabilities: "JSON serialization, deterministic formatting, Python implementation" },
  { id: "agent:test-eng", name: "TestEngineer", capabilities: "writing unit tests, finding edge cases, verification" },
];

const traceSink = [];
const startedAt = Date.now();
console.error(`[society-live] model=${model} steps=${steps} depth=${depthRemaining} span=${spanOfControl} candidates=${candidates.length}`);
console.error(`[society-live] goal: ${rootCharter.goal.slice(0, 90)}...`);
console.error(`[society-live] running with REAL provider (no mocks) — this WILL spend...`);

const initialSubSocietyCharters = depthRemaining >= 2
  ? [
      {
        goal: "Implement and unit-test parse_csv(text) in textkit.py handling quoted fields and embedded commas.",
        successCriteria: ["parse_csv handles quoted fields with embedded commas", "unit tests cover parse_csv"],
        budget: { steps: Math.max(2, Math.floor(steps / 2)), depthRemaining: depthRemaining - 1 },
        authorityScope: ["plan", "implement", "test"],
      },
      {
        goal: "Implement and unit-test pretty_json(obj, indent) in textkit.py producing deterministic sorted-key output.",
        successCriteria: ["pretty_json produces deterministic sorted-key output", "unit tests cover pretty_json"],
        budget: { steps: Math.max(2, Math.floor(steps / 2)), depthRemaining: depthRemaining - 1 },
        authorityScope: ["plan", "implement", "test"],
      },
    ].slice(0, Math.max(1, spanOfControl))
  : [];

let result;
try {
  result = await runSocietyTree(
    rootCharter,
    candidates,
    { quorum: 1, tenantId: "society-live", societyId: "society-live-root" },
    {
      spanOfControl,
      maxFlatRoleSlots: Math.max(3, spanOfControl),
      maxDepth: depthRemaining + 1,
      ...(initialSubSocietyCharters.length > 0 ? { initialSubSocietyCharters } : {}),
      ...(process.env.OMEGA_SOCIETY_MESH === "1" ? { mesh: { enabled: true } } : {}),
      runtimeOptions: {
        workerProvider: provider,
        decompositionProvider: provider,
        emergenceProvider: provider,
        maxPeerRounds: 1,
        termination: { maxRounds: 8, maxSubtaskRuns: 8, maxStallRounds: 3, maxWallClockMs: 8 * 60 * 1000 },
      },
      traceSink,
    }
  );
} catch (err) {
  console.error("[society-live] runSocietyTree THREW:", err?.stack ?? String(err));
  process.exit(1);
}

const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
const trace = result?.trace ?? {};
const interactions = Array.isArray(trace.interactions) ? trace.interactions
  : Array.isArray(trace.events) ? trace.events : [];
const kinds = {};
for (const e of interactions) { const k = e?.kind ?? e?.type ?? "?"; kinds[k] = (kinds[k] ?? 0) + 1; }

console.log("\n================= LIVE RECURSIVE SOCIETY RESULT =================");
console.log(`elapsed: ${elapsed}s`);
console.log(`succeeded: ${result?.rootResult?.succeeded ?? "?"}  terminationReason: ${result?.rootResult?.terminationReason ?? "?"}`);
console.log(`sub-societies: ${result?.rootResult?.subResults?.size ?? 0}`);
console.log(`metrics: ${JSON.stringify(result?.metrics ?? {})}`);
console.log(`expand/contract/escalate events (traceSink): ${traceSink.length}`);
for (const t of traceSink) console.log(`   • ${t.kind}  node=${t.nodeId}  ${JSON.stringify(t.metadata ?? {})}`);
console.log(`interaction trace events: ${interactions.length}`);
console.log(`   kinds: ${JSON.stringify(kinds)}`);
if (result?.mesh !== undefined) {
  console.log(`OPEN MESH: ${JSON.stringify(result.mesh.stats)}`);
  const msgs = (result.mesh.log?.messages ?? []).slice(0, 6);
  for (const m of msgs) console.log(`   ✉ ${m.from} → ${m.to}${m.crossNode ? " [CROSS-NODE]" : ""}${m.blocked ? " [BLOCKED]" : ""}: ${String(m.content).slice(0, 80)}`);
}
const merged = result?.rootResult?.mergedArtifact ?? result?.rootResult?.runResult?.mergedArtifact ?? "";
console.log(`merged artifact length: ${String(merged).length} chars`);
console.log("----- merged artifact (first 1200 chars) -----");
console.log(String(merged).slice(0, 1200));
console.log("================================================================");

// Write the full result for inspection.
const out = process.env.OMEGA_SOCIETY_OUT ?? "/tmp/omega-society-live-result.json";
try {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(out, JSON.stringify({ metrics: result?.metrics, status: result?.rootResult?.status, traceSink, kinds, merged }, null, 2));
  console.log(`full result → ${out}`);
} catch { /* ignore */ }
