import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { resolveSrv as dnsResolveSrv, resolveTxt as dnsResolveTxt } from "node:dns/promises";
import { type Socket } from "node:net";

import { ownField } from "../internal/own-fields.js";
import { decodeBsonDocument, encodeBsonDocument, type BsonDocument } from "./memory-mongodb-bson.js";
import {
  connectMemorySocket,
  decodeUrlCredential,
  parseBooleanQueryParam,
  resolveMemoryTls,
  type MemoryTlsOptions,
  type ResolvedMemoryTls
} from "./memory-tls.js";

/**
 * A MINIMAL MongoDB WIRE CLIENT for the MongoDB memory backend — the RESP2 decision one protocol
 * up: mongod speaks BSON inside OP_MSG frames over TCP or TLS, not HTTP, so "injectable fetch"
 * becomes an injectable COMMAND transport with a default built on `node:net` / `node:tls` +
 * `node:crypto`. Zero new dependencies to audit and version; the `mongodb`+`bson` driver tree is
 * exactly what the product boundary refuses to hand every consumer of this package.
 *
 * What this deliberately is: enough of the modern protocol to run the driver's command set
 * (`hello`/`ping`/`find`/`getMore`/`update`/`delete`/`drop`, plus `saslStart`/`saslContinue`)
 * against a mongod that speaks OP_MSG — every server since 3.6; `hello` asserts
 * `maxWireVersion >= 6` so an ancient daemon fails with a sentence instead of a parse error.
 * Supports plaintext TCP, certificate-verifying TLS (`tls: true`, `tls: { ca, ... }`,
 * `mongodb://...?tls=true`), and DNS SRV discovery (`mongodb+srv://`, which enables TLS by default).
 * Frames are length-prefixed, so the chunk-boundary reassembly that RESP needed a rewinding parser
 * for reduces to "wait until `messageLength` bytes have arrived"; replies are matched to requests
 * by `responseTo`, so pipelining is safe by construction rather than by reply-order convention.
 *
 * Auth is SCRAM-SHA-256 (RFC 5802 with MongoDB's `saslStart`/`saslContinue` envelope, all
 * primitives from `node:crypto`), the default and only mechanism mongod 4.0+ enables out of the
 * box. The server's signature is VERIFIED — a MITM that can't prove it holds the credential fails
 * the handshake. Stated limits: no SCRAM-SHA-1, no X.509, no compression, no multi-host replica-set
 * failover/reconnection — a dropped connection rejects every in-flight command and stays down,
 * exactly the RESP client's stance. A deployment past those limits injects its own
 * {@link MongoCommandClient}; the interface is the entire contract.
 */

/** Minimal DNS SRV record shape used when resolving `mongodb+srv://` seed lists. */
export interface MongoSrvRecord {
  readonly name: string;
  readonly port: number;
  readonly priority: number;
  readonly weight: number;
}

/** The injectable transport: one command document in, one reply document out. The transport owns
 * `$db` injection and rejects on `ok: 0`; write-level errors (`writeErrors`) are the CALLER's to
 * check, because a partially-applied bulk write is a reply, not a transport failure. */
export interface MongoCommandClient {
  command(database: string, command: Readonly<Record<string, unknown>>): Promise<BsonDocument>;
  close?(): Promise<void>;
}

