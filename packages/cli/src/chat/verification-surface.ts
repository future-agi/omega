import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { offeredCommandLine } from "./command-retirement.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  createVerifyTreeController,
  formatVerifyTreeStatus,
  isValidVerifyTreeMode,
  VERIFY_TREE_PROTOCOL,
  type VerifyTreeController
} from "./verify-tree.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const CHAT_VERIFICATION_PLAN_PROTOCOL = "omega-chat-verification-plan/v0";

export type ChatVerificationTargetKind =
  | "m1-release"
  | "setup"
  | "context"
  | "code"
  | "general";

export interface VerificationSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** Optional live verify-tree controller for `/verify [off|fast|deep|status]`. */
  readonly verifyTree?: VerifyTreeController;
}

export interface ChatVerificationPlanStep {
  readonly id: string;
  readonly title: string;
  readonly intent: string;
  readonly commands: readonly string[];
  readonly proves: readonly string[];
  readonly executesInReceipt: false;
}

export interface ChatVerificationPlanReceipt {
  readonly protocol: typeof CHAT_VERIFICATION_PLAN_PROTOCOL;
  readonly command: "/verify";
  readonly source: "chat-verification-surface";
  readonly invokedAs: string;
  readonly status: "ready";
  readonly target: {
    readonly raw?: string;
    readonly normalized: string;
    readonly inferredKind: ChatVerificationTargetKind;
  };
  readonly plan: {
    readonly steps: readonly ChatVerificationPlanStep[];
    readonly commandQueue: readonly string[];
    readonly runnableCommands: readonly string[];
  };
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly next: readonly string[];
}

interface ParsedVerificationCommand {
  readonly json: boolean;
  readonly target: string;
}

export function createVerificationSlashCommand<Ctx>(
  input: VerificationSlashCommandInput
): ChatSlashCommand<Ctx> {
  const fallbackController = input.verifyTree ?? createVerifyTreeController();
  return {
    name: "/verify",
    summary: "control automatic verification or build a verification plan - /verify [off|fast|deep|status|target]",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const parsed = parseVerificationCommand(input, line);
      const lower = parsed.target.toLowerCase();
      const controller = input.verifyTree ?? fallbackController;
      if (lower === "status" || isValidVerifyTreeMode(lower)) {
        const workflow = verificationWorkflowCockpit(input);
        if (lower === "status") {
          const stats = controller.getStats();
          if (parsed.json) {
            writeOut(input.io, `${JSON.stringify({
              verify: {
                protocol: VERIFY_TREE_PROTOCOL,
                command: "/verify",
                action: "status",
                ...stats,
                ...workflow,
                safety: {
                  runsCommands: false,
                  writes: false,
                  liveNetwork: false,
                  modelTurn: false
                }
              }
            })}\n`);
          } else {
            writeOut(input.io, formatVerifyTreeStatus(stats));
          }
          return;
        }
        const changed = controller.setMode(lower);
        const stats = controller.getStats();
        if (parsed.json) {
          writeOut(input.io, `${JSON.stringify({
            verify: {
              protocol: VERIFY_TREE_PROTOCOL,
              command: "/verify",
              action: "set-mode",
              ...changed,
              totalRuns: stats.totalRuns,
              totalRollbacks: stats.totalRollbacks,
              ...(stats.lastReceipt !== undefined ? { lastReceipt: stats.lastReceipt } : {}),
              ...workflow,
              safety: {
                runsCommands: false,
                writes: changed.persisted,
                liveNetwork: false,
                modelTurn: false
              }
            }
          })}\n`);
        } else {
          const desc = lower === "off"
            ? "disabled (no post-turn verification checks)"
            : lower === "fast"
              ? "fast diff-budget & hygiene gate + security-refusal short-circuit"
              : "deep OMEGA-VERIFY-TREE (C0 checkpoint + independent acceptance check + monotone rollback)";
          const savedNote = changed.persisted ? " (saved to config)" : "";
          writeOut(input.io, `\n  verify-tree mode: ${changed.mode}${savedNote} — ${desc}\n\n`);
        }
        return;
      }
      const receipt = buildChatVerificationPlanReceipt({
        invokedAs: slashToken(line.trim()) ?? "/verify",
        target: parsed.target,
        ...verificationWorkflowCockpit(input)
      });
      writeOut(input.io, formatChatVerificationPlanReceipt(receipt, parsed.json));
    }
  };
}

