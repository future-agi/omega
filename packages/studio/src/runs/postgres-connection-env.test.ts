// The run store URL decides every connection field; pg's environment defaults (PGHOST, PGPORT, PGUSER, PGPASSWORD,
// PGDATABASE, PGSSLMODE, PGOPTIONS) and ~/.pgpass (PGPASSFILE) can neither redirect, downgrade nor fill it. A URL
// must name host, port, user, database and sslmode, or it is refused. The connection is watched on a fake Postgres
// listener that records what the client sent: whether it asked for TLS first, the startup parameters and the password.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SSL_REQUEST = 80877103;
const PROTOCOL_3 = 196608;

interface Seen {
  readonly sslRequested: boolean;
  readonly params: Readonly<Record<string, string>>;
  readonly password: string | undefined;
}

interface Fake {
  readonly port: number;
  readonly seen: Seen[];
  close(): Promise<void>;
}

/** A listener that speaks just enough of the protocol: refuses TLS ('N'), asks for a cleartext password, then hangs up. */
async function fakePostgres(): Promise<Fake> {
  const seen: Seen[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = Buffer.alloc(0);
    let sslRequested = false;
    let params: Record<string, string> | undefined;
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (params === undefined) {
          if (buffer.length < 8) return;
          const length = buffer.readInt32BE(0);
          if (buffer.length < length) return;
          const code = buffer.readInt32BE(4);
          const body = buffer.subarray(8, length);
          buffer = buffer.subarray(length);
          if (code === SSL_REQUEST) {
            sslRequested = true;
            socket.write("N");
            continue;
          }
          if (code !== PROTOCOL_3) { socket.destroy(); return; }
          const parts = body.toString("utf8").split("\0");
          params = {};
          for (let index = 0; index + 1 < parts.length && parts[index] !== ""; index += 2) params[parts[index]!] = parts[index + 1]!;
          const ask = Buffer.alloc(9);
          ask.write("R", 0);
          ask.writeInt32BE(8, 1);
          ask.writeInt32BE(3, 5);
          socket.write(ask);
          continue;
        }
        if (buffer.length < 5) return;
        const length = buffer.readInt32BE(1);
        if (buffer.length < length + 1) return;
        const type = String.fromCharCode(buffer[0]!);
        const body = buffer.subarray(5, length + 1);
        buffer = buffer.subarray(length + 1);
        if (type === "p") {
          seen.push({ sslRequested, params, password: body.toString("utf8").replace(/\0$/u, "") });
          socket.destroy();
          return;
        }
      }
    });
    socket.on("end", () => {
      if (params === undefined) seen.push({ sslRequested, params: {}, password: undefined });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port, seen,
    close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); })
  };
}

const ENV_KEYS = ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSSLMODE", "PGOPTIONS", "PGPASSFILE", "PGAPPNAME"] as const;
const saved = new Map<string, string | undefined>();
const cleanups: (() => Promise<void> | void)[] = [];

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
}

