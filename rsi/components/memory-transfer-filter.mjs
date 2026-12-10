#!/usr/bin/env node
// memory-transfer-filter - keep recalled memory GENERIC, never an exact answer.
//
// The shared brain must transfer *how to approach* a task (patterns, pitfalls,
// techniques), NOT the exact solution to a specific task — otherwise recall
// becomes answer-leakage and a "solve" is just replay. This filter is the
// anti-cheat on the recall path: it strips exact deliverables (final answers,
// full solution code/patches, grid outputs, exact numeric results) from a
// recalled memory item, keeping only the generic, reusable insight.
//
// Reconstructed 2026-07-02 (the original was pushed to a remote not wired here).
// Recall already injects insight text (recallInsights); this hardens it so no
// exact-answer field can ride along, and it is unit-tested against leakage cases.

import { fileURLToPath } from "node:url";

export const MEMORY_TRANSFER_FILTER_PROTOCOL = "omega-memory-transfer-filter/v0";

// Fields that can carry an EXACT deliverable — never transfer these verbatim.
const EXACT_FIELDS = ["answer", "solution", "code", "patch", "diff", "output", "outputs", "grid", "grids", "result", "finalAnswer", "expected", "gold"];
const DEFAULT_REDACTION = "(exact task artifact omitted; transfer the principle, not the old answer)";

