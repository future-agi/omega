// ============================================================================
// @omega/organs — spawn-specialist.mjs   (Organ #8: generative-emergence)
// ============================================================================
// GROUNDING
// --------
// Principle (research):
//   • Avatar law — (principle): a form is MANIFESTED on demand keyed to the need
//     ("yada yada hi dharmasya glanir bhavati… tadatmanam srjamy aham"), not drawn
//     from a fixed standing set. The specialist is SPAWNED for the gap.
//   • Specialization by intrinsic nature — (principle): duties are apportioned
//     "svabhava-prabhavair gunaih" — by nature, not by label. The gap is read from
//     the task's svabhava (deterministically), and the form is fitted to it.
//   • Dashavatara: Matsya / Kurma / Varaha / Narasimha — a DIFFERENT purpose-built
//     form per crisis, each selected-by-construction to its niche, the sequence a
//     stepping-stone (auto-curriculum), never one universal avatar reused blindly.
//
// Math / law:
//   • Wright adaptive landscape (1932) + Simpson adaptive-zones (1944): colonizing
//     an EMPTY zone needs a NEW form, not optimization of an existing one.
//   • Niche construction / ecological inheritance E_{t+1}=E_t ∪ {member}
//     (Odling-Smee–Laland–Feldman 1996/2003) — the archive is inherited & compounds.
//   • Novelty search via behavior-space k-NN (Lehman & Stanley 2011) — admit only a
//     form far enough (novelty ≥ ρ_min) from what already exists.
//   • MAP-Elites per-cell elitism (Mouret & Clune 2015; Pugh-Soros-Stanley 2016):
//     one elite per behavior cell ⇒ COVERAGE IS MONOTONE NON-DECREASING (never regresses).
//   • POET (Wang-Lehman-Clune-Stanley 2019/2020): co-generate gap + specialist as an
//     auto-curriculum.
//
// THE ONE LAW (FOUNDATION.md): "No organ may sit downstream of its own belief."
//   Truth-info rises only when a verdict is a FUNCTION OF REALITY (execution), via a
//   channel decorrelated from the producer, where no organ writes its own success
//   criterion. Formally the Data-Processing Inequality I(T;V) ≤ I(T;B) for
//   reality T → belief B → verdict V: no post-hoc function of the model's proposal
//   gains truth-info; only V = f(reality) does.
//   ⇒ NICHE-CONSTRUCTION FIREWALL: the capability gap is derived from the task
//     (svabhava), admission is by EXECUTION (the injected `verifier`), and the
//     specialist NEVER authors its own success criterion. The model PROPOSES the
//     avatar (actuation only); this module COMPUTES the verdict deterministically.
//
// Intended collaborator (injected, NOT imported, to keep this module pure & offline-
// testable): organ #1 `verify-by-execution.mjs` — passed in as `verifier`.
//
// Extraction source: the org's makeRequestSpecialist (runs/omega-org.mjs ~line 402)
//   + society-emergence.ts / society-llm-emergence.ts. The source did
//   "generate → persist → run" with NO verification; this organ UPGRADES it to the
//   grounded design: generate → novelty-gate → EXECUTION-VERIFY → admit & persist.
// ============================================================================

// ---------------------------------------------------------------------------
// DETERMINISTIC CORE — these functions contain NO model tokens. They decide the
// behavior cell, the novelty, and the admit/reuse/reject verdict. The only model
// call in the whole organ is authoring the avatar's name+mandate (actuation).
// ---------------------------------------------------------------------------

/** Tokenize a string into a stable lowercase keyword set (deterministic). */
function tokens(s) {
  return new Set(
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((w) => w.length >= 3),
  );
}

/**
 * Deterministically extract the capability gap descriptor from the task's svabhava
 * ((principle) — by nature, not label) + the explicitly-named gap. No model.
 * Returns a canonical { key, tokens } where `key` is the MAP-Elites cell coordinate.
 */
export function extractGap({ task, capabilityGap }) {
  const cap = String(capabilityGap || "").trim();
  // svabhava: keywords intrinsic to the task itself (domain/benchmark/objective),
  // unioned with the explicitly-stated gap. The gap NAME drives the cell so that the
  // same need maps to the same cell regardless of incidental task wording.
  const svabhava = [task && task.benchmark, task && task.id, task && task.objective]
    .filter(Boolean)
    .join(" ");
  const toks = tokens(cap.length ? cap : svabhava);
  // canonical cell key = sorted core tokens of the capability (discretizes the
  // behavior space into cells; identical capability ⇒ identical cell).
  const key = [...tokens(cap.length ? cap : svabhava)].sort().join("-") || "_none";
  return { key, cap, tokens: toks, svabhava: tokens(svabhava) };
}

