import {
  buildWorkflowCockpitSummary,
  CHAT_WORKFLOW_COCKPIT_CONTROL_COMMAND,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary,
} from "./workflow-cockpit-summary.js";
import { isMaintainerCommandHidden } from "./command-retirement.js";
import { workflowOperatorActionSummary } from "./workflow-operator-actions.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export const CHAT_ORGANISM_COCKPIT_PROTOCOL = "omega-chat-organism-cockpit/v0" as const;

export interface ChatOrganismCockpitInput {
  readonly sourceCommand: string;
  readonly setupConfigured: boolean;
  readonly backgroundTasks: number;
  readonly pinnedContexts: number;
  readonly workflowReceipt?: ChatWorkflowTurnReceipt;
}

export type ChatOrganismCockpitStatus =
  | "setup-required"
  | "ready-for-organism-turn"
  | "workflow-evidence-partial"
  | "active-distribution"
  | "full-organism-proven";

export type ChatOrganismCockpitLaneStatus = "setup-required" | "ready" | "active" | "proven";

export type ChatOrganismCockpitRouteGap = "background" | "direct" | "society" | "elastic" | "integration";

export interface ChatOrganismCockpitRouteReadiness {
  readonly protocol: "omega-chat-organism-route-readiness/v0";
  readonly status: "setup-required" | "no-receipt" | "active-distribution" | "partial" | "proven";
  readonly missing: readonly ChatOrganismCockpitRouteGap[];
  readonly nextProofCommand: string;
  readonly proofCommands: readonly string[];
  readonly summary: string;
}

export interface ChatOrganismCockpitLane {
  readonly id: "background" | "direct" | "society" | "elastic" | "integration";
  readonly label: string;
  readonly status: ChatOrganismCockpitLaneStatus;
  readonly command: string;
  readonly commands: readonly string[];
  readonly evidence: string;
}

export interface ChatOrganismCockpitOrgan {
  readonly id:
    | "workflow"
    | "task-distribution"
    | "society"
    | "memory-context"
    | "tools-mcp"
    | "harness-proof"
    | "framework-runtime"
    | "component-audit"
    | "realtime"
    | "safety";
  readonly label: string;
  readonly status: "inspectable" | "needs-setup";
  readonly command: string;
  readonly commands: readonly string[];
  readonly purpose: string;
}

