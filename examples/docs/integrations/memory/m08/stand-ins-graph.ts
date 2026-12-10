// Test plumbing for the Neo4j and Memgraph pages, never shown on a page: an in-process stand-in for
// the property graph both drivers write, served over Neo4j's HTTP Query API (as a `fetch`) and over
// Bolt 4.4 (as a loopback TCP server). The two drivers send the same fixed Cypher statements, so one
// stand-in answers both; any other statement is refused, the way a real server refuses a typo.
// This proves the examples' code paths in CI. It is not a graph database, and the pages say so.
import { createServer, type AddressInfo, type Socket } from "node:net";
import {
  BOLT_REQUEST,
  BOLT_RESPONSE,
  BoltChunkReader,
  decodeBoltMessage,
  encodeBoltRequest,
  type BoltValue
} from "@omega/memory";

export interface CypherRows {
  readonly fields: string[];
  readonly values: unknown[][];
}

interface RecordNode {
  prefix: string;
  rid: string;
  rec: string;
  seq: number;
}

interface VectorNode {
  prefix: string;
  space: string;
  rid: string;
  vec: string;
}

export interface CypherGraphStandIn {
  run(statement: string, parameters?: Readonly<Record<string, unknown>>): Promise<CypherRows>;
  /** Every statement, in order, with its parameters. */
  readonly ran: { statement: string; parameters: Readonly<Record<string, unknown>> }[];
  readonly records: RecordNode[];
  readonly vectors: VectorNode[];
}

const str = (value: unknown, name: string): string => {
  if (typeof value !== "string") throw new Error(`stand-in: parameter ${name} must be a string`);
  return value;
};