/** Jaccard distance between two token sets ∈ [0,1] (1 = fully novel). Deterministic. */
export function novelty(aTokens, bTokens) {
  if (!aTokens.size && !bTokens.size) return 0;
  let inter = 0;
  for (const t of aTokens) if (bTokens.has(t)) inter++;
  const union = aTokens.size + bTokens.size - inter;
  return union === 0 ? 0 : 1 - inter / union;
}

/**
 * k-NN novelty of a gap against the existing archive descriptors (Lehman-Stanley 2011):
 * the MINIMUM distance to any existing elite. 1 ⇒ nothing like it exists; 0 ⇒ a clone.
 * Deterministic.
 */
export function archiveNovelty(gapTokens, elites) {
  if (!elites || !elites.length) return 1; // empty archive ⇒ maximally novel
  let minDist = 1;
  for (const e of elites) {
    const d = novelty(gapTokens, tokens(e.capability || e.name));
    if (d < minDist) minDist = d;
  }
  return minDist;
}

// ---------------------------------------------------------------------------
// PERSISTENCE — an injectable in-memory-or-disk store (quality-diversity archive).
// The store is the niche-construction ecological inheritance E_{t+1}=E_t ∪ {member}.
// Caller may inject {load, save}; otherwise an in-memory store is used.
// ---------------------------------------------------------------------------

