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
import { nextStartHere } from "./trust-answer-kept.js";

export interface StartSafetyInput {
  readonly mode: ChatPermissionMode;
  /** The folder is trusted. In any other folder every web page asks, and every command that does more than read. */
  readonly trusted: boolean;
  /** The host's own line about its sandbox, when there is one (`chatSessionSandboxStartLine`). */
  readonly sandboxLine?: string | undefined;
  /** The folder is no project, so nobody was asked about it (`placeWithoutProject`). */
  readonly place?: "home" | "other" | undefined;
  /** Instruction files that wait for the person's trust, in discovery order, and what lets them in. */
  readonly withheldFiles?: readonly string[];
  readonly trustFix: string;
}

/** `who`: under a header that names Omega the line begins with "It". */
export function startSafetyLine(input: StartSafetyInput, who: "Omega" | "It" = "Omega"): string {
  const line = input.sandboxLine ?? "";
  const asks = line.includes(CHAT_SHELL_UNCONFINED_CLAUSE) ? "every command" : input.trusted ? "most commands that change or send something" : "every command that does more than read";
  const leavesFolder = [CHAT_SHELL_WRITES_UNCONFINED_CLAUSE, CHAT_SHELL_NO_KERNEL_SANDBOX_CLAUSE];
  const sentence = MODE_SENTENCE[input.mode](asks);
  // Said in place of the question that did not come. Every other level says what it does. A header names the folder itself.
  const isUnasked = !input.trusted && input.mode === "default" && input.place !== undefined;
  const sentences = [
    !isUnasked ? `${who} ${sentence}`
      : who === "It" ? "It asks before it does more than read here." : `${PLACE_IN_WORDS[input.place!]}: Omega asks before it does more than read.`,
    ...(input.mode !== "plan" && leavesFolder.some((clause) => line.includes(clause))
      ? ["Commands can also change files outside this folder."]
      : []),
    ...withheldSentence(input.withheldFiles ?? [], input.trustFix),
  ];
  return sentences.join(" ");
}

const PLACE_IN_WORDS = { home: "You are in your home folder", other: "This is no project folder" } as const;

const MODE_SENTENCE: Readonly<Record<ChatPermissionMode, (asks: string) => string>> = {
  // The same words in every folder: in a trusted one its tests, builds and scripts can run, and write there, without a question.
  default: () => "asks before it edits files and before most commands that change or send something.",
  "auto-edit": (asks) =>
    `edits files without asking, and asks before ${asks}.`,
  plan: () => "only reads and plans.",
  "full-access": () => "rarely asks: it changes files and runs nearly every command without a question. Files can be lost that way.",
};

export function withheldSentence(files: readonly string[], fix: string): readonly string[] {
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
  const next = saved === undefined ? nextStartHere(input.workspaceRoot, input.env) : `uses your saved answer, ${ANSWER[saved]}`;
  const since =
    inHand === true ? `for this chat; the next one ${next}` : `saved ${decidedAt ?? "earlier"}`;
  return `folder: ${ANSWER[decision]} (${since})${decision === "trusted" ? "" : `. ${untrusted(input)}`}`;
}

const ANSWER = { trusted: "trusted", reduced: "not trusted" } as const;

function untrusted(input: { readonly mode: ChatPermissionMode; readonly fix: string }): string {
  const waits = "instruction files, skills and saved approvals are not used";
  return `${asksForCommands(input.mode) ? "Every web page asks first, and every command that does more than read; its" : "Its"} ${waits}. To trust it: ${input.fix}`;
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
  /** Without the details that `/verbose` shows. */
  readonly plain?: boolean;
}): readonly string[] {
  const { confinement, mode, plain = false, platformNotes = [] } = input;
  const everyCommandAsks =
    asksForCommands(mode) && confinement !== undefined && confinementReportUnconfined(confinement);
  return [
    folderTrustStatusLine({ ...input, fix: "/trust" }),
    ...(everyCommandAsks ? [`commands: ${plain ? EACH_COMMAND_ASKS : UNCONFINED_SHELL_GATE}`] : []),
    ...(plain
      ? platformNotes.flatMap(toolForPerson)
      : platformNotes.length > 0
        ? [`tools: ${platformNotes.join("; ")}`]
        : []),
  ];
}

const EACH_COMMAND_ASKS =
  "each one asks first, because it could read every file that you can read · omega doctor sandbox";

/** A built-in tool that does not work here, and what turns it on. One that works needs no row, only what will change about it. */
function toolForPerson(note: string): readonly string[] {
  const [, name = "", state = ""] = /^([a-z_]+): (.*)$/su.exec(note) ?? [];
  if (name === "") return [note];
  const tool = name.replaceAll("_", " ");
  const command = /\brun `([^`]+)`/u.exec(state)?.[1];
  const key = /^set ([A-Z_]+)/u.exec(state)?.[1];
  if (state.startsWith("enabled")) {
    const later = /\); (.+)$/su.exec(state)?.[1];
    return later === undefined ? [] : [`${tool}: ${later}`];
  }
  if (key !== undefined)
    return [`${tool}: off · it needs the key of such a service, for example ${key}`];
  return [`${tool}: ${command === undefined ? state : `off · to turn it on: ${command}`}`];
}
