import { createHash } from "node:crypto";
import {
  MemoryWriteBlockedError,
  memoryStoreWriteGate,
  OMEGA_MEMORY_SCOPE_REF_PROTOCOL,
  resolveMemoryStoreWriteGate,
  type MemoryKind,
  type MemoryRecord,
  type MemoryScope,
  type MemoryScopeIdentity,
  type MemoryStore,
  type MemoryStoreWriteGateOption,
  type MemoryWriteGate
} from "@omega/memory";

/*
 * Omega memory as a LangGraph long-term store.
 *
 * This module types LangGraph's `BaseStore` contract with local structural interfaces and imports
 * nothing from LangChain or LangGraph, so loading the adapter never loads either package. A LangGraph
 * graph, or a LangMem agent, can take the returned object as its `store`.
 *
 * Every write goes through the memory store's own `put` or `update`, so its write gate, tenancy and audit
 * log apply unchanged. Before that, the adapter screens the value leaf by leaf with the store's exported
 * write gate: a secret in any string or number leaf (read as unescaped text) refuses the write, and personal
 * data is masked in the leaf itself, so the stored JSON `[namespace, key, value]` stays valid, and `get`
 * returns exactly the screened value.
 */

/** A stored item, as LangGraph's `Item`. */
export interface LangGraphItem {
  /** The namespace path the item lives under. */
  namespace: string[];
  /** The key within the namespace. */
  key: string;
  /** The JSON object that was stored. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  value: Record<string, any>;
  /** When the (namespace, key) pair was first written. */
  createdAt: Date;
  /** When the (namespace, key) pair was last written. */
  updatedAt: Date;
}

/** A search hit, as LangGraph's `SearchItem`: an item plus the ranked-search score when a query was given. */
export interface LangGraphSearchItem extends LangGraphItem {
  /** The memory store's score; present only for a query search. */
  score?: number;
}

/** Options for {@link LangGraphStoreLike.search}. */
export interface LangGraphSearchOptions {
  /** Exact-match fields, with the `$eq`, `$ne`, `$gt`, `$gte`, `$lt` and `$lte` operators. */
  filter?: Record<string, unknown>;
  /** Most items to return, after filtering and `offset`. @default 10 */
  limit?: number;
  /** Items to skip, after filtering. @default 0 */
  offset?: number;
  /** Rank the items under the prefix against this text. */
  query?: string;
}

/** Options for {@link LangGraphStoreLike.listNamespaces}. */
export interface LangGraphListNamespacesOptions {
  /** Keep namespaces that start with this path; `"*"` matches any one label. */
  prefix?: string[];
  /** Keep namespaces that end with this path; `"*"` matches any one label. */
  suffix?: string[];
  /** Truncate each namespace to this many labels, then drop duplicates. */
  maxDepth?: number;
  /** @default 100 */
  limit?: number;
  /** @default 0 */
  offset?: number;
}

/** A `get` operation for {@link LangGraphStoreLike.batch}. */
export interface LangGraphGetOperation {
  namespace: string[];
  key: string;
}

/** A `put` operation for {@link LangGraphStoreLike.batch}; a null value deletes. */
export interface LangGraphPutOperation {
  namespace: string[];
  key: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  value: Record<string, any> | null;
  index?: false | string[] | null;
}

/** A `search` operation for {@link LangGraphStoreLike.batch}. */
export interface LangGraphSearchOperation extends LangGraphSearchOptions {
  namespacePrefix: string[];
}

/** A `listNamespaces` operation for {@link LangGraphStoreLike.batch}. */
export interface LangGraphListNamespacesOperation {
  matchConditions?: Array<{ matchType: "prefix" | "suffix"; path: string[] }>;
  maxDepth?: number;
  limit?: number;
  offset?: number;
}

/** One operation of a `batch` call. */
export type LangGraphOperation =
  | LangGraphGetOperation
  | LangGraphPutOperation
  | LangGraphSearchOperation
  | LangGraphListNamespacesOperation;

