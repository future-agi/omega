import path from "node:path";
import {
  type MemoryDeleteOptions,
  type MemoryKind,
  type MemoryListOptions,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScope,
  type MemorySearchResult,
  type MemoryStore,
  type MemoryStoreMutationOptions,
} from "@omega/core";
import { resolveDefaultEmbedder } from "../model-resolver.js";
import { CHAT_MEMORY_STORE_OPTIONS, createChatMemoryStore } from "./chat-memory-policy.js";
import type { ChatMemoryBackendConfig, ChatMemoryConfig } from "./config.js";
import { memoryFileProblem, memoryFileRefusal } from "../memory-file-problem.js";

const DEFAULT_KIND: MemoryKind = "working";
const CONNECTOR_METHODS = [
  "describe",
  "createBlock",
  "updateBlock",
  "listBlocks",
  "attachBlock",
  "detachBlock",
  "createLink",
  "deleteLink",
  "listLinks",
  "listOperations",
  "project",
  "snapshot",
  "exportSnapshot",
  "restoreSnapshot",
] as const;

export interface ChatMemoryBackendStatus {
  readonly type: "file";
  readonly path: string;
  readonly scopes: readonly (MemoryScope | "*")[];
  readonly kinds: readonly (MemoryKind | "*")[];
  readonly embedder: string;
}

export interface ChatMemoryBackendReporter {
  getBackendStatuses(): readonly ChatMemoryBackendStatus[];
}

export function chatMemoryBackendStatuses(memory: MemoryStore): readonly ChatMemoryBackendStatus[] {
  const reporter = memory as Partial<ChatMemoryBackendReporter>;
  return typeof reporter.getBackendStatuses === "function" ? reporter.getBackendStatuses() : [];
}

/** One store that takes part in a chat's memory. `path` is absent for a memory that is one store: the caller knows its file. */
export interface ChatMemoryFile {
  readonly store: MemoryStore;
  readonly path?: string;
}

/** The stores behind `memory`: each routed file with the default one, or `memory` itself. */
export function chatMemoryFiles(memory: MemoryStore): readonly ChatMemoryFile[] {
  const routed = memory as { readonly getMemoryFiles?: () => readonly ChatMemoryFile[] };
  return typeof routed.getMemoryFiles === "function"
    ? routed.getMemoryFiles()
    : [{ store: memory }];
}

interface RoutedBackend {
  readonly store: MemoryStore;
  readonly route?: ChatMemoryBackendConfig;
  readonly status: ChatMemoryBackendStatus;
}

export interface CreateRoutedChatMemoryStoreOptions {
  readonly defaultPath: string;
  readonly workspaceRoot: string;
  readonly config?: { readonly backends?: readonly ChatMemoryBackendConfig[] };
  readonly env: NodeJS.ProcessEnv;
  readonly notice?: (line: string) => void;
  /** A clear-text file is read in a folder that is not trusted too (chat-memory-policy.ts). */
  readonly readBeforeTrust?: boolean;
  /** The person gave the default file with `--memory-store` (chat-memory-policy.ts). */
  readonly named?: boolean;
}

/** Every file a chat's memory uses: the default one, then each routed one. */
export function chatMemoryPaths(
  defaultPath: string,
  workspaceRoot: string,
  config: ChatMemoryConfig | undefined,
): readonly string[] {
  return [
    ...new Set([
      defaultPath,
      ...(config?.backends ?? []).map((route) => path.resolve(workspaceRoot, route.path)),
    ]),
  ];
}

/**
 * Keeps the existing file store as the catch-all backend and adds narrowly scoped file backends.
 * Routes are selected by the most specific matching scope/kind rule; the default store remains in
 * every read so records written before routing stay visible. A failed route is observable and its
 * reads fall back to the healthy stores instead of taking down a chat turn.
 */
export class RoutedChatMemoryStore implements MemoryStore, ChatMemoryBackendReporter {
  readonly perSearchSelector = true as const;
  readonly selectionPickLimit = true as const;
  private readonly backends: readonly RoutedBackend[];
  private readonly warned = new Set<string>();

