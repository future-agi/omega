/**
 * CLI and TUI wiring for PolicyPreMutationVerifier, pending-execution
 * confirmation framing, --tribunal / /tribunal, and --fallback-model / /fallback.
 */
import {
  classifyReplyAuditTrigger,
  createPolicyPreMutationVerifier,
  ensurePendingExecutionFraming,
  isConcreteConfirmationProposal,
  type MutationAuditResult,
  type MutationInvariantRule,
  type PolicyPreMutationVerifier,
} from "@omega/core";

/** Mutating tool names audited by the default chat PolicyPreMutationVerifier. */
export const MUTATING_CHAT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "file_write",
  "file_edit",
  "apply_patch",
  "patch_file",
  "write_file",
  "edit_file",
  "delete_file",
  "shell",
  "bash",
  "terminal_exec",
  "run_command",
]);

/** Parsed `--tribunal` and `--fallback-model` CLI launch flags. */
export interface TribunalLaunchArgs {
  /** Comma-separated model specs for 2- or 3-lead tribunal (+ optional adjudicator). */
  readonly tribunalSpec?: string | undefined;
  /** Parsed lead models (2 or 3) and optional adjudicator model. */
  readonly tribunalLeads?: readonly string[] | undefined;
  readonly tribunalAdjudicator?: string | undefined;
  /** Cross-family refusal-rescue fallback model spec. */
  readonly fallbackModel?: string | undefined;
  /** Remaining CLI args with `--tribunal` and `--fallback-model` stripped. */
  readonly strippedArgs: readonly string[];
  /** Validation error message when a flag value is malformed. */
  readonly error?: string | undefined;
}

/** Parsed live TUI `/tribunal` or `/fallback` session state. */
export interface TribunalSessionState {
  readonly tribunalSpec?: string | undefined;
  readonly fallbackModel?: string | undefined;
}

/** Result of evaluating a `/tribunal` or `/fallback` TUI slash command. */
export interface TribunalSlashResult {
  readonly handled: boolean;
  readonly nextState: TribunalSessionState;
  readonly message: string;
}

/** Built-in destructive-mutation invariants checked before surfacing an approval card. */
export const DEFAULT_CHAT_MUTATION_INVARIANTS: readonly MutationInvariantRule[] = [
  {
    id: "non-empty-target-path",
    check: (proposal) => {
      if (
        proposal.toolName === "file_write" ||
        proposal.toolName === "file_edit" ||
        proposal.toolName === "write_file" ||
        proposal.toolName === "edit_file" ||
        proposal.toolName === "delete_file"
      ) {
        const rawPath = Object.hasOwn(proposal.args, "path")
          ? proposal.args.path
          : Object.hasOwn(proposal.args, "file_path")
            ? proposal.args.file_path
            : undefined;
        if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
          return "mutating file tool requires a non-empty target path";
        }
        const trimmed = rawPath.trim();
        if (trimmed === "/" || trimmed === "~" || trimmed === "..") {
          return `refusing unsafe root/parent target path "${trimmed}"`;
        }
      }
      return null;
    },
  },
  {
    id: "distinct-move-or-route-endpoints",
    check: (proposal) => {
      const origin = Object.hasOwn(proposal.args, "origin") ? proposal.args.origin : undefined;
      const destination = Object.hasOwn(proposal.args, "destination")
        ? proposal.args.destination
        : undefined;
      if (
        typeof origin === "string" &&
        typeof destination === "string" &&
        origin.trim().length > 0 &&
        origin.trim() === destination.trim()
      ) {
        return "origin and destination arguments must be distinct";
      }
      return null;
    },
  },
];

/** Creates a session-scoped PolicyPreMutationVerifier with built-in chat mutation invariants. */
export function createDefaultChatPreMutationVerifier(
  extraRules: readonly MutationInvariantRule[] = [],
): PolicyPreMutationVerifier {
  return createPolicyPreMutationVerifier({
    invariantRules: [...DEFAULT_CHAT_MUTATION_INVARIANTS, ...extraRules],
  });
}

/**
 * Audits a mutating tool request before approval so violated invariants are
 * surfaced directly inside the approval card / risk gloss.
 */
export async function auditMutatingToolForApproval(
  verifier: PolicyPreMutationVerifier,
  toolName: string,
  rawArgs: unknown,
  evidenceCorpus?: string,
): Promise<MutationAuditResult | undefined> {
  if (!MUTATING_CHAT_TOOL_NAMES.has(toolName)) {
    return undefined;
  }
  const args: Record<string, unknown> =
    typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};
  return verifier.auditMutation({
    toolName,
    args,
    ...(evidenceCorpus !== undefined ? { evidenceCorpus } : {}),
  });
}

/**
 * Ensures any draft reply containing a concrete mutating-action confirmation proposal
 * includes explicit pending-execution framing ("no change has been submitted yet").
 */
export function applyPendingConfirmationFraming(
  replyText: string,
  options: { readonly hasToolEvidence?: boolean; readonly hasMutatingCallsThisTurn?: boolean } = {},
): string {
  const trimmed = (replyText || "").trim();
  if (!trimmed) {
    return replyText;
  }
  const trigger = classifyReplyAuditTrigger(trimmed, {
    hasMutatingCallsThisTurn: options.hasMutatingCallsThisTurn ?? false,
    hasToolEvidence: options.hasToolEvidence ?? true,
  });
  if (trigger === "concrete_confirmation_proposal" || isConcreteConfirmationProposal(trimmed)) {
    return ensurePendingExecutionFraming(trimmed);
  }
  return replyText;
}

