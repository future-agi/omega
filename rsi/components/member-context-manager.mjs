// member-context-manager — dynamic working memory for fleet member runs (the anti-context-rot organ).
//
// PROBLEM (measured live 2026-07-03): member transcripts accumulate raw tool results without bound.
// In the run's recent 5000 calls: max prompt 551k chars, mean 82k, 1413 calls >100k chars. An
// adversarial audit proved 91.4% of prompt tokens are turn>=20 ACCUMULATION (the turn-0 pruner in
// context-pruning.mjs never touches it), and that mid-conversation summarization is the only
// integer-factor token lever. Precision work (SWE patching) degrades exactly in that regime.
//
// MECHANISM — no new machinery; this factory CONFIGURES the core's proven context organs
// (dist runtime-context-manager.js, live-proven in TB: 61 context.assembled events in a real
// harness run). The runtime turn loop consults the returned manager per turn:
//   assemble()   — per-turn REQUEST shaping: [anchor: system + goal, never evicted] + [pinned
//                  progress summary] + [keepRecent verbatim] + [relevance-admitted older slices].
//                  The persistent transcript is NOT mutated here.
//   reviewTurn() — monitor ladder. Budget trip → ORGANIZED COMPACTION of the persistent transcript
//                  ([anchor] + [model-written progress summary] + [last N raw turns]); adopted only
//                  when it actually SHRINKS — never blunt truncation, and a summarizer failure
//                  degrades to "leave the transcript alone". Fixation/stall → freshStart (bounded
//                  by maxFreshStarts) — sandbox/queued candidates survive; only the conversation
//                  reseeds. Cap exhausted → escalate (member returns; the society grades whatever
//                  is already in CANDIDATES).
//
// SAFETY RAILS:
//   - engageMinTokens overflow gate: below it, assemble is repair-only pass-through and there is
//     no summarizer spend. (NOTE: the core's stuck/stall fresh-start ladder in reviewTurn is NOT
//     token-gated — it runs from turn 1; so a member is not byte-identical below the gate, it is
//     protected from fixation. The gate governs ASSEMBLE reshaping + summarizer spend only.)
//   - Every organ path in the core manager is fail-soft (assemble/reviewTurn never throw).
//   - The summarizer self-disables for the rest of the run after summarizerFailBudget consecutive
//     failures (default 6), so a broken/quota-starved provider can never add a failing model call
//     per turn. A timed-out summary ABORTS its in-flight generate (frees the provider budget slot),
//     and a compaction cooldown caps PAID summaries to one per window per run (anti-thrash).
//   - The summary leads with a verbatim TASK recap so the member never loses its own task statement
//     across compaction generations (the pinned summary is non-evictable).
//   - Kill switch: OMEGA_ORG_CONTEXT_MANAGER=0 (factory returns null; call sites spread {}).
//
// ABLATION HOOK: every summarizer outcome appends one JSONL row (context-events ledger):
//   compact_summary        — a summary was GENERATED (model call paid). NOT adoption: the core
//                            adopts the rewrite only if it actually shrinks the transcript.
//   compact_adopted        — the core ADOPTED the rewrite this reviewTurn (persistent transcript
//                            replaced). Count THESE for "compactions happened", never compact_summary
//                            (measured live 2026-07-04: 226 generated vs 157 adopted).
//   compact_rejected       — a summary was paid this reviewTurn but the core did NOT adopt the
//                            rewrite (no-shrink / partition no-op) — pure waste, watch this rate.
//   compact_summary_failed / compact_cooldown_skip — as named.
// So oracle pass rate can be compared for runs with/without compaction activity WITHOUT
// survivorship bias, and paid-but-useless summaries are visible instead of counted as wins.

import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEFAULT_CONTEXT_WINDOW_MAX_TOKENS = 1000000;
const DEFAULT_CONTEXT_ENGAGE_MIN_TOKENS = 128000;

// allowZero: knobs where an explicit 0 is meaningful (0 = "off"/"always") accept it; others
// require > 0 so a typo'd 0 can't zero a structural budget like the window size.
const num = (env, key, fallback, { allowZero = false } = {}) => {
  const raw = env && env[key];
  if (raw == null || raw === "") return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v)) return fallback;
  return v > 0 || (allowZero && v === 0) ? v : fallback;
};

