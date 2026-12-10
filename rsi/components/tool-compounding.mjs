#!/usr/bin/env node
// tool-compounding - L1 forge memory: a forged tool COMPOUNDS (joins the durable shared store the whole
// population inherits) only when it PROVES it is reusable — by being used across tasks and staying healthy.
// The execution-proven principle, applied to tools (the L1 twin of the matrix canary):
//   • A task-specific one-off ("solve ARC task 446ef5d2") is used once, on its own task → NOT reusable → dropped.
//   • A general primitive ("extract_symmetry", "flood_fill", "compute_std") gets reused → EARNS durable memory.
// Diagnosis that motivated this: the live forge adopts ~160 tools/run but the durable store held 1 — because the
// model forges task-specific solvers that (correctly) don't compound, while the genuinely-reusable primitives
// that DO exist (in historical stores) were never re-seeded or reuse-gated. This closes that: seed the shared
// store from the VETTED-reusable historical subset + promote new forged tools by proven reuse.
//
// Pure decisions only (unit-tested). The runtime supplies the forge records + health records; this decides
// which tools are durable-shared-store worthy.

import { fileURLToPath } from "node:url";

export const TOOL_COMPOUNDING_PROTOCOL = "omega-tool-compounding/v0";

// A tool NAME/capability is task-specific (non-reusable) when it is bound to a single task/entity:
//   - contains a task id (6+ hex run), or
//   - "solve ... task" phrasing, or
//   - a specific year/entity ticker pattern (renergen_2024, crwd, epam_lbo) — one-off analyses.
const HEXID = /[0-9a-f]{6,}/i;
const SOLVE_TASK = /solve[^.\n]{0,40}(task|puzzle|problem)/i;
// year (across underscores too — \b fails around '_'), *_lbo one-offs, ticker
const ENTITY_ONEOFF = /(?:19|20)\d{2}|_lbo(?:_|$)|ticker/i;
export function isReusableToolName(name = "", capability = "") {
  const hay = String(name || "") + " " + String(capability || "");
  if (HEXID.test(String(name || ""))) return false;        // task-id in the NAME → one-off
  if (SOLVE_TASK.test(hay)) return false;                   // "solve task X"
  if (ENTITY_ONEOFF.test(hay)) return false;                // entity/year one-off analysis
  return true;
}

// Reuse verdict for a single tool from its health record. Reusable-by-proof =
//   used enough times (calls >= minCalls), healthy (error rate <= maxErrorRate, not mostly-empty),
//   and its name/capability is not task-specific. calls>=2 is the minimum meaning of "reused".
export function toolReuseVerdict(health = {}, meta = {}, { minCalls = 2, maxErrorRate = 0.34, maxEmptyRate = 0.5 } = {}) {
  const calls = Math.max(0, Number(health.calls) || 0);
  const errorCalls = Math.max(0, Number(health.errorCalls) || 0);
  const emptyCalls = Math.max(0, Number(health.emptyCalls) || 0);
  const name = String(meta.name || health.name || "");
  const capability = String(meta.capability || meta.description || "");
  if (!isReusableToolName(name, capability)) return { compound: false, reason: "task-specific / non-reusable name" };
  if (calls < minCalls) return { compound: false, reason: "insufficient reuse (calls=" + calls + " < " + minCalls + ")" };
  const errRate = calls > 0 ? errorCalls / calls : 1;
  if (errRate > maxErrorRate) return { compound: false, reason: "unhealthy (errorRate " + errRate.toFixed(2) + ")" };
  const emptyRate = calls > 0 ? emptyCalls / calls : 1;
  if (emptyRate > maxEmptyRate) return { compound: false, reason: "mostly-empty results (emptyRate " + emptyRate.toFixed(2) + ")" };
  return { compound: true, reason: "reused " + calls + "x, healthy (errRate " + errRate.toFixed(2) + ")", calls, errRate };
}

// From the full forge store + health map, select the tools that have EARNED a place in the durable shared store.
// forgeRecords: [{name, capability, code, ...}]; healthByName: Map|obj name -> {calls,errorCalls,emptyCalls}.
export function selectCompoundableTools(forgeRecords = [], healthByName = {}, opts = {}) {
  const getHealth = (n) => (healthByName instanceof Map ? healthByName.get(n) : healthByName[n]) || {};
  const kept = [], dropped = [];
  for (const rec of Array.isArray(forgeRecords) ? forgeRecords : []) {
    if (!rec || !rec.name || rec.retired === true) continue;
    const v = toolReuseVerdict(getHealth(rec.name), rec, opts);
    (v.compound ? kept : dropped).push({ name: rec.name, reason: v.reason });
  }
  kept.sort((a, b) => a.name.localeCompare(b.name));
  return { keep: kept, drop: dropped, keptNames: kept.map((k) => k.name) };
}

