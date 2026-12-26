import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { offeredCommandLine } from "./command-retirement.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { buildMessagingHandoffPath, type ChatMessagingHandoffPath } from "./connection-surface.js";
import type { ChatContextSnapshot } from "./status-formatters.js";
import type { ChatProjectInstructionStatus } from "./project-instructions.js";
import {
  buildChatRouteCommandPolicy,
  type ChatRouteCommandPolicy
} from "./route-command-policy.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatCommandIo } from "./types.js";
import { truncateText, writeOut } from "./utils.js";
import { goOnCommand, onNextLine } from "./go-on-command.js";

const HANDOFF_PROTOCOL = "omega-chat-handoff/v0";
const HANDOFF_ALIASES = ["/handover"] as const;
const RECAP_PROTOCOL = "omega-chat-recap/v0";
const RECAP_ALIASES = ["/summary"] as const;
const HANDOFF_ACCEPTANCE_PROTOCOL = "omega-chat-handoff-acceptance/v0";
const HANDOFF_NEXT_PROTOCOL = "omega-chat-handoff-next/v0";
const HANDOFF_REVIEW_RECOVERY_PROTOCOL = "omega-chat-handoff-review-recovery/v0";
const HANDOFF_NEXT_MODES = ["next", "repair", "progress", "todo"] as const;
const ACCEPTANCE_WORKFLOW_COMMAND = "/workflow m1 --json";
const ACCEPTANCE_GUIDE_COMMAND = "/acceptance --json";
const RELEASE_COMMAND = "/release --json";
const RELEASE_RUN_COMMAND = "/release run --json";
const RELEASE_EVIDENCE_COMMAND = "/release evidence --json";
const RELEASE_PACKAGE_COMMAND = "/release package --json";
const RELEASE_PACKAGE_PROOF_COMMAND = "/release package-proof --json";
const RELEASE_PACKAGE_EVIDENCE_COMMAND = "/release package-evidence --json";
const CONTEXT_DIFF_COMMAND = "/workflow context-diff --json";
const DIFF_REVIEW_COMMAND = "/diff --json";
const EDIT_RECOVERY_COMMANDS = ["/undo --json", "/redo --json"] as const;
const TEST_VERIFY_COMMAND = "/test [command]";
const M1_RELEASE_HANDOFF_PACKAGE_PROTOCOL = "omega-chat-m1-release-handoff-package/v0";
const M1_RELEASE_HANDOFF_PACKAGE_PATH = "release.handoffPackage";
const M1_RELEASE_HANDOFF_PACKAGE_COMMANDS = CHAT_MANUAL_HANDOFF_COMMANDS;
const M1_RELEASE_PACKAGE_SEQUENCE_PROTOCOL = "omega-chat-m1-release-package-sequence/v0";
const M1_RELEASE_PACKAGE_SEQUENCE_PATH = "releasePackage.finalSequence";
const M1_RELEASE_PACKAGE_SEQUENCE_COMMANDS = [
  RELEASE_RUN_COMMAND,
  RELEASE_EVIDENCE_COMMAND,
  RELEASE_PACKAGE_COMMAND,
  RELEASE_PACKAGE_PROOF_COMMAND,
  RELEASE_PACKAGE_EVIDENCE_COMMAND,
  ...M1_RELEASE_HANDOFF_PACKAGE_COMMANDS
] as const;

type HandoffNextMode = typeof HANDOFF_NEXT_MODES[number];

export interface ChatHandoffCost {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
  readonly priced: boolean;
}

