/**
 * runtime-foraging — the EPISTEMIC FORAGING organ: decide WHEN the agent lacks the information it
 * needs, go ACQUIRE it (web search), rank by information scent, and hand back the findings.
 *
 * This is the external complement to the curiosity organ (internal exploration). It composes pieces
 * Omega already has rather than inventing machinery:
 *   - the GAP TRIGGER is feeling-of-knowing (metacognition) — forage only when confidence is low
 *     (FLARE / Self-RAG / SeaKR: retrieve exactly when the model is uncertain, not every turn);
 *   - the FORAGE ACTION is web_search (web-research.ts);
 *   - the INFORMATION SCENT + DIET is the relevance-judge port — score each result against the goal,
 *     drop low-scent "reject" results, keep the highest-scent ones (Pirolli & Card, Information
 *     Foraging Theory: follow scent across patches, choose an information diet).
 *
 * Pure orchestration + fail-soft: a search/judge error degrades to "did not forage", never a throw.
 * DEFAULT-OFF: the organ requires an injected WebSearchPort; absent one, callers simply do not build
 * it. The runtime seam (foraging?) and the code-worker flag are gated the same way the other organs
 * are. NOTE: benchmark task containers are network-isolated; the code-worker runs host-side, so this
 * is a real-world capability whose benchmark-fairness is a separate decision.
 */

import type { MetacognitionPort } from "./metacognition-port.js";
import type { RelevanceJudgePort } from "./relevance-judge-port.js";
import type { WebFetchPort, WebSearchPort, WebSearchResult } from "./web-research.js";

export const OMEGA_RUNTIME_FORAGING_PROTOCOL = "omega-runtime-foraging/v0" as const;

/** Options for `new RuntimeForaging(options)`, the component behind `OmegaRuntimeOptions.foraging`. */
export interface RuntimeForagingOptions {
  /** The web search backend. Required: foraging searches through it. */
  readonly searchPort: WebSearchPort;
  /** Optional deep-read backend for the single highest-scent result. */
  readonly fetchPort?: WebFetchPort;
  /** Information-scent ranking + diet. When absent, results keep backend order at neutral scent. */
  readonly relevanceJudge?: RelevanceJudgePort;
  /**
   * Asks a model how confident the agent is, and uses that instead of the caller's `fok` estimate to
   * decide whether to search. When absent, the input's `fok` is used.
   */
  readonly metacognition?: MetacognitionPort;
  /**
   * Called once for each finding that survives ranking, passing it to the caller-supplied
   * callback. Errors it throws are ignored. When absent, findings are only returned.
   */
  readonly persist?: (finding: ForageFinding) => Promise<void> | void;
  /**
   * Search only when the confidence is below this value, that is, when the agent is clearly unsure.
   *
   * @default 0.4
   */
  readonly forageBelowFok?: number;
  /**
   * The most search results considered per search.
   *
   * @default 5
   */
  readonly maxResults?: number;
  /**
   * The most searches in one run, to cap cost.
   *
   * @default 3
   */
  readonly maxForagesPerRun?: number;
}

/** One turn's request to `RuntimeForaging.forageIfNeeded`. */
export interface ForageInput {
  /** The turn number (1-based). */
  readonly turn: number;
  /** The agent's overall goal — the relevance anchor for scent. */
  readonly goal: string;
  /**
   * The caller's estimate of the agent's confidence, from 0 to 1; lower makes a search more likely. A
   * configured `metacognition` port replaces it.
   */
  readonly fok: number;
  /** The specific thing the agent is unsure about this turn, such as a sub-problem or an error text; it is the search query. */
  readonly query: string;
  /**
   * Signals for the model-backed confidence check, used only with a `metacognition` port: the
   * admitted context, the last action and its outcome.
   */
  readonly metaContext?: {
    readonly admitted: readonly string[];
    readonly lastAction: string;
    readonly lastOutcome?: string;
  };
}

export interface ForageFinding {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  /** Ranked information scent in [0,1] (similarity·info-value·reliability). */
  readonly scent: number;
}

export interface ForageResult {
  /** True when a search was actually performed this turn. */
  readonly researched: boolean;
  /** Human-readable reason (confident-enough / budget / no-query / search-failed / foraged). */
  readonly reason: string;
  /** Scent-ranked findings (highest first), low-scent rejects dropped. */
  readonly findings: readonly ForageFinding[];
  /** A ready-to-inject next-turn hint when researched with findings (else undefined). */
  readonly hint?: string;
  /** Optional deep-read text of the top finding (when a fetchPort is configured). */
  readonly topPageText?: string;
  readonly foragesUsed: number;
}

