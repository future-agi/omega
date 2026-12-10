#!/usr/bin/env node
// tool-forge-integration-qc - feature-level proof that the tool/forge lane is wired.
//
// This is read-only proof plumbing. It does not claim benchmark lift. It checks
// source integration plus current runtime artifacts so "tools are wired" is not a
// single vague checkbox.

import { fileURLToPath } from "node:url";
import { csvEscape } from "./proof-csv.mjs";

export const TOOL_FORGE_INTEGRATION_QC_PROTOCOL = "omega-tool-forge-integration-qc/v0";

export const TOOL_FORGE_INTEGRATION_QC_COLUMNS = [
  "feature_id",
  "layer",
  "owner_requirement",
  "implementation_files",
  "wiring_status",
  "runtime_status",
  "proof_status",
  "evidence",
  "gap_or_next_probe",
];

const FEATURE_SPECS = [
  {
    id: "basic-core-tools",
    layer: "tools",
    ownerRequirement: "Every cell gets a small direct action surface without hiding web/action primitives.",
    files: ["rsi/runtime/basic-tools.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/runtime/basic-tools.mjs", "coreBasicTools", "web_search", "HOST_EXEC", "run_bash", "edit_file"],
      ["rsi/runtime/omega-org.mjs", "coreBasicTools({ tool", "_coreTools"],
    ],
    runtime: "direct:web_search",
    runtimeGap: "Core direct tool exposure is proven; host exec remains intentionally gated for TB2/SWE container benches.",
  },
  {
    id: "basic-library-tools",
    layer: "tools",
    ownerRequirement: "Large tools such as fetch, vision, browser, and host file helpers stay searchable instead of bloating every prompt.",
    files: ["rsi/runtime/basic-tools.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/runtime/basic-tools.mjs", "libraryBasicTools", "web_fetch", "see_image_url", "browser"],
      ["rsi/runtime/omega-org.mjs", "libraryBasicTools({ tool", "_searchLibrary"],
    ],
    runtime: "searchable:any:web_fetch,see_image_url,browser",
  },
  {
    id: "tool-search-use",
    layer: "tools",
    ownerRequirement: "Cells can discover archived/promoted capabilities on demand and invoke only the chosen tool schema.",
    files: ["rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "makeToolSearchTools", "search_tools", "use_tool", "resolveCurrentTools", "toolByName", "toolHealth.recordCall"],
    ],
    runtime: "direct:search_tools,use_tool",
  },
  {
    id: "forge-meta-tool",
    layer: "tools",
    ownerRequirement: "A cell can call forge_tool to create a reusable missing capability instead of waiting for operator plumbing.",
    files: ["rsi/runtime/omega-org.mjs", "packages/core/src/runtime-tool-forge.ts"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "makeForgeTool", "createForgeTool({ forge", "forge_tool"],
      ["packages/core/src/runtime-tool-forge.ts", "RuntimeToolForge", "forge("],
    ],
    runtime: "direct:forge_tool",
    runtimeGap: "forge_tool is visible; next proof is a non-dummy adopted tool created by a cell and later used on another task.",
  },
  {
    id: "improve-meta-tool",
    layer: "tools",
    ownerRequirement: "A cell can repair or retire unhealthy forged tools through improve_tool.",
    files: ["rsi/runtime/omega-org.mjs", "packages/core/src/runtime-tool-forge.ts"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "createImproveTool({ forge", "improve_tool"],
      ["packages/core/src/runtime-tool-forge.ts", "repairTool", "selfHeal"],
    ],
    runtime: "direct:improve_tool",
    runtimeGap: "improve_tool is visible; next proof is a repair/retire action caused by observed health or oracle failures.",
  },
  {
    id: "runtime-forge-loop",
    layer: "tools",
    ownerRequirement: "Forging is an iterative tested code loop with diagnose, retest, and admission, not a prompt-only stub.",
    files: ["packages/core/src/runtime-tool-forge.ts", "packages/core/src/tool-forge-loop.ts", "packages/core/src/tool-forge.ts"],
    checks: [
      ["packages/core/src/runtime-tool-forge.ts", "runForgeLoop", "DiagnosePort", "runForgedTest"],
      ["packages/core/src/tool-forge-loop.ts", "priorFailures", "retrievedSkills", "verifyOmegaSkillArtifact"],
      ["packages/core/src/tool-forge.ts", "OMEGA_TOOL_FORGE_PROTOCOL", "requiredVerificationSteps"],
    ],
    runtime: "store:forged-tools",
    componentOnlyGap: "Core forge loop is wired. Current artifacts do not yet prove a fresh useful tool was adopted during a live TB2/SWE solve.",
  },
  {
    id: "forge-store-rehydrate",
    layer: "tools",
    ownerRequirement: "Forged tools persist across runs and rehydrate into the next member turn.",
    files: ["packages/core/src/forged-tool-persistence.ts", "packages/core/src/runtime-tool-forge.ts", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["packages/core/src/forged-tool-persistence.ts", "FileForgedToolStore", "compileForgedToolDefinition", "upsertForgedToolRecord"],
      ["packages/core/src/runtime-tool-forge.ts", "registeredTools", "store.load", "store.save"],
      ["rsi/runtime/omega-org.mjs", "forge.registeredTools()", "forgedLive"],
    ],
    runtime: "store:forged-tools",
    runtimeGap: "Durable store exists, but current store is still small; prove growth with fresh adopted tools and later reuse.",
  },
  {
    id: "live-forge-same-turn-reuse",
    layer: "tools",
    ownerRequirement: "A freshly adopted forged tool must become visible to search_tools/use_tool in the same society run, not only after the next process restart.",
    files: ["rsi/runtime/omega-org.mjs", "packages/core/src/runtime-tool-forge.ts"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "resolveSearchLibrary", "buildArchiveTools", "buildForgedLiveTools", "makeToolSearchTools(resolveSearchLibrary"],
      ["packages/core/src/runtime-tool-forge.ts", "registeredTools()", "getRegisteredTool"],
    ],
    runtime: "audit:forge-adopt-then-use",
    runtimeGap: "Runtime audit should show an adopted forge_tool call and a later use_tool call. Exact benchmark lift is tracked separately by oracle/pass@1 ledgers.",
  },
  {
    id: "forge-sandbox-policy",
    layer: "tools",
    ownerRequirement: "Sandbox-capable forged tools run with explicit opt-in and scrubbed environment instead of inheriting secrets.",
    files: ["rsi/runtime/omega-org.mjs", "packages/core/src/runtime-tool-forge.ts", "rsi/components/tool-forge-runtime-witness.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "FORGE_SANDBOX_ON", "LocalSandbox", "inheritEnv: false", "OMEGA_FORGE_SANDBOX"],
      ["packages/core/src/runtime-tool-forge.ts", "runtime:\"sandbox\"", "inheritEnv:false", "sandbox"],
      ["rsi/components/tool-forge-runtime-witness.mjs", "buildForgeSandboxPolicyWitness", "envScrubbed", "forge-sandbox-policy"],
    ],
    runtime: "audit:forge-sandbox-policy",
    runtimeGap: "Runtime witness proves sandbox policy readiness and env-scrub configuration. A useful sandbox-forged tool still needs benchmark reuse evidence.",
  },
  {
    id: "tool-health-ledger",
    layer: "tools",
    ownerRequirement: "Every callable archived/forged tool records ok, empty, and error outcomes so bad tools can be repaired or pruned.",
    files: ["packages/core/src/forged-tool-persistence.ts", "packages/core/src/runtime-tool-forge.ts", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["packages/core/src/forged-tool-persistence.ts", "ToolHealthLedger", "FileToolHealthStore", "recordCall"],
      ["packages/core/src/runtime-tool-forge.ts", "health.recordCall", "isEmptyResult"],
      ["rsi/runtime/omega-org.mjs", "toolHealth.recordCall", "isEmptyResult"],
    ],
    runtime: "health:any",
    runtimeGap: "Health ledger is live; next proof is health-driven improve_tool or lifecycle repair on a forged tool.",
  },
  {
    id: "tool-health-single-accounting",
    layer: "tools",
    ownerRequirement: "A single forged-tool call should not inflate reuse/compounding by recording duplicate health events through both the core forge and RSI wrappers.",
    files: ["rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "OMEGA_NATIVE_TOOL_HEALTH_TRACKED", "_markNativeToolHealth", "_hasNativeToolHealth", "if (!_hasNativeToolHealth(t))", "if (!nativeHealth)"],
    ],
    runtime: "health:any",
    runtimeGap: "Source invariant prevents duplicate core+RSI health accounting; benchmark lift still requires later useful reuse evidence.",
  },
  {
    id: "oracle-attribution",
    layer: "tools",
    ownerRequirement: "Tool success/failure counters come from executed oracle verdicts, not self-reported tool claims.",
    files: ["rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "USED_FORGED_THIS_TASK", "recordToolOutcome", "ORACLE PASS", "ORACLE", "recordToolOutcome(n, false)"],
    ],
    runtime: "store:forged-tool-outcome",
    componentOnlyGap: "Oracle attribution code is present. Runtime proof needs a task where a forged tool is actually used and then credited or debited by the oracle.",
  },
  {
    id: "tool-lifecycle-repair",
    layer: "tools",
    ownerRequirement: "Reliability math identifies bad tools and exposes repair candidates to the society.",
    files: ["rsi/components/tool-lifecycle.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/tool-forge-runtime-witness.mjs"],
    checks: [
      ["rsi/components/tool-lifecycle.mjs", "wilsonLowerBound", "reliabilityScore", "shouldRepair", "selectToolsForContext"],
      ["rsi/runtime/omega-org.mjs", "lifecycle-repair-flag", "shouldRepair", "repairCandidate"],
      ["rsi/components/tool-forge-runtime-witness.mjs", "buildToolLifecycleRepairWitness", "tool-lifecycle-repair", "flaggedCount"],
    ],
    runtime: "audit:tool-lifecycle-repair",
    runtimeGap: "Runtime scan proves lifecycle repair evaluation is active. Health-driven improve_tool action is still measured by later repair/use rows.",
  },
  {
    id: "tool-lifecycle-selection",
    layer: "tools",
    ownerRequirement: "The live runtime should use lifecycle load/unload math when choosing archived tools, not keep that math only in unit tests.",
    files: ["rsi/components/tool-lifecycle.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/tool-forge-runtime-witness.mjs"],
    checks: [
      ["rsi/components/tool-lifecycle.mjs", "selectToolsForContext", "usedTokens", "budgetTokens"],
      ["rsi/runtime/omega-org.mjs", "selectRelevantToolPlan", "selectToolsForContext", "tool-lifecycle-selection"],
      ["rsi/components/tool-forge-runtime-witness.mjs", "buildToolLifecycleSelectionWitness", "tool-lifecycle-selection", "loadedCount"],
    ],
    runtime: "audit:tool-lifecycle-selection",
    runtimeGap: "Runtime selection is now lifecycle-backed. Solve-quality lift still depends on cells creating/reusing useful tools.",
  },
  {
    id: "tool-call-witness",
    layer: "tools",
    ownerRequirement: "The proof layer must record whether cells actually call search_tools, use_tool, forge_tool, and improve_tool.",
    files: ["rsi/runtime/omega-org.mjs", "rsi/components/tool-forge-runtime-witness.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "wrapToolsWithToolForgeWitness", "tool-call-witness", "search_tools", "forge_tool", "improve_tool"],
      ["rsi/components/tool-forge-runtime-witness.mjs", "buildToolCallWitness", "tool-call-witness", "toolName"],
    ],
    runtime: "audit:tool-call-witness",
    runtimeGap: "Runtime call witness is wired. Next probe should show non-placeholder forge_tool adoption and later use_tool reuse.",
  },
  {
    id: "tool-forge-preflight",
    layer: "tools",
    ownerRequirement: "Under active tool-use pressure, tool-focused cells must make an early search/reuse/forge decision instead of spending the whole wall in direct terminal work.",
    files: ["rsi/components/tool-forge-preflight.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/organ-catalog.mjs"],
    checks: [
      ["rsi/components/tool-forge-preflight.mjs", "TOOL_FORGE_PREFLIGHT_PROTOCOL", "buildToolForgePreflight", "observeToolForgePreflightCall", "search_tools"],
      ["rsi/runtime/omega-org.mjs", "buildToolForgePreflight", "_toolForgePreflightBlock", "wrapToolsWithToolForgePreflight", "tool-forge-preflight"],
      ["rsi/components/organ-catalog.mjs", "tool-forge-preflight", "forces-early-tool-decision"],
    ],
    runtime: "audit:tool-forge-preflight",
    runtimeGap: "Preflight requirement is active. Next proof is a follow-on tool-call-witness for search_tools/use_tool/forge_tool and later useful tool reuse.",
  },
  {
    id: "tool-compounding-selection",
    layer: "tools",
    ownerRequirement: "Only reusable, healthy tools compound into shared memory; task-specific one-offs should not dominate the archive.",
    files: ["rsi/components/tool-compounding.mjs", "rsi/components/governance-organ-proof.mjs", "rsi/components/organ-activation-proof.mjs"],
    checks: [
      ["rsi/components/tool-compounding.mjs", "selectCompoundableTools", "seedSharedStoreFromHistorical", "toolReuseVerdict"],
      ["rsi/components/governance-organ-proof.mjs", "selectCompoundableTools", "kind: \"tool-compounding\""],
      ["rsi/components/organ-activation-proof.mjs", "tool-compounding", "compoundable"],
    ],
    runtime: "audit:tool-compounding",
    componentOnlyGap: "Compounding logic is wired. Current live solve loop still needs evidence that newly forged tools are reused across tasks and selected for compounding.",
  },
  {
    id: "organ-forge-admission",
    layer: "self-modification",
    ownerRequirement: "New organs are synthesized only through novelty, no-weakening, and fixed canary/refutation admission.",
    files: ["rsi/components/organ-forge.mjs", "rsi/components/organ-catalog.mjs", "rsi/components/governance-organ-proof.mjs"],
    checks: [
      ["rsi/components/organ-forge.mjs", "constitutionGuard", "runCanaryBattery", "libraryNovelty", "refutation"],
      ["rsi/components/organ-catalog.mjs", "organ-forge", "tool-compounding"],
      ["rsi/components/governance-organ-proof.mjs", "proveOrganForgeAdmission", "organ-forge-admission", "rejectedRubberStamp"],
    ],
    runtime: "audit:organ-forge-admission",
    runtimeGap: "Governance probe executes the real organ-forge admission gate with positives and refutation negatives. Useful live organ emergence still needs later benchmark evidence.",
  },
  {
    id: "tool-exposure-policy",
    layer: "tools",
    ownerRequirement: "Heavy benchmarks stay lean while keeping forge_tool, improve_tool, search_tools, and use_tool visible.",
    files: ["rsi/components/tool-forge-exposure-policy.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/organ-catalog.mjs"],
    checks: [
      ["rsi/components/tool-forge-exposure-policy.mjs", "toolForgeExposurePolicy", "exposeForgeMetaTools", "exposeImproveTool", "searchableForgeArchive"],
      ["rsi/runtime/omega-org.mjs", "toolForgeExposurePolicy", "tool-forge-exposure-policy", "directToolNames", "searchableToolNames"],
      ["rsi/components/organ-catalog.mjs", "tool-forge-exposure-policy", "exposes-forge-meta-tools"],
    ],
    runtime: "direct:forge_tool,improve_tool,search_tools,use_tool",
    runtimeGap: "Runtime exposure is proven. Tool usefulness is measured separately by health, compounding, and pass@1 lift.",
  },
  {
    id: "tool-context-suitability",
    layer: "tools",
    ownerRequirement: "Container benchmarks should not expose archived file-only local-path helpers that run outside the task container; pure content helpers should remain searchable.",
    files: ["rsi/components/tool-context-suitability.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/organ-catalog.mjs"],
    checks: [
      ["rsi/components/tool-context-suitability.mjs", "toolContextSuitability", "container-benchmark-file-only-tool", "content-capable-local-helper"],
      ["rsi/runtime/omega-org.mjs", "toolContextSuitability", "_isContextUnsuitableTool", "tool-context-suitability", "contextRejectedNames"],
      ["rsi/components/organ-catalog.mjs", "tool-context-suitability", "filters-lifecycle-selection-pool"],
    ],
    runtime: "audit:tool-context-suitability",
    runtimeGap: "Runtime suitability audit is active. Follow-on proof is a TB2/SWE tool-call trace where cells use adapter container tools for paths and reserve forged archive tools for pure helpers.",
  },
  {
    id: "tool-use-pressure",
    layer: "tools",
    ownerRequirement: "Cells should receive an evidence-driven signal when recent TB2/SWE work is not searching, using, forging, or repairing reusable tools.",
    files: ["rsi/components/tool-use-pressure.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/organ-catalog.mjs"],
    checks: [
      ["rsi/components/tool-use-pressure.mjs", "TOOL_USE_PRESSURE_PROTOCOL", "buildToolUsePressure", "search_tools", "forge_tool", "improve_tool"],
      ["rsi/runtime/omega-org.mjs", "buildToolUsePressure", "_toolUsePressureBlock", "toolUsePressureAuditRow"],
      ["rsi/components/organ-catalog.mjs", "tool-use-pressure", "requests-new-capability"],
    ],
    runtime: "audit:tool-use-pressure",
    runtimeGap: "Tool pressure reaches member context and audit rows. Next proof is useful tool creation/reuse on TB2/SWE, not just pressure.",
  },
  {
    id: "genome-tool-filtering",
    layer: "genome",
    ownerRequirement: "Lineage genomes can select or suppress tools without mutating the durable archive.",
    files: ["rsi/runtime/omega-org.mjs", "rsi/components/society-genome.mjs", "rsi/components/tool-forge-runtime-witness.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "OMEGA_ORG_TOOLSET_ALLOW", "OMEGA_ORG_TOOLSET_DENY", "_isGenomeExcludedTool"],
      ["rsi/components/society-genome.mjs", "tool.forge", "exposes-tool", "tool-used"],
      ["rsi/components/tool-forge-runtime-witness.mjs", "buildGenomeToolFilteringWitness", "genome-tool-filtering", "allowActive", "denyActive"],
    ],
    runtime: "audit:genome-tool-filtering",
    runtimeGap: "Runtime witness proves the live tool filter checkpoint runs. A promoted lineage-specific allow/deny improvement still needs paired eval evidence.",
  },
  {
    id: "bench-adapter-tool-merge",
    layer: "tools",
    ownerRequirement: "Benchmark-specific tools are merged with shared tools so TB2/SWE cells can act inside the real task environment.",
    files: ["rsi/runtime/omega-org.mjs", "rsi/runtime/tb2-adapter.mjs", "rsi/runtime/swe-adapter.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "memberTools({ tool", "benchTools", "ADAPTERS[task.benchmark]"],
      ["rsi/runtime/tb2-adapter.mjs", "memberTools", "terminal_exec"],
      ["rsi/runtime/swe-adapter.mjs", "memberTools"],
    ],
    runtime: "direct:any:terminal_exec,write_file,edit_file,run_task_smoke,make_patch",
  },
  {
    id: "tool-context-awareness",
    layer: "context",
    ownerRequirement: "Cells know when to use basic tools, forge tools, lifecycle repair, compounding, and organ forge.",
    files: ["rsi/components/omega-design-context.mjs"],
    checks: [
      ["rsi/components/omega-design-context.mjs", "Tool emergence lane", "tool-forge-exposure-policy", "tool-lifecycle", "tool-compounding", "organ-forge"],
    ],
    runtime: "audit:omega-design-context",
    componentOnlyGap: "Tool context block is wired. Runtime proof needs cells actually following it with tool calls and reusable outcomes.",
  },
  {
    id: "tool-feedback-routing",
    layer: "self-improvement",
    ownerRequirement: "Tool and forge issues route into society improvement, Matrix mission hints, and mutation queues instead of staying operator-only.",
    files: [
      "rsi/components/society-improvement-organ.mjs",
      "rsi/components/matrix-mission-policy.mjs",
      "rsi/components/society-mutation-queue.mjs",
      "rsi/components/tool-forge-runtime-witness.mjs",
    ],
    checks: [
      ["rsi/components/society-improvement-organ.mjs", "tool-lifecycle", "tool-forge-exposure-policy", "tool-compounding", "organ-forge"],
      ["rsi/components/matrix-mission-policy.mjs", "tool-forge-exposure-policy", "tool-compounding", "organ-forge"],
      ["rsi/components/society-mutation-queue.mjs", "tool.forge", "tool-lifecycle", "tool-compounding"],
      ["rsi/components/tool-forge-runtime-witness.mjs", "buildToolFeedbackRoutingWitness", "tool-feedback-routing", "isToolFeedbackRecord"],
    ],
    runtime: "audit:tool-feedback-routing",
    runtimeGap: "Runtime/ledger witness proves tool issues route through society feedback or mutation queues. Source promotion quality remains a separate gate.",
  },
];

export function toolForgeIntegrationFeatureSpecs() {
  return FEATURE_SPECS.map((spec) => ({
    feature_id: spec.id,
    layer: spec.layer,
    implementation_files: spec.files.join(", "),
    owner_requirement: spec.ownerRequirement,
  }));
}

export function toolForgeIntegrationSourceFiles() {
  const files = new Set();
  for (const spec of FEATURE_SPECS) for (const file of spec.files) files.add(file);
  for (const spec of FEATURE_SPECS) for (const [file] of spec.checks || []) files.add(file);
  return [...files].sort();
}

export { csvEscape };

export function rowsToCsv(rows = [], columns = TOOL_FORGE_INTEGRATION_QC_COLUMNS) {
  return [
    columns.map(csvEscape).join(","),
    ...rows.map((row) => columns.map((column) => csvEscape(row[column])).join(",")),
  ].join("\n") + "\n";
}

export function parseCsv(text = "") {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const input = String(text || "");
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (quoted) {
      if (ch === "\"" && next === "\"") {
        cell += "\"";
        i += 1;
      } else if (ch === "\"") quoted = false;
      else cell += ch;
      continue;
    }
    if (ch === "\"") quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((value) => value.length)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") cell += ch;
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some((value) => value.length)) rows.push(row);
  }
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] || ""])));
}