export interface ChatM1ReleaseHandoffPackageReference {
  readonly protocol: typeof M1_RELEASE_HANDOFF_PACKAGE_PROTOCOL;
  readonly command: typeof RELEASE_COMMAND;
  readonly path: typeof M1_RELEASE_HANDOFF_PACKAGE_PATH;
  readonly packageCommands: typeof M1_RELEASE_HANDOFF_PACKAGE_COMMANDS;
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatM1ReleasePackageSequenceReference {
  readonly protocol: typeof M1_RELEASE_PACKAGE_SEQUENCE_PROTOCOL;
  readonly command: typeof RELEASE_PACKAGE_COMMAND;
  readonly path: typeof M1_RELEASE_PACKAGE_SEQUENCE_PATH;
  readonly commands: typeof M1_RELEASE_PACKAGE_SEQUENCE_COMMANDS;
  readonly afterRunProofCommand: typeof RELEASE_PACKAGE_COMMAND;
  readonly runnerDisposition: "after-run-proof";
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatHandoffReviewRecoveryCommands {
  readonly protocol: typeof HANDOFF_REVIEW_RECOVERY_PROTOCOL;
  readonly sourceReceipt: "omega-chat-diff-review/v0";
  readonly contextCommand: typeof CONTEXT_DIFF_COMMAND;
  readonly inspectCommand: typeof DIFF_REVIEW_COMMAND;
  readonly recoverCommands: typeof EDIT_RECOVERY_COMMANDS;
  readonly verifyCommands: readonly [typeof TEST_VERIFY_COMMAND];
  readonly commands: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly editRecoveryCommandsRun: false;
  };
}

export interface ChatHandoffReceipt {
  readonly protocol: typeof HANDOFF_PROTOCOL;
  readonly generatedAt: string;
  readonly session: {
    readonly id: string;
    readonly project: string;
    readonly workspace: string;
    readonly resumeCommand: string; /** What cannot stand in that command. */ readonly resumeNote?: string;
  };
  readonly runtime: {
    readonly model: string;
    readonly provider: string;
    readonly turns: number;
    readonly historyMessages: number;
    readonly cost: {
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly usd?: number;
    };
  };
  readonly instructions: {
    readonly status: ChatProjectInstructionStatus["status"];
    readonly appliedChars: number;
    readonly sourceCount: number;
    readonly sources: readonly {
      readonly title: string;
      readonly kind: string;
      readonly path?: string;
      readonly included: boolean;
      readonly truncated?: boolean;
    }[];
    readonly command: "/instructions --json";
  };
  readonly context: {
    readonly pinnedContexts: number;
    readonly sourceRefs: number;
    readonly omittedItems: number;
    readonly estimatedHistoryTokens: number;
    readonly contextPack: ChatContextSnapshot["contextPack"];
    readonly lastUser?: string;
    readonly lastAssistant?: string;
    readonly command: "/context --json";
  };
  readonly background: {
    readonly total: number;
    readonly running: number;
    readonly done: number;
    readonly failed: number;
    readonly stale: number;
    readonly cancelled: number;
    readonly command: "/tasks --json";
  };
  readonly acceptance: {
    readonly protocol: typeof HANDOFF_ACCEPTANCE_PROTOCOL;
    readonly milestone: "M-1 usable terminal chat layer";
    readonly readinessCommand: "/readiness --json";
    readonly releaseCommand: typeof RELEASE_COMMAND;
    readonly releaseRunCommand: typeof RELEASE_RUN_COMMAND;
    readonly releaseEvidenceCommand: typeof RELEASE_EVIDENCE_COMMAND;
    readonly releasePackageCommand: typeof RELEASE_PACKAGE_COMMAND;
    readonly workflowCommand: typeof ACCEPTANCE_WORKFLOW_COMMAND;
    readonly acceptanceGuideCommand: typeof ACCEPTANCE_GUIDE_COMMAND;
    /** @deprecated Use acceptanceGuideCommand. /acceptance is a workflow-guide alias, not an executor. */
    readonly acceptanceCommand: typeof ACCEPTANCE_GUIDE_COMMAND;
    readonly completionCommand: "/handoff --json";
    readonly evidenceCommands: readonly string[];
  };
  readonly releaseHandoffPackage: ChatM1ReleaseHandoffPackageReference;
  readonly releasePackageSequence: ChatM1ReleasePackageSequenceReference;
  readonly messagingHandoff: ChatMessagingHandoffPath;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly next: readonly string[];
}

export interface ChatRecapReceipt {
  readonly protocol: typeof RECAP_PROTOCOL;
  readonly command: "/recap --json";
  readonly aliases: readonly ["/summary --json"];
  readonly sourceCommand: "/handoff --json";
  readonly status: "ready" | "needs-work";
  readonly summary: string;
  readonly session: Pick<ChatHandoffReceipt["session"], "id" | "project" | "workspace" | "resumeCommand">;
  readonly runtime: Pick<ChatHandoffReceipt["runtime"], "model" | "provider" | "turns" | "historyMessages" | "cost">;
  readonly instructions: Pick<ChatHandoffReceipt["instructions"], "status" | "sourceCount" | "command">;
  readonly context: {
    readonly pinnedContexts: number;
    readonly sourceRefs: number;
    readonly omittedItems: number;
    readonly estimatedHistoryTokens: number;
    readonly contextPackStatus: ChatHandoffReceipt["context"]["contextPack"]["status"];
    readonly command: "/context --json";
  };
  readonly background: Pick<ChatHandoffReceipt["background"], "total" | "running" | "done" | "failed" | "stale" | "cancelled" | "command">;
  readonly lastTurn?: {
    readonly user?: string;
    readonly assistant?: string;
    readonly truncated: boolean;
  };
  readonly releasePackageSequence: ChatM1ReleasePackageSequenceReference;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly commands: {
    readonly fullHandoff: "/handoff --json";
    readonly handoffNext: "/handoff next --json";
    readonly copyContext: "/copy-context --json";
    readonly sessions: "/sessions --json";
    readonly release: typeof RELEASE_COMMAND;
    readonly releasePackage: typeof RELEASE_PACKAGE_COMMAND;
    readonly releaseNotes: "/release notes --json";
  };
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly modelSummaryCall: false;
  };
}

