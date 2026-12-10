import { createServer, type AddressInfo, type Server, type Socket } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createCassandraCqlClient } from "./memory-cassandra-client.js";
import { CQL_OPCODE, encodeCqlFrame } from "./memory-cassandra-frames.js";
import { CassandraMemoryStore } from "./memory-cassandra.js";
import { FalkorDbMemoryStore } from "./memory-falkordb.js";
import { decodeBsonDocument, encodeBsonDocument, type BsonDocument } from "./memory-mongodb-bson.js";
import { createMongoWireClient } from "./memory-mongodb-client.js";
import { MongoDbMemoryStore } from "./memory-mongodb.js";
import { RedisMemoryStore } from "./memory-redis.js";
import { createRedisRespClient, RespReplyParser } from "./memory-redis-client.js";

/**
 * A store whose `open()` fails must not keep its connection open. Before this file, a wrong password
 * on Redis, Valkey, FalkorDB, MongoDB or Cassandra rejected `open()` with the right error and left the
 * socket connected, so the Node process never exited. Measured against real servers first (redis 7/8,
 * valkey 8, falkordb, mongo 7/8, cassandra 5); these stand-ins replay the refusal each one sent, on
 * 127.0.0.1, with no daemon and no key.
 *
 * Two failure points per driver:
 *  - the handshake (AUTH / SASL / AUTH_RESPONSE) is refused: the client itself drops the socket;
 *  - the handshake succeeds and `open`'s own work is refused (an ACL denial, missing CREATE KEYSPACE
 *    rights, FalkorDB's RESULTSET_SIZE guard): `open` closes the client it created.
 *
 * The proof is the stand-in's view: the client's socket must close within one second of the
 * rejection. A client the caller passed in is the caller's, so `open` never closes it. A built-in
 * client whose handshake was refused drops its own socket too, so even a client nobody closes
 * cannot hold the process open, and every later command gets the handshake's error.
 */

const servers: Server[] = [];
const accepted: Socket[] = [];

