import { type Socket } from "node:net";

import { ownField } from "../internal/own-fields.js";
import {
  BOLT_MAGIC,
  BOLT_REQUEST,
  BOLT_RESPONSE,
  BoltChunkReader,
  boltFailureMessage,
  boltVersionProposal,
  decodeBoltMessage,
  encodeBoltRequest,
  parseBoltVersion,
  type BoltMessage,
  type BoltValue
} from "./memory-bolt-packstream.js";
import {
  connectMemorySocket,
  decodeUrlCredential,
  parseBooleanQueryParam,
  resolveMemoryTls,
  type MemoryTlsOptions,
  type ResolvedMemoryTls
} from "./memory-tls.js";

/**
 * A MINIMAL BOLT CLIENT for the Memgraph memory backend — the RESP2/OP_MSG/CQL decision at a
 * FOURTH wire protocol. Memgraph serves Bolt and nothing else: there is no HTTP data plane to
 * reach it through (which is exactly why its sibling `memory-neo4j.ts` does NOT use this client —
 * Neo4j publishes a supported REST Query API, so the hand-rolled transport is not the cheapest
 * door there and is not used there). Zero new dependencies: the `neo4j-driver` package tree is
 * what the product boundary refuses to hand every consumer of this package.
 *
 * What this deliberately is: enough of Bolt 4.4 to run the driver's statement set — handshake,
 * `HELLO`, then auto-commit `RUN` + `PULL {n:-1}` — against any server that negotiates 4.4, over
 * plaintext TCP or certificate-verifying TLS (`tls: true`, `tls: { ca, ... }`, or `bolt+s://`).
 *
 * ## The two properties this client has that its RESP sibling does not have to think about
 *
 *  - **Bolt carries no request identifier.** Replies are matched by ORDER, like RESP, but unlike
 *    RESP one request produces a VARIABLE number of replies (`RUN` → SUCCESS, then a RECORD per
 *    row, then a summary SUCCESS). So statements are SERIALIZED through a promise chain rather
 *    than pipelined: with no stream id there is no safe way to interleave two of them, and a
 *    client that pretends otherwise desynchronises on the first multi-row result.
 *  - **A FAILURE poisons the connection.** After a FAILURE the server IGNOREs every subsequent
 *    message until it receives `RESET`. A client that omits the RESET turns one bad statement into
 *    a permanently dead connection that reports nothing but `IGNORED` — so the failure path sends
 *    RESET and waits for its SUCCESS before rejecting, and the caller gets a usable connection
 *    back along with the server's own error text.
 *
 * Stated limits, decided rather than discovered: no routing/cluster discovery, no explicit
 * transactions, no result streaming (`PULL {n:-1}` takes everything), no reconnection — a dropped
 * connection rejects every in-flight statement and stays down, exactly the RESP, OP_MSG and CQL
 * clients' stance. Single-connection, single-writer: the deployment shape the memory drivers
 * already state.
 */

/** The injectable transport: one Cypher statement in, its column names and rows out. */
export interface BoltQueryClient {
  run(statement: string, parameters?: Readonly<Record<string, unknown>>): Promise<BoltRunResult>;
  close?(): Promise<void>;
}

/** Bolt result field names and corresponding positional row values. */
export interface BoltRunResult {
  readonly fields: readonly string[];
  readonly values: readonly (readonly BoltValue[])[];
}

/** Options for the default Bolt connection used by the Memgraph store. */
export interface BoltClientOptions {
  /**
   * Optional Bolt connection URL (`bolt://`, `bolt+s://`, `bolt+ssc://`, `neo4j://`, `neo4j+s://`,
   * or `neo4j+ssc://`). `+s://` enables certificate-verifying TLS; `+ssc://` enables TLS with
   * `rejectUnauthorized: false` per the Bolt URI specification. Explicit option fields override URL values.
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
   * @default 7687
   */
  readonly port?: number;
  /**
   * User name, sent in the Bolt `HELLO` message with the `basic` scheme when set; otherwise the scheme is
   * `none`. Memgraph's stock image runs without authentication.
   */
  readonly username?: string;
  /** Password for the `basic` scheme, used only when `username` is set too. */
  readonly password?: string;
  /**
   * User agent announced in the Bolt `HELLO` message; servers log it.
   *
   * @default "omega-memory/1.0"
   */
  readonly userAgent?: string;
  /**
   * How long to wait for the connection handshake, in milliseconds, before failing.
   *
   * @default 5000
   */
  readonly connectTimeoutMs?: number;
  /**
   * Encrypt the connection with TLS (`node:tls`). Pass `true` for default CA verification, an
   * object with `ca` / `cert` / `key` / `servername` / `rejectUnauthorized` / `minVersion`, or
   * `false` to explicitly disable TLS.
   */
  readonly tls?: boolean | MemoryTlsOptions;
}

