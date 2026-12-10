export function createFailureDistillationRuntime(dependencies, state) {
  const {
    core,
    failedMemory,
  } = dependencies;
  if (!state || typeof state !== "object") throw new TypeError("failure distillation runtime state is required");

let _distilledFailureLessons = null;
async function distilledCrossTaskFailureLessons() {
  if (process.env.OMEGA_ORG_DISTILL_FAILURES !== "1") return [];
  if (_distilledFailureLessons !== null) return _distilledFailureLessons;
  _distilledFailureLessons = [];
  try {
    const snap = (typeof failedMemory.snapshot === "function" ? failedMemory.snapshot().verified : []) || [];
    // Aggregate the execution-oracle REASON (the generalizable failure mode) across ALL tasks — NOT the raw approach.
    const byReason = new Map();
    for (const rec of snap) {
      if (!rec || !Array.isArray(rec.output)) continue;
      for (const a of rec.output) {
        const reason = String((a && a.reason) || "").trim();
        if (!reason) continue;
        const c = (a && Number(a.count)) || 1;
        const prev = byReason.get(reason) || { reason, count: 0, tasks: new Set() };
        prev.count += c; prev.tasks.add(String(rec.goalKey || "?")); byReason.set(reason, prev);
      }
    }
    if (byReason.size === 0) return _distilledFailureLessons;
    // generalize: strip task-specific magnitudes so the lesson transfers (e.g. "ALL 7 candidate(s)" → "candidate(s)").
    const generalize = (lesson) => String(lesson).replace(/ALL\s+\d+\s+candidate/gi, "candidate").replace(/\b\d{3,}\b/g, "N").trim();
    // isRedacted: fail-closed — DROP anything that echoes the candidate's PRODUCED content (task-private), keeping ONLY
    // the structural/transferable failure modes. Rejects raw code/patch markers AND reasons that quote a produced
    // answer back ("'…' != gold", "'…' (numeric/tolerance miss)") — those embed the specific wrong output, which is
    // NOT generalizable. A reason like "reproduced TRAIN but FAILED held-out TEST" carries no candidate content → kept.
    const isRedacted = (l) => {
      const s = String(l);
      if (/def\s+solve|ANSWER:\s|```|^\+\+\+\s|^---\s|@@ /m.test(s)) return false;     // raw code/patch
      if (/!=\s*gold|'[^']*'\s*!=|numeric\/tolerance miss/i.test(s)) return false;     // echoes a produced answer
      return true;
    };
    // PRE-FILTER by the SAME redaction gate BEFORE ranking, so the top-N we keep are the most-recurrent TRANSFERABLE
    // failure modes (else a frequency-top slice dominated by answer-echo reasons would all redact away, starving the
    // block). One BenchmarkTaskOutcome per surviving cross-task mode (most-recurrent first). `benchmark:"failure-mode"`
    // is an HONEST neutral label (the original benchmark is NOT recoverable from the hashed goalKey — we do not
    // fabricate it); lesson = the oracle reason; tags carry the cross-task spread for provenance only.
    const outcomes = [...byReason.values()]
      .filter((m) => isRedacted(generalize(m.reason)))
      .sort((x, y) => (y.count - x.count) || (y.tasks.size - x.tasks.size)).slice(0, 24)
      .map((m, i) => ({ benchmark: "failure-mode", taskId: "fm-" + i, resolved: false, lesson: m.reason, tags: ["cross-task", "seen-in-" + m.tasks.size + "-tasks"] }));
    const sink = { capture: (e) => { try { _distilledFailureLessons.push(e); } catch {} } };
    // The distiller re-applies isRedacted as a fail-closed second layer (AND semantics) — pre-filter never weakens it.
    await core.distillFailures(outcomes, sink, { enabled: true, generalize, isRedacted, bridgeOptions: { source: "failure-distiller" } });
  } catch (e) { if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] distillFailures skipped: " + String(e && e.message).slice(0, 100)); }
  return _distilledFailureLessons;
}
  return { distilledCrossTaskFailureLessons };
}