export function parseJsonl(text = "") {
  const rows = [];
  for (const line of String(text || "").split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { rows.push(JSON.parse(trimmed)); } catch {}
  }
  return rows;
}

function includesNeedle(text, needle) {
  if (needle instanceof RegExp) return needle.test(text);
  return String(text || "").includes(String(needle));
}

function latestRow(rows, kind) {
  let latest = null;
  for (const row of rows || []) if (row && row.kind === kind) latest = row;
  return latest;
}

function arrayFromMaybe(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.records)) return value.records;
  if (value && Array.isArray(value.tools)) return value.tools;
  if (value && typeof value === "object") return Object.values(value).filter((v) => v && typeof v === "object");
  return [];
}

function runtimeState({ auditRows = [], forgedTools = [], toolHealth = [] } = {}) {
  const audit = Array.isArray(auditRows) ? auditRows : [];
  const latestExposure = latestRow(audit, "tool-forge-exposure-policy");
  const direct = new Set((latestExposure && Array.isArray(latestExposure.directToolNames) ? latestExposure.directToolNames : []).map(String));
  const searchable = new Set((latestExposure && Array.isArray(latestExposure.searchableToolNames) ? latestExposure.searchableToolNames : []).map(String));
  const forged = arrayFromMaybe(forgedTools);
  const health = arrayFromMaybe(toolHealth);
  return {
    audit,
    latestExposure,
    direct,
    searchable,
    forged,
    health,
    lifecycleRepair: latestRow(audit, "lifecycle-repair-flag"),
    lifecycleRepairScan: latestRow(audit, "tool-lifecycle-repair"),
    toolCompounding: latestRow(audit, "tool-compounding"),
    designContext: latestRow(audit, "omega-design-context"),
  };
}

