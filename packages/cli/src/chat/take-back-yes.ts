/**
 * `/approve revoke <words>`: ends every yes that covers a command, however it was given: on a card, with `/approve`, or
 * saved for later chats. The words can be a row of `/approve list` too. It says what ended and what still stands.
 */
import path from "node:path";
import { type ApprovalRule, loadApprovalRules, revokeApprovalRule } from "./approval-rules.js";
import { listed } from "./command-yes.js";
import { printableName } from "./directory-trust-preview.js";
import { keptFamily } from "./kept-families.js";
import { folderForEdits, openFolder } from "./looking-commands.js";
import type { ChatOperatorState } from "./operator-state.js";
import { STAYS_IN_FILE } from "./session-tool-approvals.js";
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
  /^(?:exactly:|commands that begin with|changes to the one file) | \((?:this exact tool call|every call[^()]*|terminal_exec commands that begin with it)\)$/giu;

/** How a saved answer is named: the script, the tool, or the whole command. */
export const nameOfRule = (rule: Pick<ApprovalRule, "kind" | "pattern">): string =>
  keptFamily(rule)?.name ?? rule.pattern.replace(/^tool:(.+)#sha256:[0-9a-f]+$/u, "$1");

/** Ends the answers of this chat. `covers` says whether the same words name a saved one whole, or only a part of it. */
export function endInChat({ workspaceRoot, state }: Chat, named: string) {
  const command = named.replace(BESIDE, "").replace(/^(["'`])(.+)\1$/u, "$2");
  const words = wordsOf(command);
  // On Windows git is the one program with an answer of its own.
  const folder = /^git\b/u.test(command)
    ? folderForEdits(workspaceRoot)
    : openFolder(workspaceRoot);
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
  if (/^helpers\b/iu.test(command)) answers.endHelpers();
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
  const unwritten = approvedToolCalls.isUnwritten ? [STAYS_IN_FILE] : [];
  if (left.length === 0) return unwritten;
  const more = left.length > 3 ? `; and ${left.length - 3} more in /approve list` : "";
  return [
    ...unwritten,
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

/** One yes that stands. `named` is what {@link takeBackYes} ends it by. */
export interface StandingYes {
  readonly named: string;
  readonly words: string;
  /** Only when it covers less than the words say. */
  readonly narrow?: string | undefined;
  /** Saved: it holds in later chats of this folder too. */
  readonly later: boolean;
}

/** The open folder by its name, as the cards call it, and what is in it without the way to it. */
function inShort(workspaceRoot: string, words: string): string {
  const folder = folderForEdits(workspaceRoot)?.root ?? workspaceRoot;
  return words
    .replaceAll(`${folder}${path.sep}`, "")
    .replaceAll(folder, path.basename(folder) || folder);
}

/** A yes to one line or one call, and to no other. */
const ONLY_THIS = "exactly as it was asked";

/** The folder of a yes, when it is not the open one: the whole way counts, not the name. */
const elsewhere = (chat: Chat, place: string): string | undefined =>
  place === (folderForEdits(chat.workspaceRoot)?.root ?? chat.workspaceRoot)
    ? undefined
    : `in ${printableName(inShort(chat.workspaceRoot, place))}`;

/** A row of `SessionToolApprovals.allowed`, as a person calls it. */
function plainly(chat: Chat, row: string): Pick<StandingYes, "words" | "narrow"> {
  const [, script, place] = /^"(.+)" with plain options, in (.+)$/u.exec(row) ?? [];
  if (script !== undefined) return { words: script, narrow: elsewhere(chat, place!) };
  if (row.startsWith("exactly: "))
    return { words: row.slice("exactly: ".length), narrow: ONLY_THIS };
  const [, tool, which] = /^(.+) \((this exact tool call|every call[^()]*)\)$/u.exec(row) ?? [];
  return tool === undefined
    ? { words: inShort(chat.workspaceRoot, row) }
    : {
        words: tool,
        narrow:
          which === "this exact tool call" ? ONLY_THIS : which === "every call" ? undefined : which,
      };
}

/** Every yes that stands, for the list in which a person takes one back. */
export function standingYeses(chat: Chat): readonly StandingYes[] {
  const { workspaceRoot, state } = chat;
  const { rules, chainOk } = loadApprovalRules(workspaceRoot);
  const saved = (chainOk ? rules : []).map((rule) => {
    const family = keptFamily(rule);
    return {
      named: nameOfRule(rule),
      words: nameOfRule(rule),
      narrow: family === undefined ? ONLY_THIS : elsewhere(chat, family.place),
    };
  });
  const inChat = [
    ...state.approvedCommandPrefixes.map((prefix) => ({
      named: prefix,
      words: `commands that begin with ${prefix}`,
    })),
    ...state.approvedToolCalls.allowed.map((row) => ({ named: row, ...plainly(chat, row) })),
  ].map((yes: Omit<StandingYes, "later">) => {
    // The same answer given for later chats too is one line, and one Enter ends both.
    const same = saved.findIndex((kept) => kept.words === yes.words && kept.narrow === yes.narrow);
    if (same >= 0) saved.splice(same, 1);
    return { ...yes, later: same >= 0 };
  });
  return [...inChat, ...saved.map((yes) => ({ ...yes, later: true }))].map((yes) => ({
    ...yes,
    words: printableName(yes.words),
  }));
}

/** Ends one line of that list, and says so. A short command can end longer ones with it; then the sentence names them all. */
export function endStandingYes(chat: Chat, yes: StandingYes): string {
  const before = standingYeses(chat).length;
  const { later, says } = takeBackYes(chat, yes.named, { store: true });
  return before - standingYeses(chat).length === 1
    ? `Your yes to ${yes.words} no longer counts${later.length > 0 ? ", in this chat and in later ones" : ""}.`
    : says[0]!;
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
