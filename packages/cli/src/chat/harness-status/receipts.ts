import {
  DEFAULT_VERIFIED_QUORUM,
  HARNESS_OS_PLANES,
  MEMORY_ALLOWED_ORACLE_KINDS,
  RELEASE_ALLOWED_ORACLE_KINDS,
  TOOL_ADMISSION_ALLOWED_ORACLE_KINDS,
  TOOL_ADMISSION_VERIFIER_ID,
  type JsonObject,
  type ToolDefinition,
} from "@omega/core";
import {
  summarizeRunActivity,
  type ChatRunActivitySnapshot,
  type ChatRunTurnRecord,
} from "../run-activity-ledger.js";
import { latestWorkflowStatusBase, workflowReceiptSignals } from "../workflow-status-evidence.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import {
  CHAT_HARNESS_STATUS_TOOL_PROTOCOL,
  type HarnessStatusFlags,
  type HarnessStatusToolResult,
} from "./types.js";

interface HarnessStatusReceiptInput {
  readonly workspaceRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly tools: readonly ToolDefinition[];
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
  readonly runActivity?: ChatRunActivitySnapshot;
  readonly flags: HarnessStatusFlags;
}

/**
 * X-6 (b) — `thisRun`. The core runtime's per-run `toolResults` accumulator fed the screen and the
 * evals but was never offered to the model, so "i asked status, it canno reply" was literally true.
 * A surface that observes the run supplies its snapshot here; a surface that does not says so in one
 * sentence rather than leaving the field absent (an absent field reads as "nothing happened").
 */
function thisRunStatus(activity: ChatRunActivitySnapshot | undefined): JsonObject {
  if (activity === undefined) {
    return {
      observed: false,
      summary:
        "This surface does not report live run activity. Do not claim what this session has or has " +
        "not done from this receipt; say the run ledger is unavailable here.",
    };
  }
  return {
    observed: true,
    protocol: activity.protocol,
    summary: summarizeRunActivity(activity),
    turnsStarted: activity.turnsStarted,
    toolCallsStarted: activity.toolCallsStarted,
    toolCallsSettled: activity.toolCallsSettled,
    toolCallsFailed: activity.toolCallsFailed,
    inFlightTools: [...activity.inFlightTools],
    ...(activity.current !== undefined ? { current: runTurnStatus(activity.current) } : {}),
    recentTurns: activity.recentTurns.map(runTurnStatus),
    ...(activity.lastError !== undefined ? { lastError: activity.lastError } : {}),
    note: activity.note,
  };
}

function runTurnStatus(turn: ChatRunTurnRecord): JsonObject {
  return {
    turn: turn.turn,
    state: turn.state,
    request: turn.request,
    startedAt: turn.startedAt,
    toolsStarted: turn.toolsStarted,
    toolsSettled: turn.toolsSettled,
    toolsFailed: turn.toolsFailed,
    tools: turn.tools.map((tool) => ({
      name: tool.name,
      ok: tool.ok,
      ...(tool.error !== undefined ? { error: tool.error } : {}),
      ...(tool.elapsedMs !== undefined ? { elapsedMs: tool.elapsedMs } : {}),
      ...(tool.via !== undefined ? { via: tool.via } : {}),
    })),
    ...(turn.droppedToolRecords !== undefined ? { droppedToolRecords: turn.droppedToolRecords } : {}),
    ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
    ...(turn.route !== undefined ? { route: turn.route } : {}),
    ...(turn.agents !== undefined ? { agents: turn.agents } : {}),
    ...(turn.error !== undefined ? { error: turn.error } : {}),
  };
}