export function createMemoryStore(seed = []) {
  let arr = seed.slice();
  return {
    load: () => arr.slice(),
    save: (sp) => {
      if (!sp || !sp.cell) return false;
      // MAP-Elites per-cell elitism: one elite per cell. If the cell is already
      // occupied we DO NOT overwrite (coverage monotone non-decreasing; reuse path
      // handles occupied cells before we ever get here).
      if (arr.some((s) => s.cell === sp.cell)) return false;
      arr = arr.concat([sp]);
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// ACTUATION (the ONLY model use) — author the avatar (name + mandate) for a gap.
// This proposes a FORM; it never decides admission. Pure-deterministic fallback
// if no model is available, so the organ degrades gracefully and stays testable.
// ---------------------------------------------------------------------------

async function authorAvatar({ gap, task, reason, runAgent, provider, model }) {
  const fallback = {
    name: ("specialist_" + gap.key).replace(/[^a-z0-9_]/g, "_").slice(0, 48),
    mandate:
      "You are a specialist Omega manifested for the capability gap: " +
      gap.cap +
      ". Apply the method specific to this gap and then propose your result for execution verification.",
  };
  if (typeof runAgent !== "function" || !provider) return fallback;
  try {
    const gen = await runAgent(
      {
        name: "emergence",
        instructions:
          'Design a specialized society member for a capability gap. Output ONLY JSON: ' +
          '{"name":"<snake_case_role>","mandate":"2-3 sentences: exactly what this specialist ' +
          'does + its distinct method + that its result MUST be proposed for execution verification"}. No prose.',
        model,
        tools: [],
      },
      "Capability gap: " +
        gap.cap +
        "\nReason: " +
        String(reason || "").slice(0, 300) +
        "\nTask: " +
        (task ? (task.benchmark || "?") + " " + (task.id || "") : ""),
      { providers: [provider], maxTurns: 1 },
    );
    const raw = typeof gen === "string" ? gen : gen && (gen.text || gen.output || JSON.stringify(gen));
    const m = String(raw).match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : null;
    if (parsed && parsed.name && parsed.mandate) return parsed;
  } catch {
    /* fall through to deterministic fallback */
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// THE ORGAN — spawnSpecialist
// ---------------------------------------------------------------------------

/**
 * Generative emergence with execution-gated admission.
 *
 * @param {object}   args
 * @param {object}   args.task           current task (svabhava source: {benchmark,id,objective,...})
 * @param {string}   args.capabilityGap  the named capability needed (drives the cell)
 * @param {string[]} [args.roster]       standing roles — a gap inside the roster is NOT a gap
 * @param {object}   [args.store]        {load():elite[], save(elite):bool}; default in-memory
 * @param {function} [args.runAgent]     to author the avatar (actuation only); optional
 * @param {object}   [args.provider]     model provider for runAgent; optional
 * @param {function} args.verifier       async (specialist, task) => {pass:boolean, ...}
 *                                        — the EXECUTION channel (organ #1). REQUIRED for admission.
 * @param {function} [args.runSpecialist] async (specialist, task) => any — execute the admitted/reused
 *                                        specialist on the task NOW; optional. Sets `ran`.
 * @param {number}   [args.rhoMin=0.34]  novelty threshold ρ_min (k-NN min-distance gate).
 * @param {string}   [args.model]        model id for authoring.
 * @returns {Promise<{decision:'reuse'|'spawn'|'reject', specialist:object|null, ran:any, reason:string, coverage:number}>}
 */
export async function spawnSpecialist({
  task,
  capabilityGap,
  roster = [],
  store,
  runAgent,
  provider,
  verifier,
  runSpecialist,
  rhoMin = 0.34,
  model,
}) {
  const archive = store || createMemoryStore();
  const elites = archive.load();
  const coverage0 = elites.length;

  // ── DETERMINISTIC STEP 0: read the gap from the task's svabhava (no model) ──
  const gap = extractGap({ task, capabilityGap });
  if (!gap.cap && !gap.svabhava.size) {
    return { decision: "reject", specialist: null, ran: null, reason: "no capability gap named", coverage: coverage0 };
  }

  // A capability the STANDING ROSTER already covers is not a gap (own-scope: it is
  // someone's prescribed duty already). Deterministic membership check.
  const rosterTokens = new Set();
  for (const r of roster) for (const t of tokens(r)) rosterTokens.add(t);
  if (gap.cap && novelty(gap.tokens, rosterTokens) < rhoMin) {
    return { decision: "reject", specialist: null, ran: null, reason: "covered by standing roster", coverage: coverage0 };
  }

  // ── DETERMINISTIC STEP 1: cell lookup. Occupied cell ⇒ REUSE the elite. ──
  const occupant = elites.find((s) => s.cell === gap.key);
  if (occupant) {
    let ran = null;
    if (typeof runSpecialist === "function") {
      try { ran = await runSpecialist(occupant, task); } catch (e) { ran = { error: String(e && e.message) }; }
    }
    return { decision: "reuse", specialist: occupant, ran, reason: "elite exists for this cell", coverage: coverage0 };
  }

  // ── DETERMINISTIC STEP 2: novelty gate (Lehman-Stanley k-NN). Too close ⇒ REJECT. ──
  const nov = archiveNovelty(gap.tokens, elites);
  if (nov < rhoMin) {
    return {
      decision: "reject",
      specialist: null,
      ran: null,
      reason: "novelty " + nov.toFixed(2) + " < ρ_min " + rhoMin + " (too close to an existing elite)",
      coverage: coverage0,
    };
  }

  // ── ACTUATION: model proposes the avatar (a FORM). This does NOT decide admission. ──
  const avatar = await authorAvatar({ gap, task, reason: capabilityGap, runAgent, provider, model });
  const candidate = {
    name: avatar.name,
    mandate: avatar.mandate,
    capability: gap.cap || [...gap.svabhava].sort().join(" "),
    cell: gap.key,
    novelty: nov,
    createdFor: task ? task.benchmark || "?" : "?",
    ts: new Date().toISOString(),
  };

  // ── DETERMINISTIC STEP 3: ADMISSION BY EXECUTION (the firewall / DPI channel). ──
  // The verdict is a FUNCTION OF REALITY computed HERE — not asserted by the model.
  // No verifier ⇒ cannot admit (fail-closed: an unverifiable form is rejected).
  if (typeof verifier !== "function") {
    return { decision: "reject", specialist: null, ran: null, reason: "no execution verifier — cannot admit unverified form", coverage: coverage0 };
  }
  let verdict;
  try {
    verdict = await verifier(candidate, task);
  } catch (e) {
    return { decision: "reject", specialist: null, ran: null, reason: "verifier errored: " + String(e && e.message).slice(0, 120), coverage: coverage0 };
  }
  if (!verdict || verdict.pass !== true) {
    // FAIL ⇒ NOT persisted. Coverage unchanged. The model's proposal earned nothing.
    return { decision: "reject", specialist: null, ran: null, reason: "execution verification failed", coverage: coverage0 };
  }

  // PASS ⇒ admit + persist as the per-cell elite (E_{t+1}=E_t ∪ {member}). Coverage +1.
  const persisted = archive.save(candidate);
  let ran = null;
  if (typeof runSpecialist === "function") {
    try { ran = await runSpecialist(candidate, task); } catch (e) { ran = { error: String(e && e.message) }; }
  }
  return {
    decision: "spawn",
    specialist: candidate,
    ran,
    reason: persisted ? "execution-verified; admitted as new cell elite" : "verified (cell already filled concurrently)",
    coverage: archive.load().length,
  };
}

export default spawnSpecialist;

// ===========================================================================
// SELF-TEST — proves the PRINCIPLE (execution-gated generative emergence), fully
// offline: fake runAgent (canned avatar JSON), fake verifier (pass one cap / fail
// another), in-memory store. Cases:
//   (a) duplicate cell           → reuse, no new cell
//   (b) novel + verifier PASS    → spawn + persist (coverage +1)
//   (c) novel + verifier FAIL    → reject, NOT persisted   ← proves the firewall
//   (d) coverage monotone non-decreasing across the whole sequence (MAP-Elites)
// ===========================================================================
if (import.meta.url === `file://${process.argv[1]}`) {
  const assert = (cond, msg) => { if (!cond) { console.error("FAIL: " + msg); process.exit(1); } else console.log("  ok — " + msg); };

  const fakeRunAgent = async (agent, prompt) =>
    JSON.stringify({ name: "fourier_analyst", mandate: "Apply FFT to decompose the signal and propose the dominant-frequency answer for execution verification." });

  // verifier: PASS for "fourier signal analysis", FAIL for "astrology forecasting".
  const fakeVerifier = async (specialist) => ({ pass: /fourier|signal/i.test(specialist.capability) });

  (async () => {
    console.log("spawn-specialist self-test");
    const store = createMemoryStore();
    const provider = {}; // truthy so authorAvatar uses runAgent
    const coverages = [];
    const snap = () => { const c = store.load().length; coverages.push(c); return c; };

    snap(); // 0

    // (b) novel + PASS → spawn + persist (coverage 0→1)
    const r1 = await spawnSpecialist({
      task: { benchmark: "raman", id: "t1" }, capabilityGap: "fourier signal analysis",
      roster: ["lead", "engineer", "reviewer"], store, runAgent: fakeRunAgent, provider, verifier: fakeVerifier,
    });
    assert(r1.decision === "spawn", "novel+PASS ⇒ spawn (got " + r1.decision + ")");
    assert(snap() === 1, "spawn persisted ⇒ coverage 0→1");

    // (a) duplicate cell (same capability) → reuse, NO new cell
    let reused = null;
    const r2 = await spawnSpecialist({
      task: { benchmark: "raman", id: "t2" }, capabilityGap: "fourier signal analysis",
      store, runAgent: fakeRunAgent, provider, verifier: fakeVerifier,
      runSpecialist: async (sp) => { reused = sp.name; return "ran"; },
    });
    assert(r2.decision === "reuse", "duplicate capability ⇒ reuse (got " + r2.decision + ")");
    assert(reused === "fourier_analyst", "reuse executed the persisted elite");
    assert(snap() === 1, "reuse adds NO cell ⇒ coverage stays 1");

    // (c) novel + verifier FAIL → reject, NOT persisted  (THE FIREWALL)
    const r3 = await spawnSpecialist({
      task: { benchmark: "x", id: "t3" }, capabilityGap: "astrology forecasting",
      store, runAgent: fakeRunAgent, provider, verifier: fakeVerifier,
    });
    assert(r3.decision === "reject", "novel+FAIL ⇒ reject (got " + r3.decision + ")");
    assert(snap() === 1, "FAILED form NOT persisted ⇒ coverage unchanged (execution-gated admission)");

    // firewall extra: no verifier ⇒ cannot admit even a brand-new capability
    const r4 = await spawnSpecialist({
      task: { benchmark: "y", id: "t4" }, capabilityGap: "quantum chemistry structure", store,
      runAgent: fakeRunAgent, provider, verifier: undefined,
    });
    assert(r4.decision === "reject", "no verifier ⇒ reject (fail-closed)");
    assert(snap() === 1, "no-verifier reject persists nothing");

    // roster-covered capability ⇒ reject (own-scope: already someone's duty)
    const r5 = await spawnSpecialist({
      task: { benchmark: "z", id: "t5" }, capabilityGap: "engineer program synthesis code",
      roster: ["engineer program synthesis code writer"], store, runAgent: fakeRunAgent, provider, verifier: fakeVerifier,
    });
    assert(r5.decision === "reject", "roster-covered ⇒ reject");

    // (d) coverage monotone non-decreasing across the whole sequence (MAP-Elites)
    let mono = true;
    for (let i = 1; i < coverages.length; i++) if (coverages[i] < coverages[i - 1]) mono = false;
    assert(mono, "coverage monotone non-decreasing: [" + coverages.join(",") + "]");

    console.log("ALL PASS — generative emergence is execution-gated (DPI firewall holds).");
  })().catch((e) => { console.error(e); process.exit(1); });
}