function norm(text) {
  return String(text == null ? "" : text).replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function looksLikeExactDeliverable(text) {
  const s = String(text || "");
  if (!s.trim()) return false;
  // Full code/patch bodies, unified diffs, or large structured blobs are exact deliverables, not insight.
  if (/^\s*(diff --git |--- a\/|\+\+\+ b\/|@@ )/m.test(s)) return true;
  if (/```(?:diff|patch)\b/i.test(s)) return true;
  if (/(exact\s+(patch|diff|answer|solution)|copy\s+this\s+exact\s+answer)/i.test(s)) return true;
  if (/```|def \w+\(|function \w+\(|class \w+[\s({]|import \w+|#include/.test(s) && s.length > 200) return true;
  if (/^\s*[\[{][\s\S]{200,}[\]}]\s*$/.test(s)) return true; // large JSON/array blob (e.g. an ARC grid)
  return false;
}

function replaceCounted(text, re, replacement) {
  let count = 0;
  const output = String(text).replace(re, (...args) => {
    count += 1;
    return typeof replacement === "function" ? replacement(...args) : replacement;
  });
  return { text: output, count };
}

function isReplayStep(line) {
  return /^\s*(?:step\s*\d+|\d+[).]|[-*]\s+(?:run|open|click|copy|paste|set|write|replace|submit|answer)\b)/i.test(line);
}

function hasTransferableContext(text, redaction) {
  const remainder = norm(text)
    .replaceAll(redaction, "")
    .replace(/\b(?:exact|task|artifact|answer|solution|patch|diff|code|final)\b\s*:?/gi, "")
    .replace(/[^a-z0-9]+/gi, "");
  return remainder.trim().length >= 12;
}

// Redact exact task artifacts in place so surrounding method/lesson context can
// still transfer. Exact replay is intentionally opt-in for same-task verification.
export function redactExactTaskArtifacts(text, opts = {}) {
  if (opts.mode === "exact" || opts.exactReplay === true) return { text: norm(text), redactions: 0 };

  const redaction = opts.redactionText || DEFAULT_REDACTION;
  let output = String(text == null ? "" : text).replace(/\r/g, "");
  let redactions = 0;
  const redact = (re) => {
    const result = replaceCounted(output, re, " " + redaction + " ");
    output = result.text;
    redactions += result.count;
  };

  // Fenced payloads and standalone diff/code blocks are exact artifacts. A blank
  // line ends a standalone block, preserving a following lesson or takeaway.
  redact(/```(?:[a-zA-Z0-9_-]+)?[\s\S]*?```/g);
  redact(/(?:^|\n)\s*diff --git[\s\S]*?(?=\n\s*\n|$)/gim);
  redact(/(?:^|\n)\s*(?:---|\+\+\+)\s+[^\n]+\n[\s\S]*?(?=\n\s*\n|$)/gm);
  redact(/(?:^|\n)\s*@@\s+[-+0-9, ]+@@[\s\S]*?(?=\n\s*\n|$)/gm);
  redact(/(?:^|\n)\s*(?:def\s+\w+\s*\(|function\s+\w+\s*\(|class\s+\w+\s*[:{])[\s\S]*?(?=\n\s*\n|$)/gim);

  // Field-value forms can occur inside an otherwise useful note. Redact only the
  // value, leaving nearby rationale intact.
  redact(/\b(?:artifact[ \t]*=[ \t]*)?(?:answer|code|patch|solverCode|solvercode)[ \t]*[:=][ \t]*[^\n;]+/gi);
  redact(/(?:^|\n)\s*FINAL ANSWER\s*:\s*[^\n]*/gim);
  redact(/\bcopy\s+(?:this\s+)?exact\s+(?:answer|solution|patch)\b/gi);

  const lines = output.split("\n");
  let start = -1;
  for (let index = 0; index <= lines.length; index += 1) {
    if (index < lines.length && isReplayStep(lines[index])) {
      if (start < 0) start = index;
      continue;
    }
    if (start >= 0 && index - start >= 3) {
      lines.splice(start, index - start, "Procedure pattern noted; exact replay steps omitted for transfer.");
      redactions += index - start - 1;
      index = start + 1;
    }
    start = -1;
  }

  return { text: norm(lines.join("\n")), redactions };
}

// Generalize a single free-text field: drop it if it is an exact deliverable,
// otherwise pass it through (optionally length-capped).
export function generalizeText(text, { maxChars = 600 } = {}) {
  const original = String(text == null ? "" : text);
  const projected = redactExactTaskArtifacts(original);
  if (projected.redactions > 0 && !hasTransferableContext(projected.text, DEFAULT_REDACTION)) return null;
  if (projected.redactions === 0 && looksLikeExactDeliverable(original)) return null;
  return projected.text ? projected.text.slice(0, maxChars) : null;
}

// Filter one recalled memory item for cross-task transfer. Returns a sanitized
// item with only generic fields, or null if nothing generic survives.
export function filterRecalledMemory(item = {}, opts = {}) {
  if (!item || typeof item !== "object") return null;
  const out = {};
  // Keep provenance/routing metadata (not answers).
  for (const k of ["benchmark", "role", "kind", "ts", "id", "sourceTask"]) {
    if (item[k] != null) out[k] = item[k];
  }
  // Keep ONLY generic insight/summary text; drop any exact-deliverable field.
  const insight = generalizeText(item.insight ?? item.summary ?? item.lesson ?? "", opts);
  if (insight) out.insight = insight;
  // Explicitly strip exact-answer fields even if a caller passed them in.
  let strippedExact = false;
  for (const f of EXACT_FIELDS) if (item[f] != null) strippedExact = true;
  out.exactStripped = strippedExact;
  return out.insight ? out : null;
}

// Filter a same-task memory item used for RE-VERIFICATION seeding: this is allowed
// to carry the exact prior solution (it IS the same task), but the result MUST be
// tagged so the scoreboard/fitness never counts it as a fresh solve.
export function tagReverification(item = {}) {
  return { ...item, memorySeeded: true, fresh: false, recalled: true };
}

export function filterRecalledMemories(items = [], opts = {}) {
  return (Array.isArray(items) ? items : []).map((it) => filterRecalledMemory(it, opts)).filter(Boolean);
}

function contentOf(record) {
  if (typeof record === "string") return record;
  if (!record || typeof record !== "object") return "";
  if (record.content != null) return String(record.content);
  return [record.summary, record.insight, record.lesson].filter((value) => value != null && String(value).trim()).join(" -- ");
}

function inferKind(record, text) {
  const explicit = String((record && (record.kind || (record.metadata && record.metadata.kind))) || "").toLowerCase();
  if (explicit) return explicit;
  if (record && record.metadata && Array.isArray(record.metadata.consolidatedFrom)) return "semantic";
  const value = String(text || "").toLowerCase();
  if (/\b(avoid|refuted|failure mode|do not|oracle rejected|method|principle|pattern|heuristic|strategy|invariant|procedure|skill)\b/.test(value)) return "procedural";
  if (/\b(execution-verified|prior win|passed)\b/.test(value)) return "episodic";
  return "working";
}

// Create a transfer-safe projection for selection. Unlike generalizeText, this
// returns a safe cue for a record that was entirely redacted, rather than its
// original exact artifact.
export function projectMemoryForTransfer(record, opts = {}) {
  const raw = contentOf(record);
  if (!raw.trim()) return null;
  const exactReplay = opts.mode === "exact" || opts.exactReplay === true;
  const projected = redactExactTaskArtifacts(raw, exactReplay ? { ...opts, mode: "exact" } : opts);
  let text = projected.text;
  if (!exactReplay && projected.redactions > 0 && !hasTransferableContext(text, opts.redactionText || DEFAULT_REDACTION)) {
    text = "Prior execution-verified memory exists, but its exact artifact is withheld. Use it as a cue to search for the reusable method or invariant.";
  }
  if (!text) return null;
  const kind = inferKind(record, raw);
  const label = kind === "semantic" ? "semantic lesson" : (kind === "procedural" ? "procedure lesson" : "transfer memory");
  return {
    text: "[" + label + "] " + text,
    kind,
    redactions: projected.redactions,
    sourceId: record && record.id != null ? String(record.id) : null,
    score: Number(record && record.score) || 0,
    exactReplay,
  };
}

// Favor reusable semantic/procedural lessons over episodic replay, then use
// score and stable input order as deterministic tie-breakers.
export function selectTransferMemories(records, opts = {}) {
  const maxItems = Math.max(0, Math.floor(Number(opts.maxItems) || 4));
  const minChars = Math.max(0, Math.floor(Number(opts.minChars) || 16));
  const seen = new Set();
  const projected = [];
  for (const [index, record] of (Array.isArray(records) ? records : []).entries()) {
    const memory = projectMemoryForTransfer(record, opts);
    if (!memory || memory.text.length < minChars) continue;
    const key = memory.text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 180);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const kindWeight = memory.kind === "semantic" ? 4 : (memory.kind === "procedural" ? 3 : (memory.kind === "episodic" ? 1 : 0));
    projected.push({ ...memory, index, priority: kindWeight + Math.min(1, memory.score / 10) - Math.min(0.5, memory.redactions * 0.05) });
  }
  projected.sort((a, b) => (b.priority - a.priority) || (b.score - a.score) || (a.index - b.index));
  return projected.slice(0, maxItems);
}

export function runMemoryTransferFilterSelftest() {
  let pass = 0, fail = 0;
  const ok = (n, c) => { if (c) pass++; else { fail++; console.error("[memory-transfer-filter] FAIL " + n); } };

  // Generic insight survives.
  const generic = filterRecalledMemory({ benchmark: "arc", insight: "Look for a symmetry axis and reflect the grid; count colors first." });
  ok("generic insight passes", generic && /symmetry axis/.test(generic.insight));

  // Exact code solution is stripped.
  const code = filterRecalledMemory({ benchmark: "arc", insight: "solution", code: "def solve(g):\n  return [row[::-1] for row in g]\n# ... long body ...".padEnd(250, " ") });
  ok("exact code field flagged stripped", code === null || code.exactStripped === true);

  // A recalled item whose ONLY content is an exact grid → nothing generic survives → null.
  const grid = filterRecalledMemory({ benchmark: "arc", insight: JSON.stringify(Array.from({ length: 30 }, () => Array(30).fill(0))) });
  ok("exact grid blob yields no transferable insight", grid === null);

  // A unified diff as "insight" is not transferable.
  const diff = filterRecalledMemory({ benchmark: "swe", insight: "--- a/x.py\n+++ b/x.py\n@@ -1 +1 @@\n-a\n+b\n" });
  ok("diff body is not transferred", diff === null);

  const fencedDiff = filterRecalledMemory({ benchmark: "swe", insight: "Exact patch:\n```diff\n+ answer = 42\n```\nStep 1: copy this exact answer." });
  ok("short fenced diff with copy steps is not transferred", fencedDiff === null);

  // Re-verification tagging marks it non-fresh so the scoreboard won't count it.
  const rv = tagReverification({ benchmark: "arc", task: "a1", answer: "..." });
  ok("re-verification tagged non-fresh", rv.memorySeeded === true && rv.fresh === false && rv.recalled === true);

  // Batch filter drops the un-transferable ones.
  const batch = filterRecalledMemories([
    { benchmark: "tb2", insight: "Prefer writing a small script and running it over one-shot commands." },
    { benchmark: "tb2", insight: "```python\n" + "x=1\n".repeat(80) + "```" },
  ]);
  ok("batch keeps generic, drops code", batch.length === 1 && /small script/.test(batch[0].insight));

  console.log("[memory-transfer-filter-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runMemoryTransferFilterSelftest() ? 0 : 1;
}