export interface ChatHandoffNextReceipt {
  readonly protocol: typeof HANDOFF_NEXT_PROTOCOL;
  readonly command: "/handoff next --json";
  readonly aliases: readonly ["/handoff repair --json", "/handoff progress --json", "/handoff todo --json"];
  readonly sourceCommand: "/handoff --json";
  readonly releaseHandoffPackage: ChatM1ReleaseHandoffPackageReference;
  readonly releasePackageSequence: ChatM1ReleasePackageSequenceReference;
  readonly status: "needs-work" | "ready";
  readonly m1Blocker: boolean;
  readonly session: Pick<ChatHandoffReceipt["session"], "id" | "project" | "workspace" | "resumeCommand">;
  readonly runtime: Pick<ChatHandoffReceipt["runtime"], "turns" | "historyMessages">;
  readonly instructions: Pick<ChatHandoffReceipt["instructions"], "status" | "sourceCount" | "command">;
  readonly context: {
    readonly pinnedContexts: number;
    readonly sourceRefs: number;
    readonly omittedItems: number;
    readonly contextPackStatus: ChatContextSnapshot["contextPack"]["status"];
    readonly command: "/context --json";
  };
  readonly background: Pick<ChatHandoffReceipt["background"], "total" | "running" | "done" | "failed" | "stale" | "cancelled" | "command">;
  readonly evidence: readonly string[];
  readonly nextCommand: "/workflow context-diff --json" | "/copy-context --json";
  readonly reviewRecovery: ChatHandoffReviewRecoveryCommands;
  readonly commandGroups: {
    readonly inspect: readonly string[];
    readonly createWork: readonly string[];
    readonly reviewRecovery: readonly string[];
    readonly packageHandoff: readonly string[];
    readonly reviewM1: readonly string[];
    /** @deprecated Use reviewM1. This group opens readiness, release, and workflow-guide receipts; it does not execute acceptance. */
    readonly proveM1: readonly string[];
  };
  readonly bridge: ChatHandoffRemediationBridge;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatHandoffRemediationBridge {
  readonly protocol: "omega-chat-handoff-remediation-bridge/v0";
  readonly command: "/handoff next --json";
  readonly sourceCommand: "/handoff --json";
  readonly status: ChatHandoffNextReceipt["status"];
  readonly m1Blocker: boolean;
  readonly nextCommand: ChatHandoffNextReceipt["nextCommand"];
  readonly counts: {
    readonly turns: number;
    readonly historyMessages: number;
    readonly pinnedContexts: number;
    readonly sourceRefs: number;
    readonly completedBackgroundTasks: number;
    readonly cancelledBackgroundTasks: number;
  };
  readonly commandQueue: {
    readonly mode: "handoff-remediation";
    readonly commands: readonly string[];
    readonly inspectCommands: readonly string[];
    readonly createWorkCommands: readonly string[];
    readonly releaseProofCommands: readonly string[];
    readonly packageCommands: readonly string[];
    readonly reviewRecoveryCommands: readonly string[];
    readonly editRecoveryCommands: readonly string[];
    readonly clipboardCommands: readonly string[];
    readonly modelWorkflowCommands: readonly string[];
    readonly commandRunnerCommands: readonly string[];
    readonly commandPolicy: ChatRouteCommandPolicy;
    readonly topLevelCommandNotRun: true;
  };
  readonly commandPlans: readonly ChatHandoffRemediationCommandPlan[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly commandExecution: false;
    readonly topLevelCommandNotRun: true;
    readonly handoffPackageCommandsRun: false;
    readonly clipboardWritten: false;
  };
}

export interface ChatHandoffRemediationCommandPlan {
  readonly position: number;
  readonly command: string;
  readonly disposition:
    | "safe-inspect"
    | "requires-model-workflow"
    | "requires-command-runner"
    | "requires-edit-recovery"
    | "requires-release-proof-execution"
    | "requires-clipboard";
  readonly kind:
    | "chat-command-only"
    | "model-workflow"
    | "chat-command-runner"
    | "edit-recovery"
    | "release-proof-execution"
    | "clipboard-side-effect";
  readonly reason: string;
  readonly execution: "not-run";
}

export interface HandoffSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly buildReceipt: () => ChatHandoffReceipt;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface BuildHandoffReceiptInput {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly model: string;
  readonly providerId: string;
  readonly turns: number;
  readonly historyMessages: number;
  readonly cost: ChatHandoffCost;
  readonly context: ChatContextSnapshot;
  readonly projectInstructions: ChatProjectInstructionStatus;
}

export function createHandoffSlashCommand<Ctx>(input: HandoffSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/handoff",
    aliases: HANDOFF_ALIASES,
    summary: "deterministic session handoff for another engineer",
    match: (line) => handoffCommandTokenMatches(line),
    source: "builtin",
    run: (line) => {
      const parsed = parseHandoffArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatHandoffArgumentError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      const receipt = buildWorkflowAwareHandoffReceipt(input);
      writeOut(input.io, parsed.mode === "next"
        ? formatHandoffNextReceipt(receipt, parsed.json)
        : formatHandoffReceipt(receipt, parsed.json));
    }
  };
}

export function createRecapSlashCommand<Ctx>(input: HandoffSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/recap",
    aliases: RECAP_ALIASES,
    summary: "deterministic session recap from local handoff evidence",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseRecapArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatRecapArgumentError(line, parsed.token, parsed.args, parsed.json));
        return;
      }
      writeOut(input.io, formatRecapReceipt(buildRecapReceipt(buildWorkflowAwareHandoffReceipt(input)), parsed.json));
    }
  };
}

function buildWorkflowAwareHandoffReceipt(input: HandoffSlashCommandInput): ChatHandoffReceipt {
  const receipt = input.buildReceipt();
  return input.getLastWorkflowReceipt !== undefined
    ? { ...receipt, workflow: buildWorkflowCockpitSummary(input.getLastWorkflowReceipt()) }
    : receipt;
}

