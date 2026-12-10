import type { JsonObject, ToolDefinition } from "@omega/core";
import { CHAT_FRAMEWORK_ORGAN_COMMANDS } from "../framework-organs.js";
import {
  chatFlagshipOrgansAvailable,
  resolveChatRuntimeCapabilityManifest,
  type ChatRuntimeCapabilityManifest,
  type ChatRuntimeOrganManifest,
} from "../omega-runtime.js";
import { visibleStatusOrgans } from "../status-organ-catalog.js";
import { latestWorkflowStatusBase, workflowReceiptSignals } from "../workflow-status-evidence.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import {
  CHAT_FRAMEWORK_STATUS_TOOL_PROTOCOL,
  type FrameworkStatusFlags,
  type FrameworkStatusToolResult,
} from "./types.js";

interface FrameworkStatusReceiptInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly model: string;
  readonly providerId: string;
  readonly tools: readonly ToolDefinition[];
  readonly lastRunId?: string;
  readonly lastTraceEvents: number;
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
  readonly flags: FrameworkStatusFlags;
  readonly runtimeManifest?: ChatRuntimeCapabilityManifest;
}

const FORGE_TOOL_NAMES = ["forge_tool", "improve_tool"] as const;
// The forge is on when the runtime offers forge_tool. improve_tool comes only with a forge that can repair (a health
// ledger, a store and selfHeal: RuntimeToolForge.canRepair()). Chat has these with a store; code-worker does not.
const FORGE_CONTROL = "forge_tool";

export function frameworkStatusReceipt(input: FrameworkStatusReceiptInput): FrameworkStatusToolResult {
  const runtimeManifest = input.runtimeManifest ?? resolveChatRuntimeCapabilityManifest(input.tools);
  const toolNames = runtimeToolNames(input.tools, runtimeManifest);
  const forgeTools = present(toolNames, FORGE_TOOL_NAMES);
  const legacyFlagshipEnabled = input.flags.flagshipOrgans ?? false;
  const legacyForgeEnabled = input.flags.forgeEnabled ?? toolNames.has(FORGE_CONTROL);
  const organs = runtimeManifest?.organs
    ?? legacyRuntimeOrganManifest(legacyFlagshipEnabled, legacyForgeEnabled);
  const flagshipEnabled = chatFlagshipOrgansAvailable(organs);
  const flagshipOrganStates = flagshipStates(organs);
  const anyFlagshipOrgan = flagshipOrganStates.some(Boolean);
  const forgeEnabled = organs.toolForgeEngine && toolNames.has(FORGE_CONTROL);
  const whyAvailable = input.flags.whyAvailable ?? input.lastTraceEvents > 0;
  return {
    ok: true,
    protocol: CHAT_FRAMEWORK_STATUS_TOOL_PROTOCOL,
    capability: "framework/runtime-organ status",
    projectId: input.projectId,
    sessionId: input.sessionId,
    workspaceRoot: input.workspaceRoot,
    model: {
      id: input.model,
      providerId: input.providerId,
    },
    runtimeOrgans: {
      flagship: {
        enabled: flagshipEnabled,
        organs: {
          contextManager: organs.contextManager,
          metacognition: organs.metacognition,
          curiosity: organs.curiosity,
          toolSkill: organs.toolSkill,
          embodiedToolLoop: organs.embodiedToolLoop,
          foraging: organs.foraging,
          pressure: organs.pressure,
          embodiment: organs.embodiment,
          embodiedCuriosity: organs.embodiedCuriosity,
        },
        partial: anyFlagshipOrgan && !flagshipEnabled,
        leanMode: !anyFlagshipOrgan,
      },
      manifest: {
        available: runtimeManifest !== undefined,
        protocol: runtimeManifest?.protocol ?? null,
      },
      contextRot: {
        enabled: organs.contextRot,
        detector: "runtime context rot detector",
      },
      foraging: {
        enabled: organs.foraging,
        trigger: "low feeling-of-knowing after a turn",
        maxForagesPerRun: 2,
        liveNetwork: organs.foraging,
      },
      metacognition: {
        enabled: organs.metacognition,
        trigger:
          "trouble signals only (same tool call twice in a row, 3 turns without progress, prompt at >=60% of the window) " +
          "past engageMinTokens; bounded 6K-char request; 6 s timeout, proxy FOK otherwise",
        engageMinTokens: 8000,
      },
      pressure: {
        enabled: organs.pressure,
        trigger: "turn-outcome regime classification",
      },
      embodiedCuriosity: {
        enabled: organs.embodiedCuriosity,
        embodimentEnabled: organs.embodiment,
        trigger: "sustained no-progress stall detection",
      },
      recursiveSelfImprovement: {
        enabled: input.flags.rsiEnabled ?? false,
        optInFlag: "--rsi",
        persistsAgentSpec: input.flags.rsiEnabled === true,
      },
      toolForge: {
        enabled: forgeEnabled,
        visibleTools: forgeTools,
        optInFlag: "--forge-tools",
        howToEnable: forgeEnabled ? null : "restart with: omega chat --forge-tools",
        adoptionModel: "test-gated: forge_tool writes, self-tests, and adopts only passing tools",
        safety: "model-generated forged code runs in-process; enable only with trusted models/tasks",
      },
      causalAttribution: {
        enabled: whyAvailable,
        command: "/why --json",
        lastRunId: input.lastRunId ?? null,
        lastTraceEvents: input.lastTraceEvents,
      },
      deterministicEval: {
        enabled: true,
        command: "/eval <contains|exact|regex> <text> --json",
        modelTurn: false,
      },
      learning: {
        enabled: input.flags.learningEnabled ?? "unknown",
      },
    },
    safety: {
      readOnly: true,
      startsModelTurn: false,
      startsForge: false,
      forgesTools: false,
      runsEval: false,
      runsCommands: false,
      mutatesAgent: false,
      mutatesMemory: false,
      liveNetwork: false,
      preactionDeny: input.flags.preactionDeny ?? "unknown",
    },
    tools: {
      total: toolNames.size,
      statusOrgans: visibleStatusOrgans(toolNames),
      forgeTools,
      hasToolSearch: toolNames.has("tool_search"),
    },
    latestWorkflow: latestWorkflowFrameworkStatus(input.lastWorkflowReceipt, {
      flagshipEnabled,
      forgeEnabled,
      rsiEnabled: input.flags.rsiEnabled === true,
      whyAvailable,
      ...(input.lastRunId !== undefined ? { lastRunId: input.lastRunId } : {}),
      lastTraceEvents: input.lastTraceEvents,
    }),
    commands: {
      framework: "/framework --json",
      forge: "/forge --json",
      skills: "/skills --json",
      autonomy: "/autonomy --json",
      why: "/why --json",
      eval: "/eval contains <text> --json",
      health: "/health --json",
      runtimeOrgans: [...CHAT_FRAMEWORK_ORGAN_COMMANDS],
    },
    nextActions: nextActions({ flagshipEnabled, forgeEnabled, whyAvailable, rsiEnabled: input.flags.rsiEnabled === true }),
  } satisfies FrameworkStatusToolResult;
}

