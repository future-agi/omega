/**
 * The one list of what a folder brings that starts by itself: every question about the folder draws this list, and a yes keeps exactly the list that
 * was drawn (folder-things.ts). Read it before the question, and hand the same one back with the answer.
 */
import { printableText } from "./directory-trust-inventory.js";
import { directoryTrustAllowsRelaxations, type DirectoryTrustDecision } from "./directory-trust.js";
import {
  allowFolderThings,
  refuseFolderThings,
  type FolderReview,
  type FolderThing,
  type FolderThingKind,
} from "./folder-things.js";
import {
  createLifecycleHookConfigWarner,
  reviewFolderHooks,
  type LifecycleHookAuditRecord,
} from "./lifecycle-hooks.js";

const KINDS: readonly FolderThingKind[] = ["hook"];
interface Folder {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
}

export const reviewFolder = (folder: Folder): FolderReview => reviewFolderHooks(folder);

/** The person said yes to the folder as `review` shows it. False when it could not be saved; it holds for this process then. */
export const allowFolder = (
  folder: Folder & { readonly review: FolderReview; readonly save: boolean },
): boolean => allowFolderThings({ ...folder, kinds: KINDS, things: folder.review.things });

/** The person said "Not now" to what waits in `review`. */
export const refuseFolder = (
  folder: Folder & { readonly review: FolderReview; readonly save: boolean },
): boolean => refuseFolderThings(folder);

/** The person added something themselves, with a command of Omega: that is known. What waited in the folder `before` it still waits. */
export function allowAddedSince(folder: Folder & { readonly before: FolderReview }): void {
  if (!directoryTrustAllowsRelaxations(folder)) return; // the question about the folder shows it
  const waited = ({ id, digest }: FolderThing): boolean =>
    folder.before.waiting.some((one) => one.id === id && one.digest === digest);
  const things = reviewFolder(folder).things.filter((thing) => !waited(thing));
  allowFolderThings({ ...folder, kinds: KINDS, things, save: true });
}

const WHEN: Readonly<Record<string, string>> = {
  SessionStart: "when a chat starts",
  UserPromptSubmit: "before each message",
  PreToolUse: "before each step",
  PostToolUse: "after each step",
  PostToolUseFailure: "after a step that failed",
  FileChanged: "after each change to a file",
  Stop: "at the end of each answer",
  Notification: "with each notice",
  WorktreeCreate: "for each new work tree",
};

/** `"npm run format", after each change to a file (.omega/hooks.json)`. The command comes from the folder, so it is made safe to print. */
export function folderThingInWords({ name, when, file, unseen }: FolderThing): string {
  const runs = when === undefined ? undefined : WHEN[when];
  const more = unseen === true ? "; Omega cannot see all that it starts" : "";
  return `"${bothEnds(printableText(name))}"${runs === undefined ? "" : `, ${runs}`} (${printableText(file)}${more})`;
}

/** A long command keeps its beginning and its end, and says how much is missing: what it does can stand at either. */
function bothEnds(text: string): string {
  const signs = [...text];
  return signs.length <= 160
    ? text
    : `${signs.slice(0, 90).join("")} … ${signs.length - 150} more signs … ${signs.slice(-60).join("")}`;
}

const SHOWN = 3;
/** What one question names is read whole in a window of 80 columns: things up to so many signs, and always one. The next question names the others. */
const READABLE = 240;
const listed = (things: readonly FolderThing[], most: number): string =>
  `${things.slice(0, most).map(folderThingInWords).join("; ")}${things.length > most ? `; and ${things.length - most} more` : ""}`;

/** A check that has changed is named once, as the check. */
const besideChecks = ({ waiting, missing }: FolderReview): FolderReview["waiting"] =>
  waiting.filter(({ id }) => !missing.some((one) => one.id === id));

/**
 * What stays out or is missing, one sentence each; empty when there is nothing to say. `isAll`: a yes follows, and it covers nothing that was not
 * named. A line that only tells names the first ones and counts the others.
 */
export function leftOutInWords(review: FolderReview, isAll = false): readonly string[] {
  const { missing } = review;
  const waiting = besideChecks(review);
  const most = isAll ? Number.POSITIVE_INFINITY : SHOWN;
  const gone = missing.filter(({ id }) => !review.waiting.some((one) => one.id === id)).length;
  const how =
    gone === 0 ? "has changed" : gone === missing.length ? "is gone" : "has changed or is gone";
  return [
    ...(waiting.length > 0
      ? [
          `${newOrChanged(waiting)} in this project since you said yes, and left out: ${listed(waiting, most)}.`,
        ]
      : []),
    ...(missing.length > 0
      ? [
          `A check that this project ran before each step or message ${how}: ${listed(missing, most)}. Until you say yes to the folder as it is now, Omega asks before it does more than read.`,
        ]
      : []),
  ];
}

function newOrChanged(waiting: FolderReview["waiting"]): string {
  const changed = waiting.filter(({ state }) => state === "changed").length;
  return changed === 0 ? "New" : changed === waiting.length ? "Changed" : "New or changed";
}

/** What came since the yes and goes on all the same, in a run that can ask nobody. */
function goesOnUnasked({ unasked }: FolderReview): readonly string[] {
  if (unasked === undefined) return [];
  const { waiting, missing } = unasked;
  return [
    ...(waiting.length > 0
      ? [
          `${newOrChanged(waiting)} in this project since you said yes: ${listed(waiting, SHOWN)}. ${waiting.length === 1 ? "It runs" : "They run"}, since nobody can be asked here.`,
        ]
      : []),
    ...(missing.length > 0
      ? [
          `A check that this project ran before each step or message is gone: ${listed(missing, SHOWN)}. This run goes on without it.`,
        ]
      : []),
  ];
}

