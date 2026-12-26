/**
 * `/approve revoke <words>`: ends every yes that covers a command, however it was given: on a card, with `/approve`, or
 * saved for later chats. The words can be a row of `/approve list` too. It says what ended and what still stands.
 */
import { type ApprovalRule, loadApprovalRules, revokeApprovalRule } from "./approval-rules.js";
import { listed } from "./command-yes.js";
import { printableName } from "./directory-trust-preview.js";
import { keptFamily } from "./kept-families.js";
import { openFolder } from "./looking-commands.js";
import type { ChatOperatorState } from "./operator-state.js";
import { kindsOfLine } from "./yes-kinds.js";

interface Chat {
  readonly workspaceRoot: string;
  readonly state: ChatOperatorState;
}

/** The words of a command, without its quotes and the signs between two commands. */
const wordsOf = (text: string): string =>
  ` ${text
    .split(/[\s"'`\\;|&()]+/u)
    .filter((word) => word !== "")
    .join(" ")} `;

/** What a row of the lists says beside the command, the file or the tool it names. */
const BESIDE =
  /^(?:exactly:|commands that begin with|changes to the one file) | \((?:this exact tool call|terminal_exec commands that begin with it)\)$/giu;

/** How a saved answer is named: the script, the tool, or the whole command. */
export const nameOfRule = (rule: Pick<ApprovalRule, "kind" | "pattern">): string =>
  keptFamily(rule)?.name ?? rule.pattern.replace(/^tool:(.+)#sha256:[0-9a-f]+$/u, "$1");

/** Ends the answers of this chat. `covers` says whether the same words name a saved one whole, or only a part of it. */
export function endInChat({ workspaceRoot, state }: Chat, named: string) {
  const command = named.replace(BESIDE, "").replace(/^(["'`])(.+)\1$/u, "$2");
  const words = wordsOf(command);
  const folder = openFolder(workspaceRoot);
  // `npm t` is `npm test` too. Git commands have one answer for all of them, and their options do not matter for it.
  const kinds =
    folder === undefined
      ? undefined
      : kindsOfLine(folder, command.replace(/^(git \S+) .*$/u, "$1"));
  const scripts = new Set(
    (kinds?.steps ?? []).flatMap((step) => (step.kind === "runs" ? [step.family.name] : [])),
  );
  // A line with the command in it counts as well: `npm test && npm run lint`.
  const isLine = (line: string): boolean => words.trim() !== "" && wordsOf(line).includes(words);
  const isStart = (start: string): boolean =>
    isLine(start) || (wordsOf(start).trim() !== "" && words.startsWith(wordsOf(start)));
  const isScript = (name: string): boolean => scripts.has(name) || isStart(name);

  const typed = state.approvedCommandPrefixes.filter(isStart);
  const others = state.approvedCommandPrefixes.filter((prefix) => !typed.includes(prefix));
  state.approvedCommandPrefixes.splice(0, Infinity, ...others);
  const answers = state.approvedToolCalls;
  const commands = answers.endCommands(isScript, isLine);
  const before = answers.allowed;
  const files = answers.outside.meant(command); // outside the folder, by the path or the name
  answers.outside.forget(command);
  answers.forgetComputer(command);
  answers.endCalls(command);
  if (/^edits\b/iu.test(command)) answers.clearEdits();
  if (/^searches\b/iu.test(command)) answers.endPages();
  const rows = before
    .filter((row) => !answers.allowed.includes(row))
    .map((row) => row.replace(BESIDE, ""));
  return {
    command,
    ended: [...typed, ...commands, ...rows],
    files,
    covers: (rule: ApprovalRule): "whole" | "part" | undefined => {
      const name = nameOfRule(rule);
      const isTheScript = scripts.has(name) || words.startsWith(wordsOf(name));
      if (keptFamily(rule) !== undefined ? isTheScript : wordsOf(name) === words) return "whole";
      return isLine(name) ? "part" : undefined;
    },
  };
}

const quoted = (texts: readonly string[]): string =>
  listed(texts.map((text) => `"${printableName(text)}"`));

/** The sentence about what still needs no question in this chat; none when nothing does. */
function stillAllowed({ approvedCommandPrefixes, approvedToolCalls }: ChatOperatorState): string[] {
  const left = [
    ...approvedCommandPrefixes.map((prefix) => `commands that begin with ${prefix}`),
    ...approvedToolCalls.allowed,
  ];
  if (left.length === 0) return [];
  const more = left.length > 3 ? `; and ${left.length - 3} more in /approve list` : "";
  return [
    `Still allowed in this chat: ${left.slice(0, 3).map(printableName).join("; ")}${more}. /approve clear ends all of it.`,
  ];
}

/** `/mode default` ends the yes to edits. Says so and what still stands; nothing when there was none. */
export function endEdits(state: ChatOperatorState): readonly string[] {
  const answers = state.approvedToolCalls;
  const before = answers.allowed;
  answers.clearEdits();
  const ended = before.filter((row) => !answers.allowed.includes(row));
  return ended.length === 0
    ? []
    : [`Your yes to ${quoted(ended)} no longer counts.`, ...stillAllowed(state)];
}

/** `store: false` leaves the saved answers as they are: the command is only tried on a copy of the chat. */
export function takeBackYes(
  chat: Chat,
  named: string,
  { store }: { readonly store: boolean },
): {
  readonly ended: number;
  /** The saved answers among them. */
  readonly later: readonly string[];
  readonly says: readonly string[];
} {
  const { command, ended: inChat, files, covers } = endInChat(chat, named);
  const { rules, chainOk } = loadApprovalRules(chat.workspaceRoot);
  const saved = chainOk ? rules.filter((rule) => covers(rule) !== undefined) : [];
  // It lasts, so only the whole command takes it out: `npm` ends no saved `npm test`, but says that it stands.
  const gone = saved.filter(
    (rule) => covers(rule) === "whole" && (!store || isGone(chat.workspaceRoot, rule.id)),
  );
  const standing = saved.filter((rule) => !gone.includes(rule));
  const later = gone.map(nameOfRule);
  const ended = [...new Set([...inChat, ...later])];
  const { state } = chat;
  return {
    ended: inChat.length + later.length,
    later,
    says: [
      ended.length === 0
        ? `Nothing was taken back: ${files.length > 1 ? `${files.length} files have the name ${quoted([command])}, so give the path of the one you mean` : `no yes ${standing.length > 0 ? "in this chat " : ""}covers ${quoted([command])}`}.`
        : `Your yes to ${quoted(ended)} no longer counts${later.length > 0 ? ", in this chat and in later ones" : ""}.`,
      ...(standing.length > 0
        ? [
            `Still saved for later chats: ${listed(standing.map((rule) => `${quoted([nameOfRule(rule)])} (/permissions revoke ${rule.id} ends it)`))}.`,
          ]
        : []),
      ...(state.permissionMode === "full-access"
        ? ["Full access is on, so commands still run without a question; /mode default ends that."]
        : []),
      ...stillAllowed(state),
    ],
  };
}

/** Takes a saved answer out of the store. False when another window of Omega holds the store just now. */
function isGone(workspaceRoot: string, id: number): boolean {
  try {
    return revokeApprovalRule(workspaceRoot, id).removed !== undefined;
  } catch {
    return false;
  }
}