interface ResolvedBoltTarget {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly tls?: ResolvedMemoryTls;
}

const BOLT_SCHEMES = new Set(["bolt:", "bolt+s:", "bolt+ssc:", "neo4j:", "neo4j+s:", "neo4j+ssc:"]);

function resolveBoltTarget(options: BoltClientOptions): ResolvedBoltTarget {
  const rawUrl = ownField(options, "url");
  let urlHost: string | undefined;
  let urlPort: number | undefined;
  let urlUsername: string | undefined;
  let urlPassword: string | undefined;
  let urlTls = false;
  let urlRejectUnauthorized: boolean | undefined;

  if (rawUrl !== undefined) {
    const parsed = new URL(rawUrl);
    if (!BOLT_SCHEMES.has(parsed.protocol)) {
      throw new Error(`memgraph: unsupported URL scheme ${JSON.stringify(parsed.protocol)} (expected bolt://, bolt+s://, bolt+ssc://, neo4j://, neo4j+s://, or neo4j+ssc://)`);
    }
    urlHost = parsed.hostname || undefined;
    urlPort = parsed.port ? Number(parsed.port) : undefined;
    urlUsername = decodeUrlCredential(parsed.username);
    urlPassword = decodeUrlCredential(parsed.password);
    const queryTls = parseBooleanQueryParam(parsed.searchParams.get("tls")) ?? parseBooleanQueryParam(parsed.searchParams.get("ssl"));
    const tlsScheme = parsed.protocol.endsWith("+s:") || parsed.protocol.endsWith("+ssc:");
    urlTls = tlsScheme ? queryTls !== false : queryTls === true;
    if (parsed.protocol.endsWith("+ssc:")) {
      urlRejectUnauthorized = false;
    }
  }

  const host = ownField(options, "host") ?? urlHost ?? "127.0.0.1";
  const port = ownField(options, "port") ?? urlPort ?? 7687;
  const username = ownField(options, "username") ?? urlUsername;
  const password = ownField(options, "password") ?? urlPassword;
  const tls = resolveMemoryTls(ownField(options, "tls"), urlTls, urlRejectUnauthorized);

  return {
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(tls !== undefined ? { tls } : {})
  };
}

/** The versions offered, most preferred first. 4.4 is the one this subset implements; the 5.x
 * proposals are offered so a server that only speaks 5.x is REFUSED loudly at the handshake rather
 * than half-driven by a client that guessed. */
const PROPOSED: ReadonlyArray<readonly [number, number]> = [
  [4, 4],
  [4, 3],
  [4, 2],
  [4, 1]
];

