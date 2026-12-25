/**
 * The deleted sessions whose records of past turns a `/delete` had to leave. The sessions themselves are gone, so nothing else
 * says which rows were theirs: the next `/delete --all` looks for them again, erases what it can by then and names what is
 * still there. The file holds the names as the rows have them, masked or cut where those are, and no text of a chat.
 */
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "@omega/core";
import { ownField } from "../own-fields.js";
import { resolveChatStateDirectory } from "./state-directory.js";

const PROTOCOL = "omega-chat-deleted-turn-records/v1";

/** A session by the name its rows have. */
export interface RowSession {
  readonly name: string;
  /** The name is the session's own, not masked or cut, so that no other session of the project and the user has it. */
  readonly own: boolean;
}

interface LeftSession extends RowSession {
  /** A hash of the user the rows name, and of the project that deleted the session. */
  readonly owner: string;
}

export function deletedTurnRecordsFile(workspaceRoot: string, env: NodeJS.ProcessEnv): string {
  return path.join(resolveChatStateDirectory(workspaceRoot, env), "deleted-turn-records.json");
}

/** Whose delete left the records. Another project of the folder can have a session of the same name, and its delete looks for its own. */
export interface TurnRecordOwner {
  readonly userId: string | undefined;
  readonly projectId: string;
}

const ownerKey = ({ userId, projectId }: TurnRecordOwner): string =>
  createHash("sha256")
    .update(`[${JSON.stringify(userId ?? null)},${JSON.stringify(projectId)}]`)
    .digest("hex");

/** The deleted sessions of `by` whose records were left. */
export function sessionsWithTurnsLeft(file: string, by: TurnRecordOwner): readonly RowSession[] {
  const owner = ownerKey(by);
  return readLeft(file).filter((session) => session.owner === owner);
}

/** Of the sessions a delete of `by` `looked` for, those in `left` still have records, or may have. */
export function noteTurnsLeft(
  file: string,
  by: TurnRecordOwner,
  looked: readonly RowSession[],
  left: ReadonlySet<string>,
): void {
  const owner = ownerKey(by),
    before = readLeft(file),
    names = new Set(looked.map(({ name }) => name)),
    still = new Map(
      looked
        .filter(({ name }) => left.has(name))
        .map(({ name, own }) => [name, { name, own, owner }]),
    ),
    sessions = [
      ...before.filter((session) => session.owner !== owner || !names.has(session.name)),
      ...still.values(),
    ];
  if (sessions.length === 0 && before.length === 0) return;
  try {
    if (sessions.length === 0) rmSync(file, { force: true });
    else writeFileAtomicSync(file, `${JSON.stringify({ protocol: PROTOCOL, sessions })}\n`);
  } catch {
    // The receipt of this delete names the records all the same.
  }
}

function readLeft(file: string): readonly LeftSession[] {
  try {
    const { sessions } = JSON.parse(readFileSync(file, "utf8")) as { sessions?: unknown };
    return Array.isArray(sessions) ? sessions.flatMap(leftSession) : [];
  } catch {
    return [];
  }
}

function leftSession(value: unknown): LeftSession[] {
  if (value === null || typeof value !== "object") return [];
  const entry = value as { name?: unknown; own?: unknown; owner?: unknown },
    name = ownField(entry, "name"),
    owner = ownField(entry, "owner");
  return typeof name === "string" && typeof owner === "string"
    ? [{ name, own: ownField(entry, "own") === true, owner }]
    : [];
}