export function createCypherGraphStandIn(): CypherGraphStandIn {
  const records: RecordNode[] = [];
  const vectors: VectorNode[] = [];
  const ran: CypherGraphStandIn["ran"] = [];
  const findRecord = (prefix: string, rid: string) => records.find((r) => r.prefix === prefix && r.rid === rid);
  const rows = (fields: string[], values: unknown[][]): CypherRows => ({ fields, values });

  return {
    ran,
    records,
    vectors,
    async run(statement, parameters = {}) {
      ran.push({ statement, parameters });
      const p = parameters;
      if (statement.startsWith("CREATE INDEX")) return rows([], []);
      if (statement === "SHOW STORAGE INFO") return rows(["storage info", "value"], [["vertex_count", records.length]]);
      if (statement === "MATCH (r:OmegaRecord {prefix:$prefix}) RETURN r.rid AS rid, r.seq AS seq") {
        const own = records.filter((r) => r.prefix === p.prefix);
        return rows(["rid", "seq"], own.map((r) => [r.rid, r.seq]));
      }
      if (statement === "MERGE (r:OmegaRecord {prefix:$prefix, rid:$rid}) SET r.rec=$rec, r.seq=$seq") {
        const prefix = str(p.prefix, "prefix");
        const rid = str(p.rid, "rid");
        const node = findRecord(prefix, rid);
        if (node) {
          node.rec = str(p.rec, "rec");
          node.seq = Number(p.seq);
        } else {
          records.push({ prefix, rid, rec: str(p.rec, "rec"), seq: Number(p.seq) });
        }
        return rows([], []);
      }
      if (statement === "MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) RETURN r.rid AS rid") {
        const node = findRecord(str(p.prefix, "prefix"), str(p.rid, "rid"));
        return rows(["rid"], node ? [[node.rid]] : []);
      }
      if (
        statement ===
        "MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) OPTIONAL MATCH (v:OmegaVector)-[:VECTOR_OF]->(r) DETACH DELETE v, r"
      ) {
        const keep = (prefix: string, rid: string) => !(prefix === p.prefix && rid === p.rid);
        records.splice(0, records.length, ...records.filter((r) => keep(r.prefix, r.rid)));
        vectors.splice(0, vectors.length, ...vectors.filter((v) => keep(v.prefix, v.rid)));
        return rows([], []);
      }
      if (statement === "MATCH (r:OmegaRecord {prefix:$prefix}) RETURN r.rec AS rec ORDER BY r.seq") {
        const own = records.filter((r) => r.prefix === p.prefix).sort((a, b) => a.seq - b.seq);
        return rows(["rec"], own.map((r) => [r.rec]));
      }
      if (
        statement ===
        "MATCH (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r:OmegaRecord) RETURN r.rid AS rid"
      ) {
        const own = vectors.filter((v) => v.prefix === p.prefix && v.space === p.space);
        return rows(["rid"], own.map((v) => [v.rid]));
      }
      if (
        statement ===
        "MATCH (r:OmegaRecord {prefix:$prefix, rid:$rid}) MERGE (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r) SET v.vec=$vec"
      ) {
        const prefix = str(p.prefix, "prefix");
        const rid = str(p.rid, "rid");
        if (!findRecord(prefix, rid)) return rows([], []);
        const space = str(p.space, "space");
        const node = vectors.find((v) => v.prefix === prefix && v.space === space && v.rid === rid);
        if (node) node.vec = str(p.vec, "vec");
        else vectors.push({ prefix, space, rid, vec: str(p.vec, "vec") });
        return rows([], []);
      }
      if (
        statement ===
        "MATCH (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r:OmegaRecord) WHERE r.rid IN $ids RETURN r.rid AS rid, v.vec AS vec"
      ) {
        const ids = Array.isArray(p.ids) ? p.ids : [];
        const own = vectors.filter((v) => v.prefix === p.prefix && v.space === p.space && ids.includes(v.rid));
        return rows(["rid", "vec"], own.map((v) => [v.rid, v.vec]));
      }
      if (statement === "MATCH (n) WHERE (n:OmegaRecord OR n:OmegaVector) AND n.prefix = $prefix DETACH DELETE n") {
        records.splice(0, records.length, ...records.filter((r) => r.prefix !== p.prefix));
        vectors.splice(0, vectors.length, ...vectors.filter((v) => v.prefix !== p.prefix));
        return rows([], []);
      }
      throw new Error(`stand-in: statement not understood: ${statement}`);
    }
  };
}

export interface QueryApiRequest {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly statement: string;
}

/**
 * A `fetch` that answers Neo4j's v2 Query API (`POST /db/{database}/query/v2`) from one stand-in per
 * database name, the way one Neo4j server holds separate databases.
 */
export function neo4jQueryApiFetch(): { fetch: typeof fetch; requests: QueryApiRequest[]; databases: Map<string, CypherGraphStandIn> } {
  const databases = new Map<string, CypherGraphStandIn>();
  const requests: QueryApiRequest[] = [];
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const match = /\/db\/([^/]+)\/query\/v2$/.exec(new URL(url).pathname);
    if (!match || init?.method !== "POST") return new Response("not found", { status: 404 });
    const database = decodeURIComponent(match[1]!);
    const headers = new Headers(init.headers);
    const body = JSON.parse(String(init.body)) as { statement: string; parameters?: Record<string, unknown> };
    requests.push({ url, authorization: headers.get("authorization") ?? undefined, statement: body.statement });
    let graph = databases.get(database);
    if (!graph) {
      graph = createCypherGraphStandIn();
      databases.set(database, graph);
    }
    try {
      const data = await graph.run(body.statement, body.parameters ?? {});
      return Response.json({ data }, { status: 202 });
    } catch (error) {
      const message = (error as Error).message;
      return Response.json({ errors: [{ code: "Neo.ClientError.Statement.SyntaxError", message }] }, { status: 400 });
    }
  };
  return { fetch: handler as typeof fetch, requests, databases };
}

