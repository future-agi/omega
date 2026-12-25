/**
 * The one line about safety that a chat starts with for a person: what Omega does without asking, and, when it applies,
 * what the person may not expect. Which folder is trusted, why, and what holds commands inside the folder stands under
 * `/status` ({@link folderTrustStatusLine}); a permission card says it when it matters. A script gets the full lines instead
 * (`chatReducedTrustNotice`, `chatSandboxStartLine`), and `/verbose` shows them too.
 */
import type { ChatPermissionMode } from "./operator-state.js";
import { resolveDirectoryTrust, savedDirectoryTrustDecision } from "./directory-trust.js";
import {
  CHAT_SHELL_NO_KERNEL_SANDBOX_CLAUSE,
  CHAT_SHELL_UNCONFINED_CLAUSE,
  CHAT_SHELL_WRITES_UNCONFINED_CLAUSE,
} from "./sandbox-start-line.js";
import { confinementReportUnconfined } from "./shell-confinement-posture.js";
import { UNCONFINED_SHELL_GATE } from "./status-formatters.js";

export interface StartSafetyInput {
  readonly mode: ChatPermissionMode;
  /** The folder is trusted. In any other folder every command and web page asks. */
  readonly trusted: boolean;
  /** The host's own line about its sandbox, when there is one (`chatSessionSandboxStartLine`). */
  readonly sandboxLine?: string | undefined;
  /** Instruction files that wait for the person's trust, in discovery order, and what lets them in. */
  readonly withheldFiles?: readonly string[];
  readonly trustFix: string;
}

export function startSafetyLine(input: StartSafetyInput): string {
  const line = input.sandboxLine ?? "";
  const everyCommandAsks = !input.trusted || line.includes(CHAT_SHELL_UNCONFINED_CLAUSE);
  const leavesFolder = [CHAT_SHELL_WRITES_UNCONFINED_CLAUSE, CHAT_SHELL_NO_KERNEL_SANDBOX_CLAUSE];
  const sentences = [
    MODE_SENTENCE[input.mode](everyCommandAsks),
    ...(input.mode !== "plan" && leavesFolder.some((clause) => line.includes(clause))
      ? ["Commands can also change files outside this folder."]
      : []),
    ...withheldSentence(input.withheldFiles ?? [], input.trustFix),
  ];
  return sentences.join(" ");
}

const MODE_SENTENCE: Readonly<Record<ChatPermissionMode, (everyCommandAsks: boolean) => string>> = {
  // In a trusted folder a build or a test may run, and write there, without a question.
  default: (all) =>
    all
      ? "Omega asks before it changes anything here."
      : "Omega asks before it edits files or runs a risky command here.",
  "auto-edit": (all) =>
    `Omega edits files here without asking, and asks before ${all ? "every command" : "a risky command"}. /mode changes that.`,
  plan: () => "Omega only reads and plans here. /mode changes that.",
  "full-access": () => "⚠ Omega does everything here without asking. /mode changes that.",
};

function withheldSentence(files: readonly string[], fix: string): readonly string[] {
  if (files.length === 0) return [];
  const [first, second] = files;
  const named =
    files.length > 2 ? `${first}, ${second} and ${files.length - 2} more` : files.join(" and ");
  return [
    `${named} ${files.length > 1 ? "are" : "is"} not used until you trust this folder: ${fix}`,
  ];
}

/** `/status`: whether the folder is trusted, for how long, and what that means here. */
export function folderTrustStatusLine(input: {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly mode: ChatPermissionMode;
  readonly fix: string;
}): string {
  const { chainOk, decision, inHand, decidedAt } = resolveDirectoryTrust(input);
  if (!chainOk || decision === undefined) {
    const why = chainOk ? "not decided yet" : "the list of trusted folders is damaged";
    return `folder: not trusted (${why}). ${untrusted(input)}`;
  }
  const saved = savedDirectoryTrustDecision(input);
  const next = saved === undefined ? "asks again" : `uses your saved answer, ${ANSWER[saved]}`;
  const since =
    inHand === true ? `for this chat; the next one ${next}` : `saved ${decidedAt ?? "earlier"}`;
  return `folder: ${ANSWER[decision]} (${since})${decision === "trusted" ? "" : `. ${untrusted(input)}`}`;
}

const ANSWER = { trusted: "trusted", reduced: "not trusted" } as const;

function untrusted(input: { readonly mode: ChatPermissionMode; readonly fix: string }): string {
  const waits = "instruction files, skills and saved approvals are not used";
  return `${asksForCommands(input.mode) ? "Every command and web page asks first; its" : "Its"} ${waits}. To trust it: ${input.fix}`;
}

/** In plan mode no command runs, and with full access none asks. */
function asksForCommands(mode: ChatPermissionMode): boolean {
  return mode === "default" || mode === "auto-edit";
}

/** `/status` for a person: what decides when Omega asks, which the start says in one line ({@link startSafetyLine}). */
export function personStatusRows(input: {
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly mode: ChatPermissionMode;
  readonly confinement?: Parameters<typeof confinementReportUnconfined>[0];
  readonly platformNotes?: readonly string[] | undefined;
}): readonly string[] {
  const { confinement, mode, platformNotes = [] } = input;
  const everyCommandAsks =
    asksForCommands(mode) && confinement !== undefined && confinementReportUnconfined(confinement);
  return [
    folderTrustStatusLine({ ...input, fix: "/trust" }),
    ...(everyCommandAsks ? [`commands: ${UNCONFINED_SHELL_GATE}`] : []),
    ...(platformNotes.length > 0 ? [`tools: ${platformNotes.join("; ")}`] : []),
  ];
}
