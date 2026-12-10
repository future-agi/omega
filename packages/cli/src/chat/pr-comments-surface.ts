import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const PR_COMMENTS_PROTOCOL = "omega-chat-pr-comments/v0";
const PR_COMMENTS_BRIDGE_PROTOCOL = "omega-chat-pr-comments-bridge/v0";

export type PrCommentsGhCommandId = "comments" | "reviewThreads" | "checks" | "diff";
export type PrCommentsGhCommandClassification =
  | "timeline-comments"
  | "structured-review-threads"
  | "ci-check-status"
  | "pull-request-diff";
export type PrCommentsOutputFormat = "human" | "json";
export type PrCommentsLocalReviewClassification =
  | "general-review"
  | "code-review"
  | "security-review"
  | "handoff-package";

export interface ChatPrCommentsReceiptSafety {
  readonly runsShell: false;
  readonly fetchesNetwork: false;
  readonly readsSecrets: false;
  readonly modelTurn: false;
}

export interface ChatPrCommentsCurrentTurnSafety extends ChatPrCommentsReceiptSafety {
  readonly readsWorkspace: false;
  readonly writesWorkspace: false;
  readonly startsServer: false;
  readonly launchesBrowser: false;
  readonly mutatesGit: false;
}

export interface ChatPrCommentsSafetyPosture {
  readonly receiptOnly: true;
  readonly commandGuidanceOnly: true;
  readonly liveExecutionSupportedNow: false;
  readonly currentTurn: ChatPrCommentsCurrentTurnSafety;
  readonly listedGhCommandsIfCopiedByUser: {
    readonly runsShell: true;
    readonly fetchesNetwork: true;
    readonly mayReadGitHubAuth: true;
    readonly mutatesRemote: false;
    readonly writesWorkspace: false;
  };
}

export interface ChatPrCommentsGhInspectionCommand {
  readonly id: PrCommentsGhCommandId;
  readonly kind: "github-cli";
  readonly classification: PrCommentsGhCommandClassification;
  readonly command: string;
  readonly outputFormat: PrCommentsOutputFormat;
  readonly expectedJsonFields: readonly string[];
  readonly executesNow: false;
  readonly liveExecutionSupportedNow: false;
}

export interface ChatPrCommentsLocalReviewCommand {
  readonly command: string;
  readonly classification: PrCommentsLocalReviewClassification;
  readonly executesNow: false;
  readonly liveExecutionSupportedNow: false;
}

export interface ChatPrCommentsInspectionPlan {
  readonly status: "guidance";
  readonly liveExecutionSupportedNow: false;
  readonly ghCommands: readonly ChatPrCommentsGhInspectionCommand[];
  readonly expectedJsonFields: Readonly<Record<PrCommentsGhCommandId, readonly string[]>>;
  readonly localReviewCommands: readonly ChatPrCommentsLocalReviewCommand[];
  readonly safetyPosture: ChatPrCommentsSafetyPosture;
}

export interface ChatPrCommentsExecutionPlan {
  readonly status: "not-supported";
  readonly liveExecutionSupportedNow: false;
  readonly executesGhCommandsNow: false;
  readonly executesLocalReviewCommandsNow: false;
  readonly shellCommands: readonly string[];
  readonly networkRequests: readonly string[];
  readonly secretReads: readonly string[];
  readonly workspaceWrites: readonly string[];
  readonly safetyPosture: ChatPrCommentsSafetyPosture;
}

export interface ChatPrCommentsReceipt {
  readonly protocol: typeof PR_COMMENTS_PROTOCOL;
  readonly command: "/pr-comments --json";
  readonly sourceCommand: string;
  readonly generatedAt: string;
  readonly status: "guidance";
  readonly request: {
    readonly ref?: string;
    readonly source: "current-branch" | "explicit-ref";
  };
  readonly session: {
    readonly id: string;
    readonly project: string;
    readonly workspace: string;
  };
  readonly runtime: {
    readonly model: string;
    readonly provider: string;
  };
  readonly safety: ChatPrCommentsReceiptSafety;
  readonly commands: {
    readonly comments: string;
    readonly reviewThreads: string;
    readonly checks: string;
    readonly diff: string;
    readonly localReview: readonly string[];
  };
  readonly bridge: ChatPrCommentsBridge;
  readonly inspectionPlan: ChatPrCommentsInspectionPlan;
  readonly executionPlan: ChatPrCommentsExecutionPlan;
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly next: readonly string[];
}

