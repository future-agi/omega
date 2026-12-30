/**
 * General multi-hop iterative research execution planner.
 *
 * Coordinates sub-query decomposition, source retrieval, coverage gap detection,
 * claim-to-citation cross-verification, and pre-synthesis coverage checks with
 * structured telemetry events for CLI, TUI, and Console trace sinks.
 */

export interface ResearchSubQuery {
  readonly id: string;
  readonly text: string;
  readonly hop: number;
}

export interface ResearchSource {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
  readonly subQueryId: string;
}

export interface ResearchClaim {
  readonly id: string;
  readonly statement: string;
  readonly citedSourceIds: readonly string[];
}

export interface ClaimVerificationResult {
  readonly claimId: string;
  readonly statement: string;
  readonly verified: boolean;
  readonly matchedSourceIds: readonly string[];
  readonly missingSourceIds: readonly string[];
}

export interface ResearchCoverageReport {
  readonly totalSubQueries: number;
  readonly coveredSubQueries: number;
  readonly uncoveredSubQueryIds: readonly string[];
  readonly coverageRatio: number;
  readonly verifiedClaims: number;
  readonly totalClaims: number;
  readonly readyForSynthesis: boolean;
}

export type ResearchPlannerTelemetryEventType =
  | "research:plan_started"
  | "research:subqueries_generated"
  | "research:sources_retrieved"
  | "research:gaps_detected"
  | "research:claims_verified"
  | "research:plan_completed";

export interface ResearchPlannerTelemetryEvent {
  readonly type: ResearchPlannerTelemetryEventType;
  readonly timestamp: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type ResearchPlannerTelemetryListener = (event: ResearchPlannerTelemetryEvent) => void;

export interface IterativeResearchPlannerOptions {
  readonly maxHops?: number;
  readonly minCoverageRatio?: number;
  readonly minSourcesPerSubQuery?: number;
  readonly decompose?: (query: string, hop: number, gaps: readonly string[]) => Promise<readonly string[]> | readonly string[];
  readonly retrieve: (subQuery: ResearchSubQuery) => Promise<readonly ResearchSource[]> | readonly ResearchSource[];
  readonly extractClaims?: (query: string, sources: readonly ResearchSource[]) => Promise<readonly ResearchClaim[]> | readonly ResearchClaim[];
}

export interface ResearchPlanResult {
  readonly query: string;
  readonly subQueries: readonly ResearchSubQuery[];
  readonly sources: readonly ResearchSource[];
  readonly verifications: readonly ClaimVerificationResult[];
  readonly coverage: ResearchCoverageReport;
  readonly hopsExecuted: number;
}

function defaultDecompose(query: string, hop: number, gaps: readonly string[]): readonly string[] {
  if (hop === 1) {
    const parts = query
      .split(/\b(?:and|vs\.?|versus|compared to)\b|[;?]/i)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return parts.length > 0 ? parts : [query.trim()];
  }
  return gaps.map((gap) => `${gap} (follow-up evidence)`);
}

export class IterativeResearchPlanner {
  private readonly maxHops: number;
  private readonly minCoverageRatio: number;
  private readonly minSourcesPerSubQuery: number;
  private readonly decomposeFn: NonNullable<IterativeResearchPlannerOptions["decompose"]>;
  private readonly retrieveFn: IterativeResearchPlannerOptions["retrieve"];
  private readonly extractClaimsFn?: IterativeResearchPlannerOptions["extractClaims"];
  private readonly listeners = new Set<ResearchPlannerTelemetryListener>();

  constructor(options: IterativeResearchPlannerOptions) {
    this.maxHops = Math.max(1, options.maxHops ?? 2);
    this.minCoverageRatio = Math.min(1, Math.max(0, options.minCoverageRatio ?? 0.8));
    this.minSourcesPerSubQuery = Math.max(1, options.minSourcesPerSubQuery ?? 1);
    this.decomposeFn = options.decompose ?? defaultDecompose;
    this.retrieveFn = options.retrieve;
    this.extractClaimsFn = options.extractClaims;
  }

