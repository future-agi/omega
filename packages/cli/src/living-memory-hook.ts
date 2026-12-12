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

export interface ClosedLoopToolResult {
  readonly name: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly durationMs?: number;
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
  readonly toolResults?: readonly ClosedLoopToolResult[];
  readonly durationMs?: number;
  readonly reconcileOnRecovery?: boolean;
}

export interface RecordClosedLoopEpisodeResult {
  readonly recorded: boolean;
  readonly episodeId?: string;
  readonly distilledPlaybooks: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Derive honest episode outcome from settled tool results / trace events. */
export function deriveClosedLoopOutcome(
  toolResults: readonly ClosedLoopToolResult[] | undefined,
  traceEvents?: readonly TraceEvent[]
): ActionEpisodeOutcome {
  const { steps, errors } = extractStepsAndErrors(traceEvents, toolResults);
  if (steps.length > 0) {
    const failedCount = steps.filter((step) => step.status === "error").length;
    if (failedCount === 0) return errors.length > 0 ? "partial" : "success";
    if (failedCount === steps.length) return "failure";
    return steps[steps.length - 1]?.status === "ok" ? "success" : "partial";
  }
  return errors.length > 0 ? "failure" : "success";
}

/** Extract structured tool steps & errors from Omega runtime `TraceEvent`s and/or settled `ToolResult`s. */
function extractStepsAndErrors(
  traceEvents: readonly TraceEvent[] | undefined,
  toolResults?: readonly ClosedLoopToolResult[]
): {
  readonly steps: ActionToolStep[];
  readonly errors: ActionErrorEvent[];
} {
  const steps: ActionToolStep[] = [];
  const errors: ActionErrorEvent[] = [];

  if (traceEvents) {
    for (const ev of traceEvents) {
      const rec = ev as unknown as Record<string, unknown>;
      const data = asRecord(rec["data"]);
      const kind = typeof rec["kind"] === "string" ? rec["kind"] : "";
      if (kind === "tool.finished" || kind === "tool.completed" || kind === "tool.failed" || kind === "tool.result") {
        const toolName =
          (typeof data?.["name"] === "string" && data["name"]) ||
          (typeof data?.["toolName"] === "string" && data["toolName"]) ||
          (typeof data?.["tool"] === "string" && data["tool"]) ||
          (typeof rec["toolName"] === "string" && rec["toolName"]) ||
          (typeof rec["tool"] === "string" && rec["tool"]) ||
          (typeof rec["name"] === "string" && rec["name"]) ||
          "tool";
        const errMsg =
          (typeof data?.["error"] === "string" ? data["error"] : undefined) ??
          (typeof rec["error"] === "string" ? rec["error"] : undefined) ??
          (data?.["preActionDenied"] === true
            ? "preActionDenied"
            : data?.["syscallDenied"] === true
              ? "syscallDenied"
              : data?.["toolWithdrawn"] === true
                ? "toolWithdrawn"
                : undefined);
        const ok = kind !== "tool.failed" && data?.["ok"] !== false && rec["ok"] !== false && errMsg === undefined;
        const durationMs =
          typeof data?.["durationMs"] === "number"
            ? data["durationMs"]
            : typeof rec["durationMs"] === "number"
              ? rec["durationMs"]
              : undefined;
        const stepIndex = steps.length;
        steps.push({
          stepIndex,
          tool: toolName,
          status: ok ? "ok" : "error",
          ...(errMsg !== undefined ? { errorMessage: errMsg } : {}),
          ...(durationMs !== undefined ? { durationMs } : {})
        });
        if (!ok) {
          errors.push({
            code: "tool_failure",
            message: errMsg ?? `Tool ${toolName} failed`,
            tool: toolName,
            stepIndex
          });
        }
      } else if (kind === "run.failed" || kind === "error") {
        const message =
          (typeof data?.["error"] === "string" ? data["error"] : undefined) ??
          (typeof data?.["message"] === "string" ? data["message"] : undefined) ??
          (typeof rec["error"] === "string" ? rec["error"] : undefined) ??
          (typeof rec["message"] === "string" ? rec["message"] : undefined) ??
          "Run failed";
        errors.push({ code: "run_error", message });
      }
    }
  }

  if (steps.length === 0 && toolResults && toolResults.length > 0) {
    for (const result of toolResults) {
      const ok = result.ok !== false && result.error === undefined;
      const stepIndex = steps.length;
      steps.push({
        stepIndex,
        tool: result.name,
        status: ok ? "ok" : "error",
        ...(result.error !== undefined ? { errorMessage: result.error } : {}),
        ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {})
      });
      if (!ok) {
        errors.push({
          code: "tool_failure",
          message: result.error ?? `Tool ${result.name} failed`,
          tool: result.name,
          stepIndex
        });
      }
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
    const { steps, errors } = extractStepsAndErrors(options.traceEvents, options.toolResults);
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