export function buildChatVerificationPlanReceipt(input: {
  readonly invokedAs?: string;
  readonly target?: string;
  readonly workflow?: ChatWorkflowCockpitSummary;
}): ChatVerificationPlanReceipt {
  const target = normalizeTarget(input.target ?? "");
  const inferredKind = inferVerificationTargetKind(target);
  const steps = VERIFICATION_STEPS_BY_KIND[inferredKind];
  const commandQueue = unique(steps.flatMap((step) => step.commands));
  return {
    protocol: CHAT_VERIFICATION_PLAN_PROTOCOL,
    command: "/verify",
    source: "chat-verification-surface",
    invokedAs: input.invokedAs ?? "/verify",
    status: "ready",
    target: {
      ...(target.raw.length > 0 ? { raw: target.raw } : {}),
      normalized: target.normalized,
      inferredKind
    },
    plan: {
      steps,
      commandQueue,
      runnableCommands: commandQueue
    },
    ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    safety: {
      receiptOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    next: [...commandQueue.slice(0, 6), "/commands verify --json"]
  };
}

export function formatChatVerificationPlanReceipt(
  receipt: ChatVerificationPlanReceipt,
  json: boolean
): string {
  if (json) {
    return `${JSON.stringify({ verify: receipt })}\n`;
  }
  const unknownModeNote = receipt.target.raw !== undefined
    && receipt.target.raw.trim().length > 0
    && receipt.target.inferredKind === "general"
    && receipt.target.normalized.toLowerCase() !== "general"
    ? [`  note: "${receipt.target.normalized}" is not a verify-tree mode (off|fast|deep|status); showing general verification plan instead`]
    : [];
  return [
    "",
    `  verify plan: ${receipt.target.normalized}`,
    `  kind: ${receipt.target.inferredKind}`,
    ...unknownModeNote,
    ...(receipt.workflow !== undefined ? [`  workflow: ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the plan leaves out every maintainer command; --json keeps them.
    ...offeredCommandLine("  next: ", receipt.next, " -> "),
    "  no commands were run; execute the next commands explicitly",
    ""
  ].join("\n");
}

function verificationWorkflowCockpit(input: Pick<VerificationSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function parseVerificationCommand(
  input: Pick<VerificationSlashCommandInput, "json">,
  line: string
): ParsedVerificationCommand {
  const args = line.trim().split(/\s+/).slice(1);
  const control = parseJsonControlArgs(args);
  return {
    json: input.json || control.json,
    target: control.bodyArgs.join(" ").trim()
  };
}

function parseJsonControlArgs(args: readonly string[]): {
  readonly json: boolean;
  readonly bodyArgs: readonly string[];
} {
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

function normalizeTarget(raw: string): { readonly raw: string; readonly normalized: string; readonly words: readonly string[] } {
  const normalizedRaw = raw.replace(/\s+/g, " ").trim();
  const normalized = normalizedRaw.length > 0 ? normalizedRaw.toLowerCase() : "general";
  return {
    raw: normalizedRaw,
    normalized,
    words: normalized.split(/[^a-z0-9.-]+/).filter((word) => word.length > 0)
  };
}

function inferVerificationTargetKind(target: ReturnType<typeof normalizeTarget>): ChatVerificationTargetKind {
  const words = new Set(target.words);
  if (hasAny(words, ["m1", "m-1", "release", "ship", "package", "proof", "readiness"])) {
    return "m1-release";
  }
  if (hasAny(words, ["setup", "onboard", "onboarding", "config", "credential", "credentials"])) {
    return "setup";
  }
  if (hasAny(words, ["context", "handoff", "handover", "session", "resume"])) {
    return "context";
  }
  if (hasAny(words, ["test", "lint", "code", "diff", "build", "typecheck", "checks"])) {
    return "code";
  }
  return "general";
}

function hasAny(words: ReadonlySet<string>, values: readonly string[]): boolean {
  return values.some((value) => words.has(value));
}

function unique(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      output.push(value);
    }
  }
  return output;
}

const VERIFICATION_STEPS_BY_KIND: Record<ChatVerificationTargetKind, readonly ChatVerificationPlanStep[]> = {
  "m1-release": [
    {
      id: "setup-and-readiness",
      title: "Verify setup and phase readiness",
      intent: "prove project setup can be parsed and the M-1 gate surface is visible",
      commands: ["/setup verify --json", "/readiness --json"],
      proves: ["setup verification receipt", "M-1 readiness receipt"],
      executesInReceipt: false
    },
    {
      id: "release-contract",
      title: "Inspect release proof contract",
      intent: "read release status and the acceptance checklist before any proof runner",
      commands: ["/release --json", "/release checklist --json"],
      proves: ["candidate status", "release checklist next step"],
      executesInReceipt: false
    },
    {
      id: "acceptance-proof",
      title: "Run and inspect acceptance proof explicitly",
      intent: "operator can execute the safe release runner and inspect persisted evidence",
      commands: ["/release run --json", "/release evidence --json"],
      proves: ["executed release queue", "persisted artifact inspection"],
      executesInReceipt: false
    },
    {
      id: "package-proof",
      title: "Package and prove handoff readiness",
      intent: "read the package verdict, package proof, and package evidence",
      commands: ["/release package --json", "/release package-proof --json", "/release package-evidence --json"],
      proves: ["package verdict", "package proof artifact", "package evidence artifact"],
      executesInReceipt: false
    },
    {
      id: "handoff",
      title: "Emit continuation context",
      intent: "produce copy-context, handoff, sessions, channel, and notification receipts for another engineer",
      commands: CHAT_MANUAL_HANDOFF_COMMANDS,
      proves: ["context package", "handoff package", "resumable session id", "channel boundary", "notification posture"],
      executesInReceipt: false
    }
  ],
  setup: [
    {
      id: "setup-state",
      title: "Inspect setup state",
      intent: "show setup status, next step, and no-secret question schema",
      commands: ["/setup status --json", "/setup next --json", "/setup questions --json"],
      proves: ["setup status", "setup next command", "answer schema"],
      executesInReceipt: false
    },
    {
      id: "setup-preview",
      title: "Preview configuration without writing",
      intent: "preview setup plan and parse current project chat config",
      commands: ["/setup plan --json", "/setup check --json"],
      proves: ["dry-run setup preview", "config parse status"],
      executesInReceipt: false
    },
    {
      id: "setup-verify",
      title: "Verify setup and model posture",
      intent: "verify setup, smoke posture, and available model/provider options",
      commands: ["/setup verify --json", "/setup smoke --json", "/models --json"],
      proves: ["setup verification", "redacted smoke posture", "model/provider catalog"],
      executesInReceipt: false
    }
  ],
  context: [
    {
      id: "context-state",
      title: "Inspect current context",
      intent: "show pinned context, missing files, suggested next context, and workspace map",
      commands: ["/context --json", "/context next --json", "/map --json"],
      proves: ["context snapshot", "context repair route", "workspace map"],
      executesInReceipt: false
    },
    {
      id: "handoff-context",
      title: "Package continuation context",
      intent: "emit context and handoff receipts plus resumable sessions, channel boundaries, and notification posture",
      commands: CHAT_MANUAL_HANDOFF_COMMANDS,
      proves: ["copy-context receipt", "handoff receipt", "session resume inventory", "channel status", "notification posture"],
      executesInReceipt: false
    }
  ],
  code: [
    {
      id: "code-context",
      title: "Inspect code context",
      intent: "show current context, map, and recent edits before running checks",
      commands: ["/context --json", "/map --json", "/diff --json"],
      proves: ["context snapshot", "workspace map", "edit summary"],
      executesInReceipt: false
    },
    {
      id: "local-checks",
      title: "Run local checks explicitly",
      intent: "operator can execute test, lint, and diff-stat commands through governed chat routes",
      commands: ["/test", "/lint", "/git diff --stat"],
      proves: ["test command receipt", "lint command receipt", "git diff-stat receipt"],
      executesInReceipt: false
    }
  ],
  general: [
    {
      id: "health",
      title: "Inspect chat health",
      intent: "show health, blockers, and readiness without starting a model turn",
      commands: ["/health --json", "/readiness --json", "/blockers --json"],
      proves: ["health receipt", "readiness receipt", "blocker receipt"],
      executesInReceipt: false
    },
    {
      id: "surface",
      title: "Inspect active chat surface",
      intent: "show platform parity and release status for the current chat layer",
      commands: ["/platforms --json", "/platforms --parity --json", "/release --json"],
      proves: ["platform inventory", "external parity map", "release status"],
      executesInReceipt: false
    }
  ]
};
