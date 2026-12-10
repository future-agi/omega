#!/usr/bin/env node
// tool-forge-runtime-witness - compact audit rows for the live tool/forge lane.
//
// This component is deliberately small and pure. It turns runtime facts into
// append-only witness rows; it does not promote tools, admit organs, or claim
// benchmark lift.

import { fileURLToPath } from "node:url";

export const TOOL_FORGE_RUNTIME_WITNESS_PROTOCOL = "omega-tool-forge-runtime-witness/v0";

function cleanText(value, max = 400) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanName(value, max = 120) {
  return cleanText(value, max).replace(/[^a-zA-Z0-9_.:-]+/g, "_").replace(/^_+|_+$/g, "");
}

function compactNames(values, limit = 40) {
  return (Array.isArray(values) ? values : [])
    .map((value) => typeof value === "string" ? value : (value && (value.name || value.id || value.tool)))
    .map((value) => cleanName(value))
    .filter(Boolean)
    .slice(0, limit);
}

function baseRow(kind, input = {}) {
  return {
    ts: input.ts || new Date().toISOString(),
    kind,
    protocol: TOOL_FORGE_RUNTIME_WITNESS_PROTOCOL,
    benchmark: cleanText(input.benchmark, 80),
    task: cleanText(input.task && (input.task.id || input.task.taskId || input.task.name || input.task.slug) || input.task, 180),
    team: cleanText(input.team, 40),
    member: cleanText(input.member, 80),
    source: cleanText(input.source || "tool-forge-runtime-witness", 120),
  };
}

export function buildForgeSandboxPolicyWitness(input = {}) {
  const enabled = input.enabled !== false;
  const built = input.built === true;
  const inheritEnv = input.inheritEnv === true;
  return {
    ...baseRow("forge-sandbox-policy", input),
    enabled,
    built,
    mode: cleanText(input.mode || "local", 60),
    envScrubbed: !inheritEnv,
    inheritEnv,
    isolatedRoot: input.isolatedRoot !== false,
    rootKind: cleanText(input.rootKind || (input.root ? "mkdtemp" : ""), 80),
    status: !enabled ? "disabled" : built ? "ready" : "enabled-not-built",
  };
}

export function buildGenomeToolFilteringWitness(input = {}) {
  const allowActive = input.allowActive === true;
  const denyActive = input.denyActive === true;
  const filteredNames = compactNames(input.filteredNames);
  const candidateCount = Math.max(0, Number(input.candidateCount) || 0);
  const afterFilterCount = Math.max(0, Number(input.afterFilterCount) || 0);
  return {
    ...baseRow("genome-tool-filtering", input),
    evaluated: true,
    allowActive,
    denyActive,
    allowCount: Math.max(0, Number(input.allowCount) || 0),
    denyCount: Math.max(0, Number(input.denyCount) || 0),
    candidateCount,
    afterFilterCount,
    filteredCount: Math.max(filteredNames.length, Math.max(0, candidateCount - afterFilterCount)),
    filteredNames,
    mode: allowActive ? "allowlist" : denyActive ? "denylist" : "no-restriction",
    nonDestructive: true,
  };
}

export function buildToolLifecycleRepairWitness(input = {}) {
  const repairCandidates = compactNames(input.repairCandidates || input.flagged);
  return {
    ...baseRow("tool-lifecycle-repair", input),
    scanned: input.scanned !== false,
    scannedCount: Math.max(0, Number(input.scannedCount) || 0),
    flaggedCount: repairCandidates.length,
    repairCandidates,
    floor: Number.isFinite(Number(input.floor)) ? Number(input.floor) : 0.5,
    minFailures: Math.max(0, Number(input.minFailures) || 0),
    pass: Number.isFinite(Number(input.pass)) ? Number(input.pass) : undefined,
    generation: Number.isFinite(Number(input.generation)) ? Number(input.generation) : undefined,
  };
}

export function buildToolLifecycleSelectionWitness(input = {}) {
  const loaded = compactNames(input.loaded || input.loadedNames);
  const unloaded = compactNames(input.unloaded || input.unloadedNames);
  return {
    ...baseRow("tool-lifecycle-selection", input),
    query: cleanText(input.query, 240),
    mode: cleanText(input.mode || "lifecycle-select", 80),
    candidateCount: Math.max(0, Number(input.candidateCount) || 0),
    loadedCount: loaded.length,
    unloadedCount: unloaded.length,
    loaded,
    unloaded: unloaded.slice(0, 20),
    usedTokens: Math.max(0, Number(input.usedTokens) || 0),
    budgetTokens: Math.max(0, Number(input.budgetTokens) || 0),
    directArchiveLimit: Math.max(0, Number(input.directArchiveLimit) || 0),
  };
}

export function buildToolCallWitness(input = {}) {
  const result = input.result && typeof input.result === "object" ? input.result : {};
  const ok = input.ok === false ? false : !(result.ok === false || input.error);
  return {
    ...baseRow("tool-call-witness", input),
    toolName: cleanName(input.toolName || input.name || input.tool, 120),
    phase: cleanText(input.phase || "after", 40),
    ok,
    adopted: result.adopted === true || input.adopted === true,
    quarantined: result.quarantined === true || input.quarantined === true,
    empty: input.empty === true,
    durationMs: Math.max(0, Number(input.durationMs) || 0),
    error: cleanText(input.error, 220),
    resultHint: cleanText(result.message || result.error || result.hint || "", 240),
  };
}

