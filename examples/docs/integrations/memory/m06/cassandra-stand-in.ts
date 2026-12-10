// Test plumbing, not shown on any page: a stand-in Cassandra server on a loopback port. It speaks
// CQL native protocol v4 (STARTUP, PasswordAuthenticator's SASL PLAIN when given a user, QUERY with
// positional text values), keeps the three tables CassandraMemoryStore uses in memory, and records
// every statement. It answers the statements the store sends, nothing more.
import { createServer, type Socket } from "node:net";

type Row = Record<string, string | null>;

export interface CassandraStandIn {
  readonly port: number;
  readonly statements: { query: string; values: (string | null)[] }[];
  /** `<keyspace>.<table>` -> rows. */
  readonly tables: Map<string, Row[]>;
  readonly keyspaces: Map<string, string>;
  close(): Promise<void>;
}

const PRIMARY_KEYS: Record<string, string[]> = {
  omega_records: ["prefix", "id"],
  omega_vectors: ["prefix", "space", "id"],
  omega_spaces: ["prefix", "space"]
};

const u16 = (value: number) => {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
};
const i32 = (value: number) => {
  const out = Buffer.alloc(4);
  out.writeInt32BE(value);
  return out;
};
const text = (value: string) => Buffer.concat([u16(Buffer.byteLength(value)), Buffer.from(value)]);
const bytes = (value: string | null) =>
  value === null ? i32(-1) : Buffer.concat([i32(Buffer.byteLength(value)), Buffer.from(value)]);

function frame(stream: number, opcode: number, body: Buffer): Buffer {
  const header = Buffer.alloc(9);
  header.writeUInt8(0x84, 0);
  header.writeInt16BE(stream, 2);
  header.writeUInt8(opcode, 4);
  header.writeUInt32BE(body.length, 5);
  return Buffer.concat([header, body]);
}

function rowsResult(keyspace: string, table: string, columns: string[], rows: Row[]): Buffer {
  const specs = columns.flatMap((column) => [text(column), u16(0x000d)]);
  const cells = rows.flatMap((row) => columns.map((column) => bytes(row[column] ?? null)));
  return Buffer.concat([i32(2), i32(0x0001), i32(columns.length), text(keyspace), text(table), ...specs, i32(rows.length), ...cells]);
}

/** The WHERE clause as (column, values) pairs; `?` markers are consumed from `values` in order. */
function conditions(where: string, values: (string | null)[]): [string, (string | null)[]][] {
  const out: [string, (string | null)[]][] = [];
  let next = 0;
  for (const part of where.split(/\s+AND\s+/i)) {
    const inList = /^(\w+)\s+IN\s*\(([^)]*)\)$/i.exec(part.trim());
    if (inList) {
      const count = inList[2]!.split(",").length;
      out.push([inList[1]!, values.slice(next, next + count)]);
      next += count;
    } else {
      out.push([/^(\w+)\s*=/.exec(part.trim())![1]!, [values[next++] ?? null]]);
    }
  }
  return out;
}

export async function startCassandraStandIn(user?: { username: string; password: string }): Promise<CassandraStandIn> {
  const statements: CassandraStandIn["statements"] = [];
  const tables = new Map<string, Row[]>();
  const keyspaces = new Map<string, string>();
  const rowsOf = (name: string) => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };

  const run = (query: string, values: (string | null)[]): Buffer => {
    statements.push({ query, values });
    const keyspace = /^CREATE KEYSPACE IF NOT EXISTS (\w+) WITH replication = (.*)$/s.exec(query);
    if (keyspace) {
      keyspaces.set(keyspace[1]!, keyspace[2]!);
      return i32(1);
    }
    if (/^CREATE TABLE/.test(query)) return i32(1);
    const insert = /^INSERT INTO (\w+)\.(\w+) \(([^)]*)\) VALUES/.exec(query);
    if (insert) {
      const columns = insert[3]!.split(",").map((column) => column.trim());
      const row = Object.fromEntries(columns.map((column, i) => [column, values[i] ?? null]));
      const rows = rowsOf(`${insert[1]}.${insert[2]}`);
      const key = PRIMARY_KEYS[insert[2]!] ?? [];
      const at = rows.findIndex((existing) => key.every((column) => existing[column] === row[column]));
      if (at >= 0) rows[at] = { ...rows[at], ...row };
      else rows.push(row);
      return i32(1);
    }
    const select = /^SELECT (.+?) FROM (\w+)\.(\w+) WHERE (.*)$/s.exec(query);
    const remove = /^DELETE FROM (\w+)\.(\w+) WHERE (.*)$/s.exec(query);
    const [, ks = "", table = "", where = ""] = select ? [, select[2], select[3], select[4]] : remove ?? [];
    const filters = conditions(where, values);
    const matching = (row: Row) => filters.every(([column, wanted]) => wanted.includes(row[column] ?? null));
    const rows = rowsOf(`${ks}.${table}`);
    if (select) {
      const columns = select[1]!.split(",").map((column) => column.trim());
      const found = rows.filter(matching).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return rowsResult(ks, table, columns, found);
    }
    if (remove) {
      tables.set(`${ks}.${table}`, rows.filter((row) => !matching(row)));
      return i32(1);
    }
    throw new Error(`cassandra stand-in does not answer: ${query}`);
  };

  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let pending: Buffer = Buffer.alloc(0);
    let authenticated = user === undefined;
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 9 && pending.length >= 9 + pending.readUInt32BE(5)) {
        const stream = pending.readInt16BE(2);
        const opcode = pending.readUInt8(4);
        const body = pending.subarray(9, 9 + pending.readUInt32BE(5));
        pending = pending.subarray(9 + body.length);
        if (opcode === 0x01) {
          socket.write(user === undefined
            ? frame(stream, 0x02, Buffer.alloc(0))
            : frame(stream, 0x03, text("org.apache.cassandra.auth.PasswordAuthenticator")));
        } else if (opcode === 0x0f) {
          const [, username = "", password = ""] = body.subarray(4).toString().split("\0");
          authenticated = username === user?.username && password === user?.password;
          socket.write(authenticated
            ? frame(stream, 0x10, i32(-1))
            : frame(stream, 0x00, Buffer.concat([i32(0x0100), text(`Provided username ${username} and/or password are incorrect`)])));
        } else if (opcode === 0x07 && !authenticated) {
          socket.write(frame(stream, 0x00, Buffer.concat([i32(0x0100), text("Authentication required")])));
        } else if (opcode === 0x07) {
          const length = body.readInt32BE(0);
          const query = body.subarray(4, 4 + length).toString();
          let at = 4 + length + 2;
          const values: (string | null)[] = [];
          if (body.readUInt8(at) & 0x01) {
            const count = body.readUInt16BE(at + 1);
            at += 3;
            for (let i = 0; i < count; i += 1) {
              const size = body.readInt32BE(at);
              values.push(size < 0 ? null : body.subarray(at + 4, at + 4 + size).toString());
              at += 4 + Math.max(size, 0);
            }
          }
          socket.write(frame(stream, 0x08, run(query, values)));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    port,
    statements,
    tables,
    keyspaces,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      })
  };
}