/** Options for the default MongoDB wire-protocol connection of the MongoDB store. */
export interface MongoClientOptions {
  /**
   * Optional MongoDB connection URI (`mongodb://` or `mongodb+srv://`).
   * `mongodb+srv://` resolves `_mongodb._tcp.<host>` SRV (and optional TXT) records and enables
   * certificate-verifying TLS by default. Explicit option fields override URI values.
   */
  readonly url?: string;
  /**
   * Server host.
   *
   * @default "127.0.0.1"
   */
  readonly host?: string;
  /**
   * Server port.
   *
   * @default 27017
   */
  readonly port?: number;
  /** User name for SCRAM-SHA-256 authentication, performed before the first command when set. */
  readonly username?: string;
  /** Password for SCRAM-SHA-256 authentication, used only when `username` is set too. */
  readonly password?: string;
  /**
   * Database that holds the user. The default is where the official Docker image creates its root user.
   *
   * @default "admin"
   */
  readonly authSource?: string;
  /**
   * Encrypt the connection with TLS (`node:tls`). Pass `true` for default CA verification, an
   * object with `ca` / `cert` / `key` / `servername` / `rejectUnauthorized` / `minVersion`, or
   * `false` to explicitly disable TLS. Enabled automatically for `mongodb+srv://` or `?tls=true`.
   */
  readonly tls?: boolean | MemoryTlsOptions;
  /** Optional DNS SRV resolver override for `mongodb+srv://` (defaults to `node:dns/promises` `resolveSrv`). */
  readonly resolveSrv?: (hostname: string) => Promise<readonly MongoSrvRecord[]>;
  /** Optional DNS TXT resolver override for `mongodb+srv://` (defaults to `node:dns/promises` `resolveTxt`). */
  readonly resolveTxt?: (hostname: string) => Promise<readonly (readonly string[])[]>;
}

const OP_MSG = 2013;

/** Frame one command as an OP_MSG: 16-byte header, flagBits 0, one kind-0 section. */
export function encodeOpMsg(requestId: number, database: string, command: Readonly<Record<string, unknown>>): Buffer {
  const body = encodeBsonDocument({ ...command, $db: database });
  const out = Buffer.alloc(16 + 4 + 1 + body.length);
  out.writeInt32LE(out.length, 0);
  out.writeInt32LE(requestId, 4);
  out.writeInt32LE(0, 8); // responseTo
  out.writeInt32LE(OP_MSG, 12);
  out.writeUInt32LE(0, 16); // flagBits
  out.writeUInt8(0, 20); // section kind 0
  body.copy(out, 21);
  return out;
}

/** Decoded MongoDB reply containing its originating request id and BSON document. */
export interface MongoWireReply {
  readonly responseTo: number;
  readonly doc: BsonDocument;
}

/**
 * Incremental frame parser: `push` bytes in, take complete replies out. Exported for direct tests —
 * a frame split at an arbitrary TCP chunk boundary is the classic wire-client bug, and it must be
 * provable without a daemon on the CI host (the RESP parser's rule, one protocol up).
 */
export class MongoFrameParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): MongoWireReply[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const replies: MongoWireReply[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readInt32LE(0);
      if (length < 26) {
        throw new Error(`mongodb: frame length ${length} is below the OP_MSG minimum`);
      }
      if (this.buffer.length < length) {
        return replies;
      }
      const frame = this.buffer.subarray(0, length);
      this.buffer = this.buffer.subarray(length);
      const opCode = frame.readInt32LE(12);
      if (opCode !== OP_MSG) {
        throw new Error(`mongodb: unexpected opCode ${opCode} — OP_MSG expected (compression is never negotiated)`);
      }
      const flagBits = frame.readUInt32LE(16);
      const checksumPresent = (flagBits & 1) === 1;
      const kind = frame.readUInt8(20);
      if (kind !== 0) {
        throw new Error(`mongodb: unexpected section kind ${kind} in a reply`);
      }
      const body = checksumPresent ? frame.subarray(21, frame.length - 4) : frame.subarray(21);
      replies.push({ responseTo: frame.readInt32LE(8), doc: decodeBsonDocument(body).doc });
    }
    return replies;
  }
}

/* ------------------------------------------------------------ SCRAM-SHA-256 */

function scramEscapeUsername(username: string): string {
  return username.replaceAll("=", "=3D").replaceAll(",", "=2C");
}

function xorBuffers(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i += 1) {
    out[i] = (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return out;
}

function parseScramMessage(payload: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of payload.split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      out.set(part.slice(0, eq), part.slice(eq + 1));
    }
  }
  return out;
}