export function isToolFeedbackRecord(row = {}) {
  const text = [
    row.area,
    row.issue,
    row.action,
    row.issueId,
    row.id,
    ...(Array.isArray(row.targetOrgans) ? row.targetOrgans : []),
    ...(Array.isArray(row.actions) ? row.actions : []),
    ...(Array.isArray(row.classification && row.classification.targetOrgans) ? row.classification.targetOrgans : []),
    ...(Array.isArray(row.classification && row.classification.actions) ? row.classification.actions : []),
    row.proposal && row.proposal.operator,
    row.proposal && row.proposal.target,
  ].filter(Boolean).join(" ").toLowerCase();
  return /\b(tool|forge|tool-lifecycle|tool-forge|tool-compounding|organ-forge|improve-tool|forge-new-tool|tool\.forge)\b/.test(text);
}

export function buildToolFeedbackRoutingWitness(input = {}) {
  const records = (Array.isArray(input.records) ? input.records : []).filter(isToolFeedbackRecord);
  const matrixFeedbackRows = (Array.isArray(input.matrixFeedbackRows) ? input.matrixFeedbackRows : []).filter(isToolFeedbackRecord);
  const matrixEventRows = (Array.isArray(input.matrixEventRows) ? input.matrixEventRows : []).filter(isToolFeedbackRecord);
  const mutationRows = (Array.isArray(input.mutationRows) ? input.mutationRows : []).filter(isToolFeedbackRecord);
  const latest = [...records, ...matrixFeedbackRows, ...matrixEventRows, ...mutationRows].slice(-8);
  return {
    ...baseRow("tool-feedback-routing", input),
    records: records.length,
    matrixFeedbackRows: matrixFeedbackRows.length,
    matrixEventRows: matrixEventRows.length,
    mutationRows: mutationRows.length,
    routed: (records.length + matrixFeedbackRows.length + matrixEventRows.length + mutationRows.length) > 0,
    latestIds: latest.map((row) => cleanText(row.id || row.issueId || row.kind || row.protocol, 160)).filter(Boolean),
    targetOrgans: compactNames(latest.flatMap((row) => row.targetOrgans || row.classification?.targetOrgans || []), 20),
    actions: compactNames(latest.flatMap((row) => row.actions || row.classification?.actions || []), 20),
  };
}

export function buildToolForgeRuntimeWitnessRows(input = {}) {
  const rows = [];
  if (input.sandbox) rows.push(buildForgeSandboxPolicyWitness({ ...input, ...input.sandbox }));
  if (input.genome) rows.push(buildGenomeToolFilteringWitness({ ...input, ...input.genome }));
  if (input.lifecycle) rows.push(buildToolLifecycleRepairWitness({ ...input, ...input.lifecycle }));
  if (input.selection) rows.push(buildToolLifecycleSelectionWitness({ ...input, ...input.selection }));
  if (input.call) rows.push(buildToolCallWitness({ ...input, ...input.call }));
  if (input.feedback) rows.push(buildToolFeedbackRoutingWitness({ ...input, ...input.feedback }));
  return rows;
}

export function runToolForgeRuntimeWitnessSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[tool-forge-runtime-witness-selftest] FAIL " + name);
    }
  };
  const rows = buildToolForgeRuntimeWitnessRows({
    ts: "2026-01-01T00:00:00.000Z",
    benchmark: "tb2",
    task: { id: "demo" },
    sandbox: { enabled: true, built: true, inheritEnv: false, root: "/tmp/omega-forge-sbx-x" },
    genome: { allowActive: false, denyActive: true, denyCount: 2, candidateCount: 5, afterFilterCount: 3, filteredNames: ["bad_tool"] },
    lifecycle: { scannedCount: 2, repairCandidates: ["bad_tool"], floor: 0.5, minFailures: 2 },
    selection: { query: "parse csv", candidateCount: 3, loaded: ["csv_parser"], unloaded: ["old_parser"], usedTokens: 80, budgetTokens: 240, directArchiveLimit: 1 },
    call: { toolName: "forge_tool", result: { ok: true, adopted: true, message: "adopted" }, durationMs: 12 },
    feedback: { matrixFeedbackRows: [{ id: "fb1", targetOrgans: ["tool-lifecycle"], actions: ["improve-tool"] }] },
  });
  ok("emits six witness rows", rows.length === 6);
  ok("sandbox row proves env scrub", rows.find((row) => row.kind === "forge-sandbox-policy")?.envScrubbed === true);
  ok("genome row records denylist filtering", rows.find((row) => row.kind === "genome-tool-filtering")?.mode === "denylist");
  ok("lifecycle row records repair candidates", rows.find((row) => row.kind === "tool-lifecycle-repair")?.flaggedCount === 1);
  ok("selection row records loaded tools", rows.find((row) => row.kind === "tool-lifecycle-selection")?.loadedCount === 1);
  ok("call row records adopted forge", rows.find((row) => row.kind === "tool-call-witness")?.adopted === true);
  ok("feedback row detects tool routing", rows.find((row) => row.kind === "tool-feedback-routing")?.routed === true);
  console.log("[tool-forge-runtime-witness-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runToolForgeRuntimeWitnessSelftest() ? 0 : 1;
}
