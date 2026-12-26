/**
 * far-folder.ts: a folder that leads to another computer as soon as somebody opens it.
 *
 * While a chat starts, Omega reads files of the folder: instructions, settings, manifests. On Windows one of them can be a link
 * to another computer, and Windows signs in there with the name of the person as soon as the link is followed. So before
 * anything is read, the links are, and the person decides. In a folder that the person trusts nobody is asked.
 */
import { type Dirent, readdirSync } from "node:fs";
import path from "node:path";
import { regExpExec, regExpTest } from "../own-fields.js";
import {
  adoptDirectoryTrustDecision,
  directoryTrustAllowsRelaxations,
  directoryTrustUnsavedNote,
  holdDirectoryTrustForSession,
  resolveGitRoot,
} from "./directory-trust.js";
import { applyDirectoryTrustArgv, trustsByArgv } from "./directory-trust-argv.js";
import { lineModeTrustAnswerReader, lineModeTrustCardAsks } from "./directory-trust-line-card.js";
import { printableName } from "./directory-trust-preview.js";
import { placeElsewhere } from "./other-computer.js";
import { chatHelpRequested, chatWorkspaceRoot } from "./startup-runtime.js";
import type { ChatCommandIo } from "./types.js";
import { hasFlag } from "./utils.js";
import { chatPromptArgument } from "../chat-command/launch-args.js";
import { stopStartupProgress } from "../startup-progress.js";
import { terminalColumns, wrapOutside } from "../consent-text.js";

/**
 * What a start follows in a folder that is not trusted, by its way from there. A link with any other name is only a name to it,
 * such as `data` or `Makefile`, and asks nothing. Whoever lets the start read one more file of the folder adds it here.
 */
const FOLLOWED =
  /^(?:agents(?:\.local|\.override)?\.md|claude\.md|gemini\.md|\.cursorrules|package\.json|\.omega(?:\/.+)?|\.claude|\.agents|\.cursor(?:\/rules(?:\/.+)?)?|\.github(?:\/copilot-instructions\.md)?)$/i;
/** The folders among them that can hold such links. */
const LOOKED_THROUGH = /^\.(?:omega(?:\/.+)?|cursor(?:\/rules(?:\/.+)?)?|github)$/i;
const DEEPEST = 4;
const MOST_ENTRIES = 5_000;

export interface FarName {
  /** Its way from the open folder, with `/`. */
  readonly name: string;
  readonly place: string;
}

/** The links in `folder` that Omega would follow to another computer while a chat starts there. */
export function farNamesOf(folder: string): readonly FarName[] {
  if (process.platform !== "win32") return [];
  const found: FarName[] = [];
  let left = MOST_ENTRIES;
  const look = (dir: string, before: string, depth: number): void => {
    for (const entry of entriesOf(dir)) {
      if (depth > 0 && (left -= 1) < 0) return;
      const at = path.join(dir, entry.name);
      const name = `${before}${entry.name}`;
      if (entry.isSymbolicLink()) {
        const place = regExpTest(FOLLOWED, name) ? placeElsewhere(at, [folder]) : undefined;
        if (place !== undefined) found.push({ name, place });
      } else if (entry.isDirectory() && depth < DEEPEST && regExpTest(LOOKED_THROUGH, name))
        look(at, `${name}/`, depth + 1);
    }
  };
  look(path.resolve(folder), "", 0);
  return found;
}
function entriesOf(dir: string): readonly Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

const computerOf = (place: string): string =>
  regExpExec(/^[\\/]{2}(?:[?.][\\/]UNC[\\/])?([^\\/?.][^\\/]*)/iu, place)?.[1] ?? "another one";
const MOST_ROWS = 6;

/** What the person has to know, in one sentence and with a row for each link. */
export function farFolderWords(names: readonly FarName[]): {
  readonly sentence: string;
  readonly rows: readonly string[];
} {
  const computers = [...new Set(names.map(({ place }) => computerOf(place)))];
  const where = computers.map((one) => `"${printableName(one)}"`).join(", ");
  const what =
    names.length === 1
      ? `${printableName(names[0]!.name)} in this folder is a link`
      : `${names.length} files or folders here are links`;
  const more = names.length - MOST_ROWS;
  return {
    sentence: `${what} to ${computers.length === 1 ? "the computer" : "the computers"} ${where}, and Windows signs in there with your name as soon as Omega opens the folder.`,
    rows: [
      ...names
        .slice(0, MOST_ROWS)
        .map(({ name, place }) => `${printableName(name)} -> ${printableName(place)}`),
      ...(more > 0 ? [`and ${more} more`] : []),
    ],
  };
}

