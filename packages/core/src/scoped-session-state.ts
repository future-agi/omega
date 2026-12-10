import { Buffer } from "node:buffer";
import { ownField, ownJsonCopy } from "./own-fields.js";
import type { JsonValue } from "./types.js";

/** Persistent namespaces; `temp:` never reaches a store. */
export type ScopedSessionStateScope = "app" | "user" | "session";

/** Host-bound identity. Every persistent namespace is partitioned by appId and orgId. */
export interface ScopedSessionStateIdentity {
  readonly appId: string;
  /** Organization partition for all persistent state; absence is a distinct partition, not a wildcard. */
  readonly orgId?: string;
  /** Additional partition for user/session state; app state is shared across workspaces in the org. */
  readonly workspaceId?: string;
  readonly userId?: string;
  readonly sessionId?: string;
}

/** One entry of an invocation's buffered delta. Keys have their namespace prefix removed. */
export type ScopedSessionStateChange = {
  readonly scope: ScopedSessionStateScope;
  readonly identity: ScopedSessionStateIdentity;
  readonly key: string;
} & ({ readonly operation: "set"; readonly value: JsonValue } | { readonly operation: "delete" });

/**
 * Host-owned persistence. Reads return detached JSON. `commit` must apply the entire delta
 * atomically or reject without changing storage; get/set/delete alone cannot provide that guarantee.
 * Partition all scopes by appId/orgId, and user/session scopes additionally by workspaceId and
 * userId/sessionId respectively. Absent tenant ids are distinct partitions, never wildcards.
 * Concurrent invocations are last-commit-wins per key, not read/modify/write transactions.
 */
export interface ScopedSessionStateStore {
  get(scope: ScopedSessionStateScope, identity: ScopedSessionStateIdentity, key: string): Promise<JsonValue | undefined>;
  set(scope: ScopedSessionStateScope, identity: ScopedSessionStateIdentity, key: string, value: JsonValue): Promise<void>;
  delete(scope: ScopedSessionStateScope, identity: ScopedSessionStateIdentity, key: string): Promise<void>;
  commit(delta: readonly ScopedSessionStateChange[]): Promise<void>;
}

/** The mutable view shared by tools and host callbacks for one invocation. */
export interface ScopedSessionStateView {
  /** Reads committed state plus this invocation's own pending writes, as detached JSON. */
  get(key: string): Promise<JsonValue | undefined>;
  /** Buffers a JSON value; invalid keys, values or missing scope identities throw immediately. */
  set(key: string, value: JsonValue): void;
  /** Buffers a deletion; deleting a missing key is harmless, but a missing identity is an error. */
  delete(key: string): void;
  /** Explicit host checkpoint. Await it; these writes survive a later invocation failure. */
  flush(): Promise<void>;
}

/** Error classifications for invalid state access; messages never contain stored values. */
export type ScopedSessionStateErrorCode = "MISSING_IDENTITY" | "INVALID_KEY" | "INVALID_VALUE" | "VALUE_TOO_LARGE" | "CLOSED";

/** A typed state error, including the namespace when identity is missing. */
export class ScopedSessionStateError extends Error {
  constructor(readonly code: ScopedSessionStateErrorCode, readonly scope?: ScopedSessionStateScope) {
    super(`Scoped session state: ${code}${scope === undefined ? "" : ` (${scope})`}.`);
    this.name = "ScopedSessionStateError";
  }
}

/** Maximum UTF-8 bytes of one JSON-encoded state value (64 KiB). */
export const SCOPED_SESSION_STATE_MAX_VALUE_BYTES = 65_536;

// Strictly own fields, including for identity objects with application-defined prototypes.
function field<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function validKey(key: string): void {
  if (typeof key !== "string" || key.length === 0 || key === "__proto__" || key === "constructor" || Buffer.byteLength(key, "utf8") > 1024) {
    throw new ScopedSessionStateError("INVALID_KEY");
  }
}

function identityId(identity: ScopedSessionStateIdentity, scope: ScopedSessionStateScope): string | undefined {
  const id = field(identity, scope === "app" ? "appId" : scope === "user" ? "userId" : "sessionId");
  return typeof id === "string" && id.trim().length > 0 ? id : undefined;
}

