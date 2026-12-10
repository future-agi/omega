import {
  buildChatReleasePriorityPlan,
  CHAT_RELEASE_PRIORITY_STAGES,
  type ChatReleasePriorityPlan,
  type ChatReleasePriorityStageId
} from "./release-priority.js";

export type ChatM1ComponentReleasePhase = "M-1";
export type ChatM1ComponentReleaseStatus = "ready" | "available" | "needs-action";

export const CHAT_M1_COMPONENT_RELEASE_LABEL = "omega-chat-terminal-baseline/m1-r0";
export const CHAT_M1_COMPONENT_RELEASE_VERSION_ID = "m1-r0";
export const CHAT_M1_COMPONENT_RELEASE_VERSION = "0.1.0";
export const CHAT_M1_COMPONENT_RELEASE_PHASE = "M-1";
export const CHAT_M1_PACKAGE_VERSION_MARKER = "0.0.1";

export interface ChatM1ComponentReleaseVersionIdentity {
  readonly scope: "m1-chat-release-contract";
  readonly releaseVersion: typeof CHAT_M1_COMPONENT_RELEASE_VERSION;
  readonly packageVersionsSynced: false;
  readonly packageVersionMarker: typeof CHAT_M1_PACKAGE_VERSION_MARKER;
  readonly note: "0.1.0 is the M-1 release identity; workspace package versions remain pre-baseline until the deferred version-sync slice.";
}

export const CHAT_M1_COMPONENT_RELEASE_VERSION_IDENTITY: ChatM1ComponentReleaseVersionIdentity = {
  scope: "m1-chat-release-contract",
  releaseVersion: CHAT_M1_COMPONENT_RELEASE_VERSION,
  packageVersionsSynced: false,
  packageVersionMarker: CHAT_M1_PACKAGE_VERSION_MARKER,
  note: "0.1.0 is the M-1 release identity; workspace package versions remain pre-baseline until the deferred version-sync slice."
};

export interface ChatM1ComponentReleaseSafety {
  readonly auditOnly: true;
  readonly deterministic: true;
  readonly runsCommands: false;
  readonly writes: false;
  readonly startsServer: false;
  readonly readsSecrets: false;
  readonly liveNetwork: false;
  readonly modelTurn: false;
}

export const CHAT_M1_COMPONENT_RELEASE_SAFETY: ChatM1ComponentReleaseSafety = {
  auditOnly: true,
  deterministic: true,
  runsCommands: false,
  writes: false,
  startsServer: false,
  readsSecrets: false,
  liveNetwork: false,
  modelTurn: false
};

export type ChatM1ComponentUserValueAuditStatus = "covered" | "needs-action";
export type ChatM1ComponentUserValueAuditCheckId =
  | "helps-chat-user-by"
  | "next-command"
  | "safety"
  | "release-relevance";

export interface ChatM1ComponentUserValueAuditSafety {
  readonly auditOnly: true;
  readonly commandOnly: true;
  readonly noShell: true;
  readonly noNetwork: true;
  readonly noWrites: true;
  readonly noServerStart: true;
  readonly noSecretReads: true;
  readonly noModelTurn: true;
}

export interface ChatM1ComponentUserValueAuditCheck {
  readonly id: ChatM1ComponentUserValueAuditCheckId;
  readonly status: ChatM1ComponentUserValueAuditStatus;
  readonly evidence: string;
  readonly command?: string;
}