  constructor(
    defaultStore: MemoryStore,
    routes: readonly RoutedBackend[],
    private readonly notice?: (line: string) => void,
  ) {
    this.backends =
      routes.length === 0
        ? [
            {
              store: defaultStore,
              status: {
                type: "file",
                path: "",
                scopes: ["*"],
                kinds: ["*"],
                embedder: "ambient (process default)",
              },
            },
          ]
        : routes;
    // Blocks, links, snapshots, and the audit log are still anchored to the existing catch-all
    // store. Preserve those optional connector capabilities so enabling record routes does not
    // make existing `/memory` and memory-block behavior disappear.
    const target = defaultStore as unknown as Record<string, unknown>;
    for (const methodName of CONNECTOR_METHODS) {
      const method = target[methodName];
      if (typeof method !== "function") continue;
      Object.defineProperty(this, methodName, {
        value: (...args: readonly unknown[]) => method.apply(defaultStore, args),
        enumerable: false,
        // A wrapping Proxy (provenance stamping) returns its own bound method; a non-configurable,
        // read-only property would make that a TypeError on every access.
        writable: true,
        configurable: true,
      });
    }
  }

  /** Why one of the files cannot be used now: an answer made without it would not be the whole one. */
  fileRefusal(use: "read" | "write"): Error | undefined {
    for (const { store } of this.backends) {
      const refusal = memoryFileRefusal(store, use);
      if (refusal !== undefined) return refusal;
    }
    return undefined;
  }

  getBackendStatuses(): readonly ChatMemoryBackendStatus[] {
    return this.backends.map(({ status }) => status);
  }

  async put(
    record: Parameters<MemoryStore["put"]>[0],
    opts?: MemoryStoreMutationOptions,
  ): ReturnType<MemoryStore["put"]> {
    const target = this.selectBackend(record.scope, record.kind);
    try {
      return await target.store.put(record, opts);
    } catch (error) {
      if (target === this.backends[0]) throw error;
      this.warn(target, "write", error);
      return this.backends[0]!.store.put(record, opts);
    }
  }

