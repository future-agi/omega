// Test plumbing for the Chroma examples: an in-process stand-in for the Chroma v2 REST endpoints the
// store calls (get-or-create a collection, then upsert, get, delete and query rows), written for
// these docs. It is not Chroma: the store's conformance suite runs against a real server by hand.
// Pages never show this file.

interface Row {
  readonly embedding: number[];
  readonly document: string;
  readonly metadata: Record<string, unknown>;
}

interface Collection {
  readonly id: string;
  readonly name: string;
  readonly configuration: unknown;
  readonly rows: Map<string, Row>;
}

export interface ChromaStandIn {
  /** Collections by `tenant/database/name`. */
  readonly collections: Map<string, Collection>;
  handle(method: string, path: string, body: unknown): unknown;
}

function cosineDistance(a: readonly number[], b: readonly number[]): number {
  const dot = a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);
  const norm = (v: readonly number[]) => Math.sqrt(v.reduce((sum, value) => sum + value * value, 0));
  return 1 - dot / (norm(a) * norm(b) || 1);
}

export function createChromaStandIn(): ChromaStandIn {
  const collections = new Map<string, Collection>();
  const byId = (id: string): Collection => {
    const found = [...collections.values()].find((collection) => collection.id === id);
    if (found === undefined) throw new Error(`404 Collection ${id} does not exist.`);
    return found;
  };
  const selected = (collection: Collection, request: { ids?: string[]; where?: Record<string, unknown> }) =>
    [...collection.rows.entries()].filter(
      ([id, row]) =>
        (request.ids === undefined || request.ids.includes(id)) &&
        Object.entries(request.where ?? {}).every(([key, value]) => row.metadata[key] === value)
    );
  return {
    collections,
    handle(method, path, body) {
      const m = /^\/api\/v2\/tenants\/([^/]+)\/databases\/([^/]+)\/collections(?:\/([^/]+)\/(\w+))?$/.exec(path);
      if (method !== "POST" || m === null) throw new Error(`404 Not Found: ${method} ${path}`);
      const [, tenant, database, id, action] = m as unknown as [string, string, string, string | undefined, string | undefined];
      const request = (body ?? {}) as Record<string, unknown>;
      if (id === undefined) {
        const key = `${tenant}/${database}/${String(request.name)}`;
        if (!collections.has(key)) {
          collections.set(key, { id: `c${collections.size + 1}-${String(request.name)}`, name: String(request.name), configuration: request.configuration, rows: new Map() });
        }
        const collection = collections.get(key)!;
        return { id: collection.id, name: collection.name, configuration_json: collection.configuration };
      }
      const collection = byId(id);
      const include = (request.include as string[] | undefined) ?? [];
      if (action === "upsert") {
        const ids = request.ids as string[];
        ids.forEach((rowId, i) => {
          collection.rows.set(rowId, {
            embedding: (request.embeddings as number[][])[i]!,
            document: (request.documents as string[])[i]!,
            metadata: (request.metadatas as Record<string, unknown>[])[i]!
          });
        });
        return {};
      }
      if (action === "get") {
        const offset = Number(request.offset ?? 0);
        const limit = Number(request.limit ?? Number.MAX_SAFE_INTEGER);
        const rows = selected(collection, request as { ids?: string[]; where?: Record<string, unknown> }).slice(offset, offset + limit);
        return {
          ids: rows.map(([rowId]) => rowId),
          documents: include.includes("documents") ? rows.map(([, row]) => row.document) : null,
          metadatas: include.includes("metadatas") ? rows.map(([, row]) => row.metadata) : null
        };
      }
      if (action === "delete") {
        for (const rowId of request.ids as string[]) collection.rows.delete(rowId);
        return {};
      }
      if (action === "query") {
        const [queryEmbedding] = request.query_embeddings as number[][];
        const ranked = selected(collection, request as { ids?: string[]; where?: Record<string, unknown> })
          .map(([rowId, row]) => ({ rowId, row, distance: cosineDistance(queryEmbedding!, row.embedding) }))
          .sort((a, b) => a.distance - b.distance)
          .slice(0, Number(request.n_results ?? 10));
        return {
          ids: [ranked.map((entry) => entry.rowId)],
          documents: include.includes("documents") ? [ranked.map((entry) => entry.row.document)] : null,
          distances: [ranked.map((entry) => entry.distance)]
        };
      }
      throw new Error(`404 Not Found: ${method} ${path}`);
    }
  };
}
