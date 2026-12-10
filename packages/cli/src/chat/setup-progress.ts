import {
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_COMMAND_REFERENCE,
  CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
  CHAT_SETUP_RELEASE_COMMAND,
  CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS,
  CHAT_SETUP_SCRIPT_SEQUENCE,
  CHAT_SETUP_SMOKE_COMMAND,
  CHAT_SETUP_VERIFY_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  buildChatSetupNext,
  buildChatSetupFirstRunSummary,
  buildChatSetupSmoke,
  buildChatSetupVerify,
  type ChatSetupCommandReference,
  type ChatSetupFirstRunPath,
  type ChatSetupFirstRunSummary,
  type ChatSetupNext,
  type ChatSetupNextInput,
  type ChatSetupSmoke,
  type ChatSetupSmokeCheck,
  type ChatSetupSmokeInput,
  type ChatSetupVerify,
  type ChatSetupVerifyInput
} from "./setup-wizard.js";
import { appendSetupSmokeChecks } from "./setup-credentials.js";
import { chatProviderSetupDetail } from "./provider-catalog.js";
import {
  buildChatReleasePriorityPlan,
  formatChatReleasePriorityPath,
  type ChatReleasePriorityPlan
} from "./release-priority.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { isMaintainerCommandHidden, offeredChatCommands, offeredCommandLine } from "./command-retirement.js";

export { CHAT_SETUP_RELEASE_COMMAND } from "./setup-wizard.js";

const CHAT_SETUP_PROGRESS_HEALTH_PROTOCOL = "omega-chat-setup-progress-health/v0";
const CHAT_SETUP_PROGRESS_FIRST_RUN_PATH_SUMMARY_PROTOCOL = "omega-chat-setup-progress-first-run-path-summary/v0";
const CHAT_SETUP_PROGRESS_BACKEND_BOUNDARY_PROTOCOL = "omega-chat-setup-progress-backend-boundary/v0";
const CHAT_SETUP_ACCEPTANCE_COMMAND = "/acceptance --json";
const CHAT_SETUP_READY_NEXT_COMMANDS = [
  CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
  "/readiness --json",
  "/workflow m1 --json",
  CHAT_SETUP_ACCEPTANCE_COMMAND,
  CHAT_SETUP_RELEASE_COMMAND,
  ...CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS
] as const;
export const CHAT_SETUP_RELEASE_SEQUENCE = appendCommandAfter(
  CHAT_SETUP_SCRIPT_SEQUENCE,
  CHAT_SETUP_ACCEPTANCE_COMMAND,
  CHAT_SETUP_RELEASE_COMMAND
);
export const CHAT_SETUP_RELEASE_COMMAND_REFERENCE: ChatSetupCommandReference = {
  ...CHAT_SETUP_COMMAND_REFERENCE,
  scriptSequence: CHAT_SETUP_RELEASE_SEQUENCE
};

export type ChatSetupProgressStageStatus = "done" | "needs-action" | "recommended" | "optional";

export interface ChatSetupProgressStage {
  readonly id: "project-config" | "provider" | "verification" | "smoke" | "tools-team";
  readonly label: string;
  readonly required: boolean;
  readonly status: ChatSetupProgressStageStatus;
  readonly command: string;
  readonly detail: string;
  readonly evidence: readonly string[];
  readonly next: readonly string[];
}

export type ChatSetupProgressActionEffect =
  | "inspect"
  | "prepare"
  | "interactive-write"
  | "dry-run"
  | "apply"
  | "verify"
  | "smoke"
  | "release"
  | "accept"
  | "handoff";

export interface ChatSetupProgressAction {
  readonly id: string;
  readonly command: string;
  readonly effect: ChatSetupProgressActionEffect;
  readonly reason: string;
  readonly source: "setup-progress" | "setup-bootstrap";
  readonly writes: boolean;
  readonly requiresConfirmation: boolean;
}

export interface ChatSetupProgressActionPlan {
  readonly status: "needs-action" | "ready";
  readonly sourceCommand: "/setup progress --json";
  readonly answerFile: ".omega/setup.answers.json";
  readonly nextCommand: string;
  readonly commands: readonly ChatSetupProgressAction[];
}

export type ChatSetupProgressPathState = "done" | "blocked" | "pending" | "optional";
export type ChatSetupProgressPathBoundary =
  | "local-receipt"
  | "confirmed-local-write"
  | "manual-external"
  | "manual-handoff"
  | "release-receipt"
  | "optional-local-receipt";
export type ChatSetupProgressPathStepId =
  | ChatSetupProgressStage["id"]
  | "manual-handoff"
  | "readiness"
  | "release";

type ChatSetupProgressPathStepLine = {
  readonly order: number;
  readonly id: ChatSetupProgressPathStepId;
  readonly state: ChatSetupProgressPathState;
  readonly current: boolean;
  readonly command: string;
  readonly boundary: ChatSetupProgressPathBoundary;
};