  async search(
    query: MemoryQuery,
    selection?: { readonly selector?: unknown; readonly pickLimit?: number },
  ): Promise<MemorySearchResult[]> {
    const candidates = this.backends.filter(
      ({ route }) => route === undefined || routeMayServeQuery(route, query),
    );
    const responses = await Promise.all(
      candidates.map(async (backend) => {
        try {
          return await backend.store.search(
            queryForBackend(backend.route, query),
            selection as Parameters<MemoryStore["search"]>[1],
          );
        } catch (error) {
          if (backend === this.backends[0] && memoryFileProblem(error) !== undefined) throw error;
          this.warn(backend, "search", error);
          return [];
        }
      }),
    );
    const byId = new Map<string, MemorySearchResult>();
    for (const results of responses) {
      for (const result of results) {
        const previous = byId.get(result.record.id);
        if (previous === undefined || result.score > previous.score)
          byId.set(result.record.id, result);
      }
    }
    const merged = [...byId.values()].sort((left, right) => right.score - left.score);
    return query.limit === undefined ? merged : merged.slice(0, query.limit);
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    const candidates = this.backends.filter(
      ({ route }) =>
        route === undefined ||
        scope === undefined ||
        route.scopes === undefined ||
        route.scopes.includes(scope),
    );
    const responses = await Promise.all(
      candidates.map(async (backend) => {
        try {
          const records = await backend.store.list(scope, options);
          return backend.route === undefined
            ? records
            : records.filter((record) =>
                routeMatchesRecord(backend.route!, record.scope, record.kind ?? DEFAULT_KIND),
              );
        } catch (error) {
          if (backend === this.backends[0] && memoryFileProblem(error) !== undefined) throw error;
          this.warn(backend, "list", error);
          return [];
        }
      }),
    );
    const byId = new Map<string, MemoryRecord>();
    for (const records of responses) {
      for (const record of records) byId.set(record.id, record);
    }
    return [...byId.values()];
  }

  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    let refused: unknown;
    const results = await Promise.all(
      this.backends.map(async (backend) => {
        try {
          return await backend.store.delete(id, opts);
        } catch (error) {
          // A file that is only read refuses every delete: that matters when it holds this record, or cannot say.
          const holds = async (): Promise<boolean> =>
            (await backend.store.list(undefined, { allTenants: true })).some(
              (record) => record.id === id,
            );
          if (memoryFileProblem(error) === undefined) this.warn(backend, "delete", error);
          else if (await holds().catch(() => true)) refused = error;
          return false;
        }
      }),
    );
    if (refused !== undefined) throw refused;
    return results.some(Boolean);
  }

  /** Every file by itself, for a caller that must know what each of them holds: `list` leaves out one that cannot be read. */
  getMemoryFiles(): readonly ChatMemoryFile[] {
    return this.backends.map(({ store, status }) => ({ store, path: status.path }));
  }

  private selectBackend(scope: MemoryScope, kind: MemoryKind | undefined): RoutedBackend {
    const effectiveKind = kind ?? DEFAULT_KIND;
    let selected = this.backends[0]!;
    let selectedSpecificity = -1;
    for (const backend of this.backends.slice(1)) {
      const route = backend.route;
      if (route === undefined || !routeMatchesRecord(route, scope, effectiveKind)) continue;
      const specificity =
        (route.scopes === undefined ? 0 : 1) + (route.kinds === undefined ? 0 : 1);
      if (specificity > selectedSpecificity) {
        selected = backend;
        selectedSpecificity = specificity;
      }
    }
    return selected;
  }

  private warn(backend: RoutedBackend, operation: string, error: unknown): void {
    const key = `${operation}:${backend.status.path}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    const detail = error instanceof Error ? error.message : String(error);
    try {
      this.notice?.(
        `omega: memory ${operation} backend ${backend.status.path} failed (${detail}); using the remaining backends.\n`,
      );
    } catch {
      // A closed stderr must never make memory take down a chat turn.
    }
  }
}

export function createRoutedChatMemoryStore(
  options: CreateRoutedChatMemoryStoreOptions,
): MemoryStore {
  const defaultStore = createChatMemoryStore(
    options.defaultPath,
    options.env,
    options.readBeforeTrust,
    options.named,
  );
  const configured = options.config?.backends ?? [];
  if (configured.length === 0) return defaultStore;

  const backends: RoutedBackend[] = [
    {
      store: defaultStore,
      status: {
        type: "file",
        path: options.defaultPath,
        scopes: ["*"],
        kinds: ["*"],
        embedder: "ambient (process default)",
      },
    },
  ];
  for (const route of configured) {
    const storePath = path.resolve(options.workspaceRoot, route.path);
    const embedder = resolveBackendEmbedder(route.embedder, options.env, options.notice);
    const store = createChatMemoryStore(storePath, options.env, options.readBeforeTrust, false, {
      ...CHAT_MEMORY_STORE_OPTIONS,
      ...(embedder.request !== undefined ? { embedder: embedder.request } : {}),
    });
    backends.push({
      store,
      route,
      status: {
        type: "file",
        path: storePath,
        scopes: route.scopes ?? ["*"],
        kinds: route.kinds ?? ["*"],
        embedder: embedder.label,
      },
    });
  }
  return new RoutedChatMemoryStore(defaultStore, backends, options.notice);
}

function routeMatchesRecord(
  route: ChatMemoryBackendConfig,
  scope: MemoryScope,
  kind: MemoryKind,
): boolean {
  return (
    (route.scopes === undefined || route.scopes.includes(scope)) &&
    (route.kinds === undefined || route.kinds.includes(kind))
  );
}

function routeMayServeQuery(route: ChatMemoryBackendConfig, query: MemoryQuery): boolean {
  const scopeMatches =
    route.scopes === undefined || query.scopes.some((scope) => route.scopes!.includes(scope));
  const kindMatches =
    route.kinds === undefined ||
    query.kinds === undefined ||
    query.kinds.length === 0 ||
    query.kinds.some((kind) => route.kinds!.includes(kind));
  return scopeMatches && kindMatches;
}

function queryForBackend(
  route: ChatMemoryBackendConfig | undefined,
  query: MemoryQuery,
): MemoryQuery {
  if (route === undefined) return query;
  const scopes =
    route.scopes === undefined
      ? query.scopes
      : query.scopes.filter((scope) => route.scopes!.includes(scope));
  const kinds =
    route.kinds === undefined
      ? query.kinds
      : query.kinds === undefined || query.kinds.length === 0
        ? [...route.kinds]
        : query.kinds.filter((kind) => route.kinds!.includes(kind));
  return {
    ...query,
    scopes,
    ...(kinds !== undefined ? { kinds } : {}),
  };
}

function resolveBackendEmbedder(
  configured: string | undefined,
  env: NodeJS.ProcessEnv,
  notice: ((line: string) => void) | undefined,
): {
  readonly request: ReturnType<typeof resolveDefaultEmbedder> | null | undefined;
  readonly label: string;
} {
  const name = configured?.trim();
  if (name === undefined) return { request: undefined, label: "ambient (process default)" };
  if (name.toLowerCase() === "lexical") return { request: null, label: "lexical (disabled)" };
  const embedder = resolveDefaultEmbedder({
    env: { ...env, OMEGA_SEMANTIC_RECALL: "1", OMEGA_EMBEDDER: name },
  });
  if (embedder === undefined) {
    try {
      notice?.(
        `omega: memory backend embedder ${name} is unavailable; using lexical recall for that backend.\n`,
      );
    } catch {
      // A closed stderr must not break chat startup.
    }
    return { request: null, label: `${name} (unavailable; lexical fallback)` };
  }
  return { request: embedder, label: embedder.id ?? "configured embedder" };
}
