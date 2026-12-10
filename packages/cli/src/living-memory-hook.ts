/**
 * Default-on closed-loop Living Memory runtime hook for Omega CLI (`omega run` & `omega chat`).
 *
 * - Wake-Up Brief Hydration: renders `OMEGA-MEMORY.md` via `renderLivingMemoryBrief` and injects it
 *   into agent instructions ONLY when the tenant's memory store already has living knowledge,
 *   so empty runs stay byte-clean and deterministic.
 * - Closed-Loop Action Episode Recording: after an agent turn finishes, captures tool steps,
 *   errors, and outcome into the governed `ActionEpisodeLedger` via `recordActionEpisode(...)`
 *   (secret-screened via `redactLivingText`), and triggers `runLivingReconciliation()` on
 *   multi-step/recovery completions.
 * - Falsifiable Opt-Out Control: strictly respects `--no-learning`, `--learning off`, and
 *   `OMEGA_NO_LIVING_LEARNING=1`.
 */

import {
  recordActionEpisode,
  renderLivingMemoryBrief,
  runLivingReconciliation,
  type ActionEpisodeOutcome,
  type ActionErrorEvent,
  type ActionToolStep,
  type AgentSpec,
  type LivingTenantBinding,
  type MemoryStore,
  type TraceEvent
} from "@omega/core";

export const LIVING_BRIEF_MARKER = "<!-- OMEGA-LIVING-WAKEUP-BRIEF -->";

export function isLivingLearningEnabled(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  if (env["OMEGA_NO_LIVING_LEARNING"] === "1" || env["OMEGA_NO_LIVING_LEARNING"] === "true") {
    return false;
  }
  if (args.includes("--no-learning")) return false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--learning" && args[i + 1]?.toLowerCase() === "off") return false;
    if (arg?.toLowerCase() === "--learning=off") return false;
  }
  return true;
}

export interface HydrateLivingBriefOptions {
  readonly agent: AgentSpec;
  readonly memory: MemoryStore;
  readonly tenant: LivingTenantBinding;
  readonly enabled: boolean;
  readonly query?: string;
  readonly maxTokens?: number;
}

export interface HydrateLivingBriefResult {
  readonly agent: AgentSpec;
  readonly injected: boolean;
  readonly estimatedTokens: number;
}

/**
 * Hydrate an `AgentSpec`'s instructions with the tenant's `OMEGA-MEMORY.md` Living Wake-Up Brief.
 * No-op when `enabled` is false or when the store holds zero living facts/episodes/playbooks.
 */
export async function hydrateAgentWithLivingBrief(
  options: HydrateLivingBriefOptions
): Promise<HydrateLivingBriefResult> {
  if (!options.enabled) {
    return { agent: options.agent, injected: false, estimatedTokens: 0 };
  }
  if (typeof options.agent.instructions === "string" && options.agent.instructions.includes(LIVING_BRIEF_MARKER)) {
    return { agent: options.agent, injected: false, estimatedTokens: 0 };
  }

  try {
    const brief = await renderLivingMemoryBrief(options.memory, options.tenant, {
      maxTokens: options.maxTokens ?? 800,
      ...(options.query !== undefined ? { query: options.query } : {})
    });
    const totalSections =
      brief.sectionCounts.staticProfile +
      brief.sectionCounts.dynamicWorkingState +
      brief.sectionCounts.activeDecisions +
      brief.sectionCounts.recentTimeline +
      brief.sectionCounts.verifiedProcedures +
      brief.sectionCounts.avoidRules;
    if (totalSections === 0) {
      return { agent: options.agent, injected: false, estimatedTokens: 0 };
    }
    const baseInstructions = options.agent.instructions ?? "";
    const injectedBlock = `${LIVING_BRIEF_MARKER}\n${brief.markdown.trim()}\n`;
    const nextInstructions = baseInstructions.trim().length > 0 ? `${baseInstructions}\n\n${injectedBlock}` : injectedBlock;
    return {
      agent: { ...options.agent, instructions: nextInstructions },
      injected: true,
      estimatedTokens: brief.estimatedTokens
    };
  } catch {
    // Fail-safe: never crash a run if living memory brief hydration cannot read the store.
    return { agent: options.agent, injected: false, estimatedTokens: 0 };
  }
}

