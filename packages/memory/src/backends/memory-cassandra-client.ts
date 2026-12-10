import { createConnection, type Socket } from "node:net";

import {
  CQL_OPCODE,
  CqlFrameParser,
  decodeCqlAuthenticateBody,
  decodeCqlResult,
  encodeCqlAuthResponseBody,
  encodeCqlFrame,
  encodeCqlQueryBody,
  encodeCqlStartupBody,
  type CqlResponseFrame,
  type CqlResult
} from "./memory-cassandra-frames.js";

/**
 * A MINIMAL CQL v4 CLIENT for the Cassandra memory backend — the RESP2/OP_MSG decision at a third
 * wire protocol: Cassandra speaks the CQL native protocol over TCP, not HTTP, so "injectable
 * fetch" becomes an injectable STATEMENT transport with a default built on `node:net`. Zero new
 * dependencies to audit and version; the `cassandra-driver` SDK tree is exactly what the product
 * boundary refuses to hand every consumer of this package.
 *
 * What this deliberately is: enough of protocol v4 to run the driver's statement set (DDL,
 * INSERT/SELECT/DELETE with positional values) against any server that answers a v4 STARTUP —
 * Cassandra 3.x through 5.x. Frames are length-prefixed and replies carry the request's stream id,
 * so pipelining is safe by construction rather than by reply-order convention (the MongoDB
 * client's property, not RESP's).
 *
 * Stated limits, decided rather than discovered: no PREPARE (unprepared QUERY only — the all-text
 * schema makes re-parse cheap and deletes the statement-cache lifecycle), no paging (a paged
 * response THROWS, see the frames module), no TLS, no compression, no topology discovery or
 * reconnection — a dropped connection rejects every in-flight statement and stays down, exactly
 * the RESP and OP_MSG clients' stance. Consistency is fixed at ONE: the deployment shape every
 * memory driver states is single-writer against a reachable server, and a cluster wanting QUORUM
 * injects its own {@link CassandraCqlClient}; the interface is the entire contract. Auth is
 * SASL PLAIN (PasswordAuthenticator) when credentials are given. The default daemon runs
 * AllowAllAuthenticator, so the docker suite's PasswordAuthenticator block runs against a node
 * that `scripts/memory-live/run-sql-stores.sh cassandra` restarts with the authenticator on.
 */

/** The injectable transport: one CQL statement in (positional text values), one result out. */
export interface CassandraCqlClient {
  execute(query: string, values?: readonly (string | null)[]): Promise<CqlResult>;
  close?(): Promise<void>;
}

/** Options for the default CQL connection of the Cassandra store. */
export interface CassandraClientOptions {
  /**
   * Server host.
   *
   * @default "127.0.0.1"
   */
  readonly host?: string;
  /**
   * Server port.
   *
   * @default 9042
   */
  readonly port?: number;
  /** User name for SASL PLAIN authentication, sent when the server asks for authentication. */
  readonly username?: string;
  /**
   * Password for SASL PLAIN authentication, used with `username`. When the server asks for authentication and
   * either is missing, the connection fails.
   */
  readonly password?: string;
}