export function memberContextManagerEnabled(env = process.env) {
  const raw = env && env.OMEGA_ORG_CONTEXT_MANAGER;
  if (raw == null || raw === "") return true; // default-ON (gated by engageMinTokens below)
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function defaultEngageMinTokens(windowMaxTokens) {
  return Math.min(Math.floor(windowMaxTokens * 0.65), DEFAULT_CONTEXT_ENGAGE_MIN_TOKENS);
}

// Knobs resolved once per call. Token figures use the core's estimate (chars/4). Defaults are
// calibrated for long-context models: the window defaults to 1M tokens, while the usefulness gate
// engages around 128k tokens so ranking/admission/recall can shape the prompt before it becomes a
// raw transcript dump. On explicitly small windows, engageMinTokens still tracks 0.65*window and
// stays below the 0.7 compaction trip.
export function memberContextPolicy(env = process.env) {
  const windowMaxTokens = num(env, "OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS", DEFAULT_CONTEXT_WINDOW_MAX_TOKENS);
  return {
    enabled: memberContextManagerEnabled(env),
    windowMaxTokens,
    // An explicit env value wins, and 0 means "always engage" (the core treats est < 0 as never
    // true). The default is early enough for useful ranking on 1M windows, but remains structural
    // on small windows.
    engageMinTokens: num(env, "OMEGA_ORG_CONTEXT_ENGAGE_MIN_TOKENS", defaultEngageMinTokens(windowMaxTokens), { allowZero: true }),
    keepRecent: num(env, "OMEGA_ORG_CONTEXT_KEEP_RECENT", 12),
    maxChunks: num(env, "OMEGA_ORG_CONTEXT_MAX_CHUNKS", 24),
    compactionKeepRecent: num(env, "OMEGA_ORG_CONTEXT_COMPACT_KEEP_RECENT", 10),
    stuckRepeats: num(env, "OMEGA_ORG_CONTEXT_STUCK_REPEATS", 4),
    stallTurns: num(env, "OMEGA_ORG_CONTEXT_STALL_TURNS", 12),
    maxFreshStarts: num(env, "OMEGA_ORG_CONTEXT_MAX_FRESH_STARTS", 2, { allowZero: true }),
    summaryMaxChars: num(env, "OMEGA_ORG_CONTEXT_SUMMARY_MAX_CHARS", 6000),
    summarizeInputMaxChars: num(env, "OMEGA_ORG_CONTEXT_SUMMARIZE_INPUT_MAX_CHARS", 240000),
    // Under a live 429 storm a ~85k-char summary call can exceed 90s (observed 2026-07-04). The
    // member wall is 90min-6h, so a generous 180s is negligible cost and keeps compaction alive.
    summarizerTimeoutMs: num(env, "OMEGA_ORG_CONTEXT_SUMMARIZER_TIMEOUT_MS", 180000),
    // Consecutive-failure budget before the summarizer self-disables for the rest of the run
    // (0 = summarizer off from the start). Timeout/empty bursts during a 429 storm should not
    // permanently strip compaction from an otherwise-healthy long member run.
    summarizerFailBudget: num(env, "OMEGA_ORG_CONTEXT_SUMMARIZER_FAIL_BUDGET", 6, { allowZero: true }),
    // ANTI-THRASH cooldown: at most one PAID summary per window per run (0 = no cooldown).
    // Live 2026-07-04 ledger showed one member paying 38 summaries in 3.9h (median gap 108s)
    // because the monitor re-trips at 0.7 with no hysteresis; a cooldown skip returns "" (no
    // rewrite, no model call, NOT counted as a failure) so compaction just waits.
    compactCooldownMs: num(env, "OMEGA_ORG_CONTEXT_COMPACT_COOLDOWN_MS", 240000, { allowZero: true }),
    // Verbatim task-recap budget prepended to every summary (0 = disable the recap).
    taskRecapMaxChars: num(env, "OMEGA_ORG_CONTEXT_TASK_RECAP_MAX_CHARS", 6000, { allowZero: true }),
    // L2 GOAL STACK (DynamicContextLayer Stage 2): per-run subgoal stack + the reserved
    // omega_subgoal tool + the [GOAL STACK] block in every assembled turn. Default-ON with a
    // kill switch (same shipping discipline as the manager itself); requires a dist that
    // exports GoalStack (feature-detected in the factory — older dist degrades to no stack).
    goalStack: (() => { const raw = env && env.OMEGA_ORG_CONTEXT_GOAL_STACK; if (raw == null || raw === "") return true; return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase()); })(),
    // ADMISSION GATE (DynamicContextLayer Stage 2.5): pointer-vs-full admission of large tool
    // results at ingest — the membership control the 07-04 ledger demanded (2492 cooldown skips
    // vs 212 compactions = thrashing; members regenerate ~100k chars BETWEEN compactions, so no
    // cadence tuning stabilizes it). Default-ON with a kill switch; requires a dist exporting
    // ContextAdmissionGate (feature-detected — older dist degrades to no gating).
    admission: (() => { const raw = env && env.OMEGA_ORG_CONTEXT_ADMISSION; if (raw == null || raw === "") return true; return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase()); })(),
    // Fleet threshold is 8k (conservative vs the core's 6k default): SWE tool results routinely
    // carry decisive tracebacks in the 6-8k band; only genuinely bulky dumps get pointered.
    admitFullMaxChars: num(env, "OMEGA_ORG_CONTEXT_ADMIT_FULL_MAX_CHARS", 8000, { allowZero: true }),
    admitHeadChars: num(env, "OMEGA_ORG_CONTEXT_ADMIT_HEAD_CHARS", 2000),
    admitTailChars: num(env, "OMEGA_ORG_CONTEXT_ADMIT_TAIL_CHARS", 800, { allowZero: true }),
    admitPromoteRefs: num(env, "OMEGA_ORG_CONTEXT_ADMIT_PROMOTE_REFS", 2),
    // Runtime recall (DynamicContextLayer Stage 3): load-on-demand L4/L5 memory retrieval.
    // Default-ON when the caller supplies a recall bridge; kill switch keeps the manager
    // usable for ablations and for lanes where memory transfer must be disabled.
    runtimeRecall: (() => { const raw = env && env.OMEGA_ORG_CONTEXT_RUNTIME_RECALL; if (raw == null || raw === "") return true; return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase()); })(),
  };
}

// The summary REPLACES the raw older turns in the member's working memory — whatever it drops is
// gone (the member can still re-run tools). So the directive is preservation-first: exact paths,
// symbols, error lines, test names, attempt→result pairs, and dead ends. Generic across swe/tb2/
// gaia/finance — the load-bearing slices of any tool-loop transcript are the same shape.
export function buildMemberContextSummaryPrompt({ transcript, maxChars = 6000, benchmark = "", goal = "" } = {}) {
  return [
    "You are compressing the OLDER turns of a working agent's transcript into a PROGRESS SUMMARY.",
    "The agent will rely on this summary INSTEAD of the raw turns for the rest of its task" + (benchmark ? " (benchmark: " + benchmark + ")" : "") + ".",
    ...(goal ? ["THE AGENT'S TASK (rank what matters by relevance to it):", String(goal).slice(0, 4000), ""] : []),
    "Anything you do not preserve is gone from its working memory, so preserve — verbatim where short:",
    "- Every attempt in order and its RESULT (patch applied? tests passed/failed? the exact error/assertion lines).",
    "- Exact file paths, function/class/symbol names, and line numbers discovered or edited.",
    "- Exact failing-test names and the decisive traceback lines.",
    "- The CURRENT BEST candidate state: which patch/diff/answer was queued or verified, and what still fails.",
    "- Environment facts learned (how to build, how to run the tests, quirks, working directories).",
    "- DEAD ENDS: approaches proven not to work and why, so they are not retried.",
    "If the transcript begins with a previous [PROGRESS SUMMARY], MERGE it: carry its facts forward unless newer turns contradict them — do not drop them just because they are already summarized.",
    "Omit pleasantries, full file dumps (keep only load-bearing lines), and repeated identical outputs (state the repeat count instead).",
    "Output plain text, densest-first bullets, under " + maxChars + " characters. No preamble.",
    "",
    "TRANSCRIPT (oldest first):",
    transcript,
  ].join("\n");
}