function legacyRuntimeOrganManifest(
  flagshipEnabled: boolean,
  forgeEnabled: boolean,
): ChatRuntimeOrganManifest {
  return {
    contextManager: flagshipEnabled,
    metacognition: flagshipEnabled,
    curiosity: flagshipEnabled,
    toolSkill: flagshipEnabled,
    embodiedToolLoop: flagshipEnabled,
    foraging: flagshipEnabled,
    pressure: flagshipEnabled,
    embodiment: flagshipEnabled,
    embodiedCuriosity: flagshipEnabled,
    contextRot: true,
    toolForgeEngine: forgeEnabled,
  };
}

function runtimeToolNames(
  tools: readonly ToolDefinition[],
  manifest: ChatRuntimeCapabilityManifest | undefined,
): Set<string> {
  return new Set([
    ...tools.map((tool) => tool.name),
    ...(manifest?.tools ?? []),
  ]);
}

function flagshipStates(organs: ChatRuntimeOrganManifest): boolean[] {
  return [
    organs.contextManager,
    organs.metacognition,
    organs.curiosity,
    organs.toolSkill,
    organs.embodiedToolLoop,
    organs.foraging,
    organs.pressure,
    organs.embodiment,
    organs.embodiedCuriosity,
  ];
}

function latestWorkflowFrameworkStatus(
  receipt: ChatWorkflowTurnReceipt | undefined,
  posture: {
    readonly flagshipEnabled: boolean;
    readonly forgeEnabled: boolean;
    readonly rsiEnabled: boolean;
    readonly whyAvailable: boolean;
    readonly lastRunId?: string;
    readonly lastTraceEvents: number;
  },
): JsonObject {
  if (receipt === undefined) {
    return latestWorkflowStatusBase(receipt);
  }
  const workflowSignals = workflowReceiptSignals(
    receipt,
    /framework|runtime|organ|rsi|recursive|self-improv|forge|tool-skill|metacognition|forag|causal|why|eval|context|learning|autonomy/iu,
  );
  return {
    ...latestWorkflowStatusBase(receipt),
    frameworkEvidence: {
      workflowSignals,
      planningContextMentionsFramework: workflowSignals.length > 0,
      currentFlagshipOrgansEnabled: posture.flagshipEnabled,
      currentRsiEnabled: posture.rsiEnabled,
      currentForgeEnabled: posture.forgeEnabled,
      currentWhyAvailable: posture.whyAvailable,
      currentLastRunId: posture.lastRunId ?? null,
      currentLastTraceEvents: posture.lastTraceEvents,
      contentIncluded: false,
    },
  };
}

function present(names: ReadonlySet<string>, candidates: readonly string[]): string[] {
  return candidates.filter((name) => names.has(name));
}

function nextActions(input: {
  readonly flagshipEnabled: boolean;
  readonly forgeEnabled: boolean;
  readonly whyAvailable: boolean;
  readonly rsiEnabled: boolean;
}): string[] {
  return [
    ...(input.flagshipEnabled ? ["Use framework organs as runtime support; do not claim they produced evidence unless receipts show it."] : ["Flagship organs are incomplete, off, or unknown; do not claim metacognition/foraging/tool-skill assistance."]),
    ...(input.forgeEnabled ? ["Use forge_tool only when an actual missing capability requires a new test-gated tool."] : ["Forge is disabled; do not claim new runtime tools can be forged this session."]),
    ...(input.whyAvailable ? ["Use /why --json or why evidence only for the latest traced turn."] : ["No traced turn is available for causal attribution yet."]),
    ...(input.rsiEnabled ? ["RSI is opt-in and active; treat self-improvement as governed and receipt-backed."] : ["RSI is off; do not claim recursive self-improvement is active."]),
  ];
}