/** Replace the global `fetch` for the length of `body`, then put the previous one back. */
export async function withGlobalFetch<T>(stub: typeof fetch, body: () => Promise<T>): Promise<T> {
  const previous = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await body();
  } finally {
    globalThis.fetch = previous;
  }
}

export interface BoltStandInServer {
  readonly port: number;
  /** The metadata map of every HELLO the server received. */
  readonly hellos: Record<string, BoltValue>[];
  /** How many GOODBYE messages the server received. */
  goodbyes(): number;
  /** Resolves once no client connection is open, or rejects after `timeoutMs`. */
  whenIdle(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

/**
 * A loopback Bolt 4.4 server over a stand-in graph: the handshake, HELLO, RUN + PULL, RESET and
 * GOODBYE, which is every message `createBoltQueryClient` sends. `silent: true` accepts the TCP
 * connection and never answers the handshake, to exercise `connectTimeoutMs`. `version` changes the
 * version the handshake answers with (major, minor), to exercise the client's refusal of Bolt 5.
 */
export async function startBoltStandIn(
  graph: CypherGraphStandIn,
  options: { silent?: boolean; version?: readonly [number, number] } = {}
): Promise<BoltStandInServer> {
  const hellos: Record<string, BoltValue>[] = [];
  const sockets = new Set<Socket>();
  let goodbyes = 0;
  let idle: (() => void)[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      if (sockets.size === 0) {
        for (const resolve of idle) resolve();
        idle = [];
      }
    });
    socket.on("error", () => {});
    if (options.silent) return;
    const reader = new BoltChunkReader();
    let greeted = false;
    let pending = Buffer.alloc(0);
    let queue = Promise.resolve();
    const reply = (tag: number, fields: unknown[]) => socket.write(encodeBoltRequest(tag, fields));
    const handle = async (tag: number, fields: readonly BoltValue[]) => {
      if (tag === BOLT_REQUEST.HELLO) {
        hellos.push((fields[0] ?? {}) as Record<string, BoltValue>);
        reply(BOLT_RESPONSE.SUCCESS, [{ server: "Neo4j/v5.11.0 compatible graph database server - Memgraph" }]);
      } else if (tag === BOLT_REQUEST.RUN) {
        try {
          const result = await graph.run(String(fields[0]), (fields[1] ?? {}) as Record<string, unknown>);
          reply(BOLT_RESPONSE.SUCCESS, [{ fields: result.fields }]);
          for (const row of result.values) reply(BOLT_RESPONSE.RECORD, [row]);
          reply(BOLT_RESPONSE.SUCCESS, [{}]);
        } catch (error) {
          reply(BOLT_RESPONSE.FAILURE, [{ code: "Memgraph.ClientError", message: (error as Error).message }]);
        }
      } else if (tag === BOLT_REQUEST.PULL) {
        // Answered together with its RUN above.
      } else if (tag === BOLT_REQUEST.RESET) {
        reply(BOLT_RESPONSE.SUCCESS, [{}]);
      } else if (tag === BOLT_REQUEST.GOODBYE) {
        goodbyes += 1;
        socket.end();
      }
    };
    socket.on("data", (chunk: Buffer) => {
      let data = chunk;
      if (!greeted) {
        pending = Buffer.concat([pending, chunk]);
        if (pending.length < 20) return;
        greeted = true;
        const [major, minor] = options.version ?? [4, 4];
        socket.write(Buffer.from([0x00, 0x00, minor, major])); // Bolt 4.4 unless `version` says otherwise
        data = pending.subarray(20);
      }
      for (const payload of reader.push(data)) {
        const message = decodeBoltMessage(payload);
        queue = queue.then(() => handle(message.tag, message.fields));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    hellos,
    goodbyes: () => goodbyes,
    whenIdle: (timeoutMs = 2_000) =>
      sockets.size === 0
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${sockets.size} Bolt connection(s) still open`)), timeoutMs);
            idle.push(() => {
              clearTimeout(timer);
              resolve();
            });
          }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      })
  };
}
