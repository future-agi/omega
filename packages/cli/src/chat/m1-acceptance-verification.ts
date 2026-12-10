import {
  CHAT_SETUP_COMMAND_REFERENCE
} from "./setup-wizard.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";

const CHAT_M1_HANDOFF_PACKAGE_COMMANDS_TEXT = CHAT_MANUAL_HANDOFF_COMMANDS.join(", ");
const CHAT_M1_HANDOFF_PACKAGE_LAST_COMMAND = CHAT_MANUAL_HANDOFF_COMMANDS[CHAT_MANUAL_HANDOFF_COMMANDS.length - 1];
const CHAT_M1_HANDOFF_PACKAGE_COMMANDS_GRAMMAR_TEXT = CHAT_MANUAL_HANDOFF_COMMANDS.slice(0, -1).join(", ") + `, and ${CHAT_M1_HANDOFF_PACKAGE_LAST_COMMAND}`;

export interface ChatM1AcceptanceStepVerification {
  readonly evidenceCommands: readonly string[];
  readonly expectedEvidence: readonly string[];
  readonly passCriteria: readonly string[];
}

export type ChatM1ReadinessAcceptanceStepId =
  | "setup-dry-run-apply"
  | "start-orient"
  | "inspect-organs"
  | "first-coding-task"
  | "safe-team-lane"
  | "handoff";

export type ChatM1WorkflowAcceptanceStepId =
  | "bootstrap"
  | "orient"
  | "inspect-organs"
  | "first-task"
  | "team-lane"
  | "handoff";

export const CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS = [
  "/platforms --json",
  "/platforms --parity --json",
  "/mcp --json",
  "/mcp list --json",
  "/resources --json",
  "/prompts --json",
  "/prompts registry --json",
  "/apps --json",
  "/plugins --json",
  "/skills --json",
  "/hooks --json",
  "/ide --json"
] as const;

export const CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS = [
  "/permissions queue --json",
  "/permissions grants --json",
  "/memory search chat --json",
  "/memory conflicts --json",
  "/memory conflict policy --json",
  "/realtime list --json"
] as const;

export const CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS = [
  "/society plan --json",
  "/society form --goal verify chat release --json",
  "/society optimize --json",
  "/society schedule-plan --json"
] as const;

export const CHAT_M1_TEAM_SOCIETY_FILE_BACKED_INSPECTION_EXAMPLES = [
  "/society form --goal <text> --roster <roster.json> [--roles <roles.json>] --json",
  "/society optimize --fitness <fitness.json> [--current <allocation.json>] --json"
] as const;

export const CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS = [
  "/setup status --json",
  "/setup next --json",
  "/progress --json",
  "/blockers --json",
  "/context next --json",
  "/handoff next --json",
  "/sandbox --json",
  "/mcp list --json",
  "/prompts registry --json",
  "/permissions queue --json",
  "/permissions grants --json",
  "/memory --json",
  "/memory search chat --json",
  "/memory conflicts --json",
  "/memory conflict policy --json",
  "/realtime list --json",
  "/pr-comments --json",
  "/society plan --json",
  "/society form --goal verify chat release --json",
  "/society optimize --json",
  "/society schedule-plan --json"
] as const;

