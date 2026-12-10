// Test plumbing, not shown on any page: a stand-in MySQL server on a loopback port. It greets with
// protocol 10 and mysql_native_password, verifies the client's scramble with the package's own
// function, answers COM_QUERY for the statements MySqlMemoryStore sends (OK packets and text result
// sets), keeps tables in memory per database, and records handshakes and statements. With a
// certificate it finishes the TLS upgrade and speaks the rest of the protocol inside it.
import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { TLSSocket } from "node:tls";
import { encodeMySqlPacket, nativePasswordScramble } from "@omega/memory";

interface Row {
  seq: number;
  readonly cells: Record<string, string>;
}

export interface MySqlStandIn {
  readonly port: number;
  readonly handshakes: { user: string; database: string | undefined }[];
  readonly statements: string[];
  /** With `tls`: the capability flags of each SSLRequest, and the client's first TLS record. */
  readonly sslRequests: number[];
  readonly clientHellos: Buffer[];
  /** With `certificate`: the server name each completed TLS handshake asked for (`""` for none). */
  readonly secured: string[];
  /** `<database>.<table>` -> rows. */
  readonly tables: Map<string, Row[]>;
  close(): Promise<void>;
}

export interface MySqlStandInOptions {
  readonly user?: string;
  readonly password?: string;
  /** Accept connections and never answer: for timeouts. */
  readonly silent?: boolean;
  /**
   * Advertise CLIENT_SSL. After the client's SSLRequest the stand-in records the client's first TLS
   * record (its ClientHello) and closes the connection, unless it has a `certificate`.
   */
  readonly tls?: boolean;
  /** With `tls`: finish the TLS handshake with this certificate and key, and carry on inside it. */
  readonly certificate?: { readonly cert: string; readonly key: string };
}

/** Length-encoded integers, for the values this stand-in sends and reads (all under 2^24). */
function encodeLenEncInt(value: number): Buffer {
  if (value < 0xfb) return Buffer.from([value]);
  if (value < 0x10000) return Buffer.from([0xfc, value & 0xff, value >> 8]);
  return Buffer.from([0xfd, value & 0xff, (value >> 8) & 0xff, value >> 16]);
}
function readLenEncInt(buffer: Buffer, offset: number): { value: number; next: number } {
  const first = buffer.readUInt8(offset);
  if (first < 0xfb) return { value: first, next: offset + 1 };
  if (first === 0xfc) return { value: buffer.readUInt16LE(offset + 1), next: offset + 3 };
  return { value: buffer.readUIntLE(offset + 1, 3), next: offset + 4 };
}

const lenencString = (value: string) => Buffer.concat([encodeLenEncInt(Buffer.byteLength(value)), Buffer.from(value)]);
const ok = (affected: number) => Buffer.concat([Buffer.from([0x00]), encodeLenEncInt(affected), encodeLenEncInt(0), Buffer.from([2, 0, 0, 0])]);
const eof = () => Buffer.from([0xfe, 0, 0, 2, 0]);
const hexOf = (value: string) => Buffer.from(value, "utf8").toString("hex").toUpperCase();
const literals = (sql: string) => [...sql.matchAll(/X'([0-9a-f]*)'/gi)].map((match) => Buffer.from(match[1]!, "hex").toString("utf8"));

const CLIENT_SSL = 0x0000_0800;

function greeting(nonce: Buffer, tls: boolean): Buffer {
  const base = 0x0000_0001 | 0x0000_0004 | 0x0000_0008 | 0x0000_0200 | 0x0000_2000 | 0x0000_8000 | 0x0008_0000 | 0x0020_0000;
  const capabilities = tls ? base | CLIENT_SSL : base;
  const caps = Buffer.alloc(4);
  caps.writeUInt32LE(capabilities);
  return Buffer.concat([
    Buffer.from([10]),
    Buffer.from("8.4.11-stand-in\0"),
    Buffer.from([1, 0, 0, 0]),
    nonce.subarray(0, 8),
    Buffer.from([0]),
    caps.subarray(0, 2),
    Buffer.from([45, 2, 0]),
    caps.subarray(2, 4),
    Buffer.from([21]),
    Buffer.alloc(10),
    nonce.subarray(8, 20),
    Buffer.from([0]),
    Buffer.from("mysql_native_password\0")
  ]);
}

