import { createHash } from "node:crypto";

/** The scope a decision gave a request: its filter, and the stamp of a stamping operation. */
export interface IdempotencyScope {
  readonly filter?: Readonly<Record<string, string>> | undefined;
  readonly stamp?: Readonly<Record<string, string>> | undefined;
  /** The crons resource's own decision: the stamp of a create, or the filter of any other cron write. Each is a part of its own. */
  readonly ownerStamp?: Readonly<Record<string, string>> | undefined;
  readonly ownerFilter?: Readonly<Record<string, string>> | undefined;
}

/** A record as sorted-key JSON of string pairs, built from primitives only (no toJSON of an inherited prototype is read). */
function canonical(record: Readonly<Record<string, string>> | null | undefined): string {
  if (record === undefined || record === null) return "{}";
  const keys = Object.keys(record).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${JSON.stringify(record[key])}`).join(",")}}`;
}

/** Scope a validated idempotency key identically for HTTP requests and scheduled starts. */
export function principalIdempotencyKey(id: string, key: string, dispatchTenant?: string, scope?: IdempotencyScope): string {
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const subject = JSON.stringify(id);
  const principal = dispatchTenant === undefined ? subject : `[${JSON.stringify(dispatchTenant)},${subject}]`;
  const filter = canonical(scope?.filter), stamp = canonical(scope?.stamp);
  // With no scope, or an empty one, the namespace is the principal's alone: the key keeps its bytes. A scope puts the principal and the
  // scope in one object, which no principal namespace (a string or an array) can equal.
  // The crons owner decision adds its own two named parts, only when it gave one, so no thread-level value can equal an owner value.
  const ownerFilter = canonical(scope?.ownerFilter), ownerStamp = canonical(scope?.ownerStamp);
  const owner = ownerFilter === "{}" && ownerStamp === "{}" ? "" : `,"ownerFilter":${ownerFilter},"ownerStamp":${ownerStamp}`;
  const namespace = filter === "{}" && stamp === "{}" && owner === "" ? principal : `{"principal":${principal},"filter":${filter},"stamp":${stamp}${owner}}`;
  return `p.v1.${digest(namespace)}.${digest(key)}`;
}