/** The default transport: `node:net`, lazy connect, STARTUP (+AUTH) before the first statement. */
export function createCassandraCqlClient(options: CassandraClientOptions = {}): CassandraCqlClient {
  const parser = new CqlFrameParser();
  const waiters = new Map<number, { resolve: (frame: CqlResponseFrame) => void; reject: (error: Error) => void }>();
  let nextStream = 0;
  let socket: Socket | undefined;
  let connecting: Promise<Socket> | undefined;
  let closed = false;

  const failAll = (error: Error): void => {
    for (const waiter of waiters.values()) {
      waiter.reject(error);
    }
    waiters.clear();
  };

  const connect = (): Promise<Socket> => {
    connecting ??= new Promise<Socket>((resolve, reject) => {
      const created = createConnection({ host: ownField(options, "host") ?? "127.0.0.1", port: ownField(options, "port") ?? 9042 });
      created.on("data", (chunk: Buffer) => {
        let frames: CqlResponseFrame[];
        try {
          frames = parser.push(chunk);
        } catch (error) {
          failAll(error instanceof Error ? error : new Error(String(error)));
          created.destroy();
          return;
        }
        for (const frame of frames) {
          const waiter = waiters.get(frame.stream);
          if (waiter === undefined) {
            continue; // stream -1 events (never REGISTERed for) or a desync; drop rather than crash
          }
          waiters.delete(frame.stream);
          waiter.resolve(frame);
        }
      });
      created.on("error", (error: Error) => {
        failAll(error);
        reject(error);
      });
      created.on("close", () => {
        if (!closed) {
          failAll(new Error("cassandra: connection closed"));
        }
      });
      created.once("connect", () => {
        socket = created;
        resolve(created);
      });
    });
    return connecting;
  };

  const send = async (opcode: number, body: Buffer): Promise<CqlResponseFrame> => {
    const active = socket ?? (await connect());
    nextStream = nextStream >= 32_000 ? 1 : nextStream + 1;
    const stream = nextStream;
    return new Promise<CqlResponseFrame>((resolve, reject) => {
      waiters.set(stream, { resolve, reject });
      active.write(encodeCqlFrame(opcode, stream, body));
    });
  };

  /** A refused handshake leaves a connection no statement can use. Reject what is pending with the
   * handshake's own error, then drop the socket so it cannot hold the event loop open. */
  const abandon = (error: unknown): void => {
    failAll(error instanceof Error ? error : new Error(String(error)));
    closed = true;
    socket?.destroy();
    socket = undefined;
  };

  /** STARTUP, then AUTH_RESPONSE when the server asks for credentials. Throws on any refusal. */
  const startup = async (): Promise<void> => {
    const greeted = await send(CQL_OPCODE.STARTUP, encodeCqlStartupBody());
    if (greeted.opcode === CQL_OPCODE.READY) {
      return;
    }
    if (greeted.opcode === CQL_OPCODE.AUTHENTICATE) {
      const authenticator = decodeCqlAuthenticateBody(greeted);
      if (ownField(options, "username") === undefined || ownField(options, "password") === undefined) {
        throw new Error(`cassandra: server demands authentication (${authenticator}) and no credentials were given`);
      }
      const answered = await send(CQL_OPCODE.AUTH_RESPONSE, encodeCqlAuthResponseBody(ownField(options, "username")!, ownField(options, "password")!));
      if (answered.opcode === CQL_OPCODE.AUTH_SUCCESS) {
        return;
      }
      if (answered.opcode === CQL_OPCODE.ERROR) {
        decodeCqlResult(answered); // throws the server's own error message
      }
      // SASL PLAIN never challenges; a challenge means a non-password authenticator is installed.
      throw new Error(`cassandra: authentication with ${authenticator} did not complete (opcode 0x${answered.opcode.toString(16)})`);
    }
    if (greeted.opcode === CQL_OPCODE.ERROR) {
      decodeCqlResult(greeted); // throws — e.g. a protocol-version refusal names itself here
    }
    throw new Error(`cassandra: unexpected STARTUP reply opcode 0x${greeted.opcode.toString(16)}`);
  };

  let handshake: Promise<void> | undefined;
  const ensureHandshake = (): Promise<void> => {
    handshake ??= startup().catch((error: unknown) => {
      abandon(error);
      throw error;
    });
    return handshake;
  };

  return {
    async execute(query: string, values: readonly (string | null)[] = []): Promise<CqlResult> {
      await ensureHandshake();
      return decodeCqlResult(await send(CQL_OPCODE.QUERY, encodeCqlQueryBody(query, values)));
    },
    async close(): Promise<void> {
      closed = true;
      socket?.end();
      socket?.destroy();
      socket = undefined;
    }
  };
}
import { ownField } from "../internal/own-fields.js";