/** Structural LangGraph `BaseStore` contract; importing the adapter does not load LangGraph. */
export interface LangGraphStoreLike {
  /** Read one item, or null when the (namespace, key) pair holds none. */
  get(namespace: string[], key: string): Promise<LangGraphItem | null>;
  /** Write one item. A null value deletes it. `index` chooses the value paths a query search matches. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  put(namespace: string[], key: string, value: Record<string, any>, index?: false | string[]): Promise<void>;
  /** Delete one item; deleting an absent item resolves. */
  delete(namespace: string[], key: string): Promise<void>;
  /** List or rank the items under a namespace prefix. */
  search(namespacePrefix: string[], options?: LangGraphSearchOptions): Promise<LangGraphSearchItem[]>;
  /** List the distinct namespaces that hold items. */
  listNamespaces(options?: LangGraphListNamespacesOptions): Promise<string[][]>;
  /** Run operations in order and return one result per operation. */
  batch(operations: readonly LangGraphOperation[]): Promise<unknown[]>;
  /** No-op; present because LangGraph calls it when a graph compiles with a store. */
  start(): Promise<void>;
  /** No-op; present because LangGraph calls it when a graph shuts down. */
  stop(): Promise<void>;
}

/** What {@link toLangGraphStore} stores items as. Each field is read as an own data property only. */
export interface LangGraphStoreOptions {
  /**
   * The tenant the adapter acts for. Every write carries these ids and every read is limited to them. A
   * multi-tenant memory store requires an `orgId`.
   */
  identity?: MemoryScopeIdentity;
  /**
   * The record scope. Defaults to the narrowest tenant-bound scope the identity names (`org`, then `user`,
   * `workspace`, `agent`, `session`), and to `global` with no identity.
   */
  scope?: MemoryScope;
  /** The record kind. @default "semantic" */
  kind?: MemoryKind;
  /** The record importance, a finite number. @default 0.5 */
  importance?: number;
  /**
   * The write gate that screens each leaf of a value before it is stored: pass the `writeGate` the memory
   * store was built with. The store's own gate still runs on the stored text. `false` skips the adapter's
   * screening, for a store built with `writeGate: false`. @default the store default gate
   */
  writeGate?: MemoryStoreWriteGateOption;
}

/** Thrown for a namespace the LangGraph contract rejects: not an array of non-empty labels without a period. */
export class InvalidLangGraphNamespaceError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidLangGraphNamespaceError";
  }
}

const ID_FIELDS = ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const;
type IdField = (typeof ID_FIELDS)[number];
const SCOPE_FIELD: Partial<Record<MemoryScope, IdField>> = {
  org: "orgId",
  user: "ownerId",
  workspace: "workspaceId",
  agent: "agentId",
  session: "sessionId"
};
const SCOPES: readonly MemoryScope[] = ["global", "org", "workspace", "agent", "user", "session"];
const KINDS: readonly MemoryKind[] = ["working", "episodic", "semantic", "procedural", "preference"];
const DEFAULT_SEARCH_LIMIT = 10;
const DEFAULT_NAMESPACE_LIMIT = 100;

