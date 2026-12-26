/**
 * How an elastic team's parts are shared out among its members when nobody said how many members to use.
 *
 * Every member sends its instructions, its tools and the request before it does any work. For a part that takes a page
 * to read and a paragraph to answer, that costs more than the part. So small parts share a member, by the size of
 * their work, and never because there are too many members:
 *
 * - A part whose own work is at least twice what a member costs has a member of its own, and so has one the request
 *   gives a member. There can be any number of these.
 * - The first members are there for speed: up to eight parts, or fewer when the chat expects a smaller team, each has
 *   its own, whatever its size.
 * - Past that, the small parts share. A member takes parts until their work is several times what the member costs.
 *
 * Parts that need the workspace's files and parts that do not never share a member: only the first kind is sent the file
 * tools. A number of members, or one per part, that a person asks for is used as asked, and none of this applies.
 */
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { workspacePathsNamed } from "./member-output-check.js";

/** One part of a plan, with what the planner said of it. */
export interface PlannedPart {
  readonly text: string;
  /** The planner reads it as much work: a chapter to write, a module to review. */
  readonly large?: boolean;
  /** The request gives this part a member of its own. */
  readonly own?: boolean;
  /** False when the planner says that it needs no file of the workspace. */
  readonly files?: boolean;
}

/** What a member costs before it does any work, without the request: its instructions and the file tools. */
const MEMBER_TOKENS = 2_000;
/** The work a member of small parts takes on, in tokens it reads and writes. */
const MEMBER_WORK_TOKENS = 4 * MEMBER_TOKENS;
/** A short answer to a small part. */
const ANSWER_TOKENS = 256;
/** What a part the planner calls large is taken to be. */
const LARGE_PART_TOKENS = 4 * MEMBER_TOKENS;
/** Up to this many members, speed is worth what they cost: no part shares. It is no limit, a team can have any number. */
const MEMBERS_FOR_SPEED = 8;
/** Entries looked at to size the directories one part names. */
const MAX_SIZED_ENTRIES = 2_000;
const CHARS_PER_TOKEN = 4;

const tokensOf = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

export interface ShareOptions {
  /** Everything each member is sent beside its part: the request, the conversation, the shared context. */
  readonly request: string;
  /** Where the files a part names are looked up; without it only the part's words count. */
  readonly workspaceRoot?: string | undefined;
  /** The members the request looks worth, by the chat's estimate; below eight, small parts share from there on. */
  readonly expected?: number | undefined;
  /** The first part is the primary executor's: no other part is added to it. */
  readonly firstAlone?: boolean;
}

/** The parts of each member, in the plan's order. Every part is in exactly one share. */
export function shareParts(
  parts: readonly PlannedPart[],
  options: ShareOptions,
): readonly (readonly PlannedPart[])[] {
  const speed = Math.min(
    MEMBERS_FOR_SPEED,
    Math.max(1, Math.floor(options.expected ?? MEMBERS_FOR_SPEED)),
  );
  if (parts.length <= speed) return parts.map((part) => [part]);
  const memberCost = MEMBER_TOKENS + tokensOf(options.request);
  const enough = 2 * memberCost;
  const room = Math.max(MEMBER_WORK_TOKENS, 3 * memberCost);
  const alone: number[] = [];
  const small = { files: [] as SizedPart[], words: [] as SizedPart[] };
  const root = options.workspaceRoot;
  const named = parts.map((part) =>
    root === undefined || part.files === false
      ? []
      : [...new Set(workspacePathsNamed(part.text, root))],
  );
  const namedBy = new Map<string, number>();
  for (const file of named.flat()) namedBy.set(file, (namedBy.get(file) ?? 0) + 1);
  parts.forEach((part, index) => {
    const files = named[index]!.map((file) => ({ file, share: 1 / namedBy.get(file)! }));
    const work = partWork(part, files, enough);
    if (part.own === true || work >= enough || (index === 0 && options.firstAlone === true))
      alone.push(index);
    else (part.files === false ? small.words : small.files).push({ index, work });
  });
  const kinds = [small.files, small.words].filter((kind) => kind.length > 0);
  const count = kinds.reduce((sum, kind) => sum + kind.length, 0);
  const forSpeed = Math.max(0, speed - alone.length);
  const shares = alone.map((index) => [index]);
  for (const kind of kinds) {
    const work = kind.reduce((sum, part) => sum + part.work, 0);
    const members = Math.max(
      1,
      Math.ceil(work / room),
      Math.floor((forSpeed * kind.length) / count),
    );
    shares.push(...spread(kind, Math.min(members, kind.length)));
  }
  return shares.sort((a, b) => a[0]! - b[0]!).map((share) => share.map((index) => parts[index]!));
}

