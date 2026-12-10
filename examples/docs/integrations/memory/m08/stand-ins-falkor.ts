// Test plumbing for the FalkorDB page, never shown on a page: a loopback server that speaks RESP2
// and answers the fixed `GRAPH.QUERY` statements FalkorDbMemoryStore sends, over an in-process
// stand-in graph per logical database and graph key. FalkorDB takes parameters as a
// `CYPHER name='…'` prefix inside the query, so this parses that prefix and keeps each value exactly
// as sent (base64url). Any other statement is refused. It is not FalkorDB, and the page says so.
import { createServer, type AddressInfo, type Socket } from "node:net";
import { RespReplyParser, type RedisReply } from "@omega/memory";

interface RecordNode {
  rid: string;
  rec: string;
  seq: number;
}

interface VectorNode {
  space: string;
  rid: string;
  vec: string;
}

export interface FalkorGraph {
  readonly records: RecordNode[];
  readonly vectors: VectorNode[];
  readonly queries: string[];
  indexed: boolean;
}

type Param = string | number | string[];

/** Split `CYPHER a='x' b=3 c=['y','z'] <query>` into its parameters and the query. */
export function parseCypherPrefix(text: string): { params: Record<string, Param>; query: string } {
  const params: Record<string, Param> = {};
  let rest = text;
  if (!rest.startsWith("CYPHER ")) return { params, query: rest };
  rest = rest.slice("CYPHER ".length);
  for (;;) {
    const match = /^([A-Za-z_]\w*)=('([^']*)'|\[([^\]]*)\]|(-?\d+(?:\.\d+)?))\s/.exec(rest);
    if (!match) break;
    const [whole, name, , quoted, list, number] = match;
    if (quoted !== undefined) params[name!] = quoted;
    else if (list !== undefined) params[name!] = list.length === 0 ? [] : list.split(",").map((item) => item.replace(/^'|'$/g, ""));
    else params[name!] = Number(number);
    rest = rest.slice(whole.length);
  }
  return { params, query: rest };
}

function runQuery(graph: FalkorGraph, text: string): RedisReply {
  const { params: p, query } = parseCypherPrefix(text);
  graph.queries.push(query);
  const rows = (header: string[], values: RedisReply[][]): RedisReply => [header, values, ["Query internal execution time: 0.1 milliseconds"]];
  const done: RedisReply = [["Query internal execution time: 0.1 milliseconds"]];
  switch (query) {
    case "CREATE INDEX FOR (r:Record) ON (r.rid)":
      if (graph.indexed) throw new Error("Attribute 'rid' is already indexed");
      graph.indexed = true;
      return done;
    case "MATCH (r:Record) RETURN r.rid, r.seq":
      return rows(["r.rid", "r.seq"], graph.records.map((r) => [r.rid, r.seq]));
    case "MERGE (r:Record {rid:$rid}) SET r.rec=$rec, r.seq=$seq": {
      const node = graph.records.find((r) => r.rid === p.rid);
      if (node) {
        node.rec = String(p.rec);
        node.seq = Number(p.seq);
      } else {
        graph.records.push({ rid: String(p.rid), rec: String(p.rec), seq: Number(p.seq) });
      }
      return done;
    }
    case "MATCH (r:Record {rid:$rid}) RETURN r.rid":
      return rows(["r.rid"], graph.records.filter((r) => r.rid === p.rid).map((r) => [r.rid]));
    case "MATCH (r:Record {rid:$rid}) OPTIONAL MATCH (v:Vector)-[:VECTOR_OF]->(r) DETACH DELETE v, r":
      graph.records.splice(0, graph.records.length, ...graph.records.filter((r) => r.rid !== p.rid));
      graph.vectors.splice(0, graph.vectors.length, ...graph.vectors.filter((v) => v.rid !== p.rid));
      return done;
    case "MATCH (r:Record) RETURN r.rec ORDER BY r.seq":
      return rows(["r.rec"], [...graph.records].sort((a, b) => a.seq - b.seq).map((r) => [r.rec]));
    case "MATCH (v:Vector {space:$space})-[:VECTOR_OF]->(r:Record) RETURN r.rid":
      return rows(["r.rid"], graph.vectors.filter((v) => v.space === p.space).map((v) => [v.rid]));
    case "MATCH (r:Record {rid:$rid}) MERGE (v:Vector {space:$space})-[:VECTOR_OF]->(r) SET v.vec=$vec": {
      if (!graph.records.some((r) => r.rid === p.rid)) return done;
      const node = graph.vectors.find((v) => v.rid === p.rid && v.space === p.space);
      if (node) node.vec = String(p.vec);
      else graph.vectors.push({ space: String(p.space), rid: String(p.rid), vec: String(p.vec) });
      return done;
    }
    case "MATCH (v:Vector {space:$space})-[:VECTOR_OF]->(r:Record) WHERE r.rid IN $ids RETURN r.rid, v.vec": {
      const ids = Array.isArray(p.ids) ? p.ids : [];
      return rows(["r.rid", "v.vec"], graph.vectors.filter((v) => v.space === p.space && ids.includes(v.rid)).map((v) => [v.rid, v.vec]));
    }
    default:
      throw new Error(`errMsg: stand-in does not understand ${query}`);
  }
}