export const FAR_FOLDER_QUESTION =
  "Open this folder? [trust] yes, and trust it  [o] yes, this time without trust  [Enter] no: ";
const READ_NOTHING = "Omega has read nothing here yet.";
const HOW_TO_GO_ON =
  "Remove the link, or trust the folder with: omega permissions trust-directory trusted";

/** The same for a start of `omega chat` with `args`, and `promptText` behind `--`. */
export async function chatMayOpen(
  args: readonly string[],
  promptText: readonly string[],
  io: ChatCommandIo,
): Promise<boolean> {
  if (chatHelpRequested(args)) return true;
  const isOneTurn = chatPromptArgument([...args, ...promptText]) !== undefined;
  return await mayOpenFolder(chatWorkspaceRoot(args, io), args, io, {
    json: hasFlag(args, "--json"),
    oneShot: isOneTurn && !hasFlag(args, "--tui"),
  });
}

/**
 * Whether the chat may start in its folder; before this nothing of the folder is read. One question: an answer to it stands for
 * the question about trust, so that is not asked behind it.
 */
export async function mayOpenFolder(
  folder: string,
  args: readonly string[],
  io: ChatCommandIo,
  run: { readonly json: boolean; readonly oneShot: boolean },
): Promise<boolean> {
  const env = io.env ?? process.env;
  const isTrusted = (): boolean => directoryTrustAllowsRelaxations({ workspaceRoot: folder, env });
  const names = farNamesOf(folder);
  if (names.length === 0 || isTrusted()) return true;
  stopStartupProgress(); // or the text lands on the end of its line
  const isTerminal = io.isTty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const gitRoot = resolveGitRoot(folder);
  const inRepository = gitRoot === undefined ? {} : { gitRoot };
  // `--trust-directory trusted` is the answer in advance.
  if (trustsByArgv(args)) {
    const given = applyDirectoryTrustArgv({
      args,
      workspaceRoot: folder,
      env,
      interactive: isTerminal,
      ...inRepository,
    });
    if (isTrusted()) return true;
    if (given.error !== undefined) say(io, `omega chat: ${given.error}\n`);
  }
  const { sentence, rows } = farFolderWords(names);
  if (!lineModeTrustCardAsks(io, run)) {
    say(io, `omega chat: ${sentence} ${READ_NOTHING} ${HOW_TO_GO_ON}\n`);
    return false;
  }
  const write = (text: string): void => void (io.stdout ?? process.stdout).write(text);
  const card = (): void =>
    write(
      wrapOutside(
        [
          `Open this folder? ${printableName(path.resolve(folder))}`,
          `  ${sentence}`,
          ...rows.map((row) => `    ${row}`),
          `  ${READ_NOTHING} If you trust it, chat also uses its instruction files, agents, skills, project settings and saved approvals.`,
          "",
        ].join("\n"),
        terminalColumns(),
      ),
    );
  card();
  const given = (await lineModeTrustAnswerReader(io, write)(FAR_FOLDER_QUESTION, card)) ?? "";
  const answer = given.trim().toLowerCase();
  if (answer === "trust") {
    const adopted = adoptDirectoryTrustDecision({
      workspaceRoot: folder,
      decision: "trusted",
      sessionId: "line-mode-card",
      env,
      ...inRepository,
    });
    if (!adopted.recorded) write(`${directoryTrustUnsavedNote("trusted", adopted.error)}\n`);
    return true;
  }
  if (regExpTest(/^(?:o|open|y|yes)$/, answer)) {
    holdDirectoryTrustForSession({ workspaceRoot: folder, decision: "reduced", env });
    return true;
  }
  write(wrapOutside(`Omega did not open this folder. ${HOW_TO_GO_ON}\n`, terminalColumns()));
  return false;
}

const say = (io: ChatCommandIo, text: string): void =>
  void (io.stderr ?? process.stderr).write(text);
