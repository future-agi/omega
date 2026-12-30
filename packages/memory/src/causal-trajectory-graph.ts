/**
 * General episode/session causal state-transition graph for multi-step agent runs.
 *
 * Indexes structured state-transition steps `(step, actor, action, target, observation,
 * stateDelta, outcome)` so callers can deterministically trace entity state histories,
 * walk cause-effect chains, summarize episodes, and search causal events without
 * relying on lossy top-k text similarity alone.
 */

export type CausalStepOutcome = "success" | "failure" | "partial" | "pending" | "unknown";

export interface CausalTransitionStepInput {
  readonly episodeId: string;
  readonly step: number;
  readonly actor: string;
  readonly action: string;
  readonly target: string;
  readonly observation: string;
  readonly stateDelta?: Readonly<Record<string, unknown>>;
  readonly outcome?: CausalStepOutcome;
  readonly timestamp?: string;
  readonly causedByStep?: number;
  readonly tags?: readonly string[];
}

export interface CausalTransitionStep {
  readonly id: string;
  readonly episodeId: string;
  readonly step: number;
  readonly actor: string;
  readonly action: string;
  readonly target: string;
  readonly observation: string;
  readonly stateDelta: Readonly<Record<string, unknown>>;
  readonly outcome: CausalStepOutcome;
  readonly timestamp: string;
  readonly causedByStep?: number;
  readonly tags: readonly string[];
}

export interface EntityStateHistoryEntry {
  readonly episodeId: string;
  readonly step: number;
  readonly timestamp: string;
  readonly actor: string;
  readonly action: string;
  readonly observation: string;
  readonly stateDelta: Readonly<Record<string, unknown>>;
  readonly outcome: CausalStepOutcome;
}

export interface EntityStateHistoryResult {
  readonly target: string;
  readonly entries: readonly EntityStateHistoryEntry[];
  readonly latestState: Readonly<Record<string, unknown>>;
}

export interface CauseEffectChainResult {
  readonly episodeId: string;
  readonly anchorStep: number;
  readonly ancestors: readonly CausalTransitionStep[];
  readonly anchor: CausalTransitionStep | null;
  readonly descendants: readonly CausalTransitionStep[];
}

export interface EpisodeCausalSummary {
  readonly episodeId: string;
  readonly stepCount: number;
  readonly actors: readonly string[];
  readonly targets: readonly string[];
  readonly outcomeCounts: Readonly<Record<CausalStepOutcome, number>>;
  readonly firstTimestamp: string | null;
  readonly lastTimestamp: string | null;
}

export interface CausalEventSearchOptions {
  readonly episodeId?: string;
  readonly actor?: string;
  readonly target?: string;
  readonly outcome?: CausalStepOutcome;
  readonly limit?: number;
}

export class CausalTrajectoryGraph {
  private readonly episodes = new Map<string, CausalTransitionStep[]>();
  private sequence = 0;

  recordStep(input: CausalTransitionStepInput): CausalTransitionStep {
    const record: CausalTransitionStep = {
      id: `${input.episodeId}#${input.step}#${++this.sequence}`,
      episodeId: input.episodeId,
      step: input.step,
      actor: input.actor,
      action: input.action,
      target: input.target,
      observation: input.observation,
      stateDelta: input.stateDelta ? { ...input.stateDelta } : {},
      outcome: input.outcome ?? "unknown",
      timestamp: input.timestamp ?? new Date().toISOString(),
      ...(input.causedByStep !== undefined ? { causedByStep: input.causedByStep } : {}),
      tags: input.tags ? [...input.tags] : [],
    };

    const existing = this.episodes.get(input.episodeId) ?? [];
    existing.push(record);
    existing.sort((a, b) => a.step - b.step || a.timestamp.localeCompare(b.timestamp));
    this.episodes.set(input.episodeId, existing);
    return record;
  }

  recordSteps(inputs: readonly CausalTransitionStepInput[]): readonly CausalTransitionStep[] {
    return inputs.map((item) => this.recordStep(item));
  }

  getEpisodeSteps(episodeId: string): readonly CausalTransitionStep[] {
    return [...(this.episodes.get(episodeId) ?? [])];
  }

  traceEntityStateHistory(
    target: string,
    options?: { readonly episodeId?: string },
  ): EntityStateHistoryResult {
    const normalizedTarget = target.trim().toLowerCase();
    const entries: EntityStateHistoryEntry[] = [];
    const latestState: Record<string, unknown> = {};

    const episodeIds = options?.episodeId
      ? [options.episodeId]
      : [...this.episodes.keys()].sort();

    for (const epId of episodeIds) {
      const steps = this.episodes.get(epId) ?? [];
      for (const s of steps) {
        if (s.target.trim().toLowerCase() !== normalizedTarget) continue;
        entries.push({
          episodeId: s.episodeId,
          step: s.step,
          timestamp: s.timestamp,
          actor: s.actor,
          action: s.action,
          observation: s.observation,
          stateDelta: s.stateDelta,
          outcome: s.outcome,
        });
        for (const [k, v] of Object.entries(s.stateDelta)) {
          latestState[k] = v;
        }
      }
    }

    return { target, entries, latestState };
  }