/** Run the SCRAM-SHA-256 conversation over an already-open command channel. Throws on any
 * deviation, including a server signature that does not verify. Usernames/passwords are used as
 * given (no SASLprep normalisation — ASCII credentials are unaffected; that limit is stated here
 * rather than discovered). */
async function authenticateScramSha256(
  send: (database: string, command: Record<string, unknown>) => Promise<BsonDocument>,
  authSource: string,
  username: string,
  password: string
): Promise<void> {
  const nonce = randomBytes(24).toString("base64");
  const clientFirstBare = `n=${scramEscapeUsername(username)},r=${nonce}`;
  const first = await send(authSource, {
    saslStart: 1,
    mechanism: "SCRAM-SHA-256",
    payload: Buffer.from(`n,,${clientFirstBare}`, "utf8")
  });
  const serverFirst = Buffer.from(first.payload as Uint8Array).toString("utf8");
  const fields = parseScramMessage(serverFirst);
  const combinedNonce = fields.get("r") ?? "";
  const salt = fields.get("s") ?? "";
  const iterations = Number(fields.get("i") ?? "0");
  if (!combinedNonce.startsWith(nonce) || salt.length === 0 || !Number.isInteger(iterations) || iterations < 1) {
    throw new Error("mongodb: malformed SCRAM server-first message");
  }
  const salted = pbkdf2Sync(password, Buffer.from(salt, "base64"), iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const withoutProof = `c=biws,r=${combinedNonce}`;
  const authMessage = `${clientFirstBare},${serverFirst},${withoutProof}`;
  const clientSignature = createHmac("sha256", storedKey).update(authMessage).digest();
  const proof = xorBuffers(clientKey, clientSignature).toString("base64");
  const second = await send(authSource, {
    saslContinue: 1,
    conversationId: first.conversationId as number,
    payload: Buffer.from(`${withoutProof},p=${proof}`, "utf8")
  });
  const serverFinal = parseScramMessage(Buffer.from(second.payload as Uint8Array).toString("utf8"));
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  const expected = createHmac("sha256", serverKey).update(authMessage).digest("base64");
  if (serverFinal.get("v") !== expected) {
    throw new Error("mongodb: SCRAM server signature did not verify — the server does not hold this credential");
  }
  let done = second.done === true;
  let conversationId = first.conversationId as number;
  while (!done) {
    const next = await send(authSource, { saslContinue: 1, conversationId, payload: Buffer.alloc(0) });
    done = next.done === true;
    conversationId = (next.conversationId as number) ?? conversationId;
  }
}

/* -------------------------------------------------------------- the client */

interface ParsedMongoConfig {
  readonly isSrv: boolean;
  readonly srvHostname?: string;
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly authSource?: string;
  readonly tls?: ResolvedMemoryTls;
}

function parseMongoConfig(options: MongoClientOptions): ParsedMongoConfig {
  const rawUrl = ownField(options, "url");
  let isSrv = false;
  let srvHostname: string | undefined;
  let urlHost: string | undefined;
  let urlPort: number | undefined;
  let urlUsername: string | undefined;
  let urlPassword: string | undefined;
  let urlAuthSource: string | undefined;
  let urlTls = false;
  let urlRejectUnauthorized: boolean | undefined;

  if (rawUrl !== undefined) {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "mongodb:" && parsed.protocol !== "mongodb+srv:") {
      throw new Error(`mongodb: unsupported URL scheme ${JSON.stringify(parsed.protocol)} (expected mongodb:// or mongodb+srv://)`);
    }
    isSrv = parsed.protocol === "mongodb+srv:";
    if (isSrv && parsed.port.length > 0) {
      throw new Error("mongodb: mongodb+srv:// URLs must not include an explicit port");
    }
    if (isSrv) {
      srvHostname = parsed.hostname;
    } else {
      urlHost = parsed.hostname || undefined;
      urlPort = parsed.port ? Number(parsed.port) : undefined;
    }
    urlUsername = decodeUrlCredential(parsed.username);
    urlPassword = decodeUrlCredential(parsed.password);
    urlAuthSource = parsed.searchParams.get("authSource") ?? undefined;
    const queryTls = parseBooleanQueryParam(parsed.searchParams.get("tls")) ?? parseBooleanQueryParam(parsed.searchParams.get("ssl"));
    urlTls = isSrv ? queryTls !== false : queryTls === true;
    const allowInvalid =
      parseBooleanQueryParam(parsed.searchParams.get("tlsAllowInvalidCertificates")) === true
      || parseBooleanQueryParam(parsed.searchParams.get("tlsInsecure")) === true;
    if (allowInvalid) {
      urlRejectUnauthorized = false;
    }
  }

  const explicitHost = ownField(options, "host");
  const host = explicitHost ?? urlHost ?? "127.0.0.1";
  const port = ownField(options, "port") ?? urlPort ?? 27017;
  const username = ownField(options, "username") ?? urlUsername;
  const password = ownField(options, "password") ?? urlPassword;
  const authSource = ownField(options, "authSource") ?? urlAuthSource;
  const tls = resolveMemoryTls(ownField(options, "tls"), urlTls, urlRejectUnauthorized);

  return {
    isSrv: isSrv && explicitHost === undefined,
    ...(srvHostname !== undefined ? { srvHostname } : {}),
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(authSource !== undefined ? { authSource } : {}),
    ...(tls !== undefined ? { tls } : {})
  };
}

