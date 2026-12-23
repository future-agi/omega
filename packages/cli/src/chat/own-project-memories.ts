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
  /** The sessions open in another running chat: they are kept, with their turns. */
  readonly openSessions: ReadonlySet<string>;
}

export interface ProjectMemories {
  readonly own: readonly MemoryRecord[];
  /** How many stay because others use them too, by the word for their scope. */
  readonly shared: ReadonlyMap<string, number>;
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

/** The person's own: the workspace's facts, the person's user facts and the turns of the person's chats. Never another owner's. */
export function projectMemoriesOf(
  stored: readonly MemoryRecord[],
  person: MemoryPerson,
): ProjectMemories {
  const shared = new Map<string, number>();
  const keep = (word: string) => void shared.set(word, (shared.get(word) ?? 0) + 1);
  const own = stored.filter((record) => {
    const workspaceId = ownField(record, "workspaceId");
    const other = hasOtherOwner(record, person.userId);
    switch (ownField(record, "scope")) {
      case "workspace":
        if (workspaceId !== person.projectId) return false;
        if (other) keep("workspace");
        return !other;
      case "user":
        return (
          workspaceId === person.projectId &&
          person.userId !== undefined &&
          ownField(record, "ownerId") === person.userId
        );
      case "session":
        return workspaceId === person.projectId && !other && isOwnTurn(record, person);
      default: {
        const word = SHARED_SCOPES[String(ownField(record, "scope"))];
        if (word !== undefined && (workspaceId === undefined || workspaceId === person.projectId))
          keep(word);
        return false;
      }
    }
  });
  return { own, shared };
}

/** A turn with no owner belongs to the person of its session. When no session says whose it is, it is a chat's that names no user. */
function isOwnTurn(record: MemoryRecord, person: MemoryPerson): boolean {
  const sessionId = ownField(record, "sessionId") ?? "";
  if (person.openSessions.has(sessionId)) return false;
  if (typeof ownField(record, "ownerId") === "string" || person.ownSessions.has(sessionId))
    return true;
  return person.userId === undefined && !person.otherSessions.has(sessionId);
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

const ORDER = ["organisation", "agent", "global", "workspace"];

/** The memory file as a `--store` value for a command run in the workspace. */
export function storeArgument(file: string, workspaceRoot: string): string {
  const relative = path.relative(workspaceRoot, file);
  return relative.startsWith("..") || path.isAbsolute(relative) ? shownPath(file) : relative;
}