  traceCauseEffectChain(
    episodeId: string,
    stepNumber: number,
    options?: { readonly maxDepth?: number },
  ): CauseEffectChainResult {
    const maxDepth = Math.max(1, options?.maxDepth ?? 32);
    const steps = this.episodes.get(episodeId) ?? [];
    const byStep = new Map<number, CausalTransitionStep>();
    for (const s of steps) {
      byStep.set(s.step, s);
    }

    const anchor = byStep.get(stepNumber) ?? null;
    if (!anchor) {
      return {
        episodeId,
        anchorStep: stepNumber,
        ancestors: [],
        anchor: null,
        descendants: [],
      };
    }

    const ancestors: CausalTransitionStep[] = [];
    const visitedUp = new Set<number>([anchor.step]);
    let cursor = anchor.causedByStep;
    while (cursor !== undefined && ancestors.length < maxDepth && !visitedUp.has(cursor)) {
      visitedUp.add(cursor);
      const parent = byStep.get(cursor);
      if (!parent) break;
      ancestors.unshift(parent);
      cursor = parent.causedByStep;
    }

    const descendants: CausalTransitionStep[] = [];
    const visitedDown = new Set<number>([anchor.step]);
    const queue: number[] = [anchor.step];
    while (queue.length > 0 && descendants.length < maxDepth) {
      const current = queue.shift()!;
      for (const candidate of steps) {
        if (candidate.causedByStep === current && !visitedDown.has(candidate.step)) {
          visitedDown.add(candidate.step);
          descendants.push(candidate);
          queue.push(candidate.step);
          if (descendants.length >= maxDepth) break;
        }
      }
    }

    return {
      episodeId,
      anchorStep: stepNumber,
      ancestors,
      anchor,
      descendants,
    };
  }

  summarizeEpisodes(options?: { readonly episodeIds?: readonly string[] }): readonly EpisodeCausalSummary[] {
    const ids = options?.episodeIds
      ? [...options.episodeIds]
      : [...this.episodes.keys()].sort();

    const summaries: EpisodeCausalSummary[] = [];
    for (const epId of ids) {
      const steps = this.episodes.get(epId);
      if (!steps) continue;
      const actors = new Set<string>();
      const targets = new Set<string>();
      const outcomeCounts: Record<CausalStepOutcome, number> = {
        success: 0,
        failure: 0,
        partial: 0,
        pending: 0,
        unknown: 0,
      };
      for (const s of steps) {
        actors.add(s.actor);
        targets.add(s.target);
        outcomeCounts[s.outcome] += 1;
      }
      summaries.push({
        episodeId: epId,
        stepCount: steps.length,
        actors: [...actors].sort(),
        targets: [...targets].sort(),
        outcomeCounts,
        firstTimestamp: steps[0]?.timestamp ?? null,
        lastTimestamp: steps[steps.length - 1]?.timestamp ?? null,
      });
    }
    return summaries;
  }

  searchCausalEvents(
    query: string,
    options?: CausalEventSearchOptions,
  ): readonly CausalTransitionStep[] {
    const tokens = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    const limit = Math.max(1, options?.limit ?? 50);

    const scored: Array<{ step: CausalTransitionStep; score: number }> = [];
    const episodeIds = options?.episodeId ? [options.episodeId] : [...this.episodes.keys()];

    for (const epId of episodeIds) {
      const steps = this.episodes.get(epId) ?? [];
      for (const s of steps) {
        if (options?.actor && s.actor.toLowerCase() !== options.actor.toLowerCase()) continue;
        if (options?.target && s.target.toLowerCase() !== options.target.toLowerCase()) continue;
        if (options?.outcome && s.outcome !== options.outcome) continue;

        if (tokens.length === 0) {
          scored.push({ step: s, score: 1 });
          continue;
        }

        const haystack = [
          s.actor,
          s.action,
          s.target,
          s.observation,
          s.outcome,
          s.tags.join(" "),
          JSON.stringify(s.stateDelta),
        ]
          .join(" ")
          .toLowerCase();

        let matched = 0;
        for (const token of tokens) {
          if (haystack.includes(token)) matched += 1;
        }
        if (matched > 0) {
          scored.push({ step: s, score: matched / tokens.length });
        }
      }
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.step.episodeId.localeCompare(b.step.episodeId) ||
        a.step.step - b.step.step,
    );
    return scored.slice(0, limit).map((item) => item.step);
  }

  clear(): void {
    this.episodes.clear();
    this.sequence = 0;
  }
}
