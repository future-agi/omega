import { type Socket } from "node:net";
import { ownField } from "../internal/own-fields.js";
import {
  connectMemorySocket,
  decodeUrlCredential,
  parseBooleanQueryParam,
  resolveMemoryTls,
  type MemoryTlsOptions,
  type ResolvedMemoryTls
} from "./memory-tls.js";

/**
 * A MINIMAL RESP2 CLIENT for the Redis and FalkorDB memory backends — the same "no SDK" decision
 * the pgvector, Qdrant and Chroma drivers made, one protocol down: Redis speaks RESP over TCP or
 * TLS, not HTTP, so "injectable fetch" becomes an injectable COMMAND transport with a default built
 * on `node:net` / `node:tls`. Zero new dependencies to audit and version.
 *
 * What this deliberately is: enough RESP2 to run the driver's command set (HSET/HGET/HMGET/
 * HGETALL/HKEYS/HDEL/DEL/AUTH/SELECT/PING/GRAPH.QUERY) against any Redis-protocol server, over
 * plaintext TCP or certificate-verifying TLS (`tls: true`, `tls: { ca, ... }`, or `rediss://`).
 * Commands are pipelined on one socket — replies arrive strictly in request order, which is RESP's
 * own guarantee and was verified against a live redis:7 (50 pipelined reads, ordered) rather than
 * assumed. The reply parser was likewise verified across TCP chunk boundaries with a ~1MB
 * `HGETALL` (500 × 2KB fields, every value intact) — length-prefixed bulk strings split
 * mid-buffer are the one classic RESP client bug, so the parser rewinds to the frame start
 * whenever a frame is incomplete and re-parses when more bytes arrive.
 *
 * What this deliberately is NOT: RESP3, pub/sub, cluster redirects, reconnection. A dropped
 * connection rejects every in-flight command and stays down — the driver's caller decides
 * whether to reopen, exactly as a dropped pg connection does. Single-connection, single-writer:
 * the deployment shape the memory drivers already state.
 */

/** What a Redis reply parses to. Error replies REJECT the command's promise; they never appear here. */
export type RedisReply = string | number | null | RedisReply[];

/** The injectable transport: one command in, one reply out, order preserved. */
export interface RedisCommandClient {
  send(...args: readonly string[]): Promise<RedisReply>;
  close?(): Promise<void>;
}

/** Options for the default Redis-protocol (RESP) connection of the Redis and FalkorDB stores. */
export interface RedisClientOptions {
  /**
   * Optional Redis connection URL (`redis://` or `rediss://`), e.g.
   * `rediss://user:pass@redis.example.com:6380/0`. `rediss://` enables certificate-verifying TLS
   * automatically. Explicit option fields (`host`, `port`, `username`, `password`, `database`, `tls`)
   * override values parsed from `url`.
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
   * @default 6379
   */
  readonly port?: number;
  /** User name, sent as `AUTH <username> <password>` before the first command when `password` is set too. */
  readonly username?: string;
  /**
   * Password, sent with `AUTH` before the first command (with `username` when that is set). When omitted, no
   * `AUTH` is sent.
   */
  readonly password?: string;
  /** Logical database, sent as `SELECT n` before the first command when set. */
  readonly database?: number;
  /**
   * Encrypt the connection with TLS (`node:tls`). Pass `true` for default CA verification, an
   * object with `ca` / `cert` / `key` / `servername` / `rejectUnauthorized` / `minVersion`, or
   * `false` to explicitly disable TLS. Also enabled automatically by a `rediss://` URL.
   */
  readonly tls?: boolean | MemoryTlsOptions;
}

/** Encode one command as a RESP array of bulk strings — the only request shape RESP2 needs. */
export function encodeRespCommand(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const payload = Buffer.from(arg);
    parts.push(Buffer.from(`$${payload.length}\r\n`), payload, Buffer.from("\r\n"));
  }
  return Buffer.concat(parts);
}

/** The "frame incomplete, rewind and wait for more bytes" sentinel. Internal to the parser. */
const INCOMPLETE = Symbol("resp-incomplete");