export class RuntimeForaging {
  readonly protocol = OMEGA_RUNTIME_FORAGING_PROTOCOL;
  private readonly options: RuntimeForagingOptions;
  private _foragesUsed = 0;

  constructor(options: RuntimeForagingOptions) {
    this.options = options;
  }

  get foragesUsed(): number {
    return this._foragesUsed;
  }

  /**
   * Forage IFF the agent is uncertain (fok below threshold) and budget remains. Never throws.
   */
  async forageIfNeeded(input: ForageInput): Promise<ForageResult> {
    const noop = (reason: string): ForageResult => ({
      researched: false,
      reason,
      findings: [],
      foragesUsed: this._foragesUsed
    });

    // 1. GAP TRIGGER — only forage when genuinely low-confidence (don't waste a search when the
    //    agent already knows enough). This is the FLARE/Self-RAG "retrieve-when-uncertain" gate.
    //
    //    DEEP: when a MetacognitionPort is configured, the REAL feeling-of-knowing is derived from
    //    the model's self-assessment (assessConfidence) and overrides the caller's proxy fok — the
    //    runtime no longer substitutes a progress/repetition heuristic. Fail-soft: if the assessment
    //    throws, fall back to the passed proxy rather than skipping the gate. Absent ⇒ proxy fok
    //    is used unchanged (byte-identical default path).
    const fok = await this.deriveFok(input);
    const belowFok = this.options.forageBelowFok ?? 0.4;
    // A confidence that is not a number is unknown, and unknown is uncertain: it reads as 0, so the
    // decision is the explicit one (search once, count it) and never the accident of `NaN >= x`.
    if ((Number.isFinite(fok) ? fok : 0) >= belowFok) {
      return noop(`confident-enough (fok ${fok.toFixed(2)} >= ${belowFok})`);
    }
    // 2. BUDGET.
    const maxForages = this.options.maxForagesPerRun ?? 3;
    if (this._foragesUsed >= maxForages) {
      return noop(`forage budget exhausted (${this._foragesUsed}/${maxForages})`);
    }
    // 3. QUERY — the specific uncertainty, else the goal. No await before the reservation below.
    const query = textStart((input.query.trim().length > 0 ? input.query : input.goal).trim(), 400);
    if (query.length === 0) {
      return noop("no query to forage on");
    }
    // Reserve the slot before the first await: turns that forage at once (parallel sub-agents sharing
    // one organ) must not all pass the check above and then all search. A failed search gives it back.
    this._foragesUsed += 1;
    // 4. FORAGE — search (fail-soft).
    let results: readonly WebSearchResult[];
    try {
      results = await this.options.searchPort.search(query, { count: this.options.maxResults ?? 5 });
    } catch (err) {
      this._foragesUsed -= 1;
      return noop(`search failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (results.length === 0) {
      return { researched: true, reason: "foraged: no results", findings: [], foragesUsed: this._foragesUsed };
    }
    // 5. SCENT + DIET — rank by relevance, drop rejects.
    const findings = await this.scentRank(input.goal, results);
    if (findings.length === 0) {
      return { researched: true, reason: "foraged: all results below scent threshold", findings: [], foragesUsed: this._foragesUsed };
    }
    // 5b. PERSIST — route kept findings to durable memory so research does not vanish with the turn.
    //     Fail-soft: a sink error never aborts the forage. Absent ⇒ no-op (byte-identical).
    await this.persistFindings(findings);
    // 6. Deep-read the highest-scent patch the port can actually reach. A single site that blocks
    //    our request (AccuWeather returns `fetch failed` consistently) used to leave topPageText
    //    undefined and the model saw snippets only — "check current conditions", never the
    //    temperature. Try up to three candidates before giving up.
    let topPageText: string | undefined;
    if (this.options.fetchPort !== undefined) {
      for (const candidate of findings.slice(0, 3)) {
        try {
          const page = await this.options.fetchPort.fetchPage(candidate.url, { maxChars: 4000 });
          if (page.text.length > 0) { topPageText = page.text; break; }
        } catch { /* try next candidate */ }
      }
    }
    const hint = renderResearchHint(query, findings, topPageText);
    return {
      researched: true,
      reason: "foraged: low-fok knowledge gap",
      findings,
      hint,
      ...(topPageText !== undefined ? { topPageText } : {}),
      foragesUsed: this._foragesUsed
    };
  }

  /**
   * Derive the effective feeling-of-knowing. With a MetacognitionPort, ask the model to assess its
   * confidence given the turn's signals and use that real FOK; without one (or on assessment error),
   * fall back to the caller-supplied proxy fok. The proxy-only path performs NO extra awaits.
   */
  private async deriveFok(input: ForageInput): Promise<number> {
    const meta = this.options.metacognition;
    if (meta === undefined) {
      return input.fok;
    }
    const ctx = input.metaContext;
    try {
      const assessment = await meta.assessConfidence(input.goal, {
        admitted: ctx?.admitted ?? [],
        lastAction: ctx?.lastAction ?? input.query,
        ...(ctx?.lastOutcome !== undefined ? { lastOutcome: ctx.lastOutcome } : {})
      });
      const c = assessment.confidence;
      // Guard against a degenerate assessment; fall back to the proxy if not a usable number.
      return typeof c === "number" && Number.isFinite(c) ? c : input.fok;
    } catch {
      return input.fok;
    }
  }

  /** Route each kept finding to the persist sink (fail-soft, sequential, default no-op). */
  private async persistFindings(findings: readonly ForageFinding[]): Promise<void> {
    const persist = this.options.persist;
    if (persist === undefined) {
      return;
    }
    for (const finding of findings) {
      try {
        await persist(finding);
      } catch {
        // Fail-soft: a memory-sink error never aborts the forage or loses the other findings.
      }
    }
  }

  private async scentRank(goal: string, results: readonly WebSearchResult[]): Promise<ForageFinding[]> {
    const judge = this.options.relevanceJudge;
    if (judge === undefined) {
      // No judge ⇒ preserve backend order at neutral scent (still a valid information diet).
      return results.map((r) => ({ title: r.title, url: r.url, snippet: r.snippet, scent: 0.5 }));
    }
    // Up to OMEGA_FAN_OUT_DEFAULT_CONCURRENCY judge calls at once. Verdicts come back in backend order, so ties keep it.
    const judged = await mapWithConcurrency(results, OMEGA_FAN_OUT_DEFAULT_CONCURRENCY, async (r): Promise<ForageFinding | undefined> => {
      let similarity = 0;
      let informationValue = 0;
      let reliability = 0;
      let recommendation: string = "reject";
      try {
        const j = await judge.judge(goal, { id: r.url, text: `${r.title}. ${r.snippet}`, provenance: r.url });
        // A judge that returns a non-number scores that part 0; a NaN here would sort unpredictably and reach the hint.
        similarity = Number.isFinite(j.similarity) ? j.similarity : 0;
        informationValue = Number.isFinite(j.informationValue) ? j.informationValue : 0;
        reliability = Number.isFinite(j.reliability) ? j.reliability : 0;
        recommendation = j.recommendation;
      } catch {
        // Fail-soft: an unjudgeable result is dropped (treated as reject).
        return undefined;
      }
      if (recommendation === "reject") {
        return undefined; // information diet — do not pursue low-scent patches
      }
      const scent = ((similarity + informationValue) / 2) * reliability;
      return { title: r.title, url: r.url, snippet: r.snippet, scent };
    });
    const scored = judged.filter((finding): finding is ForageFinding => finding !== undefined);
    return scored.sort((a, b) => b.scent - a.scent);
  }
}

/** Render a concise, actionable next-turn research hint from scent-ranked findings. */
function renderResearchHint(query: string, findings: readonly ForageFinding[], topPageText?: string): string {
  const lines: string[] = [
    `[RESEARCH] You were uncertain about "${query}". External sources found (ranked by relevance) — read and apply the relevant facts, do not guess:`
  ];
  findings.slice(0, 5).forEach((f, i) => {
    lines.push(`  ${i + 1}. ${f.title} — ${f.snippet} (${f.url})`);
  });
  if (topPageText !== undefined && topPageText.length > 0) {
    lines.push("", `[RESEARCH:TOP-PAGE excerpt]\n${textStart(topPageText, 1200)}`);
  }
  return lines.join("\n");
}
import { textStart } from "./society-text-cut.js";

// Declared last so the lines above keep their numbers (docs cite them).
import { mapWithConcurrency } from "./elastic-society.js";
import { OMEGA_FAN_OUT_DEFAULT_CONCURRENCY } from "./fan-out-limits.js";
