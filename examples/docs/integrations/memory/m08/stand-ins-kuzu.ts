// Test plumbing for the Kuzu page, never shown on a page: a `fetch` that answers the Kuzu API
// server's `POST /cypher` from an in-process stand-in holding the two node tables KuzuMemoryStore
// creates. It understands exactly the store's fixed statement shapes; a table that was never created
// is an error, as on the real server. It is not Kuzu, and the page says so.
type Row = Record<string, unknown>;

export interface KuzuStandIn {
  readonly fetch: typeof fetch;
  /** Every request: its URL, Authorization header and query. */
  readonly requests: { url: string; authorization: string | undefined; query: string }[];
  /** Table name to rows keyed by primary key. */
  readonly tables: Map<string, Map<string, Row>>;
}

export function kuzuStandIn(): KuzuStandIn {
  const tables = new Map<string, Map<string, Row>>();
  const requests: KuzuStandIn["requests"] = [];
  const table = (name: string) => {
    const found = tables.get(name);
    if (!found) throw new Error(`Binder exception: Table ${name} does not exist.`);
    return found;
  };
  const run = (query: string, params: Record<string, unknown>): Row[] => {
    let m: RegExpExecArray | null;
    if ((m = /^CREATE NODE TABLE IF NOT EXISTS (\w+)\(/.exec(query))) {
      if (!tables.has(m[1]!)) tables.set(m[1]!, new Map());
      return [];
    }
    if ((m = /^DROP TABLE IF EXISTS (\w+)$/.exec(query))) {
      tables.delete(m[1]!);
      return [];
    }
    if ((m = /^MATCH \(n:(\w+)\) RETURN (.+) ORDER BY n\.seq SKIP (\d+) LIMIT (\d+)$/.exec(query))) {
      const columns = m[2]!.split(", ").map((part) => /^n\.(\w+) AS (\w+)$/.exec(part)!);
      const rows = [...table(m[1]!).values()].sort((a, b) => Number(a.seq) - Number(b.seq));
      return rows
        .slice(Number(m[3]), Number(m[3]) + Number(m[4]))
        .map((row) => Object.fromEntries(columns.map(([, column, alias]) => [alias!, row[column!]])));
    }
    if ((m = /^MERGE \(n:(\w+) \{id: \$id\}\) SET n\.scope = \$scope, n\.seq = \$seq, n\.record = \$record$/.exec(query))) {
      table(m[1]!).set(String(params.id), { id: params.id, scope: params.scope, seq: params.seq, record: params.record });
      return [];
    }
    if ((m = /^MATCH \(n:(\w+) \{id: \$id\}\) DELETE n$/.exec(query))) {
      table(m[1]!).delete(String(params.id));
      return [];
    }
    if ((m = /^UNWIND \$rows AS row MERGE \(n:(\w+) \{id: row\.id\}\) SET n\.embedder_id = row\.embedder_id, n\.exact = row\.exact$/.exec(query))) {
      const rows = params.rows as Row[];
      if (rows.length === 0) throw new Error("stand-in: an empty list parameter hangs the real server");
      for (const row of rows) table(m[1]!).set(String(row.id), { id: row.id, embedder_id: row.embedder_id, exact: row.exact });
      return [];
    }
    if ((m = /^MATCH \(n:(\w+)\) WHERE n\.embedder_id = \$eid RETURN n\.id AS id$/.exec(query))) {
      return [...table(m[1]!).values()].filter((row) => row.embedder_id === params.eid).map((row) => ({ id: row.id }));
    }
    if ((m = /^MATCH \(n:(\w+)\) WHERE n\.embedder_id = \$eid AND n\.id IN \$ids RETURN n\.id AS id, n\.exact AS exact$/.exec(query))) {
      const ids = params.ids as unknown[];
      if (ids.length === 0) throw new Error("stand-in: an empty list parameter hangs the real server");
      return [...table(m[1]!).values()]
        .filter((row) => row.embedder_id === params.eid && ids.includes(row.id))
        .map((row) => ({ id: row.id, exact: row.exact }));
    }
    throw new Error(`Parser exception: stand-in does not understand ${query}`);
  };
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (!url.endsWith("/cypher") || init?.method !== "POST") return new Response("not found", { status: 404 });
    const body = JSON.parse(String(init.body)) as { query: string; params?: Record<string, unknown> };
    requests.push({ url, authorization: new Headers(init.headers).get("authorization") ?? undefined, query: body.query });
    try {
      return Response.json({ rows: run(body.query, body.params ?? {}), isSchemaChanged: false, isMultiStatement: false });
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: 400 });
    }
  };
  return { fetch: handler as typeof fetch, requests, tables };
}