afterEach(async () => {
  for (const socket of accepted.splice(0)) {
    socket.destroy();
  }
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

interface StandIn {
  readonly port: number;
  /** Resolves once the first client connection has closed, from the server's side. */
  readonly clientClosed: Promise<void>;
}

/** A TCP server on 127.0.0.1. `session` gets each accepted socket and returns its data handler. */
async function standIn(session: (socket: Socket) => (chunk: Buffer) => void): Promise<StandIn> {
  let markClosed: () => void = () => undefined;
  const clientClosed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const server = createServer((socket) => {
    accepted.push(socket);
    socket.on("data", session(socket));
    socket.on("error", () => undefined);
    socket.on("close", () => markClosed());
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, clientClosed };
}

/** True when `event` settles within `ms`, false when the time runs out first. */
async function within(event: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([event.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/* -------------------------------------------------------------------- RESP (Redis, Valkey, FalkorDB) */

/** RESP replies, typed as the wire bytes a server writes. */
const resp = {
  error: (message: string): string => `-${message}\r\n`,
  ok: (): string => "+OK\r\n",
  int: (value: number): string => `:${value}\r\n`,
  bulk: (text: string): string => `$${Buffer.byteLength(text)}\r\n${text}\r\n`,
  array: (...items: string[]): string => `*${items.length}\r\n${items.join("")}`
};

/** A RESP server that answers each command with `answer(command)`. Requests are arrays of bulk
 * strings, which is a reply shape too, so the client's own parser reads them. */
function respStandIn(answer: (command: string[]) => string): Promise<StandIn> {
  return standIn((socket) => {
    const parser = new RespReplyParser();
    return (chunk) => {
      for (const command of parser.push(chunk)) {
        socket.write(answer((command as string[]).map(String)));
      }
    };
  });
}

/** What redis 7/8 and valkey 8 send for `AUTH` with a wrong password. */
const WRONGPASS = "WRONGPASS invalid username-password pair or user is disabled.";
const refuseAuth = (command: string[]): string => (command[0] === "AUTH" ? resp.error(WRONGPASS) : resp.ok());

describe("RedisMemoryStore.open (Redis and Valkey) closes what it opened when it fails", () => {
  it("a refused AUTH rejects with the server's error and the socket closes", async () => {
    const server = await respStandIn(refuseAuth);
    await expect(RedisMemoryStore.open({ redis: { port: server.port, password: "wrong" } })).rejects.toThrow(`redis: ${WRONGPASS}`);
    expect(await within(server.clientClosed, 1000)).toBe(true);
  });

  it("an ACL denial after AUTH rejects with the server's error and the socket closes", async () => {
    const denied = "NOPERM User omega has no permissions to run the 'hgetall' command";
    const server = await respStandIn((command) => (command[0] === "HGETALL" ? resp.error(denied) : resp.ok()));
    await expect(RedisMemoryStore.open({ redis: { port: server.port, password: "right" } })).rejects.toThrow(`redis: ${denied}`);
    expect(await within(server.clientClosed, 1000)).toBe(true);
  });

  it("never closes a client the caller passed in", async () => {
    const refusal = new Error(`redis: ${WRONGPASS}`);
    const client = { send: vi.fn(async () => Promise.reject(refusal)), close: vi.fn(async () => undefined) };
    await expect(RedisMemoryStore.open({ client })).rejects.toBe(refusal);
    expect(client.close).not.toHaveBeenCalled();
  });

  it("the RESP client drops its socket when AUTH is refused, even if nobody closes it", async () => {
    const server = await respStandIn(refuseAuth);
    const client = createRedisRespClient({ port: server.port, password: "wrong" });
    await expect(client.send("PING")).rejects.toThrow(`redis: ${WRONGPASS}`);
    expect(await within(server.clientClosed, 1000)).toBe(true);
    await expect(client.send("PING")).rejects.toThrow(`redis: ${WRONGPASS}`);
  });
});

describe("FalkorDbMemoryStore.open closes what it opened when it fails", () => {
  it("a refused AUTH rejects with the server's error and the socket closes", async () => {
    const server = await respStandIn(refuseAuth);
    await expect(FalkorDbMemoryStore.open({ redis: { port: server.port, password: "wrong" } })).rejects.toThrow(`redis: ${WRONGPASS}`);
    expect(await within(server.clientClosed, 1000)).toBe(true);
  });

  it("a graph at the server's RESULTSET_SIZE is refused at open and the socket closes", async () => {
    // RESULTSET_SIZE 2 and a graph of 2 records: the sequence load lands exactly on the limit.
    const server = await respStandIn((command) => {
      if (command[0] === "GRAPH.CONFIG") {
        return resp.array(resp.bulk("RESULTSET_SIZE"), resp.int(2));
      }
      if (command[0] === "GRAPH.QUERY" && (command[2] ?? "").includes("MATCH")) {
        const row = (rid: string, seq: number): string => resp.array(resp.bulk(rid), resp.int(seq));
        return resp.array(resp.array(resp.bulk("r.rid"), resp.bulk("r.seq")), resp.array(row("a", 1), row("b", 2)), resp.array());
      }
      return resp.array(resp.array());
    });
    await expect(FalkorDbMemoryStore.open({ redis: { port: server.port } })).rejects.toThrow(/RESULTSET_SIZE \(2\).*TRUNCATED/);
    expect(await within(server.clientClosed, 1000)).toBe(true);
  });

  it("never closes a client the caller passed in", async () => {
    const refusal = new Error(`redis: ${WRONGPASS}`);
    const client = { send: vi.fn(async () => Promise.reject(refusal)), close: vi.fn(async () => undefined) };
    await expect(FalkorDbMemoryStore.open({ client })).rejects.toBe(refusal);
    expect(client.close).not.toHaveBeenCalled();
  });
});

/* ----------------------------------------------------------------------------------- MongoDB (OP_MSG) */

/** An OP_MSG reply: 16-byte header with `responseTo`, flagBits 0, one kind-0 section. */
function opMsgReply(responseTo: number, doc: Readonly<Record<string, unknown>>): Buffer {
  const body = encodeBsonDocument(doc);
  const out = Buffer.alloc(21 + body.length);
  out.writeInt32LE(out.length, 0);
  out.writeInt32LE(responseTo + 1000, 4);
  out.writeInt32LE(responseTo, 8);
  out.writeInt32LE(2013, 12);
  out.writeUInt32LE(0, 16);
  out.writeUInt8(0, 20);
  body.copy(out, 21);
  return out;
}

/** A mongod stand-in: `hello` succeeds, every other command is answered by `answer`. */
function mongoStandIn(answer: (name: string, command: BsonDocument) => Readonly<Record<string, unknown>>): Promise<StandIn> {
  return standIn((socket) => {
    let buffer = Buffer.alloc(0);
    return (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readInt32LE(0)) {
        const frame = buffer.subarray(0, buffer.readInt32LE(0));
        buffer = buffer.subarray(frame.length);
        const command = decodeBsonDocument(frame, 21).doc;
        const name = Object.keys(command)[0] ?? "";
        const reply = name === "hello" ? { ok: 1, isWritablePrimary: true, maxWireVersion: 21 } : answer(name, command);
        socket.write(opMsgReply(frame.readInt32LE(4), reply));
      }
    };
  });
}

/** What mongo 7/8 send for SCRAM with a wrong password. */
const AUTH_FAILED = { ok: 0, code: 18, codeName: "AuthenticationFailed", errmsg: "Authentication failed." };

describe("MongoDbMemoryStore.open closes what it opened when it fails", () => {
  it("a refused SASL step rejects with the server's error and the socket closes", async () => {
    const server = await mongoStandIn(() => AUTH_FAILED);
    const opening = MongoDbMemoryStore.open({ mongo: { port: server.port, username: "omega", password: "wrong" } });
    await expect(opening).rejects.toThrow("mongodb: Authentication failed. [AuthenticationFailed]");
    expect(await within(server.clientClosed, 1000)).toBe(true);
  });

  it("an unauthorized read after the handshake rejects with the server's error and the socket closes", async () => {
    const server = await mongoStandIn((name) =>
      name === "find" ? { ok: 0, code: 13, codeName: "Unauthorized", errmsg: "not authorized on omega_memory to execute command" } : { ok: 1 }
    );
    await expect(MongoDbMemoryStore.open({ mongo: { port: server.port } })).rejects.toThrow(
      "mongodb: not authorized on omega_memory to execute command [Unauthorized]"
    );
    expect(await within(server.clientClosed, 1000)).toBe(true);
  });

  it("never closes a client the caller passed in", async () => {
    const refusal = new Error("mongodb: Authentication failed. [AuthenticationFailed]");
    const client = { command: vi.fn(async () => Promise.reject(refusal)), close: vi.fn(async () => undefined) };
    await expect(MongoDbMemoryStore.open({ client })).rejects.toBe(refusal);
    expect(client.close).not.toHaveBeenCalled();
  });

  it("the wire client drops its socket when SASL is refused, even if nobody closes it", async () => {
    const server = await mongoStandIn(() => AUTH_FAILED);
    const client = createMongoWireClient({ port: server.port, username: "omega", password: "wrong" });
    await expect(client.command("admin", { ping: 1 })).rejects.toThrow("mongodb: Authentication failed. [AuthenticationFailed]");
    expect(await within(server.clientClosed, 1000)).toBe(true);
    await expect(client.command("admin", { ping: 1 })).rejects.toThrow("mongodb: Authentication failed. [AuthenticationFailed]");
  });
});

/* ------------------------------------------------------------------------------- Cassandra (CQL v4) */

/** A [string]: a [short] length, then UTF-8 bytes. */
function cqlString(text: string): Buffer {
  const bytes = Buffer.from(text, "utf8");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.length, 0);
  return Buffer.concat([length, bytes]);
}

/** A response frame: the request encoder's layout with the v4 RESPONSE version byte. */
function cqlResponse(opcode: number, stream: number, body: Buffer): Buffer {
  const frame = encodeCqlFrame(opcode, stream, body);
  frame.writeUInt8(0x84, 0);
  return frame;
}

/** An ERROR body: [int] code, then [string] message. */
function cqlError(code: number, message: string): Buffer {
  const head = Buffer.alloc(4);
  head.writeInt32BE(code, 0);
  return Buffer.concat([head, cqlString(message)]);
}

/** A Cassandra stand-in: each request frame is answered with `answer(opcode)`, or nothing. */
function cassandraStandIn(answer: (opcode: number) => { opcode: number; body: Buffer }): Promise<StandIn> {
  return standIn((socket) => {
    let buffer = Buffer.alloc(0);
    return (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 9 && buffer.length >= 9 + buffer.readUInt32BE(5)) {
        const stream = buffer.readInt16BE(2);
        const opcode = buffer.readUInt8(4);
        buffer = buffer.subarray(9 + buffer.readUInt32BE(5));
        const reply = answer(opcode);
        socket.write(cqlResponse(reply.opcode, stream, reply.body));
      }
    };
  });
}

/** What cassandra 5 sends for PasswordAuthenticator with a wrong password. */
const BAD_CREDENTIALS = "Provided username cassandra and/or password are incorrect";

describe("CassandraMemoryStore.open closes what it opened when it fails", () => {
  it("a refused AUTH_RESPONSE rejects with the server's error and the socket closes", async () => {
    const server = await cassandraStandIn((opcode) =>
      opcode === CQL_OPCODE.STARTUP
        ? { opcode: CQL_OPCODE.AUTHENTICATE, body: cqlString("org.apache.cassandra.auth.PasswordAuthenticator") }
        : { opcode: CQL_OPCODE.ERROR, body: cqlError(0x0100, BAD_CREDENTIALS) }
    );
    const opening = CassandraMemoryStore.open({ cassandra: { port: server.port, username: "cassandra", password: "wrong" } });
    await expect(opening).rejects.toThrow(`cassandra: ${BAD_CREDENTIALS} (error 0x100)`);
    expect(await within(server.clientClosed, 1000)).toBe(true);
  });

  it("a refused CREATE KEYSPACE rejects with the server's error and the socket closes", async () => {
    const denied = "User omega has no CREATE permission on <all keyspaces> or any of its parents";
    const server = await cassandraStandIn((opcode) =>
      opcode === CQL_OPCODE.STARTUP ? { opcode: CQL_OPCODE.READY, body: Buffer.alloc(0) } : { opcode: CQL_OPCODE.ERROR, body: cqlError(0x2100, denied) }
    );
    await expect(CassandraMemoryStore.open({ cassandra: { port: server.port } })).rejects.toThrow(`cassandra: ${denied} (error 0x2100)`);
    expect(await within(server.clientClosed, 1000)).toBe(true);
  });

  it("never closes a client the caller passed in", async () => {
    const refusal = new Error(`cassandra: ${BAD_CREDENTIALS} (error 0x100)`);
    const client = { execute: vi.fn(async () => Promise.reject(refusal)), close: vi.fn(async () => undefined) };
    await expect(CassandraMemoryStore.open({ client })).rejects.toBe(refusal);
    expect(client.close).not.toHaveBeenCalled();
  });

  it("the CQL client drops its socket when AUTH_RESPONSE is refused, even if nobody closes it", async () => {
    const server = await cassandraStandIn((opcode) =>
      opcode === CQL_OPCODE.STARTUP
        ? { opcode: CQL_OPCODE.AUTHENTICATE, body: cqlString("org.apache.cassandra.auth.PasswordAuthenticator") }
        : { opcode: CQL_OPCODE.ERROR, body: cqlError(0x0100, BAD_CREDENTIALS) }
    );
    const client = createCassandraCqlClient({ port: server.port, username: "cassandra", password: "wrong" });
    await expect(client.execute("SELECT now() FROM system.local")).rejects.toThrow(`cassandra: ${BAD_CREDENTIALS} (error 0x100)`);
    expect(await within(server.clientClosed, 1000)).toBe(true);
    await expect(client.execute("SELECT now() FROM system.local")).rejects.toThrow(`cassandra: ${BAD_CREDENTIALS} (error 0x100)`);
  });
});
