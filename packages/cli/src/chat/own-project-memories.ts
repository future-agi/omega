/** Which memories of a project one person deletes with `/delete --all`. A memory file can be shared: by people, projects and agents. */
import path from "node:path";
import type { MemoryRecord } from "@omega/core";
import { ownField } from "../own-fields.js";
import { shownPath } from "./deletion-leftovers.js";

export interface MemoryPerson {
  readonly projectId: string;
  /** The chat's `--user`. Absent: no user. */
  readonly userId?: string;
  /** The chat sessions of this person, and those of anyone else, in this project. */
  readonly ownSessions: ReadonlySet<string>;
  readonly otherSessions: ReadonlySet<string>;
  /** The sessions among those that name no user. */
  readonly unnamedSessions: ReadonlySet<string>;
  /** The sessions open in another running chat: they are kept, with their turns. */
  readonly openSessions: ReadonlySet<string>;
}

export interface ProjectMemories {
  readonly own: readonly MemoryRecord[];
  /** How many stay because others use them too, by the word for their scope. */
  readonly shared: ReadonlyMap<string, number>;
  /** How many with no owner stay in the chat of a named person: they can be anyone's. A chat that names no user deletes them. */
  readonly ownerless: number;
}

const SHARED_SCOPES: Readonly<Record<string, string>> = {
  org: "organisation",
  agent: "agent",
  global: "global",
};

/** Whether the record names an owner, and it is not this person. */
export function hasOtherOwner(
  record: Pick<MemoryRecord, "ownerId">,
  userId: string | undefined,
): boolean {
  const owner = ownField(record, "ownerId");
  return typeof owner === "string" && owner.length > 0 && owner !== userId;
}

/**
 * The person's own: the person's facts and the turns of the person's chats, never another owner's. A workspace fact with no owner belongs
 * to a chat that names no user.
 */
export function projectMemoriesOf(
  stored: readonly MemoryRecord[],
  person: MemoryPerson,
): ProjectMemories {
  const userId = ownField(person, "userId");
  const shared = new Map<string, number>();
  const keep = (word: string) => void shared.set(word, (shared.get(word) ?? 0) + 1);
  let ownerless = 0;
  const own = stored.filter((record) => {
    const workspaceId = ownField(record, "workspaceId");
    const other = hasOtherOwner(record, userId);
    switch (ownField(record, "scope")) {
      case "workspace":
        if (workspaceId !== person.projectId) return false;
        if (other) keep("workspace");
        if (other) return false;
        if (userId === undefined || isOwnFact(record, person)) return true;
        ownerless += 1;
        return false;
      case "user":
        return (
          workspaceId === person.projectId &&
          userId !== undefined &&
          ownField(record, "ownerId") === userId
        );
      case "session":
        if (workspaceId !== person.projectId || other) return false;
        if (isOwnTurn(record, person)) return true;
        if (isUnnamedTurn(record, person)) ownerless += 1;
        return false;
      default: {
        const word = SHARED_SCOPES[String(ownField(record, "scope"))];
        if (word !== undefined && (workspaceId === undefined || workspaceId === person.projectId))
          keep(word);
        return false;
      }
    }
  });
  return { own, shared, ownerless };
}

/** A memory with no owner belongs to the person of its session. When no session says whose it is, it is a chat's that names no user. */
function isOwnTurn(record: MemoryRecord, person: MemoryPerson): boolean {
  const sessionId = ownField(record, "sessionId") ?? "";
  if (person.openSessions.has(sessionId)) return false;
  if (typeof ownField(record, "ownerId") === "string" || person.ownSessions.has(sessionId))
    return true;
  return ownField(person, "userId") === undefined && !person.otherSessions.has(sessionId);
}

/** Whether a chat that names no user would delete this turn with no owner. */
function isUnnamedTurn(record: MemoryRecord, person: MemoryPerson): boolean {
  const sessionId = ownField(record, "sessionId") ?? "";
  if (person.openSessions.has(sessionId)) return false;
  return person.unnamedSessions.has(sessionId) || !person.otherSessions.has(sessionId);
}

/** A workspace fact a named person owns, or that names one of the person's chats. */
function isOwnFact(record: MemoryRecord, person: MemoryPerson): boolean {
  return (
    ownField(record, "ownerId") === ownField(person, "userId") ||
    person.ownSessions.has(ownField(record, "sessionId") ?? "")
  );
}

export function sharedCount(shared: ReadonlyMap<string, number>): number {
  return [...shared.values()].reduce((sum, count) => sum + count, 0);
}

/** `  4 shared organisation and agent facts are kept. …`, or no line. */
export function sharedKeptLines(
  shared: ReadonlyMap<string, number>,
  store: string,
): readonly string[] {
  const count = sharedCount(shared),
    words = [...shared.keys()].sort((left, right) => ORDER.indexOf(left) - ORDER.indexOf(right));
  if (count === 0) return [];
  const kinds =
    words.length === 1 ? words[0]! : `${words.slice(0, -1).join(", ")} and ${words.at(-1)!}`;
  return [
    `  ${count} shared ${kinds} fact${count === 1 ? " is" : "s are"} kept. To remove one: omega memory list, then omega memory delete <id> --erase, both with --store ${store}.`,
  ];
}

/** `  2 memories without an owner are kept: …`, or no line. */
export function ownerlessKeptLines(count: number): readonly string[] {
  if (count === 0) return [];
  return [
    count === 1
      ? "  1 memory without an owner is kept: it can be another person's. To remove it: /delete --all confirm in a chat without --user."
      : `  ${count} memories without an owner are kept: they can be another person's. To remove them: /delete --all confirm in a chat without --user.`,
  ];
}

const ORDER = ["organisation", "agent", "global", "workspace"];

/** The memory file as a `--store` value for a command run in the workspace. */
export function storeArgument(file: string, workspaceRoot: string): string {
  const relative = path.relative(workspaceRoot, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? shownPath(file) : relative;
}