export function buildHandoffReceipt(input: BuildHandoffReceiptInput): ChatHandoffReceipt {
  const backgroundCounts = countBackground(input.context.backgroundTasks);
  const goOn = goOnCommand({ workspace: input.workspaceRoot, session: input.sessionId });
  return {
    protocol: HANDOFF_PROTOCOL,
    generatedAt: new Date().toISOString(),
    session: {
      id: input.sessionId,
      project: input.projectId,
      workspace: input.workspaceRoot,
      resumeCommand: goOn.command, ...(goOn.note !== "" ? { resumeNote: goOn.note } : {})
    },
    runtime: {
      model: input.model,
      provider: input.providerId,
      turns: input.turns,
      historyMessages: input.historyMessages,
      cost: {
        inputTokens: input.cost.inputTokens,
        outputTokens: input.cost.outputTokens,
        ...(input.cost.priced ? { usd: Number(input.cost.usd.toFixed(4)) } : {})
      }
    },
    instructions: {
      status: input.projectInstructions.status,
      appliedChars: input.projectInstructions.appliedChars,
      sourceCount: input.projectInstructions.sources.length,
      sources: input.projectInstructions.sources.map((source) => ({
        title: source.title,
        kind: source.kind,
        ...(source.path !== undefined ? { path: source.path } : {}),
        included: source.included,
        ...(source.truncated === true ? { truncated: true } : {})
      })),
      command: "/instructions --json"
    },
    context: {
      pinnedContexts: input.context.pinnedContexts.length,
      sourceRefs: input.context.sourceRefs.length,
      omittedItems: input.context.budget.omittedItems,
      estimatedHistoryTokens: input.context.budget.estimatedHistoryTokens,
      contextPack: input.context.contextPack,
      ...(input.context.lastUser !== undefined ? { lastUser: input.context.lastUser } : {}),
      ...(input.context.lastAssistant !== undefined ? { lastAssistant: input.context.lastAssistant } : {}),
      command: "/context --json"
    },
    background: {
      ...backgroundCounts,
      command: "/tasks --json"
    },
    acceptance: {
      protocol: HANDOFF_ACCEPTANCE_PROTOCOL,
      milestone: "M-1 usable terminal chat layer",
      readinessCommand: "/readiness --json",
      releaseCommand: RELEASE_COMMAND,
      releaseRunCommand: RELEASE_RUN_COMMAND,
      releaseEvidenceCommand: RELEASE_EVIDENCE_COMMAND,
      releasePackageCommand: RELEASE_PACKAGE_COMMAND,
      workflowCommand: ACCEPTANCE_WORKFLOW_COMMAND,
      acceptanceGuideCommand: ACCEPTANCE_GUIDE_COMMAND,
      acceptanceCommand: ACCEPTANCE_GUIDE_COMMAND,
      completionCommand: "/handoff --json",
      evidenceCommands: [
        "/readiness --json",
        RELEASE_COMMAND,
        RELEASE_RUN_COMMAND,
        RELEASE_EVIDENCE_COMMAND,
        RELEASE_PACKAGE_COMMAND,
        RELEASE_PACKAGE_PROOF_COMMAND,
        RELEASE_PACKAGE_EVIDENCE_COMMAND,
        ACCEPTANCE_WORKFLOW_COMMAND,
        ...CHAT_MANUAL_HANDOFF_COMMANDS
      ]
    },
    releaseHandoffPackage: m1ReleaseHandoffPackageReference(),
    releasePackageSequence: m1ReleasePackageSequenceReference(),
    messagingHandoff: buildMessagingHandoffPath(),
    next: [
      "/handoff next --json",
      "/readiness --json",
      RELEASE_COMMAND,
      RELEASE_RUN_COMMAND,
      RELEASE_EVIDENCE_COMMAND,
      RELEASE_PACKAGE_COMMAND,
      RELEASE_PACKAGE_PROOF_COMMAND,
      RELEASE_PACKAGE_EVIDENCE_COMMAND,
      ACCEPTANCE_WORKFLOW_COMMAND,
      "/health --json",
      "/context --json",
      "/instructions --json",
      "/tasks --json",
      "/sessions --json"
    ]
  };
}

