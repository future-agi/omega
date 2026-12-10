import {
  deriveAgentSpecModificationSignalsFromTrace,
  selfImproveAgentSpec,
  type AgentSpecAvailableTool,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationSignals,
  type ApplyAgentSpecModificationInput,
  type OmegaAgent,
  type OmegaHoldoutResult,
  type SelfImprovementOutcome,
  type TraceEvent
} from "@omega/core";

const DEFAULT_RSI_CRITERIA: AgentSpecModificationCriteria = {
  failFastThreshold: 2,
  errorClassThreshold: 1,
  instructionGuards: {
    context_rot:
      "When a tool returns empty, malformed, or context-rot-prone output, stop and verify the result before relying on it.",
    reliability_violation:
      "When a tool failure triggers reliability handling, stop compounding on that failed result and choose a safer path.",
    low_progress_loop:
      "When you repeat the same tool pattern or make no progress, pause, summarize the evidence, and try a different approach."
  }
};

export interface ApplyRecursiveSelfImprovementInput {
  readonly agent: OmegaAgent;
  readonly traceEvents: readonly TraceEvent[];
  readonly criteria?: AgentSpecModificationCriteria;
  readonly gateInput?: ApplyAgentSpecModificationInput;
  readonly at?: string;
  readonly availableTools?: readonly AgentSpecAvailableTool[];
}

export interface ApplyRecursiveSelfImprovementResult {
  readonly improvedAgent: OmegaAgent;
  readonly summary: string;
  readonly applied: boolean;
  readonly signals: AgentSpecModificationSignals;
  readonly outcome: SelfImprovementOutcome;
  readonly rollbackRef?: NonNullable<SelfImprovementOutcome["applied"]>["rollback"];
}

export function applyRecursiveSelfImprovement(
  input: ApplyRecursiveSelfImprovementInput
): ApplyRecursiveSelfImprovementResult {
  const criteria = input.criteria ?? DEFAULT_RSI_CRITERIA;
  const signals = augmentSignalsFromTrace(
    deriveAgentSpecModificationSignalsFromTrace(input.traceEvents),
    input.traceEvents
  );
  const hasEvaluationEvidence = input.gateInput !== undefined;
  const gateInput = input.gateInput ?? defaultPromotionGateInput(
    input.agent.spec.id,
    signals,
    input.traceEvents,
    input.at
  );
  const availableTools =
    criteria.fallbackSelection === "live"
      ? normalizeAvailableTools(input.availableTools ?? input.agent.tools)
      : undefined;
  const outcome = selfImproveAgentSpec({
    spec: input.agent.spec,
    signals,
    criteria,
    gateInput,
    ...(input.at !== undefined ? { proposedAt: input.at } : {}),
    ...(availableTools !== undefined ? { availableTools } : {})
  });

  if (outcome.improvedSpec === undefined || outcome.applied?.decision !== "promote") {
    return {
      improvedAgent: input.agent,
      summary: summarizeNoop(outcome, hasEvaluationEvidence),
      applied: false,
      signals,
      outcome,
      ...(outcome.applied?.rollback !== undefined ? { rollbackRef: outcome.applied.rollback } : {})
    };
  }

  const improvedAgent: OmegaAgent = {
    ...input.agent,
    spec: outcome.improvedSpec
  };
  return {
    improvedAgent,
    summary: `[RSI] improved: ${summarizeChanges(outcome.proposal.changes)}`,
    applied: true,
    signals,
    outcome,
    rollbackRef: outcome.applied.rollback
  };
}

function augmentSignalsFromTrace(
  signals: AgentSpecModificationSignals,
  traceEvents: readonly TraceEvent[]
): AgentSpecModificationSignals {
  const errorClasses: Record<string, number> = { ...(signals.errorClasses ?? {}) };
  for (const event of traceEvents) {
    if (event.kind === "context.rot.detected") {
      increment(errorClasses, "context_rot");
    } else if (event.kind === "tool.reliability.applied") {
      increment(errorClasses, "reliability_violation");
    } else if (event.kind === "context.fresh_start" || event.kind === "context.escalated") {
      increment(errorClasses, "low_progress_loop");
    }
  }

  return {
    ...signals,
    ...(Object.keys(errorClasses).length > 0 ? { errorClasses } : {})
  };
}