function address(scope: ScopedSessionStateScope, identity: ScopedSessionStateIdentity, key: string): string {
  validKey(key);
  if (scope !== "app" && scope !== "user" && scope !== "session") throw new ScopedSessionStateError("INVALID_KEY");
  const appId = identityId(identity, "app");
  if (appId === undefined) throw new ScopedSessionStateError("MISSING_IDENTITY", "app");
  const id = identityId(identity, scope);
  if (id === undefined) throw new ScopedSessionStateError("MISSING_IDENTITY", scope);
  // Null is the absent-id partition, distinct from every string id. App state spans workspaces only.
  return JSON.stringify(ownJsonCopy([appId, field(identity, "orgId") ?? null, scope,
    scope === "app" ? null : field(identity, "workspaceId") ?? null, id, key]));
}

/** Validate and encode without getters, inherited values, toJSON calls or silent JSON coercions. */
function encode(value: JsonValue): string {
  let bytes = 0;
  const ancestors = new Set<object>();
  const add = (count: number): void => {
    bytes += count;
    if (bytes > SCOPED_SESSION_STATE_MAX_VALUE_BYTES) throw new ScopedSessionStateError("VALUE_TOO_LARGE");
  };
  const text = (value: string): string => {
    if (value.length > SCOPED_SESSION_STATE_MAX_VALUE_BYTES) throw new ScopedSessionStateError("VALUE_TOO_LARGE");
    const encoded = JSON.stringify(value);
    add(Buffer.byteLength(encoded, "utf8"));
    return encoded;
  };
  const visit = (item: unknown, depth: number): string => {
    if (depth > 64) throw new ScopedSessionStateError("INVALID_VALUE");
    if (typeof item === "string") return text(item);
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) {
      const encoded = JSON.stringify(item);
      add(encoded.length);
      return encoded;
    }
    if (typeof item !== "object" || item === null || ancestors.has(item)) throw new ScopedSessionStateError("INVALID_VALUE");
    const array = Array.isArray(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      throw new ScopedSessionStateError("INVALID_VALUE");
    }
    const keys = Reflect.ownKeys(item);
    if (keys.length > SCOPED_SESSION_STATE_MAX_VALUE_BYTES) throw new ScopedSessionStateError("VALUE_TOO_LARGE");
    ancestors.add(item);
    add(2);
    const read = (key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true) {
        throw new ScopedSessionStateError("INVALID_VALUE");
      }
      return ownField(descriptor, "value");
    };
    const parts: string[] = [];
    if (array) {
      if (keys.length !== item.length + 1) throw new ScopedSessionStateError("INVALID_VALUE");
      for (let index = 0; index < item.length; index += 1) {
        if (index > 0) add(1);
        parts.push(visit(read(String(index)), depth + 1));
      }
    } else {
      for (const key of keys) {
        if (typeof key !== "string") throw new ScopedSessionStateError("INVALID_VALUE");
        if (key === "__proto__" || key === "constructor") throw new ScopedSessionStateError("INVALID_KEY");
        if (parts.length > 0) add(1);
        add(1);
        parts.push(`${text(key)}:${visit(read(key), depth + 1)}`);
      }
    }
    ancestors.delete(item);
    return array ? `[${parts.join(",")}]` : `{${parts.join(",")}}`;
  };
  return visit(value, 0);
}

function copy(value: JsonValue): JsonValue {
  return JSON.parse(encode(value)) as JsonValue;
}

/** Process-local state, with atomic synchronous application of each validated delta. */
export class InMemoryScopedSessionStateStore implements ScopedSessionStateStore {
  private readonly values = new Map<string, string>();

  async get(scope: ScopedSessionStateScope, identity: ScopedSessionStateIdentity, key: string): Promise<JsonValue | undefined> {
    const encoded = this.values.get(address(scope, identity, key));
    return encoded === undefined ? undefined : JSON.parse(encoded) as JsonValue;
  }

  async set(scope: ScopedSessionStateScope, identity: ScopedSessionStateIdentity, key: string, value: JsonValue): Promise<void> {
    await this.commit([{ scope, identity, key, operation: "set", value }]);
  }

  async delete(scope: ScopedSessionStateScope, identity: ScopedSessionStateIdentity, key: string): Promise<void> {
    await this.commit([{ scope, identity, key, operation: "delete" }]);
  }