interface SizedPart {
  readonly index: number;
  readonly work: number;
}

/** Each part goes to the member with the least work so far, the first of them on a tie. */
function spread(parts: readonly SizedPart[], members: number): number[][] {
  const shares = Array.from({ length: members }, () => ({ work: 0, indexes: [] as number[] }));
  for (const part of parts) {
    const least = shares.reduce((a, b) => (b.work < a.work ? b : a));
    least.work += part.work;
    least.indexes.push(part.index);
  }
  return shares.map((share) => share.indexes);
}

/** A file or directory a part names, and the part's share of it: a half when two parts name it. */
interface NamedFile {
  readonly file: string;
  readonly share: number;
}

/**
 * The tokens a part takes to read and answer, as far as can be told before it runs. Counting stops at `enough`. What
 * several parts name is split between them: sixty questions about one directory are not sixty times its size.
 */
function partWork(part: PlannedPart, files: readonly NamedFile[], enough: number): number {
  let work = tokensOf(part.text) + (part.large === true ? LARGE_PART_TOKENS : ANSWER_TOKENS);
  let entries = 0;
  const waiting = [...files];
  while (waiting.length > 0 && work < enough && entries < MAX_SIZED_ENTRIES) {
    const { file, share } = waiting.pop()!;
    entries += 1;
    try {
      const stats = statSync(file);
      if (stats.isFile()) work += Math.ceil((stats.size * share) / CHARS_PER_TOKEN);
      else if (stats.isDirectory()) {
        for (const entry of readdirSync(file, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || entry.name === "node_modules" || entry.name.startsWith("."))
            continue;
          waiting.push({ file: path.join(file, entry.name), share });
        }
      }
    } catch {
      // A file that is gone or cannot be read adds nothing: the member finds out.
    }
  }
  return work;
}

const MEMBER = String.raw`(?:sub-?)?(?:members?|agents?|workers?)`;
const EACH_ITS_OWN = new RegExp(
  String.raw`\b(?:one|an?|its own|their own|separate|a separate|a different)\s+${MEMBER}\s+(?:per|each|for\s+(?:each|every))\b|\b(?:give|assign|let|have|start|spawn|run)\b[^.!?\n]{0,30}\b(?:each|every)\b[^.!?\n]{0,60}\b(?:its|their)\s+own\s+${MEMBER}\b(?!\s+(?:config|class|file|definition|prompt|code))|\b(?:each|every)\b[^.!?\n]{0,40}\b(?:gets?|should|must|needs?)\b[^.!?\n]{0,20}\b(?:its|their)\s+own\s+${MEMBER}\b(?!\s+(?:config|class|file|definition|prompt|code))`,
  "iu",
);
const A_NUMBER = new RegExp(
  String.raw`\b(?:use|using|spawn|start|launch|run|split\s+(?:it|this|the\s+work)\s+(?:among|between|across|over|into))\s+(?:exactly\s+)?(\d{1,6})\s+(?:parallel\s+|separate\s+|independent\s+)?${MEMBER}\b`,
  "iu",
);

/** The members a request asks for in words: a number, Infinity for one per part, or undefined. */
export function membersAskedFor(request: string): number | undefined {
  if (EACH_ITS_OWN.test(request)) return Number.POSITIVE_INFINITY;
  const count = Number(A_NUMBER.exec(request)?.[1] ?? 0);
  return count > 0 ? count : undefined;
}

/** What a team is about to start with, for the line that says so. */
export interface PlannedTeam {
  readonly members: number;
  readonly parts: number;
}

/** "8 members for 60 parts, small parts share a member. No budget is set: <how to set one>." */
export function plannedTeamText({ members, parts }: PlannedTeam, howToSetBudget?: string): string {
  const some = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
  return `${some(members, "member")} for ${some(parts, "part")}${members < parts ? ", small parts share a member" : ""}.${howToSetBudget !== undefined ? ` No budget is set: ${howToSetBudget}.` : ""}`;
}