function hasAll(set, names) {
  return names.every((name) => set.has(name));
}

function hasAny(set, names) {
  return names.some((name) => set.has(name));
}

function runtimeProof(kind, state) {
  if (!kind) return { active: false, evidence: "", withGap: true };
  const raw = String(kind);
  const idx = raw.indexOf(":");
  const op = idx >= 0 ? raw.slice(0, idx) : raw;
  const rest = idx >= 0 ? raw.slice(idx + 1) : "";
  if (op === "direct") {
    if (rest.startsWith("any:")) {
      const names = rest.slice(4).split(",").filter(Boolean);
      const active = hasAny(state.direct, names);
      return {
        active,
        evidence: active ? "runtime direct tool present: " + names.filter((name) => state.direct.has(name)).join("|") : "runtime direct tool not seen: " + names.join("|"),
        withGap: false,
      };
    }
    const names = rest.split(",").filter(Boolean);
    const active = hasAll(state.direct, names);
    return {
      active,
      evidence: active ? "runtime direct tools include " + names.join("|") : "runtime direct tools missing one of " + names.join("|"),
      withGap: false,
    };
  }
  if (op === "searchable") {
    const names = rest.startsWith("any:") ? rest.slice(4).split(",").filter(Boolean) : rest.split(",").filter(Boolean);
    const active = rest.startsWith("any:") ? hasAny(state.searchable, names) : hasAll(state.searchable, names);
    return {
      active,
      evidence: active ? "runtime searchable tools include " + names.filter((name) => state.searchable.has(name)).join("|") : "runtime searchable tools missing " + names.join("|"),
      withGap: false,
    };
  }
  if (op === "store") {
    if (rest === "forged-tools") {
      const active = state.forged.length > 0;
      return { active, evidence: "forged store records=" + state.forged.length, withGap: true };
    }
    if (rest === "forged-tool-outcome") {
      const credited = state.forged.filter((t) => (Number(t.successes) || 0) + (Number(t.failures) || 0) > 0);
      return { active: credited.length > 0, evidence: "forged tools with oracle counters=" + credited.length, withGap: true };
    }
  }
  if (op === "health" && rest === "any") {
    const calls = state.health.reduce((sum, rec) => sum + (Number(rec.calls) || 0), 0);
    return { active: state.health.length > 0 && calls > 0, evidence: "health records=" + state.health.length + ", calls=" + calls, withGap: true };
  }
  if (op === "audit") {
    const row = latestRow(state.audit, rest);
    if (rest === "forge-adopt-then-use") {
      const adoptedForges = (state.audit || []).filter((r) => r && r.kind === "tool-call-witness" && r.toolName === "forge_tool" && r.adopted === true);
      const firstAdoptTs = adoptedForges.length ? String(adoptedForges[0].ts || "") : "";
      const useCalls = (state.audit || []).filter((r) => {
        if (!r || r.kind !== "tool-call-witness" || r.toolName !== "use_tool" || r.ok !== true) return false;
        const hint = String(r.resultHint || r.error || "").toLowerCase();
        if (/unknown archived tool|empty result|returned an empty/.test(hint)) return false;
        return !firstAdoptTs || String(r.ts || "") >= firstAdoptTs;
      });
      const latestAdopt = adoptedForges[adoptedForges.length - 1] || null;
      const latestUse = useCalls[useCalls.length - 1] || null;
      const active = adoptedForges.length > 0 && useCalls.length > 0;
      return {
        active,
        evidence: active
          ? "adopted forge_tool calls=" + adoptedForges.length + ", ok use_tool calls=" + useCalls.length + ", latestAdopted=" + (latestAdopt && latestAdopt.ts || "") + ", latestUse=" + (latestUse && latestUse.ts || "")
          : "adopted forge_tool calls=" + adoptedForges.length + ", ok use_tool calls=" + useCalls.length,
        withGap: true,
      };
    }
    if (rest === "lifecycle-repair-flag") return { active: !!state.lifecycleRepair, evidence: state.lifecycleRepair ? "latest audit lifecycle-repair-flag present" : "no lifecycle-repair-flag audit row", withGap: true };
    if (rest === "tool-lifecycle-repair") {
      const scans = (state.audit || []).filter((r) => r && r.kind === "tool-lifecycle-repair");
      const maxFlagged = scans.reduce((max, r) => Math.max(max, Number(r.flaggedCount) || 0), 0);
      return {
        active: !!(row || state.lifecycleRepairScan),
        evidence: (row || state.lifecycleRepairScan)
          ? "tool-lifecycle-repair scans=" + scans.length + " latestScanned=" + ((row || state.lifecycleRepairScan).scannedCount ?? "") + " latestFlagged=" + ((row || state.lifecycleRepairScan).flaggedCount ?? "") + " maxFlagged=" + maxFlagged
          : "no tool-lifecycle-repair audit row",
        withGap: true,
      };
    }
    if (rest === "tool-compounding") {
      return {
        active: !!state.toolCompounding,
        evidence: state.toolCompounding ? "latest audit tool-compounding compoundable=" + (state.toolCompounding.compoundable ?? "") : "no tool-compounding audit row",
        withGap: true,
      };
    }
    if (rest === "organ-forge-admission") return {
      active: !!row && row.admitted === true && row.rejectedRubberStamp === true,
      evidence: row ? "latest audit organ-forge-admission admitted=" + row.admitted + " rejectedRubberStamp=" + row.rejectedRubberStamp : "no organ-forge-admission audit row",
      withGap: true,
    };
    if (rest === "forge-sandbox-policy") return {
      active: !!row && row.envScrubbed === true,
      evidence: row ? "latest audit forge-sandbox-policy status=" + (row.status || "") + " envScrubbed=" + row.envScrubbed : "no forge-sandbox-policy audit row",
      withGap: true,
    };
    if (rest === "genome-tool-filtering") return {
      active: !!row && row.evaluated === true,
      evidence: row ? "latest audit genome-tool-filtering mode=" + (row.mode || "") + " filtered=" + (row.filteredCount ?? "") : "no genome-tool-filtering audit row",
      withGap: true,
    };
    if (rest === "tool-feedback-routing") return {
      active: !!row && row.routed === true,
      evidence: row ? "latest audit tool-feedback-routing routed=" + row.routed + " feedbackRows=" + (row.matrixFeedbackRows ?? row.records ?? "") + " mutationRows=" + (row.mutationRows ?? "") : "no tool-feedback-routing audit row",
      withGap: true,
    };
    if (rest === "omega-design-context") return { active: !!state.designContext, evidence: state.designContext ? "latest audit omega-design-context present" : "no omega-design-context audit row", withGap: true };
    return { active: !!row, evidence: row ? "latest audit " + rest + " present" : "no audit " + rest + " row", withGap: true };
  }
  return { active: false, evidence: "unknown runtime proof kind: " + kind, withGap: true };
}