export function harnessStatusReceipt(input: HarnessStatusReceiptInput): HarnessStatusToolResult {
  const toolNames = new Set(input.tools.map((tool) => tool.name));
  const runtimeAttached = input.flags.harnessRuntimeAttached === true;
  const durableRuntime = input.flags.durableRuntime === true;
  return {
    ok: true,
    protocol: CHAT_HARNESS_STATUS_TOOL_PROTOCOL,
    capability: "Harness OS reality and promotion status",
    projectId: input.projectId,
    sessionId: input.sessionId,
    workspaceRoot: input.workspaceRoot,
    runtime: {
      attachedToChat: runtimeAttached,
      durable: durableRuntime,
      durableRoot: input.flags.durableRoot ?? null,
      createHarnessOsComposition: true,
      planes: [...HARNESS_OS_PLANES],
      note: runtimeAttached
        ? "This chat session reports a live Harness OS runtime attachment."
        : "Harness OS kernels are available in @omega/core, but this chat session is not booted through createHarnessOs.",
    },
    realityKernel: {
      available: true,
      receiptProtocol: "GroundTruthReceipt",
      contractProtocol: "GroundTruthContract",
      commandOracleDefault: true,
      quorum: {
        available: true,
        defaultPolicy: { ...DEFAULT_VERIFIED_QUORUM },
        concurrentAgreementPath: true,
        unconditionalFailureVeto: true,
        failClosedInsufficientOracle: true,
        refutationOracleSupported: true,
        sandboxExecutePortSupported: true,
      },
    },
    promotionKernel: {
      available: true,
      antiTheaterRules: true,
      durableLedger: true,
      verifiedReleasePromotion: true,
      verifiedMemoryPromotion: true,
      governedToolAdmission: true,
      terminalEnforcementSeam: "promotion kernel decision -> release/memory/tool admission seam",
    },
    verifiedPaths: {
      release: {
        available: true,
        commandRequired: true,
        noQuorumOptOut: true,
        allowedOracleKinds: [...RELEASE_ALLOWED_ORACLE_KINDS],
      },
      memory: {
        available: true,
        commandRequired: true,
        noQuorumOptOut: true,
        allowedOracleKinds: [...MEMORY_ALLOWED_ORACLE_KINDS],
      },
      toolAdmission: {
        available: true,
        verifierId: TOOL_ADMISSION_VERIFIER_ID,
        allowedOracleKinds: [...TOOL_ADMISSION_ALLOWED_ORACLE_KINDS],
        empowermentProbeGate: true,
        recordsPromoteAndRefusal: true,
      },
    },
    chatVisibility: {
      toolVisible: toolNames.has("harness_status"),
      organismStatusVisible: toolNames.has("organism_status"),
      frameworkStatusVisible: toolNames.has("framework_status"),
      workflowStatusVisible: toolNames.has("workflow_status"),
    },
    thisRun: thisRunStatus(input.runActivity),
    latestWorkflow: latestWorkflowHarnessStatus(input.lastWorkflowReceipt, { runtimeAttached }),
    commands: {
      harness: "harness_status",
      organism: "organism_status",
      framework: "framework_status",
      workflow: "workflow_status",
      osStatus: "/os/status when the Harness OS daemon/control plane is serving",
    },
    nextActions: nextActions({
      runtimeAttached,
      durableRuntime,
      ...(input.runActivity !== undefined ? { runActivity: input.runActivity } : {}),
    }),
    safety: {
      readOnly: true,
      startsModelTurn: false,
      bootsHarnessRuntime: false,
      runsRealityVerification: false,
      promotesMemory: false,
      promotesRelease: false,
      admitsTools: false,
      mutatesLedger: false,
      readsFiles: false,
      writes: false,
      probesNetwork: false,
    },
  } satisfies HarnessStatusToolResult;
}

function latestWorkflowHarnessStatus(
  receipt: ChatWorkflowTurnReceipt | undefined,
  posture: { readonly runtimeAttached: boolean },
): JsonObject {
  if (receipt === undefined) {
    return latestWorkflowStatusBase(receipt);
  }
  const workflowSignals = workflowReceiptSignals(
    receipt,
    /harness|reality|ground.truth|promotion|quorum|oracle|refut|proof|receipt|verified|release|memory|tool.admission|ledger/iu,
  );
  return {
    ...latestWorkflowStatusBase(receipt),
    harnessEvidence: {
      workflowSignals,
      planningContextMentionsHarness: workflowSignals.length > 0,
      currentRuntimeAttached: posture.runtimeAttached,
      contentIncluded: false,
    },
  };
}

function nextActions(input: {
  readonly runtimeAttached: boolean;
  readonly durableRuntime: boolean;
  readonly runActivity?: ChatRunActivitySnapshot;
}): string[] {
  return [
    ...(input.runActivity !== undefined
      ? [`Answer status questions about this session from thisRun: ${summarizeRunActivity(input.runActivity)}`]
      : []),
    ...(input.runtimeAttached
      ? ["Use Harness OS promotion claims only when the relevant verified path receipt is present."]
      : ["Do not claim live Harness OS runtime actuation from this chat session; harness_status reports kernel availability unless attachedToChat is true."]),
    ...(input.durableRuntime
      ? ["Durable Harness OS runtime is attached; still require fresh GroundTruthReceipt evidence for promotion claims."]
      : ["Do not claim durable Harness OS state/ledger persistence for this chat session unless runtime.durable is true."]),
    "For durable memory, release, or tool admission claims, require fresh reality verification plus a promotion-kernel decision; do not rely on self-report or sibling consensus.",
  ];
}