// Seed a fresh shared store from a historical store: keep ONLY the vetted-reusable subset (proven reuse +
// reusable name). This inherits real primitives (grid ops, general utilities) and discards task/entity one-offs.
export function seedSharedStoreFromHistorical(historicalRecords = [], healthByName = {}, opts = {}) {
  const sel = selectCompoundableTools(historicalRecords, healthByName, opts);
  const byName = new Map();
  for (const rec of historicalRecords) if (rec && rec.name && sel.keptNames.includes(rec.name)) byName.set(rec.name, rec);
  return { records: [...byName.values()], keptNames: sel.keptNames, droppedCount: sel.drop.length };
}

export function runToolCompoundingSelftest() {
  let pass = 0, fail = 0;
  const ok = (n, c) => { if (c) pass++; else { fail++; console.error("[tool-compounding] FAIL " + n); } };

  // reusable-name classifier
  ok("task-id name is non-reusable", isReusableToolName("solve_and_verify_446ef5d2") === false);
  ok("'solve task' is non-reusable", isReusableToolName("mysolver", "solve ARC-AGI-2 task foo") === false);
  ok("entity/year one-off is non-reusable", isReusableToolName("compute_renergen_2024_margins") === false);
  ok("generic grid primitive IS reusable", isReusableToolName("find_connected_components_2d", "extract colored components from a grid") === true);
  ok("generic utility IS reusable", isReusableToolName("decode_base64_to_text") === true);

  // reuse verdict
  ok("reused healthy primitive compounds", toolReuseVerdict({ calls: 4, errorCalls: 0, emptyCalls: 0 }, { name: "flood_fill_region" }).compound === true);
  ok("used-once one-off does NOT compound", toolReuseVerdict({ calls: 1, errorCalls: 0 }, { name: "tile_grid" }).compound === false);
  ok("task-specific never compounds even if reused", toolReuseVerdict({ calls: 9, errorCalls: 0 }, { name: "solve_446ef5d2" }).compound === false);
  ok("unhealthy (all errors) does not compound", toolReuseVerdict({ calls: 4, errorCalls: 4 }, { name: "list_dir" }).compound === false);
  ok("mostly-empty does not compound", toolReuseVerdict({ calls: 4, errorCalls: 0, emptyCalls: 3 }, { name: "fetch_thing" }).compound === false);

  // selection over a mixed store
  const store = [
    { name: "find_connected_components_2d", capability: "grid components" },
    { name: "slide_and_collide_2d_objects", capability: "gravity sim" },
    { name: "solve_and_verify_446ef5d2", capability: "solve ARC task 446ef5d2" },
    { name: "compute_renergen_2024_margins", capability: "renergen financials" },
    { name: "decode_base64_to_text", capability: "decode base64" },
  ];
  const health = { find_connected_components_2d: { calls: 5, errorCalls: 0 }, slide_and_collide_2d_objects: { calls: 2, errorCalls: 0 }, solve_and_verify_446ef5d2: { calls: 1 }, compute_renergen_2024_margins: { calls: 6, errorCalls: 0 }, decode_base64_to_text: { calls: 3, errorCalls: 0 } };
  const sel = selectCompoundableTools(store, health);
  ok("selects reusable+reused primitives", sel.keptNames.includes("find_connected_components_2d") && sel.keptNames.includes("slide_and_collide_2d_objects") && sel.keptNames.includes("decode_base64_to_text"));
  ok("drops task-specific solver", !sel.keptNames.includes("solve_and_verify_446ef5d2"));
  ok("drops entity one-off even when reused 6x", !sel.keptNames.includes("compute_renergen_2024_margins"));
  ok("kept count is 3", sel.keptNames.length === 3);

  // seed from historical
  const seed = seedSharedStoreFromHistorical(store, health);
  ok("seed keeps only vetted-reusable", seed.records.length === 3 && seed.droppedCount === 2);

  console.log("[tool-compounding-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runToolCompoundingSelftest() ? 0 : 1;
}
