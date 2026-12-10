// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// lineage-memory — per-lineage MEMORY for the agent-branch population (RSI item A10).
//
// Owner: "each memory can belong to a diferent linage. and then the best verion keep on growing." So MEMORY is
// LINEAGE-SCOPED — each genome's brain grows on its own branch — while TOOLS stay SHARED (forging is shared across
// the population). A child genome INHERITS its parent lineage's memory (read-through: it reads its own namespace,
// then its ancestors') and WRITES to its own; on promotion the winning lineage becomes the inheritance base for the
// next generation, so the best version's memory keeps growing — and nothing is lost from the other branches.
//
// This reconciles "per-lineage memory" with the owner's "one unified store, all data on this machine": memory is
// partitioned by a lineage NAMESPACE inside the shared store (option B, the default), or by a per-lineage brain DIR
// (option A) when stronger isolation is wanted. PURE routing only — the fleet/substrate own the store + copy-on-promote.
//
// RESEARCH: Dawkins' replicator lineages (each carries its own heritable record); copy-on-write inheritance (a child
// shares the parent's pages until it diverges — read-through then write-local); cultural/Lamarckian transmission
// (acquired memory is inherited by descendants); and namespacing as the cheapest partition of a shared key-space.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
import { fileURLToPath } from "node:url";

// PURE: a filesystem/key-safe slug for a lineage (the agent/genome id).
export function memorySlug(agentId) {
  return String(agentId || "lineage")
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "lineage";
}

// Option A: a per-lineage brain DIRECTORY under a shared base (strong isolation). Pure string join (no fs).
export function lineageMemoryDir(baseDir, agentId) {
  const base = String(baseDir || "").replace(/\/+$/, "");
  return base + "/lineages/" + memorySlug(agentId);
}

// READ SCOPE (read-through inheritance): a genome reads its OWN memory first, then its ancestors' (newest → oldest),
// so an inherited memory is visible until the child overwrites it locally. `ancestry` = [parentId, grandparentId, …].
export function lineageReadChain(agentId, ancestry = []) {
  const seen = new Set();
  const chain = [];
  for (const id of [agentId, ...(Array.isArray(ancestry) ? ancestry : [])]) {
    const slug = memorySlug(id);
    if (id == null || seen.has(slug)) continue;
    seen.add(slug);
    chain.push(slug);
  }
  return chain;
}

// The namespace a NEW child genome SEEDS from when it's born (its parent lineage), or null at the root. Copy-on-write:
// the child starts as a read-through of this base and diverges as it writes.
export function inheritanceBase(agentId, ancestry = []) {
  const parent = Array.isArray(ancestry) && ancestry.length ? ancestry[0] : null;
  return parent != null ? memorySlug(parent) : null;
}

// Option B (DEFAULT): namespace a memory KEY by lineage inside the ONE shared store ("all data on this machine").
// perLineage=false → pass-through (a genuinely SHARED memory, e.g. a global insight); perLineage=true → lineage-tagged.
export function routeMemoryKey(agentId, key, { perLineage = true } = {}) {
  if (!perLineage) return String(key);
  return "lin:" + memorySlug(agentId) + ":" + String(key);
}

// On PROMOTION the winning lineage's namespace becomes the base future genomes inherit ("best version keeps growing").
// Returns the inheritance pointer the substrate persists (a ref, not a copy — the substrate does any copy-on-promote).
export function promoteLineageMemory(promotedAgentId, generation = 0) {
  return { inheritanceBase: memorySlug(promotedAgentId), promotedFrom: String(promotedAgentId || ""), generation: Math.max(0, Math.floor(Number(generation) || 0)) };
}

export function runLineageMemorySelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ✓ " + name); } else { fail++; log.push("  ✗ " + name); } };

  ok("slug: safe + bounded", memorySlug("agent-gaia-deep-000") === "agent-gaia-deep-000" && memorySlug("a/b c!") === "a-b-c");
  ok("slug: empty -> 'lineage'", memorySlug("") === "lineage" && memorySlug(null) === "lineage");
  ok("dir: per-lineage brain dir under base", lineageMemoryDir("/brain/", "agent-arc-broad-000") === "/brain/lineages/agent-arc-broad-000");

  // read-through inheritance: own first, then ancestors, deduped
  const chain = lineageReadChain("agent-gaia-deep-001", ["agent-gaia-deep-000", "agent-gaia-deep-000"]);
  ok("readChain: self first, ancestors next, deduped", chain.join(",") === "agent-gaia-deep-001,agent-gaia-deep-000");
  ok("readChain: no ancestry -> just self", lineageReadChain("x").join(",") === "x");

  ok("inheritanceBase: parent at gen>0", inheritanceBase("child", ["parent", "gp"]) === "parent");
  ok("inheritanceBase: root -> null", inheritanceBase("root", []) === null);

  // per-lineage vs shared key routing
  ok("routeKey: lineage-tagged by default", routeMemoryKey("agent-gaia-deep-000", "task:t1") === "lin:agent-gaia-deep-000:task:t1");
  ok("routeKey: shared mode passes through (global insight)", routeMemoryKey("agent-gaia-deep-000", "global:x", { perLineage: false }) === "global:x");
  ok("routeKey: two lineages get DISTINCT keys for the same task", routeMemoryKey("a", "t") !== routeMemoryKey("b", "t"));

  ok("promote: winning lineage becomes inheritance base", (() => { const p = promoteLineageMemory("agent-gaia-deep-000", 2); return p.inheritanceBase === "agent-gaia-deep-000" && p.generation === 2; })());

  console.log("[lineage-memory-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runLineageMemorySelftest() ? 0 : 1;
}