function sourceCheckEvidence(sources, spec) {
  const missing = [];
  const present = [];
  for (const [file, ...needles] of spec.checks || []) {
    const text = String(sources[file] || "");
    if (!text) {
      missing.push(file + ":missing source");
      continue;
    }
    const absent = needles.filter((needle) => !includesNeedle(text, needle));
    if (absent.length) missing.push(file + ":missing " + absent.map(String).join("|"));
    else present.push(file + ":" + needles.length + " markers");
  }
  return { ok: missing.length === 0, present, missing };
}

function proofStatus({ sourceOk, runtime, componentOnly }) {
  if (!sourceOk) return "FAIL_MISSING_WIRING";
  if (runtime && runtime.active) return runtime.withGap ? "PASS_RUNTIME_WITH_GAP" : "PASS_RUNTIME";
  return componentOnly ? "PASS_COMPONENT_WITH_RUNTIME_GAP" : "PASS_COMPONENT_WITH_RUNTIME_GAP";
}

export function buildToolForgeIntegrationQcRows({
  sources = {},
  auditRows = [],
  forgedTools = [],
  toolHealth = [],
} = {}) {
  const state = runtimeState({ auditRows, forgedTools, toolHealth });
  return FEATURE_SPECS.map((spec) => {
    const source = sourceCheckEvidence(sources, spec);
    const runtime = runtimeProof(spec.runtime, state);
    const componentOnly = !spec.runtime;
    const status = proofStatus({ sourceOk: source.ok, runtime, componentOnly });
    const runtimeStatus = runtime.active ? "RUNTIME_ACTIVE" : "NO_RUNTIME_SIGNAL";
    const gap = !source.ok
      ? "Missing wiring markers: " + source.missing.join("; ")
      : runtime.active
        ? (spec.runtimeGap || "Runtime wiring is active. Benchmark-quality lift still needs pass@1 and reuse evidence.")
        : (spec.componentOnlyGap || spec.runtimeGap || "Runtime proof pending for this feature.");
    const evidence = [
      "source=" + (source.ok ? source.present.join("; ") : source.missing.join("; ")),
      runtime.evidence ? "runtime=" + runtime.evidence : "",
    ].filter(Boolean).join(" | ");
    return {
      feature_id: spec.id,
      layer: spec.layer,
      owner_requirement: spec.ownerRequirement,
      implementation_files: spec.files.join(", "),
      wiring_status: source.ok ? "PASS" : "FAIL",
      runtime_status: runtimeStatus,
      proof_status: status,
      evidence,
      gap_or_next_probe: gap,
    };
  });
}