export interface ChatM1RouteBridgeCoverage {
  readonly protocol: "omega-chat-m1-route-bridge-coverage/v0";
  readonly source: "route-groups";
  readonly status: "complete" | "missing";
  readonly expected: number;
  readonly present: number;
  readonly missing: number;
  readonly expectedCommands: readonly string[];
  readonly presentCommands: readonly string[];
  readonly missingCommands: readonly string[];
  readonly groups: readonly {
    readonly id: string;
    readonly commands: readonly string[];
  }[];
  readonly safety: {
    readonly auditOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

export function buildChatM1RouteBridgeCoverage(
  groups: readonly {
    readonly id: string;
    readonly inspectionCommands: readonly string[];
    readonly workflowCommands: readonly string[];
  }[]
): ChatM1RouteBridgeCoverage {
  const expectedCommands = [...CHAT_M1_ROUTE_BRIDGE_INSPECTION_COMMANDS];
  const presentCommands = expectedCommands.filter((command) =>
    groups.some((group) => group.inspectionCommands.includes(command) || group.workflowCommands.includes(command))
  );
  const missingCommands = expectedCommands.filter((command) => !presentCommands.includes(command));
  return {
    protocol: "omega-chat-m1-route-bridge-coverage/v0",
    source: "route-groups",
    status: missingCommands.length === 0 ? "complete" : "missing",
    expected: expectedCommands.length,
    present: presentCommands.length,
    missing: missingCommands.length,
    expectedCommands,
    presentCommands,
    missingCommands,
    groups: groups
      .map((group) => ({
        id: group.id,
        commands: expectedCommands.filter((command) =>
          group.inspectionCommands.includes(command) || group.workflowCommands.includes(command)
        )
      }))
      .filter((group) => group.commands.length > 0),
    safety: {
      auditOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

export const M1_ACCEPTANCE_READINESS_VERIFICATION = {
  "setup-dry-run-apply": {
    evidenceCommands: [
      ...CHAT_SETUP_COMMAND_REFERENCE.proofCommands,
      "/setup plan --answers <answers.json> --json",
      "/setup apply --answers <answers.json> --yes --json"
    ],
    expectedEvidence: [
      "omega-chat-setup-status/v0 reports setup readiness and exact next setup commands",
      "omega-chat-setup-next/v0 exposes canonical setup triage and onboarding aliases",
      "omega-chat-setup-progress/v0 reports required setup gates and exact next commands",
      "omega-chat-setup-questions/v0 exposes the no-secret answer schema/template",
      "omega-chat-setup-plan/v0 previews non-secret config without writing",
      "omega-chat-setup-bootstrap/v0 names the answer-file template and commands",
      "interactive /setup wizard is visible as the non-JSON remediation path",
      "omega-chat-setup-bootstrap/v0 answer-file receipt plus redacted/no-secret dry-run preview",
      "omega-chat-setup-apply/v0 apply receipt with explicit --yes confirmation",
      "setup verification reports project chat config can be parsed"
    ],
    passCriteria: [
      "dry-run succeeds before apply",
      "apply receipt writes only non-secret project config",
      "smoke posture is local-no-secret unless --live is explicitly selected"
    ]
  },
  "start-orient": {
    evidenceCommands: ["/help --cheatsheet", "/models --json", "/readiness --json"],
    expectedEvidence: [
      "omega-chat-command-cheatsheet/v0 shows the Accept M-1 lane",
      "omega-chat-model/v0 exposes provider/model options without secrets",
      "omega-chat-m1-readiness/v0 reports no model turn for orientation"
    ],
    passCriteria: [
      "operator can discover setup, model, readiness, and acceptance commands from chat",
      "orientation commands do not write files, read secrets, start servers, or call the model"
    ]
  },
  "inspect-organs": {
    evidenceCommands: [
      ...CHAT_SETUP_COMMAND_REFERENCE.routeInspectionCommands,
      "/models --json",
      "/sandbox --json",
      "/permissions --json",
      "/capabilities --json",
      "/tools --json",
      ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
      ...CHAT_M1_OPERATIONAL_BRIDGE_COMMAND_ONLY_INSPECTION_COMMANDS,
      "/memory --json",
      "/realtime --json",
      "/health --json",
      "/context --json",
      "/pr-comments --json",
      "/workflow context-diff --json"
    ],
    expectedEvidence: [
      "setup reference receipts expose next, alias, progress, bootstrap, smoke, and verify posture",
      "models, permissions, capabilities, tools, memory, realtime, health, and context receipts are reachable from chat",
      "tool/MCP/platform inspection receipts for /platforms, /platforms --parity, /mcp, /mcp list, /resources, /prompts, /prompts registry, /apps, /plugins, /skills, /hooks, and /ide default to command-only/no-live-probe evidence",
      "platform compatibility inventory and focused parity receipt expose Hermes/Claude-style command parity, coverage kinds, aliases, local alternatives, and external-action boundaries",
      "read-only bridge receipts expose sandbox status, permission queue/grants, scoped memory search, memory conflict review/policy, and realtime list guidance without writes or live probes",
      "PR comment inspection exposes typed GitHub review/check/diff recipes without running shell or network commands",
      "workflow guide receipt gives the first-task recipe"
    ],
    passCriteria: [
      "every major chat-visible Omega component has an inspection command",
      "default tool/MCP/platform inspection does not live-probe; MCP resource/prompt reads require explicit --live or --probe",
      "permissions, memory search, memory conflict review/policy, and realtime bridge receipts stay command-only and redact secrets/raw operation payloads",
      "PR comment recipes are typed inspection plans and stay no-shell/no-network/no-model-turn",
      "inspection commands stay command-only unless an operator explicitly chooses live probes or model work"
    ]
  },
  "first-coding-task": {
    evidenceCommands: ["/context --json", "/map --json", "/test [command]", "/diff --json"],
    expectedEvidence: [
      "context receipt shows pinned editable/read-only inputs",
      "workspace map receipt identifies files or symbols used for the task",
      "test receipt records the local command and exit status",
      "diff receipt shows reviewed file changes when the task edits files"
    ],
    passCriteria: [
      "task context is explicit before work starts",
      "local verification is captured inside chat",
      "diff/recovery evidence is available before handoff"
    ]
  },
  "safe-team-lane": {
    evidenceCommands: [
      "/agents --json",
      "/society --json",
      ...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
      ...CHAT_M1_TEAM_SOCIETY_FILE_BACKED_INSPECTION_EXAMPLES,
      "/background researcher <task>",
      "/tasks --json",
      "/task <id> --json",
      "/cancel-task <id> --json",
      "/merge-task <id>"
    ],
    expectedEvidence: [
      "agent and society receipts show available team lanes before delegation",
      "society plan, goal-driven form, optimize, and schedule-plan receipts expose read-only planning guidance without launching agents or scheduling durable tasks",
      "file-backed society form/optimize examples read only workspace-confined JSON and remain proposal-only",
      "background task receipt creates an inspectable artifact",
      "task detail receipt records the artifact or failure state",
      "cancel receipt records a stopped lane without producing a mergeable artifact",
      "merge receipt routes changes through the governed main lane"
    ],
    passCriteria: [
      "delegation starts only after roster/society inspection",
      "background work is visible as durable task evidence",
      "background work can be stopped without a model turn or merge side effect",
      "merge is explicit and reviewable from chat"
    ]
  },
  handoff: {
    evidenceCommands: [
      "/readiness --json",
      "/release --json",
      "/release run --json",
      "/release evidence --json",
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json",
      ...CHAT_MANUAL_HANDOFF_COMMANDS
    ],
    expectedEvidence: [
      "omega-chat-copy/v0 includes context source and fallback text when clipboard is unavailable",
      "omega-chat-m1-readiness/v0 includes the latest completion and command queue",
      "omega-chat-m1-release/v0 embeds omega-chat-m1-release-verification/v0 proof block",
      "omega-chat-m1-release-run/v0 persists an omega-chat-m1-release-run-artifact/v0 workspace artifact",
      "omega-chat-m1-release-run-artifact-inspection/v0 inspects persisted release-run artifacts without raw child output",
      "omega-chat-m1-release-package/v0 reports release package status over release gates, persisted evidence, candidate status, and handoff package commands",
      "omega-chat-m1-release-package-proof/v0 executes the final package proof after the read-only package verdict",
      "omega-chat-m1-release-package-proof-artifact-inspection/v0 inspects persisted package-proof evidence without rerunning package commands",
      `omega-chat-m1-release-handoff-package/v0 at release.handoffPackage lists first-release packageCommands: ${CHAT_M1_HANDOFF_PACKAGE_COMMANDS_TEXT}`,
      "omega-chat-handoff/v0 includes resume command and M-1 acceptance guide metadata",
      "omega-chat-sessions/v0 lists the durable session"
    ],
    passCriteria: [
      "handoff includes enough context for another engineer to resume",
      "release verification proof block carries evidence, expected evidence, pass criteria, command queue, and receipt-only safety",
      "release run persists a deterministic artifact and release evidence inspects it without rerunning commands",
      "release package verdict is available after persisted run evidence and before final handoff packaging",
      `release.handoffPackage names ${CHAT_M1_HANDOFF_PACKAGE_COMMANDS_GRAMMAR_TEXT} as first-release acceptance proof commands`,
      "acceptance guide metadata points back to readiness, workflow, copy-context, and handoff evidence",
      "handoff commands do not read secrets or start a model turn"
    ]
  }
} as const satisfies Record<ChatM1ReadinessAcceptanceStepId, ChatM1AcceptanceStepVerification>;

export const M1_ACCEPTANCE_WORKFLOW_VERIFICATION = {
  bootstrap: M1_ACCEPTANCE_READINESS_VERIFICATION["setup-dry-run-apply"],
  orient: M1_ACCEPTANCE_READINESS_VERIFICATION["start-orient"],
  "inspect-organs": M1_ACCEPTANCE_READINESS_VERIFICATION["inspect-organs"],
  "first-task": M1_ACCEPTANCE_READINESS_VERIFICATION["first-coding-task"],
  "team-lane": M1_ACCEPTANCE_READINESS_VERIFICATION["safe-team-lane"],
  handoff: M1_ACCEPTANCE_READINESS_VERIFICATION.handoff
} as const satisfies Record<ChatM1WorkflowAcceptanceStepId, ChatM1AcceptanceStepVerification>;
