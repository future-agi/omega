import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";

/**
 * A SYNCHRONOUS Postgres client for live-Postgres tests, speaking the wire protocol over TCP.
 *
 * Some stores under test take a synchronous query client (`TenantLeasePostgresQueryClient.query`),
 * and the repository has no Postgres driver. Shelling out to `docker exec <container> psql` per
 * statement works, but each statement is then a process started through the Docker daemon: under
 * 0.1 s on CI, 0.1-0.7 s on a loaded laptop, which made a test's duration its statement count
 * times a round trip it does not control. This client instead keeps a worker thread that talks to
 * the container's published port, and blocks the caller on `Atomics.wait` until the worker replies.
 *
 * Each `query()` opens its own connection, sends the SQL as ONE simple-query message, and closes
 * the connection: one call is one session, exactly as `psql -c` gives the stores' psql bridges.
 * A multi-statement script runs as the server runs any simple query, and an open or failed
 * transaction ends with the session. Authentication must be `trust` (run the server with
 * `POSTGRES_HOST_AUTH_METHOD=trust` on a port bound to 127.0.0.1).
 */
export interface SyncPostgresWireClient {
  /**
   * Run `sql` on a fresh session. Returns the first column of the first row of the last result
   * set, as text (`null` for SQL NULL or no row). Throws the server's error, a connection failure,
   * or a timeout after `timeoutMs`.
   */
  query(sql: string): string | null;
  /** Stop the worker thread. */
  close(): void;
}

export interface SyncPostgresWireOptions {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly database: string;
  /** Hang guard for one `query()`, connection included. */
  readonly timeoutMs: number;
}

interface Reply {
  readonly id: number;
  readonly ok: boolean;
  readonly value?: string | null;
  readonly error?: string;
}

// Plain CommonJS for an `eval` worker: worker threads do not go through the test transform.
const WORKER_SOURCE = String.raw`
const { workerData, parentPort } = require("node:worker_threads");
const net = require("node:net");
const { signal, replies, host, port, user, database } = workerData;

function reply(message) {
  replies.postMessage(message);
  Atomics.add(signal, 0, 1);
  Atomics.notify(signal, 0);
}

function frame(type, body) {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(4 + body.length, 1);
  return Buffer.concat([head, body]);
}

function startupMessage() {
  const params = Buffer.from("user\0" + user + "\0database\0" + database + "\0client_encoding\0UTF8\0\0", "utf8");
  const head = Buffer.alloc(8);
  head.writeInt32BE(8 + params.length, 0);
  head.writeInt32BE(196608, 4); // protocol 3.0
  return Buffer.concat([head, params]);
}

function errorText(body) {
  const fields = {};
  let at = 0;
  while (at < body.length && body[at] !== 0) {
    const end = body.indexOf(0, at + 1);
    fields[String.fromCharCode(body[at])] = body.toString("utf8", at + 1, end);
    at = end + 1;
  }
  return (fields.S || "ERROR") + ":  " + (fields.M || "unknown error") + (fields.C ? " (SQLSTATE " + fields.C + ")" : "");
}

function runQuery(sql) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let pending = Buffer.alloc(0);
    let sent = false;
    let value;
    let failure;
    const finish = (settle) => {
      socket.removeAllListeners("data");
      socket.end(frame("X", Buffer.alloc(0)));
      settle();
    };
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("the connection closed before the query finished")));
    socket.on("connect", () => socket.write(startupMessage()));
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 5) {
        const length = pending.readInt32BE(1);
        if (pending.length < 1 + length) return;
        const type = String.fromCharCode(pending[0]);
        const body = pending.subarray(5, 1 + length);
        pending = pending.subarray(1 + length);
        if (type === "R" && body.readInt32BE(0) !== 0) {
          return finish(() => reject(new Error("authentication request " + body.readInt32BE(0) + " is not supported; use trust auth")));
        } else if (type === "E") {
          failure = errorText(body);
          if (!sent) return finish(() => reject(new Error(failure)));
        } else if (type === "T") {
          value = undefined; // a new result set: the last one wins
        } else if (type === "D" && value === undefined) {
          const columns = body.readInt16BE(0);
          const size = columns > 0 ? body.readInt32BE(2) : -1;
          value = size < 0 ? null : body.toString("utf8", 6, 6 + size);
        } else if (type === "Z") {
          if (sent) return finish(() => (failure === undefined ? resolve(value === undefined ? null : value) : reject(new Error(failure))));
          sent = true;
          socket.write(frame("Q", Buffer.from(sql + "\0", "utf8")));
        }
      }
    });
  });
}

parentPort.on("message", ({ id, sql }) => {
  runQuery(sql).then(
    (value) => reply({ id, ok: true, value }),
    (error) => reply({ id, ok: false, error: String((error && error.message) || error) })
  );
});
`;

export function openSyncPostgresWireClient(options: SyncPostgresWireOptions): SyncPostgresWireClient {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const { port1: replies, port2: workerReplies } = new MessageChannel();
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      signal,
      replies: workerReplies,
      host: options.host,
      port: options.port,
      user: options.user,
      database: options.database
    },
    transferList: [workerReplies]
  });
  worker.unref();
  let nextId = 0;
  return {
    query(sql) {
      nextId += 1;
      const id = nextId;
      worker.postMessage({ id, sql });
      const deadline = Date.now() + options.timeoutMs;
      for (;;) {
        // Read the counter BEFORE draining: a reply posted after the drain bumps it, so the wait
        // below returns at once instead of sleeping through a reply already queued.
        const seen = Atomics.load(signal, 0);
        for (let received = receiveMessageOnPort(replies); received !== undefined; received = receiveMessageOnPort(replies)) {
          const reply = received.message as Reply;
          if (reply.id !== id) continue; // a late reply to a query that already timed out
          if (!reply.ok) throw new Error(`Postgres query failed: ${reply.error ?? "unknown error"}`);
          return reply.value ?? null;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Postgres query got no reply within ${options.timeoutMs} ms`);
        }
        Atomics.wait(signal, 0, seen, remaining);
      }
    },
    close() {
      replies.close();
      void worker.terminate();
    }
  };
}
