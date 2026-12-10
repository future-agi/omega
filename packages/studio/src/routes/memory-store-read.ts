// Routes over a LangGraph bridge entry's Store, scoped to a run like GET memory (memory/bridge-store.ts): three reads, and
// item put and delete (omega dev only, below).

import type { JsonObject } from "@omega/core";
import { BRIDGE_ENTRY_KIND, isStoreItemRequest, isStoreNamespacesRequest, isStoreOpRequest, isStoreSearchRequest, type BridgeStoreOpRequest, type BridgeStoreOpResult } from "@omega/studio-adapter-bridge";
import {
  refuseProviderFileId, StudioProtocolError, type StudioRunStoreDeleteResult, type StudioRunStoreItem, type StudioRunStoreItems, type StudioRunStoreNamespaces, type StudioRunStorePutResult, type StudioStoreItem, type StudioStoreUnavailable
} from "@omega/studio-protocol";
import type { BridgeStoreApp, StudioBridgeStoreRead, StudioBridgeStoreReply } from "../memory/bridge-store.js";
import { readRunView } from "../threads/run-views.js";
import { drainRequest, parseJsonBody, readBody } from "../http/body.js";
import type { StudioRouteContext, StudioRoute, StudioServerState } from "./route.js";
import { runIdOf } from "./runs.js";

const NO_STORE: StudioStoreUnavailable = { available: false, reason: "This entry has no LangGraph Store to read here." };
// A LangGraph entry's Store belongs to the entry, across every thread and user: a run's owner check cannot scope it, so
// omega serve never reads it through a run (local omega dev keeps the read-only Store browser).
const SERVE_NO_STORE: StudioStoreUnavailable = { available: false, reason: "omega serve does not read a LangGraph entry's Store through a run." };
const REASONS: Readonly<Record<string, string>> = {
  unsupported: "Store unavailable: this graph does not use the bridge's Store (it brings its own store, or the bridge is older).",
  "too-large": "Store unavailable: the reply was larger than the bridge allows. Narrow the namespace or lower the limit.",
  invalid: "Store unavailable: the bridge did not accept this read, or answered something else.",
  failed: "Store unavailable: the bridge did not answer."
};
// Validation needs an entry name; the read itself always carries the loaded entry's own id.
const PROBE = "studio";