// Bound the elided block fed to the summarizer: keep the head (early discoveries: repro steps,
// environment facts) and the tail (latest attempts) around an elision marker.
export function boundSummarizerInput(transcript, maxChars) {
  const t = String(transcript || "");
  if (t.length <= maxChars) return t;
  const head = Math.floor(maxChars * 0.3);
  const tail = maxChars - head;
  return t.slice(0, head) + "\n[... " + (t.length - maxChars) + " chars elided ...]\n" + t.slice(-tail);
}

/**
 * Build a per-run context manager for one member runAgent call, or null when disabled.
 * MUST be constructed fresh per run — freshStartsUsed is per-run state on the instance.
 *
 * @param core        the imported @omega/core dist module (needs RuntimeContextManager).
 * @param provider    the fleet model provider ({generate}); used only for compaction summaries.
 * @param benchmark   task benchmark (labels + prompt hint).
 * @param taskId/member  labels for logs + the context-events ledger.
 * @param ledgerFile  optional JSONL path; one append per summarizer call (fail-soft).
 */
export function createMemberContextManager({ core, provider, benchmark = "", taskId = "", member = "", env = process.env, ledgerFile = "", signal = null, recall = null, clock = null, log = (s) => { try { console.log(s); } catch {} } } = {}) {
  const policy = memberContextPolicy(env);
  if (!policy.enabled) return null;
  const RuntimeContextManager = core && core.RuntimeContextManager;
  if (typeof RuntimeContextManager !== "function") return null; // older dist without the organ — behave as if disabled
  if (!provider || typeof provider.generate !== "function") return null;

  const ledgerRow = (kind, extra) => {
    if (!ledgerFile) return;
    try { appendFileSync(ledgerFile, JSON.stringify({ protocol: "omega-member-context-event/v0", ts: new Date().toISOString(), kind, benchmark, task: taskId, member, ...extra }) + "\n"); } catch {}
  };
  // now() is injectable so the cooldown is testable without a real clock (avoids Date.now in tests).
  const now = typeof clock === "function" ? clock : () => Date.now();

  // Verbatim task recap prepended to the FIRST line of every summary. Because the core pins the
  // summary as a non-evictable user message right after the anchor, leading the summary with the
  // task statement makes the task survive EVERY compaction generation — the fix for the observed
  // "member loses its own task prompt after the first compaction" failure.
  const taskRecapBlock = (goal) => {
    const g = String(goal || "").trim();
    if (!g || policy.taskRecapMaxChars <= 0) return "";
    const recap = g.length > policy.taskRecapMaxChars ? g.slice(0, policy.taskRecapMaxChars) + "\n[... task text truncated ...]" : g;
    return "[TASK — verbatim, do not drop]\n" + recap + "\n\n";
  };

  const instrumentGoalStackTelemetry = (stack) => {
    if (!stack || stack.__omegaGoalStackTelemetry) return stack;
    const emit = (action, input, result) => {
      const frame = result && typeof result === "object" ? result : null;
      ledgerRow("goal_stack", {
        action,
        ok: Boolean(result),
        turn: input && typeof input.turn === "number" ? input.turn : -1,
        depth: typeof stack.depth === "function" ? stack.depth() : null,
        ...(frame && frame.id !== undefined ? { frameId: frame.id } : {}),
        ...(frame && frame.status !== undefined ? { status: frame.status } : {}),
        ...(frame && frame.openedTurn !== undefined ? { openedTurn: frame.openedTurn } : {}),
        ...(frame && frame.lastProgressTurn !== undefined ? { lastProgressTurn: frame.lastProgressTurn } : {}),
        ...(input && input.id !== undefined ? { requestedId: String(input.id).slice(0, 80) } : {}),
        ...(input && input.status !== undefined ? { requestedStatus: String(input.status).slice(0, 40) } : {}),
        ...(input && input.goal !== undefined ? { goalChars: String(input.goal).length } : {}),
        ...(input && input.note !== undefined ? { noteChars: String(input.note).length } : {}),
      });
    };
    const wrapFrameMethod = (name) => {
      if (typeof stack[name] !== "function") return;
      const base = stack[name].bind(stack);
      stack[name] = (input = {}) => {
        const result = base(input);
        try { emit(name, input, result); } catch {}
        return result;
      };
    };
    for (const name of ["push", "pop", "noteProgress"]) wrapFrameMethod(name);
    if (typeof stack.abandonAll === "function") {
      const baseAbandonAll = stack.abandonAll.bind(stack);
      stack.abandonAll = (input = {}) => {
        const closed = baseAbandonAll(input);
        ledgerRow("goal_stack", {
          action: "abandonAll",
          ok: closed > 0,
          turn: input && typeof input.turn === "number" ? input.turn : -1,
          depth: typeof stack.depth === "function" ? stack.depth() : null,
          closed,
          ...(input && input.note !== undefined ? { noteChars: String(input.note).length } : {}),
        });
        return closed;
      };
    }
    Object.defineProperty(stack, "__omegaGoalStackTelemetry", { value: true, enumerable: false });
    return stack;
  };

  let summarizerFailures = 0;
  let lastCompactAt = -Infinity;
  // Set true when a summary is PAID inside the current reviewTurn call, so the reviewTurn
  // wrapper below can correlate "paid" with "adopted" (the summarizer runs synchronously
  // inside core reviewTurn → buildCompactedMessages; there is no cross-turn overlap).
  let paidThisReview = false;
  const transcriptSummarizer = async ({ goal, transcript }) => {
    // Run already tearing down (wall/kill latched): no paid call, no failure count — abort ≠ failure.
    if (signal && signal.aborted) { ledgerRow("compact_aborted", { reason: "run signal already aborted" }); return ""; }
    if (summarizerFailures >= policy.summarizerFailBudget) return ""; // self-disabled for this run; "" ⇒ no compaction, never blunt truncation
    // ANTI-THRASH cooldown: skip a PAID summary if we compacted within the window. Returns "" so the
    // core leaves the transcript untouched (never blunt truncation) and does NOT count as a failure.
    const t0 = now();
    if (policy.compactCooldownMs > 0 && t0 - lastCompactAt < policy.compactCooldownMs) {
      ledgerRow("compact_cooldown_skip", { sinceLastMs: t0 - lastCompactAt });
      return "";
    }
    const bounded = boundSummarizerInput(transcript, policy.summarizeInputMaxChars);
    const prompt = buildMemberContextSummaryPrompt({ transcript: bounded, maxChars: policy.summaryMaxChars, benchmark, goal });
    // Abort the in-flight generate when either the timeout fires OR the member run is aborted
    // (member wall). Without this, a timed-out/abandoned summary keeps holding a provider budget
    // slot during a 429 storm and starves the member's own turn calls.
    const ac = new AbortController();
    if (signal) { if (signal.aborted) ac.abort(); else try { signal.addEventListener("abort", () => ac.abort(), { once: true }); } catch {} }
    let timer = null;
    try {
      const req = provider.generate({ messages: [{ role: "user", content: prompt }], signal: ac.signal });
      if (req && typeof req.catch === "function") req.catch(() => {});
      const out = await Promise.race([
        req,
        // NOT unref'd: the timer is always cleared in finally (can't leak), and it must keep the
        // event loop alive so the timeout can actually fire while the generate is pending.
        new Promise((_, rej) => { timer = setTimeout(() => { try { ac.abort(); } catch {} rej(new Error("summarizer timeout " + policy.summarizerTimeoutMs + "ms")); }, policy.summarizerTimeoutMs); }),
      ]);
      const body = String((out && out.content) || "").trim().slice(0, policy.summaryMaxChars + 2000);
      if (!body) throw new Error("empty summary");
      const summary = taskRecapBlock(goal) + body;
      summarizerFailures = 0;
      lastCompactAt = now();
      paidThisReview = true;
      log("[member-context] summary generated " + benchmark + "/" + taskId + " member=" + member + " in=" + transcript.length + "ch out=" + summary.length + "ch (adoption decided by core)");
      ledgerRow("compact_summary", { inChars: transcript.length, outChars: summary.length });
      return summary;
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 120);
      // ABORT ≠ FAILURE: an abort on the RUN's signal means the member is tearing down (wall/kill),
      // not that the provider is broken — the only thing summarizerFailBudget exists to detect.
      // Post-abort turns short-circuit here every reviewTurn (the aborted latch re-fires instantly,
      // and lastCompactAt never advances, so the cooldown can't throttle it): live ledger showed
      // 6 fake "failures" in ~48s tripping self-disable. Count only genuine provider failures.
      // Distinguish via the EXTERNAL run signal: our own timeout also aborts `ac`, but the run
      // signal stays clean — timeouts must still count toward the fail budget.
      const wasAborted = Boolean(signal && signal.aborted);
      if (wasAborted) {
        ledgerRow("compact_aborted", { reason: msg });
        return ""; // run is winding down; not a summarizer-health signal
      }
      summarizerFailures += 1;
      log("[member-context] summarizer failed (" + summarizerFailures + "/" + policy.summarizerFailBudget + ") " + benchmark + "/" + taskId + ": " + msg);
      ledgerRow("compact_summary_failed", { failures: summarizerFailures, reason: msg });
      return ""; // core degrades to no-compaction this turn
    } finally {
      if (timer) clearTimeout(timer); // clear the loser's timer on the success path
      try { ac.abort(); } catch {} // release the losing generate() if the timer won
    }
  };

  // L2 goal stack — one per run (frame ids are per-instance). Feature-detected so an older
  // dist without GoalStack simply gets no stack (option undefined ⇒ core ignores it).
  const GoalStack = core && core.GoalStack;
  const goalStack = policy.goalStack && typeof GoalStack === "function"
    ? instrumentGoalStackTelemetry(new GoalStack())
    : null;

  // Stage-2.5 admission gate — one per run (pointer ids are per-instance). Feature-detected so an
  // older dist without ContextAdmissionGate simply gets no gating. Every gate event lands in the
  // same ledger as the compaction rows, so the ablation (skip:compact ratio + prompt p90 before/
  // after arming) reads from one file.
  const ContextAdmissionGate = core && core.ContextAdmissionGate;
  const admissionGate =
    policy.admission && typeof ContextAdmissionGate === "function"
      ? new ContextAdmissionGate({
          admitFullMaxChars: policy.admitFullMaxChars,
          headChars: policy.admitHeadChars,
          tailChars: policy.admitTailChars,
          promoteAtRefs: policy.admitPromoteRefs,
          onEvent: (e) => {
            try {
              ledgerRow(e.kind, {
                ...(e.id !== undefined ? { id: e.id } : {}),
                ...(e.tool !== undefined ? { tool: e.tool } : {}),
                ...(e.rawChars !== undefined ? { rawChars: e.rawChars } : {}),
                ...(e.admittedChars !== undefined ? { admittedChars: e.admittedChars } : {}),
              });
            } catch {}
          },
        })
      : null;

  const manager = new RuntimeContextManager({
    thresholds: {
      compactAtTokenFraction: 0.7,
      // Inert TODAY (the runtime never supplies episodicPressure). Kept as a large sentinel — NOT a
      // fraction — so if the core ever starts forwarding an episodic-pressure COUNT, this does not
      // trip "consolidate" every turn (the field is a count; the CLI uses 1e6 for the same "off").
      consolidateAtEpisodicPressure: 1000000,
      stuckRepeatCount: policy.stuckRepeats,
      stallTurns: policy.stallTurns,
      maxFreshStarts: policy.maxFreshStarts,
      escalateRotSeverity: "halt_needs_review", // only signals that already halt the run; advisory rot never fresh-starts
      // lowConfidence intentionally ABSENT: rule 5 (FOK escalation) stays off — no recall is wired
      // in the fleet, so recallCoverage=0 would otherwise read as "doesn't know" every turn.
    },
    windowMax: policy.windowMaxTokens,
    engageMinTokens: policy.engageMinTokens,
    keepRecent: policy.keepRecent,
    maxChunks: policy.maxChunks,
    compactionKeepRecent: policy.compactionKeepRecent,
    transcriptSummarizer,
    ...(policy.runtimeRecall && typeof recall === "function" ? { recall } : {}),
    ...(goalStack ? { goalStack } : {}),
    ...(admissionGate ? { admissionGate } : {}),
  });

  // Mirror core context traces into the RSI ledger where benchmark/task/member labels exist.
  // This makes recall/eviction health auditable without scraping the console trace stream.
  if (typeof manager.assemble === "function") {
    const baseAssemble = manager.assemble.bind(manager);
    manager.assemble = async (input) => {
      const result = await baseAssemble(input);
      try {
        ledgerRow("context_assembled", {
          turn: input && typeof input.turn === "number" ? input.turn : -1,
          estTokens: result && typeof result.estTokens === "number" ? result.estTokens : null,
          evicted: result && typeof result.evictedCount === "number" ? result.evictedCount : null,
          recalled: result && Array.isArray(result.recalled) ? result.recalled.length : 0,
          engaged: result && result.engaged === false ? false : true,
        });
      } catch {}
      return result;
    };
  }

  // LEDGER HONESTY: adoption is decided INSIDE core reviewTurn (token-shrink check), after the
  // summarizer already paid. Wrap reviewTurn to correlate: compact_adopted when the core returns
  // a rewritten transcript, compact_rejected when a summary was paid this call but not adopted.
  // Fail-soft (ledger errors never affect the run) and inert when the dist has no reviewTurn.
  if (typeof manager.reviewTurn === "function") {
    const baseReviewTurn = manager.reviewTurn.bind(manager);
    manager.reviewTurn = async (input) => {
      paidThisReview = false;
      const result = await baseReviewTurn(input);
      try {
        const turn = input && typeof input.turn === "number" ? input.turn : -1;
        ledgerRow("context_reviewed", {
          turn,
          action: result && result.decision ? result.decision.action : "unknown",
          reason: result && result.decision ? String(result.decision.reason || "").slice(0, 160) : "",
          fok: result && typeof result.fok === "number" ? result.fok : null,
          freshStartsUsed: result && typeof result.freshStartsUsed === "number" ? result.freshStartsUsed : null,
        });
        if (result && result.compactedMessages !== undefined) {
          ledgerRow("compact_adopted", { turn, messagesAfter: result.compactedMessages.length });
        } else if (paidThisReview) {
          ledgerRow("compact_rejected", { turn, reason: "core-did-not-adopt (no-shrink or partition no-op)" });
        }
      } catch {}
      return result;
    };
  }
  return manager;
}