  async commit(delta: readonly ScopedSessionStateChange[]): Promise<void> {
    // Prepare everything before touching storage; no await or fallible validation during application.
    const prepared = Array.from(delta, (change) => {
      const key = address(field(change, "scope")!, field(change, "identity")!, field(change, "key")!);
      const operation = field(change, "operation");
      if (operation !== "set" && operation !== "delete") throw new ScopedSessionStateError("INVALID_VALUE");
      const value = Object.hasOwn(change, "value") ? ownField(change, "value") : undefined;
      return { key, encoded: operation === "delete" ? undefined : encode(value as JsonValue) };
    });
    for (const { key, encoded } of prepared) {
      if (encoded === undefined) this.values.delete(key);
      else this.values.set(key, encoded);
    }
  }
}

/** One invocation's buffer. The runtime flushes on success and always discards/closes it at the end. */
export class ScopedSessionState implements ScopedSessionStateView {
  private readonly identity: ScopedSessionStateIdentity;
  private readonly pending = new Map<string, ScopedSessionStateChange>();
  private readonly temporary = new Map<string, string>();
  private closed = false;
  private flushing: Promise<void> | undefined;

  constructor(private readonly store: ScopedSessionStateStore, identity: ScopedSessionStateIdentity) {
    const appId = identityId(identity, "app"), userId = identityId(identity, "user"), sessionId = identityId(identity, "session");
    if (appId === undefined) throw new ScopedSessionStateError("MISSING_IDENTITY", "app");
    const orgId = field(identity, "orgId"), workspaceId = field(identity, "workspaceId");
    this.identity = Object.freeze({
      appId, ...(orgId === undefined ? {} : { orgId }), ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(userId === undefined ? {} : { userId }), ...(sessionId === undefined ? {} : { sessionId })
    });
  }

  async get(key: string): Promise<JsonValue | undefined> {
    const route = this.route(key, false);
    if (route.scope === "temp") {
      const encoded = this.temporary.get(route.key);
      return encoded === undefined ? undefined : JSON.parse(encoded) as JsonValue;
    }
    if (route.id === undefined) return undefined;
    const change = this.pending.get(key);
    if (change !== undefined) return change.operation === "delete" ? undefined : copy(change.value);
    const value = await this.store.get(route.scope, this.identity, route.key);
    this.assertOpen();
    // A write made while the store read was in flight wins over the older committed value.
    const latest = this.pending.get(key);
    if (latest !== undefined) return latest.operation === "delete" ? undefined : copy(latest.value);
    return value === undefined ? undefined : copy(value);
  }

  set(key: string, value: JsonValue): void {
    const route = this.route(key, true);
    const encoded = encode(value);
    if (route.scope === "temp") this.temporary.set(route.key, encoded);
    else this.pending.set(key, { scope: route.scope, identity: this.identity, key: route.key, operation: "set", value: JSON.parse(encoded) as JsonValue });
  }

  delete(key: string): void {
    const route = this.route(key, true);
    if (route.scope === "temp") this.temporary.delete(route.key);
    else this.pending.set(key, { scope: route.scope, identity: this.identity, key: route.key, operation: "delete" });
  }

  async flush(): Promise<void> {
    this.assertOpen();
    if (this.flushing !== undefined) { await this.flushing; return this.flush(); }
    const batch = [...this.pending];
    if (batch.length === 0) return;
    const delta = batch.map(([, change]) => change.operation === "set" ? { ...change, value: copy(change.value) } : { ...change });
    this.flushing = Promise.resolve().then(() => this.store.commit(delta));
    try {
      await this.flushing;
      for (const [key, change] of batch) {
        if (this.pending.get(key) === change) this.pending.delete(key);
      }
    } finally { this.flushing = undefined; }
  }

  /** Drops unflushed writes and temporary values; retained tool/callback references can no longer write. */
  discard(): void {
    this.closed = true;
    this.pending.clear();
    this.temporary.clear();
  }

  private assertOpen(): void {
    if (this.closed) throw new ScopedSessionStateError("CLOSED");
  }

  private route(key: string, writing: boolean): { scope: ScopedSessionStateScope | "temp"; key: string; id: string | undefined } {
    this.assertOpen();
    if (typeof key !== "string") throw new ScopedSessionStateError("INVALID_KEY");
    const prefix = key.slice(0, key.indexOf(":") + 1);
    const scope = prefix === "app:" ? "app" : prefix === "user:" ? "user" : prefix === "temp:" ? "temp" : "session";
    const bareKey = scope === "session" ? key : key.slice(prefix.length);
    validKey(bareKey);
    const id = scope === "temp" ? undefined : identityId(this.identity, scope);
    if (writing && scope !== "temp" && id === undefined) throw new ScopedSessionStateError("MISSING_IDENTITY", scope);
    return { scope, key: bareKey, id };
  }
}