function defaultPromotionGateInput(
  agentId: string,
  signals: AgentSpecModificationSignals,
  traceEvents: readonly TraceEvent[],
  at: string | undefined
): ApplyAgentSpecModificationInput {
  const taskIds = rsiWeaknessTaskIds(signals);
  const baseline: Record<string, OmegaHoldoutResult> = {};
  const candidate: Record<string, OmegaHoldoutResult> = {};
  for (const taskId of taskIds.length > 0 ? taskIds : [`rsi:${agentId}:no-measured-weakness`]) {
    baseline[taskId] = { passed: false };
    // A trace can identify a weakness and produce a candidate, but it cannot
    // prove that an unexecuted candidate fixed the weakness.
    candidate[taskId] = { passed: false };
  }

  return {
    baseline,
    candidate,
    maxRegressions: 0,
    minNetImprovement: 1,
    ...(at !== undefined ? { at } : {}),
    metadata: {
      source: "omega-chat-rsi-ungraded-proposal",
      agentId,
      traceEventCount: traceEvents.length
    }
  };
}

function rsiWeaknessTaskIds(signals: AgentSpecModificationSignals): string[] {
  const tasks: string[] = [];
  for (const [tool, count] of sortedEntries(signals.toolFailures)) {
    tasks.push(`rsi:tool-failure:${tool}:${count}`);
  }
  for (const [errorClass, count] of sortedEntries(signals.errorClasses)) {
    tasks.push(`rsi:error-class:${errorClass}:${count}`);
  }
  if (signals.toolCallsPerTurn !== undefined && signals.toolCallsPerTurn >= 4) {
    tasks.push(`rsi:tool-fanout:${signals.toolCallsPerTurn}`);
  }
  return tasks;
}

function summarizeChanges(changes: SelfImprovementOutcome["proposal"]["changes"]): string {
  if (changes.length === 0) {
    return "none";
  }
  return changes.map((change) => {
    switch (change.detail.kind) {
      case "tighten_reliability":
        return `set ${change.detail.tool} to ${change.detail.disposition}`;
      case "append_instruction":
        return `added guardrail for ${change.detail.errorClass}`;
      case "add_fallback_tool":
        return `added fallback ${change.detail.fallbackTool} for ${change.detail.primaryTool}`;
      case "adjust_model_route":
        return `rerouted ${change.detail.fromModel} to ${change.detail.toModel}`;
      case "adjust_tool_concurrency":
        return `raised toolConcurrency to ${change.detail.to}`;
    }
  }).join("; ");
}

function summarizeNoop(
  outcome: SelfImprovementOutcome,
  hasEvaluationEvidence: boolean
): string {
  if (outcome.proposal.changes.length === 0) {
    return "[RSI] improved: none";
  }
  if (!hasEvaluationEvidence) {
    return `[RSI] proposal pending evaluation: ${summarizeChanges(outcome.proposal.changes)}`;
  }
  const reason = outcome.applied?.gate.reasons[0];
  return `[RSI] improved: none${reason !== undefined ? ` (${reason})` : ""}`;
}

function increment(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

function sortedEntries(record: Readonly<Record<string, number>> | undefined): Array<readonly [string, number]> {
  return Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b));
}

function normalizeAvailableTools(
  tools: readonly AgentSpecAvailableTool[] | undefined
): AgentSpecAvailableTool[] | undefined {
  if (tools === undefined) return undefined;
  const seen = new Set<string>();
  const result: AgentSpecAvailableTool[] = [];
  for (const tool of tools) {
    if (typeof tool?.name !== "string" || tool.name.length === 0 || seen.has(tool.name)) continue;
    seen.add(tool.name);
    const readOnly = typeof tool.annotations?.readOnly === "boolean" ? tool.annotations.readOnly : undefined;
    const destructive = typeof tool.annotations?.destructive === "boolean" ? tool.annotations.destructive : undefined;
    const annotations =
      readOnly !== undefined || destructive !== undefined
        ? {
            ...(readOnly !== undefined ? { readOnly } : {}),
            ...(destructive !== undefined ? { destructive } : {})
          }
        : undefined;
    const inputSchema =
      tool.inputSchema !== undefined &&
      tool.inputSchema !== null &&
      typeof tool.inputSchema === "object" &&
      !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : undefined;
    result.push({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
      ...(typeof tool.mutating === "boolean" ? { mutating: tool.mutating } : {})
    });
  }
  return result;
}
