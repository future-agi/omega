/**
 * The deleted sessions whose records of past turns a `/delete` or an `omega memory erase` had to leave. The sessions themselves are
 * gone, so nothing else says which rows were theirs: the next `/delete --all` or erase looks for them again, erases what it can by
 * then and names what is still there. The file holds the names as the rows have them, masked or cut where those are, a hash of the
 * user and of the project, and no text of a chat.
 */
import { createHash } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "@omega/core";
import { ownField } from "../own-fields.js";
import { chatsPlace } from "./chats-place.js";
import { projectKeyOfRef } from "./session-project.js";
import { resolveChatStateDirectory } from "./state-directory.js";

const PROTOCOL = "omega-chat-deleted-turn-records/v1";
const MASKED_USER = "[redacted]";

/** A session by the name its rows have. */
export interface RowSession {
  readonly name: string;
  /** The name is the session's own, not masked or cut, so that no other session of the project and the user has it. */
  readonly own: boolean;
}

/** Whose session it was. Another project of the folder can have one of the same name, and its delete looks for its own. */
export interface TurnRecordOwner {
  /** The user as the rows name them. */
  readonly userId: string | undefined;
  /** A project id, or what names it in a saved session. Undefined when the session did not say. */
  readonly projectId: string | undefined;
}

export interface LeftSession extends RowSession {
  /** {@link userKey} */
  readonly user: string;
  /** The project as rows name it, by its hash. */
  readonly project?: string;
}

/** What a note has for a user: a hash. A name that the session store masked is not a user's own, and is noted as masked. */
export function userKey(userId: string | undefined): string {
  if (userId?.includes("[redacted") === true) return MASKED_USER;
  return createHash("sha256")
    .update(`[${JSON.stringify(userId ?? null)}]`)
    .digest("hex");
}

export function isMaskedUserKey(user: string): boolean {
  return user === MASKED_USER;
}

export function leftSession(
  { name, own }: RowSession,
  { userId, projectId }: TurnRecordOwner,
): LeftSession {
  const project = projectId === undefined ? {} : { project: projectKeyOfRef(projectId) };
  return { name, own, user: userKey(userId), ...project };
}

/** The note beside the chat store `store`. */
export function turnRecordsNoteBeside(store: string): string {
  return path.join(path.dirname(store), "deleted-turn-records.json");
}

/** The note of the chats of `workspaceRoot`: beside them, also while they are kept apart in the Omega home. */
export function deletedTurnRecordsFile(workspaceRoot: string, env: NodeJS.ProcessEnv): string {
  const own = path.join(resolveChatStateDirectory(workspaceRoot, env), "chat-sessions.json");
  return turnRecordsNoteBeside(chatsPlace(own, env));
}

/** The deleted sessions of `by` whose records were left. */
export function sessionsWithTurnsLeft(file: string, by: TurnRecordOwner): readonly LeftSession[] {
  return readTurnsLeft(file).filter(
    (session) => sessionKey(session) === sessionKey(leftSession(session, by)),
  );
}

/** Of the sessions a delete `looked` for, those in `left` still have records, or may have. */
export function noteTurnsLeft(
  file: string,
  looked: readonly LeftSession[],
  left: readonly LeftSession[],
): void {
  const before = readTurnsLeft(file),
    keys = new Set(looked.map(sessionKey)),
    still = new Map(left.map((session) => [sessionKey(session), session])),
    sessions = [...before.filter((session) => !keys.has(sessionKey(session))), ...still.values()];
  if (sessions.length === 0 && before.length === 0) return;
  try {
    if (sessions.length === 0) rmSync(file, { force: true });
    else writeFileAtomicSync(file, `${JSON.stringify({ protocol: PROTOCOL, sessions })}\n`);
  } catch {
    // The receipt of this delete names the records all the same.
  }
}

function sessionKey({ name, user, project }: LeftSession): string {
  return `[${JSON.stringify(name)},${JSON.stringify(user)},${JSON.stringify(project ?? null)}]`;
}

export function readTurnsLeft(file: string): readonly LeftSession[] {
  try {
    if (!statSync(file).isFile()) return []; // a link to a pipe or a device may never end
    const { sessions } = JSON.parse(readFileSync(file, "utf8")) as { sessions?: unknown };
    return Array.isArray(sessions) ? sessions.flatMap(savedSession) : [];
  } catch {
    return [];
  }
}

function savedSession(value: unknown): LeftSession[] {
  if (value === null || typeof value !== "object") return [];
  const entry = value as Partial<Record<keyof LeftSession, unknown>>,
    [name, user, project] = [
      ownField(entry, "name"),
      ownField(entry, "user"),
      ownField(entry, "project"),
    ];
  if (typeof name !== "string" || typeof user !== "string") return [];
  const own = ownField(entry, "own") === true;
  return [{ name, own, user, ...(typeof project === "string" ? { project } : {}) }];
}
