// Test plumbing, not shown on any page: a stand-in Redis server on a loopback port. It speaks RESP2,
// keeps hashes and sets in memory per logical database, enforces AUTH when given a password, and
// records every command it receives. It answers the commands RedisMemoryStore sends, nothing more.
import { createServer, type Socket } from "node:net";

type Value = Map<string, string> | Set<string>;
type Reply = string | number | null | Reply[] | { readonly status: string } | { readonly error: string };

export interface RedisStandIn {
  readonly port: number;
  /** Every command received, in order, AUTH and SELECT included. */
  readonly commands: string[][];
  /** Keys per logical database. */
  readonly databases: Map<number, Map<string, Value>>;
  close(): Promise<void>;
}

function encode(reply: Reply): string {
  if (reply === null) return "$-1\r\n";
  if (typeof reply === "number") return `:${reply}\r\n`;
  if (typeof reply === "string") return `$${Buffer.byteLength(reply)}\r\n${reply}\r\n`;
  if (Array.isArray(reply)) return `*${reply.length}\r\n${reply.map(encode).join("")}`;
  return "status" in reply ? `+${reply.status}\r\n` : `-${reply.error}\r\n`;
}

/** Parse complete RESP arrays of bulk strings off the front of `buffer`. */
function parse(buffer: Buffer): { commands: string[][]; rest: Buffer } {
  const commands: string[][] = [];
  let offset = 0;
  outer: while (offset < buffer.length) {
    const lineEnd = buffer.indexOf("\r\n", offset);
    if (lineEnd === -1) break;
    const count = Number(buffer.subarray(offset + 1, lineEnd).toString());
    let at = lineEnd + 2;
    const args: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const headEnd = buffer.indexOf("\r\n", at);
      if (headEnd === -1) break outer;
      const length = Number(buffer.subarray(at + 1, headEnd).toString());
      if (buffer.length < headEnd + 2 + length + 2) break outer;
      args.push(buffer.subarray(headEnd + 2, headEnd + 2 + length).toString());
      at = headEnd + 2 + length + 2;
    }
    commands.push(args);
    offset = at;
  }
  return { commands, rest: buffer.subarray(offset) };
}

export async function startRedisStandIn(auth: { username?: string; password?: string } = {}): Promise<RedisStandIn> {
  const commands: string[][] = [];
  const databases = new Map<number, Map<string, Value>>();
  const db = (index: number) => {
    if (!databases.has(index)) databases.set(index, new Map());
    return databases.get(index)!;
  };
  const hash = (keys: Map<string, Value>, key: string) => {
    const found = keys.get(key);
    if (found instanceof Map) return found;
    const created = new Map<string, string>();
    keys.set(key, created);
    return created;
  };
  const peekHash = (keys: Map<string, Value>, key: string) => {
    const found = keys.get(key);
    return found instanceof Map ? found : new Map<string, string>();
  };
  const set = (keys: Map<string, Value>, key: string) => {
    const found = keys.get(key);
    if (found instanceof Set) return found;
    const created = new Set<string>();
    keys.set(key, created);
    return created;
  };

  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let pending: Buffer = Buffer.alloc(0);
    let authed = auth.password === undefined;
    let selected = 0;
    socket.on("data", (chunk) => {
      const { commands: received, rest } = parse(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const args of received) {
        commands.push(args);
        const [name = "", key = "", ...more] = args;
        const verb = name.toUpperCase();
        let reply: Reply;
        if (verb === "AUTH") {
          const [user, password] = args.length === 3 ? [args[1], args[2]] : ["default", args[1]];
          authed = password === auth.password && (auth.username === undefined || user === auth.username);
          reply = authed ? { status: "OK" } : { error: "WRONGPASS invalid username-password pair" };
        } else if (!authed) {
          reply = { error: "NOAUTH Authentication required." };
        } else if (verb === "PING") {
          reply = { status: "PONG" };
        } else if (verb === "SELECT") {
          selected = Number(key);
          reply = { status: "OK" };
        } else {
          const keys = db(selected);
          switch (verb) {
            case "HSET": {
              const target = hash(keys, key);
              let added = 0;
              for (let i = 0; i + 1 < more.length; i += 2) {
                if (!target.has(more[i]!)) added += 1;
                target.set(more[i]!, more[i + 1]!);
              }
              reply = added;
              break;
            }
            case "HGETALL":
              reply = [...peekHash(keys, key)].flat();
              break;
            case "HMGET":
              reply = more.map((field) => peekHash(keys, key).get(field) ?? null);
              break;
            case "HKEYS":
              reply = [...peekHash(keys, key).keys()];
              break;
            case "HDEL":
              reply = more.filter((field) => peekHash(keys, key).delete(field)).length;
              break;
            case "SADD": {
              const target = set(keys, key);
              reply = more.filter((member) => !target.has(member) && Boolean(target.add(member))).length;
              break;
            }
            case "SMEMBERS": {
              const found = keys.get(key);
              reply = found instanceof Set ? [...found] : [];
              break;
            }
            default:
              reply = { error: `ERR unknown command '${name}'` };
          }
        }
        socket.write(encode(reply));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    port,
    commands,
    databases,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      })
  };
}