interface ActiveMongoConnection {
  readonly socket: Socket;
  readonly write: (database: string, command: Record<string, unknown>) => Promise<BsonDocument>;
  readonly close: () => void;
}

function parseMongoHostPort(spec: string): { host: string; port: number } | undefined {
  const trimmed = spec.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end <= 1) return undefined;
    const host = trimmed.slice(1, end);
    const rest = trimmed.slice(end + 1);
    if (rest === "") return { host, port: 27017 };
    if (!rest.startsWith(":")) return undefined;
    const port = Number.parseInt(rest.slice(1), 10);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : undefined;
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon === -1) return { host: trimmed.replace(/\.$/, ""), port: 27017 };
  const host = trimmed.slice(0, colon).replace(/\.$/, "");
  const port = Number.parseInt(trimmed.slice(colon + 1), 10);
  return host && Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : undefined;
}

function isTlsCertificateError(error: unknown): boolean {
  const msg = error instanceof Error ? `${error.name} ${(error as NodeJS.ErrnoException).code ?? ""} ${error.message}` : String(error);
  return /self-signed|certificate|unable to verify|CERT_|ERR_TLS|SSL/i.test(msg);
}

function isNotWritablePrimaryError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /NotWritablePrimary|NotPrimaryNoSecondaryOk|NotMaster|PrimarySteppedDown|not master/i.test(msg);
}

