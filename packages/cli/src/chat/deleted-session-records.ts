/**
 * The records of the session store that a person deleted, as hashes of their ids and nothing else. A chat that still has such
 * a session open in another process looks here before it saves a removed session again: what was deleted stays deleted.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "@omega/core";
import { ownField } from "../own-fields.js";

const PROTOCOL = "omega-chat-deleted-records/v1";
/** Only chats that are open now ask, so the newest are enough. */
const KEPT = 1_000;

const keyOf = (id: string): string => createHash("sha256").update(id).digest("hex");

const fileOf = (storeRoot: string): string => path.join(storeRoot, "deleted-records.json");

/** Call it under the store's lock and before the records go, so that no chat finds one gone and not noted. */
export function noteDeletedRecords(storeRoot: string, ids: readonly string[]): void {
  const all = [...new Set([...deletedRecords(storeRoot), ...ids.map(keyOf)])].slice(
    -Math.max(KEPT, ids.length),
  );
  try {
    writeFileAtomicSync(
      fileOf(storeRoot),
      `${JSON.stringify({ protocol: PROTOCOL, records: all })}\n`,
    );
  } catch {
    // A disk that is full must not stop the delete.
  }
}

export function recordWasDeleted(storeRoot: string, id: string): boolean {
  return deletedRecords(storeRoot).includes(keyOf(id));
}

function deletedRecords(storeRoot: string): readonly string[] {
  try {
    const records = ownField(
      JSON.parse(readFileSync(fileOf(storeRoot), "utf8")) as { records?: unknown },
      "records",
    );
    return Array.isArray(records) ? records.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}