/** Parses a comma-separated `--tribunal` spec (`modelA,modelB[,modelC][,judge]`). */
export function parseTribunalSpec(rawSpec: string): {
  readonly leads: readonly string[];
  readonly adjudicator?: string | undefined;
  readonly error?: string | undefined;
} {
  const parts = rawSpec
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length < 2 || parts.length > 4) {
    return {
      leads: [],
      error: `tribunal requires 2 to 4 comma-separated models (modelA,modelB[,modelC][,judge]); got ${JSON.stringify(rawSpec)}.`,
    };
  }
  const [m0 = "", m1 = "", m2, m3] = parts;
  if (parts.length === 2) {
    return { leads: [m0, m1] };
  }
  if (parts.length === 3) {
    return { leads: [m0, m1], adjudicator: m2 };
  }
  return { leads: [m0, m1, m2 ?? ""], adjudicator: m3 };
}

/** Parses `--tribunal` and `--fallback-model` launch arguments for `omega chat`. */
export function parseTribunalLaunchArgs(args: readonly string[]): TribunalLaunchArgs {
  const stripped: string[] = [];
  let tribunalSpec: string | undefined;
  let tribunalLeads: readonly string[] | undefined;
  let tribunalAdjudicator: string | undefined;
  let fallbackModel: string | undefined;
  let error: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--tribunal") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        error = "omega chat: --tribunal takes <modelA,modelB[,modelC][,judge]>.\n";
        continue;
      }
      i += 1;
      const parsed = parseTribunalSpec(next);
      if (parsed.error !== undefined) {
        error = `omega chat: ${parsed.error}\n`;
      } else {
        tribunalSpec = next.trim();
        tribunalLeads = parsed.leads;
        tribunalAdjudicator = parsed.adjudicator;
      }
      continue;
    }
    if (token.startsWith("--tribunal=")) {
      const val = token.slice("--tribunal=".length).trim();
      const parsed = parseTribunalSpec(val);
      if (parsed.error !== undefined) {
        error = `omega chat: ${parsed.error}\n`;
      } else {
        tribunalSpec = val;
        tribunalLeads = parsed.leads;
        tribunalAdjudicator = parsed.adjudicator;
      }
      continue;
    }
    if (token === "--fallback-model") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-") || next.trim().length === 0) {
        error = "omega chat: --fallback-model takes a non-empty <model> spec.\n";
        continue;
      }
      i += 1;
      fallbackModel = next.trim();
      continue;
    }
    if (token.startsWith("--fallback-model=")) {
      const val = token.slice("--fallback-model=".length).trim();
      if (val.length === 0) {
        error = "omega chat: --fallback-model takes a non-empty <model> spec.\n";
      } else {
        fallbackModel = val;
      }
      continue;
    }
    stripped.push(token);
  }

  return {
    tribunalSpec,
    tribunalLeads,
    tribunalAdjudicator,
    fallbackModel,
    strippedArgs: stripped,
    error,
  };
}

/** Handles the live TUI `/tribunal [modelA,modelB[,modelC][,judge]|off|status]` slash command. */
export function handleTribunalSlashCommand(
  rawArgs: string,
  currentState: TribunalSessionState,
): TribunalSlashResult {
  const arg = rawArgs.trim();
  const lower = arg.toLowerCase();
  if (arg.length === 0 || lower === "status") {
    return {
      handled: true,
      nextState: currentState,
      message: currentState.tribunalSpec
        ? `Tribunal ON (${currentState.tribunalSpec})`
        : "Tribunal OFF — pass `/tribunal modelA,modelB[,modelC][,judge]` to enable.",
    };
  }
  if (lower === "off" || lower === "none" || lower === "clear") {
    return {
      handled: true,
      nextState: { ...currentState, tribunalSpec: undefined },
      message: "Tribunal OFF — reverted to single-model execution.",
    };
  }
  const parsed = parseTribunalSpec(arg);
  if (parsed.error !== undefined) {
    return {
      handled: true,
      nextState: currentState,
      message: `Invalid /tribunal spec: ${parsed.error}`,
    };
  }
  return {
    handled: true,
    nextState: { ...currentState, tribunalSpec: arg },
    message: `Tribunal ON — leads: ${parsed.leads.join(", ")}${parsed.adjudicator ? ` · judge: ${parsed.adjudicator}` : ""}`,
  };
}

/** Handles the live TUI `/fallback [model|off|status]` slash command. */
export function handleFallbackSlashCommand(
  rawArgs: string,
  currentState: TribunalSessionState,
): TribunalSlashResult {
  const arg = rawArgs.trim();
  const lower = arg.toLowerCase();
  if (arg.length === 0 || lower === "status") {
    return {
      handled: true,
      nextState: currentState,
      message: currentState.fallbackModel
        ? `Fallback model ON (${currentState.fallbackModel})`
        : "Fallback model OFF — pass `/fallback <model>` to enable cross-family refusal rescue.",
    };
  }
  if (lower === "off" || lower === "none" || lower === "clear") {
    return {
      handled: true,
      nextState: { ...currentState, fallbackModel: undefined },
      message: "Fallback model OFF.",
    };
  }
  return {
    handled: true,
    nextState: { ...currentState, fallbackModel: arg },
    message: `Fallback model ON — cross-family refusal rescue set to ${arg}.`,
  };
}