function encode(value: RedisReply | Error): string {
  if (value instanceof Error) return `-ERR ${value.message.replace(/\r?\n/g, " ")}\r\n`;
  if (value === null) return "$-1\r\n";
  if (typeof value === "number") return `:${value}\r\n`;
  if (typeof value === "string") return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  return `*${value.length}\r\n${value.map((item) => encode(item)).join("")}`;
}

export interface RespStandInServer {
  readonly port: number;
  /** Every command received, in order, one array of arguments each. */
  readonly commands: string[][];
  /** `graphs.get(database)?.get(graphKey)` */
  readonly graphs: Map<number, Map<string, FalkorGraph>>;
  close(): Promise<void>;
}

/** A loopback RESP2 server holding FalkorDB-shaped graphs; `resultSetSize` is what `GRAPH.CONFIG GET RESULTSET_SIZE` answers. */
export async function startFalkorStandIn(options: { resultSetSize?: number } = {}): Promise<RespStandInServer> {
  const commands: string[][] = [];
  const graphs = new Map<number, Map<string, FalkorGraph>>();
  const sockets = new Set<Socket>();
  const graphFor = (database: number, key: string): FalkorGraph => {
    let space = graphs.get(database);
    if (!space) graphs.set(database, (space = new Map()));
    let graph = space.get(key);
    if (!graph) space.set(key, (graph = { records: [], vectors: [], queries: [], indexed: false }));
    return graph;
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const parser = new RespReplyParser();
    let database = 0;
    socket.on("data", (chunk: Buffer) => {
      for (const parsed of parser.push(chunk)) {
        const args = (Array.isArray(parsed) ? parsed : []).map(String);
        commands.push(args);
        const [name = "", ...rest] = args;
        let reply: RedisReply | Error;
        try {
          switch (name.toUpperCase()) {
            case "AUTH":
            case "PING":
              socket.write("+OK\r\n");
              continue;
            case "SELECT":
              database = Number(rest[0]);
              socket.write("+OK\r\n");
              continue;
            case "GRAPH.CONFIG":
              reply = ["RESULTSET_SIZE", options.resultSetSize ?? 10_000];
              break;
            case "GRAPH.QUERY":
              reply = runQuery(graphFor(database, rest[0] ?? ""), rest[1] ?? "");
              break;
            case "GRAPH.DELETE":
              if (!graphs.get(database)?.delete(rest[0] ?? "")) throw new Error("Invalid graph operation on empty key");
              reply = "OK";
              break;
            default:
              throw new Error(`unknown command '${name}'`);
          }
        } catch (error) {
          reply = error as Error;
        }
        socket.write(encode(reply));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    commands,
    graphs,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      })
  };
}
