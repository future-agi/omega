// Test plumbing for the Milvus examples: an in-process stand-in for the Milvus RESTful v2 calls the
// store makes (list, create, index, load and load state; upsert, query and delete), written for
// these docs. Like Milvus, it answers HTTP 200 with a `code`, refuses to load a collection with no
// index, and refuses to query one that is not loaded. It evaluates only the filter shapes this store
// writes. It is not Milvus: the store's conformance suite runs against a real server by hand. Pages
// never show this file.

type Row = Record<string, unknown>;

interface Collection {
  indexed: boolean;
  loaded: boolean;
  readonly rows: Map<string, Row>;
}

export interface MilvusStandIn {
  readonly collections: Map<string, Collection>;
  /** Set to keep every collection in `LoadStateLoading`, as a slow server would. */
  neverLoads: boolean;
  handle(method: string, path: string, body: unknown): unknown;
}

function clauseMatches(row: Row, clause: string): boolean {
  const list = /^(\w+) in \[(.*)\]$/.exec(clause);
  if (list !== null) return (JSON.parse(`[${list[2]}]`) as unknown[]).includes(row[list[1]!]);
  const compare = /^(\w+) (>=|<|==) (.+)$/.exec(clause);
  if (compare === null) throw new Error(`stand-in cannot read filter clause: ${clause}`);
  const [, field, operator, raw] = compare as unknown as [string, string, string, string];
  const value = JSON.parse(raw) as unknown;
  const actual = row[field];
  if (operator === "==") return actual === value;
  return operator === ">=" ? Number(actual) >= Number(value) : Number(actual) < Number(value);
}

const ok = (data: unknown = {}) => ({ code: 0, data });

export function createMilvusStandIn(): MilvusStandIn {
  const collections = new Map<string, Collection>();
  const standIn: MilvusStandIn = {
    collections,
    neverLoads: false,
    handle(method, path, body) {
      if (method !== "POST" || !path.startsWith("/v2/vectordb/")) throw new Error(`404 Not Found: ${method} ${path}`);
      const route = path.slice("/v2/vectordb".length);
      const request = (body ?? {}) as Record<string, unknown>;
      const name = String(request.collectionName ?? "");
      const collection = collections.get(name);
      switch (route) {
        case "/collections/list":
          return ok([...collections.keys()]);
        case "/collections/create":
          collections.set(name, { indexed: false, loaded: false, rows: new Map() });
          return ok();
        case "/indexes/create":
          collection!.indexed = true;
          return ok();
        case "/collections/load":
          if (!collection!.indexed) return { code: 700, message: "index not found" };
          collection!.loaded = !standIn.neverLoads;
          return ok();
        case "/collections/get_load_state":
          return ok({ loadState: collection?.loaded ? "LoadStateLoaded" : standIn.neverLoads ? "LoadStateLoading" : "LoadStateNotLoad" });
        case "/entities/upsert":
          for (const row of request.data as Row[]) collection!.rows.set(String(row.id), { ...row });
          return ok({ upsertCount: (request.data as Row[]).length });
        case "/entities/query": {
          if (!collection?.loaded) return { code: 101, message: "collection not loaded" };
          const limit = Number(request.limit);
          if (limit > 16384) return { code: 65535, message: "invalid max query result window" };
          const clauses = String(request.filter).split(" and ");
          const fields = request.outputFields as string[];
          const rows = [...collection.rows.values()]
            .filter((row) => clauses.every((clause) => clauseMatches(row, clause)))
            .slice(0, limit)
            .map((row) => Object.fromEntries(fields.map((field) => [field, row[field]])));
          return ok(rows);
        }
        case "/entities/delete": {
          const clauses = String(request.filter).split(" and ");
          for (const [id, row] of collection!.rows) if (clauses.every((clause) => clauseMatches(row, clause))) collection!.rows.delete(id);
          return ok();
        }
        case "/collections/drop":
          collections.delete(name);
          return ok();
        default:
          throw new Error(`404 Not Found: ${method} ${path}`);
      }
    }
  };
  return standIn;
}
