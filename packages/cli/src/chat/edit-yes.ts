/**
 * Edits, new files and renames at the approval gate are one kind, whichever tool makes them. The answer for the chat is
 * kept with the folder the card named; it does not change the mode the person picked.
 */
import path from "node:path";
import { builtInToolCallName, type ToolApprovalRequest } from "@omega/core";
import { editsAnswer, listed } from "./command-yes.js";
import { GIT_COMMANDS } from "./git-work-card.js";
import { folderForEdits, placeOnDisk } from "./looking-commands.js";
import { isReadBeforeYes } from "./read-before-yes.js";
import type { SessionToolApprovals, Standing } from "./session-tool-approvals.js";
import { characterCode } from "./terminal-text-sanitizer.js";
import type { CardYes } from "./types.js";
import { objectionToSpelling } from "./windows-names.js";
import {
  folderOfEdits,
  isLoadedAlone,
  moveTarget,
  nameOfFolder,
  objectionToEdit,
  objectionToMove,
} from "./yes-kinds.js";

/** One file that is written, or one that gets a new name or a copy. */
export type FileChange =
  | { readonly write: string }
  | { readonly from: string; readonly to: string; readonly copy: boolean };

export interface EditAnswer {
  /** An earlier answer covers the change. */
  readonly covered: boolean;
  /** `folders`: the names of the folders a yes for the chat would cover. */
  readonly card: CardYes & { readonly folders?: readonly string[] };
  /** What the choice for the chat keeps; undefined when the card does not offer it. */
  readonly keep?: () => void;
  /** The lines of the card in place of the tool's arguments. */
  readonly shows?: string;
  /** The person said yes: the other calls on the card are allowed with it. */
  readonly allowTogether?: () => void;
}

/** One rename or copy of a reply: the call, and what it does. */
export interface MoveCall {
  readonly callId: string;
  readonly change: Extract<FileChange, { readonly from: string }>;
}

const moveKey = ({ change }: MoveCall): string =>
  [change.copy ? "copy" : "move", change.from, change.to]
    .map((part) => JSON.stringify(part))
    .join(" ");

/**
 * The card of a rename or copy, with the other ones of the same reply that a yes for edits could cover too. Yes means
 * exactly these files. One that replaces a file, or that is asked about each time, has a card of its own.
 */
export function answerToMoves(
  where: EditAnswers,
  first: MoveCall,
  reply: readonly MoveCall[],
): EditAnswer | undefined {
  const own = answerToEdit(where, first.change);
  if (own === undefined || own.covered) return own;
  if (where.answers.takeTogether(first.callId, moveKey(first))) return { ...own, covered: true };
  // One line for each file: a line break in a name does not make two of it.
  const name = (one: string): string => one.replaceAll("\n", characterCode("\n"));
  const line = ({ change }: MoveCall): string => `${name(change.from)} -> ${name(change.to)}`;
  if (own.keep === undefined)
    return { ...own, shows: line(first), card: { ...own.card, about: "file" } };
  const at = reply.findIndex(({ callId }) => callId === first.callId);
  const others =
    at < 0
      ? []
      : reply.slice(at + 1).flatMap((call) => {
          const answer =
            call.change.copy === first.change.copy ? answerToEdit(where, call.change) : undefined;
          return answer?.keep === undefined ? [] : [{ call, answer }];
        });
  if (others.length === 0)
    return { ...own, shows: line(first), card: { ...own.card, about: "file" } };
  const all = [first, ...others.map(({ call }) => call)];
  const places = [
    ...new Set(
      [own, ...others.map(({ answer }) => answer)].flatMap(({ card }) => card.folders ?? []),
    ),
  ];
  const { place: _place, ...card } = own.card;
  return {
    covered: false,
    shows: all.map(line).join("\n"),
    card: {
      ...card,
      title: `${first.change.copy ? "copy" : "rename"} ${all.length} files`,
      ...(places.length === 1 ? { place: places[0]! } : {}),
      about: "files",
      once: all.length === 2 ? "yes, both" : `yes, all ${all.length}`,
      ...editsAnswer(places),
    },
    keep: () => {
      own.keep?.();
      for (const { answer } of others) answer.keep?.();
    },
    allowTogether: () => {
      for (const { call } of others) where.answers.allowTogether(call.callId, moveKey(call));
    },
  };
}

