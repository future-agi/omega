#!/usr/bin/env node
// runtime-recall-bridge - connect Omega's activation memory to RuntimeContextManager recall.
//
// This is intentionally a narrow mathematical seam:
//   query + k -> top-k sanitized memory strings
//
// The backing store may be the in-memory BrainMemoryBackend or the durable SQLite
// activation backend. The bridge does not invent a product workflow; it only enforces
// the research constraints that matter at context assembly time:
//   - Cowan-band top-k recall, not transcript replay;
//   - same-benchmark contamination gate;
//   - transfer only reusable method/lesson text, never exact answers/patches;
//   - fail-soft fallback to the older keyword insight reader.

import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MEMORY_TRANSFER_FILTER_PROTOCOL, generalizeText } from "./memory-transfer-filter.mjs";

export const RUNTIME_RECALL_BRIDGE_PROTOCOL = "omega-runtime-recall-bridge/v0";

const answerBenchmarks = new Set(["gaia", "finance"]);

function safeString(x) {
  return String(x == null ? "" : x);
}

export function memoryHitRecord(hit) {
  if (!hit) return null;
  if (hit.record) return hit.record;
  if (hit.content != null || hit.metadata || hit.tags) return hit;
  return null;
}

export function memoryRecordBenchmark(record) {
  return safeString((record && record.metadata && record.metadata.benchmark) || (record && record.benchmark) || "").trim();
}

export function sanitizeRecallText(text, { benchmark = "", maxChars = 700 } = {}) {
  const answerBench = answerBenchmarks.has(String(benchmark || "").toLowerCase());
  let t = safeString(text).trim();
  if (!t) return "";
  if (answerBench) {
    t = t.replace(/(?:;\s*)?(?:artifact=answer|answer=)[\s\S]*$/i, "(answer omitted; reuse the method)");
  }
  const generalized = generalizeText(t, { maxChars });
  return generalized == null ? "" : generalized.replace(/\s+/g, " ").trim();
}

function recordText(record) {
  if (!record) return "";
  if (record.content != null) return safeString(record.content);
  const summary = safeString(record.summary);
  const insight = safeString(record.insight || record.lesson);
  return [summary, insight].filter((s) => s.trim()).join(" -- ");
}

function normalizeFallbackItem(item) {
  if (typeof item === "string") return { content: item };
  if (!item || typeof item !== "object") return null;
  return item;
}

