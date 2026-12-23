/**
 * Session names that look like a key. The session store masks them, so two such names would be saved as one: `[redacted]`.
 * A chat, `/fork`, `/resume` and the erase commands therefore use a hash of such a name in its place, the same one each time.
 */
import { createHash } from "node:crypto";
import { redactSecretsInText, type DurableRunRecord } from "@omega/core";
import { environmentSecretValues } from "../connect/known-secret-values.js";
import { ownField } from "../own-fields.js";

const CHAT_SESSION_ID = "chatSessionId";

/** `name`, or the hash that stands for it when the session store would mask it. */
export function storableSessionName(name: string): string {
  return redactSecretsInText(name, { values: environmentSecretValues() }) === name
    ? name
    : `session-${createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
}

/** Launch arguments with the `--session` name as it is saved. */
export function withStorableSessionName(args: readonly string[]): readonly string[] {
  const at = args.indexOf("--session") + 1,
    name = at === 0 ? undefined : args[at];
  const stored = name === undefined ? undefined : storableSessionName(name);
  return stored === name ? args : args.map((arg, index) => (index === at ? stored! : arg));
}

/** A record an earlier version saved under a masked name goes by its own record id: other records can have the same masked name. */
export function withOwnSessionName(record: DurableRunRecord): DurableRunRecord {
  const name = ownField(record.metadata ?? {}, CHAT_SESSION_ID);
  return typeof name === "string" && name.includes("[redacted")
    ? { ...record, metadata: { ...record.metadata, [CHAT_SESSION_ID]: record.id } }
    : record;
}