export interface ChatOrganismCockpit {
  readonly protocol: typeof CHAT_ORGANISM_COCKPIT_PROTOCOL;
  readonly sourceCommand: string;
  readonly status: ChatOrganismCockpitStatus;
  readonly headline: string;
  readonly nextCommand: string;
  readonly routeControl: {
    readonly command: typeof CHAT_WORKFLOW_COCKPIT_CONTROL_COMMAND;
    readonly startOrganism: "/workflow organism";
    readonly startElastic: "/workflow elastic";
    readonly inspectLast: "/route last --json";
  };
  readonly latestWorkflow: ChatWorkflowCockpitSummary;
  readonly laneEvidence: {
    readonly lastReceiptAvailable: boolean;
    readonly fullLaneMix: boolean;
    readonly backgroundEvidence: boolean;
    readonly directEvidence: boolean;
    readonly societyEvidence: boolean;
    readonly elasticEvidence: boolean;
    readonly routeMode?: string;
    readonly taskTreeRoute?: string;
  };
  readonly routeReadiness: ChatOrganismCockpitRouteReadiness;
  readonly lanes: readonly ChatOrganismCockpitLane[];
  readonly organs: readonly ChatOrganismCockpitOrgan[];
  readonly commandMap: {
    readonly start: readonly string[];
    readonly inspect: readonly string[];
    readonly distribute: readonly string[];
    readonly society: readonly string[];
    readonly memoryAndTools: readonly string[];
    readonly proofAndRuntime: readonly string[];
    readonly componentAudit: readonly string[];
    readonly realtimeAndSafety: readonly string[];
  };
  readonly safety: {
    readonly receiptOnly: true;
    readonly commandOnly: true;
    readonly commandsNotExecuted: true;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export function buildChatOrganismRouteReadinessForWorkflowReceipt(
  receipt: ChatWorkflowTurnReceipt,
): ChatOrganismCockpitRouteReadiness {
  const laneEvidence = buildOrganismCockpitLaneEvidence({
    workflowReceipt: receipt,
    backgroundTasks: 0,
    lastReceiptAvailable: true,
  });
  return buildOrganismCockpitRouteReadiness({
    setupConfigured: true,
    backgroundTasks: 0,
    lastReceiptAvailable: laneEvidence.lastReceiptAvailable,
    fullLaneMix: laneEvidence.fullLaneMix,
    backgroundEvidence: laneEvidence.backgroundEvidence,
    directEvidence: laneEvidence.directEvidence,
    societyEvidence: laneEvidence.societyEvidence,
    elasticEvidence: laneEvidence.elasticEvidence,
  });
}

export function buildChatOrganismCockpit(input: ChatOrganismCockpitInput): ChatOrganismCockpit {
  const latestWorkflow = buildWorkflowCockpitSummary(input.workflowReceipt);
  const setupConfigured = input.setupConfigured;
  const laneEvidence = buildOrganismCockpitLaneEvidence({
    workflowReceipt: input.workflowReceipt,
    backgroundTasks: input.backgroundTasks,
    lastReceiptAvailable: latestWorkflow.last.available,
  });
  const routeReadiness = buildOrganismCockpitRouteReadiness({
    setupConfigured,
    backgroundTasks: input.backgroundTasks,
    lastReceiptAvailable: laneEvidence.lastReceiptAvailable,
    fullLaneMix: laneEvidence.fullLaneMix,
    backgroundEvidence: laneEvidence.backgroundEvidence,
    directEvidence: laneEvidence.directEvidence,
    societyEvidence: laneEvidence.societyEvidence,
    elasticEvidence: laneEvidence.elasticEvidence,
  });
  const status = resolveOrganismCockpitStatus({
    setupConfigured,
    backgroundTasks: input.backgroundTasks,
    lastReceiptAvailable: laneEvidence.lastReceiptAvailable,
    fullLaneMix: laneEvidence.fullLaneMix,
    societyEvidence: laneEvidence.societyEvidence,
    elasticEvidence: laneEvidence.elasticEvidence,
  });
  const operatorNextCommand = input.workflowReceipt !== undefined
    ? workflowOperatorNextCommand(input.workflowReceipt)
    : undefined;
  const nextCommand = resolveOrganismCockpitNextCommand({
    setupConfigured,
    backgroundTasks: input.backgroundTasks,
    latestWorkflow,
    lastReceiptAvailable: laneEvidence.lastReceiptAvailable,
    routeReadiness,
    operatorNextCommand,
  });
  return {
    protocol: CHAT_ORGANISM_COCKPIT_PROTOCOL,
    sourceCommand: input.sourceCommand,
    status,
    headline: organismCockpitHeadline(status),
    nextCommand,
    routeControl: {
      command: CHAT_WORKFLOW_COCKPIT_CONTROL_COMMAND,
      startOrganism: "/workflow organism",
      startElastic: "/workflow elastic",
      inspectLast: "/route last --json",
    },
    latestWorkflow,
    laneEvidence,
    routeReadiness,
    lanes: buildOrganismCockpitLanes({
      setupConfigured,
      backgroundEvidence: laneEvidence.backgroundEvidence,
      directEvidence: laneEvidence.directEvidence,
      societyEvidence: laneEvidence.societyEvidence,
      elasticEvidence: laneEvidence.elasticEvidence,
      fullLaneMix: laneEvidence.fullLaneMix,
      backgroundTasks: input.backgroundTasks,
    }),
    organs: buildOrganismCockpitOrgans(setupConfigured),
    commandMap: {
      start: ["/workflow elastic", "/workflow organism", CHAT_WORKFLOW_COCKPIT_CONTROL_COMMAND],
      inspect: ["/now --json", "/home --json", "/route last --json", "/task-tree --json"],
      distribute: ["/task-tree run <task> --route elastic", "/task-tree drive --route elastic", "/tasks --json", "/merge-task <id>"],
      society: ["/society --json", "/society-mode elastic", "/agents --json"],
      memoryAndTools: ["/memory --json", "/learned --json", "/capabilities --json", "/tools --json", "/mcp list --json"],
      proofAndRuntime: ["harness_status", "/framework --json", "/why --json"],
      componentAudit: ["/components --json", "/readiness --json", "/release matrix --json"],
      realtimeAndSafety: ["/realtime --json", "/permissions --json", "/sandbox --json"],
    },
    safety: {
      receiptOnly: true,
      commandOnly: true,
      commandsNotExecuted: true,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      modelTurn: false,
    },
  };
}

/**
 * The organism cockpit's human lines. OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the organs line leaves out an organ
 * inspected by a maintainer command (`framework-runtime:/framework --json`), in `/home` and `/now --debug` alike.
 */
export function formatChatOrganismCockpit(cockpit: ChatOrganismCockpit): readonly string[] {
  const organs = cockpit.organs.filter((organ) => !isMaintainerCommandHidden(organ.command));
  return [
    `${cockpit.status} next=${cockpit.nextCommand} - ${cockpit.headline}`,
    `route ${cockpit.routeControl.command} | start ${cockpit.routeControl.startElastic} | organism ${cockpit.routeControl.startOrganism}`,
    `readiness ${cockpit.routeReadiness.status} next=${cockpit.routeReadiness.nextProofCommand} missing=${cockpit.routeReadiness.missing.join(",") || "none"} - ${cockpit.routeReadiness.summary}`,
    `lanes ${cockpit.lanes.map((lane) => `${lane.id}:${lane.status}`).join(" | ")}`,
    `organs ${organs.map((organ) => `${organ.id}:${organ.command}`).join(" | ")}`,
    `workflow ${formatWorkflowCockpitSummary(cockpit.latestWorkflow)}`,
  ];
}

function buildOrganismCockpitLaneEvidence(input: {
  readonly workflowReceipt: ChatWorkflowTurnReceipt | undefined;
  readonly backgroundTasks: number;
  readonly lastReceiptAvailable: boolean;
}): ChatOrganismCockpit["laneEvidence"] {
  const taskTree = input.workflowReceipt?.execution.taskTree;
  const laneMix = taskTree?.laneMix;
  const society = input.workflowReceipt?.execution.society;
  const memberTools = input.workflowReceipt?.execution.memberTools ?? [];
  const fullLaneMix = laneMix?.fullOrganismLaneMix === true;
  const backgroundEvidence = input.backgroundTasks > 0 ||
    (laneMix?.backgroundLaneCount ?? 0) > 0 ||
    (taskTree?.dispatchStartedCount ?? 0) > 0;
  const directEvidence = (laneMix?.directLaneCount ?? 0) > 0 || (taskTree?.directStepCount ?? 0) > 0;
  const societyEvidence = (laneMix?.societyLaneCount ?? 0) > 0 ||
    (taskTree?.societyStepCount ?? 0) > 0 ||
    society?.engaged === true ||
    memberTools.some((tool) => tool.family === "society");
  const elasticEvidence = input.workflowReceipt?.taskTreeRoute === "elastic" ||
    (taskTree?.elasticStepCount ?? 0) > 0 ||
    society?.route === "elastic" ||
    memberTools.some((tool) => tool.family === "elastic");
  return {
    lastReceiptAvailable: input.lastReceiptAvailable,
    fullLaneMix,
    backgroundEvidence,
    directEvidence,
    societyEvidence,
    elasticEvidence,
    ...(input.workflowReceipt !== undefined ? { routeMode: input.workflowReceipt.routeMode } : {}),
    ...(input.workflowReceipt?.taskTreeRoute !== undefined ? { taskTreeRoute: input.workflowReceipt.taskTreeRoute } : {}),
  };
}

function resolveOrganismCockpitStatus(input: {
  readonly setupConfigured: boolean;
  readonly backgroundTasks: number;
  readonly lastReceiptAvailable: boolean;
  readonly fullLaneMix: boolean;
  readonly societyEvidence: boolean;
  readonly elasticEvidence: boolean;
}): ChatOrganismCockpitStatus {
  if (!input.setupConfigured) {
    return "setup-required";
  }
  if (input.backgroundTasks > 0) {
    return "active-distribution";
  }
  if (input.fullLaneMix && input.societyEvidence && input.elasticEvidence) {
    return "full-organism-proven";
  }
  return input.lastReceiptAvailable ? "workflow-evidence-partial" : "ready-for-organism-turn";
}

function resolveOrganismCockpitNextCommand(input: {
  readonly setupConfigured: boolean;
  readonly backgroundTasks: number;
  readonly latestWorkflow: ChatWorkflowCockpitSummary;
  readonly lastReceiptAvailable: boolean;
  readonly routeReadiness: ChatOrganismCockpitRouteReadiness;
  readonly operatorNextCommand: string | undefined;
}): string {
  if (!input.setupConfigured) {
    return "/onboarding --json";
  }
  if (input.operatorNextCommand !== undefined) {
    return input.operatorNextCommand;
  }
  if (input.backgroundTasks > 0) {
    return "/task-tree --json";
  }
  if (input.latestWorkflow.blocker !== undefined) {
    return input.latestWorkflow.inspect;
  }
  if (!input.lastReceiptAvailable) {
    return "/workflow elastic";
  }
  if (input.routeReadiness.status === "partial") {
    return input.routeReadiness.nextProofCommand;
  }
  return "/route last --json";
}

function workflowOperatorNextCommand(receipt: ChatWorkflowTurnReceipt): string | undefined {
  return workflowOperatorActionSummary(receipt)?.commands.find((command) =>
    command.startsWith("/merge-task ") || command.startsWith("/task-tree drive ")
  );
}

function buildOrganismCockpitRouteReadiness(input: {
  readonly setupConfigured: boolean;
  readonly backgroundTasks: number;
  readonly lastReceiptAvailable: boolean;
  readonly fullLaneMix: boolean;
  readonly backgroundEvidence: boolean;
  readonly directEvidence: boolean;
  readonly societyEvidence: boolean;
  readonly elasticEvidence: boolean;
}): ChatOrganismCockpitRouteReadiness {
  if (!input.setupConfigured) {
    return routeReadiness("setup-required", [], "/onboarding --json", [
      "/onboarding --json",
      "/setup verify --json",
      "/workflow elastic",
    ], "finish setup before proving organism routes");
  }
  if (input.backgroundTasks > 0) {
    return routeReadiness("active-distribution", [], "/task-tree --json", [
      "/task-tree --json",
      "/tasks --json",
      "/route last --json",
    ], "background distribution is active; inspect before starting another proof route");
  }
  if (!input.lastReceiptAvailable) {
    return routeReadiness("no-receipt", ["background", "direct", "society", "elastic", "integration"], "/workflow elastic", [
      "/workflow elastic",
      "/workflow organism",
      "/workflow society",
      "/route last --json",
    ], "no settled workflow receipt yet; start with the elastic society route");
  }
  const missing = organismCockpitRouteGaps(input);
  if (missing.length === 0) {
    return routeReadiness("proven", [], "/route last --json", [
      "/route last --json",
      "/task-tree --json",
      "/components --json",
    ], "direct, background, fixed society, elastic society, and integrated lane mix are proven");
  }
  const next = organismCockpitRouteGapCommand(missing[0]!);
  return routeReadiness("partial", missing, next, uniqueCommands([
    next,
    ...missing.map(organismCockpitRouteGapCommand),
    "/route last --json",
    "/task-tree --json",
  ]), `missing ${missing.map(organismCockpitRouteGapLabel).join(", ")} evidence`);
}

function organismCockpitRouteGaps(input: {
  readonly fullLaneMix: boolean;
  readonly backgroundEvidence: boolean;
  readonly directEvidence: boolean;
  readonly societyEvidence: boolean;
  readonly elasticEvidence: boolean;
}): readonly ChatOrganismCockpitRouteGap[] {
  const gaps: ChatOrganismCockpitRouteGap[] = [];
  if (!input.backgroundEvidence) {
    gaps.push("background");
  }
  if (!input.directEvidence) {
    gaps.push("direct");
  }
  if (!input.societyEvidence) {
    gaps.push("society");
  }
  if (!input.elasticEvidence) {
    gaps.push("elastic");
  }
  if (!input.fullLaneMix) {
    gaps.push("integration");
  }
  return gaps;
}

function organismCockpitRouteGapCommand(gap: ChatOrganismCockpitRouteGap): string {
  switch (gap) {
    case "background":
    case "direct":
    case "elastic":
    case "integration":
      return "/workflow elastic";
    case "society":
      return "/workflow society";
  }
}

function organismCockpitRouteGapLabel(gap: ChatOrganismCockpitRouteGap): string {
  switch (gap) {
    case "background":
      return "background distribution";
    case "direct":
      return "direct coordinator";
    case "society":
      return "fixed society";
    case "elastic":
      return "elastic society";
    case "integration":
      return "single-receipt full lane mix";
  }
}

function routeReadiness(
  status: ChatOrganismCockpitRouteReadiness["status"],
  missing: readonly ChatOrganismCockpitRouteGap[],
  nextProofCommand: string,
  proofCommands: readonly string[],
  summary: string
): ChatOrganismCockpitRouteReadiness {
  return {
    protocol: "omega-chat-organism-route-readiness/v0",
    status,
    missing,
    nextProofCommand,
    proofCommands,
    summary,
  };
}

function uniqueCommands(commands: readonly string[]): readonly string[] {
  return [...new Set(commands)];
}

function organismCockpitHeadline(status: ChatOrganismCockpitStatus): string {
  switch (status) {
    case "setup-required":
      return "finish onboarding before model work, shell work, or live delivery";
    case "active-distribution":
      return "background task distribution is active; inspect task-tree progress before claiming completion";
    case "full-organism-proven":
      return "latest workflow proves direct, background, society, and elastic organism routes";
    case "workflow-evidence-partial":
      return "latest workflow exists; inspect or run elastic organism route to prove the full lane mix";
    case "ready-for-organism-turn":
      return "route the next complex task through the recommended elastic team";
  }
}

function buildOrganismCockpitLanes(input: {
  readonly setupConfigured: boolean;
  readonly backgroundEvidence: boolean;
  readonly directEvidence: boolean;
  readonly societyEvidence: boolean;
  readonly elasticEvidence: boolean;
  readonly fullLaneMix: boolean;
  readonly backgroundTasks: number;
}): readonly ChatOrganismCockpitLane[] {
  const readyOrSetup = (proven: boolean): ChatOrganismCockpitLaneStatus =>
    !input.setupConfigured ? "setup-required" : proven ? "proven" : "ready";
  return [
    {
      id: "background",
      label: "Background work",
      status: input.backgroundTasks > 0 ? "active" : readyOrSetup(input.backgroundEvidence),
      command: "/tasks --json",
      commands: ["/background researcher <task>", "/tasks --json", "/task-tree --json"],
      evidence: input.backgroundTasks > 0
        ? `${input.backgroundTasks} active background task(s)`
        : input.backgroundEvidence ? "latest workflow has background/distribution evidence" : "ready through background task distribution",
    },
    {
      id: "direct",
      label: "Direct coordinator",
      status: readyOrSetup(input.directEvidence),
      command: "/workflow direct",
      commands: ["/workflow direct", "/route direct", "/task-tree --json"],
      evidence: input.directEvidence ? "latest workflow has direct-lane evidence" : "ready for coordinator decisions",
    },
    {
      id: "society",
      label: "Fixed society",
      status: readyOrSetup(input.societyEvidence),
      command: "/society --json",
      commands: ["/society --json", "/society-mode auto", "/agents --json"],
      evidence: input.societyEvidence ? "latest workflow has society evidence" : "ready for governed multi-agent synthesis",
    },
    {
      id: "elastic",
      label: "Elastic society",
      status: readyOrSetup(input.elasticEvidence),
      command: "/workflow elastic",
      commands: ["/workflow elastic", "/society-mode elastic", "/route elastic"],
      evidence: input.elasticEvidence ? "latest workflow has elastic-society evidence" : "ready for adaptive team sizing",
    },
    {
      id: "integration",
      label: "Full organism integration",
      status: readyOrSetup(input.fullLaneMix),
      command: "/route last --json",
      commands: ["/route last --json", "/capabilities --json", "/memory --json", "/realtime --json"],
      evidence: input.fullLaneMix ? "latest workflow has full organism lane mix" : "prove direct + background + society lanes together",
    },
  ];
}

function buildOrganismCockpitOrgans(setupConfigured: boolean): readonly ChatOrganismCockpitOrgan[] {
  const status = setupConfigured ? "inspectable" : "needs-setup";
  return [
    {
      id: "workflow",
      label: "Workflow routing",
      status,
      command: "/route last --json",
      commands: ["/workflow elastic", "/workflow organism", "/route last --json"],
      purpose: "choose the recommended elastic team, a direct answer, the full Omega task tree, or fixed society execution, and inspect the last route receipt",
    },
    {
      id: "task-distribution",
      label: "Task distribution",
      status,
      command: "/task-tree --json",
      commands: ["/task-tree --json", "/tasks --json", "/background researcher <task>"],
      purpose: "split complex work across background, direct, and society lanes",
    },
    {
      id: "society",
      label: "Agent society",
      status,
      command: "/society --json",
      commands: ["/society --json", "/society-mode elastic", "/agents --json"],
      purpose: "inspect fixed and elastic society routes before delegating team work",
    },
    {
      id: "memory-context",
      label: "Memory and context",
      status,
      command: "/memory --json",
      commands: ["/memory --json", "/learned --json", "/context next --json"],
      purpose: "inspect stored memory, project conventions, and pinned context",
    },
    {
      id: "tools-mcp",
      label: "Tools and MCP",
      status,
      command: "/capabilities --json",
      commands: ["/capabilities --json", "/tools --json", "/mcp list --json"],
      purpose: "verify built-in tools, MCP bridge posture, apps, plugins, and skills",
    },
    {
      id: "harness-proof",
      label: "Harness proof spine",
      status,
      command: "harness_status",
      commands: ["harness_status", "/why --json", "/release evidence --json"],
      purpose: "inspect reality-kernel, promotion-ledger, verified memory/release promotion, and tool-admission posture",
    },
    {
      id: "framework-runtime",
      label: "Framework runtime",
      status,
      command: "/framework --json",
      commands: ["/framework --json", "/capabilities --json", "/tools --json"],
      purpose: "inspect runtime organs, RSI, tool forge, foraging, metacognition, and causal-attribution posture",
    },
    {
      id: "component-audit",
      label: "Component audit",
      status,
      command: "/components --json",
      commands: ["/components --json", "/readiness --json", "/release matrix --json"],
      purpose: "verify chat components, release evidence, slash coverage, and deployment-readiness blockers",
    },
    {
      id: "realtime",
      label: "Realtime",
      status,
      command: "/realtime --json",
      commands: ["/realtime --json", "/activity --json", "/queue --json"],
      purpose: "inspect live turn state, queued work, session continuity, and notifications",
    },
    {
      id: "safety",
      label: "Safety",
      status,
      command: "/permissions --json",
      commands: ["/permissions --json", "/sandbox --json", "/doctor --json"],
      purpose: "check approvals, sandbox posture, diagnostics, and safe execution boundaries",
    },
  ];
}