export interface ChatPrCommentsBridge {
  readonly protocol: typeof PR_COMMENTS_BRIDGE_PROTOCOL;
  readonly command: "/pr-comments --json";
  readonly sourceCommand: string;
  readonly kind: "pr-comments";
  readonly request: ChatPrCommentsReceipt["request"];
  readonly status: "guidance";
  readonly mode: "guidance-only-pr-review-comment-inspection";
  readonly chatExecutes: "no-shell-no-network";
  readonly ghCommands: readonly {
    readonly id: PrCommentsGhCommandId;
    readonly command: string;
    readonly classification: PrCommentsGhCommandClassification;
    readonly outputFormat: PrCommentsOutputFormat;
    readonly executesNow: false;
  }[];
  readonly localReviewCommands: readonly {
    readonly command: string;
    readonly classification: PrCommentsLocalReviewClassification;
    readonly executesNow: false;
  }[];
  readonly liveExecutionSupportedNow: false;
  readonly shellExecution: false;
  readonly networkFetch: false;
  readonly secretReads: false;
  readonly workspaceWrites: false;
  readonly gitMutation: false;
  readonly modelTurn: false;
  readonly commandExecution: false;
}

export interface PrCommentsSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly getProviderId: () => string;
  readonly getModel: () => string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createPrCommentsSlashCommand<Ctx>(
  input: PrCommentsSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/pr-comments",
    aliases: ["/pr_comments", "/review-comments"],
    summary: "show PR review-comment inspection commands - /pr-comments [pr]",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parsePrCommentsArgs(line);
      const workflow = prCommentsWorkflowCockpit(input);
      if (!parsed.ok) {
        writeOut(input.io, formatPrCommentsCommandError(line, parsed.args, input.json || parsed.json, workflow.workflow));
        return;
      }
      const receipt = buildPrCommentsReceipt(input, parsed.ref);
      writeOut(input.io, formatPrCommentsReceipt(receipt, input.json || parsed.json));
    }
  };
}

export function buildPrCommentsReceipt(
  input: PrCommentsSlashCommandInput,
  ref: string | undefined
): ChatPrCommentsReceipt {
  const prArgs = ref === undefined ? "" : ` ${shellArg(ref)}`;
  const commands = buildPrCommentsCommands(prArgs);
  const inspectionPlan = buildPrCommentsInspectionPlan(commands);
  const request = {
    ...(ref !== undefined ? { ref } : {}),
    source: ref === undefined ? "current-branch" as const : "explicit-ref" as const
  };
  const sourceCommand = ref === undefined ? "/pr-comments --json" : `/pr-comments ${shellArg(ref)} --json`;
  return {
    protocol: PR_COMMENTS_PROTOCOL,
    command: "/pr-comments --json",
    sourceCommand,
    generatedAt: new Date().toISOString(),
    status: "guidance",
    request,
    session: {
      id: input.sessionId,
      project: input.projectId,
      workspace: input.workspaceRoot
    },
    runtime: {
      model: input.getModel(),
      provider: input.getProviderId()
    },
    safety: PR_COMMENTS_RECEIPT_SAFETY,
    commands,
    bridge: buildPrCommentsBridge(sourceCommand, request, inspectionPlan),
    inspectionPlan,
    executionPlan: buildPrCommentsExecutionPlan(),
    ...prCommentsWorkflowCockpit(input),
    next: ["/review", "/code-review", "/bug", "/handoff --json"]
  };
}