export interface RecordClosedLoopEpisodeOptions {
  readonly memory: MemoryStore;
  readonly tenant: LivingTenantBinding;
  readonly enabled: boolean;
  readonly task: string;
  readonly agentId: string;
  readonly sessionId?: string;
  readonly outcome: ActionEpisodeOutcome;
  readonly summary?: string;
  readonly traceEvents?: readonly TraceEvent[];
  readonly durationMs?: number;
  readonly reconcileOnRecovery?: boolean;
}

export interface RecordClosedLoopEpisodeResult {
  readonly recorded: boolean;
  readonly episodeId?: string;
  readonly distilledPlaybooks: number;
}

/** Extract structured tool steps & errors from Omega runtime `TraceEvent`s. */
function extractStepsAndErrors(traceEvents: readonly TraceEvent[] | undefined): {
  readonly steps: ActionToolStep[];
  readonly errors: ActionErrorEvent[];
} {
  const steps: ActionToolStep[] = [];
  const errors: ActionErrorEvent[] = [];
  if (!traceEvents) return { steps, errors };

  for (const ev of traceEvents) {
    const rec = ev as unknown as Record<string, unknown>;
    const kind = typeof rec["kind"] === "string" ? rec["kind"] : "";
    if (kind === "tool.completed" || kind === "tool.failed" || kind === "tool.result") {
      const toolName =
        (typeof rec["toolName"] === "string" && rec["toolName"]) ||
        (typeof rec["tool"] === "string" && rec["tool"]) ||
        "tool";
      const ok = kind !== "tool.failed" && rec["ok"] !== false && rec["error"] === undefined;
      const errMsg = typeof rec["error"] === "string" ? rec["error"] : undefined;
      steps.push({
        tool: toolName,
        status: ok ? "ok" : "error",
        ...(errMsg !== undefined ? { errorMessage: errMsg } : {}),
        ...(typeof rec["durationMs"] === "number" ? { durationMs: rec["durationMs"] } : {})
      });
      if (!ok) {
        errors.push({
          code: "tool_failure",
          message: errMsg ?? `Tool ${toolName} failed`,
          tool: toolName
        });
      }
    } else if (kind === "run.failed" || kind === "error") {
      const message = typeof rec["error"] === "string" ? rec["error"] : typeof rec["message"] === "string" ? rec["message"] : "Run failed";
      errors.push({ code: "run_error", message });
    }
  }

  return { steps, errors };
}

/**
 * Record a closed-loop `ActionEpisode` after an Omega CLI/Agent run or turn completes.
 * Strictly disabled when `enabled` is false (`--no-learning`).
 */
export async function recordClosedLoopActionEpisode(
  options: RecordClosedLoopEpisodeOptions
): Promise<RecordClosedLoopEpisodeResult> {
  if (!options.enabled) {
    return { recorded: false, distilledPlaybooks: 0 };
  }

  try {
    const { steps, errors } = extractStepsAndErrors(options.traceEvents);
    const actions: ActionToolStep[] =
      steps.length > 0
        ? steps
        : [
            {
              tool: "agent.respond",
              status: options.outcome === "success" ? "ok" : "error",
              ...(options.summary !== undefined ? { outputSummary: options.summary.slice(0, 160) } : {}),
              ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {})
            }
          ];
    const saved = await recordActionEpisode(options.memory, options.tenant, {
      goal: options.task.slice(0, 400),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      outcome: options.outcome,
      actions,
      errors,
      ...(options.summary !== undefined ? { resolution: options.summary.slice(0, 600) } : {})
    });

    let distilledPlaybooks = 0;
    const hadRecovery = options.outcome === "success" && (errors.length > 0 || steps.length >= 2);
    if (options.reconcileOnRecovery !== false && hadRecovery) {
      const recon = await runLivingReconciliation(options.memory, options.tenant, { dryRun: false });
      distilledPlaybooks = recon.distilledPlaybooks.length;
    }

    return {
      recorded: true,
      episodeId: saved.episode.episodeId,
      distilledPlaybooks
    };
  } catch {
    return { recorded: false, distilledPlaybooks: 0 };
  }
}
