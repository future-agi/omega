// The child URI of a deployment whose Postgres certificate comes from a private CA: provisioning with `caPath` writes the CA's
// certificates beside the child URI file (`postgres-ca.crt`, 0644) and names that file in the child URI's `sslrootcert`, so a tenant's
// libpq verifies the server with `sslmode=verify-full`. `childCaPath` names the path the child sees instead. The live cases run a real
// scram cluster from the pgserver wheel (OMEGA_BRIDGE_TEST_PYTHON, a venv python with pgserver and psycopg) behind a TLS front: the
// wheel's server is built without TLS, so the front answers the SSLRequest, completes the handshake with a certificate the test CA
// signs, and relays the plain protocol to the cluster. Cases that need the cluster are skipped, loudly, when it is missing.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as provision from "./postgres-provision.js";

const PACKAGE = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PYTHON = process.env.OMEGA_BRIDGE_TEST_PYTHON ?? path.join(process.env.HOME ?? "", "py312", "bin", "python");
const pgserverBin = ((): string | undefined => {
  if (!existsSync(PYTHON)) return undefined;
  const found = spawnSync(PYTHON, ["-I", "-c", "import pgserver,psycopg,pathlib;print(pathlib.Path(pgserver.__file__).parent/'pginstall'/'bin')"], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : undefined;
})();
const POSTGRES = pgserverBin !== undefined;
if (!POSTGRES) console.warn("NOT_RUN: OMEGA_BRIDGE_TEST_PYTHON must name a venv python with pgserver and psycopg; the live cases of postgres-provision-child-ca.test.ts are skipped");
const live = it.skipIf(!POSTGRES);

const KEY = "node-provision-hmac-key-0123456789abcdef";
const DEPLOYMENT = "/srv/deployments/child-ca-one";
const DATABASE = "omega_child_ca";
const CA_FILE_NAME = "postgres-ca.crt";
const refused = { code: "config_refused" };

interface Input {
  readonly adminUriPath: string; readonly keyPath: string; readonly caPath?: string; readonly childCaPath?: string;
  readonly deploymentId: string; readonly uriOut: string;
}
const provisionWith = provision.provisionDeploymentPostgres as unknown as (input: Input) => Promise<{ readonly role: string; readonly schema: string }>;

const cleanups: Array<() => Promise<void> | void> = [];
// The test setup puts a sign-in guard in NODE_OPTIONS, and the test worker starts with flags in process.execArgv; the module refuses to run with
// either launch channel set. This file runs the module without them and restores them afterwards.
const savedNodeOptions = process.env.NODE_OPTIONS, savedExecArgv = process.execArgv;
beforeAll(() => { delete process.env.NODE_OPTIONS; process.execArgv = []; });
afterAll(() => { if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = savedNodeOptions; process.execArgv = savedExecArgv; });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function scratch(): string {
  const root = mkdtempSync(path.join(PACKAGE, ".omega-pg-child-ca-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function file(root: string, name: string, text: string, mode = 0o600): string {
  const target = path.join(root, name);
  writeFileSync(target, text, { mode });
  chmodSync(target, mode);
  return target;
}
const openssl = (cwd: string, ...args: string[]): void => { execFileSync("openssl", args, { cwd, stdio: "ignore" }); };

/** A test CA, and a server certificate it signs for localhost. Keys stay in the scratch directory. */
function pki(root: string, label: string): { caPem: string; certPem: string; keyPem: string } {
  const dir = path.join(root, label); mkdirSync(dir);
  openssl(dir, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", `/CN=test-ca-${label}`, "-days", "2");
  openssl(dir, "req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=test-server");
  writeFileSync(path.join(dir, "ext.cnf"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
  openssl(dir, "x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.pem", "-days", "2", "-extfile", "ext.cnf");
  const read = (name: string): string => readFileSync(path.join(dir, name), "utf8");
  return { caPem: read("ca.pem"), certPem: read("server.pem"), keyPem: read("server.key") };
}

const SSL_REQUEST = 80877103, GSSENC_REQUEST = 80877104;
/**
 * A TLS front for the cluster: it answers a GSSENCRequest with `N` and an SSLRequest with `S`, completes the handshake with `cert`, then relays
 * the bytes to `backendPort` (when given). A client that does not ask for TLS is dropped. It counts connections and completed handshakes.
 */
async function tlsFront(cert: { certPem: string; keyPem: string }, backendPort?: number): Promise<{ port: number; connections: () => number; secure: () => number }> {
  let connections = 0, secure = 0;
  const server = net.createServer(socket => {
    connections += 1;
    socket.on("error", () => undefined);
    let pending = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8) {
        const code = pending.readUInt32BE(4);
        pending = pending.subarray(8);
        if (code === GSSENC_REQUEST) { socket.write("N"); continue; }
        socket.off("data", onData);
        if (code !== SSL_REQUEST) { socket.destroy(); return; }
        socket.write("S");
        const wrapped = new tls.TLSSocket(socket, { isServer: true, key: cert.keyPem, cert: cert.certPem });
        wrapped.on("error", () => undefined);
        wrapped.on("secure", () => {
          secure += 1;
          if (backendPort === undefined) { wrapped.destroy(); return; }
          const backend = net.connect(backendPort, "127.0.0.1");
          backend.on("error", () => wrapped.destroy());
          wrapped.on("close", () => backend.destroy());
          backend.on("close", () => wrapped.destroy());
          wrapped.pipe(backend);
          backend.pipe(wrapped);
        });
        return;
      }
    };
    socket.on("data", onData);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
  return { port: (server.address() as net.AddressInfo).port, connections: () => connections, secure: () => secure };
}

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1", () => { const address = server.address(); server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0)); });
  server.on("error", reject);
});

/** A scram cluster from the pgserver wheel, listening on 127.0.0.1 without TLS, with one extra database for the deployment. UTF-8 whatever the locale, so libpq answers text. */
async function cluster(root: string): Promise<{ port: number; password: string }> {
  const port = await freePort(), password = "pw-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const data = path.join(root, "data"), pwfile = file(root, "pw", password);
  execFileSync(path.join(pgserverBin!, "initdb"), ["-D", data, "-U", "admin", `--pwfile=${pwfile}`, "--auth=scram-sha-256", "--encoding=UTF8", "--no-locale"], { stdio: "ignore" });
  execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", data, "-o", `-c listen_addresses=127.0.0.1 -p ${port} -c unix_socket_directories=${root}`, "-l", path.join(root, "log"), "-w", "start"], { stdio: "ignore" });
  cleanups.push(() => { try { execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"], { stdio: "ignore" }); } catch { /* already stopped */ } });
  const made = await libpq(`postgresql://admin:${encodeURIComponent(password)}@127.0.0.1:${port}/postgres`, `CREATE DATABASE ${DATABASE}`);
  expect(made.ok, made.error).toBe(true);
  return { port, password };
}

/**
 * Runs one statement through libpq (psycopg), as a tenant's own client would, with no PG* variable and a HOME without ~/.postgresql. The URI goes
 * over stdin. The answer is the first row as JSON, or the first line of the error. The child runs asynchronously, so the in-process TLS front
 * keeps answering while it connects.
 */
async function libpq(uri: string, statement = "SELECT current_user AS who"): Promise<{ ok: boolean; row?: Record<string, unknown>; error?: string }> {
  const script = [
    "import json, sys, psycopg",
    "from psycopg.rows import dict_row",
    "uri = sys.stdin.read()",
    "try:",
    "    with psycopg.connect(uri, autocommit=True, row_factory=dict_row, connect_timeout=10) as connection:",
    "        cursor = connection.execute(sys.argv[1])",
    "        row = cursor.fetchone() if cursor.description else None",
    "    print(json.dumps({'ok': True, 'row': row}, default=str))",
    "except Exception as error:",
    "    print(json.dumps({'ok': False, 'error': str(error).strip().splitlines()[0] if str(error).strip() else type(error).__name__}))"
  ].join("\n");
  const home = mkdtempSync(path.join(PACKAGE, ".omega-pg-child-ca-home-"));
  try {
    const child = spawn(PYTHON, ["-I", "-c", script, statement], { env: { PATH: process.env.PATH ?? "", HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.stdin.end(uri);
    const status = await new Promise<number | null>(resolve => child.on("close", resolve));
    if (status !== 0) return { ok: false, error: `python exited ${status}: ${stderr.trim().split("\n").pop()}` };
    return JSON.parse(stdout.trim()) as { ok: boolean; row?: Record<string, unknown>; error?: string };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

/** A private-CA deployment: the cluster behind a TLS front whose certificate the test CA signs, and the control plane's input files. */
async function privateCaDeployment(): Promise<{ root: string; caPem: string; caPath: string; front: Awaited<ReturnType<typeof tlsFront>>; input: Input }> {
  const root = scratch(), material = pki(root, "ca"), db = await cluster(root), front = await tlsFront(material, db.port);
  const caPath = file(root, "ca.pem", material.caPem, 0o644);
  const input: Input = {
    adminUriPath: file(root, "admin.uri", `postgresql://admin:${encodeURIComponent(db.password)}@localhost:${front.port}/${DATABASE}?sslmode=verify-full&connect_timeout=10`),
    keyPath: file(root, "key", KEY), caPath, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri")
  };
  return { root, caPem: material.caPem, caPath, front, input };
}

/** The `sslrootcert` value of a URI's query, decoded, or undefined. */
function sslrootcertOf(uri: string): string | undefined {
  const query = uri.split("?")[1];
  if (query === undefined) return undefined;
  const pair = query.split("&").find(item => item.startsWith("sslrootcert="));
  return pair === undefined ? undefined : decodeURIComponent(pair.slice("sslrootcert=".length));
}

describe("the child URI of a private-CA deployment names the CA beside it", () => {
  live("CHILD-URI-SSLROOTCERT: with caPath and verify-full the child URI carries sslrootcert, and that file holds exactly the CA's certificates, mode 0644", { timeout: 120_000 }, async () => {
    const { caPem, input } = await privateCaDeployment();
    await provisionWith(input);
    const uri = readFileSync(input.uriOut, "utf8").trim();
    const beside = path.join(path.dirname(input.uriOut), CA_FILE_NAME);
    expect(sslrootcertOf(uri), "the child URI names the CA file beside it").toBe(beside);
    expect(uri).toContain(`sslrootcert=${beside}`);
    expect(uri).toMatch(/[?&]sslmode=verify-full(&|$)/u);
    expect(existsSync(beside), "the CA file is written beside the URI file").toBe(true);
    const info = statSync(beside);
    expect(info.isFile()).toBe(true);
    expect(info.mode & 0o7777, "the CA file is 0644").toBe(0o644);
    expect(info.uid, "the CA file belongs to the process's effective uid").toBe(process.geteuid!());
    expect(readFileSync(beside, "utf8"), "its bytes are exactly the CA's PEM blocks").toBe(caPem);
    expect(statSync(input.uriOut).mode & 0o7777, "the URI file stays 0600").toBe(0o600);
  });

  live("CHILD-URI-SSLROOTCERT-CHILDPATH: with childCaPath the URI names that path, and the file is still written beside uriOut", { timeout: 120_000 }, async () => {
    const { caPem, input } = await privateCaDeployment();
    const childCaPath = "/run/omega/postgres/postgres-ca.crt";
    await provisionWith({ ...input, childCaPath });
    const uri = readFileSync(input.uriOut, "utf8").trim();
    expect(sslrootcertOf(uri), "the child URI names the path the child sees").toBe(childCaPath);
    expect(uri).toContain(`sslrootcert=${childCaPath}`);
    const beside = path.join(path.dirname(input.uriOut), CA_FILE_NAME);
    expect(existsSync(beside), "the CA file is written beside uriOut").toBe(true);
    expect(readFileSync(beside, "utf8")).toBe(caPem);
    expect(statSync(beside).mode & 0o7777).toBe(0o644);
  });

  live("CHILD-URI-TENANT-CONNECTS: libpq connects with the written child URI and verifies the server against the copied CA", { timeout: 120_000 }, async () => {
    const { input, front, root } = await privateCaDeployment();
    const { role } = await provisionWith(input);
    const uri = readFileSync(input.uriOut, "utf8").trim();
    const before = front.secure();
    const answer = await libpq(uri);
    expect(answer, "the tenant's libpq connects with the child URI as written").toEqual({ ok: true, row: { who: role } });
    expect(front.secure(), "over a verified TLS handshake").toBeGreaterThan(before);
    // The copied CA is what verifies the server: the same URI with another CA's file in sslrootcert is refused by libpq.
    const other = pki(root, "other");
    const otherCa = file(root, "other-ca.pem", other.caPem, 0o644);
    const swapped = uri.replace(/sslrootcert=[^&]*/u, `sslrootcert=${otherCa}`);
    expect(swapped).not.toBe(uri);
    const wrong = await libpq(swapped);
    expect(wrong.ok, "another CA does not verify the server").toBe(false);
    expect(wrong.error ?? "").toMatch(/certificate verify failed|SSL error/u);
  });

  live("CHILD-URI-UNCHANGED-WITHOUT-CAPATH: without caPath the child URI keeps its form and no CA file is written", { timeout: 120_000 }, async () => {
    const root = scratch(), db = await cluster(root);
    const input: Input = {
      adminUriPath: file(root, "admin.uri", `postgresql://admin:${encodeURIComponent(db.password)}@127.0.0.1:${db.port}/${DATABASE}?sslmode=disable&options=-cstatement_timeout%3D5000`),
      keyPath: file(root, "key", KEY), deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri")
    };
    const { role } = await provisionWith(input);
    const uri = readFileSync(input.uriOut, "utf8");
    expect(uri).toMatch(new RegExp(`^postgresql://${role}:[A-Za-z0-9_-]{43}@127\\.0\\.0\\.1:${db.port}/${DATABASE}\\?sslmode=disable&options=-cstatement_timeout%3D5000$`, "u"));
    expect(uri).not.toContain("sslrootcert");
    expect(existsSync(path.join(path.dirname(input.uriOut), CA_FILE_NAME)), "no CA file without caPath").toBe(false);
  });

  it("CHILD-URI-UNCHANGED-WITHOUT-CAPATH (form): the child URI of an admin target is byte-for-byte the form it had", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["postgresql://admin:pw@db.internal:5432/app?sslmode=verify-full", "postgresql://omega_bridge_r_00:secret@db.internal:5432/app?sslmode=verify-full"],
      ["postgres://admin:pw@127.0.0.1:6543/app?sslmode=require&options=-cfoo%3Dbar&connect_timeout=5", "postgres://omega_bridge_r_00:secret@127.0.0.1:6543/app?sslmode=require&options=-cfoo%3Dbar"],
      ["postgresql://admin:pw@[::1]:5432/app", "postgresql://omega_bridge_r_00:secret@[::1]:5432/app"],
      ["postgresql://admin@:5432/app?host=%2Fvar%2Frun%2Fpostgresql", "postgresql://omega_bridge_r_00:secret@:5432/app?host=%2Fvar%2Frun%2Fpostgresql"]
    ];
    for (const [admin, child] of cases) {
      expect(provision.childUri(provision.parseDeploymentAdminUri(admin), "omega_bridge_r_00", "secret"), admin).toBe(child);
    }
  });

  it("CHILD-URI-NO-CA-FILE-ON-FAILURE: a provisioning that does not reach the database writes no CA file", async () => {
    const root = scratch(), material = pki(root, "ca"), other = pki(root, "other"), front = await tlsFront(other);
    const input: Input = {
      adminUriPath: file(root, "admin.uri", `postgresql://admin:pw@localhost:${front.port}/${DATABASE}?sslmode=verify-full&connect_timeout=3`),
      keyPath: file(root, "key", KEY), caPath: file(root, "ca.pem", material.caPem, 0o644), deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri")
    };
    await expect(provisionWith(input)).rejects.toMatchObject({ code: "database_unreachable" });
    expect(existsSync(input.uriOut)).toBe(false);
    expect(existsSync(path.join(root, "out", CA_FILE_NAME))).toBe(false);
  });
});

describe("childCaPath is checked before anything connects", () => {
  it("CHILDCAPATH-REFUSED: a relative path, a .. segment, NUL, %, a comma, whitespace or a non-ASCII character is config_refused with no connection and no output", async () => {
    const root = scratch(), material = pki(root, "ca"), front = await tlsFront(material);
    const base: Input = {
      adminUriPath: file(root, "admin.uri", `postgresql://admin:pw@localhost:${front.port}/${DATABASE}?sslmode=verify-full&connect_timeout=3`),
      keyPath: file(root, "key", KEY), caPath: file(root, "ca.pem", material.caPem, 0o644), deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri")
    };
    const bad = ["postgres-ca.crt", "run/omega/postgres-ca.crt", "/run/omega/../postgres-ca.crt", "/run/omega/..", "/run/omega/postgres\u0000ca.crt", "/run/omega/postgres%20ca.crt",
      "/run/omega/postgres,ca.crt", "/run/omega/postgres ca.crt", "/run/omega/postgres\tca.crt", "/run/omega/postgres\nca.crt", "/run/omega/pöstgres-ca.crt", ""];
    for (const childCaPath of bad) {
      await expect(provisionWith({ ...base, childCaPath }), JSON.stringify(childCaPath)).rejects.toMatchObject(refused);
    }
    for (const childCaPath of [42, null, ["/run/omega/postgres-ca.crt"]]) {
      await expect(provisionWith({ ...base, childCaPath } as unknown as Input), JSON.stringify(childCaPath)).rejects.toMatchObject(refused);
    }
    // childCaPath only means something with caPath: alone it is refused too.
    const { caPath: _unused, ...withoutCa } = base;
    await expect(provisionWith({ ...withoutCa, adminUriPath: file(root, "admin-plain.uri", `postgresql://admin:pw@127.0.0.1:${front.port}/${DATABASE}?sslmode=require&connect_timeout=3`),
      childCaPath: "/run/omega/postgres-ca.crt" }), "childCaPath without caPath").rejects.toMatchObject(refused);
    expect(front.connections(), "no connection was opened, so no password rotated").toBe(0);
    expect(existsSync(path.join(root, "out")), "nothing was written").toBe(false);
  });

  it("CHILDCAPATH-STRICT-CHARSET: a path with ?, #, ~, +, : or any other character outside A-Z a-z 0-9 / . _ - is config_refused with no connection and no output", async () => {
    const root = scratch(), material = pki(root, "ca"), front = await tlsFront(material);
    const base: Input = {
      adminUriPath: file(root, "admin.uri", `postgresql://admin:pw@localhost:${front.port}/${DATABASE}?sslmode=verify-full&connect_timeout=3`),
      keyPath: file(root, "key", KEY), caPath: file(root, "ca.pem", material.caPem, 0o644), deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri")
    };
    for (const childCaPath of ["/run/a?b/ca.crt", "/run/a#b/ca.crt", "/run/~u/ca.crt", "/run/a+b/ca.crt", "/run/a:b/ca.crt", "/run/a&b/ca.crt", "/run/a=b/ca.crt", "/run/a@b/ca.crt"]) {
      await expect(provisionWith({ ...base, childCaPath }), JSON.stringify(childCaPath)).rejects.toMatchObject(refused);
    }
    expect(front.connections(), "no connection was opened, so no password rotated").toBe(0);
    expect(existsSync(path.join(root, "out")), "nothing was written").toBe(false);
  });

  it("DEFAULT-CA-PATH-STRICT: with caPath, a uriOut whose directory has a ? or ~ in its name is config_refused with no connection and no output", async () => {
    const root = scratch(), material = pki(root, "ca"), front = await tlsFront(material);
    for (const directory of ["out?x", "out~x", "out#x"]) {
      const input: Input = {
        adminUriPath: file(root, "admin.uri", `postgresql://admin:pw@localhost:${front.port}/${DATABASE}?sslmode=verify-full&connect_timeout=3`),
        keyPath: file(root, "key", KEY), caPath: file(root, "ca.pem", material.caPem, 0o644), deploymentId: DEPLOYMENT, uriOut: path.join(root, directory, "uri")
      };
      await expect(provisionWith(input), directory).rejects.toMatchObject(refused);
      expect(existsSync(path.join(root, directory)), `${directory} was not created`).toBe(false);
    }
    expect(front.connections(), "no connection was opened, so no password rotated").toBe(0);
  });

  it("CHILDCAPATH-VERBATIM: a path in the allowed set is named in sslrootcert as written, with no percent-encoding", () => {
    const target = provision.parseDeploymentAdminUri("postgresql://admin:pw@localhost:5432/db?sslmode=verify-full");
    const uri = provision.childUri(target, "omega_bridge_r_00", "secret", "/run/omega/postgres/postgres-ca.crt");
    expect(uri).toContain("sslrootcert=/run/omega/postgres/postgres-ca.crt");
    expect(uri).not.toMatch(/sslrootcert=[^&]*%/u);
  });
});