export interface EditAnswers {
  /** The open folder. */
  readonly root: string;
  /** Whether /undo gives this file back as it is now. */
  readonly undoKeeps?: (file: string) => boolean;
  readonly answers: SessionToolApprovals;
  readonly standing: Standing;
  /** Commands of the folder run without a question, and nothing holds them. */
  readonly freeCommands?: boolean;
}

/** Omega's own tool for renames and copies, by its identity: a tool that only has the name is not one. */
export const isOwnFileMove = (request: ToolApprovalRequest): boolean =>
  builtInToolCallName(request) === "file_move";

/** Undefined when nothing can be said about the place, so the card stays as it is without an answer for the chat. */
export function answerToEdit(
  { root, answers, standing, freeCommands, undoKeeps }: EditAnswers,
  change: FileChange,
): EditAnswer | undefined {
  const act = "write" in change ? {} : { title: change.copy ? "copy a file" : "rename a file" };
  for (const text of "write" in change ? [change.write] : [change.from, change.to]) {
    const odd = objectionToSpelling(text);
    if (odd !== undefined) return { covered: false, card: { ...act, always: odd } };
  }
  const folder = folderForEdits(root);
  if (folder === undefined) return undefined;
  const places: string[] = [];
  let always: string | undefined;
  if ("write" in change) {
    const real =
      change.write === "" ? undefined : placeOnDisk(path.resolve(folder.root, change.write));
    if (real === undefined) return undefined;
    places.push(real);
    always = objectionToEdit(folder, real);
  } else {
    const from = placeOnDisk(path.resolve(folder.root, change.from));
    const to = placeOnDisk(moveTarget(folder.root, change.from, change.to));
    if (from === undefined || to === undefined) return undefined;
    places.push(...(change.copy ? [to] : [from, to]));
    always = objectionToMove(folder, change.from, change.to);
  }
  const folders = [...new Set(places.map((place) => folderOfEdits(folder, place)))];
  const names = folders.map((one) => nameOfFolder(folder, one));
  /** A change in a trusted folder that /undo takes back, to a file that no program loads by itself. */
  const isKept =
    "write" in change &&
    !places.some(isReadBeforeYes) &&
    always === undefined &&
    standing.trustedFolder &&
    // The names of own-text.ts and read-before-yes.ts are written for the paths of the other systems.
    process.platform !== "win32" &&
    undoKeeps?.(change.write) === true;
  const title = {
    ...act,
    ...(places.some(isLoadedAlone) ? { loadedAlone: true as const } : {}),
    ...(isKept && !answers.facts.hasOutside ? { takesBack: true as const } : {}),
  };
  const place = { ...title, folders: names, ...(names.length === 1 ? { place: names[0]! } : {}) };
  if (always !== undefined) return { covered: false, card: { ...place, always } };
  if (answers.allowsEditsOf(places, standing)) return { covered: true, card: place };
  const keeps = folders.map((one) => answers.editsOnCard(one, standing));
  const runs = [...new Set(answers.families(standing).map(({ name }) => name))];
  const scripts = runs.filter((name) => name !== GIT_COMMANDS);
  const alsoOf =
    scripts.length > 2
      ? `what ${scripts.length} scripts run`
      : scripts.length > 0
        ? `what ${scripts.join(" and ")} ${scripts.length === 1 ? "runs" : "run"}`
        : freeCommands === true
          ? "what npm test runs"
          : undefined;
  const beware =
    runs.length === 0
      ? freeCommands === true
        ? [
            "Omega runs commands of this folder, such as npm test, without a question. With 2 it can also change what they run.",
          ]
        : []
      : [
          `Omega may already run ${listed(runs)} here. With 2 it can also change what ${runs.length === 1 ? "it runs" : "they run"}, without asking.`,
        ];
  return {
    covered: false,
    card: {
      ...place,
      ...editsAnswer(names),
      beware,
      ...(alsoOf === undefined ? {} : { alsoOf }),
      // Edits are most of what a chat asks about, and /undo gives each of these files back as it is now.
      // Behind a page that was just read, a yes that lasts would come at a bad moment.
      // And where it allows more than edits, which the card says, it is no answer for an Enter alone.
      ...(isKept && !answers.facts.hasTextFromTheNet && beware.length === 0
        ? { chatFirst: true as const }
        : {}),
    },
    keep: () => keeps.forEach((keep) => keep()),
  };
}
