import type { SandboxCommandInspection, SandboxCommandUnresolved } from "@omega/core";
import type { CommandAnswer } from "./command-yes.js";
import type { CardYes } from "./types.js";

/** Why the gate asks about a line of git commands that nothing else speaks against. */
export const GIT_WORK_FACTOR = "git_changes_repository";
/** The family of the git commands that lose nothing: one yes covers them for the chat. */
export const GIT_COMMANDS = "git commands";

const CHANGES = "git changes this repository: ";
const SAYS = "git: ";
const LEAVES = "git leaves out: ";
const OUTLINE = "git commands of the line: ";
const BESIDE = "beside git the line runs: ";

/** What the sandbox read in a line of git commands that change the repository. */
export interface GitWorkOnCard {
  /** `git add`, `git commit`. */
  readonly commands: readonly string[];
  /** What a person should read before a yes: what can be lost, and where it goes. */
  readonly says: readonly string[];
  /** What would run with them in a terminal, and does not here: the project's own checks. One yes can cover that as well. */
  readonly leaves: readonly string[];
  /** The line with each git command by its name alone. */
  readonly outline: string;
  /** What it runs beside git. */
  readonly beside: string;
}

type Entry = SandboxCommandUnresolved;
type Inspection = Pick<SandboxCommandInspection, "unresolved"> | undefined;

/** The entries about git commands, and the others: what the sandbox could not read. */
export function readGitWork(inspection: Inspection): {
  readonly git?: GitWorkOnCard;
  readonly others: readonly Entry[];
} {
  const all = inspection?.unresolved ?? [];
  const texts = (start: string): string[] =>
    all.flatMap(({ detail }) => (detail.startsWith(start) ? [detail.slice(start.length)] : []));
  const [commands] = texts(CHANGES);
  if (commands === undefined) return { others: all };
  const isGits = ({ detail }: Entry): boolean =>
    [CHANGES, SAYS, LEAVES, OUTLINE, BESIDE].some((start) => detail.startsWith(start));
  return {
    git: {
      commands: commands.split(", "),
      says: texts(SAYS),
      leaves: texts(LEAVES),
      outline: texts(OUTLINE)[0] ?? "",
      beside: texts(BESIDE)[0] ?? "",
    },
    others: all.filter((entry) => !isGits(entry)),
  };
}

const loses = (git: GitWorkOnCard | undefined): boolean =>
  git?.says.some((text) => text.startsWith("this can lose ")) === true;

/** Whether work can be gone after it. Full access asks about that too, as it does about a delete. */
export const canLoseWork = (inspection: Inspection): boolean => loses(readGitWork(inspection).git);

/** Why the gate asks about such a line when nothing else speaks against it. */
export const factorOfGitWork = (git: GitWorkOnCard | undefined): string | undefined =>
  git === undefined ? undefined : loses(git) ? "git_destructive_local" : GIT_WORK_FACTOR;

/** Ratings of the gate that say no more than which git command it is. */
const SAID_BY_GIT: ReadonlySet<string> = new Set(["git_destructive_local", "git_network"]);

/** What the gate has against such a line beside the git commands themselves: undefined when that is nothing. */
export function ratingBesideGit(
  git: GitWorkOnCard,
  factors: readonly string[],
  escalation: string | undefined,
  rate: (line: string) => string | undefined,
): string | undefined {
  if (!factors.every((factor) => SAID_BY_GIT.has(factor))) return "rated";
  if (escalation !== undefined && escalation !== GIT_WORK_FACTOR) return escalation;
  return git.beside === "" ? undefined : rate(git.beside);
}

/** What the yes for the chat covers, for a card of git commands only. */
export const yesToGit = (place: string): Pick<CardYes, "again" | "brief" | "note"> => ({
  again: `don't ask again for git commands that lose nothing in ${place}, in this chat`,
  brief: "git commands that lose nothing",
  note: "Covered: add and taking it back, commit, mv, a new branch, tag and fetch. A push, another branch, files that hold secrets, and whatever can lose work still ask each time.",
});

/** Everything a person should read before a yes to this line. */
export const allSaid = ({ says, leaves }: GitWorkOnCard): string => [...says, ...leaves].join("; ");

/** Whether `now` has something to read that did not stand on the card, or cannot be read any more. */
export const saysMore = (card: GitWorkOnCard, now: GitWorkOnCard | undefined): boolean => {
  const read = new Set([...card.says, ...card.leaves]);
  return now === undefined || [...now.says, ...now.leaves].some((text) => !read.has(text));
};

/** `answer` for a line of git commands: when there is something to read, it is asked about each time, and a no is about this line only. */
export function answerForGitWork(
  answer: CommandAnswer,
  git: GitWorkOnCard,
  line: string,
  key: string,
): CommandAnswer {
  const no = { keys: [key], label: line.length > 60 ? `${line.slice(0, 57)}...` : line };
  if (git.says.length === 0) return { ...answer, no };
  const { place } = answer.card;
  return {
    changes: [],
    card: { ...(place === undefined ? {} : { place }), always: allSaid(git) },
    forOnce: true,
    no,
  };
}