/** An error reply (`-ERR …`). Carried as a value internally so array parsing can nest it; the
 * client surfaces it as a rejection. */
class RedisErrorReply {
  constructor(readonly message: string) {}
}

/**
 * Incremental RESP2 reply parser. `push` bytes in, take complete replies out. Exported for direct
 * tests: the chunk-boundary behaviour is the part of a RESP client that must be provable without
 * a daemon on the CI host.
 */
export class RespReplyParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): (RedisReply | RedisErrorReply)[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const replies: (RedisReply | RedisErrorReply)[] = [];
    for (;;) {
      const saved = this.buffer;
      const value = this.tryParse();
      if (value === INCOMPLETE) {
        this.buffer = saved;
        return replies;
      }
      replies.push(value);
    }
  }

  private line(): string | typeof INCOMPLETE {
    const end = this.buffer.indexOf("\r\n");
    if (end === -1) {
      return INCOMPLETE;
    }
    const text = this.buffer.subarray(0, end).toString();
    this.buffer = this.buffer.subarray(end + 2);
    return text;
  }

  private tryParse(): RedisReply | RedisErrorReply | typeof INCOMPLETE {
    if (this.buffer.length === 0) {
      return INCOMPLETE;
    }
    const saved = this.buffer;
    const type = String.fromCharCode(this.buffer[0] ?? 0);
    this.buffer = this.buffer.subarray(1);
    const head = this.line();
    if (head === INCOMPLETE) {
      this.buffer = saved;
      return INCOMPLETE;
    }
    switch (type) {
      case "+":
        return head;
      case "-":
        return new RedisErrorReply(head);
      case ":":
        return Number(head);
      case "$": {
        const length = Number(head);
        if (length === -1) {
          return null;
        }
        if (this.buffer.length < length + 2) {
          this.buffer = saved;
          return INCOMPLETE;
        }
        const value = this.buffer.subarray(0, length).toString();
        this.buffer = this.buffer.subarray(length + 2);
        return value;
      }
      case "*": {
        const count = Number(head);
        if (count === -1) {
          return null;
        }
        const items: RedisReply[] = [];
        for (let i = 0; i < count; i += 1) {
          const item = this.tryParse();
          if (item === INCOMPLETE) {
            this.buffer = saved;
            return INCOMPLETE;
          }
          if (item instanceof RedisErrorReply) {
            // An error nested in an array (e.g. a failed EXEC element) — carry the message; the
            // driver's command set never produces one, and inventing a rejection for a sibling
            // element's success would desynchronise the pipeline.
            items.push(item.message);
            continue;
          }
          items.push(item);
        }
        return items;
      }
      default:
        throw new Error(`unsupported RESP reply type ${JSON.stringify(type)} — RESP2 expected`);
    }
  }
}

interface ResolvedRedisTarget {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly database?: number;
  readonly tls?: ResolvedMemoryTls;
}

function resolveRedisTarget(options: RedisClientOptions): ResolvedRedisTarget {
  const rawUrl = ownField(options, "url");
  let urlHost: string | undefined;
  let urlPort: number | undefined;
  let urlUsername: string | undefined;
  let urlPassword: string | undefined;
  let urlDatabase: number | undefined;
  let urlTls = false;

  if (rawUrl !== undefined) {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
      throw new Error(`redis: unsupported URL scheme ${JSON.stringify(parsed.protocol)} (expected redis:// or rediss://)`);
    }
    urlHost = parsed.hostname || undefined;
    urlPort = parsed.port ? Number(parsed.port) : undefined;
    urlUsername = decodeUrlCredential(parsed.username);
    urlPassword = decodeUrlCredential(parsed.password);
    const dbSegment = parsed.pathname.replace(/^\/+/, "");
    if (dbSegment.length > 0) {
      const dbNum = Number(dbSegment);
      if (!Number.isInteger(dbNum) || dbNum < 0) {
        throw new Error(`redis: invalid database number in URL path ${JSON.stringify(parsed.pathname)}`);
      }
      urlDatabase = dbNum;
    }
    const queryTls = parseBooleanQueryParam(parsed.searchParams.get("tls")) ?? parseBooleanQueryParam(parsed.searchParams.get("ssl"));
    urlTls = parsed.protocol === "rediss:" ? queryTls !== false : queryTls === true;
  }

  const host = ownField(options, "host") ?? urlHost ?? "127.0.0.1";
  const port = ownField(options, "port") ?? urlPort ?? 6379;
  const username = ownField(options, "username") ?? urlUsername;
  const password = ownField(options, "password") ?? urlPassword;
  const database = ownField(options, "database") ?? urlDatabase;
  const tls = resolveMemoryTls(ownField(options, "tls"), urlTls);

  return {
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(database !== undefined ? { database } : {}),
    ...(tls !== undefined ? { tls } : {})
  };
}