export interface ChatM1ComponentUserValueAudit {
  readonly protocol: "omega-chat-m1-component-user-value-audit/v0";
  readonly componentId: string;
  readonly status: ChatM1ComponentUserValueAuditStatus;
  readonly helpsChatUserBy: string;
  readonly nextCommand: string;
  readonly releaseRelevance: string;
  readonly checks: readonly ChatM1ComponentUserValueAuditCheck[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export interface ChatM1ComponentUserValueAuditSummary {
  readonly protocol: "omega-chat-m1-component-user-value-audit-summary/v0";
  readonly status: "ready" | "needs-action";
  readonly total: number;
  readonly covered: number;
  readonly needsAction: number;
  readonly requiredChecks: readonly ChatM1ComponentUserValueAuditCheckId[];
  readonly next: readonly string[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export type ChatM1ComponentEndToEndWiringAuditStatus = "covered" | "needs-action";
export type ChatM1ComponentEndToEndWiringAuditCheckId =
  | "user-value"
  | "inspection-route"
  | "workflow-route"
  | "command-registration"
  | "focused-tests"
  | "priority-stage"
  | "safety";

export interface ChatM1ComponentEndToEndWiringAuditCheck {
  readonly id: ChatM1ComponentEndToEndWiringAuditCheckId;
  readonly status: ChatM1ComponentEndToEndWiringAuditStatus;
  readonly evidence: string;
  readonly command?: string;
}

export interface ChatM1ComponentEndToEndWiringAudit {
  readonly protocol: "omega-chat-m1-component-end-to-end-wiring-audit/v0";
  readonly componentId: string;
  readonly status: ChatM1ComponentEndToEndWiringAuditStatus;
  readonly priorityStage: ChatReleasePriorityStageId;
  readonly userOutcome: string;
  readonly inspectCommands: readonly string[];
  readonly workflowCommands: readonly string[];
  readonly nextCommand: string;
  readonly checks: readonly ChatM1ComponentEndToEndWiringAuditCheck[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export interface ChatM1ComponentEndToEndWiringAuditSummary {
  readonly protocol: "omega-chat-m1-component-end-to-end-wiring-audit-summary/v0";
  readonly status: "ready" | "needs-action";
  readonly total: number;
  readonly covered: number;
  readonly needsAction: number;
  readonly requiredChecks: readonly ChatM1ComponentEndToEndWiringAuditCheckId[];
  readonly priorityStages: readonly ChatReleasePriorityStageId[];
  readonly next: readonly string[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export type ChatM1ComponentCommandRegistrationProofStatus = "ready" | "needs-action";
export type ChatM1ComponentCommandRegistrationProofSource =
  | "slash-registry-resolution"
  | "static-release-catalog"
  | "not-provided";

export interface ChatM1ComponentCommandRegistrationProofCommand {
  readonly command: string;
  readonly token: string;
  readonly status: "registered" | "missing" | "not-slash-command" | "model-turn-workflow";
  readonly resolvedName?: string;
}

export interface ChatM1ComponentCommandRegistrationProof {
  readonly protocol: "omega-chat-m1-component-command-registration-proof/v0";
  readonly componentId: string;
  readonly status: ChatM1ComponentCommandRegistrationProofStatus;
  readonly source: ChatM1ComponentCommandRegistrationProofSource;
  readonly expected: number;
  readonly registered: number;
  readonly missing: number;
  readonly missingCommands: readonly string[];
  readonly commands: readonly ChatM1ComponentCommandRegistrationProofCommand[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export interface ChatM1ComponentCommandRegistrationProofSummary {
  readonly protocol: "omega-chat-m1-component-command-registration-proof-summary/v0";
  readonly status: ChatM1ComponentCommandRegistrationProofStatus;
  readonly source: ChatM1ComponentCommandRegistrationProofSource;
  readonly totalComponents: number;
  readonly readyComponents: number;
  readonly needsActionComponents: number;
  readonly expected: number;
  readonly registered: number;
  readonly missing: number;
  readonly missingCommands: readonly string[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export type ChatM1ComponentFocusedTestProofStatus = "ready" | "needs-action";

export interface ChatM1ComponentFocusedTestProof {
  readonly protocol: "omega-chat-m1-component-focused-test-proof/v0";
  readonly componentId: string;
  readonly status: ChatM1ComponentFocusedTestProofStatus;
  readonly source: "focused-test-catalog";
  readonly testFiles: readonly string[];
  readonly assertions: readonly string[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export interface ChatM1ComponentFocusedTestProofSummary {
  readonly protocol: "omega-chat-m1-component-focused-test-proof-summary/v0";
  readonly status: ChatM1ComponentFocusedTestProofStatus;
  readonly totalComponents: number;
  readonly readyComponents: number;
  readonly needsActionComponents: number;
  readonly testFiles: readonly string[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export type ChatM1ComponentLocalWiringAuditStatus = "ready" | "needs-action";
export type ChatM1ComponentLocalWiringAreaStatus = "wired" | "needs-action";
export type ChatM1ComponentBackendBoundaryStatus = "receipt-only" | "manual" | "not-available";
export type ChatM1ComponentDefaultSurface = "shown" | "manual-only" | "hidden" | "not-available-only";
export type ChatM1ComponentLocalWiringAreaId =
  | "setup-onboarding"
  | "live-terminal-ux"
  | "commands-actions"
  | "memory-transparency"
  | "society-team-subagents"
  | "tools-mcp"
  | "realtime-status"
  | "permissions-safety"
  | "tasks-background-lanes"
  | "active-turn-queue-status";

export interface ChatM1ComponentLocalWiringArea {
  readonly id: ChatM1ComponentLocalWiringAreaId;
  readonly label: string;
  readonly status: ChatM1ComponentLocalWiringAreaStatus;
  readonly defaultSurface: "shown";
  readonly localModules: readonly string[];
  readonly commands: readonly string[];
  readonly evidence: string;
}

export interface ChatM1ComponentBackendBoundary {
  readonly id:
    | "messaging-app-delivery"
    | "cloud-backend-orchestration"
    | "hosted-workflow-automation"
    | "prompt-registry-injection";
  readonly label: string;
  readonly status: ChatM1ComponentBackendBoundaryStatus;
  readonly defaultSurface: Exclude<ChatM1ComponentDefaultSurface, "shown">;
  readonly commands: readonly string[];
  readonly reason: string;
  readonly localFallback: readonly string[];
}

export interface ChatM1ComponentLocalWiringAudit {
  readonly protocol: "omega-chat-m1-local-component-wiring-audit/v0";
  readonly status: ChatM1ComponentLocalWiringAuditStatus;
  readonly source: "component-release-local-module-catalog";
  readonly requiredAreas: number;
  readonly wired: number;
  readonly needsAction: number;
  readonly areas: readonly ChatM1ComponentLocalWiringArea[];
  readonly backendBoundaries: readonly ChatM1ComponentBackendBoundary[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export type ChatM1ComponentUserWiringMode =
  | "local-default"
  | "manual-receipt"
  | "guarded-action"
  | "hidden-backend";

export type ChatM1ComponentUserWiringReleaseStep =
  | "onboarding"
  | "live-terminal"
  | "commands"
  | "components"
  | "handoff";

export interface ChatM1ComponentUserWiringRoute {
  readonly id: ChatM1ComponentLocalWiringAreaId;
  readonly label: string;
  readonly status: "ready" | "needs-action";
  readonly mode: Exclude<ChatM1ComponentUserWiringMode, "hidden-backend">;
  readonly defaultSurface: "shown";
  readonly userOutcome: string;
  readonly provesWith: string;
  readonly commands: readonly string[];
  readonly evidence: string;
}

export interface ChatM1ComponentUserWiringBackendBoundary {
  readonly id: ChatM1ComponentBackendBoundary["id"];
  readonly label: string;
  readonly status: ChatM1ComponentBackendBoundaryStatus;
  readonly mode: "hidden-backend";
  readonly defaultSurface: ChatM1ComponentBackendBoundary["defaultSurface"];
  readonly reason: string;
  readonly localFallback: readonly string[];
}

export interface ChatM1ComponentUserWiringAudit {
  readonly protocol: "omega-chat-m1-component-user-wiring-audit/v0";
  readonly status: "ready" | "needs-action";
  readonly releaseOrder: readonly ChatM1ComponentUserWiringReleaseStep[];
  readonly defaultSafeSurface: "/components --json";
  readonly visibleRoutes: readonly ChatM1ComponentUserWiringRoute[];
  readonly backendBoundaries: readonly ChatM1ComponentUserWiringBackendBoundary[];
  readonly counts: {
    readonly totalVisible: number;
    readonly localDefault: number;
    readonly manualReceipt: number;
    readonly guardedAction: number;
    readonly hiddenBackend: number;
    readonly needsAction: number;
  };
  readonly next: readonly string[];
  readonly safety: ChatM1ComponentUserValueAuditSafety;
}

export const CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY: ChatM1ComponentUserValueAuditSafety = {
  auditOnly: true,
  commandOnly: true,
  noShell: true,
  noNetwork: true,
  noWrites: true,
  noServerStart: true,
  noSecretReads: true,
  noModelTurn: true
};

const CHAT_M1_COMPONENT_USER_VALUE_AUDIT_CHECKS = [
  "helps-chat-user-by",
  "next-command",
  "safety",
  "release-relevance"
] as const satisfies readonly ChatM1ComponentUserValueAuditCheckId[];

const CHAT_M1_COMPONENT_END_TO_END_WIRING_AUDIT_CHECKS = [
  "user-value",
  "inspection-route",
  "workflow-route",
  "command-registration",
  "focused-tests",
  "priority-stage",
  "safety"
] as const satisfies readonly ChatM1ComponentEndToEndWiringAuditCheckId[];

export interface ChatM1ComponentReleaseRouteGroupInput {
  readonly id: string;
  readonly label: string;
  readonly status: ChatM1ComponentReleaseStatus;
  readonly wired: boolean;
  readonly inspectionCommands?: readonly string[];
  readonly workflowCommands?: readonly string[];
  readonly commandRegistrationProof?: ChatM1ComponentCommandRegistrationProof;
  readonly focusedTestProof?: ChatM1ComponentFocusedTestProof;
}

export interface ChatM1ComponentRelease {
  readonly id: string;
  readonly label: string;
  readonly releaseLabel: typeof CHAT_M1_COMPONENT_RELEASE_LABEL;
  readonly releaseVersionId: typeof CHAT_M1_COMPONENT_RELEASE_VERSION_ID;
  readonly componentVersionId: string;
  readonly phase: ChatM1ComponentReleasePhase;
  readonly version: string;
  readonly versionIdentity: ChatM1ComponentReleaseVersionIdentity;
  readonly status: ChatM1ComponentReleaseStatus;
  readonly wired: boolean;
  readonly ownerRoute: "/components --json";
  readonly safety: ChatM1ComponentReleaseSafety;
  readonly userValueAudit: ChatM1ComponentUserValueAudit;
  readonly endToEndWiringAudit: ChatM1ComponentEndToEndWiringAudit;
  readonly commandRegistrationProof: ChatM1ComponentCommandRegistrationProof;
  readonly focusedTestProof: ChatM1ComponentFocusedTestProof;
  readonly localModules: readonly string[];
  readonly summary: string;
}

export interface ChatM1ComponentReleaseManifest {
  readonly protocol: "omega-chat-m1-component-release-manifest/v0";
  readonly milestone: "M-1 usable terminal chat layer";
  readonly releaseLabel: typeof CHAT_M1_COMPONENT_RELEASE_LABEL;
  readonly releaseVersionId: typeof CHAT_M1_COMPONENT_RELEASE_VERSION_ID;
  readonly componentVersionIdFormat: "omega-chat.<component>@m1-r0";
  readonly ownerRoute: "/components --json";
  readonly sourceCommand: ChatM1ComponentReleaseManifestSourceCommand;
  readonly phase: ChatM1ComponentReleasePhase;
  readonly version: string;
  readonly versionIdentity: ChatM1ComponentReleaseVersionIdentity;
  readonly status: "ready" | "needs-action";
  readonly coverage: {
    readonly total: number;
    readonly versioned: number;
    readonly ready: number;
    readonly available: number;
    readonly needsAction: number;
    readonly missingDefinitions: number;
    readonly missingRouteGroups: number;
  };
  readonly missingDefinitions: readonly string[];
  readonly missingRouteGroups: readonly string[];
  readonly components: readonly ChatM1ComponentRelease[];
  readonly userValueAudit: ChatM1ComponentUserValueAuditSummary;
  readonly endToEndWiringAudit: ChatM1ComponentEndToEndWiringAuditSummary;
  readonly commandRegistrationProof: ChatM1ComponentCommandRegistrationProofSummary;
  readonly focusedTestProof: ChatM1ComponentFocusedTestProofSummary;
  readonly localWiringAudit: ChatM1ComponentLocalWiringAudit;
  readonly userWiringAudit: ChatM1ComponentUserWiringAudit;
  readonly priority: ChatReleasePriorityPlan;
  readonly safety: ChatM1ComponentReleaseSafety;
}

export type ChatM1ComponentReleaseManifestSourceCommand = "/readiness --json" | "/framework --json";

interface ChatM1ComponentReleaseDefinition {
  readonly id: string;
  readonly componentVersionId: string;
  readonly phase: ChatM1ComponentReleasePhase;
  readonly version: string;
  readonly summary: string;
  readonly localModules: readonly string[];
  readonly userValue: {
    readonly helpsChatUserBy: string;
    readonly nextCommand: string;
    readonly releaseRelevance: string;
  };
}

const UNVERSIONED_COMPONENT_VERSION = "0.0.0-unversioned";

const CHAT_M1_COMPONENT_RELEASE_DEFINITIONS = [
  {
    id: "setup-onboarding",
    componentVersionId: chatM1ComponentVersionId("setup-onboarding"),
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    summary: "Setup, onboarding, model selection, and readiness progress routes.",
    localModules: [
      "packages/cli/src/chat/setup-surface.ts",
      "packages/cli/src/chat/setup-wizard.ts",
      "packages/cli/src/chat/setup-progress.ts",
      "packages/cli/src/chat/terminal-setup-surface.ts"
    ],
    userValue: {
      helpsChatUserBy: "turning setup blockers into the next safe chat command instead of external docs",
      nextCommand: "/setup next --json",
      releaseRelevance: "fresh chat users can reach a known setup state before model, tool, or MCP work"
    }
  },
  {
    id: "command-orientation",
    componentVersionId: chatM1ComponentVersionId("command-orientation"),
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    summary: "Command discovery, aliases, quickstart, and turn-effect metadata.",
    localModules: [
      "packages/cli/src/chat/command-palette.ts",
      "packages/cli/src/chat/help-surface.ts",
      "packages/cli/src/chat/home-surface.ts",
      "packages/cli/src/chat/turn-actions-surface.ts"
    ],
    userValue: {
      helpsChatUserBy: "making command purpose, aliases, and turn effects visible before a user runs them",
      nextCommand: "/help --cheatsheet",
      releaseRelevance: "the terminal chat release is operable by a new user without hidden command knowledge"
    }
  },
  {
    id: "context-workflow",
    componentVersionId: chatM1ComponentVersionId("context-workflow"),
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    summary: "Context inspection, repo map, coding workflow, tests, and diffs.",
    localModules: [
      "packages/cli/src/chat/context-surface.ts",
      "packages/cli/src/chat/local-workflow-surface.ts",
      "packages/cli/src/chat/diff-surface.ts",
      "packages/cli/src/chat/edit-diff.ts"
    ],
    userValue: {
      helpsChatUserBy: "showing what context is loaded and the next command for moving toward a diff",
      nextCommand: "/context next --json",
      releaseRelevance: "first coding tasks can stay inside chat from context selection through verification"
    }
  },
  {
    id: "tools-mcp-apps",
    componentVersionId: chatM1ComponentVersionId("tools-mcp-apps"),
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    summary: "Tools, MCP resources, apps, plugins, skills, and capability inventory.",
    localModules: [
      "packages/cli/src/chat/capability-surface.ts",
      "packages/cli/src/chat/mcp-bridge.ts",
      "packages/cli/src/chat/external-platform-surface.ts",
      "packages/cli/src/chat/file-backed-inventory.ts"
    ],
    userValue: {
      helpsChatUserBy: "showing tools, MCP, apps, plugins, and skills with gates before use",
      nextCommand: "/capabilities --json",
      releaseRelevance: "capabilities are governed chat affordances instead of passive receipts or hidden integrations"
    }
  },
  {
    id: "memory-learning",
    componentVersionId: chatM1ComponentVersionId("memory-learning"),
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    summary: "Memory transparency, stored conventions, audits, and rollback routes.",
    localModules: [
      "packages/cli/src/chat/memory-transparency-surface.ts",
      "packages/cli/src/chat/learning-workflow.ts",
      "packages/cli/src/chat/project-instructions.ts",
      "packages/cli/src/chat/why-surface.ts"
    ],
    userValue: {
      helpsChatUserBy: "letting the user inspect stored memory, search it, and review conflicts in the visible records",
      nextCommand: "/memory --json",
      releaseRelevance: "memory records have inspection, audit, and convention-removal commands"
    }
  },
  {
    id: "realtime-notifications",
    componentVersionId: chatM1ComponentVersionId("realtime-notifications"),
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    summary: "Realtime status, attach guidance, and notification receipts.",
    localModules: [
      "packages/cli/src/chat/realtime-surface.ts",
      "packages/cli/src/chat/notifications-surface.ts",
      "packages/cli/src/chat/channels-surface.ts",
      "packages/cli/src/chat/connection-surface.ts"
    ],
    userValue: {
      helpsChatUserBy: "showing local realtime and notification receipts while keeping live attach, messaging delivery, and probes explicit",
      nextCommand: "/realtime --json",
      releaseRelevance: "realtime status is receipt-only by default; live delivery and cloud messaging stay hidden until backend support exists"
    }
  },
  {
    id: "society-team",
    componentVersionId: chatM1ComponentVersionId("society-team"),
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    summary: "Agent roster, society view, background tasks, cancellation, and merge lanes.",
    localModules: [
      "packages/cli/src/chat/team-surface.ts",
      "packages/cli/src/chat/background-lane-surface.ts",
      "packages/cli/src/chat/agent-control-surface.ts",
      "packages/cli/src/chat/background-tasks.ts"
    ],
    userValue: {
      helpsChatUserBy: "turning society agents, background tasks, cancellation, and merges into inspectable chat lanes",
      nextCommand: "/tasks --json",
      releaseRelevance: "parallel work is accountable to the chat user before it affects the main lane"
    }
  },
  {
    id: "safety-health",
    componentVersionId: chatM1ComponentVersionId("safety-health"),
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    summary: "Permissions, setup verification, health, doctor, debug, and approval routes.",
    localModules: [
      "packages/cli/src/chat/safety-controls-surface.ts",
      "packages/cli/src/chat/approval-gate.ts",
      "packages/cli/src/chat/health-runtime.ts",
      "packages/cli/src/chat/setup-wizard.ts"
    ],
    userValue: {
      helpsChatUserBy: "showing permissions, sandbox posture, approvals, and health before risky actions",
      nextCommand: "/permissions --json",
      releaseRelevance: "release safety is user-visible and command-gated rather than implied by implementation"
    }
  },
  {
    id: "session-handoff",
    componentVersionId: chatM1ComponentVersionId("session-handoff"),
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    summary: "Session status, durable sessions, context copy, and handoff receipts.",
    localModules: [
      "packages/cli/src/chat/sessions-surface.ts",
      "packages/cli/src/chat/handoff-surface.ts",
      "packages/cli/src/chat/copy-surface.ts",
      "packages/cli/src/chat/session-runtime.ts"
    ],
    userValue: {
      helpsChatUserBy: "packaging session state, release evidence, and handoff context for the next engineer",
      nextCommand: "/handoff next --json",
      releaseRelevance: "work remains durable across chat sessions and operator handoff"
    }
  }
] as const satisfies readonly ChatM1ComponentReleaseDefinition[];

export function buildChatM1ComponentRelease(
  group: ChatM1ComponentReleaseRouteGroupInput
): ChatM1ComponentRelease {
  const definition = componentReleaseDefinition(group.id);
  const commandRegistrationProof = group.commandRegistrationProof ?? staticCommandRegistrationProof(group);
  const focusedTestProof = group.focusedTestProof ?? staticFocusedTestProof(group.id);
  const audit = buildChatM1ComponentEndToEndWiringAudit(group, definition, commandRegistrationProof, focusedTestProof);
  return {
    id: group.id,
    label: group.label,
    releaseLabel: CHAT_M1_COMPONENT_RELEASE_LABEL,
    releaseVersionId: CHAT_M1_COMPONENT_RELEASE_VERSION_ID,
    componentVersionId: definition?.componentVersionId ?? chatM1ComponentVersionId(group.id),
    phase: definition?.phase ?? CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: definition?.version ?? UNVERSIONED_COMPONENT_VERSION,
    versionIdentity: CHAT_M1_COMPONENT_RELEASE_VERSION_IDENTITY,
    status: definition === undefined ? "needs-action" : group.status,
    wired: group.wired,
    ownerRoute: "/components --json",
    safety: CHAT_M1_COMPONENT_RELEASE_SAFETY,
    userValueAudit: buildChatM1ComponentUserValueAudit(group, definition),
    endToEndWiringAudit: audit,
    commandRegistrationProof,
    focusedTestProof,
    localModules: definition?.localModules ?? [],
    summary: definition?.summary ?? "Route group is present but has no M-1 release definition."
  };
}

export function buildChatM1ComponentReleaseManifest(
  groups: readonly ChatM1ComponentReleaseRouteGroupInput[],
  options: { readonly sourceCommand?: ChatM1ComponentReleaseManifestSourceCommand } = {}
): ChatM1ComponentReleaseManifest {
  const releaseComponents = groups.map(buildChatM1ComponentRelease);
  const groupIds = new Set(groups.map((group) => group.id));
  const missingDefinitions = releaseComponents
    .filter((component) => component.version === UNVERSIONED_COMPONENT_VERSION)
    .map((component) => component.id);
  const missingRouteGroups = CHAT_M1_COMPONENT_RELEASE_DEFINITIONS
    .filter((definition) => !groupIds.has(definition.id))
    .map((definition) => definition.id);
  const ready = releaseComponents.filter((component) => component.status === "ready").length;
  const available = releaseComponents.filter((component) => component.status === "available").length;
  const needsAction = releaseComponents.filter((component) => component.status === "needs-action").length;
  const userValueAudit = buildChatM1ComponentUserValueAuditSummary(releaseComponents);
  const endToEndWiringAudit = buildChatM1ComponentEndToEndWiringAuditSummary(releaseComponents);
  const commandRegistrationProof = buildChatM1ComponentCommandRegistrationProofSummary(releaseComponents);
  const focusedTestProof = buildChatM1ComponentFocusedTestProofSummary(releaseComponents);
  const localWiringAudit = buildChatM1ComponentLocalWiringAudit();
  const userWiringAudit = buildChatM1ComponentUserWiringAudit(localWiringAudit);
  const status = needsAction > 0
    || missingDefinitions.length > 0
    || missingRouteGroups.length > 0
    || commandRegistrationProof.status !== "ready"
    || focusedTestProof.status !== "ready"
    || endToEndWiringAudit.status !== "ready"
    || localWiringAudit.status !== "ready"
    || userWiringAudit.status !== "ready"
    ? "needs-action"
    : "ready";

  return {
    protocol: "omega-chat-m1-component-release-manifest/v0",
    milestone: "M-1 usable terminal chat layer",
    releaseLabel: CHAT_M1_COMPONENT_RELEASE_LABEL,
    releaseVersionId: CHAT_M1_COMPONENT_RELEASE_VERSION_ID,
    componentVersionIdFormat: "omega-chat.<component>@m1-r0",
    ownerRoute: "/components --json",
    sourceCommand: options.sourceCommand ?? "/readiness --json",
    phase: CHAT_M1_COMPONENT_RELEASE_PHASE,
    version: CHAT_M1_COMPONENT_RELEASE_VERSION,
    versionIdentity: CHAT_M1_COMPONENT_RELEASE_VERSION_IDENTITY,
    status,
    coverage: {
      total: releaseComponents.length,
      versioned: releaseComponents.length - missingDefinitions.length,
      ready,
      available,
      needsAction,
      missingDefinitions: missingDefinitions.length,
      missingRouteGroups: missingRouteGroups.length
    },
    missingDefinitions,
    missingRouteGroups,
    components: releaseComponents,
    userValueAudit,
    endToEndWiringAudit,
    commandRegistrationProof,
    focusedTestProof,
    localWiringAudit,
    userWiringAudit,
    priority: buildChatReleasePriorityPlan("/components --json"),
    safety: CHAT_M1_COMPONENT_RELEASE_SAFETY
  };
}

function buildChatM1ComponentUserWiringAudit(
  localWiringAudit: ChatM1ComponentLocalWiringAudit
): ChatM1ComponentUserWiringAudit {
  const visibleRoutes = localWiringAudit.areas.map((area): ChatM1ComponentUserWiringRoute => {
    const mode = chatM1ComponentUserWiringMode(area.id);
    return {
      id: area.id,
      label: area.label,
      status: area.status === "wired" ? "ready" : "needs-action",
      mode,
      defaultSurface: area.defaultSurface,
      userOutcome: chatM1ComponentUserOutcome(area.id),
      provesWith: area.commands[0] ?? "/components --json",
      commands: area.commands,
      evidence: area.evidence
    };
  });
  const backendBoundaries = localWiringAudit.backendBoundaries.map((boundary): ChatM1ComponentUserWiringBackendBoundary => ({
    id: boundary.id,
    label: boundary.label,
    status: boundary.status,
    mode: "hidden-backend",
    defaultSurface: boundary.defaultSurface,
    reason: boundary.reason,
    localFallback: boundary.localFallback
  }));
  const localDefault = visibleRoutes.filter((route) => route.mode === "local-default").length;
  const manualReceipt = visibleRoutes.filter((route) => route.mode === "manual-receipt").length;
  const guardedAction = visibleRoutes.filter((route) => route.mode === "guarded-action").length;
  const needsAction = visibleRoutes.filter((route) => route.status === "needs-action").length;
  return {
    protocol: "omega-chat-m1-component-user-wiring-audit/v0",
    status: localWiringAudit.status === "ready" && needsAction === 0 ? "ready" : "needs-action",
    releaseOrder: ["onboarding", "live-terminal", "commands", "components", "handoff"],
    defaultSafeSurface: "/components --json",
    visibleRoutes,
    backendBoundaries,
    counts: {
      totalVisible: visibleRoutes.length,
      localDefault,
      manualReceipt,
      guardedAction,
      hiddenBackend: backendBoundaries.length,
      needsAction
    },
    next: ["/home --json", "/setup next --json", "/now --json", "/components --json", "/copy-context --json", "/release checklist --json"],
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

function chatM1ComponentUserWiringMode(
  areaId: ChatM1ComponentLocalWiringAreaId
): Exclude<ChatM1ComponentUserWiringMode, "hidden-backend"> {
  switch (areaId) {
    case "society-team-subagents":
    case "tasks-background-lanes":
      return "guarded-action";
    case "tools-mcp":
    case "realtime-status":
      return "manual-receipt";
    default:
      return "local-default";
  }
}

function chatM1ComponentUserOutcome(areaId: ChatM1ComponentLocalWiringAreaId): string {
  switch (areaId) {
    case "setup-onboarding":
      return "finish first-run setup from one guided path";
    case "live-terminal-ux":
      return "see loading, active turn, queue, and recovery state while work is running";
    case "commands-actions":
      return "find the right slash command and safe next action without command sprawl";
    case "memory-transparency":
      return "inspect, search, and review stored memory records";
    case "society-team-subagents":
      return "delegate or inspect subagent work through governed local receipts";
    case "tools-mcp":
      return "see tool, MCP, app, plugin, and skill availability before live use";
    case "realtime-status":
      return "inspect local realtime, notification, and channel receipts without claiming app delivery";
    case "permissions-safety":
      return "review permissions, sandbox, approvals, and health before risky actions";
    case "tasks-background-lanes":
      return "track, inspect, merge, or cancel background work from the chat";
    case "active-turn-queue-status":
      return "understand the current turn queue and replay/recovery options";
  }
}

function buildChatM1ComponentLocalWiringAudit(): ChatM1ComponentLocalWiringAudit {
  const areas: readonly ChatM1ComponentLocalWiringArea[] = [
    {
      id: "setup-onboarding",
      label: "Setup and onboarding",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/setup-surface.ts",
        "packages/cli/src/chat/setup-wizard.ts",
        "packages/cli/src/chat/setup-progress.ts",
        "packages/cli/src/chat/terminal-setup-surface.ts"
      ],
      commands: ["/setup status --json", "/setup next --json", "/setup bootstrap --json", "/onboarding --json"],
      evidence: "local setup receipts and wizard routes expose onboarding without hosted backend delivery"
    },
    {
      id: "live-terminal-ux",
      label: "Live terminal UX",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/live-terminal-ux.ts",
        "packages/cli/src/chat/terminal-io.ts",
        "packages/cli/src/chat/activity-surface.ts",
        "packages/cli/src/chat/statusline.ts"
      ],
      commands: ["/now --json", "/status --json", "/activity --json", "/loading --json"],
      evidence: "terminal cockpit, activity, statusline, and loading receipts are local no-turn surfaces"
    },
    {
      id: "commands-actions",
      label: "Commands and actions",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/command-palette.ts",
        "packages/cli/src/chat/help-surface.ts",
        "packages/cli/src/chat/home-surface.ts",
        "packages/cli/src/chat/turn-actions-surface.ts"
      ],
      commands: ["/commands --json", "/help --cheatsheet", "/actions --json", "/home --json"],
      evidence: "command discovery and action receipts are registered before any model turn"
    },
    {
      id: "memory-transparency",
      label: "Memory and transparency",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/memory-transparency-surface.ts",
        "packages/cli/src/chat/learning-workflow.ts",
        "packages/cli/src/chat/project-instructions.ts",
        "packages/cli/src/chat/why-surface.ts"
      ],
      commands: ["/memory --json", "/memory search chat --json", "/memory conflicts --json", "/why --json"],
      evidence: "memory inspection, conflict review, and why/audit receipts are local and reversible"
    },
    {
      id: "society-team-subagents",
      label: "Society, team, and subagents",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/team-surface.ts",
        "packages/cli/src/chat/subagents.ts",
        "packages/cli/src/chat/agent-control-surface.ts"
      ],
      commands: ["/agents --json", "/society --json", "/delegate researcher <task>"],
      evidence: "subagent roster and delegation posture are visible as governed chat receipts"
    },
    {
      id: "tools-mcp",
      label: "Tools and MCP",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/capability-surface.ts",
        "packages/cli/src/chat/mcp-bridge.ts",
        "packages/cli/src/chat/file-backed-inventory.ts",
        "packages/cli/src/chat/external-platform-surface.ts"
      ],
      commands: ["/capabilities --json", "/tools --json", "/mcp list --json", "/resources --json", "/prompts --json"],
      evidence: "tool and MCP inventory is local by default; live reads require explicit --live or --probe"
    },
    {
      id: "realtime-status",
      label: "Realtime and status",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/realtime-surface.ts",
        "packages/cli/src/chat/realtime-status.ts",
        "packages/cli/src/chat/connection-surface.ts",
        "packages/cli/src/chat/notifications-surface.ts",
        "packages/cli/src/chat/channels-surface.ts"
      ],
      commands: ["/realtime --json", "/realtime list --json", "/notifications --json", "/channels --json"],
      evidence: "realtime, connection, channel, and notification receipts stay local by default; they do not start servers, deliver messages, or claim cloud/backend messaging support"
    },
    {
      id: "permissions-safety",
      label: "Permissions and safety",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/safety-controls-surface.ts",
        "packages/cli/src/chat/approval-gate.ts",
        "packages/cli/src/chat/sandbox-policy.ts",
        "packages/cli/src/chat/retry-policy.ts",
        "packages/cli/src/chat/health-runtime.ts"
      ],
      commands: ["/permissions --json", "/sandbox --json", "/health --json", "/doctor --json"],
      evidence: "approval, sandbox, health, and recovery receipts are visible before risky work"
    },
    {
      id: "tasks-background-lanes",
      label: "Tasks and background lanes",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/background-lane-surface.ts",
        "packages/cli/src/chat/background-tasks.ts",
        "packages/cli/src/chat/background-runtime.ts",
        "packages/cli/src/chat/background-worktrees.ts"
      ],
      commands: ["/tasks --json", "/task <id> --json", "/background researcher <task>", "/cancel-task <id> --json"],
      evidence: "background work is inspectable and cancelable from local task receipts"
    },
    {
      id: "active-turn-queue-status",
      label: "Active-turn queue and status",
      status: "wired",
      defaultSurface: "shown",
      localModules: [
        "packages/cli/src/chat/active-turn-command-queue.ts",
        "packages/cli/src/chat/active-turn-input.ts",
        "packages/cli/src/chat/queue-surface.ts",
        "packages/cli/src/chat/status-surface.ts"
      ],
      commands: ["/queue --json", "/status --json", "/again --json", "/response --json"],
      evidence: "active-turn command queue, status, replay, and response receipts are local chat modules"
    }
  ];
  const backendBoundaries: readonly ChatM1ComponentBackendBoundary[] = [
    {
      id: "messaging-app-delivery",
      label: "Messaging app delivery",
      status: "receipt-only",
      defaultSurface: "hidden",
      commands: [],
      reason: "terminal chat can prepare local handoff receipts, but OAuth/app install, provider setup, backend routing, and message delivery remain outside this local release",
      localFallback: ["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json"]
    },
    {
      id: "cloud-backend-orchestration",
      label: "Cloud backend orchestration",
      status: "not-available",
      defaultSurface: "hidden",
      commands: [],
      reason: "hosted/cloud task orchestration is not implemented as a local chat module and is hidden from default end-user release surfaces",
      localFallback: ["/tasks --json", "/background researcher <task>", "/release checklist --json"]
    },
    {
      id: "hosted-workflow-automation",
      label: "Hosted workflow automation",
      status: "not-available",
      defaultSurface: "hidden",
      commands: [],
      reason: "hosted batch, routine, cloud planning, and review flows need a hosted backend that this release does not include; /schedule runs scheduled prompts locally",
      localFallback: ["/workflow context-diff --json", "/test [command]", "/handoff --json"]
    },
    {
      id: "prompt-registry-injection",
      label: "Prompt registry injection",
      status: "receipt-only",
      defaultSurface: "manual-only",
      commands: ["/prompts registry --json"],
      reason: "local prompt registry inspection is guidance-only; prompt activation is not injected into the running chat session",
      localFallback: ["/prompts --json", "/prompts registry list --json"]
    }
  ];
  const wired = areas.filter((area) => area.status === "wired").length;
  const needsAction = areas.length - wired;
  const backendBoundaryLeak = backendBoundaries
    .some((boundary) => (boundary.defaultSurface as ChatM1ComponentDefaultSurface) === "shown");
  return {
    protocol: "omega-chat-m1-local-component-wiring-audit/v0",
    status: needsAction === 0 && !backendBoundaryLeak ? "ready" : "needs-action",
    source: "component-release-local-module-catalog",
    requiredAreas: areas.length,
    wired,
    needsAction,
    areas,
    backendBoundaries,
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

function buildChatM1ComponentEndToEndWiringAudit(
  group: ChatM1ComponentReleaseRouteGroupInput,
  definition: ChatM1ComponentReleaseDefinition | undefined,
  commandRegistrationProof: ChatM1ComponentCommandRegistrationProof,
  focusedTestProof: ChatM1ComponentFocusedTestProof
): ChatM1ComponentEndToEndWiringAudit {
  const inspectCommands = group.inspectionCommands ?? [];
  const workflowCommands = group.workflowCommands ?? [];
  const priorityStage = componentPriorityStage(group.id);
  const userOutcome = definition?.userValue.helpsChatUserBy ?? "component user outcome is not documented yet";
  const releaseAcceptableStatus = group.status === "ready" || group.status === "available";
  const status: ChatM1ComponentEndToEndWiringAuditStatus =
    definition !== undefined
      && releaseAcceptableStatus
      && group.wired
      && inspectCommands.length > 0
      && workflowCommands.length > 0
      && commandRegistrationProof.status === "ready"
      && focusedTestProof.status === "ready"
      ? "covered"
      : "needs-action";
  return {
    protocol: "omega-chat-m1-component-end-to-end-wiring-audit/v0",
    componentId: group.id,
    status,
    priorityStage,
    userOutcome,
    inspectCommands,
    workflowCommands,
    nextCommand: definition?.userValue.nextCommand ?? "/components --json",
    checks: [
      {
        id: "user-value",
        status: definition !== undefined ? "covered" : "needs-action",
        evidence: userOutcome
      },
      {
        id: "inspection-route",
        status: inspectCommands.length > 0 ? "covered" : "needs-action",
        ...(inspectCommands[0] !== undefined ? { command: inspectCommands[0] } : {}),
        evidence: inspectCommands.length > 0
          ? `${inspectCommands.length} inspection command(s) visible from chat`
          : "no chat inspection command is wired"
      },
      {
        id: "workflow-route",
        status: workflowCommands.length > 0 ? "covered" : "needs-action",
        ...(workflowCommands[0] !== undefined ? { command: workflowCommands[0] } : {}),
        evidence: workflowCommands.length > 0
          ? `${workflowCommands.length} workflow command(s) or guarded workflow affordance(s) visible from chat`
          : "no chat workflow command or guarded workflow affordance is wired"
      },
      {
        id: "command-registration",
        status: commandRegistrationProof.status === "ready" ? "covered" : "needs-action",
        evidence: commandRegistrationProof.status === "ready"
          ? `${commandRegistrationProof.registered}/${commandRegistrationProof.expected} slash command token(s) resolve via ${commandRegistrationProof.source}`
          : `${commandRegistrationProof.missing}/${commandRegistrationProof.expected} slash command token(s) missing via ${commandRegistrationProof.source}`,
        ...(commandRegistrationProof.missingCommands[0] !== undefined ? { command: commandRegistrationProof.missingCommands[0] } : {})
      },
      {
        id: "focused-tests",
        status: focusedTestProof.status === "ready" ? "covered" : "needs-action",
        evidence: focusedTestProof.status === "ready"
          ? `${focusedTestProof.testFiles.length} focused test file(s) catalog this component`
          : "no focused test catalog entry for this component",
        ...(focusedTestProof.testFiles[0] !== undefined ? { command: focusedTestProof.testFiles[0] } : {})
      },
      {
        id: "priority-stage",
        status: "covered",
        evidence: `component belongs to ${priorityStage}`
      },
      {
        id: "safety",
        status: "covered",
        evidence: "component audit is command-only and does not execute shell, network, writes, server start, secret reads, or model turns"
      }
    ],
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

const CHAT_M1_STATIC_COMPONENT_FOCUSED_TEST_CATALOG: Record<string, { readonly testFiles: readonly string[]; readonly assertions: readonly string[] }> = {
  "setup-onboarding": {
    testFiles: [
      "packages/cli/src/auth-command.test.ts",
      "packages/cli/src/chat/setup-wizard.test.ts",
      "packages/cli/src/chat/setup-surface.test.ts",
      "packages/cli/src/chat/setup-progress.test.ts"
    ],
    assertions: ["omega setup project contract", "/setup apply writes reviewed config", "/setup verify and smoke receipts"]
  },
  "command-orientation": {
    testFiles: [
      "packages/cli/src/chat/command-palette.test.ts",
      "packages/cli/src/chat/help-surface.test.ts",
      "packages/cli/src/chat/readiness-surface.test.ts",
      "packages/cli/src/chat/slash-command-composition.test.ts"
    ],
    assertions: ["command palette metadata", "quickstart/help discovery", "component release manifest proof", "slash registry composition"]
  },
  "context-workflow": {
    testFiles: [
      "packages/cli/src/chat/context-surface.test.ts",
      "packages/cli/src/chat/local-workflow-surface.test.ts",
      "packages/cli/src/chat/diff-surface.ts",
      "packages/cli/src/chat/edit-diff.test.ts"
    ],
    assertions: ["context next receipts", "local workflow command policy", "diff/undo/redo review path"]
  },
  "tools-mcp-apps": {
    testFiles: [
      "packages/cli/src/chat/capability-surface.test.ts",
      "packages/cli/src/chat/mcp-bridge.test.ts",
      "packages/cli/src/chat/external-platform-surface.test.ts"
    ],
    assertions: ["capability/tool inventory", "MCP bridge receipts", "backend-only platform boundaries"]
  },
  "memory-learning": {
    testFiles: [
      "packages/cli/src/chat/memory-transparency-surface.test.ts",
      "packages/cli/src/chat/learning-workflow.test.ts",
      "packages/cli/src/chat/why-surface.test.ts"
    ],
    assertions: ["memory transparency", "learning workflow receipts", "why/audit visibility"]
  },
  "realtime-notifications": {
    testFiles: [
      "packages/cli/src/chat/realtime-surface.test.ts",
      "packages/cli/src/chat/notifications-surface.test.ts",
      "packages/cli/src/chat/terminal-setup-surface.test.ts"
    ],
    assertions: ["passive realtime status", "notification receipt safety", "terminal setup activity/actions metadata"]
  },
  "society-team": {
    testFiles: [
      "packages/cli/src/chat/team-surface.test.ts",
      "packages/cli/src/chat/background-lane-surface.test.ts",
      "packages/cli/src/chat/agent-control-surface.test.ts"
    ],
    assertions: ["team/society receipts", "background task lanes", "agent control safety"]
  },
  "safety-health": {
    testFiles: [
      "packages/cli/src/chat/safety-controls-surface.test.ts",
      "packages/cli/src/chat/health-runtime.test.ts",
      "packages/cli/src/chat/setup-surface.test.ts"
    ],
    assertions: ["permissions and sandbox controls", "health runtime summary", "setup verification safety"]
  },
  "session-handoff": {
    testFiles: [
      "packages/cli/src/chat/handoff-surface.test.ts",
      "packages/cli/src/chat/sessions-surface.test.ts",
      "packages/cli/src/chat/status-formatters.test.ts"
    ],
    assertions: ["handoff package receipts", "durable sessions", "status/handoff bridge"]
  }
};

const CHAT_M1_STATIC_NON_REGISTRY_MODEL_TURN_WORKFLOW_TOKENS = new Set([
  "/correct",
  "/learn"
]);

const CHAT_M1_STATIC_LOCAL_SLASH_TOKENS = new Set([
  "/actions",
  "/activity",
  "/add",
  "/agents",
  "/again",
  "/approve",
  "/archive",
  "/apps",
  "/audit",
  "/autonomy",
  "/background",
  "/blockers",
  "/cancel-task",
  "/capabilities",
  "/channels",
  "/code",
  "/commands",
  "/connect",
  "/context",
  "/copy-context",
  "/debug",
  "/delegate",
  "/delete",
  "/diff",
  "/doctor",
  "/fork",
  "/framework",
  "/handoff",
  "/health",
  "/help",
  "/home",
  "/hooks",
  "/ide",
  "/learned",
  "/loading",
  "/map",
  "/mcp",
  "/memory",
  "/merge-task",
  "/models",
  "/notifications",
  "/now",
  "/onboard",
  "/onboarding",
  "/permissions",
  "/platforms",
  "/plugins",
  "/pr-comments",
  "/progress",
  "/prompts",
  "/queue",
  "/read-only",
  "/realtime",
  "/recap",
  "/redo",
  "/release",
  "/release-notes",
  "/resources",
  "/response",
  "/resume",
  "/rollback",
  "/run",
  "/sandbox",
  "/sandbox-add-read-dir",
  "/sessions",
  "/setup",
  "/skills",
  "/society",
  "/status",
  "/summary",
  "/task",
  "/tasks",
  "/test",
  "/tools",
  "/undo",
  "/usage",
  "/why",
  "/workflow"
]);

export function isChatM1ComponentReleaseLocalSlashToken(token: string): boolean {
  return CHAT_M1_STATIC_LOCAL_SLASH_TOKENS.has(token.toLowerCase());
}

function staticCommandRegistrationProof(group: ChatM1ComponentReleaseRouteGroupInput): ChatM1ComponentCommandRegistrationProof {
  const commands = uniqueStrings([...(group.inspectionCommands ?? []), ...(group.workflowCommands ?? [])])
    .map((command) => {
      const token = componentSlashToken(command);
      if (!token.startsWith("/")) {
        return { command, token, status: "not-slash-command" as const };
      }
      if (CHAT_M1_STATIC_NON_REGISTRY_MODEL_TURN_WORKFLOW_TOKENS.has(token)) {
        return { command, token, status: "model-turn-workflow" as const };
      }
      if (!isChatM1ComponentReleaseLocalSlashToken(token)) {
        return { command, token, status: "missing" as const };
      }
      return { command, token, resolvedName: token, status: "registered" as const };
    });
  const expected = commands.filter((command) => command.status !== "not-slash-command" && command.status !== "model-turn-workflow").length;
  const registered = commands.filter((command) => command.status === "registered").length;
  const missingCommands = commands
    .filter((command) => command.status === "missing")
    .map((command) => command.command);
  return {
    protocol: "omega-chat-m1-component-command-registration-proof/v0",
    componentId: group.id,
    status: missingCommands.length === 0 && registered === expected ? "ready" : "needs-action",
    source: "static-release-catalog",
    expected,
    registered,
    missing: expected - registered,
    missingCommands,
    commands,
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

function staticFocusedTestProof(componentId: string): ChatM1ComponentFocusedTestProof {
  const proof = CHAT_M1_STATIC_COMPONENT_FOCUSED_TEST_CATALOG[componentId];
  if (proof !== undefined) {
    return {
      protocol: "omega-chat-m1-component-focused-test-proof/v0",
      componentId,
      status: "ready",
      source: "focused-test-catalog",
      testFiles: proof.testFiles,
      assertions: proof.assertions,
      safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
    };
  }
  return {
    protocol: "omega-chat-m1-component-focused-test-proof/v0",
    componentId,
    status: "needs-action",
    source: "focused-test-catalog",
    testFiles: [],
    assertions: [],
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

function componentSlashToken(command: string): string {
  return command.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    result.push(value);
  }
  return result;
}

function buildChatM1ComponentCommandRegistrationProofSummary(
  components: readonly ChatM1ComponentRelease[]
): ChatM1ComponentCommandRegistrationProofSummary {
  const proofs = components.map((component) => component.commandRegistrationProof);
  const readyComponents = proofs.filter((proof) => proof.status === "ready").length;
  const expected = proofs.reduce((sum, proof) => sum + proof.expected, 0);
  const registered = proofs.reduce((sum, proof) => sum + proof.registered, 0);
  const missingCommands = Array.from(new Set(proofs.flatMap((proof) => proof.missingCommands)));
  const sources = new Set(proofs.map((proof) => proof.source));
  const source: ChatM1ComponentCommandRegistrationProofSource = sources.has("slash-registry-resolution")
    ? "slash-registry-resolution"
    : sources.has("static-release-catalog")
      ? "static-release-catalog"
      : "not-provided";
  return {
    protocol: "omega-chat-m1-component-command-registration-proof-summary/v0",
    status: readyComponents === proofs.length && missingCommands.length === 0 ? "ready" : "needs-action",
    source,
    totalComponents: proofs.length,
    readyComponents,
    needsActionComponents: proofs.length - readyComponents,
    expected,
    registered,
    missing: expected - registered,
    missingCommands,
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

function buildChatM1ComponentFocusedTestProofSummary(
  components: readonly ChatM1ComponentRelease[]
): ChatM1ComponentFocusedTestProofSummary {
  const proofs = components.map((component) => component.focusedTestProof);
  const readyComponents = proofs.filter((proof) => proof.status === "ready").length;
  const testFiles = Array.from(new Set(proofs.flatMap((proof) => proof.testFiles))).sort();
  return {
    protocol: "omega-chat-m1-component-focused-test-proof-summary/v0",
    status: readyComponents === proofs.length ? "ready" : "needs-action",
    totalComponents: proofs.length,
    readyComponents,
    needsActionComponents: proofs.length - readyComponents,
    testFiles,
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

function buildChatM1ComponentEndToEndWiringAuditSummary(
  components: readonly ChatM1ComponentRelease[]
): ChatM1ComponentEndToEndWiringAuditSummary {
  const covered = components.filter((component) => component.endToEndWiringAudit.status === "covered").length;
  const needsAction = components.length - covered;
  const coveredPriorityStages = new Set(components.map((component) => component.endToEndWiringAudit.priorityStage));
  return {
    protocol: "omega-chat-m1-component-end-to-end-wiring-audit-summary/v0",
    status: needsAction > 0 ? "needs-action" : "ready",
    total: components.length,
    covered,
    needsAction,
    requiredChecks: CHAT_M1_COMPONENT_END_TO_END_WIRING_AUDIT_CHECKS,
    priorityStages: CHAT_RELEASE_PRIORITY_STAGES
      .map((stage) => stage.id)
      .filter((stage): stage is ChatReleasePriorityStageId => coveredPriorityStages.has(stage)),
    next: components.map((component) => component.endToEndWiringAudit.nextCommand),
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

function componentReleaseDefinition(id: string): ChatM1ComponentReleaseDefinition | undefined {
  return CHAT_M1_COMPONENT_RELEASE_DEFINITIONS.find((definition) => definition.id === id);
}

function buildChatM1ComponentUserValueAudit(
  group: ChatM1ComponentReleaseRouteGroupInput,
  definition: ChatM1ComponentReleaseDefinition | undefined
): ChatM1ComponentUserValueAudit {
  const userValue = definition?.userValue ?? {
    helpsChatUserBy: "exposing this route group as a chat-visible component before release",
    nextCommand: "/components --json",
    releaseRelevance: "missing release metadata keeps this component blocked until user value is documented"
  };
  const status: ChatM1ComponentUserValueAuditStatus = definition !== undefined && group.wired
    ? "covered"
    : "needs-action";
  return {
    protocol: "omega-chat-m1-component-user-value-audit/v0",
    componentId: group.id,
    status,
    helpsChatUserBy: userValue.helpsChatUserBy,
    nextCommand: userValue.nextCommand,
    releaseRelevance: userValue.releaseRelevance,
    checks: [
      {
        id: "helps-chat-user-by",
        status: definition !== undefined ? "covered" : "needs-action",
        evidence: userValue.helpsChatUserBy
      },
      {
        id: "next-command",
        status: group.wired ? "covered" : "needs-action",
        command: userValue.nextCommand,
        evidence: group.wired
          ? `next chat command is ${userValue.nextCommand}`
          : "route group has no wired inspection or workflow command"
      },
      {
        id: "safety",
        status: "covered",
        evidence: "audit-only command surface: no shell, no network, no writes, no server start, no secret reads, no model turn"
      },
      {
        id: "release-relevance",
        status: definition !== undefined ? "covered" : "needs-action",
        evidence: userValue.releaseRelevance
      }
    ],
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

function buildChatM1ComponentUserValueAuditSummary(
  components: readonly ChatM1ComponentRelease[]
): ChatM1ComponentUserValueAuditSummary {
  const covered = components.filter((component) => component.userValueAudit.status === "covered").length;
  const needsAction = components.length - covered;
  return {
    protocol: "omega-chat-m1-component-user-value-audit-summary/v0",
    status: needsAction > 0 ? "needs-action" : "ready",
    total: components.length,
    covered,
    needsAction,
    requiredChecks: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_CHECKS,
    next: components.map((component) => component.userValueAudit.nextCommand),
    safety: CHAT_M1_COMPONENT_USER_VALUE_AUDIT_SAFETY
  };
}

export function chatM1ComponentVersionId(component: string): string {
  return `omega-chat.${component}@${CHAT_M1_COMPONENT_RELEASE_VERSION_ID}`;
}

function componentPriorityStage(componentId: string): ChatReleasePriorityStageId {
  switch (componentId) {
    case "setup-onboarding":
      return "onboarding";
    case "context-workflow":
      return "chat-ux";
    case "command-orientation":
      return "slash-commands";
    case "session-handoff":
      return "release-proof";
    default:
      return "required-components";
  }
}