export function toolForgeIntegrationQcSummary(rows = []) {
  const total = rows.length;
  const wiringPass = rows.filter((row) => row.wiring_status === "PASS").length;
  const runtimeActive = rows.filter((row) => row.runtime_status === "RUNTIME_ACTIVE").length;
  const runtimeWithGap = rows.filter((row) => row.proof_status === "PASS_RUNTIME_WITH_GAP").length;
  const componentWithGap = rows.filter((row) => row.proof_status === "PASS_COMPONENT_WITH_RUNTIME_GAP").length;
  const failures = rows.filter((row) => row.wiring_status !== "PASS" || /^FAIL/.test(row.proof_status || "")).map((row) => row.feature_id);
  const runtimeGaps = rows.filter((row) => row.proof_status === "PASS_COMPONENT_WITH_RUNTIME_GAP").map((row) => row.feature_id);
  return { total, wiringPass, runtimeActive, runtimeWithGap, componentWithGap, failures, runtimeGaps };
}

function syntheticSources() {
  const sources = {};
  for (const spec of FEATURE_SPECS) {
    for (const [file, ...needles] of spec.checks || []) {
      sources[file] = [sources[file] || "", ...needles.map(String)].join("\n");
    }
  }
  return sources;
}

export function runToolForgeIntegrationQcSelftest() {
  const auditRows = [
    {
      kind: "tool-forge-exposure-policy",
      directToolNames: ["web_search", "forge_tool", "improve_tool", "search_tools", "use_tool", "terminal_exec"],
      searchableToolNames: ["web_fetch", "see_image_url", "browser"],
    },
	    { kind: "omega-design-context" },
	    { kind: "tool-compounding", compoundable: 1 },
	    { kind: "tool-lifecycle-selection", loadedCount: 1 },
	    { kind: "tool-call-witness", toolName: "forge_tool", adopted: true },
	    { kind: "tool-call-witness", toolName: "use_tool", ok: true },
	    { kind: "tool-forge-preflight", active: true, event: "required", requiredTool: "search_tools" },
	    { kind: "lifecycle-repair-flag" },
	    { kind: "tool-lifecycle-repair", scannedCount: 2, flaggedCount: 1 },
	    { kind: "forge-sandbox-policy", envScrubbed: true, status: "ready" },
	    { kind: "genome-tool-filtering", evaluated: true, mode: "denylist", filteredCount: 1 },
	    { kind: "organ-forge-admission", admitted: true, rejectedRubberStamp: true },
	    { kind: "tool-feedback-routing", routed: true, matrixFeedbackRows: 1, mutationRows: 1 },
	    { kind: "tool-use-pressure", active: true, severity: "high" },
	    { kind: "tool-context-suitability", checkedCount: 4, rejectedCount: 1, rejectedNames: ["list_files_in_a_given_directory_path"] },
	  ];
  const rows = buildToolForgeIntegrationQcRows({
    sources: syntheticSources(),
    auditRows,
    forgedTools: [{ name: "dummy_tool", successes: 1, failures: 0 }],
    toolHealth: [{ name: "web_fetch", calls: 3, errorCalls: 0, emptyCalls: 0 }],
  });
  const summary = toolForgeIntegrationQcSummary(rows);
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[tool-forge-integration-qc-selftest] FAIL " + name);
    }
  };
  ok("all feature rows emitted", rows.length === FEATURE_SPECS.length);
	  ok("all source wiring passes", summary.wiringPass === rows.length);
	  ok("runtime exposure activates forge feature", rows.find((row) => row.feature_id === "forge-meta-tool")?.runtime_status === "RUNTIME_ACTIVE");
	  ok("runtime witnesses activate formerly component-only rows", ["forge-sandbox-policy", "tool-lifecycle-repair", "organ-forge-admission", "genome-tool-filtering", "tool-feedback-routing"].every((id) => rows.find((row) => row.feature_id === id)?.runtime_status === "RUNTIME_ACTIVE"));
	  ok("csv round trips", parseCsv(rowsToCsv(rows)).length === rows.length);
  console.log("[tool-forge-integration-qc-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runToolForgeIntegrationQcSelftest() ? 0 : 1;
}