export function formatPrCommentsReceipt(receipt: ChatPrCommentsReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ prComments: receipt })}\n`;
  }
  const ghClassifications = receipt.inspectionPlan.ghCommands
    .map((command) => `${command.id}=${command.classification}`)
    .join(" | ");
  const jsonFields = Object.entries(receipt.inspectionPlan.expectedJsonFields)
    .filter(([, fields]) => fields.length > 0)
    .map(([id, fields]) => `${id}[${fields.join(",")}]`)
    .join(" | ") || "none";
  return [
    "",
    "  pr comments:",
    `    status       : ${receipt.status}`,
    `    bridge       : ${receipt.bridge.protocol} · ${receipt.bridge.mode}`,
    `    target       : ${receipt.request.ref ?? "current branch"}`,
    `    session      : ${receipt.session.id} | project=${receipt.session.project}`,
    `    runtime      : ${receipt.runtime.model} / ${receipt.runtime.provider}`,
    `    live exec    : ${receipt.executionPlan.liveExecutionSupportedNow} (guidance only)`,
    "    safety       : does not run shell | no network fetch | no secret reads | no model turn",
    `    gh classes   : ${ghClassifications}`,
    `    json fields  : ${jsonFields}`,
    "    execution    : no gh commands run | no local reviews run",
    `    comments     : ${receipt.commands.comments}`,
    `    threads      : ${receipt.commands.reviewThreads}`,
    `    checks       : ${receipt.commands.checks}`,
    `    diff         : ${receipt.commands.diff}`,
    `    local review : ${receipt.commands.localReview.join(" | ")}`,
    ...(receipt.workflow !== undefined ? [`    workflow     : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    next         : ${receipt.next.join(" | ")}`,
    ""
  ].join("\n");
}

function buildPrCommentsBridge(
  sourceCommand: string,
  request: ChatPrCommentsReceipt["request"],
  inspectionPlan: ChatPrCommentsInspectionPlan
): ChatPrCommentsBridge {
  return {
    protocol: PR_COMMENTS_BRIDGE_PROTOCOL,
    command: "/pr-comments --json",
    sourceCommand,
    kind: "pr-comments",
    request,
    status: "guidance",
    mode: "guidance-only-pr-review-comment-inspection",
    chatExecutes: "no-shell-no-network",
    ghCommands: inspectionPlan.ghCommands.map((command) => ({
      id: command.id,
      command: command.command,
      classification: command.classification,
      outputFormat: command.outputFormat,
      executesNow: false
    })),
    localReviewCommands: inspectionPlan.localReviewCommands.map((command) => ({
      command: command.command,
      classification: command.classification,
      executesNow: false
    })),
    liveExecutionSupportedNow: false,
    shellExecution: false,
    networkFetch: false,
    secretReads: false,
    workspaceWrites: false,
    gitMutation: false,
    modelTurn: false,
    commandExecution: false
  };
}

function buildPrCommentsCommands(prArgs: string): ChatPrCommentsReceipt["commands"] {
  return {
    comments: `gh pr view${prArgs} --comments`,
    reviewThreads: `gh pr view${prArgs} --json comments,reviews,reviewThreads`,
    checks: `gh pr checks${prArgs}`,
    diff: `gh pr diff${prArgs}`,
    localReview: PR_COMMENTS_LOCAL_REVIEW_COMMANDS.map((command) => command.command)
  };
}

function buildPrCommentsInspectionPlan(commands: ChatPrCommentsReceipt["commands"]): ChatPrCommentsInspectionPlan {
  const expectedJsonFields = {
    comments: [],
    reviewThreads: ["comments", "reviews", "reviewThreads"],
    checks: [],
    diff: []
  } as const;
  return {
    status: "guidance",
    liveExecutionSupportedNow: false,
    ghCommands: [
      {
        id: "comments",
        kind: "github-cli",
        classification: "timeline-comments",
        command: commands.comments,
        outputFormat: "human",
        expectedJsonFields: expectedJsonFields.comments,
        executesNow: false,
        liveExecutionSupportedNow: false
      },
      {
        id: "reviewThreads",
        kind: "github-cli",
        classification: "structured-review-threads",
        command: commands.reviewThreads,
        outputFormat: "json",
        expectedJsonFields: expectedJsonFields.reviewThreads,
        executesNow: false,
        liveExecutionSupportedNow: false
      },
      {
        id: "checks",
        kind: "github-cli",
        classification: "ci-check-status",
        command: commands.checks,
        outputFormat: "human",
        expectedJsonFields: expectedJsonFields.checks,
        executesNow: false,
        liveExecutionSupportedNow: false
      },
      {
        id: "diff",
        kind: "github-cli",
        classification: "pull-request-diff",
        command: commands.diff,
        outputFormat: "human",
        expectedJsonFields: expectedJsonFields.diff,
        executesNow: false,
        liveExecutionSupportedNow: false
      }
    ],
    expectedJsonFields,
    localReviewCommands: PR_COMMENTS_LOCAL_REVIEW_COMMANDS,
    safetyPosture: PR_COMMENTS_SAFETY_POSTURE
  };
}

function buildPrCommentsExecutionPlan(): ChatPrCommentsExecutionPlan {
  return {
    status: "not-supported",
    liveExecutionSupportedNow: false,
    executesGhCommandsNow: false,
    executesLocalReviewCommandsNow: false,
    shellCommands: [],
    networkRequests: [],
    secretReads: [],
    workspaceWrites: [],
    safetyPosture: PR_COMMENTS_SAFETY_POSTURE
  };
}

type ParsedPrCommentsArgs =
  | { readonly ok: true; readonly ref: string | undefined; readonly json: boolean }
  | { readonly ok: false; readonly args: string; readonly json: boolean };

function parsePrCommentsArgs(line: string): ParsedPrCommentsArgs {
  const args = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(args);
  const ref = control.bodyArgs[0];
  if (control.bodyArgs.length > 1 || ref?.startsWith("--") === true) {
    return {
      ok: false,
      args: args.join(" "),
      json: control.json
    };
  }
  return {
    ok: true,
    ref,
    json: control.json
  };
}

function parseJsonControlArgs(args: readonly string[]): { readonly json: boolean; readonly bodyArgs: readonly string[] } {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}

function formatPrCommentsCommandError(
  line: string,
  args: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary
): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/pr-comments",
    reason: "unexpected-arguments",
    ...(args.length > 0 ? { args } : {}),
    detail: "expected zero or one PR ref",
    valid: ["/pr-comments [pr]", "--json"],
    examples: ["/pr-comments --json", "/pr-comments 123 --json"],
    ...(workflow !== undefined ? { workflow } : {}),
    next: {
      help: "/help pr-comments",
      commandsJson: "/commands pr-comments --json"
    }
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /pr-comments expects zero or one PR ref.",
    args.length > 0 ? `  Arguments: ${args}` : "  Arguments: none",
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    "  Valid: /pr-comments [pr] | --json",
    "  Try: /pr-comments 123 --json",
    "  Search: /help pr-comments",
    ""
  ].join("\n");
}

function prCommentsWorkflowCockpit(input: Pick<PrCommentsSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function shellArg(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

const PR_COMMENTS_RECEIPT_SAFETY = {
  runsShell: false,
  fetchesNetwork: false,
  readsSecrets: false,
  modelTurn: false
} as const;

const PR_COMMENTS_CURRENT_TURN_SAFETY = {
  ...PR_COMMENTS_RECEIPT_SAFETY,
  readsWorkspace: false,
  writesWorkspace: false,
  startsServer: false,
  launchesBrowser: false,
  mutatesGit: false
} as const;

const PR_COMMENTS_SAFETY_POSTURE = {
  receiptOnly: true,
  commandGuidanceOnly: true,
  liveExecutionSupportedNow: false,
  currentTurn: PR_COMMENTS_CURRENT_TURN_SAFETY,
  listedGhCommandsIfCopiedByUser: {
    runsShell: true,
    fetchesNetwork: true,
    mayReadGitHubAuth: true,
    mutatesRemote: false,
    writesWorkspace: false
  }
} as const;

const PR_COMMENTS_LOCAL_REVIEW_COMMANDS = [
  {
    command: "/review",
    classification: "general-review",
    executesNow: false,
    liveExecutionSupportedNow: false
  },
  {
    command: "/code-review",
    classification: "code-review",
    executesNow: false,
    liveExecutionSupportedNow: false
  },
  {
    command: "/security-review",
    classification: "security-review",
    executesNow: false,
    liveExecutionSupportedNow: false
  },
  {
    command: "/handoff --json",
    classification: "handoff-package",
    executesNow: false,
    liveExecutionSupportedNow: false
  }
] as const;