export function buildHandoffNextReceipt(receipt: ChatHandoffReceipt): ChatHandoffNextReceipt {
  const handoffEvidence = handoffEvidenceSummary(receipt);
  const reviewRecovery = handoffReviewRecoveryCommands();
  const reviewM1 = [
    "/blockers --json",
    "/readiness --json",
    RELEASE_COMMAND,
    RELEASE_RUN_COMMAND,
    RELEASE_EVIDENCE_COMMAND,
    RELEASE_PACKAGE_COMMAND,
    RELEASE_PACKAGE_PROOF_COMMAND,
    RELEASE_PACKAGE_EVIDENCE_COMMAND,
    ACCEPTANCE_WORKFLOW_COMMAND
  ] as const;
  const status = handoffEvidence.ready ? "ready" : "needs-work";
  const m1Blocker = !handoffEvidence.ready;
  const nextCommand = handoffEvidence.ready ? "/copy-context --json" : CONTEXT_DIFF_COMMAND;
  const commandGroups = {
    inspect: ["/status --json", "/sessions --json", "/context --json", "/copy-context --json"],
    createWork: [CONTEXT_DIFF_COMMAND, "/code <task>", TEST_VERIFY_COMMAND, DIFF_REVIEW_COMMAND],
    reviewRecovery: reviewRecovery.commands,
    packageHandoff: CHAT_MANUAL_HANDOFF_COMMANDS,
    reviewM1,
    proveM1: reviewM1
  } as const;
  return {
    protocol: HANDOFF_NEXT_PROTOCOL,
    command: "/handoff next --json",
    aliases: ["/handoff repair --json", "/handoff progress --json", "/handoff todo --json"],
    sourceCommand: "/handoff --json",
    releaseHandoffPackage: m1ReleaseHandoffPackageReference(),
    releasePackageSequence: m1ReleasePackageSequenceReference(),
    status,
    m1Blocker,
    session: {
      id: receipt.session.id,
      project: receipt.session.project,
      workspace: receipt.session.workspace,
      resumeCommand: receipt.session.resumeCommand
    },
    runtime: {
      turns: receipt.runtime.turns,
      historyMessages: receipt.runtime.historyMessages
    },
    instructions: {
      status: receipt.instructions.status,
      sourceCount: receipt.instructions.sourceCount,
      command: receipt.instructions.command
    },
    context: {
      pinnedContexts: receipt.context.pinnedContexts,
      sourceRefs: receipt.context.sourceRefs,
      omittedItems: receipt.context.omittedItems,
      contextPackStatus: receipt.context.contextPack.status,
      command: receipt.context.command
    },
    background: receipt.background,
    evidence: handoffEvidence.evidence,
    nextCommand,
    reviewRecovery,
    commandGroups,
    bridge: buildHandoffRemediationBridge(receipt, status, m1Blocker, nextCommand, commandGroups),
    ...(receipt.workflow !== undefined ? { workflow: receipt.workflow } : {}),
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildHandoffRemediationBridge(
  receipt: ChatHandoffReceipt,
  status: ChatHandoffNextReceipt["status"],
  m1Blocker: boolean,
  nextCommand: ChatHandoffNextReceipt["nextCommand"],
  commandGroups: ChatHandoffNextReceipt["commandGroups"]
): ChatHandoffRemediationBridge {
  const commands = dedupe([
    ...commandGroups.inspect,
    ...commandGroups.createWork,
    ...commandGroups.reviewRecovery,
    ...commandGroups.packageHandoff,
    ...commandGroups.reviewM1
  ]);
  const commandPlans = commands.map(handoffRemediationCommandPlan);
  return {
    protocol: "omega-chat-handoff-remediation-bridge/v0",
    command: "/handoff next --json",
    sourceCommand: "/handoff --json",
    status,
    m1Blocker,
    nextCommand,
    counts: {
      turns: receipt.runtime.turns,
      historyMessages: receipt.runtime.historyMessages,
      pinnedContexts: receipt.context.pinnedContexts,
      sourceRefs: receipt.context.sourceRefs,
      completedBackgroundTasks: receipt.background.done,
      cancelledBackgroundTasks: receipt.background.cancelled
    },
    commandQueue: {
      mode: "handoff-remediation",
      commands,
      inspectCommands: commandPlans
        .filter((plan) => plan.disposition === "safe-inspect")
        .map((plan) => plan.command),
      createWorkCommands: commandGroups.createWork,
      releaseProofCommands: commandPlans
        .filter((plan) => plan.disposition === "requires-release-proof-execution")
        .map((plan) => plan.command),
      packageCommands: commandGroups.packageHandoff,
      reviewRecoveryCommands: commandGroups.reviewRecovery,
      editRecoveryCommands: commandPlans
        .filter((plan) => plan.disposition === "requires-edit-recovery")
        .map((plan) => plan.command),
      clipboardCommands: commandPlans
        .filter((plan) => plan.disposition === "requires-clipboard")
        .map((plan) => plan.command),
      modelWorkflowCommands: commandPlans
        .filter((plan) => plan.disposition === "requires-model-workflow")
        .map((plan) => plan.command),
      commandRunnerCommands: commandPlans
        .filter((plan) => plan.disposition === "requires-command-runner")
        .map((plan) => plan.command),
      commandPolicy: buildChatRouteCommandPolicy(commands),
      topLevelCommandNotRun: true
    },
    commandPlans,
    safety: {
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      commandExecution: false,
      topLevelCommandNotRun: true,
      handoffPackageCommandsRun: false,
      clipboardWritten: false
    }
  };
}

function handoffRemediationCommandPlan(command: string, index: number): ChatHandoffRemediationCommandPlan {
  const position = index + 1;
  const token = slashToken(command);
  if (token === "/code") {
    return {
      position,
      command,
      disposition: "requires-model-workflow",
      kind: "model-workflow",
      reason: "starts a coding model workflow only when the operator runs it",
      execution: "not-run"
    };
  }
  if (token === "/test") {
    return {
      position,
      command,
      disposition: "requires-command-runner",
      kind: "chat-command-runner",
      reason: "runs a configured test or shell command only when the operator runs it",
      execution: "not-run"
    };
  }
  if (token === "/undo" || token === "/redo") {
    return {
      position,
      command,
      disposition: "requires-edit-recovery",
      kind: "edit-recovery",
      reason: "reverts or reapplies recent file edits only when the operator runs it",
      execution: "not-run"
    };
  }
  if (token === "/copy-context") {
    return {
      position,
      command,
      disposition: "requires-clipboard",
      kind: "clipboard-side-effect",
      reason: "writes a bounded handoff context to clipboard or fallback output only when run",
      execution: "not-run"
    };
  }
  if (command === RELEASE_RUN_COMMAND || command === RELEASE_PACKAGE_PROOF_COMMAND) {
    return {
      position,
      command,
      disposition: "requires-release-proof-execution",
      kind: "release-proof-execution",
      reason: "executes and persists release proof artifacts only when the operator runs it",
      execution: "not-run"
    };
  }
  return {
    position,
    command,
    disposition: "safe-inspect",
    kind: "chat-command-only",
    reason: "structured handoff, context, release, or session inspection receipt",
    execution: "not-run"
  };
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function handoffReviewRecoveryCommands(): ChatHandoffReviewRecoveryCommands {
  return {
    protocol: HANDOFF_REVIEW_RECOVERY_PROTOCOL,
    sourceReceipt: "omega-chat-diff-review/v0",
    contextCommand: CONTEXT_DIFF_COMMAND,
    inspectCommand: DIFF_REVIEW_COMMAND,
    recoverCommands: EDIT_RECOVERY_COMMANDS,
    verifyCommands: [TEST_VERIFY_COMMAND],
    commands: [
      CONTEXT_DIFF_COMMAND,
      DIFF_REVIEW_COMMAND,
      ...EDIT_RECOVERY_COMMANDS,
      TEST_VERIFY_COMMAND
    ],
    safety: {
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      editRecoveryCommandsRun: false
    }
  };
}

function m1ReleaseHandoffPackageReference(): ChatM1ReleaseHandoffPackageReference {
  return {
    protocol: M1_RELEASE_HANDOFF_PACKAGE_PROTOCOL,
    command: RELEASE_COMMAND,
    path: M1_RELEASE_HANDOFF_PACKAGE_PATH,
    packageCommands: M1_RELEASE_HANDOFF_PACKAGE_COMMANDS,
    safety: {
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function m1ReleasePackageSequenceReference(): ChatM1ReleasePackageSequenceReference {
  return {
    protocol: M1_RELEASE_PACKAGE_SEQUENCE_PROTOCOL,
    command: RELEASE_PACKAGE_COMMAND,
    path: M1_RELEASE_PACKAGE_SEQUENCE_PATH,
    commands: M1_RELEASE_PACKAGE_SEQUENCE_COMMANDS,
    afterRunProofCommand: RELEASE_PACKAGE_COMMAND,
    runnerDisposition: "after-run-proof",
    safety: {
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function handoffEvidenceSummary(receipt: ChatHandoffReceipt): { readonly ready: boolean; readonly evidence: readonly string[] } {
  const evidence = [
    `${receipt.runtime.turns} turn(s)`,
    `${receipt.runtime.historyMessages} history message(s)`,
    `${receipt.context.pinnedContexts} pinned context item(s)`,
    `${receipt.context.sourceRefs} source ref(s)`,
    `${receipt.background.done} completed background task(s)`
  ];
  return {
    ready: receipt.runtime.turns > 0 ||
      receipt.runtime.historyMessages > 0 ||
      receipt.context.pinnedContexts > 0 ||
      receipt.background.done > 0,
    evidence
  };
}

function buildRecapReceipt(receipt: ChatHandoffReceipt): ChatRecapReceipt {
  const evidence = handoffEvidenceSummary(receipt);
  const lastUser = receipt.context.lastUser !== undefined ? truncateText(receipt.context.lastUser, 240) : undefined;
  const lastAssistant = receipt.context.lastAssistant !== undefined ? truncateText(receipt.context.lastAssistant, 240) : undefined;
  const lastTurn = lastUser !== undefined || lastAssistant !== undefined
    ? {
        ...(lastUser !== undefined ? { user: lastUser } : {}),
        ...(lastAssistant !== undefined ? { assistant: lastAssistant } : {}),
        truncated: (receipt.context.lastUser?.length ?? 0) > 240 || (receipt.context.lastAssistant?.length ?? 0) > 240
      }
    : undefined;
  return {
    protocol: RECAP_PROTOCOL,
    command: "/recap --json",
    aliases: ["/summary --json"],
    sourceCommand: "/handoff --json",
    status: evidence.ready ? "ready" : "needs-work",
    summary: `Session ${receipt.session.id} has ${receipt.runtime.turns} turn(s), ${receipt.runtime.historyMessages} history message(s), ${receipt.context.pinnedContexts} pinned context item(s), and ${receipt.background.done} completed background task(s).`,
    session: receipt.session,
    runtime: receipt.runtime,
    instructions: {
      status: receipt.instructions.status,
      sourceCount: receipt.instructions.sourceCount,
      command: receipt.instructions.command
    },
    context: {
      pinnedContexts: receipt.context.pinnedContexts,
      sourceRefs: receipt.context.sourceRefs,
      omittedItems: receipt.context.omittedItems,
      estimatedHistoryTokens: receipt.context.estimatedHistoryTokens,
      contextPackStatus: receipt.context.contextPack.status,
      command: receipt.context.command
    },
    background: receipt.background,
    ...(lastTurn !== undefined ? { lastTurn } : {}),
    releasePackageSequence: receipt.releasePackageSequence,
    ...(receipt.workflow !== undefined ? { workflow: receipt.workflow } : {}),
    commands: {
      fullHandoff: "/handoff --json",
      handoffNext: "/handoff next --json",
      copyContext: "/copy-context --json",
      sessions: "/sessions --json",
      release: RELEASE_COMMAND,
      releasePackage: RELEASE_PACKAGE_COMMAND,
      releaseNotes: "/release notes --json"
    },
    next: evidence.ready
      ? ["/handoff --json", "/copy-context --json", "/sessions --json", "/release notes --json"]
      : ["/handoff next --json", "/context next --json", "/workflow context-diff --json"],
    safety: {
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      modelSummaryCall: false
    }
  };
}

export function formatRecapReceipt(receipt: ChatRecapReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ recap: receipt })}\n`;
  }
  const lastUser = receipt.lastTurn?.user !== undefined ? `    last user     ${receipt.lastTurn.user}` : undefined;
  const lastAssistant = receipt.lastTurn?.assistant !== undefined ? `    last reply    ${receipt.lastTurn.assistant}` : undefined;
  return [
    "",
    "  recap:",
    `    receipt       ${receipt.protocol}`,
    `    status        ${receipt.status}`,
    `    summary       ${receipt.summary}`,
    ...(receipt.workflow !== undefined ? [`    workflow      ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    session       ${receipt.session.id} / ${receipt.session.project}`,
    `    runtime       ${receipt.runtime.turns} turn(s) · ${receipt.runtime.historyMessages} message(s) · ${receipt.runtime.model}/${receipt.runtime.provider}`,
    `    context       ${receipt.context.pinnedContexts} pinned · ${receipt.context.sourceRefs} refs · ${receipt.context.contextPackStatus}`,
    `    background    ${receipt.background.done} done · ${receipt.background.running} running · ${receipt.background.cancelled} cancelled`,
    ...(lastUser !== undefined ? [lastUser] : []),
    ...(lastAssistant !== undefined ? [lastAssistant] : []),
    `    full handoff  ${receipt.commands.fullHandoff}`,
    // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 these lines leave out a maintainer command; --json keeps them.
    ...offeredCommandLine("    release seq   ", [receipt.releasePackageSequence.command, receipt.releasePackageSequence.path], " -> "),
    ...offeredCommandLine("    next          ", receipt.next, " -> "),
    "    safety       no model summary call · no shell · no network · no writes · do not supply credentials",
    ""
  ].join("\n");
}

function parseRecapArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean } {
  const token = slashToken(line) || "/recap";
  const rawArgs = line.trim().split(/\s+/).slice(1);
  const bodyArgs = rawArgs.filter((arg) => arg !== "--json");
  return bodyArgs.length === 0
    ? { ok: true, json: globalJson || rawArgs.includes("--json") }
    : { ok: false, token, args: rawArgs.join(" "), json: globalJson || rawArgs.includes("--json") };
}

function formatRecapArgumentError(line: string, token: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    ...(args.length > 0 ? { args } : {}),
    detail: "expected no extra arguments",
    valid: ["/recap --json", "/summary --json"],
    examples: ["/recap --json", "/summary --json", "/handoff --json"],
    next: {
      help: "/help recap",
      commandsJson: "/commands recap --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} expected no extra arguments.`,
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    "  Try: /recap --json | /summary --json",
    "  Search: /help recap",
    ""
  ].join("\n");
}

export function formatHandoffNextReceipt(receipt: ChatHandoffReceipt, json: boolean): string {
  const next = buildHandoffNextReceipt(receipt);
  if (json) {
    return `${JSON.stringify({ handoffNext: next })}\n`;
  }
  return [
    "",
    "  handoff next:",
    `    receipt        ${next.protocol}`,
    `    status         ${next.status}${next.m1Blocker ? " · blocks M-1 handoff check" : ""}`,
    ...(next.workflow !== undefined ? [`    workflow       ${formatWorkflowCockpitSummary(next.workflow)}`] : []),
    `    bridge         ${next.bridge.protocol} · ${next.bridge.status} · ${next.bridge.commandPlans.length} plans`,
    `    session        ${next.session.id} / ${next.session.project}`,
    `    runtime        ${next.runtime.turns} turn(s) · ${next.runtime.historyMessages} message(s)`,
    `    context        ${next.context.pinnedContexts} pinned · ${next.context.sourceRefs} refs · ${next.context.omittedItems} omitted`,
    `    evidence       ${next.evidence.join(" · ")}`,
    `    instructions   ${next.instructions.status} · ${next.instructions.sourceCount} source(s)`,
    `    next           ${next.nextCommand}`,
    `    inspect        ${next.commandGroups.inspect.join(" -> ")}`,
    `    create work    ${next.commandGroups.createWork.join(" -> ")}`,
    `    review/recover ${next.reviewRecovery.commands.join(" -> ")}`,
    // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 these lines leave out a maintainer command; --json keeps them.
    ...offeredCommandLine("    release pkg    ", [next.releaseHandoffPackage.command, `${next.releaseHandoffPackage.path} (${next.releaseHandoffPackage.protocol})`], " -> "),
    ...offeredCommandLine("    release seq    ", [next.releasePackageSequence.command, `${next.releasePackageSequence.path} (${next.releasePackageSequence.protocol})`], " -> "),
    ...offeredCommandLine("    package        ", next.commandGroups.packageHandoff, " -> "),
    ...offeredCommandLine("    M-1 guide      ", next.commandGroups.reviewM1, " -> "),
    "    safety        no writes · no server start · no secret reads · no live network · no model turn",
    ""
  ].join("\n");
}

export function formatHandoffReceipt(receipt: ChatHandoffReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ handoff: receipt })}\n`;
  }
  const cost = receipt.runtime.cost.usd !== undefined
    ? `${receipt.runtime.cost.inputTokens} tok in · ${receipt.runtime.cost.outputTokens} out · ~$${receipt.runtime.cost.usd.toFixed(2)}`
    : `${receipt.runtime.cost.inputTokens} tok in · ${receipt.runtime.cost.outputTokens} out`;
  const instructionSources = receipt.instructions.sources.length > 0
    ? receipt.instructions.sources
      .map((source) => `      ${source.included ? "applied" : "skipped"} ${source.title}${source.path !== undefined ? ` (${source.path})` : ""}${source.truncated === true ? " · truncated" : ""}`)
      .join("\n")
    : "      none";
  return [
    "",
    "  handoff:",
    `    generated       : ${receipt.generatedAt}`,
    ...(receipt.workflow !== undefined ? [`    workflow        : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    session/project : ${receipt.session.id} / ${receipt.session.project}`,
    `    workspace       : ${receipt.session.workspace}`,
    `    resume          : ${receipt.session.resumeCommand}${onNextLine(receipt.session.resumeNote, "                      ")}`,
    `    model/provider  : ${receipt.runtime.model} / ${receipt.runtime.provider}`,
    `    turns/history   : ${receipt.runtime.turns} turn(s), ${receipt.runtime.historyMessages} message(s)`,
    `    cost            : ${cost}`,
    `    instructions    : ${receipt.instructions.status} · ${receipt.instructions.appliedChars} chars · ${receipt.instructions.sourceCount} source(s)`,
    instructionSources,
    `    context         : ${receipt.context.pinnedContexts} pinned · ${receipt.context.sourceRefs} refs · ${receipt.context.omittedItems} omitted · ~${receipt.context.estimatedHistoryTokens} history tokens`,
    `    context pack    : ${receipt.context.contextPack.status} · ${receipt.context.contextPack.next}`,
    `    background      : ${receipt.background.running} running · ${receipt.background.done} done · ${receipt.background.failed} failed · ${receipt.background.stale} stale · ${receipt.background.cancelled} cancelled`,
    // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 these lines and `next` leave out a maintainer command; --json keeps them.
    ...offeredCommandLine("    acceptance guide: ", [receipt.acceptance.readinessCommand, receipt.acceptance.releaseCommand, receipt.acceptance.releaseRunCommand, receipt.acceptance.releaseEvidenceCommand, receipt.acceptance.releasePackageCommand, receipt.acceptance.workflowCommand, receipt.acceptance.acceptanceGuideCommand], " · "),
    ...offeredCommandLine("    release package : ", [receipt.releaseHandoffPackage.command, `${receipt.releaseHandoffPackage.path} (${receipt.releaseHandoffPackage.protocol})`], " -> "),
    ...offeredCommandLine("    release sequence: ", [receipt.releasePackageSequence.command, `${receipt.releasePackageSequence.path} (${receipt.releasePackageSequence.protocol})`], " -> "),
    `    messaging handoff: ${receipt.messagingHandoff.path.join(" -> ")}; delivery=${receipt.messagingHandoff.delivery}; live=${receipt.messagingHandoff.liveDelivery}`,
    ...(receipt.context.lastUser !== undefined ? [`    last user       : ${receipt.context.lastUser}`] : []),
    ...(receipt.context.lastAssistant !== undefined ? [`    last assistant  : ${receipt.context.lastAssistant}`] : []),
    ...offeredCommandLine("    next            : ", receipt.next, " · "),
    ""
  ].join("\n");
}

function countBackground(tasks: readonly unknown[]): Omit<ChatHandoffReceipt["background"], "command"> {
  let running = 0;
  let done = 0;
  let failed = 0;
  let stale = 0;
  let cancelled = 0;
  for (const task of tasks) {
    if (task === null || typeof task !== "object") {
      continue;
    }
    const status = (task as { readonly status?: unknown }).status;
    if (status === "running") running += 1;
    if (status === "done") done += 1;
    if (status === "failed") failed += 1;
    if (status === "stale") stale += 1;
    if (status === "cancelled") cancelled += 1;
  }
  return { total: tasks.length, running, done, failed, stale, cancelled };
}

function handoffCommandTokenMatches(line: string): boolean {
  const token = slashToken(line);
  return ["/handoff", ...HANDOFF_ALIASES].some((candidate) => candidate === token);
}

function parseHandoffArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean; readonly mode: "handoff" | "next" } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json, mode: "handoff" };
  }
  const handoffMode = extras[0];
  if (extras.length === 1 && handoffMode !== undefined && isHandoffNextMode(handoffMode)) {
    return { ok: true, json, mode: "next" };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/handoff",
    args: args.join(" ")
  };
}

function isHandoffNextMode(value: string): value is HandoffNextMode {
  return (HANDOFF_NEXT_MODES as readonly string[]).includes(value);
}

function formatHandoffArgumentError(line: string, token: string, args: string, json: boolean): string {
  const helpToken = token.slice(1);
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "unexpected-arguments",
    args,
    valid: ["next", "repair", "progress", "todo", "--json"],
    examples: ["/handoff --json", "/handoff next --json", "/handover --json"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts next, repair, progress, todo, and --json.`,
    `  Extra arguments: ${args}`,
    `  Try: ${token} next --json`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}