  subscribe(listener: ResearchPlannerTelemetryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(type: ResearchPlannerTelemetryEventType, payload: Readonly<Record<string, unknown>>): void {
    const event: ResearchPlannerTelemetryEvent = {
      type,
      timestamp: new Date().toISOString(),
      payload,
    };
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  verifyClaimsAgainstCitations(
    claims: readonly ResearchClaim[],
    sources: readonly ResearchSource[],
  ): readonly ClaimVerificationResult[] {
    const sourceMap = new Map<string, ResearchSource>();
    for (const src of sources) {
      sourceMap.set(src.id, src);
    }

    return claims.map((claim) => {
      const matchedSourceIds: string[] = [];
      const missingSourceIds: string[] = [];
      for (const cid of claim.citedSourceIds) {
        if (sourceMap.has(cid)) {
          matchedSourceIds.push(cid);
        } else {
          missingSourceIds.push(cid);
        }
      }
      return {
        claimId: claim.id,
        statement: claim.statement,
        verified: matchedSourceIds.length > 0 && missingSourceIds.length === 0,
        matchedSourceIds,
        missingSourceIds,
      };
    });
  }

  evaluateCoverage(
    subQueries: readonly ResearchSubQuery[],
    sources: readonly ResearchSource[],
    verifications: readonly ClaimVerificationResult[],
  ): ResearchCoverageReport {
    const countsBySubQuery = new Map<string, number>();
    for (const src of sources) {
      countsBySubQuery.set(src.subQueryId, (countsBySubQuery.get(src.subQueryId) ?? 0) + 1);
    }

    const uncoveredSubQueryIds: string[] = [];
    for (const sq of subQueries) {
      if ((countsBySubQuery.get(sq.id) ?? 0) < this.minSourcesPerSubQuery) {
        uncoveredSubQueryIds.push(sq.id);
      }
    }

    const totalSubQueries = subQueries.length;
    const coveredSubQueries = totalSubQueries - uncoveredSubQueryIds.length;
    const coverageRatio = totalSubQueries > 0 ? coveredSubQueries / totalSubQueries : 0;
    const verifiedClaims = verifications.filter((v) => v.verified).length;
    const totalClaims = verifications.length;
    const claimsOk = totalClaims === 0 || verifiedClaims === totalClaims;

    return {
      totalSubQueries,
      coveredSubQueries,
      uncoveredSubQueryIds,
      coverageRatio,
      verifiedClaims,
      totalClaims,
      readyForSynthesis: coverageRatio >= this.minCoverageRatio && claimsOk,
    };
  }

  async runPlan(query: string): Promise<ResearchPlanResult> {
    this.emit("research:plan_started", { query, maxHops: this.maxHops });

    const allSubQueries: ResearchSubQuery[] = [];
    const allSources: ResearchSource[] = [];
    let gaps: string[] = [];
    let hopsExecuted = 0;

    for (let hop = 1; hop <= this.maxHops; hop += 1) {
      hopsExecuted = hop;
      const rawTexts = await this.decomposeFn(query, hop, gaps);
      const hopSubQueries: ResearchSubQuery[] = rawTexts.map((text, idx) => ({
        id: `hop${hop}_q${idx + 1}`,
        text,
        hop,
      }));
      allSubQueries.push(...hopSubQueries);
      this.emit("research:subqueries_generated", {
        hop,
        count: hopSubQueries.length,
        subQueryIds: hopSubQueries.map((s) => s.id),
      });

      const hopSources: ResearchSource[] = [];
      for (const sq of hopSubQueries) {
        const retrieved = await this.retrieveFn(sq);
        hopSources.push(...retrieved);
      }
      allSources.push(...hopSources);
      this.emit("research:sources_retrieved", {
        hop,
        count: hopSources.length,
      });

      const interimCoverage = this.evaluateCoverage(allSubQueries, allSources, []);
      gaps = interimCoverage.uncoveredSubQueryIds
        .map((id) => allSubQueries.find((sq) => sq.id === id)?.text)
        .filter((t): t is string => Boolean(t));

      this.emit("research:gaps_detected", {
        hop,
        uncoveredCount: gaps.length,
        coverageRatio: interimCoverage.coverageRatio,
      });

      if (interimCoverage.coverageRatio >= this.minCoverageRatio || gaps.length === 0) {
        break;
      }
    }

    const claims = this.extractClaimsFn ? await this.extractClaimsFn(query, allSources) : [];
    const verifications = this.verifyClaimsAgainstCitations(claims, allSources);
    this.emit("research:claims_verified", {
      totalClaims: verifications.length,
      verifiedClaims: verifications.filter((v) => v.verified).length,
    });

    const coverage = this.evaluateCoverage(allSubQueries, allSources, verifications);
    this.emit("research:plan_completed", {
      hopsExecuted,
      coverageRatio: coverage.coverageRatio,
      readyForSynthesis: coverage.readyForSynthesis,
    });

    return {
      query,
      subQueries: allSubQueries,
      sources: allSources,
      verifications,
      coverage,
      hopsExecuted,
    };
  }
}
