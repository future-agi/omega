// `Idempotency-Key` on run and thread writes: one concern. The first request with a key records a pending
// row (atomically, so of two concurrent requests one proceeds) with a fingerprint of its method, path and
// body. As soon as the run or thread exists the row names it, so a replay returns that same resource and
// creates nothing. The same key with another request is refused; keys expire after 24 hours.

import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { canonicalJson, type JsonValue } from "@omega/core";
import { StudioProtocolError } from "@omega/studio-protocol";
import { sqliteTransaction, type SqliteConnection } from "../store/sqlite.js";

export const STUDIO_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;

export type StudioIdempotentResource = "run" | "thread";

export type StudioIdempotencyBegin =
  | { readonly kind: "new" }
  | { readonly kind: "replay"; readonly resource: StudioIdempotentResource; readonly resourceId: string; readonly status: number | null };

export function setupIdempotencySchema(db: SqliteConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_idempotency (
      key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      resource TEXT,
      resource_id TEXT,
      status INTEGER,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
  `);
}

const scopedKey = Symbol("serve idempotency key");
const PRIVATE = "\u001f";
type KeyHeaders = IncomingHttpHeaders & { [scopedKey]?: string };

/** Admit only serve's authenticated proxy marker for its reserved per-user keys. */
export function admitServeKey(headers: KeyHeaders, serve: boolean): void {
  const key = headers["idempotency-key"];
  // Studio derives batch item keys itself; a caller may never name one (they also alias earlier-format children).
  if (typeof key === "string" && /^batch-[0-9a-f]{64}-(0|[1-9][0-9]*)$/.test(key)) {
    throw new StudioProtocolError("invalid_request", "Keys of the form batch-<sha256>-<n> are reserved for Studio's batch items", 400, { header: "idempotency-key" });
  }
  if (typeof key !== "string" || !key.startsWith("p.v1.")) return;
  if (!serve || !Object.hasOwn(headers, "x-omega-serve-scoped-key") || headers["x-omega-serve-scoped-key"] !== "1" || !/^p\.v1\.[0-9a-f]{64}\.[0-9a-f]{64}$/.test(key)) {
    throw new StudioProtocolError("invalid_request", "Keys starting with p.v1. are reserved for omega serve", 400, { header: "idempotency-key" });
  }
  headers[scopedKey] = PRIVATE + key;
}

/** The reservation a serve-scoped key admitted with serve's marker is stored under. */
export function serveScopedReservation(key: string): string {
  return PRIVATE + key;
}

/** Give each batch item its own reservation, retaining the parent for predecessor checks. */
export function setBatchKey(headers: KeyHeaders, key: string, index: number): void {
  if (key.startsWith(PRIVATE)) headers[scopedKey] = `${key}:${index}`;
  else headers["idempotency-key"] = `batch-${createHash("sha256").update(key).digest("hex")}-${index}`;
}

/** An earlier-format key or any of its batch children blocks a new reservation until its original expiry. */
export function refusePredecessor(db: SqliteConnection, key: string, at: string): void {
  if (!key.startsWith(PRIVATE)) return;
  const parent = key.slice(1).split(":", 1)[0]!;
  const batch = `batch-${createHash("sha256").update(parent).digest("hex")}-`;
  for (const table of ["studio_idempotency", "studio_write_keys"]) {
    if (db.prepare(`SELECT 1 FROM ${table} WHERE (key = ? OR key GLOB ? OR key GLOB ?) AND expires_at > ? LIMIT 1`)
      .get(parent, batch + "[0-9]", batch + "[1-9][0-9]", at)) {
      throw new StudioProtocolError("idempotency_conflict", "Please reconcile the earlier request", 422, { header: "idempotency-key" });
    }
  }
}

/** The request's key, or undefined; a malformed key is a 400. */
export function idempotencyKeyOf(headers: KeyHeaders): string | undefined {
  if (Object.hasOwn(headers, scopedKey)) return headers[scopedKey];
  const header = headers["idempotency-key"];
  if (header === undefined) return undefined;
  const value = Array.isArray(header) ? header.join(",") : header;
  if (!KEY_PATTERN.test(value)) {
    throw new StudioProtocolError("invalid_request", "Idempotency-Key must be 1 to 255 visible ASCII characters", 400, { header: "idempotency-key" });
  }
  return value;
}

/** Without an authorization binding, preserve the original method, path and canonical body hash. */
export function idempotencyFingerprint(method: string, path: string, body: JsonValue, authorization?: JsonValue): string {
  const hash = createHash("sha256").update(`${method} ${path}\n${canonicalJson(body)}`);
  if (authorization !== undefined) hash.update(`\n${canonicalJson(authorization)}`);
  return hash.digest("hex");
}

export class StudioIdempotencyStore {
  constructor(private readonly db: SqliteConnection, private readonly clock: () => Date) {}

  /** Starts a keyed request: `new` (the caller proceeds and must attach or abandon), or a replay of the first one. */
  begin(key: string, fingerprint: string): StudioIdempotencyBegin {
    const now = this.clock();
    return sqliteTransaction(this.db, () => {
      refusePredecessor(this.db, key, now.toISOString());
      this.db.prepare("DELETE FROM studio_idempotency WHERE key = ? AND expires_at <= ?").run(key, now.toISOString());
      const row = this.db.prepare("SELECT * FROM studio_idempotency WHERE key = ?").get(key);
      if (row === undefined) {
        const expires = new Date(now.getTime() + STUDIO_IDEMPOTENCY_TTL_MS).toISOString();
        this.db.prepare("INSERT INTO studio_idempotency (key, fingerprint, created_at, expires_at) VALUES (?, ?, ?, ?)")
          .run(key, fingerprint, now.toISOString(), expires);
        return { kind: "new" };
      }
      if (row.fingerprint !== fingerprint) {
        throw new StudioProtocolError("idempotency_conflict", "This Idempotency-Key was used for a different request; use a new key", 422,
          { header: "idempotency-key" });
      }
      if (typeof row.resource_id !== "string") {
        throw new StudioProtocolError("idempotency_in_flight", "A request with this Idempotency-Key is still starting; retry shortly", 409,
          { header: "idempotency-key", retryable: true });
      }
      return {
        kind: "replay", resource: String(row.resource) as StudioIdempotentResource, resourceId: row.resource_id,
        status: typeof row.status === "number" ? row.status : row.status === null ? null : Number(row.status)
      };
    });
  }

  /** The keyed request created this resource: replays return it from now on. */
  attach(key: string, resource: StudioIdempotentResource, resourceId: string): void {
    this.db.prepare("UPDATE studio_idempotency SET resource = ?, resource_id = ? WHERE key = ?").run(resource, resourceId, key);
  }

  /** The status the first request answered with, replayed with the resource. */
  complete(key: string, status: number): void {
    this.db.prepare("UPDATE studio_idempotency SET status = ? WHERE key = ? AND resource_id IS NOT NULL").run(status, key);
  }

  /** The keyed request failed before creating anything: the key is free again. */
  abandon(key: string): void {
    this.db.prepare("DELETE FROM studio_idempotency WHERE key = ? AND resource_id IS NULL").run(key);
  }

  /** Forgets keys that point at a deleted resource. */
  forget(resourceIds: readonly string[]): void {
    const remove = this.db.prepare("DELETE FROM studio_idempotency WHERE resource_id = ?");
    for (const id of resourceIds) remove.run(id);
  }
}
