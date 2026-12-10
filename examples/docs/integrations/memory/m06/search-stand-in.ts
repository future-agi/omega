// Test plumbing, not shown on any page: a stand-in Elasticsearch or OpenSearch server on a loopback
// port. It serves the REST subset ElasticMemoryStore and OpenSearchMemoryStore use (root info,
// index creation, _bulk in ndjson, _search with term/terms filters, sort, search_after and knn,
// document delete, _delete_by_query), checks credentials when given some, and records requests.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

type Doc = Record<string, unknown>;
interface Index {
  readonly mappings: Doc;
  readonly docs: Map<string, Doc>;
}

export interface SearchStandIn {
  readonly url: string;
  readonly requests: { method: string; path: string; body: unknown; headers: Record<string, unknown> }[];
  readonly indices: Map<string, Index>;
  close(): Promise<void>;
}

export interface SearchStandInOptions {
  /** `opensearch` answers `GET /` the way OpenSearch does; omitted, the way Elasticsearch does. */
  readonly distribution?: "opensearch";
  readonly version?: string;
  /** Accept only this Authorization header value. */
  readonly authorization?: string;
}

function matches(doc: Doc, query: unknown): boolean {
  if (query === undefined) return true;
  const clause = query as Doc;
  if (clause.term !== undefined) {
    return Object.entries(clause.term as Doc).every(([field, value]) => doc[field] === value);
  }
  if (clause.terms !== undefined) {
    return Object.entries(clause.terms as Doc).every(([field, values]) => (values as unknown[]).includes(doc[field]));
  }
  if (clause.bool !== undefined) {
    return ((clause.bool as Doc).filter as unknown[]).every((part) => matches(doc, part));
  }
  return false;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  a.forEach((value, i) => {
    dot += value * (b[i] ?? 0);
    na += value * value;
    nb += (b[i] ?? 0) ** 2;
  });
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

export async function startSearchStandIn(options: SearchStandInOptions = {}): Promise<SearchStandIn> {
  const requests: SearchStandIn["requests"] = [];
  const indices = new Map<string, Index>();
  const index = (name: string) => {
    if (!indices.has(name)) indices.set(name, { mappings: {}, docs: new Map() });
    return indices.get(name)!;
  };

  const handle = (req: IncomingMessage, raw: string): [number, unknown] => {
    const url = new URL(req.url ?? "/", "http://stand-in");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const body = raw === "" || url.pathname.endsWith("/_bulk") ? raw : JSON.parse(raw);
    const authorization = req.headers.authorization;
    requests.push({ method: req.method ?? "GET", path: url.pathname, body, headers: { ...req.headers } });
    if (options.authorization !== undefined && authorization !== options.authorization) {
      return [401, { error: { type: "security_exception", reason: "missing authentication credentials" } }];
    }
    const [name = "", action, id] = parts;
    if (req.method === "GET" && parts.length === 0) {
      const version = options.distribution === "opensearch"
        ? { distribution: "opensearch", number: options.version ?? "2.19.0" }
        : { number: options.version ?? "8.15.3", build_flavor: "default" };
      return [200, { name: "stand-in", version }];
    }
    if (req.method === "PUT" && action === undefined) {
      if (indices.has(name)) return [400, { error: { type: "resource_already_exists_exception" } }];
      indices.set(name, { mappings: (body as Doc).mappings as Doc, docs: new Map() });
      return [200, { acknowledged: true }];
    }
    if (action === "_bulk") {
      if (req.headers["content-type"] !== "application/x-ndjson") return [406, { error: "ndjson only" }];
      const lines = String(body).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Doc);
      const items = [];
      for (let i = 0; i + 1 < lines.length; i += 2) {
        const docId = String(((lines[i]!.index as Doc)._id));
        index(name).docs.set(docId, lines[i + 1]!);
        items.push({ index: { _id: docId, result: "created" } });
      }
      return [200, { errors: false, items }];
    }
    if (action === "_search") {
      const request = body as Doc;
      const source = request._source as string[];
      let docs = [...index(name).docs].filter(([, doc]) => matches(doc, request.query));
      let size = Number(request.size ?? 10);
      if (request.knn !== undefined) {
        const knn = request.knn as Doc;
        const vector = knn.query_vector as number[];
        docs = docs
          .filter(([, doc]) => matches(doc, knn.filter))
          .sort(([, a], [, b]) => cosine(vector, b.vec as number[]) - cosine(vector, a.vec as number[]));
        size = Math.min(size, Number(knn.k));
      } else {
        docs.sort(([, a], [, b]) => String(a.recordId).localeCompare(String(b.recordId)));
        const after = (request.search_after as unknown[] | undefined)?.[0];
        if (after !== undefined) docs = docs.filter(([, doc]) => String(doc.recordId) > String(after));
      }
      const hits = docs.slice(0, size).map(([docId, doc]) => ({
        _id: docId,
        _source: Object.fromEntries(source.filter((field) => field in doc).map((field) => [field, doc[field]])),
        sort: [doc.recordId]
      }));
      return [200, { hits: { hits } }];
    }
    if (req.method === "DELETE" && action === "_doc" && id !== undefined) {
      return index(name).docs.delete(id) ? [200, { result: "deleted" }] : [404, { result: "not_found" }];
    }
    if (action === "_delete_by_query") {
      let deleted = 0;
      for (const [docId, doc] of index(name).docs) {
        if (matches(doc, (body as Doc).query)) {
          index(name).docs.delete(docId);
          deleted += 1;
        }
      }
      return [200, { deleted }];
    }
    return [400, { error: `stand-in does not serve ${req.method} ${url.pathname}` }];
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const [status, reply] = handle(req, raw);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    indices,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}