/** Create a lazy TCP or TLS Bolt 4.x client that serializes statements. */
export function createBoltQueryClient(options: BoltClientOptions = {}): BoltQueryClient {
  const target = resolveBoltTarget(options);
  const reader = new BoltChunkReader();
  /** Messages that have arrived and not yet been consumed by the statement in flight. */
  let inbox: BoltMessage[] = [];
  let notify: (() => void) | undefined;
  let failure: Error | undefined;
  let socket: Socket | undefined;
  let connecting: Promise<Socket> | undefined;
  let closed = false;
  /** Statements are serialized: Bolt has no request id, so two in flight cannot be told apart. */
  let chain: Promise<unknown> = Promise.resolve();

  const fail = (error: Error): void => {
    failure ??= error;
    notify?.();
  };

  const nextMessage = async (): Promise<BoltMessage> => {
    for (;;) {
      if (inbox.length > 0) {
        return inbox.shift() as BoltMessage;
      }
      if (failure !== undefined) {
        throw failure;
      }
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
      notify = undefined;
    }
  };

  const handshake = (created: Socket): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let greeting = Buffer.alloc(0);
      const timer = setTimeout(() => reject(new Error("memgraph: no Bolt handshake reply")), options.connectTimeoutMs ?? 5000);
      const onData = (chunk: Buffer): void => {
        greeting = Buffer.concat([greeting, chunk]);
        if (greeting.length < 4) {
          return;
        }
        clearTimeout(timer);
        created.off("data", onData);
        const { major, minor } = parseBoltVersion(greeting);
        if (major !== 4) {
          reject(
            new Error(
              `memgraph: the server negotiated Bolt ${major}.${minor}; this bounded client implements 4.x only (5.1+ splits auth into HELLO+LOGON)`
            )
          );
          return;
        }
        // Anything the server sent past the 4-byte greeting is already message framing.
        for (const payload of reader.push(greeting.subarray(4))) {
          inbox.push(decodeBoltMessage(payload));
        }
        created.on("data", (next: Buffer) => {
          try {
            for (const payload of reader.push(next)) {
              inbox.push(decodeBoltMessage(payload));
            }
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
            created.destroy();
            return;
          }
          notify?.();
        });
        resolve();
      };
      created.on("data", onData);
      created.write(Buffer.concat([BOLT_MAGIC, boltVersionProposal(PROPOSED)]));
    });

  const connect = (): Promise<Socket> => {
    connecting ??= new Promise<Socket>((resolve, reject) => {
      connectMemorySocket({
        host: target.host,
        port: target.port,
        ...(target.tls !== undefined ? { tls: target.tls } : {}),
        onError: (error: Error) => {
          fail(error);
          reject(error);
        },
        onClose: () => {
          if (!closed) {
            fail(new Error("memgraph: connection closed"));
          }
        },
        onReady: (created: Socket) => {
          handshake(created)
            .then(async () => {
              socket = created;
              const username = ownField(target, "username");
              const password = ownField(target, "password");
              const auth =
                username !== undefined && password !== undefined
                  ? { scheme: "basic", principal: username, credentials: password }
                  : { scheme: "none" };
              created.write(encodeBoltRequest(BOLT_REQUEST.HELLO, [{ user_agent: options.userAgent ?? "omega-memory/1.0", ...auth }]));
              const hello = await nextMessage();
              if (hello.tag !== BOLT_RESPONSE.SUCCESS) {
                throw new Error(`memgraph: HELLO refused — ${boltFailureMessage(hello)}`);
              }
              resolve(created);
            })
            .catch((error: unknown) => {
              created.destroy();
              reject(error instanceof Error ? error : new Error(String(error)));
            });
        }
      });
    });
    return connecting;
  };

  /** Send RESET and drain until its SUCCESS, so one bad statement does not poison the connection.
   * Every message before that SUCCESS is an IGNORED the server owed the poisoned pipeline. */
  const reset = async (active: Socket): Promise<void> => {
    active.write(encodeBoltRequest(BOLT_REQUEST.RESET, []));
    for (;;) {
      const message = await nextMessage();
      if (message.tag === BOLT_RESPONSE.SUCCESS) {
        return;
      }
      if (message.tag === BOLT_RESPONSE.FAILURE) {
        throw new Error(`memgraph: RESET failed — ${boltFailureMessage(message)}`);
      }
    }
  };

  const runOne = async (statement: string, parameters: Readonly<Record<string, unknown>>): Promise<BoltRunResult> => {
    const active = socket ?? (await connect());
    active.write(
      Buffer.concat([
        encodeBoltRequest(BOLT_REQUEST.RUN, [statement, parameters, {}]),
        encodeBoltRequest(BOLT_REQUEST.PULL, [{ n: -1 }])
      ])
    );

    const started = await nextMessage();
    if (started.tag !== BOLT_RESPONSE.SUCCESS) {
      await reset(active);
      throw new Error(`memgraph: RUN failed — ${boltFailureMessage(started)}`);
    }
    const meta = started.fields[0];
    const declared = typeof meta === "object" && meta !== null && !Array.isArray(meta) ? (meta as { fields?: BoltValue }).fields : undefined;
    const fields = Array.isArray(declared) ? declared.filter((name): name is string => typeof name === "string") : [];

    const values: BoltValue[][] = [];
    for (;;) {
      const message = await nextMessage();
      if (message.tag === BOLT_RESPONSE.RECORD) {
        const row = message.fields[0];
        values.push(Array.isArray(row) ? row : [row ?? null]);
        continue;
      }
      if (message.tag === BOLT_RESPONSE.SUCCESS) {
        return { fields, values };
      }
      if (message.tag === BOLT_RESPONSE.FAILURE) {
        await reset(active);
        throw new Error(`memgraph: PULL failed — ${boltFailureMessage(message)}`);
      }
      if (message.tag === BOLT_RESPONSE.IGNORED) {
        await reset(active);
        throw new Error("memgraph: the statement was IGNORED — the connection was in a failed state");
      }
      throw new Error(`memgraph: unexpected server message tag 0x${message.tag.toString(16)}`);
    }
  };

  return {
    async run(statement: string, parameters: Readonly<Record<string, unknown>> = {}): Promise<BoltRunResult> {
      // Serialize: the next statement starts only once the previous one has consumed every message
      // it owns. `chain` deliberately swallows the previous rejection so one failed statement does
      // not reject the next caller's promise.
      const queued = chain.then(
        () => runOne(statement, parameters),
        () => runOne(statement, parameters)
      );
      chain = queued.catch(() => undefined);
      return queued;
    },
    async close(): Promise<void> {
      closed = true;
      try {
        socket?.write(encodeBoltRequest(BOLT_REQUEST.GOODBYE, []));
      } catch {
        /* a socket already gone owes no GOODBYE */
      }
      socket?.end();
      socket?.destroy();
      socket = undefined;
      inbox = [];
    }
  };
}