export function runMemberContextManagerSelftest() {
  let pass = 0, fail = 0; const lines = [];
  const ok = (name, cond) => { if (cond) { pass++; lines.push("  ✓ " + name); } else { fail++; lines.push("  ✗ " + name); } };

  // policy: defaults + env override + kill switch
  const d = memberContextPolicy({});
  ok("default enabled", d.enabled === true);
  ok("default window 1M", d.windowMaxTokens === 1000000);
  ok("default engage gate 128k for useful long-context shaping", d.engageMinTokens === 128000);
  ok("gate below compaction trip", d.engageMinTokens < d.windowMaxTokens * 0.7);
  ok("default summarizer timeout 180s", d.summarizerTimeoutMs === 180000);
  ok("default fail budget 6", d.summarizerFailBudget === 6);
  ok("default compact cooldown 240s", d.compactCooldownMs === 240000);
  ok("default task recap budget 6000", d.taskRecapMaxChars === 6000);
  ok("env override window", memberContextPolicy({ OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS: "48000" }).windowMaxTokens === 48000);
  // On small explicit windows, engage still TRACKS the window and stays below compaction.
  ok("engage default derives from small window", memberContextPolicy({ OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS: "48000" }).engageMinTokens === Math.floor(48000 * 0.65));
  ok("engage still below trip under override", (m => m.engageMinTokens < m.windowMaxTokens * 0.7)(memberContextPolicy({ OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS: "48000" })));
  // explicit-0 knobs are honored (0 = off/always), structural knobs still reject 0
  ok("engage=0 honored (always engage)", memberContextPolicy({ OMEGA_ORG_CONTEXT_ENGAGE_MIN_TOKENS: "0" }).engageMinTokens === 0);
  ok("maxFreshStarts=0 honored", memberContextPolicy({ OMEGA_ORG_CONTEXT_MAX_FRESH_STARTS: "0" }).maxFreshStarts === 0);
  ok("failBudget=0 honored", memberContextPolicy({ OMEGA_ORG_CONTEXT_SUMMARIZER_FAIL_BUDGET: "0" }).summarizerFailBudget === 0);
  ok("cooldown=0 honored", memberContextPolicy({ OMEGA_ORG_CONTEXT_COMPACT_COOLDOWN_MS: "0" }).compactCooldownMs === 0);
  ok("window rejects 0 (structural)", memberContextPolicy({ OMEGA_ORG_CONTEXT_WINDOW_MAX_TOKENS: "0" }).windowMaxTokens === 1000000);
  ok("kill switch 0", memberContextPolicy({ OMEGA_ORG_CONTEXT_MANAGER: "0" }).enabled === false);
  ok("kill switch off", memberContextPolicy({ OMEGA_ORG_CONTEXT_MANAGER: "off" }).enabled === false);
  ok("bad env falls back", memberContextPolicy({ OMEGA_ORG_CONTEXT_STALL_TURNS: "-3" }).stallTurns === 12);
  ok("goal stack default ON", memberContextPolicy({}).goalStack === true);
  ok("goal stack kill switch", memberContextPolicy({ OMEGA_ORG_CONTEXT_GOAL_STACK: "0" }).goalStack === false);
  ok("admission default ON", memberContextPolicy({}).admission === true);
  ok("admission kill switch", memberContextPolicy({ OMEGA_ORG_CONTEXT_ADMISSION: "0" }).admission === false);
  ok("admission threshold default 8000 (fleet-conservative)", memberContextPolicy({}).admitFullMaxChars === 8000);
  ok("admission threshold=0 honored (pointer everything)", memberContextPolicy({ OMEGA_ORG_CONTEXT_ADMIT_FULL_MAX_CHARS: "0" }).admitFullMaxChars === 0);
  ok("admission head/tail defaults", (m => m.admitHeadChars === 2000 && m.admitTailChars === 800)(memberContextPolicy({})));
  ok("runtime recall default ON", memberContextPolicy({}).runtimeRecall === true);
  ok("runtime recall kill switch", memberContextPolicy({ OMEGA_ORG_CONTEXT_RUNTIME_RECALL: "0" }).runtimeRecall === false);

  // summary prompt carries the preservation directives (the anti-lossy contract)
  const p = buildMemberContextSummaryPrompt({ transcript: "T", maxChars: 5000, benchmark: "swe" });
  ok("prompt preserves error lines", p.includes("exact error/assertion lines"));
  ok("prompt preserves paths+symbols", p.includes("file paths") && p.includes("symbol names"));
  ok("prompt preserves dead ends", p.includes("DEAD ENDS"));
  ok("prompt preserves candidate state", p.includes("CURRENT BEST candidate"));
  ok("prompt carries char budget", p.includes("under 5000 characters"));
  ok("prompt merges a prior summary", p.includes("MERGE"));
  const pg = buildMemberContextSummaryPrompt({ transcript: "T", maxChars: 5000, benchmark: "swe", goal: "FIX_THE_WIDGET_BUG" });
  ok("prompt carries the goal when given", pg.includes("FIX_THE_WIDGET_BUG") && pg.includes("THE AGENT'S TASK"));
  ok("prompt omits goal block when absent", !p.includes("THE AGENT'S TASK"));

  // input bounding keeps head + tail around an elision marker
  const big = "H".repeat(500) + "M".repeat(2000) + "T".repeat(500);
  const bounded = boundSummarizerInput(big, 1000);
  ok("bounded within budget (+marker)", bounded.length < 1100);
  ok("bounded keeps head", bounded.startsWith("HHH"));
  ok("bounded keeps tail", bounded.endsWith("TTT"));
  ok("bounded marks elision", bounded.includes("chars elided"));
  ok("small input untouched", boundSummarizerInput("abc", 1000) === "abc");

  // factory: disabled / missing organ / missing provider ⇒ null (call sites spread {})
  const StubRCM = class { constructor(o) { this.options = o; } };
  ok("factory null when disabled", createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: async () => ({}) }, env: { OMEGA_ORG_CONTEXT_MANAGER: "0" } }) === null);
  ok("factory null on old dist", createMemberContextManager({ core: {}, provider: { generate: async () => ({}) }, env: {} }) === null);
  ok("factory null without provider", createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: null, env: {} }) === null);

  // factory: constructed with the calibrated options
  const built = createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: async () => ({ content: "S" }) }, benchmark: "swe", env: {}, log: () => {} });
  ok("factory builds manager", built instanceof StubRCM);
  ok("windowMax threaded", built.options.windowMax === 1000000);
  ok("engage gate threaded", built.options.engageMinTokens === 128000);
  ok("compact fraction 0.7", built.options.thresholds.compactAtTokenFraction === 0.7);
  ok("rule5 lowConfidence absent", !("lowConfidence" in built.options.thresholds));
  ok("consolidate sentinel is a large count, not a fraction", built.options.thresholds.consolidateAtEpisodicPressure >= 1000);
  ok("summarizer attached", typeof built.options.transcriptSummarizer === "function");
  ok("no goalStack option on old dist (no core.GoalStack export)", !("goalStack" in built.options));
  const builtWithRecall = createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: async () => ({ content: "S" }) }, env: {}, recall: () => ["remembered"], log: () => {} });
  ok("runtime recall threaded when supplied", typeof builtWithRecall.options.recall === "function" && builtWithRecall.options.recall("q", 4)[0] === "remembered");
  const builtRecallKilled = createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: async () => ({ content: "S" }) }, env: { OMEGA_ORG_CONTEXT_RUNTIME_RECALL: "0" }, recall: () => ["remembered"], log: () => {} });
  ok("runtime recall kill switch omits recall", !("recall" in builtRecallKilled.options));
  // Feature-detected goal stack: injected when the dist exports GoalStack, honored by the kill switch.
  const StubGoalStack = class { render() { return ""; } depth() { return 0; } };
  const builtWithGS = createMemberContextManager({ core: { RuntimeContextManager: StubRCM, GoalStack: StubGoalStack }, provider: { generate: async () => ({ content: "S" }) }, env: {}, log: () => {} });
  ok("goalStack injected when dist exports it", builtWithGS.options.goalStack instanceof StubGoalStack);
  const builtGSKilled = createMemberContextManager({ core: { RuntimeContextManager: StubRCM, GoalStack: StubGoalStack }, provider: { generate: async () => ({ content: "S" }) }, env: { OMEGA_ORG_CONTEXT_GOAL_STACK: "0" }, log: () => {} });
  ok("goalStack kill switch omits it", !("goalStack" in builtGSKilled.options));
  // Feature-detected Stage-2.5 admission gate: injected with the fleet policy knobs when the dist
  // exports ContextAdmissionGate; kill switch omits it; old dist degrades to no gating.
  const gateEvents = [];
  const StubGate = class { constructor(o) { this.opts = o; } };
  ok("no admissionGate option on old dist", !("admissionGate" in built.options));
  const builtWithGate = createMemberContextManager({ core: { RuntimeContextManager: StubRCM, ContextAdmissionGate: StubGate }, provider: { generate: async () => ({ content: "S" }) }, env: {}, log: () => {} });
  ok("admissionGate injected when dist exports it", builtWithGate.options.admissionGate instanceof StubGate);
  ok("gate carries fleet knobs (8000/2000/800/2)", (g => g.admitFullMaxChars === 8000 && g.headChars === 2000 && g.tailChars === 800 && g.promoteAtRefs === 2)(builtWithGate.options.admissionGate.opts));
  ok("gate has a ledger onEvent hook", typeof builtWithGate.options.admissionGate.opts.onEvent === "function");
  // The onEvent hook is fail-soft and forwards the event fields as a ledger row (no ledgerFile
  // here, so it must simply not throw).
  builtWithGate.options.admissionGate.opts.onEvent({ kind: "admission_pointer", id: "x1", tool: "t", rawChars: 9, admittedChars: 5 });
  ok("gate onEvent fail-soft without ledger", true);
  gateEvents.length = 0;
  const builtGateKilled = createMemberContextManager({ core: { RuntimeContextManager: StubRCM, ContextAdmissionGate: StubGate }, provider: { generate: async () => ({ content: "S" }) }, env: { OMEGA_ORG_CONTEXT_ADMISSION: "0" }, log: () => {} });
  ok("admission kill switch omits the gate", !("admissionGate" in builtGateKilled.options));

  return (async () => {
    // happy path: model text is RETURNED and the verbatim task recap LEADS the summary
    let tick = 0; const fakeClock = () => tick; // injected clock (no Date.now in the test)
    const calls = { n: 0 };
    const good = createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: async () => { calls.n++; return { content: "SUMMARY_BODY" }; } }, env: {}, clock: fakeClock, log: () => {} });
    const out1 = await good.options.transcriptSummarizer({ goal: "MY_TASK_TEXT", transcript: "t" });
    ok("summarizer returns model text", out1.includes("SUMMARY_BODY"));
    ok("summary leads with verbatim task recap", out1.startsWith("[TASK") && out1.includes("MY_TASK_TEXT"));

    // cooldown: a 2nd compaction within the window is SKIPPED (no model call, returns "", not a failure)
    const out2 = await good.options.transcriptSummarizer({ goal: "MY_TASK_TEXT", transcript: "t" });
    ok("cooldown skips within window (no model call)", out2 === "" && calls.n === 1);
    tick += 240001; // advance past the 240s cooldown
    const out3 = await good.options.transcriptSummarizer({ goal: "MY_TASK_TEXT", transcript: "t" });
    ok("compaction resumes after cooldown", out3.includes("SUMMARY_BODY") && calls.n === 2);

    // self-disable after summarizerFailBudget consecutive failures
    const calls2 = { n: 0 };
    const bad = createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: async () => { calls2.n++; throw new Error("quota"); } }, env: { OMEGA_ORG_CONTEXT_COMPACT_COOLDOWN_MS: "0" }, log: () => {} });
    for (let i = 0; i < 9; i++) await bad.options.transcriptSummarizer({ goal: "g", transcript: "t" });
    ok("summarizer fail-soft returns empty", (await bad.options.transcriptSummarizer({ goal: "g", transcript: "t" })) === "");
    ok("summarizer self-disables after fail budget (6)", calls2.n === 6);

    // fail budget env-tunable
    const c3 = { n: 0 };
    const bad3 = createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: async () => { c3.n++; throw new Error("quota"); } }, env: { OMEGA_ORG_CONTEXT_SUMMARIZER_FAIL_BUDGET: "3", OMEGA_ORG_CONTEXT_COMPACT_COOLDOWN_MS: "0" }, log: () => {} });
    for (let i = 0; i < 6; i++) await bad3.options.transcriptSummarizer({ goal: "g", transcript: "t" });
    ok("fail budget env-tunable (3)", c3.n === 3);

    // timeout ABORTS the in-flight generate (signal propagated); slow provider still self-disables via budget
    let aborted = false;
    const slow = createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: ({ signal }) => new Promise((res, rej) => { if (signal) signal.addEventListener("abort", () => { aborted = true; rej(new Error("aborted")); }); }) }, env: { OMEGA_ORG_CONTEXT_SUMMARIZER_TIMEOUT_MS: "20", OMEGA_ORG_CONTEXT_COMPACT_COOLDOWN_MS: "0" }, log: () => {} });
    const outSlow = await slow.options.transcriptSummarizer({ goal: "g", transcript: "t" });
    ok("timeout returns empty (no rewrite)", outSlow === "");
    ok("timeout aborted the in-flight generate", aborted === true);

    // ABORT ≠ FAILURE: a run-signal abort (member wall / teardown) must NOT count toward the
    // fail budget or self-disable — post-abort turns short-circuit instantly (cooldown can't
    // throttle them: lastCompactAt never advances) and live showed 6 fake failures in ~48s.
    const { mkdtempSync: mkA, readFileSync: readA, rmSync: rmA } = await import("node:fs");
    const { tmpdir: tmpA } = await import("node:os");
    const { join: joinA } = await import("node:path");
    const abortDir = mkA(joinA(tmpA(), "mcm-abort-"));
    const abortLedger = joinA(abortDir, "events.jsonl");
    const runAc = new AbortController(); runAc.abort();
    const cAb = { n: 0 };
    const abortedMgr = createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: async ({ signal: s }) => { cAb.n++; if (s && s.aborted) throw new Error("This operation was aborted"); return { content: "S" }; } }, env: { OMEGA_ORG_CONTEXT_COMPACT_COOLDOWN_MS: "0" }, signal: runAc.signal, ledgerFile: abortLedger, log: () => {} });
    for (let i = 0; i < 10; i++) ok("aborted run returns empty (turn " + i + ")", (await abortedMgr.options.transcriptSummarizer({ goal: "g", transcript: "t" })) === "");
    ok("already-aborted run never pays a provider call", cAb.n === 0);
    const abortRows = readA(abortLedger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    ok("abort emits compact_aborted rows, not compact_summary_failed", abortRows.filter((r) => r.kind === "compact_aborted").length === 10 && !abortRows.some((r) => r.kind === "compact_summary_failed"));
    // mid-flight abort (signal fires DURING the paid call) also classifies as abort, not failure
    const midAc = new AbortController();
    const midMgr = createMemberContextManager({ core: { RuntimeContextManager: StubRCM }, provider: { generate: ({ signal: s }) => new Promise((_, rej) => { if (s) s.addEventListener("abort", () => rej(new Error("This operation was aborted")), { once: true }); setTimeout(() => midAc.abort(), 5); }) }, env: { OMEGA_ORG_CONTEXT_COMPACT_COOLDOWN_MS: "0" }, signal: midAc.signal, ledgerFile: abortLedger, log: () => {} });
    ok("mid-flight abort returns empty", (await midMgr.options.transcriptSummarizer({ goal: "g", transcript: "t" })) === "");
    const midRows = readA(abortLedger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    ok("mid-flight abort logged as compact_aborted, no failure row", midRows.filter((r) => r.kind === "compact_aborted").length === 11 && !midRows.some((r) => r.kind === "compact_summary_failed"));
    try { rmA(abortDir, { recursive: true, force: true }); } catch {}

    // LEDGER HONESTY: compact_adopted fires only when core reviewTurn returns a rewritten
    // transcript; a paid summary the core does NOT adopt emits compact_rejected. compact_summary
    // stays "generated (paid)" — the 226-generated vs 157-adopted divergence must be visible.
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const ledgerDir = mkdtempSync(join(tmpdir(), "mcm-ledger-"));
    const ledgerPath = join(ledgerDir, "events.jsonl");
    // Core stand-ins: one adopts the summarizer's rewrite, one pays for it but does not adopt.
    class AdoptingRCM { constructor(o) { this.options = o; } async reviewTurn() { const s = await this.options.transcriptSummarizer({ goal: "g", transcript: "t" }); return s ? { decision: { action: "compact" }, compactedMessages: [{ role: "user", content: s }] } : { decision: { action: "continue" } }; } }
    class RejectingRCM { constructor(o) { this.options = o; } async reviewTurn() { await this.options.transcriptSummarizer({ goal: "g", transcript: "t" }); return { decision: { action: "compact" } }; } }
    const adopting = createMemberContextManager({ core: { RuntimeContextManager: AdoptingRCM }, provider: { generate: async () => ({ content: "S" }) }, env: { OMEGA_ORG_CONTEXT_COMPACT_COOLDOWN_MS: "0" }, ledgerFile: ledgerPath, log: () => {} });
    await adopting.reviewTurn({ turn: 3 });
    const rejecting = createMemberContextManager({ core: { RuntimeContextManager: RejectingRCM }, provider: { generate: async () => ({ content: "S" }) }, env: { OMEGA_ORG_CONTEXT_COMPACT_COOLDOWN_MS: "0" }, ledgerFile: ledgerPath, log: () => {} });
    await rejecting.reviewTurn({ turn: 5 });
    class ObservedRCM { constructor(o) { this.options = o; } async assemble() { return { turnMessages: [], estTokens: 123, evictedCount: 2, recalled: ["m"], engaged: true }; } async reviewTurn() { return { decision: { action: "continue", reason: "ok" }, fok: 0.75, freshStartsUsed: 0 }; } }
    const observed = createMemberContextManager({ core: { RuntimeContextManager: ObservedRCM }, provider: { generate: async () => ({ content: "S" }) }, env: {}, ledgerFile: ledgerPath, log: () => {} });
    await observed.assemble({ turn: 7 });
    await observed.reviewTurn({ turn: 8 });
    class TelemetryGoalStack {
      constructor() { this.open = []; this.next = 0; }
      push(input) { this.next += 1; const f = { id: "g" + this.next, goal: input.goal, openedTurn: input.turn, lastProgressTurn: input.turn, status: "open" }; this.open.push(f); return { ...f }; }
      noteProgress(input) { const f = this.open[this.open.length - 1]; if (!f) return undefined; f.lastProgressTurn = input.turn; return { ...f }; }
      pop(input) { const f = this.open.pop(); if (!f) return undefined; f.status = input.status || "done"; f.lastProgressTurn = input.turn; return { ...f }; }
      abandonAll() { const n = this.open.length; this.open.length = 0; return n; }
      depth() { return this.open.length; }
      render() { return ""; }
    }
    const goalObserved = createMemberContextManager({ core: { RuntimeContextManager: StubRCM, GoalStack: TelemetryGoalStack }, provider: { generate: async () => ({ content: "S" }) }, env: {}, ledgerFile: ledgerPath, log: () => {} });
    goalObserved.options.goalStack.push({ goal: "inspect failing verifier", turn: 9 });
    goalObserved.options.goalStack.noteProgress({ turn: 10, note: "localized" });
    goalObserved.options.goalStack.pop({ turn: 11, status: "done" });
    goalObserved.options.goalStack.push({ goal: "abandon stale path", turn: 12 });
    goalObserved.options.goalStack.abandonAll({ turn: 13, note: "fresh start" });
    const ledgerRows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    ok("compact_adopted row on core adoption (turn-correlated)", ledgerRows.some((r) => r.kind === "compact_adopted" && r.turn === 3));
    ok("compact_rejected row when paid but NOT adopted", ledgerRows.some((r) => r.kind === "compact_rejected" && r.turn === 5));
    ok("compact_summary still means generated/paid (2 paid here)", ledgerRows.filter((r) => r.kind === "compact_summary").length === 2);
    ok("no adopted row for the rejecting core", !ledgerRows.some((r) => r.kind === "compact_adopted" && r.turn === 5));
    ok("context_assembled row mirrors recall count", ledgerRows.some((r) => r.kind === "context_assembled" && r.turn === 7 && r.recalled === 1 && r.evicted === 2));
    ok("context_reviewed row mirrors decision", ledgerRows.some((r) => r.kind === "context_reviewed" && r.turn === 8 && r.action === "continue" && r.fok === 0.75));
    ok("goal_stack rows are structured", ledgerRows.filter((r) => r.kind === "goal_stack").map((r) => r.action).join(",") === "push,noteProgress,pop,push,abandonAll");
    ok("goal_stack rows carry depth and frame ids", ledgerRows.some((r) => r.kind === "goal_stack" && r.action === "push" && r.frameId === "g1" && r.depth === 1));
    try { rmSync(ledgerDir, { recursive: true, force: true }); } catch {}

    console.log("[member-context-manager-selftest] " + pass + " pass / " + fail + " fail");
    console.log(lines.join("\n"));
    return fail === 0;
  })();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  runMemberContextManagerSelftest().then((okAll) => { process.exitCode = okAll ? 0 : 1; });
}
