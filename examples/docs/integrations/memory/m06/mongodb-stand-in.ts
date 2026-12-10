// Test plumbing, not shown on any page: a stand-in MongoDB server on a loopback port. It speaks
// OP_MSG with BSON (the package's own codec), verifies SCRAM-SHA-256 when given a user, keeps
// collections in memory, and records every command. It answers the commands MongoDbMemoryStore
// sends (hello, saslStart, saslContinue, find, update, delete), nothing more.
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { decodeBsonDocument, encodeBsonDocument, type BsonDocument, type BsonValue } from "@omega/memory";

export interface MongoStandIn {
  readonly port: number;
  /** Every command received: the database it ran in, its name and its document. */
  readonly commands: { database: string; name: string; command: BsonDocument }[];
  /** database -> collection -> documents. */
  readonly databases: Map<string, Map<string, BsonDocument[]>>;
  close(): Promise<void>;
}

interface User {
  readonly username: string;
  readonly password: string;
  readonly authSource?: string;
}

const OP_MSG = 2013;

function frame(requestId: number, responseTo: number, doc: Record<string, unknown>): Buffer {
  const body = encodeBsonDocument(doc);
  const out = Buffer.alloc(21 + body.length);
  out.writeInt32LE(out.length, 0);
  out.writeInt32LE(requestId, 4);
  out.writeInt32LE(responseTo, 8);
  out.writeInt32LE(OP_MSG, 12);
  out.writeUInt32LE(0, 16);
  out.writeUInt8(0, 20);
  body.copy(out, 21);
  return out;
}

function matches(doc: BsonDocument, filter: BsonDocument): boolean {
  return Object.entries(filter).every(([field, wanted]) => {
    const value = doc[field];
    if (wanted !== null && typeof wanted === "object" && !Array.isArray(wanted) && "$in" in wanted) {
      return (wanted.$in as BsonValue[]).includes(value as BsonValue);
    }
    return value === wanted;
  });
}

const b64 = (value: Buffer | string) => Buffer.from(value).toString("base64");
const hmac = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest();

export async function startMongoStandIn(user?: User): Promise<MongoStandIn> {
  const commands: MongoStandIn["commands"] = [];
  const databases = new Map<string, Map<string, BsonDocument[]>>();
  const collection = (database: string, name: string) => {
    if (!databases.has(database)) databases.set(database, new Map());
    const collections = databases.get(database)!;
    if (!collections.has(name)) collections.set(name, []);
    return collections.get(name)!;
  };
  const sockets = new Set<Socket>();
  let nextId = 0;

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let pending: Buffer = Buffer.alloc(0);
    let authenticated = user === undefined;
    let scram: { clientFirstBare: string; serverFirst: string; salt: Buffer } | undefined;

    const answer = (database: string, name: string, command: BsonDocument): Record<string, unknown> => {
      if (name === "hello") return { ok: 1, isWritablePrimary: true, maxWireVersion: 21 };
      if (name === "saslStart") {
        const first = Buffer.from(command.payload as Uint8Array).toString("utf8").slice(3);
        const nonce = /r=([^,]*)/.exec(first)?.[1] ?? "";
        const salt = randomBytes(16);
        const serverFirst = `r=${nonce}${randomBytes(18).toString("base64")},s=${b64(salt)},i=4096`;
        scram = { clientFirstBare: first, serverFirst, salt };
        return { ok: 1, conversationId: 1, done: false, payload: Buffer.from(serverFirst) };
      }
      if (name === "saslContinue" && scram !== undefined && user !== undefined) {
        const final = Buffer.from(command.payload as Uint8Array).toString("utf8");
        const [withoutProof = "", proof = ""] = final.split(",p=");
        const salted = pbkdf2Sync(user.password, scram.salt, 4096, 32, "sha256");
        const clientKey = hmac(salted, "Client Key");
        const storedKey = createHash("sha256").update(clientKey).digest();
        const authMessage = `${scram.clientFirstBare},${scram.serverFirst},${withoutProof}`;
        const signature = hmac(storedKey, authMessage);
        const expected = Buffer.from(clientKey.map((byte, i) => byte ^ (signature[i] ?? 0)));
        const given = Buffer.from(proof, "base64");
        const named = scram.clientFirstBare.startsWith(`n=${user.username},`);
        const inSource = database === (user.authSource ?? "admin");
        if (!named || !inSource || given.length !== expected.length || !timingSafeEqual(given, expected)) {
          return { ok: 0, errmsg: "Authentication failed.", code: 18, codeName: "AuthenticationFailed" };
        }
        authenticated = true;
        const verifier = b64(hmac(hmac(salted, "Server Key"), authMessage));
        return { ok: 1, conversationId: 1, done: true, payload: Buffer.from(`v=${verifier}`) };
      }
      if (!authenticated) {
        return { ok: 0, errmsg: `Command ${name} requires authentication`, code: 13, codeName: "Unauthorized" };
      }
      const docs = collection(database, String(command[name]));
      if (name === "find") {
        const found = docs.filter((doc) => matches(doc, (command.filter ?? {}) as BsonDocument));
        return { ok: 1, cursor: { id: 0n, ns: `${database}.${command.find}`, firstBatch: found } };
      }
      if (name === "update") {
        let n = 0;
        for (const change of command.updates as BsonDocument[]) {
          const at = docs.findIndex((doc) => matches(doc, change.q as BsonDocument));
          const replacement = { _id: randomBytes(12).toString("hex"), ...(change.u as BsonDocument) };
          if (at >= 0) docs[at] = { ...replacement, _id: docs[at]!._id ?? replacement._id };
          else if (change.upsert === true) docs.push(replacement);
          n += 1;
        }
        return { ok: 1, n };
      }
      if (name === "delete") {
        let n = 0;
        for (const removal of command.deletes as BsonDocument[]) {
          for (let i = docs.length - 1; i >= 0; i -= 1) {
            if (removal.limit === 1 && n > 0) break;
            if (matches(docs[i]!, removal.q as BsonDocument)) {
              docs.splice(i, 1);
              n += 1;
            }
          }
        }
        return { ok: 1, n };
      }
      return { ok: 0, errmsg: `no such command: '${name}'`, code: 59, codeName: "CommandNotFound" };
    };

    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= pending.readInt32LE(0)) {
        const length = pending.readInt32LE(0);
        const request = pending.subarray(0, length);
        pending = pending.subarray(length);
        const { $db, ...command } = decodeBsonDocument(request.subarray(21)).doc;
        const name = Object.keys(command)[0] ?? "";
        const database = String($db);
        commands.push({ database, name, command });
        socket.write(frame((nextId += 1), request.readInt32LE(4), answer(database, name, command)));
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