function dedupeStrings(items) {
  const seen = new Set();
  const out = [];
  for (const s of items) {
    const key = safeString(s).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

export async function recallTransferableMemories({
  brainMemory = null,
  fallbackRecall = null,
  task = null,
  benchmark = "",
  query = "",
  k = 4,
  maxChars = 700,
} = {}) {
  const bench = safeString(benchmark || (task && task.benchmark)).trim();
  const taskId = safeString(task && task.id).trim();
  const q = [query, taskId].filter(Boolean).join(" ");
  const limit = Math.max(1, Math.min(12, Number(k) || 4));
  let source = "none";
  let candidates = [];

  if (brainMemory && typeof brainMemory.retrieve === "function") {
    try {
      source = "activation";
      const hits = await brainMemory.retrieve(q, Math.max(limit * 3, 8));
      candidates = (Array.isArray(hits) ? hits : []).map(memoryHitRecord).filter(Boolean);
    } catch {
      candidates = [];
    }
  }

  if (!candidates.length && typeof fallbackRecall === "function") {
    try {
      source = "keyword-fallback";
      const hits = await fallbackRecall(q, Math.max(limit * 2, 4));
      candidates = (Array.isArray(hits) ? hits : []).map(normalizeFallbackItem).filter(Boolean);
    } catch {
      candidates = [];
    }
  }

  const recalled = [];
  const stats = {
    filterProtocol: MEMORY_TRANSFER_FILTER_PROTOCOL,
    candidates: candidates.length,
    sameBenchmark: 0,
    filtered: 0,
    admitted: 0,
  };
  let eligible = 0;
  for (const rec of candidates) {
    const rb = memoryRecordBenchmark(rec);
    if (bench && rb && rb !== bench) continue;
    stats.sameBenchmark += 1;
    const text = sanitizeRecallText(recordText(rec), { benchmark: bench, maxChars });
    if (!text) {
      stats.filtered += 1;
      continue;
    }
    eligible += 1;
    stats.admitted += 1;
    recalled.push(text);
    if (recalled.length >= limit) break;
  }

  return {
    protocol: RUNTIME_RECALL_BRIDGE_PROTOCOL,
    ...stats,
    source,
    eligible,
    recalled: dedupeStrings(recalled).slice(0, limit),
  };
}

export function createRuntimeRecallBridge({
  brainMemory = null,
  fallbackRecall = null,
  task = null,
  benchmark = "",
  member = "",
  ledgerFile = "",
  maxChars = 700,
  enabled = true,
} = {}) {
  const bench = safeString(benchmark || (task && task.benchmark)).trim();
  const taskId = safeString(task && task.id).trim();
  const writeEvent = (extra) => {
    if (!ledgerFile) return;
    try {
      appendFileSync(ledgerFile, JSON.stringify({
        protocol: RUNTIME_RECALL_BRIDGE_PROTOCOL,
        ts: new Date().toISOString(),
        kind: "runtime_recall",
        benchmark: bench,
        task: taskId,
        member,
        ...extra,
      }) + "\n");
    } catch {}
  };
  if (!enabled) return null;
  return async (query, k) => {
    const result = await recallTransferableMemories({
      brainMemory,
      fallbackRecall,
      task,
      benchmark: bench,
      query,
      k,
      maxChars,
    });
    writeEvent({
      source: result.source,
      filterProtocol: result.filterProtocol,
      candidates: result.candidates,
      sameBenchmark: result.sameBenchmark,
      filtered: result.filtered,
      admitted: result.admitted,
      eligible: result.eligible,
      returned: result.recalled.length,
      queryChars: safeString(query).length,
    });
    writeEvent({
      kind: "memory_transfer_filter",
      protocol: MEMORY_TRANSFER_FILTER_PROTOCOL,
      recallProtocol: result.protocol,
      source: result.source,
      candidates: result.candidates,
      sameBenchmark: result.sameBenchmark,
      filtered: result.filtered,
      admitted: result.admitted,
      returned: result.recalled.length,
      queryChars: safeString(query).length,
    });
    return result.recalled;
  };
}

export async function runRuntimeRecallBridgeSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[runtime-recall-bridge] FAIL " + name); } };

  const brain = {
    async retrieve() {
      return [
        { record: { content: "Use the failing test name to localize the exact module before patching.", metadata: { benchmark: "swe" } } },
        { record: { content: "--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-a\n+b\n", metadata: { benchmark: "swe" } } },
        { record: { content: "Other bench should not transfer", metadata: { benchmark: "tb2" } } },
      ];
    },
  };
  const swe = await recallTransferableMemories({ brainMemory: brain, benchmark: "swe", query: "fix tests", k: 4 });
  ok("activation source used", swe.source === "activation");
  ok("memory-transfer-filter protocol is reported", swe.filterProtocol === MEMORY_TRANSFER_FILTER_PROTOCOL);
  ok("memory-transfer-filter stats count candidates", swe.candidates === 3 && swe.sameBenchmark === 2);
  ok("same-benchmark generic memory survives", swe.recalled.length === 1 && /failing test/.test(swe.recalled[0]));
  ok("exact diff counted as filtered", swe.filtered === 1 && swe.admitted === 1);
  ok("exact diff dropped", !swe.recalled.some((s) => /diff|@@/.test(s)));
  ok("cross-benchmark dropped", !swe.recalled.some((s) => /Other bench/.test(s)));

  const fallback = await recallTransferableMemories({
    fallbackRecall: async () => [{ benchmark: "gaia", insight: "First identify the source; answer=Logitech" }],
    benchmark: "gaia",
    query: "question",
    k: 4,
  });
  ok("fallback source used", fallback.source === "keyword-fallback");
  ok("answer stripped for answer bench", fallback.recalled.length === 1 && /answer omitted/.test(fallback.recalled[0]) && !/Logitech/.test(fallback.recalled[0]));

  let calls = 0;
  const bridge = createRuntimeRecallBridge({
    fallbackRecall: async () => ["Prefer small executable probes over narrative-only reasoning."],
    benchmark: "tb2",
    enabled: true,
  });
  const out = await bridge("probe task", 1);
  calls += 1;
  ok("bridge callable returns recall", calls === 1 && out.length === 1 && /executable probes/.test(out[0]));
  ok("disabled bridge is null", createRuntimeRecallBridge({ enabled: false }) === null);

  console.log("[runtime-recall-bridge-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  runRuntimeRecallBridgeSelftest().then((ok) => { process.exitCode = ok ? 0 : 1; });
}