export interface ChatSetupProgressPathStep {
  readonly order: number;
  readonly id: ChatSetupProgressPathStepId;
  readonly label: string;
  readonly state: ChatSetupProgressPathState;
  readonly current: boolean;
  readonly required: boolean;
  readonly command: string;
  readonly copyableCommand?: string;
  readonly boundary: ChatSetupProgressPathBoundary;
  readonly detail: string;
}

export interface ChatSetupProgressGuidedPath {
  readonly protocol: "omega-chat-setup-progress-guided-path/v0";
  readonly mode: "terminal-first-run";
  readonly status: "blocked" | "ready";
  readonly nextCommand: string;
  readonly copyableNextCommand: string;
  readonly nextStep: ChatSetupProgressPathStep;
  readonly steps: readonly ChatSetupProgressPathStep[];
  readonly done: readonly string[];
  readonly blocked: readonly string[];
  readonly releaseBoundary: ChatSetupFirstRunPath["deliveryBoundary"];
  readonly safety: {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
    readonly manualExternalSetupRequired: true;
    readonly backendRequiredWork: "receipt-only-hidden";
  };
}

export interface ChatSetupProgressSetupHealth {
  readonly protocol: typeof CHAT_SETUP_PROGRESS_HEALTH_PROTOCOL;
  readonly status: "blocked" | "ready";
  readonly ok: boolean;
  readonly setupComplete: boolean;
  readonly required: {
    readonly done: number;
    readonly total: number;
    readonly remaining: number;
    readonly percent: number;
  };
  readonly blockers: readonly string[];
  readonly nextAction: string;
  readonly nextCommand: string;
  readonly copyableNextCommand: string;
  readonly currentStep: {
    readonly id: ChatSetupProgressPathStepId;
    readonly label: string;
    readonly boundary: ChatSetupProgressPathBoundary;
    readonly required: boolean;
  };
  readonly summary: string;
  readonly safety: {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatSetupProgressFirstRunPathSummaryStep {
  readonly order: number;
  readonly id: ChatSetupProgressPathStepId;
  readonly label: string;
  readonly state: ChatSetupProgressPathState;
  readonly current: boolean;
  readonly command: string;
  readonly copyableCommand?: string;
  readonly boundary: ChatSetupProgressPathBoundary;
  readonly detail: string;
}

export interface ChatSetupProgressFirstRunPathSummary {
  readonly protocol: typeof CHAT_SETUP_PROGRESS_FIRST_RUN_PATH_SUMMARY_PROTOCOL;
  readonly mode: "terminal-first-run";
  readonly status: "blocked" | "ready";
  readonly nextCommand: string;
  readonly copyableNextCommand: string;
  readonly steps: readonly ChatSetupProgressFirstRunPathSummaryStep[];
  readonly orderedCommands: readonly string[];
  readonly safety: {
    readonly deterministic: true;
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export interface ChatSetupProgressBackendBoundaryPolicy {
  readonly protocol: typeof CHAT_SETUP_PROGRESS_BACKEND_BOUNDARY_PROTOCOL;
  readonly disposition: "manual-external-or-explicit-provider-setup";
  readonly defaultMessagingDelivery: ChatSetupFirstRunPath["deliveryBoundary"]["defaultMessagingDelivery"];
  readonly liveMessagingDelivery: ChatSetupFirstRunPath["deliveryBoundary"]["liveMessagingDelivery"];
  readonly backendRequiredDelivery: ChatSetupFirstRunPath["deliveryBoundary"]["backendRequiredDelivery"];
  readonly manualHandoffCommand: ChatSetupFirstRunPath["deliveryBoundary"]["manualHandoffCommand"];
  readonly hiddenBackendCommands: readonly string[];
  readonly explicitProviderSetupCommands: readonly string[];
  readonly messagingPolicy: "manual-paste-receipt-only";
  readonly providerPolicy: "explicit-provider-setup-only";
  readonly safety: {
    readonly noCloudImplementation: true;
    readonly noBackendProvisioning: true;
    readonly receiptOnly: true;
    readonly commandsNotExecuted: true;
    readonly liveSmokeRequiresExplicitFlag: "--live";
  };
}

export interface ChatSetupProgress {
  readonly protocol: "omega-chat-setup-progress/v0";
  readonly ok: boolean;
  readonly modelTurn: false;
  readonly safety: {
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly project: string;
  readonly workspace: string;
  readonly required: {
    readonly done: number;
    readonly total: number;
    readonly remaining: number;
    readonly percent: number;
  };
  readonly blockers: readonly string[];
  readonly recommendations: readonly string[];
  readonly stages: readonly ChatSetupProgressStage[];
  readonly actionPlan: ChatSetupProgressActionPlan;
  readonly guidedPath: ChatSetupProgressGuidedPath;
  readonly setupHealth: ChatSetupProgressSetupHealth;
  readonly firstRunSummary: ChatSetupFirstRunSummary;
  readonly firstRunPathSummary: ChatSetupProgressFirstRunPathSummary;
  readonly firstRunPath: ChatSetupFirstRunPath;
  readonly releaseV1PriorityOrder: ChatReleasePriorityPlan;
  readonly backendBoundaryPolicy: ChatSetupProgressBackendBoundaryPolicy;
  readonly commandReference: ChatSetupCommandReference;
  readonly receipts: {
    readonly next: ChatSetupNext;
    readonly verify: ChatSetupVerify;
    readonly smoke: ChatSetupSmoke;
  };
  readonly commandSequence: readonly string[];
  readonly next: readonly string[];
  readonly summary: string;
}

export interface ChatSetupProgressInput {
  readonly next: ChatSetupNextInput;
  readonly verify: ChatSetupVerifyInput;
  readonly smoke: ChatSetupSmokeInput;
  readonly smokeChecks?: readonly ChatSetupSmokeCheck[];
}

export async function buildChatSetupProgress(input: ChatSetupProgressInput): Promise<ChatSetupProgress> {
  const next: ChatSetupNext = {
    ...buildChatSetupNext(input.next),
    commandReference: CHAT_SETUP_RELEASE_COMMAND_REFERENCE
  };
  const verify = await buildChatSetupVerify(input.verify);
  const smoke = appendSetupSmokeChecks(await buildChatSetupSmoke(input.smoke), input.smokeChecks ?? []);
  const stages = buildSetupProgressStages(next, verify, smoke, input);
  const requiredStages = stages.filter((stage) => stage.required);
  const done = requiredStages.filter((stage) => stage.status === "done").length;
  const total = requiredStages.length;
  const remaining = total - done;
  const required = {
    done,
    total,
    remaining,
    percent: total === 0 ? 100 : Math.round((done / total) * 100)
  };
  const blockers = requiredStages
    .filter((stage) => stage.status !== "done")
    .map((stage) => stage.id);
  const recommendations = recommendedSetupActions(verify, smoke, stages);
  const actionPlan = buildSetupProgressActionPlan(stages, recommendations);
  const firstRunSummary = buildChatSetupFirstRunSummary({
    status: next.status,
    exactNext: actionPlan.nextCommand
  });
  const guidedPath = buildSetupProgressGuidedPath(stages, actionPlan, firstRunSummary.path);
  const commandSequence = CHAT_SETUP_RELEASE_SEQUENCE;
  const currentBlockedStage = stages.find((stage) => stage.required && stage.status !== "done");
  const nextCommands = blockers.length > 0
    ? unique(currentBlockedStage?.next ?? [])
    : unique([...CHAT_SETUP_READY_NEXT_COMMANDS, ...recommendations]);
  const summary = remaining === 0
    ? "Setup required gates are complete; package the manual messaging handoff, then run M-1 readiness and release receipts."
    : `${remaining} setup gate${remaining === 1 ? "" : "s"} left before M-1 acceptance.`;
  const firstRunPathSummary = buildSetupProgressFirstRunPathSummary(guidedPath);
  const backendBoundaryPolicy = buildSetupProgressBackendBoundaryPolicy(guidedPath.releaseBoundary);
  return {
    protocol: "omega-chat-setup-progress/v0",
    ok: remaining === 0,
    modelTurn: false,
    safety: {
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    project: input.next.projectId,
    workspace: input.next.workspaceRoot,
    required,
    blockers,
    recommendations,
    stages,
    actionPlan,
    guidedPath,
    setupHealth: buildSetupProgressHealth(required, blockers, guidedPath, summary),
    firstRunSummary,
    firstRunPathSummary,
    firstRunPath: firstRunSummary.path,
    releaseV1PriorityOrder: buildChatReleasePriorityPlan("/setup progress --json"),
    backendBoundaryPolicy,
    commandReference: CHAT_SETUP_RELEASE_COMMAND_REFERENCE,
    receipts: { next, verify, smoke },
    commandSequence,
    next: nextCommands.length > 0 ? nextCommands : ["/readiness --json"],
    summary
  };
}

export function formatSetupProgress(progress: ChatSetupProgress, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ setupProgress: progress })}\n`;
  }
  const boundary = progress.guidedPath.releaseBoundary;
  const recommendationRows = progress.recommendations.length > 0
    ? progress.recommendations.map((item) => `    recommended   ${item}`)
    : ["    recommended   none"];
  // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the human view leaves out the readiness and release steps, actions and
  // commands (maintainer commands); --json keeps them.
  const actions = progress.actionPlan.commands.filter((item) => !isMaintainerCommandHidden(item.command));
  const nextCommands = offeredChatCommands(progress.next);
  const sequenceLine = offeredCommandLine("      ", progress.commandSequence, " -> ");
  const actionRows = progress.actionPlan.commands.length > 0
    ? actions.map((item) => {
        const write = item.writes ? "writes" : "no-write";
        const confirm = item.requiresConfirmation ? "confirm" : "no-confirm";
        return `      ${item.effect.padEnd(17)} ${item.command} (${write}, ${confirm})`;
      })
    : ["      none              no setup action required"];
  return [
    "",
    "  setup progress:",
    `    status         ${progress.setupHealth.status}`,
    `    next action    ${progress.setupHealth.nextAction}`,
    `    copy command   ${progress.setupHealth.copyableNextCommand}`,
    `    first-run      ${formatSetupProgressFirstRunPathSummary(progress.firstRunPathSummary)}`,
    "    ordered path:",
    ...formatSetupProgressPathSteps(progress.firstRunPathSummary.steps),
    `    priority       ${formatSetupProgressPriority(progress.releaseV1PriorityOrder)}`,
    `    required       ${progress.required.done}/${progress.required.total} (${progress.required.percent}%)`,
    `    next step      ${progress.guidedPath.nextStep.id} -> ${progress.guidedPath.nextCommand}`,
    `    blockers       ${progress.blockers.length > 0 ? progress.blockers.join(", ") : "none"}`,
    `    summary        ${progress.summary}`,
    `    backend policy ${progress.backendBoundaryPolicy.disposition}; messaging=${progress.backendBoundaryPolicy.messagingPolicy}; provider=${progress.backendBoundaryPolicy.providerPolicy}`,
    `    boundary       handoff ${boundary.manualHandoffCommand} (${boundary.defaultMessagingDelivery}; live=${boundary.liveMessagingDelivery}); backend ${boundary.backendRequiredDelivery}`,
    `    hidden backend ${formatHiddenBackendCommandCount(progress.backendBoundaryPolicy.hiddenBackendCommands)}; visible only in --json backendBoundaryPolicy`,
    `    receipt        ${progress.protocol}`,
    `    path           ${formatSetupProgressPathInline(progress.guidedPath.steps)}`,
    "    path detail:",
    ...formatSetupProgressPathSteps(progress.guidedPath.steps),
    "    recommendations:",
    ...recommendationRows,
    "    action plan:",
    `      next              ${progress.actionPlan.nextCommand}`,
    ...actionRows,
    ...(sequenceLine.length > 0 ? ["    release sequence:", ...sequenceLine] : []),
    ...(nextCommands.length > 0 || progress.next.length === 0 ? ["    next:", ...nextCommands.map((command) => `      - ${command}`)] : []),
    ""
  ].join("\n");
}

function buildSetupProgressHealth(
  required: ChatSetupProgress["required"],
  blockers: readonly string[],
  guidedPath: ChatSetupProgressGuidedPath,
  summary: string
): ChatSetupProgressSetupHealth {
  return {
    protocol: CHAT_SETUP_PROGRESS_HEALTH_PROTOCOL,
    status: guidedPath.status,
    ok: blockers.length === 0,
    setupComplete: blockers.length === 0,
    required,
    blockers,
    nextAction: `${guidedPath.nextStep.label} -> ${guidedPath.nextCommand}`,
    nextCommand: guidedPath.nextCommand,
    copyableNextCommand: guidedPath.copyableNextCommand,
    currentStep: {
      id: guidedPath.nextStep.id,
      label: guidedPath.nextStep.label,
      boundary: guidedPath.nextStep.boundary,
      required: guidedPath.nextStep.required
    },
    summary,
    safety: {
      deterministic: true,
      receiptOnly: true,
      commandsNotExecuted: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildSetupProgressFirstRunPathSummary(
  guidedPath: ChatSetupProgressGuidedPath
): ChatSetupProgressFirstRunPathSummary {
  return {
    protocol: CHAT_SETUP_PROGRESS_FIRST_RUN_PATH_SUMMARY_PROTOCOL,
    mode: "terminal-first-run",
    status: guidedPath.status,
    nextCommand: guidedPath.nextCommand,
    copyableNextCommand: guidedPath.copyableNextCommand,
    steps: guidedPath.steps.map((step) => ({
      order: step.order,
      id: step.id,
      label: step.label,
      state: step.state,
      current: step.current,
      command: step.command,
      ...(step.copyableCommand !== undefined ? { copyableCommand: step.copyableCommand } : {}),
      boundary: step.boundary,
      detail: step.detail
    })),
    orderedCommands: guidedPath.steps.map((step) => step.command),
    safety: {
      deterministic: true,
      receiptOnly: true,
      commandsNotExecuted: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function buildSetupProgressBackendBoundaryPolicy(
  boundary: ChatSetupFirstRunPath["deliveryBoundary"]
): ChatSetupProgressBackendBoundaryPolicy {
  return {
    protocol: CHAT_SETUP_PROGRESS_BACKEND_BOUNDARY_PROTOCOL,
    disposition: "manual-external-or-explicit-provider-setup",
    defaultMessagingDelivery: boundary.defaultMessagingDelivery,
    liveMessagingDelivery: boundary.liveMessagingDelivery,
    backendRequiredDelivery: boundary.backendRequiredDelivery,
    manualHandoffCommand: boundary.manualHandoffCommand,
    hiddenBackendCommands: boundary.hiddenBackendCommands,
    explicitProviderSetupCommands: ["omega setup", "/login --json"],
    messagingPolicy: "manual-paste-receipt-only",
    providerPolicy: "explicit-provider-setup-only",
    safety: {
      noCloudImplementation: true,
      noBackendProvisioning: true,
      receiptOnly: true,
      commandsNotExecuted: true,
      liveSmokeRequiresExplicitFlag: "--live"
    }
  };
}

function buildSetupProgressGuidedPath(
  stages: readonly ChatSetupProgressStage[],
  actionPlan: ChatSetupProgressActionPlan,
  firstRunPath: ChatSetupFirstRunPath
): ChatSetupProgressGuidedPath {
  const blocked = stages
    .filter((stage) => stage.required && stage.status !== "done")
    .map((stage) => stage.id);
  const requiredDone = blocked.length === 0;
  const stageSteps = stages.map((stage, index) =>
    setupProgressPathStepForStage(stage, index + 1, actionPlan.nextCommand)
  );
  const postSetupSteps: readonly ChatSetupProgressPathStep[] = [
    setupProgressPathStep({
      order: stageSteps.length + 1,
      id: "manual-handoff",
      label: "Manual messaging handoff",
      state: "pending",
      current: requiredDone && actionPlan.nextCommand === CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
      required: true,
      command: CHAT_SETUP_MANUAL_HANDOFF_COMMAND,
      nextCommand: actionPlan.nextCommand,
      boundary: "manual-handoff",
      detail: "manual-paste handoff receipt only; live messaging remains external setup"
    }),
    setupProgressPathStep({
      order: stageSteps.length + 2,
      id: "readiness",
      label: "M-1 readiness",
      state: "pending",
      current: requiredDone && actionPlan.nextCommand === "/readiness --json",
      required: true,
      command: "/readiness --json",
      nextCommand: actionPlan.nextCommand,
      boundary: "release-receipt",
      detail: "prove setup in the release readiness checklist"
    }),
    setupProgressPathStep({
      order: stageSteps.length + 3,
      id: "release",
      label: "Release receipts",
      state: "pending",
      current: requiredDone && actionPlan.nextCommand.startsWith("/release"),
      required: true,
      command: CHAT_SETUP_RELEASE_COMMAND,
      nextCommand: actionPlan.nextCommand,
      boundary: "release-receipt",
      detail: "continue the release package proof sequence after readiness"
    })
  ];
  const steps = [...stageSteps, ...postSetupSteps];
  const nextStep = steps.find((step) => step.current) ?? setupProgressPathStep({
    order: 0,
    id: blocked[0] ?? "readiness",
    label: blocked[0] ?? "Next setup action",
    state: blocked.length > 0 ? "blocked" : "pending",
    current: true,
    required: true,
    command: actionPlan.nextCommand,
    nextCommand: actionPlan.nextCommand,
    boundary: "local-receipt",
    detail: "copy this command into the Omega chat prompt"
  });
  return {
    protocol: "omega-chat-setup-progress-guided-path/v0",
    mode: "terminal-first-run",
    status: blocked.length > 0 ? "blocked" : "ready",
    nextCommand: actionPlan.nextCommand,
    copyableNextCommand: actionPlan.nextCommand,
    nextStep,
    steps,
    done: steps.filter((step) => step.state === "done").map((step) => step.id),
    blocked,
    releaseBoundary: firstRunPath.deliveryBoundary,
    safety: {
      deterministic: true,
      receiptOnly: true,
      commandsNotExecuted: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      manualExternalSetupRequired: true,
      backendRequiredWork: "receipt-only-hidden"
    }
  };
}

function setupProgressPathStepForStage(
  stage: ChatSetupProgressStage,
  order: number,
  nextCommand: string
): ChatSetupProgressPathStep {
  const blocked = stage.required && stage.status !== "done";
  const current = blocked && (stage.command === nextCommand || stage.next.includes(nextCommand));
  const command = current ? nextCommand : stage.command;
  return setupProgressPathStep({
    order,
    id: stage.id,
    label: stage.label,
    state: stage.status === "done" ? "done" : stage.required ? "blocked" : "optional",
    current,
    required: stage.required,
    command,
    nextCommand,
    boundary: setupProgressPathBoundary(stage, command),
    detail: stage.detail
  });
}

function setupProgressPathStep(input: {
  readonly order: number;
  readonly id: ChatSetupProgressPathStepId;
  readonly label: string;
  readonly state: ChatSetupProgressPathState;
  readonly current: boolean;
  readonly required: boolean;
  readonly command: string;
  readonly nextCommand: string;
  readonly boundary: ChatSetupProgressPathBoundary;
  readonly detail: string;
}): ChatSetupProgressPathStep {
  return {
    order: input.order,
    id: input.id,
    label: input.label,
    state: input.state,
    current: input.current,
    required: input.required,
    command: input.command,
    ...(input.current ? { copyableCommand: input.nextCommand } : {}),
    boundary: input.boundary,
    detail: input.detail
  };
}

function setupProgressPathBoundary(stage: ChatSetupProgressStage, command: string): ChatSetupProgressPathBoundary {
  if (stage.id === "provider" && stage.status !== "done") {
    return "manual-external";
  }
  if (stage.id === "project-config" && (command === CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND || command === CHAT_SETUP_APPLY_COMMAND || command === "/setup wizard")) {
    return "confirmed-local-write";
  }
  return stage.required ? "local-receipt" : "optional-local-receipt";
}

function formatSetupProgressPathInline(steps: readonly ChatSetupProgressPathStep[]): string {
  return steps
    .filter((step) => !isMaintainerCommandHidden(step.command))
    .map((step) => `${step.id}:${step.current ? "next" : step.state}`)
    .join(" -> ");
}

function formatSetupProgressFirstRunPathSummary(summary: ChatSetupProgressFirstRunPathSummary): string {
  return summary.steps
    .filter((step) => !isMaintainerCommandHidden(step.command))
    .map((step) => `${step.current ? "next" : step.state} ${step.label} ${step.command}`)
    .join(" -> ");
}

function formatSetupProgressPriority(priority: ChatReleasePriorityPlan): string {
  return formatChatReleasePriorityPath(priority);
}

function formatHiddenBackendCommandCount(commands: readonly string[]): string {
  return `${commands.length} command${commands.length === 1 ? "" : "s"}`;
}

function formatSetupProgressPathSteps(steps: readonly ChatSetupProgressPathStepLine[]): readonly string[] {
  const stateWidth = Math.max(...steps.map((step) => step.state.length), "state".length);
  const idWidth = Math.max(...steps.map((step) => step.id.length), "id".length);
  // OT-FIX-TUI-1-c: a step run by a maintainer command (07 readiness, 08 release) only for OMEGA_MAINTAINER=1; the
  // columns keep the width of every step.
  return steps.filter((step) => !isMaintainerCommandHidden(step.command)).map((step) => {
    const marker = step.current ? "next" : step.state;
    return `      ${String(step.order).padStart(2, "0")}. ${marker.padEnd(stateWidth)} ${step.id.padEnd(idWidth)} ${step.command} [${step.boundary}]`;
  });
}

function buildSetupProgressActionPlan(
  stages: readonly ChatSetupProgressStage[],
  recommendations: readonly string[]
): ChatSetupProgressActionPlan {
  const blockedRequired = stages.filter((stage) => stage.required && stage.status !== "done");
  const actions = blockedRequired.length > 0
    ? blockedRequired.flatMap((stage) => setupActionsForBlockedStage(stage))
    : setupAcceptanceActions(recommendations);
  return {
    status: blockedRequired.length > 0 ? "needs-action" : "ready",
    sourceCommand: "/setup progress --json",
    answerFile: ".omega/setup.answers.json",
    nextCommand: actions[0]?.command ?? "/readiness --json",
    commands: dedupeActions(actions)
  };
}

function setupActionsForBlockedStage(stage: ChatSetupProgressStage): readonly ChatSetupProgressAction[] {
  if (stage.id === "project-config") {
    return [
      setupAction("setup:write-bootstrap", CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "prepare", "write the no-secret answer template with explicit --write --yes confirmation", "setup-bootstrap", true, true),
      setupAction("setup:inspect-bootstrap", "/setup bootstrap --json", "inspect", "emit the answer-file path, template shape, and headless setup commands without writing", "setup-bootstrap", false, false),
      setupAction("setup:inspect-questions", "/setup questions --json", "inspect", "review all onboarding questions and defaults before writing config", "setup-bootstrap", false, false),
      setupAction("setup:dry-run-answer-file", CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, "dry-run", "preview the answer-file setup plan without writing project config", "setup-bootstrap", false, false),
      setupAction("setup:apply-answer-file", CHAT_SETUP_APPLY_COMMAND, "apply", "apply the reviewed answer-file setup with explicit --yes confirmation", "setup-bootstrap", true, true),
      setupAction("setup:interactive-wizard", "/setup wizard", "interactive-write", "write project chat config interactively from the terminal", "setup-progress", true, true),
      setupAction("setup:check", CHAT_SETUP_CHECK_COMMAND, "verify", "run the deterministic setup check receipt before full verification", "setup-progress", false, false),
      setupAction("setup:verify", CHAT_SETUP_VERIFY_COMMAND, "verify", "confirm the written project config parses and passes setup checks", "setup-progress", false, false),
      setupAction("setup:smoke", "/setup smoke --json", "smoke", "run local no-secret setup smoke checks after config exists", "setup-progress", false, false)
    ];
  }
  if (stage.id === "provider") {
    return [
      setupAction("setup:inspect-models", "/models --json", "inspect", "inspect no-secret provider and model options", "setup-progress", false, false),
      setupAction("setup:provider-setup", "omega setup", "interactive-write", "select and persist a provider backend when one is not configured", "setup-progress", true, true),
      setupAction("setup:verify", "/setup verify --json", "verify", "re-run setup verification after provider selection", "setup-progress", false, false)
    ];
  }
  if (stage.id === "verification") {
    return [
      setupAction("setup:verify", "/setup verify --json", "verify", "show the failing setup checks and their exact next command", "setup-progress", false, false),
      ...stage.next.map((command, index) =>
        setupAction(`setup:verification-next-${index + 1}`, command, "verify", "follow the failing verification check remediation", "setup-progress", command === "/setup wizard", command === "/setup wizard")
      )
    ];
  }
  if (stage.id === "smoke") {
    return [
      setupAction("setup:smoke", "/setup smoke --json", "smoke", "run local no-secret setup smoke checks", "setup-progress", false, false),
      ...stage.next.map((command, index) =>
        setupAction(`setup:smoke-next-${index + 1}`, command, "smoke", "follow the failing smoke check remediation", "setup-progress", false, false)
      )
    ];
  }
  return stage.next.map((command, index) =>
    setupAction(`setup:${stage.id}:next-${index + 1}`, command, "inspect", stage.detail, "setup-progress", false, false)
  );
}

function setupAcceptanceActions(recommendations: readonly string[]): readonly ChatSetupProgressAction[] {
  return [
    setupAction("setup:manual-handoff", CHAT_SETUP_MANUAL_HANDOFF_COMMAND, "handoff", "emit the manual-paste messaging handoff receipt; live delivery remains external setup", "setup-progress", false, false),
    setupAction("setup:readiness", "/readiness --json", "accept", "prove setup in the M-1 readiness checklist", "setup-progress", false, false),
    setupAction("setup:workflow", "/workflow m1 --json", "accept", "open the M-1 acceptance guide", "setup-progress", false, false),
    setupAction("setup:acceptance", "/acceptance --json", "accept", "emit the fresh-engineer acceptance runbook", "setup-progress", false, false),
    setupAction("setup:release", CHAT_SETUP_RELEASE_COMMAND, "release", "open the first releasable M-1 phase receipt after acceptance", "setup-progress", false, false),
    ...CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_COMMANDS.map((command) =>
      setupAction(
        `setup:${commandToActionId(command)}`,
        command,
        isManualHandoffPackageCommand(command) ? "handoff" : "release",
        "continue the proven package-proof release sequence after setup acceptance",
        "setup-progress",
        false,
        false
      )
    ),
    ...recommendations.map((command, index) =>
      setupAction(`setup:recommendation-${index + 1}`, command, "inspect", "optional setup follow-up from verification or tool posture", "setup-progress", false, false)
    )
  ];
}

function isManualHandoffPackageCommand(command: string): boolean {
  return (CHAT_MANUAL_HANDOFF_COMMANDS as readonly string[]).includes(command);
}

function setupAction(
  id: string,
  command: string,
  effect: ChatSetupProgressActionEffect,
  reason: string,
  source: ChatSetupProgressAction["source"],
  writes: boolean,
  requiresConfirmation: boolean
): ChatSetupProgressAction {
  return {
    id,
    command,
    effect,
    reason,
    source,
    writes,
    requiresConfirmation
  };
}

function dedupeActions(actions: readonly ChatSetupProgressAction[]): readonly ChatSetupProgressAction[] {
  const seen = new Set<string>();
  const result: ChatSetupProgressAction[] = [];
  for (const action of actions) {
    const key = `${action.effect}:${action.command}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(action);
  }
  return result;
}

function buildSetupProgressStages(
  next: ChatSetupNext,
  verify: ChatSetupVerify,
  smoke: ChatSetupSmoke,
  input: ChatSetupProgressInput
): readonly ChatSetupProgressStage[] {
  const projectConfigDone = input.next.config.setup?.completedAt !== undefined;
  const providerBackendSelected = setupProviderConfigured(input.next.backend);
  const providerDone = providerBackendSelected && next.providerReadiness.credentialReady;
  const verificationDone = projectConfigDone && verify.ok;
  const smokeDone = projectConfigDone && providerDone && verificationDone && smoke.ok;
  const hasTools = input.next.hasMcpServers || input.verify.mcpToolCount > 0;
  return [
    {
      id: "project-config",
      label: "Project chat config",
      required: true,
      status: projectConfigDone ? "done" : "needs-action",
      command: projectConfigDone ? "/setup verify --json" : CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
      detail: projectConfigDone ? `completed ${input.next.config.setup?.completedAt}` : "project chat config has not been written; write the no-secret answer file before planning and applying setup",
      evidence: [next.configPath, next.status],
      next: projectConfigDone ? [CHAT_SETUP_CHECK_COMMAND, CHAT_SETUP_VERIFY_COMMAND] : [CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "/setup bootstrap --json", "/setup questions --json", CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, CHAT_SETUP_APPLY_COMMAND, "/setup wizard"]
    },
    {
      id: "provider",
      label: "Model provider",
      required: true,
      status: providerDone ? "done" : "needs-action",
      command: providerDone ? "/models --json" : "omega setup",
      detail: providerDone
        ? setupProviderDetail(input.next.backend, input.next.model)
        : providerBackendSelected
          ? `backend selected; credential not ready: ${next.providerReadiness.detail}`
          : "no provider backend is selected",
      evidence: [
        input.next.backend,
        input.next.model,
        `backendSelected=${next.providerReadiness.backendSelected}`,
        `credentialRequired=${next.providerReadiness.credentialRequired}`,
        `credentialReady=${next.providerReadiness.credentialReady}`
      ],
      next: providerDone ? ["/setup smoke --json"] : unique(["omega setup", "/setup smoke --json", "/models --json", next.providerReadiness.next ?? ""])
    },
    {
      id: "verification",
      label: "Safety and config verification",
      required: true,
      status: verificationDone ? "done" : "needs-action",
      command: "/setup verify --json",
      detail: projectConfigDone
        ? `${verify.status}; required checks ${verify.ok ? "passed" : "need action"}`
        : "blocked until project chat config is written; apply the reviewed answer file or run the guided wizard first",
      evidence: [
        `projectConfig=${projectConfigDone}`,
        ...verify.checks.map((check) => `${check.name}:${check.ok ? "ok" : "needs-action"}`)
      ],
      next: projectConfigDone
        ? (verify.ok ? ["/setup smoke --json"] : [verify.next])
        : [CHAT_SETUP_CHECK_COMMAND, CHAT_SETUP_VERIFY_COMMAND]
    },
    {
      id: "smoke",
      label: "No-secret setup smoke",
      required: true,
      status: smokeDone ? "done" : "needs-action",
      command: "/setup smoke --json",
      detail: projectConfigDone
        ? `${smoke.status}; required checks ${smoke.ok ? "passed" : "need action"}`
        : "blocked until project chat config and verification are complete; smoke runs after setup check and verify",
      evidence: [
        `projectConfig=${projectConfigDone}`,
        `provider=${providerDone}`,
        `verification=${verificationDone}`,
        ...smoke.checks.map((check) => `${check.name}:${check.ok ? "ok" : "needs-action"}`)
      ],
      next: projectConfigDone && verificationDone
        ? (smoke.ok ? CHAT_SETUP_READY_NEXT_COMMANDS : [smoke.next])
        : [CHAT_SETUP_SMOKE_COMMAND]
    },
    {
      id: "tools-team",
      label: "Tools and team posture",
      required: false,
      status: hasTools ? "done" : "optional",
      command: "/capabilities --json",
      detail: hasTools ? "tool or MCP configuration is present" : "external tools are optional for first setup",
      evidence: [`hasMcpServers=${input.next.hasMcpServers}`, `mcpToolCount=${input.verify.mcpToolCount}`],
      next: hasTools ? ["/tools --json", "/agents --json"] : ["/capabilities --json"]
    }
  ];
}

function recommendedSetupActions(
  verify: ChatSetupVerify,
  smoke: ChatSetupSmoke,
  stages: readonly ChatSetupProgressStage[]
): readonly string[] {
  return unique([
    ...verify.checks
      .filter((check) => check.level === "recommended" && !check.ok && check.next !== undefined)
      .map((check) => check.next!),
    ...smoke.checks
      .filter((check) => check.level === "recommended" && !check.ok && check.next !== undefined)
      .map((check) => check.next!),
    ...stages
      .filter((stage) => !stage.required && stage.status !== "done")
      .flatMap((stage) => stage.next)
  ]);
}

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

function commandToActionId(command: string): string {
  return command
    .replace(/^\/+/, "")
    .replace(/\s+--json$/, "")
    .replace(/\s+/g, "-");
}

function appendCommandAfter(values: readonly string[], after: string, command: string): readonly string[] {
  const result: string[] = [];
  let inserted = false;
  for (const value of values) {
    result.push(value);
    if (value === after && !inserted) {
      result.push(command);
      inserted = true;
    }
  }
  if (!inserted) {
    result.push(command);
  }
  return unique(result);
}

function setupProviderConfigured(backend: string): boolean {
  return backend.trim().length > 0;
}

function setupProviderDetail(backend: string, model: string): string {
  return chatProviderSetupDetail(backend, model);
}