afterEach(async () => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function connection(): Promise<typeof import("./postgres-connection.js")> {
  return import("./postgres-connection.js");
}

const FIXED_REFUSAL = /^The run store URL must name host, port, user, database and sslmode/u;

describe("a run store URL names every connection field, and pg's environment cannot change or fill one", () => {
  it("exports postgresClientConfig, the one place a pg client's settings come from", async () => {
    const mod = await connection();
    expect(typeof (mod as Record<string, unknown>).postgresClientConfig).toBe("function");
  });

  it("refuses a URL without sslmode, so PGSSLMODE cannot pick (or drop) TLS", async () => {
    const mod = (await connection()) as unknown as { postgresClientConfig(url: string): Record<string, unknown> };
    expect(() => mod.postgresClientConfig("postgres://app:secret-pw@127.0.0.1:5432/runs")).toThrow(FIXED_REFUSAL);
  });

  it("refuses a URL without a port, user or database, a socket host, a host= parameter, prefer/allow, or an unknown parameter", async () => {
    const mod = (await connection()) as unknown as { postgresClientConfig(url: string): Record<string, unknown> };
    for (const url of [
      "postgres://app@127.0.0.1/runs?sslmode=disable",
      "postgres://127.0.0.1:5432/runs?sslmode=disable",
      "postgres://app@127.0.0.1:5432?sslmode=disable",
      "postgres://app@127.0.0.1:5432/?sslmode=disable",
      "postgres://app@%2Ftmp:5432/runs?sslmode=disable",
      "postgres://app@127.0.0.1:5432/runs?sslmode=disable&host=/tmp",
      "postgres://app@127.0.0.1:5432/runs?sslmode=prefer",
      "postgres://app@127.0.0.1:5432/runs?sslmode=allow",
      "postgres://app@127.0.0.1:5432/runs?sslmode=disable&options=-c%20search_path%3Devil"
    ]) {
      let message = "";
      try { mod.postgresClientConfig(url); } catch (error) { message = error instanceof Error ? error.message : String(error); }
      expect(message, url).toMatch(FIXED_REFUSAL);
      expect(message).not.toContain("127.0.0.1");
      expect(message).not.toContain("app");
    }
  });

  it("maps sslmode exactly: disable is no TLS, require is TLS without verification, verify-full checks the chain and the host name", async () => {
    const mod = (await connection()) as unknown as { postgresClientConfig(url: string): Record<string, unknown> };
    expect(mod.postgresClientConfig("postgres://app@127.0.0.1:5432/runs?sslmode=disable").ssl).toBe(false);
    expect(mod.postgresClientConfig("postgres://app@127.0.0.1:5432/runs?sslmode=require").ssl).toMatchObject({ rejectUnauthorized: false });
    const full = mod.postgresClientConfig("postgres://app@db.example.test:5432/runs?sslmode=verify-full").ssl as Record<string, unknown>;
    expect(full).toMatchObject({ rejectUnauthorized: true, servername: "db.example.test" });
    const dir = mkdtempSync(path.join(tmpdir(), "omega-pg-ca-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ca = path.join(dir, "ca.crt");
    writeFileSync(ca, "-----BEGIN CERTIFICATE-----\nsynthetic\n-----END CERTIFICATE-----\n");
    const pinned = mod.postgresClientConfig(`postgres://app@db.example.test:5432/runs?sslmode=verify-full&sslrootcert=${encodeURIComponent(ca)}`).ssl as Record<string, unknown>;
    expect(String(pinned.ca)).toContain("BEGIN CERTIFICATE");
  });

  it("with PGHOST, PGPORT, PGUSER, PGDATABASE, PGPASSWORD, PGSSLMODE, PGOPTIONS and PGPASSFILE all set elsewhere, only the URL's values reach the server", async () => {
    const target = await fakePostgres();
    const decoy = await fakePostgres();
    cleanups.push(() => target.close(), () => decoy.close());
    const dir = mkdtempSync(path.join(tmpdir(), "omega-pgpass-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const passfile = path.join(dir, "pgpass");
    writeFileSync(passfile, "*:*:*:*:from-passfile\n", { mode: 0o600 });
    setEnv({
      PGHOST: "127.0.0.1", PGPORT: String(decoy.port), PGUSER: "from-env-user", PGDATABASE: "from-env-db",
      PGPASSWORD: "from-env-password", PGSSLMODE: "disable", PGOPTIONS: "-c search_path=from_env", PGPASSFILE: passfile,
      PGAPPNAME: "from-env-app"
    });
    const { postgresAdmin } = await connection();
    await expect(postgresAdmin(`postgres://url-user@127.0.0.1:${target.port}/url-db?sslmode=disable`, "select 1", "probe")).rejects.toBeInstanceOf(Error);
    expect(decoy.seen).toEqual([]);
    expect(target.seen).toHaveLength(1);
    const [seen] = target.seen;
    expect(seen!.sslRequested).toBe(false);
    expect(seen!.params.user).toBe("url-user");
    expect(seen!.params.database).toBe("url-db");
    expect(seen!.params.options ?? "").not.toContain("from_env");
    expect(seen!.params.application_name ?? "").not.toContain("from-env");
    expect(seen!.password).toBe("");
  });

  it("a URL asking for TLS keeps it when PGSSLMODE=disable is set", async () => {
    const target = await fakePostgres();
    cleanups.push(() => target.close());
    setEnv({ PGSSLMODE: "disable" });
    const { postgresAdmin } = await connection();
    await expect(postgresAdmin(`postgres://url-user:url-pw@127.0.0.1:${target.port}/url-db?sslmode=require`, "select 1", "probe")).rejects.toBeInstanceOf(Error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(target.seen.length).toBeGreaterThanOrEqual(1);
    expect(target.seen[0]!.sslRequested).toBe(true);
    expect(target.seen[0]!.password).toBeUndefined();
  });

  it("the pool takes the same settings as a single client", async () => {
    const target = await fakePostgres();
    cleanups.push(() => target.close());
    setEnv({ PGUSER: "from-env-user", PGDATABASE: "from-env-db", PGPASSWORD: "from-env-password" });
    const { openPostgresPool } = await connection();
    const pool = await openPostgresPool(`postgres://url-user:url-pw@127.0.0.1:${target.port}/url-db?sslmode=disable`, "omega_studio", 1);
    cleanups.push(() => pool.end().catch(() => undefined));
    pool.on("error", () => undefined);
    await expect(pool.query("select 1")).rejects.toBeInstanceOf(Error);
    expect(target.seen).toHaveLength(1);
    expect(target.seen[0]!.params.user).toBe("url-user");
    expect(target.seen[0]!.params.database).toBe("url-db");
    expect(target.seen[0]!.params.options).toContain("search_path=omega_studio");
    expect(target.seen[0]!.password).toBe("url-pw");
  });
});