/** The default transport: `node:net` / `node:tls`, lazy connect (with SRV primary discovery for `mongodb+srv://`), `hello` + SCRAM before the first user command. */
export function createMongoWireClient(options: MongoClientOptions = {}): MongoCommandClient {
  const config = parseMongoConfig(options);
  let activeConn: ActiveMongoConnection | undefined;
  let closed = false;
  let resolvedAuthSource: string | undefined = ownField(config, "authSource");

  const openConnection = (targetHost: string, targetPort: number): Promise<ActiveMongoConnection> => {
    const parser = new MongoFrameParser();
    const waiters = new Map<number, { resolve: (doc: BsonDocument) => void; reject: (error: Error) => void }>();
    let requestId = 0;
    let connClosed = false;

    const failAll = (error: Error): void => {
      for (const waiter of waiters.values()) {
        waiter.reject(error);
      }
      waiters.clear();
    };

    return new Promise<ActiveMongoConnection>((resolve, reject) => {
      let settled = false;
      const created = connectMemorySocket({
        host: targetHost,
        port: targetPort,
        ...(config.tls !== undefined ? { tls: config.tls } : {}),
        onData: (chunk: Buffer) => {
          let replies: MongoWireReply[];
          try {
            replies = parser.push(chunk);
          } catch (error) {
            failAll(error instanceof Error ? error : new Error(String(error)));
            created.destroy();
            return;
          }
          for (const reply of replies) {
            const waiter = waiters.get(reply.responseTo);
            if (waiter === undefined) {
              continue; // a reply nobody asked for would be a protocol desync; drop rather than crash
            }
            waiters.delete(reply.responseTo);
            const ok = reply.doc.ok;
            if (ok === 1 || ok === 1n || ok === true) {
              waiter.resolve(reply.doc);
            } else {
              const message = typeof reply.doc.errmsg === "string" ? reply.doc.errmsg : `command failed (ok: ${String(ok)})`;
              const codeName = typeof reply.doc.codeName === "string" ? ` [${reply.doc.codeName}]` : "";
              waiter.reject(new Error(`mongodb: ${message}${codeName}`));
            }
          }
        },
        onError: (error: Error) => {
          failAll(error);
          if (!settled) {
            settled = true;
            reject(error);
          }
        },
        onClose: () => {
          if (!connClosed && !closed) {
            failAll(new Error("mongodb: connection closed"));
          }
          if (!settled) {
            settled = true;
            reject(new Error("mongodb: connection closed"));
          }
        },
        onReady: (ready: Socket) => {
          if (settled) return;
          settled = true;
          resolve({
            socket: ready,
            write: (database: string, command: Record<string, unknown>): Promise<BsonDocument> => {
              requestId += 1;
              const id = requestId;
              return new Promise<BsonDocument>((res, rej) => {
                waiters.set(id, { resolve: res, reject: rej });
                ready.write(encodeOpMsg(id, database, command));
              });
            },
            close: () => {
              connClosed = true;
              failAll(new Error("mongodb: connection closed"));
              ready.end();
              ready.destroy();
            }
          });
        }
      });
    });
  };

  const probeHello = async (conn: ActiveMongoConnection): Promise<BsonDocument> => {
    const hello = await conn.write("admin", { hello: 1 });
    const wire = typeof hello.maxWireVersion === "number" ? hello.maxWireVersion : Number(hello.maxWireVersion ?? 0);
    if (wire < 6) {
      throw new Error(`mongodb: server maxWireVersion ${wire} predates OP_MSG (3.6) — this client cannot speak to it`);
    }
    return hello;
  };

  const connectAndDiscover = async (): Promise<{ conn: ActiveMongoConnection; hello: BsonDocument }> => {
    if (!config.isSrv || config.srvHostname === undefined) {
      const conn = await openConnection(config.host, config.port);
      try {
        const hello = await probeHello(conn);
        return { conn, hello };
      } catch (error) {
        conn.close();
        throw error;
      }
    }

    const srvFn = ownField(options, "resolveSrv") ?? dnsResolveSrv;
    const records = await srvFn(`_mongodb._tcp.${config.srvHostname}`);
    if (records.length === 0) {
      throw new Error(`mongodb: DNS SRV lookup for _mongodb._tcp.${config.srvHostname} returned no targets`);
    }
    if (resolvedAuthSource === undefined) {
      const txtFn = ownField(options, "resolveTxt") ?? dnsResolveTxt;
      try {
        const txtRecords = await txtFn(config.srvHostname);
        const joined = txtRecords.map((chunks) => chunks.join("")).join("&");
        const txtParams = new URLSearchParams(joined);
        const txtAuthSource = txtParams.get("authSource");
        if (txtAuthSource) {
          resolvedAuthSource = txtAuthSource;
        }
      } catch {
        // TXT records are optional in the MongoDB SRV seedlist specification.
      }
    }

    const ordered = [...records].sort((a, b) => a.priority - b.priority || b.weight - a.weight);
    const queue: Array<{ host: string; port: number }> = ordered.map((record) => ({
      host: record.name.replace(/\.$/, ""),
      port: record.port
    }));
    const tried = new Set<string>();
    let tlsError: Error | undefined;
    let lastError: Error | undefined;

    while (queue.length > 0) {
      const target = queue.shift()!;
      const key = `${target.host}:${target.port}`;
      if (tried.has(key)) continue;
      tried.add(key);

      let conn: ActiveMongoConnection;
      try {
        conn = await openConnection(target.host, target.port);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (isTlsCertificateError(err) && tlsError === undefined) tlsError = err;
        lastError = err;
        continue;
      }

      let hello: BsonDocument;
      try {
        hello = await probeHello(conn);
      } catch (error) {
        conn.close();
        const err = error instanceof Error ? error : new Error(String(error));
        lastError = err;
        continue;
      }

      const isPrimary = hello.isWritablePrimary === true || hello.ismaster === true;
      const isSecondary = hello.isWritablePrimary === false || hello.secondary === true;
      if (isPrimary || (!isSecondary && typeof hello.primary !== "string")) {
        return { conn, hello };
      }

      // Secondary or non-writable replica-set member: enqueue declared primary first (if any) and close this socket.
      if (typeof hello.primary === "string") {
        const primaryTarget = parseMongoHostPort(hello.primary);
        if (primaryTarget !== undefined && !tried.has(`${primaryTarget.host}:${primaryTarget.port}`)) {
          queue.unshift(primaryTarget);
        }
      }
      if (Array.isArray(hello.hosts)) {
        for (const member of hello.hosts) {
          if (typeof member !== "string") continue;
          const parsedMember = parseMongoHostPort(member);
          if (parsedMember !== undefined && !tried.has(`${parsedMember.host}:${parsedMember.port}`)) {
            queue.push(parsedMember);
          }
        }
      }
      conn.close();
      lastError = new Error(`mongodb: ${target.host}:${target.port} is not a writable primary [NotWritablePrimary]`);
    }

    throw tlsError ?? lastError ?? new Error(`mongodb: no writable primary found for SRV seedlist ${config.srvHostname} [NotWritablePrimary]`);
  };

  /** A refused handshake leaves a connection no command can use. Reject what is pending with the
   * handshake's own error, then drop the socket so it cannot hold the event loop open. */
  const abandon = (): void => {
    activeConn?.close();
    activeConn = undefined;
    handshake = undefined;
  };

  let handshake: Promise<ActiveMongoConnection> | undefined;
  const ensureHandshake = (): Promise<ActiveMongoConnection> => {
    handshake ??= (async (): Promise<ActiveMongoConnection> => {
      try {
        const { conn } = await connectAndDiscover();
        activeConn = conn;
        const username = ownField(config, "username");
        const password = ownField(config, "password");
        if (username !== undefined && password !== undefined) {
          await authenticateScramSha256(conn.write, resolvedAuthSource ?? "admin", username, password);
        }
        return conn;
      } catch (error) {
        abandon();
        throw error;
      }
    })();
    return handshake;
  };

  return {
    async command(database: string, command: Readonly<Record<string, unknown>>): Promise<BsonDocument> {
      const conn = await ensureHandshake();
      try {
        return await conn.write(database, { ...command });
      } catch (error) {
        // On replica-set step-down / NotWritablePrimary for mongodb+srv://, rediscover primary and retry once.
        if (config.isSrv && isNotWritablePrimaryError(error) && !closed) {
          abandon();
          const refreshed = await ensureHandshake();
          return refreshed.write(database, { ...command });
        }
        throw error;
      }
    },
    async close(): Promise<void> {
      closed = true;
      abandon();
    }
  };
}