/** An own data property's value; an inherited or accessor property is absent. */
function own(source: unknown, name: string): unknown {
  if (source === null || typeof source !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, name);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  if (isPlainObject(value)) return Object.values(value).every(isJson);
  return false;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((entry, index) => jsonEqual(entry, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((name) => Object.hasOwn(right, name) && jsonEqual(left[name], right[name]));
  }
  return false;
}

function validateNamespace(namespace: unknown, what: string, allowEmpty: boolean): string[] {
  if (!Array.isArray(namespace)) throw new InvalidLangGraphNamespaceError(`${what} must be an array of strings.`);
  if (namespace.length === 0 && !allowEmpty) throw new InvalidLangGraphNamespaceError(`${what} must not be empty.`);
  for (const label of namespace) {
    if (typeof label !== "string") throw new InvalidLangGraphNamespaceError(`${what} labels must be strings.`);
    if (label === "") throw new InvalidLangGraphNamespaceError(`${what} labels must not be empty.`);
    if (label.includes(".")) throw new InvalidLangGraphNamespaceError(`${what} labels must not contain a period.`);
  }
  return [...namespace];
}

function validateKey(key: unknown): string {
  if (typeof key !== "string" || key === "") throw new TypeError("A LangGraph store key must be a non-empty string.");
  return key;
}

function nonNegativeInteger(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer.`);
  }
  return value;
}

function itemId(namespace: readonly string[], key: string): string {
  return `lg:${createHash("sha256").update(JSON.stringify([namespace, key])).digest("hex")}`;
}

function valueAtPath(value: unknown, path: string): unknown[] {
  let current: unknown[] = [value];
  for (const part of path.split(".")) {
    const next: unknown[] = [];
    for (const entry of current) {
      if (Array.isArray(entry)) {
        for (const element of entry) if (isPlainObject(element) && Object.hasOwn(element, part)) next.push(element[part]);
      } else if (isPlainObject(entry) && Object.hasOwn(entry, part)) {
        next.push(entry[part]);
      }
    }
    current = next;
  }
  return current;
}

function textOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(textOf);
  if (isPlainObject(value)) return Object.values(value).flatMap(textOf);
  return [];
}

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function matchesCondition(actual: unknown, condition: unknown): boolean {
  if (isPlainObject(condition) && Object.keys(condition).length > 0 && Object.keys(condition).every((name) => name.startsWith("$"))) {
    return Object.entries(condition).every(([operator, expected]) => {
      switch (operator) {
        case "$eq":
          return jsonEqual(actual, expected);
        case "$ne":
          return !jsonEqual(actual, expected);
        case "$gt":
        case "$gte":
        case "$lt":
        case "$lte": {
          const comparable = (typeof actual === "number" && typeof expected === "number") || (typeof actual === "string" && typeof expected === "string");
          if (!comparable) return false;
          const left = actual as number | string;
          const right = expected as number | string;
          if (operator === "$gt") return left > right;
          if (operator === "$gte") return left >= right;
          return operator === "$lt" ? left < right : left <= right;
        }
        default:
          throw new TypeError(`Unsupported LangGraph store filter operator: ${operator}`);
      }
    });
  }
  return jsonEqual(actual, condition);
}

function matchesFilter(value: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  return Object.keys(filter).every((field) => matchesCondition(Object.hasOwn(value, field) ? value[field] : undefined, filter[field]));
}

function pathMatches(namespace: readonly string[], path: readonly string[], from: "start" | "end"): boolean {
  if (path.length > namespace.length) return false;
  const offset = from === "start" ? 0 : namespace.length - path.length;
  return path.every((label, index) => label === "*" || label === namespace[offset + index]);
}

function compareNamespaces(left: readonly string[], right: readonly string[]): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index] as string;
    const b = right[index] as string;
    if (a !== b) return a < b ? -1 : 1;
  }
  return left.length - right.length;
}

interface StoredItem {
  readonly record: MemoryRecord;
  readonly id: string;
  readonly namespace: string[];
  readonly key: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly value: Record<string, any>;
  readonly createdAt: string;
  readonly index: false | string[] | undefined;
}

/** Read one adapter record back; a record this adapter did not write, or one it cannot parse, is not an item. */
function readItem(record: MemoryRecord): StoredItem | undefined {
  const header = own(record.metadata, "langgraph");
  const id = own(header, "id");
  if (typeof id !== "string" || !id.startsWith("lg:")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.content);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return undefined;
  const [namespace, key, value] = parsed as [unknown, unknown, unknown];
  if (!Array.isArray(namespace) || !namespace.every((label) => typeof label === "string") || typeof key !== "string" || !isPlainObject(value)) {
    return undefined;
  }
  const created = own(header, "createdAt");
  const index = own(header, "indexed") === false ? false : own(header, "index");
  return {
    record,
    id,
    namespace: namespace as string[],
    key,
    value,
    createdAt: typeof created === "string" ? created : record.createdAt,
    index: index === false ? false : Array.isArray(index) ? (index as string[]) : undefined
  };
}

function toItem(stored: StoredItem): LangGraphItem {
  return {
    namespace: [...stored.namespace],
    key: stored.key,
    value: stored.value,
    createdAt: new Date(stored.createdAt),
    updatedAt: new Date(stored.record.updatedAt)
  };
}

function resolveOptions(memory: MemoryStore, options: LangGraphStoreOptions | undefined) {
  const multiTenant = own(memory, "tenancy") === "multi-tenant";
  const given = own(options, "identity");
  if (given !== undefined && (given === null || typeof given !== "object")) {
    throw new TypeError("toLangGraphStore: options.identity must be an object of tenant ids.");
  }
  const identity = Object.create(null) as Partial<Record<IdField, string>>;
  for (const field of ID_FIELDS) {
    const value = own(given, field);
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string") throw new TypeError(`toLangGraphStore: options.identity.${field} must be a string.`);
    identity[field] = value;
  }
  if (multiTenant && identity.orgId === undefined) {
    throw new TypeError("toLangGraphStore: this memory store is multi-tenant, so options.identity with an orgId is required; pass { identity: { orgId } }.");
  }
  const givenScope = own(options, "scope");
  if (givenScope !== undefined && !SCOPES.includes(givenScope as MemoryScope)) {
    throw new TypeError(`toLangGraphStore: options.scope must be one of ${SCOPES.join(", ")}.`);
  }
  const scope: MemoryScope = (givenScope as MemoryScope | undefined) ??
    (identity.orgId !== undefined ? "org" : identity.ownerId !== undefined ? "user" : identity.workspaceId !== undefined ? "workspace" : identity.agentId !== undefined ? "agent" : identity.sessionId !== undefined ? "session" : "global");
  if (multiTenant && scope === "global") {
    throw new TypeError("toLangGraphStore: a multi-tenant memory store refuses global records; choose a tenant-bound options.scope.");
  }
  const needed = SCOPE_FIELD[scope];
  if (needed !== undefined && identity[needed] === undefined) {
    throw new TypeError(`toLangGraphStore: scope "${scope}" needs options.identity.${needed}.`);
  }
  const givenKind = own(options, "kind");
  if (givenKind !== undefined && !KINDS.includes(givenKind as MemoryKind)) {
    throw new TypeError(`toLangGraphStore: options.kind must be one of ${KINDS.join(", ")}.`);
  }
  const givenImportance = own(options, "importance");
  if (givenImportance !== undefined && (typeof givenImportance !== "number" || !Number.isFinite(givenImportance))) {
    throw new TypeError("toLangGraphStore: options.importance must be a finite number.");
  }
  const givenGate = own(options, "writeGate");
  if (givenGate !== undefined && givenGate !== false && (givenGate === null || typeof givenGate !== "object")) {
    throw new TypeError("toLangGraphStore: options.writeGate must be false, a write gate or write gate options.");
  }
  return {
    multiTenant,
    identity,
    // `options.writeGate` overrides; otherwise the gate the store was built with (false: screening off); a store that
    // does not expose its gate (a third-party connector) gets the default gate.
    gateGiven: givenGate !== undefined,
    // True when the adapter screens with the default gate because the store exposes none and none was given: the store's
    // own writeGate cannot be changed from here, so the number refusal names options.writeGate as the remedy.
    gateUndeclared: givenGate === undefined && memoryStoreWriteGate(memory) === undefined,
    gate: givenGate !== undefined
      ? resolveMemoryStoreWriteGate(givenGate as MemoryStoreWriteGateOption)
      : (() => {
        const own = memoryStoreWriteGate(memory);
        return own === false ? undefined : own ?? resolveMemoryStoreWriteGate(undefined);
      })(),
    scope,
    kind: (givenKind as MemoryKind | undefined) ?? "semantic",
    importance: (givenImportance as number | undefined) ?? 0.5
  };
}

interface Screened {
  readonly value: Record<string, unknown>;
  /** The `metadata.memoryGuard` block of the leaves that carried findings, or undefined when none did. */
  readonly guard: Record<string, unknown> | undefined;
}

/**
 * Screen a value leaf by leaf with the store's write gate. Every string leaf and object key is screened as
 * unescaped text: a blocked leaf throws the gate's `MemoryWriteBlockedError`, and a masked leaf becomes its
 * masked string, so the result is valid JSON that holds exactly what is stored. A number keeps its type: its
 * decimal text goes through the whole gate: a secret refuses the write, and a number the gate would mask (a
 * card-shaped number) is refused with a TypeError, not retyped to a string. An error path names keys only when
 * the whole joined path passes the gate unchanged; otherwise it is positional (`value.<key#i>.<key#j>`).
 */
function screenValue(gate: MemoryWriteGate | undefined, scopeRef: { scope: MemoryScope; id: string }, value: Record<string, unknown>, gateGiven = false, gateUndeclared = false): Screened {
  if (gate === undefined) return { value, guard: undefined };
  const findings: unknown[] = [];
  let flagged = false;
  let redacted = false;
  const screenText = (text: string): string => {
    const result = gate.screen({ scope: { protocol: OMEGA_MEMORY_SCOPE_REF_PROTOCOL, ...scopeRef }, content: { text } });
    if (result.blocked) throw new MemoryWriteBlockedError(result.blockedBy);
    const guard = own(result.guardMetadata, "memoryGuard");
    const list = own(guard, "findings");
    if (Array.isArray(list) && list.length > 0) {
      findings.push(...list);
      flagged = true;
    }
    const screened = result.content.text ?? text;
    if (screened !== text) redacted = true;
    return screened;
  };
  /** The human path is used only if the gate passes the whole joined text unchanged; else the positional path. */
  const pathText = (human: string, positional: string): string => {
    const result = gate.screen({ scope: { protocol: OMEGA_MEMORY_SCOPE_REF_PROTOCOL, ...scopeRef }, content: { text: human } });
    return !result.blocked && (result.content.text ?? human) === human ? human : positional;
  };
  const walk = (entry: unknown, human: string, positional: string): unknown => {
    if (typeof entry === "string") return screenText(entry);
    if (typeof entry === "number") {
      const text = String(entry);
      const result = gate.screen({ scope: { protocol: OMEGA_MEMORY_SCOPE_REF_PROTOCOL, ...scopeRef }, content: { text } });
      if (result.blocked) throw new MemoryWriteBlockedError(result.blockedBy);
      if ((result.content.text ?? text) !== text) {
        throw new TypeError(
          `The LangGraph store value at ${pathText(human, positional)} is a number the write gate would mask. A number is stored as a number and is not retyped to a string: store it as a string, or ${gateUndeclared
            ? "pass options.writeGate (for example { redactPii: false }) to toLangGraphStore, because this memory store does not declare its write gate and the adapter screens with the default gate"
            : "build the memory store with writeGate: { redactPii: false }"}, which keeps card-shaped numbers.` +
          (gateGiven ? " options.writeGate is also set, and it must allow the number too, because the adapter screens with it first." : "")
        );
      }
      return entry;
    }
    if (Array.isArray(entry)) return entry.map((leaf, index) => walk(leaf, `${human}[${index}]`, `${positional}[${index}]`));
    if (isPlainObject(entry)) {
      const output: Record<string, unknown> = Object.create(null);
      let position = 0;
      for (const [name, leaf] of Object.entries(entry)) {
        const masked = screenText(name);
        let safe = masked;
        for (let n = 2; Object.hasOwn(output, safe); n += 1) safe = `${masked}#${n}`;
        output[safe] = walk(leaf, `${human}.${masked === name ? name : `<key#${position}>`}`, `${positional}.<key#${position}>`);
        position += 1;
      }
      return output;
    }
    return entry;
  };
  const screened = walk(value, "value", "value") as Record<string, unknown>;
  return {
    value: screened,
    guard: flagged ? { verdict: "flagged", blocked: false, redacted, findings, contradictions: [] } : undefined
  };
}

function isPutOperation(operation: LangGraphOperation): operation is LangGraphPutOperation {
  return Object.hasOwn(operation, "namespace") && Object.hasOwn(operation, "value");
}

function isSearchOperation(operation: LangGraphOperation): operation is LangGraphSearchOperation {
  return Object.hasOwn(operation, "namespacePrefix");
}

function isGetOperation(operation: LangGraphOperation): operation is LangGraphGetOperation {
  return Object.hasOwn(operation, "namespace");
}

type UpdatableStore = MemoryStore & {
  update?(id: string, patch: Record<string, unknown>, opts?: { identity?: MemoryScopeIdentity }): Promise<MemoryRecord | undefined>;
};

/**
 * Use an Omega {@link MemoryStore} as a LangGraph or LangMem long-term `store`.
 *
 * Each (namespace, key) pair is ONE record. Its identity is `metadata.langgraph.id`, `"lg:"` plus the
 * SHA-256 of `JSON.stringify([namespace, key])`, because a memory store assigns the record id itself. A
 * put of an existing pair updates that record and keeps its `createdAt`.
 *
 * The record's `content` is `JSON.stringify([namespace, key, value])`, so the store's write gate screens
 * the whole item and `get` returns exactly what was stored (a masked field comes back masked). Namespace
 * labels also become tags. Reads are limited to the adapter's scope and identity, and a multi-tenant
 * store needs `options.identity.orgId`; the adapter never lists across tenants.
 */
export function toLangGraphStore(memory: MemoryStore, options?: LangGraphStoreOptions): LangGraphStoreLike {
  if (memory === null || typeof memory !== "object" || typeof memory.put !== "function" || typeof memory.search !== "function" || typeof memory.list !== "function" || typeof memory.delete !== "function") {
    throw new TypeError("toLangGraphStore: memory must be an Omega MemoryStore (put, search, list and delete).");
  }
  const settings = resolveOptions(memory, options);
  const { scope } = settings;
  // A null-prototype copy, so the tenant-id reads below never consult Object.prototype.
  const identity: Partial<Record<IdField, string>> = Object.assign(Object.create(null) as Partial<Record<IdField, string>>, settings.identity);
  const scopeId = identity.sessionId ?? identity.workspaceId ?? identity.ownerId ?? identity.agentId ?? identity.orgId ?? scope;
  // A single-org store reads `{}` as "global records only"; a record found through that read is the
  // adapter's own, so its update and delete take the administrator's call (no identity key).
  const callerOptions = settings.multiTenant ? { identity } : undefined;
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  /** Every record this adapter wrote in its scope and identity, duplicates included. */
  async function allStored(): Promise<StoredItem[]> {
    const records = await memory.list(scope, { identity });
    return records.flatMap((record) => {
      const item = readItem(record);
      return item === undefined || record.scope !== scope ? [] : [item];
    });
  }

  /** The copies of one pair, the newest first: later `updatedAt`, then the lower record id. */
  function newestFirst(items: StoredItem[]): StoredItem[] {
    return [...items].sort((left, right) =>
      right.record.updatedAt < left.record.updatedAt ? -1
        : right.record.updatedAt > left.record.updatedAt ? 1
          : left.record.id < right.record.id ? -1 : left.record.id > right.record.id ? 1 : 0);
  }

  /** One item per (namespace, key): the newest copy, so a duplicate shows once and shows the current value. */
  async function visible(): Promise<StoredItem[]> {
    const newest = new Map<string, StoredItem>();
    for (const item of newestFirst(await allStored())) if (!newest.has(item.id)) newest.set(item.id, item);
    return [...newest.values()];
  }

  async function copies(namespace: readonly string[], key: string): Promise<StoredItem[]> {
    const id = itemId(namespace, key);
    return newestFirst((await allStored()).filter((item) => item.id === id));
  }

  async function find(namespace: readonly string[], key: string): Promise<StoredItem | undefined> {
    return (await copies(namespace, key))[0];
  }

  /** Delete one record; a store that keeps it (it returns false) rejects the call instead of resolving. */
  async function remove(record: MemoryRecord): Promise<void> {
    const deleted = await memory.delete(record.id, callerOptions);
    if (deleted !== false) return;
    // False also answers a record that is already gone (another adapter or process deleted it first): reject only
    // when the record is still stored.
    const remaining = await memory.list(scope, { identity });
    if (remaining.some((entry) => entry.id === record.id)) {
      throw new Error("The memory store refused to delete the LangGraph item, so it is still stored.");
    }
  }

  /** A key or namespace label is stored as written or not at all: one the gate would mask or refuse refuses the call. */
  function screenIdentifiers(namespace: readonly string[], key: string): void {
    const gate = settings.gate;
    if (gate === undefined) return;
    const check = (text: string, what: string): void => {
      const result = gate.screen({ scope: { protocol: OMEGA_MEMORY_SCOPE_REF_PROTOCOL, scope, id: scopeId }, content: { text } });
      if (result.blocked || (result.content.text ?? text) !== text) {
        throw new TypeError(`A LangGraph store ${what} must carry no secret or personal data: the write gate would ${result.blocked ? "refuse" : "mask"} it, because a stored ${what} is stored as written.`);
      }
    };
    for (const label of namespace) check(label, "namespace label");
    check(key, "key");
  }

  async function write(namespace: string[], key: string, value: unknown, index: unknown): Promise<void> {
    if (value === null) {
      for (const copy of await copies(namespace, key)) await remove(copy.record);
      return;
    }
    if (!isPlainObject(value) || !isJson(value)) {
      throw new TypeError("A LangGraph store value must be a JSON object: strings, finite numbers, booleans, null, arrays and plain objects.");
    }
    if (index !== undefined && index !== null && index !== false && !(Array.isArray(index) && index.every((path) => typeof path === "string"))) {
      throw new TypeError("A LangGraph store index must be false or an array of value paths.");
    }
    const all = await copies(namespace, key);
    const existing = all[0];
    const others = all.slice(1);
    const header: Record<string, unknown> = {
      id: itemId(namespace, key),
      createdAt: all.map((copy) => copy.createdAt).sort()[0] ?? new Date().toISOString()
    };
    if (index === false) header.indexed = false;
    else if (Array.isArray(index)) header.index = [...index];
    screenIdentifiers(namespace, key);
    const screened = screenValue(settings.gate, { scope, id: scopeId }, value, settings.gateGiven, settings.gateUndeclared);
    const content = JSON.stringify([namespace, key, screened.value]);
    // The text the store will screen must pass its gate unchanged, so the store can neither refuse nor rewrite it.
    if (settings.gate !== undefined) {
      const check = settings.gate.screen({ scope: { protocol: OMEGA_MEMORY_SCOPE_REF_PROTOCOL, scope, id: scopeId }, content: { text: content } });
      if (check.blocked) throw new MemoryWriteBlockedError(check.blockedBy);
      if ((check.content.text ?? content) !== content) {
        throw new TypeError("A LangGraph store value could not be stored without the write gate rewriting its JSON text.");
      }
    }
    const tags = ["langgraph", ...namespace];
    const metadata = { langgraph: header, ...(screened.guard === undefined ? {} : { memoryGuard: screened.guard }) } as MemoryRecord["metadata"] & object;
    const matches = (record: MemoryRecord): boolean => {
      const stored = readItem(record);
      return stored !== undefined && stored.id === header.id && jsonEqual(stored.namespace, namespace) && stored.key === key && jsonEqual(stored.value, screened.value);
    };
    const updatable = memory as UpdatableStore;
    if (existing !== undefined && typeof updatable.update === "function") {
      const updated = await updatable.update(existing.record.id, { content, tags, metadata }, callerOptions);
      if (updated === undefined) throw new Error("The memory store did not update the LangGraph item.");
      if (!matches(updated)) {
        // Leave no unreadable item behind: put the earlier text back, then report what happened.
        let restored: MemoryRecord | undefined;
        try {
          restored = await updatable.update(existing.record.id, { content: existing.record.content, tags: existing.record.tags, metadata: existing.record.metadata }, callerOptions);
        } catch {
          restored = undefined;
        }
        if (restored === undefined || restored.content !== existing.record.content) {
          throw new Error(`The memory store did not keep the LangGraph item as screened, and the earlier value of record ${existing.record.id} could not be restored.`);
        }
        throw new Error("The memory store did not keep the LangGraph item as screened; the earlier value was restored.");
      }
      for (const copy of others) await remove(copy.record);
      return;
    }
    const saved = await memory.put({
      scope,
      kind: settings.kind,
      ...identity,
      content,
      tags,
      importance: settings.importance,
      metadata
    });
    if (!matches(saved)) {
      try {
        await remove(saved);
      } catch {
        throw new Error(`The memory store did not keep the LangGraph item as screened, and the new record ${saved.id} could not be removed.`);
      }
      throw new Error("The memory store did not keep the LangGraph item as screened; the new record was removed.");
    }
    // The new record is stored (and screened) first, so a refused write keeps the earlier value.
    for (const copy of all) await remove(copy.record);
  }

  function indexedText(stored: StoredItem): string | undefined {
    if (stored.index === false) return undefined;
    if (stored.index === undefined) return "";
    return stored.index.flatMap((path) => valueAtPath(stored.value, path).flatMap(textOf)).join("\n");
  }

  async function search(prefix: unknown, searchOptions: unknown): Promise<LangGraphSearchItem[]> {
    const path = validateNamespace(prefix, "A LangGraph search namespace prefix", true);
    const filter = own(searchOptions, "filter");
    if (filter !== undefined && !isPlainObject(filter)) throw new TypeError("A LangGraph search filter must be an object.");
    const limit = nonNegativeInteger(own(searchOptions, "limit"), "limit", DEFAULT_SEARCH_LIMIT);
    const offset = nonNegativeInteger(own(searchOptions, "offset"), "offset", 0);
    const query = own(searchOptions, "query");
    if (query !== undefined && query !== null && typeof query !== "string") throw new TypeError("A LangGraph search query must be a string.");
    const everything = await visible();
    const candidates = everything.filter((stored) =>
      pathMatches(stored.namespace, path, "start") && (filter === undefined || matchesFilter(stored.value, filter)));
    if (typeof query !== "string" || query.trim() === "") {
      candidates.sort((left, right) =>
        right.record.updatedAt < left.record.updatedAt ? -1 : right.record.updatedAt > left.record.updatedAt ? 1 : left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
      return candidates.slice(offset, offset + limit).map(toItem);
    }
    if (candidates.length === 0) return [];
    const byRecord = new Map(candidates.map((stored) => [stored.record.id, stored]));
    // The store filters by the adapter's "langgraph" tag, then its limit widens, stopping when offset+limit items are
    // collected or the store returns fewer hits than asked for (it is exhausted), so records of the same scope
    // that the adapter did not write cannot crowd the matching items out.
    const queryTokens = tokens(query);
    const wanted = offset + limit;
    const ranked: LangGraphSearchItem[] = [];
    let ask = Math.max(everything.length, wanted, 1);
    for (;;) {
      const hits = await memory.search({ text: query, scopes: [scope], tags: ["langgraph"], ...identity, limit: ask });
      ranked.length = 0;
      for (const hit of hits) {
        const stored = byRecord.get(hit.record.id);
        if (stored === undefined) continue;
        const text = indexedText(stored);
        if (text === undefined) continue;
        // An item with explicit index paths needs a shared word with them, unless the store's own embedder scored it:
        // a positive embedding signal is the semantic match, and without an embedder no hit carries one.
        const embeddingScore = hit.signals?.embeddingScore;
        const semantic = typeof embeddingScore === "number" && Number.isFinite(embeddingScore) && embeddingScore > 0;
        if (Array.isArray(stored.index) && !semantic && ![...tokens(text)].some((token) => queryTokens.has(token))) continue;
        ranked.push({ ...toItem(stored), score: hit.score });
      }
      if (ranked.length >= wanted || hits.length < ask) break;
      ask *= 2;
    }
    return ranked.slice(offset, offset + limit);
  }

  async function listNamespaces(listOptions: unknown): Promise<string[][]> {
    const conditions: Array<{ path: readonly string[]; from: "start" | "end" }> = [];
    for (const [name, from] of [["prefix", "start"], ["suffix", "end"]] as const) {
      const given = own(listOptions, name);
      if (given !== undefined) conditions.push({ path: validateNamespace(given, `A LangGraph namespace ${name}`, true), from });
    }
    return namespacesMatching(conditions, listOptions);
  }

  async function namespacesMatching(conditions: ReadonlyArray<{ path: readonly string[]; from: "start" | "end" }>, listOptions: unknown): Promise<string[][]> {
    const maxDepth = own(listOptions, "maxDepth");
    if (maxDepth !== undefined) nonNegativeInteger(maxDepth, "maxDepth", 0);
    const limit = nonNegativeInteger(own(listOptions, "limit"), "limit", DEFAULT_NAMESPACE_LIMIT);
    const offset = nonNegativeInteger(own(listOptions, "offset"), "offset", 0);
    const seen = new Map<string, string[]>();
    for (const stored of await visible()) {
      if (!conditions.every((condition) => pathMatches(stored.namespace, condition.path, condition.from))) continue;
      const namespace = typeof maxDepth === "number" ? stored.namespace.slice(0, maxDepth) : stored.namespace;
      seen.set(JSON.stringify(namespace), namespace);
    }
    return [...seen.values()].sort(compareNamespaces).slice(offset, offset + limit).map((namespace) => [...namespace]);
  }

  const store: LangGraphStoreLike = {
    get: (namespace, key) => serial(async () => {
      const path = validateNamespace(namespace, "A LangGraph namespace", false);
      const stored = await find(path, validateKey(key));
      return stored === undefined ? null : toItem(stored);
    }),
    put: (namespace, key, value, index) => serial(() => write(validateNamespace(namespace, "A LangGraph namespace", false), validateKey(key), value, index)),
    delete: (namespace, key) => serial(() => write(validateNamespace(namespace, "A LangGraph namespace", false), validateKey(key), null, undefined)),
    search: (namespacePrefix, searchOptions) => serial(() => search(namespacePrefix, searchOptions)),
    listNamespaces: (listOptions) => serial(() => listNamespaces(listOptions)),
    batch: (operations) => serial(async () => {
      const results: unknown[] = [];
      for (const operation of operations) {
        if (isPutOperation(operation)) {
          await write(validateNamespace(operation.namespace, "A LangGraph namespace", false), validateKey(operation.key), operation.value, operation.index ?? undefined);
          results.push(undefined);
        } else if (isSearchOperation(operation)) {
          results.push(await search(operation.namespacePrefix, operation));
        } else if (isGetOperation(operation)) {
          const stored = await find(validateNamespace(operation.namespace, "A LangGraph namespace", false), validateKey(operation.key));
          results.push(stored === undefined ? null : toItem(stored));
        } else {
          const given = own(operation, "matchConditions");
          if (given !== undefined && !Array.isArray(given)) throw new TypeError("matchConditions must be an array.");
          const conditions = (given as Array<unknown> | undefined ?? []).map((condition) => {
            const matchType = own(condition, "matchType");
            if (matchType !== "prefix" && matchType !== "suffix") throw new TypeError('A LangGraph match condition is "prefix" or "suffix".');
            return { path: validateNamespace(own(condition, "path"), "A LangGraph match path", true), from: matchType === "prefix" ? "start" as const : "end" as const };
          });
          results.push(await namespacesMatching(conditions, operation));
        }
      }
      return results;
    }),
    start: async () => undefined,
    stop: async () => undefined
  };
  return store;
}