/** The line at the start of a run without the full screen: what it goes on with or without, and how to change that. Empty when there is nothing. */
export function leftOutNotice(folder: Folder): string {
  if (!directoryTrustAllowsRelaxations(folder)) return "";
  const review = reviewFolder(folder);
  const out = notYetSaid(folder, leftOutInWords(review));
  const lines = [
    ...(out.length === 0
      ? []
      : [
          ...out,
          "For this run: --trust-directory trusted. For good: omega permissions trust-directory trusted.",
        ]),
    ...unaskedLines(folder, review),
  ];
  return lines.length === 0 ? "" : `omega chat: ${lines.join(" ")}\n`;
}

function unaskedLines(folder: Folder, review: FolderReview): readonly string[] {
  const lines = notYetSaid(folder, goesOnUnasked(review));
  return lines.length === 0
    ? []
    : [...lines, "To say yes: omega permissions trust-directory trusted."];
}

/** The same in a chat, where /trust answers it. */
export function leftOutInChat(folder: Folder, review = reviewFolder(folder)): string | undefined {
  if (!directoryTrustAllowsRelaxations(folder)) return undefined;
  const out = notYetSaid(folder, leftOutInWords(review));
  const lines = [
    ...(out.length === 0 ? [] : [...out, "Type /trust to decide."]),
    ...unaskedLines(folder, review),
  ];
  return lines.length === 0 ? undefined : lines.join(" ");
}

/** What /trust asks about a trusted folder where something is left out: the list it draws, the sentence for it, and the answers. */
export interface LeftOutQuestion {
  /** What a yes to this question covers: only what it names. */
  readonly review: FolderReview;
  /** Everything that waits: leaving it out covers that. */
  readonly all: FolderReview;
  /** So many things are asked about after a yes to this one. */
  readonly later: number;
  readonly says: string;
  /** What the chat says after the yes, and after leaving it out. */
  readonly afterYes: string;
  readonly afterNo: string;
  readonly answers: readonly {
    readonly words: string;
    readonly decision: DirectoryTrustDecision;
    readonly id?: string;
  }[];
}
/** For the line of /trust that says what holds now. */
export const TAKEN_OVER =
  "You trusted this folder with an earlier version, so what starts by itself here counts as known.";

/** This answer is in force already and allows nothing new, so it is the marked one: an Enter behind "/trust" changes nothing. */
export const LEAVE_OUT = "leave-out";

/** Undefined where nothing is left out, or the folder has no yes: then /trust asks as always. */
export function leftOutQuestion(folder: Folder): LeftOutQuestion | undefined {
  if (!directoryTrustAllowsRelaxations(folder)) return undefined;
  const all = reviewFolder(folder);
  const signsOf = (things: readonly FolderThing[]): number =>
    things.reduce((sum, thing) => sum + folderThingInWords(thing).length, 0);
  const later = besideChecks(all).filter(
    (_, at, things) => at > 0 && signsOf(things.slice(0, at + 1)) > READABLE,
  );
  const isNow = ({ id, digest }: FolderThing): boolean =>
    !later.some((one) => one.id === id && one.digest === digest);
  const review = { ...all, things: all.things.filter(isNow), waiting: all.waiting.filter(isNow) };
  const says = [
    ...leftOutInWords(review, true),
    ...(later.length === 0
      ? []
      : [`${later.length} more ${later.length === 1 ? "waits" : "wait"}, asked after this.`]),
  ].join(" ");
  if (says === "") return undefined;
  const isGuard = review.missing.length > 0;
  const takeAll = !isGuard
    ? "Yes, use it too"
    : review.waiting.length > 0
      ? "Yes, use what is there now"
      : "Yes, go on without it";
  return {
    review,
    all,
    later: later.length,
    says,
    afterYes:
      review.waiting.length > 0
        ? `From now on this runs too: ${listed(review.waiting, Number.POSITIVE_INFINITY)}.`
        : "The folder stays trusted, and Omega goes on without that check.",
    afterNo: `Nothing changed: the folder stays trusted, and ${isGuard ? "Omega asks before it does more than read" : "what came since the yes stays out"}.`,
    answers: [
      { words: takeAll, decision: "trusted" },
      {
        words: isGuard ? "Yes, but ask me before each change" : "Yes, but leave out what is new",
        decision: "trusted",
        id: LEAVE_OUT,
      },
      {
        words: "No, do not trust this folder",
        decision: "reduced",
      },
    ],
  };
}

const said = new Set<string>();
/** Each content once, for as long as the program runs. */
function notYetSaid({ workspaceRoot }: Folder, lines: readonly string[]): readonly string[] {
  return lines.filter((line) => {
    const key = `${workspaceRoot}\u0000${line}`;
    return !said.has(key) && said.add(key);
  });
}

/** Watches the hooks of a chat: says what is wrong with their settings, and what came into the folder and stays out. */
export function createFolderWarner(
  folder: Folder,
  write: (line: string) => void,
): (audit: LifecycleHookAuditRecord) => void {
  const warn = createLifecycleHookConfigWarner(write);
  return (audit) => {
    warn(audit);
    const line = audit.review === undefined ? undefined : leftOutInChat(folder, audit.review);
    if (line !== undefined) write(line);
  };
}