export async function startMySqlStandIn(options: MySqlStandInOptions = {}): Promise<MySqlStandIn> {
  const handshakes: MySqlStandIn["handshakes"] = [];
  const statements: string[] = [];
  const sslRequests: number[] = [];
  const clientHellos: Buffer[] = [];
  const secured: string[] = [];
  const tables = new Map<string, Row[]>();
  let seq = 0;
  const rowsOf = (name: string) => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };

  /** Run one statement; an array of rows is a result set, a number an OK packet's affected rows. */
  const run = (database: string, sql: string): { columns: string[]; rows: string[][] } | number => {
    statements.push(sql);
    const table = (/(?:INTO|FROM|EXISTS) `(\w+)`/.exec(sql)?.[1]) ?? "";
    const rows = rowsOf(`${database}.${table}`);
    const values = literals(sql);
    if (sql.startsWith("CREATE TABLE")) return 0;
    if (sql.startsWith("INSERT INTO") && table.endsWith("_records")) {
      const [id = "", record = ""] = values;
      const existing = rows.find((row) => row.cells.id === id);
      if (existing) existing.cells.record = record;
      else rows.push({ seq: (seq += 1), cells: { id, record } });
      return 1;
    }
    if (sql.startsWith("INSERT INTO")) {
      for (let i = 0; i + 2 < values.length; i += 3) {
        const [space = "", rid = "", vec = ""] = values.slice(i, i + 3);
        const existing = rows.find((row) => row.cells.space === space && row.cells.rid === rid);
        if (existing) existing.cells.vec = vec;
        else rows.push({ seq: (seq += 1), cells: { space, rid, vec } });
      }
      return values.length / 3;
    }
    if (sql.startsWith("DELETE FROM")) {
      const column = /WHERE `(\w+)`/.exec(sql)?.[1] ?? "";
      const keep = rows.filter((row) => row.cells[column] !== values[0]);
      tables.set(`${database}.${table}`, keep);
      return rows.length - keep.length;
    }
    if (sql.startsWith("SELECT HEX(`record`)")) {
      return { columns: ["HEX(`record`)"], rows: [...rows].sort((a, b) => a.seq - b.seq).map((row) => [hexOf(row.cells.record!)]) };
    }
    if (sql.startsWith("SELECT HEX(`rid`), HEX(`vec`)")) {
      const [space, ...ids] = values;
      const found = rows.filter((row) => row.cells.space === space && ids.includes(row.cells.rid!));
      return { columns: ["HEX(`rid`)", "HEX(`vec`)"], rows: found.map((row) => [hexOf(row.cells.rid!), hexOf(row.cells.vec!)]) };
    }
    if (sql.startsWith("SELECT HEX(`rid`)")) {
      return { columns: ["HEX(`rid`)"], rows: rows.filter((row) => row.cells.space === values[0]).map((row) => [hexOf(row.cells.rid!)]) };
    }
    throw new Error(`mysql stand-in does not answer: ${sql.slice(0, 80)}`);
  };

  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    if (options.silent) return;
    const nonce = Buffer.from(randomBytes(20).map((byte) => (byte % 94) + 33));
    let pending: Buffer = Buffer.alloc(0);
    let database = "";
    let authenticated = false;
    let stream: Socket | TLSSocket = socket;
    const send = (payload: Buffer, sequenceId: number) => stream.write(encodeMySqlPacket(payload, sequenceId));
    let tlsBytes: Buffer | undefined;
    send(greeting(nonce, options.tls === true), 0);
    const onData = (chunk: Buffer) => {
      if (tlsBytes !== undefined) {
        tlsBytes = Buffer.concat([tlsBytes, chunk]);
        if (tlsBytes.length >= 5 && tlsBytes.length >= 5 + tlsBytes.readUInt16BE(3)) {
          clientHellos.push(tlsBytes.subarray(0, 5 + tlsBytes.readUInt16BE(3)));
          socket.destroy();
        }
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUIntLE(0, 3)) {
        const sequence = pending.readUInt8(3);
        const payload = pending.subarray(4, 4 + pending.readUIntLE(0, 3));
        pending = pending.subarray(4 + payload.length);
        if (!authenticated && options.tls === true && payload.length === 32) {
          // An SSLRequest: everything after it is the TLS stream.
          sslRequests.push(payload.readUInt32LE(0));
          if (options.certificate !== undefined) {
            const rest = pending;
            pending = Buffer.alloc(0);
            stream = upgrade(socket, options.certificate, rest, onData);
            return;
          }
          tlsBytes = Buffer.alloc(0);
          if (pending.length > 0) {
            const rest = pending;
            pending = Buffer.alloc(0);
            socket.emit("data", rest);
          }
          return;
        }
        if (!authenticated) {
          const caps = payload.readUInt32LE(0);
          let at = 32;
          const userEnd = payload.indexOf(0, at);
          const user = payload.subarray(at, userEnd).toString();
          at = userEnd + 1;
          const authLength = readLenEncInt(payload, at);
          const auth = payload.subarray(authLength.next, authLength.next + authLength.value);
          at = authLength.next + authLength.value;
          const withDb = (caps & 0x0000_0008) !== 0;
          const dbEnd = withDb ? payload.indexOf(0, at) : at;
          const chosen = withDb ? payload.subarray(at, dbEnd).toString() : undefined;
          handshakes.push({ user, database: chosen });
          const expected = nativePasswordScramble(options.password ?? "", nonce);
          if (user !== (options.user ?? "root") || !auth.equals(expected)) {
            const message = `Access denied for user '${user}'@'127.0.0.1' (using password: ${auth.length > 0 ? "YES" : "NO"})`;
            send(Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from(`#28000${message}`)]), sequence + 1);
            stream.end();
            return;
          }
          authenticated = true;
          database = chosen ?? "";
          send(ok(0), sequence + 1);
          continue;
        }
        const result = run(database, payload.subarray(1).toString());
        if (typeof result === "number") {
          send(ok(result), sequence + 1);
          continue;
        }
        let next = sequence + 1;
        send(encodeLenEncInt(result.columns.length), next++);
        for (const column of result.columns) {
          const definition = Buffer.concat([lenencString("def"), lenencString(""), lenencString(""), lenencString(""), lenencString(column), lenencString(""), Buffer.from([0x0c]), Buffer.alloc(12)]);
          send(definition, next++);
        }
        send(eof(), next++);
        for (const row of result.rows) send(Buffer.concat(row.map(lenencString)), next++);
        send(eof(), next++);
      }
    };
    socket.on("data", onData);
  });

  /** Serve TLS over the raw connection, with any bytes already read, and hand decrypted data on. */
  const upgrade = (
    socket: Socket,
    certificate: { readonly cert: string; readonly key: string },
    rest: Buffer,
    onData: (chunk: Buffer) => void
  ): TLSSocket => {
    socket.removeAllListeners("data");
    const raw = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        socket.write(chunk, () => done());
      },
      final(done) {
        socket.end();
        done();
      }
    });
    socket.on("data", (chunk) => raw.push(chunk));
    socket.on("end", () => raw.push(null));
    const secure = new TLSSocket(raw, { isServer: true, cert: certificate.cert, key: certificate.key });
    secure.on("secure", () => secured.push(typeof secure.servername === "string" ? secure.servername : ""));
    secure.on("error", () => socket.destroy());
    secure.on("data", onData);
    if (rest.length > 0) raw.push(rest);
    return secure;
  };
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    port,
    handshakes,
    statements,
    sslRequests,
    clientHellos,
    secured,
    tables,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      })
  };
}