/** The default transport: `node:net` / `node:tls`, lazy connect, AUTH/SELECT before the first user command. */
export function createRedisRespClient(options: RedisClientOptions = {}): RedisCommandClient {
  const target = resolveRedisTarget(options);
  const parser = new RespReplyParser();
  const waiters: { resolve: (reply: RedisReply) => void; reject: (error: Error) => void }[] = [];
  let socket: Socket | undefined;
  let connecting: Promise<Socket> | undefined;
  let closed = false;

  const failAll = (error: Error): void => {
    for (const waiter of waiters.splice(0)) {
      waiter.reject(error);
    }
  };

  const connect = (): Promise<Socket> => {
    if (connecting !== undefined) {
      return connecting;
    }
    connecting = new Promise<Socket>((resolve, reject) => {
      connectMemorySocket({
        host: target.host,
        port: target.port,
        ...(target.tls !== undefined ? { tls: target.tls } : {}),
        onData: (chunk: Buffer) => {
          for (const reply of parser.push(chunk)) {
            const waiter = waiters.shift();
            if (waiter === undefined) {
              continue; // a reply nobody asked for would be a protocol desync; drop rather than crash
            }
            if (reply instanceof RedisErrorReply) {
              waiter.reject(new Error(`redis: ${reply.message}`));
            } else {
              waiter.resolve(reply);
            }
          }
        },
        onError: (error: Error) => {
          failAll(error);
          reject(error);
        },
        onClose: () => {
          if (!closed) {
            failAll(new Error("redis: connection closed"));
          }
        },
        onReady: (created: Socket) => {
          socket = created;
          resolve(created);
        }
      });
    });
    return connecting;
  };

  const write = async (args: readonly string[]): Promise<RedisReply> => {
    const active = socket ?? (await connect());
    return new Promise<RedisReply>((resolve, reject) => {
      waiters.push({ resolve, reject });
      active.write(encodeRespCommand(args));
    });
  };

  /** A refused handshake leaves a connection no command can use. Reject what is pending with the
   * handshake's own error, then drop the socket so it cannot hold the event loop open. */
  const abandon = (error: unknown): void => {
    failAll(error instanceof Error ? error : new Error(String(error)));
    closed = true;
    socket?.destroy();
    socket = undefined;
  };

  let handshake: Promise<void> | undefined;
  const ensureHandshake = (): Promise<void> => {
    handshake ??= (async () => {
      try {
        const username = ownField(target, "username");
        const password = ownField(target, "password");
        const database = ownField(target, "database");
        if (password !== undefined) {
          await write(username !== undefined ? ["AUTH", username, password] : ["AUTH", password]);
        }
        if (database !== undefined) {
          await write(["SELECT", String(database)]);
        }
      } catch (error) {
        abandon(error);
        throw error;
      }
    })();
    return handshake;
  };

  return {
    async send(...args: readonly string[]): Promise<RedisReply> {
      await ensureHandshake();
      return write(args);
    },
    async close(): Promise<void> {
      closed = true;
      socket?.end();
      socket?.destroy();
      socket = undefined;
    }
  };
}