function own(value: object, key: string): unknown {
  const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/** The store reader of a loaded LangGraph bridge entry, or undefined for every other entry. */
export function bridgeStoreReader(state: StudioServerState, entryId: string | null): BridgeStoreApp["readBridgeStore"] {
  if (entryId === null) return undefined;
  const entry = state.entries.get(entryId);
  if (entry === undefined || entry.kind !== BRIDGE_ENTRY_KIND) return undefined;
  const fixture = entry.body?.fixture;
  const metadata = fixture === undefined ? undefined : own(fixture.workflow, "metadata");
  if (metadata === null || typeof metadata !== "object" || own(metadata, "bridgeFramework") !== "langgraph") return undefined;
  const app: unknown = own(fixture!, "app");
  const read = app !== null && typeof app === "object" ? own(app, "readBridgeStore") : undefined;
  return typeof read === "function" ? read as NonNullable<BridgeStoreApp["readBridgeStore"]> : undefined;
}

const invalid = (message: string) => new StudioProtocolError("invalid_request", message, 400);

function dotted(params: URLSearchParams, name: string, required: boolean): readonly string[] {
  const value = params.get(name);
  if (value === null) {
    if (required) throw invalid(`Give ${name} as dot-separated namespace parts.`);
    return [];
  }
  return value.split(".");
}

function whole(params: URLSearchParams, name: string, fallback: number): number {
  const value = params.get(name);
  if (value === null) return fallback;
  if (!/^(0|[1-9][0-9]{0,5})$/.test(value)) throw invalid(`${name} must be a whole number.`);
  return Number(value);
}

function filterOf(params: URLSearchParams): JsonObject | undefined {
  const value = params.get("filter");
  if (value === null) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(value) as unknown; } catch { throw invalid("filter must be a JSON object."); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid("filter must be a JSON object.");
  return parsed as JsonObject;
}

function unavailable(reply: StudioBridgeStoreReply): StudioStoreUnavailable {
  const status = own(reply, "status");
  // An ok without its own answer field (inherited, say) did answer, with something else.
  if (status === "ok") return INVALID;
  return { available: false, reason: (typeof status === "string" && Object.hasOwn(REASONS, status) ? REASONS[status] : undefined) ?? REASONS.failed! };
}

function itemOf(value: object): StudioStoreItem {
  return { namespace: [...own(value, "namespace") as readonly string[]], key: own(value, "key") as string, value: own(value, "value") as JsonObject };
}

const INVALID: StudioStoreUnavailable = { available: false, reason: REASONS.invalid! };
/** A full page may have a next one (the bridge reports no total, as the native Store does): name where it begins. */
const nextOf = (count: number, limit: number, offset: number): { readonly nextOffset?: number } =>
  count === limit && offset + limit <= 10000 ? { nextOffset: offset + limit } : {};
function namespacesOf(value: unknown, limit: number, offset: number): StudioRunStoreNamespaces {
  return Array.isArray(value) && value.every(strings)
    ? { available: true, namespaces: value.map((namespace) => [...namespace]), ...nextOf(value.length, limit, offset) } : INVALID;
}
function itemsOf(value: unknown, limit: number, offset: number): StudioRunStoreItems {
  return Array.isArray(value) && value.every(validItem) ? { available: true, items: value.map(itemOf), ...nextOf(value.length, limit, offset) } : INVALID;
}
function itemReply(value: unknown): StudioRunStoreItem { return validItem(value) ? { available: true, item: itemOf(value) } : INVALID; }

/** Run lookup first (404), then omega serve (unavailable), then bounds (400, before any child call), then the entry gate. */
async function readStore(context: StudioRouteContext, read: (params: URLSearchParams) => StudioBridgeStoreRead): Promise<StudioBridgeStoreReply | StudioStoreUnavailable> {
  const run = await readRunView(context.state, runIdOf(context));
  if (context.state.identity.mode === "serve") return SERVE_NO_STORE;
  const request = read(context.url.searchParams);
  const reader = bridgeStoreReader(context.state, run.entryId);
  if (reader === undefined) return NO_STORE;
  try {
    const reply: unknown = await reader(request);
    // A worker reply is never a Studio answer: one carrying its own `available`, or without its own string status
    // (inherited, an accessor, an empty object, an array), is malformed, not passed through.
    return reply !== null && typeof reply === "object" && !Object.hasOwn(reply, "available") && typeof own(reply, "status") === "string"
      ? reply as StudioBridgeStoreReply : { status: "invalid" };
  } catch { return { status: "failed" }; }
}

const strings = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every((part) => typeof part === "string");
const objectLike = (value: unknown): value is object => value !== null && typeof value === "object" && !Array.isArray(value);
/** One item as the worker sent it: a string-array namespace, a string key and an object value. */
function validItem(value: unknown): value is object {
  return objectLike(value) && strings(own(value, "namespace")) && typeof own(value, "key") === "string" && objectLike(own(value, "value"));
}

// Only the answers this module makes itself count as unavailable; anything the worker sent is checked as a reply.
const OWN_ANSWERS: ReadonlySet<unknown> = new Set<unknown>([NO_STORE, SERVE_NO_STORE, INVALID]);
const isUnavailable = (value: StudioBridgeStoreReply | StudioStoreUnavailable): value is StudioStoreUnavailable => OWN_ANSWERS.has(value);

export const memoryStoreReadRoutes: readonly StudioRoute[] = [{
  method: "GET", path: "/studio/v1/runs/{runId}/memory/store/namespaces", group: "api", operationId: "listRunStoreNamespaces",
  handle: async (context) => {
    let page = { limit: 100, offset: 0 };
    const reply = await readStore(context, (params) => {
      const suffix = params.get("suffix") === null ? undefined : dotted(params, "suffix", false);
      const depth = params.get("maxDepth") === null ? undefined : whole(params, "maxDepth", 0);
      const read = { kind: "namespaces" as const, prefix: dotted(params, "prefix", false), ...(suffix === undefined ? {} : { suffix }),
        ...(depth === undefined ? {} : { maxDepth: depth }), limit: whole(params, "limit", 100), offset: whole(params, "offset", 0) };
      const { kind: _kind, ...request } = read;
      if (!isStoreNamespacesRequest({ entryId: PROBE, ...request })) {
        throw invalid("Give prefix and suffix as up to 16 dot-separated parts of 1–128 characters, maxDepth 1–16, limit 1–100 and offset 0–10000.");
      }
      page = { limit: read.limit, offset: read.offset };
      return read;
    });
    const body: StudioRunStoreNamespaces = isUnavailable(reply) ? reply
      : own(reply, "status") === "ok" && Object.hasOwn(reply, "namespaces")
        ? namespacesOf(own(reply, "namespaces"), page.limit, page.offset) : unavailable(reply);
    context.reply.json(200, body);
  }
}, {
  method: "GET", path: "/studio/v1/runs/{runId}/memory/store/items", group: "api", operationId: "searchRunStore",
  handle: async (context) => {
    let page = { limit: 20, offset: 0 };
    const reply = await readStore(context, (params) => {
      const filter = filterOf(params);
      const read = { kind: "search" as const, namespacePrefix: dotted(params, "namespace", false), ...(filter === undefined ? {} : { filter }),
        limit: whole(params, "limit", 20), offset: whole(params, "offset", 0) };
      const { kind: _kind, ...request } = read;
      if (!isStoreSearchRequest({ entryId: PROBE, ...request })) {
        throw invalid("Give namespace as up to 16 dot-separated parts of 1–128 characters, a JSON object filter of at most 64 KiB, limit 1–100 and offset 0–10000.");
      }
      page = { limit: read.limit, offset: read.offset };
      return read;
    });
    const body: StudioRunStoreItems = isUnavailable(reply) ? reply
      : own(reply, "status") === "ok" && Object.hasOwn(reply, "items")
        ? itemsOf(own(reply, "items"), page.limit, page.offset) : unavailable(reply);
    context.reply.json(200, body);
  }
}, {
  method: "GET", path: "/studio/v1/runs/{runId}/memory/store/item", group: "api", operationId: "getRunStoreItem",
  handle: async (context) => {
    const reply = await readStore(context, (params) => {
      const key = params.get("key");
      if (key === null) throw invalid("Give the item key.");
      const read = { kind: "item" as const, namespace: dotted(params, "namespace", true), key };
      if (!isStoreItemRequest({ entryId: PROBE, namespace: read.namespace, key })) {
        throw invalid("Give namespace as 1–16 dot-separated parts of 1–128 characters and a key of at most 1024 characters.");
      }
      return read;
    });
    const status = isUnavailable(reply) ? undefined : own(reply, "status");
    const body: StudioRunStoreItem = isUnavailable(reply) ? reply
      : status === "not-found" ? { available: true, item: null }
        : status === "ok" && Object.hasOwn(reply, "item") ? itemReply(own(reply, "item")) : unavailable(reply);
    context.reply.json(200, body);
  }
}];

// Writes (omega dev only). The entry is always the run's own; the child's refusal codes become fixed text that names no value,
// namespace, key or address (fi-security S4). omega serve refuses with one fixed 403 before any body is read or child is called.
const SERVE_NO_WRITE = "omega serve does not change a LangGraph entry's Store through a run; edit it in omega dev.";
// The child answers a full Store and an oversized value alike with 413, which the bridge client reports as "too-large".
const WRITE_REASONS: Readonly<Record<string, string>> = {
  store_ttl_unconfigured: "Store unavailable: this entry's Store does not take an expiry."
};
const WRITE_TOO_LARGE = "Store unavailable: the Store is full or the value is too large. Delete items or shorten the value.";
const PUT_FIELDS: readonly string[] = ["namespace", "key", "value", "ttl"];

type StoreOp = (request: BridgeStoreOpRequest) => Promise<BridgeStoreOpResult>;
function bridgeStoreOp(state: StudioServerState, entryId: string | null): StoreOp | undefined {
  if (bridgeStoreReader(state, entryId) === undefined) return undefined; // The same LangGraph bridge entry gate as the reads.
  const app: unknown = own(state.entries.get(entryId!)!.body!.fixture!, "app");
  const op = app !== null && typeof app === "object" ? own(app, "bridgeStore") : undefined;
  return typeof op === "function" ? op as StoreOp : undefined;
}

function writeUnavailable(result: unknown): StudioStoreUnavailable {
  const status = result !== null && typeof result === "object" ? own(result, "status") : undefined;
  const code = status === "refused" ? own(result as object, "code") : undefined;
  if (typeof code === "string" && Object.hasOwn(WRITE_REASONS, code)) return { available: false, reason: WRITE_REASONS[code]! };
  if (status === "too-large") return { available: false, reason: WRITE_TOO_LARGE };
  return { available: false, reason: (typeof status === "string" && Object.hasOwn(REASONS, status) ? REASONS[status] : undefined) ?? REASONS.failed! };
}

async function writeStore(context: StudioRouteContext, read: () => Promise<BridgeStoreOpRequest>): Promise<{ readonly kind: "own"; readonly body: StudioStoreUnavailable } | { readonly kind: "result"; readonly result: unknown }> {
  const run = await readRunView(context.state, runIdOf(context));
  if (context.state.identity.mode === "serve") {
    await drainRequest(context.req);
    throw new StudioProtocolError("invalid_request", SERVE_NO_WRITE, 403);
  }
  const wanted = await read();
  const op = bridgeStoreOp(context.state, run.entryId);
  if (op === undefined) return { kind: "own", body: NO_STORE };
  try {
    const result: unknown = await op(wanted);
    return { kind: "result", result };
  } catch { return { kind: "result", result: { status: "failed" } }; }
}

function storedItem(result: unknown, namespace: readonly string[], key: string): StudioStoreItem | undefined {
  if (result === null || typeof result !== "object" || own(result, "status") !== "ok") return undefined;
  const reply = own(result, "reply");
  const item = reply !== null && typeof reply === "object" && own(reply, "op") === "put" ? own(reply, "item") : undefined;
  if (item === null || typeof item !== "object" || !validItem(item)) return undefined;
  const stored = itemOf(item);
  return stored.key === key && stored.namespace.length === namespace.length && stored.namespace.every((part, index) => part === namespace[index]) ? stored : undefined;
}

export const memoryStoreWriteRoutes: readonly StudioRoute[] = [{
  method: "PUT", path: "/studio/v1/runs/{runId}/memory/store/item", group: "api", operationId: "putRunStoreItem",
  handle: async (context) => {
    let put: { readonly namespace: readonly string[]; readonly key: string } | undefined;
    const outcome = await writeStore(context, async () => {
      const body = parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
      refuseProviderFileId(body);
      const shape = "Give namespace (1–16 labels of 1–128 characters, no dots), a key of 1–1024 characters, a JSON object value and an optional ttl in minutes.";
      if (body === null || typeof body !== "object" || Array.isArray(body) || Reflect.ownKeys(body).some((name) => typeof name !== "string" || !PUT_FIELDS.includes(name))) throw invalid(shape);
      const ttl = Object.hasOwn(body, "ttl") ? (body as { ttl: unknown }).ttl : undefined;
      if (ttl !== undefined && ttl !== null && (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0)) throw invalid(shape);
      const request = { op: "put" as const, ...(body as { namespace: readonly string[]; key: string; value: JsonObject }), ...(ttl === undefined ? {} : { ttl }) };
      if (!Object.hasOwn(body, "namespace") || !Object.hasOwn(body, "key") || !Object.hasOwn(body, "value")
        || (request.namespace as unknown) === null || !isStoreOpRequest({ ...request, entryId: PROBE }) || !labelsOk(request.namespace, 1)) throw invalid(shape);
      put = { namespace: request.namespace, key: request.key };
      return request;
    });
    const body: StudioRunStorePutResult = outcome.kind === "own" ? outcome.body : (() => {
      const item = put === undefined ? undefined : storedItem(outcome.result, put.namespace, put.key);
      return item === undefined ? (own(outcome.result as object, "status") === "ok" ? INVALID : writeUnavailable(outcome.result)) : { available: true as const, item };
    })();
    context.reply.json(200, body);
  }
}, {
  method: "DELETE", path: "/studio/v1/runs/{runId}/memory/store/item", group: "api", operationId: "deleteRunStoreItem",
  handle: async (context) => {
    const outcome = await writeStore(context, async () => {
      await drainRequest(context.req);
      const key = context.url.searchParams.get("key");
      if (key === null) throw invalid("Give the item key.");
      const namespace = dotted(context.url.searchParams, "namespace", true);
      if (!labelsOk(namespace, 1) || !isStoreOpRequest({ op: "delete", entryId: PROBE, namespace, key })) {
        throw invalid("Give namespace as 1–16 dot-separated parts of 1–128 characters and a key of at most 1024 characters.");
      }
      return { op: "delete" as const, namespace, key };
    });
    const deleted = outcome.kind === "result" && own(outcome.result as object, "status") === "ok"
      ? (() => { const reply = own(outcome.result as object, "reply"); return reply !== null && typeof reply === "object" && own(reply, "op") === "delete" && typeof own(reply, "deleted") === "boolean" ? own(reply, "deleted") as boolean : undefined; })() : undefined;
    const body: StudioRunStoreDeleteResult = outcome.kind === "own" ? outcome.body
      : deleted !== undefined ? { available: true, deleted }
        : own(outcome.result as object, "status") === "ok" ? INVALID : writeUnavailable(outcome.result);
    context.reply.json(200, body);
  }
}];

/** The child's label rules: 1–128 printable characters, no ".", no "*" (a write names one exact namespace). */
function labelsOk(value: readonly string[], least: number): boolean {
  return Array.isArray(value) && value.length >= least && value.length <= 16 && value.every((part) => typeof part === "string" && part.length >= 1
    && part.length <= 128 && !part.includes(".") && part !== "*" && !/\p{C}/u.test(part));
}
