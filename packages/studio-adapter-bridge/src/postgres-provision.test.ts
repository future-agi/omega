// Postgres provisioning for a deployment, in Node: no Python helper and no helper interpreter. The module is checked against the
// Python provisioning it replaces on a real scram-authenticated cluster from the pgserver wheel (set OMEGA_BRIDGE_TEST_PYTHON to a
// venv python that has pgserver and psycopg). Cases that need that cluster are skipped, loudly, when it is missing.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as provision from "./postgres-provision.js";
import { BRIDGE_CHILD_GID_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE,
  BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, bridgeChildOwner, bridgeHostConfiguration, eraseBridgePostgres, provisionBridgePostgres } from "./postgres-host.js";

const spawned = vi.hoisted(() => ({ execFile: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: ((...args: Parameters<typeof actual.execFile>) => { spawned.execFile += 1; return (actual.execFile as (...inner: unknown[]) => unknown)(...args); }) as typeof actual.execFile };
});

interface Owner { readonly uid: number; readonly gid: number }
interface Secrets { readonly adminUriPath: string; readonly keyPath: string }
interface ProvisionInput extends Secrets { readonly deploymentId: string; readonly uriOut: string; readonly owner?: Owner }
interface Provisioned { readonly schema: string; readonly role: string; readonly created: boolean; readonly rotated: boolean }
interface ControlPlane {
  provisionDeploymentPostgres(input: ProvisionInput): Promise<Provisioned>;
  eraseDeploymentPostgres(input: Secrets & { readonly deploymentId: string }): Promise<{ readonly existed: boolean }>;
}
/** The control plane's two functions, taken from the server-only subpath module ("@omega/studio-adapter-bridge/postgres-provision"), asserted present
 * before any is called (a missing export is a failed assertion, not a TypeError). */
function api(): ControlPlane {
  const found = provision as unknown as Partial<ControlPlane>;
  expect(typeof found.provisionDeploymentPostgres, "provisionDeploymentPostgres is exported").toBe("function");
  expect(typeof found.eraseDeploymentPostgres, "eraseDeploymentPostgres is exported").toBe("function");
  return found as ControlPlane;
}

const PACKAGE = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO = path.resolve(PACKAGE, "..", "..");
const PYTHON = process.env.OMEGA_BRIDGE_TEST_PYTHON ?? path.join(process.env.HOME ?? "", "py312", "bin", "python");
const CLI = path.join(REPO, "sdks", "python", "omega_bridge", "provision_cli.py");
const pgserverBin = ((): string | undefined => {
  if (!existsSync(PYTHON)) return undefined;
  const found = spawnSync(PYTHON, ["-I", "-c", "import pgserver,pathlib;print(pathlib.Path(pgserver.__file__).parent/'pginstall'/'bin')"], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : undefined;
})();
const POSTGRES = pgserverBin !== undefined;
if (!POSTGRES) console.warn("NOT_RUN: OMEGA_BRIDGE_TEST_PYTHON must name a venv python with pgserver; the Postgres cases of postgres-provision.test.ts are skipped");
const live = it.skipIf(!POSTGRES);

const cleanups: Array<() => Promise<void> | void> = [];
// The test setup puts a sign-in guard in NODE_OPTIONS, and the test worker starts with flags in process.execArgv; the module refuses to run with either
// launch channel set. This file runs the module without them and restores them afterwards. The cases that name a channel set their own value for their own duration.
const savedNodeOptions = process.env.NODE_OPTIONS, savedExecArgv = process.execArgv;
beforeAll(() => { delete process.env.NODE_OPTIONS; process.execArgv = []; });
afterAll(() => { if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = savedNodeOptions; process.execArgv = savedExecArgv; });
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1", () => { const address = server.address(); server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0)); });
  server.on("error", reject);
});

/** initdb with scram for every host line; the superuser has a password, so no connection is trusted. */
class Cluster {
  readonly password = "pw-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  port = 0;
  constructor(readonly root: string) {}
  async start(listen = "127.0.0.1"): Promise<void> {
    this.port = await freePort();
    const pwfile = path.join(this.root, "pw");
    writeFileSync(pwfile, this.password);
    execFileSync(path.join(pgserverBin!, "initdb"), ["-D", path.join(this.root, "data"), "-U", "admin", `--pwfile=${pwfile}`, "--auth=scram-sha-256"], { stdio: "ignore" });
    execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", path.join(this.root, "data"), "-o", `-c listen_addresses=${listen} -p ${this.port} -c unix_socket_directories=${this.root}`,
      "-l", path.join(this.root, "log"), "-w", "start"], { stdio: "ignore" });
  }
  uri(database = "postgres", user = "admin", password = this.password): string { return `postgresql://${user}:${password}@127.0.0.1:${this.port}/${database}`; }
  stop(): void { try { execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", path.join(this.root, "data"), "-m", "immediate", "stop"], { stdio: "ignore" }); } catch { /* already stopped */ } }
}

async function client(uri: string) {
  const name = "pg";
  const pg = await import(name) as { Client: new (config: Record<string, unknown>) => { connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } };
  const connection = new pg.Client({ connectionString: uri });
  await connection.connect();
  return connection;
}
async function sql(uri: string, text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
  const connection = await client(uri);
  try { return (await connection.query(text, values)).rows; } finally { await connection.end(); }
}

const scratchRoots: string[] = [];
function scratch(): string {
  const root = mkdtempSync(path.join(PACKAGE, ".omega-pg-provision-"));
  scratchRoots.push(root);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function secret(root: string, name: string, text: string, mode = 0o600): string {
  const file = path.join(root, name);
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
  return file;
}

const KEY = "node-provision-hmac-key-0123456789abcdef";
const DEPLOYMENT = "/srv/deployments/parity-one";
const DATABASE = "omega_parity";

async function startCluster(listen?: string): Promise<{ cluster: Cluster; admin: string; key: string; root: string }> {
  const root = scratch();
  const cluster = new Cluster(root);
  await cluster.start(listen);
  cleanups.push(() => cluster.stop());
  await sql(cluster.uri(), `CREATE DATABASE ${DATABASE}`);
  const admin = secret(root, "admin.uri", cluster.uri(DATABASE));
  const key = secret(root, "key", KEY);
  return { cluster, admin, key, root };
}

function pythonVerb(root: string, admin: string, key: string, args: string[]): { status: number | null; answer: Record<string, unknown> } {
  const done = spawnSync(PYTHON, ["-I", "-B", CLI, ...args], { encoding: "utf8", timeout: 120_000,
    env: { PATH: process.env.PATH ?? "", [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key } });
  return { status: done.status, answer: JSON.parse(done.stdout.trim()) as Record<string, unknown> };
}

/** Everything the provisioning leaves behind that a tenant could rely on, read over the admin connection. */
async function snapshot(cluster: Cluster, role: string, schema: string): Promise<unknown> {
  const rows = await sql(cluster.uri(DATABASE), `SELECT json_build_object(
    'role', (SELECT row_to_json(r) FROM (SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolconnlimit, rolconfig
      FROM pg_catalog.pg_roles WHERE rolname = $1) r),
    'schema', (SELECT row_to_json(s) FROM (SELECT n.nspname, pg_catalog.pg_get_userbyid(n.nspowner) AS owner, n.nspacl::text AS acl FROM pg_catalog.pg_namespace n WHERE n.nspname = $2) s),
    'public', (SELECT n.nspacl::text FROM pg_catalog.pg_namespace n WHERE n.nspname = 'public'),
    'extension', (SELECT n.nspacl::text FROM pg_catalog.pg_namespace n WHERE n.nspname = 'omega_bridge_ext'),
    'defaults', (SELECT coalesce(json_agg(d.defaclacl::text ORDER BY d.defaclobjtype), '[]'::json) FROM pg_catalog.pg_default_acl d JOIN pg_catalog.pg_roles r ON r.oid = d.defaclrole WHERE r.rolname = $1),
    'databases', (SELECT json_agg(json_build_object('name', datname, 'acl', datacl::text) ORDER BY datname) FROM pg_catalog.pg_database)
  ) AS value`, [role, schema]);
  return rows[0]!.value;
}

describe("Postgres provisioning in Node matches the Python provisioning it replaces", () => {
  live("NODE-PROVISION-PARITY: the same role, schema, grants, defaults and search_path, and a child URI that reaches its own schema only", { timeout: 240_000 }, async () => {
    const { provisionDeploymentPostgres } = api();
    const python = await startCluster(), node = await startCluster();
    const pyOut = path.join(python.root, "out-py", "uri"), nodeOut = path.join(node.root, "out-node", "uri");
    const pyRun = pythonVerb(python.root, python.admin, python.key, ["provision", "--deployment", DEPLOYMENT, "--uri-out", pyOut]);
    expect(pyRun.status, JSON.stringify(pyRun.answer)).toBe(0);
    const result = await provisionDeploymentPostgres({ adminUriPath: node.admin, keyPath: node.key, deploymentId: DEPLOYMENT, uriOut: nodeOut });
    expect(result).toEqual({ schema: pyRun.answer.schema, role: pyRun.answer.role, created: true, rotated: false });
    expect(await snapshot(node.cluster, result.role, result.schema)).toEqual(await snapshot(python.cluster, String(pyRun.answer.role), String(pyRun.answer.schema)));
    // The child URI connects as the deployment's own role and works in its own schema only.
    const childUri = readFileSync(nodeOut, "utf8").trim();
    const child = await client(childUri);
    try {
      expect((await child.query("SELECT current_user AS who, current_schema() AS schema")).rows[0]).toEqual({ who: result.role, schema: result.schema });
      await child.query("CREATE TABLE notes (id integer)");
      await child.query("INSERT INTO notes VALUES (7)");
      expect((await child.query(`SELECT id FROM "${result.schema}".notes`)).rows).toEqual([{ id: 7 }]);
      await expect(child.query("CREATE TABLE public.leak (id integer)")).rejects.toThrow(/permission denied/);
    } finally { await child.end(); }
    // Provisioning again rotates the password: the first URI stops working and the result says so.
    const again = await provisionDeploymentPostgres({ adminUriPath: node.admin, keyPath: node.key, deploymentId: DEPLOYMENT, uriOut: nodeOut });
    expect(again).toEqual({ schema: result.schema, role: result.role, created: false, rotated: true });
    await expect(client(childUri)).rejects.toThrow();
    expect((await sql(readFileSync(nodeOut, "utf8").trim(), "SELECT 1 AS ok"))[0]).toEqual({ ok: 1 });
  });

  live("NODE-ERASE-PARITY: erase leaves no role, schema or grants, and a second erase reports existed false", { timeout: 240_000 }, async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const python = await startCluster(), node = await startCluster();
    const pyOut = path.join(python.root, "out-py", "uri"), nodeOut = path.join(node.root, "out-node", "uri");
    const pyProvision = pythonVerb(python.root, python.admin, python.key, ["provision", "--deployment", DEPLOYMENT, "--uri-out", pyOut]);
    const provisioned = await provisionDeploymentPostgres({ adminUriPath: node.admin, keyPath: node.key, deploymentId: DEPLOYMENT, uriOut: nodeOut });
    for (const uri of [readFileSync(pyOut, "utf8").trim(), readFileSync(nodeOut, "utf8").trim()]) await sql(uri, "CREATE TABLE kept (id integer)");
    const pyErase = pythonVerb(python.root, python.admin, python.key, ["erase", "--deployment", DEPLOYMENT]);
    expect(pyErase.answer).toEqual({ ok: true, verb: "erase", existed: true });
    expect(await eraseDeploymentPostgres({ adminUriPath: node.admin, keyPath: node.key, deploymentId: DEPLOYMENT })).toEqual({ existed: true });
    const after = await snapshot(node.cluster, provisioned.role, provisioned.schema) as Record<string, unknown>;
    expect(after.role).toBeNull();
    expect(after.schema).toBeNull();
    expect(after).toEqual(await snapshot(python.cluster, String(pyProvision.answer.role), String(pyProvision.answer.schema)));
    expect(await eraseDeploymentPostgres({ adminUriPath: node.admin, keyPath: node.key, deploymentId: DEPLOYMENT })).toEqual({ existed: false });
    await expect(client(readFileSync(nodeOut, "utf8").trim())).rejects.toThrow();
  });
});

describe("provisioning under per-deployment child identities runs in the platform, without a process; serve refuses it", () => {
  it("NODE-PROVISION-NO-EXEC: serve refuses under Layout H, no helper process starts, and the helper interpreter variable names nothing that runs", async () => {
    const root = scratch();
    const admin = secret(root, "admin.uri", "postgresql://admin:planted-password@127.0.0.1:1/postgres"), key = secret(root, "key", KEY);
    // The variable names a script that would record that it ran; under per-deployment child identities nothing may run it.
    const marker = path.join(root, "interpreter-ran"), interpreter = path.join(root, "interpreter");
    writeFileSync(interpreter, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    const environment = { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key, PATH: process.env.PATH ?? "", [BRIDGE_POSTGRES_PYTHON_VARIABLE]: interpreter,
      [BRIDGE_CHILD_UID_VARIABLE]: String(process.getuid!() + 1), [BRIDGE_CHILD_GID_VARIABLE]: String(process.getgid!() + 1) };
    spawned.execFile = 0;
    // Serve no longer provisions under Layout H: the admin and key path variables are refused with the fixed Layout H message, for provision and erase.
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root })).rejects.toThrow(/^bridge postgres provisioning refused under Layout H$/);
    await expect(eraseBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root })).rejects.toThrow(/^bridge postgres provisioning refused under Layout H$/);
    expect(stderr.mock.calls.map(call => String(call[0]))).toEqual(Array(2).fill("Layout H refused the bridge postgres provisioning: the platform provisions the deployment database before the start\n"));
    stderr.mockRestore();
    expect(spawned.execFile).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(root, "data"))).toBe(false);
    // The platform's provisioning (the server-only subpath module) runs in its own process without starting one: the same unreachable admin URI
    // answers database_unreachable and the interpreter variable still names nothing that runs.
    const { provisionDeploymentPostgres } = api();
    await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: "/srv/deployments/no-exec", uriOut: path.join(root, "out", "uri") }))
      .rejects.toThrow(/^bridge postgres provisioning failed: database_unreachable$/);
    expect(spawned.execFile).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  live("NODE-PROVISION-PLATFORM-HANDOFF: under Layout H the platform provisions first, serve takes the child URI file only, and the platform erases", { timeout: 240_000 }, async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const { cluster, admin, key, root } = await startCluster();
    const uriOut = path.join(root, "platform-out", "uri");
    const provisioned = await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut });
    expect(provisioned.created).toBe(true);
    const environment = { [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1", [BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]: uriOut, PATH: process.env.PATH ?? "",
      [BRIDGE_CHILD_UID_VARIABLE]: String(process.getuid!() + 1), [BRIDGE_CHILD_GID_VARIABLE]: String(process.getgid!() + 1) };
    // The admin URI path and the key path, names and values, never enter serve's environment.
    for (const name of [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE]) expect(Object.keys(environment)).not.toContain(name);
    for (const value of [admin, key]) expect(Object.values(environment)).not.toContain(value);
    spawned.execFile = 0;
    const child = await provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root });
    expect(child?.file).toBe(uriOut);
    expect(await eraseBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root })).toBe(false);
    expect(spawned.execFile).toBe(0);
    expect((await sql(readFileSync(child!.file, "utf8").trim(), "SELECT current_user AS who"))[0]).toEqual({ who: provisioned.role });
    child?.cleanup();
    expect(await eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT })).toEqual({ existed: true });
    const after = await snapshot(cluster, provisioned.role, provisioned.schema) as Record<string, unknown>;
    expect(after.role).toBeNull();
    expect(after.schema).toBeNull();
  });

  it("HOSTED-SAME-UID-SHAPE: the platform marker with a 0600 URI path and no child ids hands the path over as it is: no provisioning, no process, no child identity", async () => {
    const root = scratch();
    const file = secret(root, "child.uri", "postgresql://role:pw@127.0.0.1:1/postgres");
    const environment = { [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1", [BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]: file, PATH: process.env.PATH ?? "" };
    expect(bridgeChildOwner(bridgeHostConfiguration(environment))).toBeUndefined();
    spawned.execFile = 0;
    const child = await provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root });
    expect(child?.file).toBe(file);
    expect(spawned.execFile).toBe(0);
    child?.cleanup();
    expect(existsSync(file)).toBe(true);
  });

  it("PLATFORM-CONTAINER-NO-ADMIN: a platform container that holds an admin or key path is refused before anything runs", async () => {
    const root = scratch();
    const file = secret(root, "child.uri", "postgresql://role:pw@127.0.0.1:1/postgres");
    const admin = secret(root, "admin.uri", "postgresql://admin:planted-password@127.0.0.1:1/postgres"), key = secret(root, "key", KEY);
    spawned.execFile = 0;
    for (const extra of [{ [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin }, { [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key }, { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key }]) {
      const environment = { [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1", [BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]: file, PATH: process.env.PATH ?? "", ...extra };
      await expect(provisionBridgePostgres({ environment, dataDir: path.join(root, "data"), cwd: root })).rejects.toThrow(/^bridge postgres configuration refused$/);
    }
    expect(spawned.execFile).toBe(0);
  });
});

describe("the control plane's inputs are checked before anything connects", () => {
  async function listener(): Promise<{ port: number; connections: () => number }> {
    let count = 0;
    const server = net.createServer(socket => { count += 1; socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    return { port: (server.address() as net.AddressInfo).port, connections: () => count };
  }
  const refused = { message: "bridge postgres provisioning failed: config_refused" };

  it("NODE-INPUTS-CHECKED: a symlink, a wrong mode, another owner, an oversize file and a short key are each refused, and nothing connects", async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const root = scratch(), seen = await listener();
    const uri = `postgresql://admin:planted-password@127.0.0.1:${seen.port}/postgres`;
    const admin = secret(root, "admin.uri", uri), key = secret(root, "key", KEY);
    const link = path.join(root, "admin.link");
    symlinkSync(admin, link);
    const open = secret(root, "admin.open", uri, 0o644), keyOpen = secret(root, "key.open", KEY, 0o644);
    const big = secret(root, "admin.big", uri + "#" + "x".repeat(4100)), keyBig = secret(root, "key.big", "k".repeat(1025));
    const keyShort = secret(root, "key.short", "short-key");
    const uriOut = path.join(root, "out", "uri");
    const attempts: Array<[string, Secrets]> = [
      ["admin symlink", { adminUriPath: link, keyPath: key }], ["admin mode", { adminUriPath: open, keyPath: key }], ["key mode", { adminUriPath: admin, keyPath: keyOpen }],
      ["admin size", { adminUriPath: big, keyPath: key }], ["key size", { adminUriPath: admin, keyPath: keyBig }], ["key length", { adminUriPath: admin, keyPath: keyShort }],
      ["relative path", { adminUriPath: "admin.uri", keyPath: key }], ["missing file", { adminUriPath: path.join(root, "absent"), keyPath: key }]
    ];
    for (const [name, secrets] of attempts) {
      await expect(provisionDeploymentPostgres({ ...secrets, deploymentId: DEPLOYMENT, uriOut }), name).rejects.toMatchObject(refused);
      await expect(eraseDeploymentPostgres({ ...secrets, deploymentId: DEPLOYMENT }), `${name} (erase)`).rejects.toMatchObject(refused);
    }
    // A file another uid owns: the effective uid is read at call time.
    vi.spyOn(process, "geteuid").mockReturnValue(process.geteuid!() + 1);
    await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut }), "owner").rejects.toMatchObject(refused);
    vi.restoreAllMocks();
    expect(seen.connections()).toBe(0);
    expect(existsSync(uriOut)).toBe(false);
  });

  it("NODE-NO-SECRET-LEAK: no error, log line or stream carries the admin URI, its password or host, or the key", async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const root = scratch();
    const planted = { password: "planted-password-4f1c9", host: "10.255.255.1", key: "planted-hmac-key-0123456789ab" };
    const admin = secret(root, "admin.uri", `postgresql://planted-admin:${planted.password}@${planted.host}:1/postgres?connect_timeout=1&sslmode=require`), key = secret(root, "key", planted.key);
    const captured: string[] = [];
    for (const stream of [process.stderr, process.stdout]) vi.spyOn(stream, "write").mockImplementation(((chunk: unknown) => { captured.push(String(chunk)); return true; }) as never);
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => { captured.push(parts.map(String).join(" ")); });
    const errors: unknown[] = [];
    const collect = async (promise: Promise<unknown>) => { try { await promise; errors.push("no error"); } catch (error) { errors.push(error); } };
    await collect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") }));
    await collect(eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT }));
    await collect(provisionDeploymentPostgres({ adminUriPath: path.join(root, "absent"), keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") }));
    const unset = secret(root, "unset.uri", `postgresql://planted-admin:${planted.password}@${planted.host}:1/postgres`);
    await collect(provisionDeploymentPostgres({ adminUriPath: unset, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") }));
    vi.restoreAllMocks();
    expect(errors.map(error => (error as Error).message)).toEqual([
      "bridge postgres provisioning failed: database_unreachable", "bridge postgres provisioning failed: database_unreachable", "bridge postgres provisioning failed: config_refused",
      "bridge postgres provisioning failed: config_refused"
    ]);
    expect(captured.join("")).toContain("verify-full for a host name");
    const blob = [...errors.map(error => `${(error as Error).message}\n${(error as Error).stack ?? ""}\n${JSON.stringify(Object.entries(error as object))}`), ...captured].join("\n");
    for (const value of [planted.password, planted.host, planted.key, "planted-admin", admin, key, "postgresql://"]) expect(blob).not.toContain(value);
  }, 60_000);

  live("NODE-NO-SECRET-LEAK on a refused statement: an admin role without the needed privileges is provision_failed, naming nothing", { timeout: 120_000 }, async () => {
    const { provisionDeploymentPostgres } = api();
    const { cluster, root, key } = await startCluster();
    await sql(cluster.uri(), "CREATE ROLE weak LOGIN PASSWORD 'weak-planted-password'");
    await sql(cluster.uri(), `GRANT CONNECT ON DATABASE ${DATABASE} TO weak`);
    const weak = secret(root, "weak.uri", cluster.uri(DATABASE, "weak", "weak-planted-password"));
    const failure = await provisionDeploymentPostgres({ adminUriPath: weak, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") }).then(() => undefined, (error: Error) => error);
    expect(failure?.message).toBe("bridge postgres provisioning failed: provision_failed");
    expect(`${failure?.message}${failure?.stack}`).not.toContain("weak-planted-password");
  });
});

describe("the child URI file", () => {
  live("NODE-URI-FILE: a 0700 directory and a 0600 file owned by the host; a planted symlink at the final name or the directory is not followed", { timeout: 120_000 }, async () => {
    const { provisionDeploymentPostgres } = api();
    const { admin, key, root } = await startCluster();
    const uriOut = path.join(root, "fresh", "uri");
    await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut });
    expect(statSync(path.dirname(uriOut)).mode & 0o777).toBe(0o700);
    expect(statSync(uriOut).mode & 0o777).toBe(0o600);
    expect(statSync(uriOut).uid).toBe(process.getuid!());
    // A symlink planted at the final name is replaced, never written through.
    const victim = path.join(root, "victim");
    writeFileSync(victim, "untouched", { mode: 0o600 });
    const planted = path.join(root, "planted", "uri");
    mkdirSync(path.dirname(planted), { mode: 0o700 });
    symlinkSync(victim, planted);
    await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: planted });
    expect(readFileSync(victim, "utf8")).toBe("untouched");
    expect(lstatSync(planted).isSymbolicLink()).toBe(false);
    expect(readFileSync(planted, "utf8")).toMatch(/^postgresql:\/\//);
    // A directory that is a symlink, or has group or other bits, is refused.
    const real = path.join(root, "real"), linked = path.join(root, "linked");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, linked);
    await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(linked, "uri") })).rejects.toMatchObject({ message: "bridge postgres provisioning failed: config_refused" });
    expect(existsSync(path.join(real, "uri"))).toBe(false);
    const open = path.join(root, "open");
    mkdirSync(open, { mode: 0o755 });
    chmodSync(open, 0o755);
    await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(open, "uri") })).rejects.toMatchObject({ message: "bridge postgres provisioning failed: config_refused" });
    expect(existsSync(path.join(open, "uri"))).toBe(false);
  });
});

describe("identifiers", () => {
  live("NODE-SQL-QUOTING: a deployment id or key with SQL metacharacters yields hex names and cannot inject", { timeout: 120_000 }, async () => {
    const { provisionDeploymentPostgres } = api();
    const { cluster, root, admin } = await startCluster();
    const hostile = [`x"; DROP ROLE admin; --`, `a'b\\c$$ ; CREATE ROLE evil SUPERUSER; --`, "../../etc/passwd", "ünïcode-deployment\u0000"];
    for (const [index, deploymentId] of hostile.entries()) {
      const key = secret(root, `key-${index}`, `k"; DROP SCHEMA public CASCADE; --${index}-0123456789abcdef`);
      const out = path.join(root, `out-${index}`, "uri");
      const result = await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId, uriOut: out });
      expect(result.role).toMatch(/^omega_bridge_r_[0-9a-f]{32}$/);
      expect(result.schema).toMatch(/^omega_bridge_[0-9a-f]{32}$/);
    }
    const roles = (await sql(cluster.uri(), "SELECT rolname FROM pg_roles WHERE rolname IN ('admin', 'evil')")).map(row => row.rolname);
    expect(roles).toEqual(["admin"]);
    expect((await sql(cluster.uri(DATABASE), "SELECT 1 AS ok FROM pg_namespace WHERE nspname = 'public'"))).toHaveLength(1);
  });
});

describe("the control plane's functions take their inputs from their arguments", () => {
  live("NODE-PROVISION-PUBLIC-API: provision and erase answer as the Python provisioning does, with an empty process environment", { timeout: 240_000 }, async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const { admin, key, root } = await startCluster();
    const saved = { ...process.env };
    for (const name of Object.keys(process.env)) delete process.env[name];
    try {
      const out = path.join(root, "out", "uri");
      const first = await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: out });
      expect(first.created).toBe(true);
      expect(first.rotated).toBe(false);
      expect(await eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT })).toEqual({ existed: true });
      expect(await eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT })).toEqual({ existed: false });
    } finally { Object.assign(process.env, saved); }
  });
});

describe("without per-deployment child identities nothing changes", () => {
  it("NODE-PROVISION-GUARD-HELPER-UNCHANGED: the self-hosted path still runs the Python helper", async () => {
    const root = scratch();
    const admin = secret(root, "admin.uri", "postgresql://admin:planted-password@127.0.0.1:1/postgres"), key = secret(root, "key", KEY);
    const helper = path.join(root, "provision_cli.py");
    writeFileSync(helper, "import sys\nsys.stdout.write('{\"ok\":false,\"code\":\"fixture\"}')\nsys.exit(7)\n");
    spawned.execFile = 0;
    await expect(provisionBridgePostgres({ environment: { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: PYTHON_FOR_STUB, PATH: process.env.PATH ?? "" },
      dataDir: path.join(root, "data"), cwd: root, helperPath: helper })).rejects.toThrow("bridge postgres provision failed: fixture");
    expect(spawned.execFile).toBe(1);
  });
});
interface AdminTargetShape { host: string; port: number; user: string; password: string; database: string; sslmode: string | null; childQuery: string }
interface Vectors {
  accept: Array<AdminTargetShape & { name: string; uri: string }>;
  refuse: Array<{ name: string; uri: string }>;
}
const VECTORS = JSON.parse(readFileSync(path.join(REPO, "sdks", "python", "omega_bridge", "fixtures", "postgres-admin-uri-vectors.json"), "utf8")) as Vectors;
const refusedMessage = "bridge postgres provisioning failed: config_refused";
function parser(): (raw: string) => AdminTargetShape {
  const found = (provision as unknown as { parseDeploymentAdminUri?: (raw: string) => AdminTargetShape }).parseDeploymentAdminUri;
  expect(typeof found, "parseDeploymentAdminUri is exported by postgres-provision.ts").toBe("function");
  return found!;
}
/** A sentinel on 127.0.0.1 and, on the same port, on ::1; both count in `connections()`. Where IPv6 loopback is absent the ::1 listener is skipped, with a note on stderr. */
async function sentinelListener(): Promise<{ port: number; connections: () => number; ipv6: boolean }> {
  let count = 0;
  const server = net.createServer(socket => { count += 1; socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as net.AddressInfo).port;
  const second = net.createServer(socket => { count += 1; socket.destroy(); });
  const ipv6 = await new Promise<boolean>(resolve => { second.once("error", () => resolve(false)); second.listen(port, "::1", () => resolve(true)); });
  if (ipv6) cleanups.push(() => new Promise<void>(resolve => second.close(() => resolve())));
  else console.warn("SKIPPED: IPv6 loopback (::1) is absent or its port is taken, so the ::1 sentinel is not listening in this run");
  return { port, connections: () => count, ipv6 };
}
/** The decoded value of every `host=` pair in a child query. */
const hostValuesOf = (childQuery: string): string[] => childQuery.split("&").filter(pair => pair.startsWith("host=")).map(pair => decodeURIComponent(pair.slice("host=".length)));
/** Accepted URIs the tests build themselves, over the host classes and query keys; each must keep a bracket out of the child's host= value. */
const GENERATED_ACCEPTS = [
  "postgresql://u:p@:5432/d?host=%2Fvar%2Frun%2Fpostgresql", "postgresql://u:p@:5432/d?host=%2Ftmp%2Fsock&sslmode=disable", "postgresql://u:p@:5432/d?host=%3A%3A1",
  "postgresql://u:p@:5432/d?host=2001%3Adb8%3A%3A1&sslmode=require", "postgresql://u:p@:5432/d?host=db.example.com&sslmode=verify-full&options=-cx%3D%5B1%5D",
  "postgresql://u:p@[2001:db8::1]:5432/d?sslmode=require", "postgresql://u:p@[::1]:5432/d?options=-csearch_path%3D[a]"
];
const PG_ENVIRONMENT_NAMES = ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSSLMODE", "PGBINARY", "PGCLIENT_ENCODING", "PGREPLICATION", "PGSSLNEGOTIATION", "PGAPPNAME",
  "PGPASSFILE", "PGCONNECT_TIMEOUT", "USER", "NODE_PG_FORCE_NATIVE"];
async function withEnvironment<T>(values: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(values)) { saved[name] = process.env[name]; process.env[name] = value; }
  try { return await body(); } finally { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } }
}

describe("the admin URI is parsed by the module and the connection reads no environment", () => {
  it("NODE-ADMIN-URI-VECTORS: every accepted vector parses to its target and child query, and every refused vector is config_refused", () => {
    const parse = parser();
    for (const row of VECTORS.accept) {
      const got = parse(row.uri);
      expect(got, row.name).toMatchObject({ host: row.host, port: row.port, user: row.user, password: row.password, database: row.database, sslmode: row.sslmode, childQuery: row.childQuery });
    }
    for (const row of VECTORS.refuse) expect(() => parse(row.uri), row.name).toThrow(refusedMessage);
  });

  it("NODE-URI-MISSING-PORT-OR-HOST-REFUSED: a URI without a port or a host is refused, and no PG variable is used to fill it in", async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const root = scratch(), seen = await sentinelListener();
    const key = secret(root, "key", KEY);
    const uriOut = path.join(root, "out", "uri");
    const cases = ["postgresql://admin:pw@127.0.0.1/postgres", "postgresql://admin:pw@:5432/postgres", "postgresql://admin:pw@/postgres", "postgresql://admin:pw@127.0.0.1:/postgres"];
    await withEnvironment({ PGHOST: "127.0.0.1", PGPORT: String(seen.port) }, async () => {
      for (const [index, uri] of cases.entries()) {
        const admin = secret(root, `admin-${index}.uri`, uri);
        await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut }), uri).rejects.toMatchObject({ message: refusedMessage });
        await expect(eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT }), `${uri} (erase)`).rejects.toMatchObject({ message: refusedMessage });
      }
    });
    expect(seen.connections()).toBe(0);
  });

  it("NODE-UNSET-SSLMODE-NONLOOPBACK-REFUSED: a non-loopback host with no sslmode is config_refused, nothing connects, and a loopback host, a socket path or a set sslmode is accepted", async () => {
    const parse = parser();
    const refusedUris = ["postgresql://u:p@db.example.invalid:5432/d", "postgresql://u:p@:5432/d?host=db.example.invalid", "postgresql://u:p@[2001:db8::1]:5432/d",
      "postgresql://u:p@db.example.invalid:5432/d?connect_timeout=5"];
    for (const uri of refusedUris) expect(() => parse(uri), uri).toThrow(refusedMessage);
    const acceptedUris = ["postgresql://u:p@localhost:5432/d", "postgresql://u:p@127.0.0.1:5432/d", "postgresql://u:p@127.9.8.7:5432/d", "postgresql://u:p@[::1]:5432/d",
      "postgresql://u:p@:5432/d?host=%2Fvar%2Frun%2Fpostgresql", "postgresql://u:p@203.0.113.7:5432/d?sslmode=require", "postgresql://u:p@db.example.invalid:5432/d?sslmode=verify-full"];
    for (const uri of acceptedUris) expect(() => parse(uri), uri).not.toThrow();
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const root = scratch(), key = secret(root, "key", KEY);
    const admin = secret(root, "admin.uri", refusedUris[0]!);
    await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") })).rejects.toMatchObject({ message: refusedMessage });
    await expect(eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT })).rejects.toMatchObject({ message: refusedMessage });
  });

  it("NODE-HOSTNAME-REQUIRES-VERIFY-FULL: a host name that is not loopback takes sslmode=verify-full only, whatever else the URI sets", () => {
    const parse = parser();
    for (const mode of ["", "?sslmode=disable", "?sslmode=require", "?sslmode=verify-ca"]) {
      expect(() => parse(`postgresql://u:p@db.example.invalid:5432/d${mode}`), `host name ${mode}`).toThrow(refusedMessage);
      expect(() => parse(`postgresql://u:p@:5432/d?host=db.example.invalid${mode === "" ? "" : `&${mode.slice(1)}`}`), `?host= name ${mode}`).toThrow(refusedMessage);
    }
    expect(() => parse("postgresql://u:p@db.example.invalid:5432/d?sslmode=verify-full")).not.toThrow();
  });

  it("NODE-VERIFY-CA-REFUSED: sslmode=verify-ca is refused for every host, since sslrootcert is refused and nothing anchors the chain", () => {
    const parse = parser();
    for (const host of ["db.example.invalid", "203.0.113.7", "[2001:db8::1]", "127.0.0.1", "localhost", "[::1]"]) {
      expect(() => parse(`postgresql://u:p@${host}:5432/d?sslmode=verify-ca`), host).toThrow(refusedMessage);
    }
    expect(() => parse("postgresql://u:p@:5432/d?host=%2Fvar%2Frun%2Fpostgresql&sslmode=verify-ca")).toThrow(refusedMessage);
  });

  it("NODE-DISABLE-ONLY-LOOPBACK-OR-SOCKET: sslmode=disable is accepted for a loopback host or a socket directory and refused for any other host", () => {
    const parse = parser();
    for (const host of ["127.0.0.1", "127.9.8.7", "localhost", "[::1]"]) expect(() => parse(`postgresql://u:p@${host}:5432/d?sslmode=disable`), host).not.toThrow();
    expect(() => parse("postgresql://u:p@:5432/d?host=%2Fvar%2Frun%2Fpostgresql&sslmode=disable")).not.toThrow();
    for (const host of ["203.0.113.7", "[2001:db8::1]", "db.example.invalid"]) expect(() => parse(`postgresql://u:p@${host}:5432/d?sslmode=disable`), host).toThrow(refusedMessage);
  });

  it("NODE-REQUIRE-ONLY-IP-LITERAL: sslmode=require is accepted for an IP literal and refused for a host name", () => {
    const parse = parser();
    for (const host of ["203.0.113.7", "[2001:db8::1]", "127.0.0.1"]) expect(() => parse(`postgresql://u:p@${host}:5432/d?sslmode=require`), host).not.toThrow();
    expect(() => parse("postgresql://u:p@db.example.invalid:5432/d?sslmode=require")).toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@:5432/d?host=db.example.invalid&sslmode=require")).toThrow(refusedMessage);
  });

  it("NODE-HOST-CLASSIFIER-NETISIP: forms that net.isIP scores 0 are refused with every sslmode that could admit them", () => {
    const parse = parser();
    const bracketForms = ["[dead:beef]", "[a:b]", "[1:2:3]", "[::1::]"];
    const nameForms = ["127.0.0.08", "127.0.0.01", "127.08.0.1", "010.0.0.1", "10.0.0.099", "0x7f.0.0.1", "2130706433"];
    for (const host of [...bracketForms, ...nameForms]) {
      for (const mode of ["", "?sslmode=require", "?sslmode=disable"]) expect(() => parse(`postgresql://u:p@${host}:5432/d${mode}`), `${host} ${mode}`).toThrow(refusedMessage);
    }
    for (const host of bracketForms) expect(() => parse(`postgresql://u:p@${host}:5432/d?sslmode=verify-full`), `${host} verify-full`).toThrow(refusedMessage);
    for (const host of bracketForms) expect(() => parse(`postgresql://u:p@:5432/d?host=${encodeURIComponent(host)}&sslmode=verify-full`), `?host= ${host}`).toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@[127.0.0.1]:5432/d?sslmode=require"), "bracketed v4").toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@[[::1]]:5432/d?sslmode=require"), "double brackets").toThrow(refusedMessage);
  });

  it("NODE-SOCKET-NO-TLS: a socket directory takes sslmode unset or disable only", () => {
    const parse = parser();
    for (const mode of ["require", "verify-full"]) expect(() => parse(`postgresql://u:p@:5432/d?host=%2Ftmp%2Fsock&sslmode=${mode}`), mode).toThrow(refusedMessage);
    for (const mode of ["", "&sslmode=disable"]) expect(() => parse(`postgresql://u:p@:5432/d?host=%2Ftmp%2Fsock${mode}`), mode).not.toThrow();
  });

  it("NODE-LOCALHOST-EXACT: only the lowercase name localhost is loopback; other spellings are host names", () => {
    const parse = parser();
    expect(() => parse("postgresql://u:p@localhost:5432/d?sslmode=require")).toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@LOCALHOST:5432/d?sslmode=require")).toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@:5432/d?host=LOCALHOST&sslmode=disable")).toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@localhost.:5432/d?sslmode=disable")).toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@localhost.localdomain:5432/d?sslmode=disable")).toThrow(refusedMessage);
    for (const mode of ["", "?sslmode=disable", "?sslmode=verify-full"]) expect(() => parse(`postgresql://u:p@localhost:5432/d${mode}`), mode).not.toThrow();
  });

  it("NODE-MAPPED-V4-NOT-LOOPBACK: ::ffff:127.0.0.1 is an IP address that is not loopback", () => {
    const parse = parser();
    expect(() => parse("postgresql://u:p@[::ffff:127.0.0.1]:5432/d?sslmode=disable")).toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@[::ffff:127.0.0.1]:5432/d")).toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@:5432/d?host=%3A%3Affff%3A127.0.0.1&sslmode=disable")).toThrow(refusedMessage);
    expect(() => parse("postgresql://u:p@[::ffff:127.0.0.1]:5432/d?sslmode=require")).not.toThrow();
  });

  it("NODE-HOST-MALFORMED: a comma multi-host, an empty host, a space and a % in the host are config_refused", () => {
    const parse = parser();
    for (const uri of ["postgresql://u:p@host1,host2:5432/d?sslmode=verify-full", "postgresql://u:p@:5432/d?host=host1%2Chost2&sslmode=verify-full",
      "postgresql://u:p@:5432/d?host=&sslmode=verify-full", "postgresql://u:p@:5432/d?host=db%20x&sslmode=verify-full",
      "postgresql://u:p@:5432/d?host=fe80%3A%3A1%25eth0&sslmode=require", "postgresql://u:p@:5432/d?host=fe80%3A%3A1%25eth0&sslmode=verify-full",
      "postgresql://u:p@:5432/d?host=db%25x&sslmode=verify-full"]) expect(() => parse(uri), uri).toThrow(refusedMessage);
  });

  it("NODE-CLASSIFIED-EQUALS-DIALED: the host the classifier saw is the host in the target, byte for byte, on the authority route and the ?host= route and the sslmode table holds for canonical hosts", () => {
    const parse = parser();
    expect(parse("postgresql://u:p@:5432/d?host=db.example.com&sslmode=verify-full").host).toBe("db.example.com");
    expect(parse("postgresql://u:p@:5432/d?host=%2Ftmp%2Fsock").host).toBe("/tmp/sock");
    for (const [uri, dialed] of [["postgresql://u:p@127.0.0.1:5432/d?sslmode=require", "127.0.0.1"], ["postgresql://u:p@[::1]:5432/d", "::1"], ["postgresql://u:p@:5432/d?host=%3A%3A1", "::1"],
      ["postgresql://u:p@localhost:5432/d?sslmode=disable", "localhost"], ["postgresql://u:p@203.0.113.7:5432/d?sslmode=require", "203.0.113.7"],
      ["postgresql://u:p@[2001:db8::1]:5432/d?sslmode=require", "2001:db8::1"], ["postgresql://u:p@db.example.com:5432/d?sslmode=verify-full", "db.example.com"],
      ["postgresql://u:p@db1.example.com:5432/d?sslmode=verify-full", "db1.example.com"], ["postgresql://u:p@123db.example.com:5432/d?sslmode=verify-full", "123db.example.com"]] as const) {
      expect(parse(uri).host, uri).toBe(dialed);
    }
  });

  it("NODE-HOST-UPPERCASE-REFUSED: a host with an uppercase letter is refused on the authority route and the ?host= route", () => {
    const parse = parser();
    for (const uri of ["postgres://u:p@LOCALHOST:5432/d?sslmode=disable", "postgres://u:p@:5432/d?host=LOCALHOST&sslmode=disable", "postgres://u:p@Db.Example.com:5432/d?sslmode=verify-full",
      "postgres://u:p@:5432/d?host=Db.example.com&sslmode=verify-full"]) expect(() => parse(uri), uri).toThrow(refusedMessage);
    expect(parse("postgres://u:p@localhost:5432/d?sslmode=disable").host).toBe("localhost");
  });

  it("NODE-HOST-NUMERIC-NAMES: a name that inet_aton or getaddrinfo could read as an IPv4 address is refused", () => {
    const parse = parser();
    for (const host of ["127.1", "0177.0.0.1", "0x7f.1", "2130706433", "10.1", "db.123", "0x.example.com", "a.0x7f.example.com"]) {
      for (const mode of ["verify-full", "require"]) expect(() => parse(`postgresql://u:p@${host}:5432/d?sslmode=${mode}`), `${host} ${mode}`).toThrow(refusedMessage);
    }
    for (const host of ["db1.example.com", "123db.example.com"]) expect(() => parse(`postgresql://u:p@${host}:5432/d?sslmode=verify-full`), host).not.toThrow();
  });

  it("NODE-QUERY-HOST-BRACKETS-REFUSED: brackets in ?host= are refused, and no accepted vector's child query carries one", () => {
    const parse = parser();
    for (const host of ["%5B%3A%3A1%5D", "[::1]"]) {
      for (const mode of ["", "&sslmode=require", "&sslmode=verify-full"]) expect(() => parse(`postgresql://u:p@:5432/d?host=${host}${mode}`), `${host}${mode}`).toThrow(refusedMessage);
    }
    expect(() => parse("postgresql://u:p@:5432/d?host=%5B2001%3Adb8%3A%3A1%5D&sslmode=require")).toThrow(refusedMessage);
    for (const row of VECTORS.accept) expect(hostValuesOf(parse(row.uri).childQuery), row.name).toEqual(expect.not.arrayContaining([expect.stringMatching(/[\[\]]/u)]));
    for (const uri of GENERATED_ACCEPTS) expect(hostValuesOf(parse(uri).childQuery), uri).toEqual(expect.not.arrayContaining([expect.stringMatching(/[\[\]]/u)]));
  });

  it("NODE-QUERY-HOST-SOCKET-BRACKETS-REFUSED: a bracket in a socket-directory ?host=, raw or escaped, is refused", () => {
    const parse = parser();
    for (const host of ["/tmp/[x]", "%2Ftmp%2F%5Bx%5D", "%2Ftmp%2F%5Bx", "/tmp/x]", "%2Ftmp%2Fx%5D"]) {
      for (const mode of ["", "&sslmode=disable"]) expect(() => parse(`postgresql://u:p@:5432/d?host=${host}${mode}`), `${host}${mode}`).toThrow(refusedMessage);
    }
  });

  it("GUARD-AUTHORITY-IPV6-BRACKETS: an IPv6 authority host is classified and dialed unbracketed and byte-equal, and brackets stay allowed in options= and in the database path", () => {
    const parse = parser();
    for (const [uri, dialed] of [["postgresql://u:p@[2001:db8::1]:5432/d?sslmode=require", "2001:db8::1"], ["postgresql://u:p@[::1]:5432/d", "::1"]] as const) {
      const got = parse(uri) as AdminTargetShape & { authorityHost: string };
      expect(got.host, uri).toBe(dialed);
      expect(got.authorityHost, uri).toBe(dialed);
    }
    expect(parse("postgresql://u:p@127.0.0.1:5432/d?options=-cx%3D%5B1%5D").childQuery).toBe("options=-cx%3D%5B1%5D");
    expect(parse("postgresql://u:p@127.0.0.1:5432/d?options=-csearch_path%3D[a]").childQuery).toBe("options=-csearch_path%3D[a]");
    expect(parse("postgresql://u:p@127.0.0.1:5432/d%5B1%5D").database).toBe("d[1]");
    expect(parse("postgresql://u:p@127.0.0.1:5432/d[1]").database).toBe("d[1]");
  });

  it("PIN-AUTHORITY-IPV6-REBRACKET: the child URI of an IPv6 authority host puts the brackets back, byte for byte", () => {
    const parse = parser();
    const build = (provision as unknown as { childUri?: (target: AdminTargetShape, role: string, password: string) => string }).childUri;
    expect(typeof build, "childUri is exported by postgres-provision.ts for the module's own checks").toBe("function");
    expect(build!(parse("postgresql://u:p@[::1]:5432/d"), "omega_bridge_r_x", "pw")).toBe("postgresql://omega_bridge_r_x:pw@[::1]:5432/d");
    expect(build!(parse("postgresql://u:p@[2001:db8::1]:5432/d?sslmode=require"), "omega_bridge_r_x", "pw")).toBe("postgresql://omega_bridge_r_x:pw@[2001:db8::1]:5432/d?sslmode=require");
    expect(build!(parse("postgresql://u:p@127.0.0.1:5432/d"), "omega_bridge_r_x", "pw")).toBe("postgresql://omega_bridge_r_x:pw@127.0.0.1:5432/d");
  });

  live("PIN-AUTHORITY-IPV6-REBRACKET-LIVE: provisioning over an [::1] authority writes a URI file with @[::1]: that the child role can use", { timeout: 240_000 }, async context => {
    const probe = net.createServer();
    const ipv6 = await new Promise<boolean>(resolve => { probe.once("error", () => resolve(false)); probe.listen(0, "::1", () => probe.close(() => resolve(true))); });
    if (!ipv6) { context.skip("NOT_RUN: IPv6 loopback (::1) is absent in this run; the module check above covers the URI text"); return; }
    const { provisionDeploymentPostgres } = api();
    const { cluster, root } = await startCluster("127.0.0.1,::1");
    const admin = secret(root, "admin-v6.uri", `postgresql://admin:${cluster.password}@[::1]:${cluster.port}/${DATABASE}`);
    const key = secret(root, "key-v6", KEY);
    const out = path.join(root, "v6", "uri");
    await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: out });
    const written = readFileSync(out, "utf8");
    expect(written).toContain(`@[::1]:${cluster.port}/`);
    expect(await sql(written, "SELECT 1 AS one")).toEqual([{ one: 1 }]);
  });

  it("NODE-NETLOC-NON-ASCII: a non-ASCII character anywhere in the raw netloc (user, password, host or port) is refused", () => {
    const parse = parser();
    for (const uri of ["postgresql://adm\u00edn:pw@db.example.com:5432/d?sslmode=verify-full", "postgresql://admin:p\u00e4ss@db.example.com:5432/d?sslmode=verify-full",
      "postgresql://admin:pw@db.example.com:\uff15\uff14\uff13\uff12/d?sslmode=verify-full", "postgresql://admin:pw@127.0.0.1:5432\u200b/d", "postgresql://\u00e9@127.0.0.1:5432/d",
      "postgresql://admin:pw@[::1\u00e9]:5432/d"]) expect(() => parse(uri), uri).toThrow(refusedMessage);
    expect(parse("postgresql://ad%C3%ADmin:pw@db.example.com:5432/d?sslmode=verify-full").user, "an escaped non-ASCII user stays allowed").toBe("ad\u00edmin");
  });

  it("NODE-QUERY-SECOND-EQUALS-REFUSED: a raw second = in a query value is refused", () => {
    const parse = parser();
    for (const query of ["options=-cx=1", "host=/tmp/a=b", "sslmode=verify-full=x", "options=a=b=c"]) {
      expect(() => parse(`postgresql://u:p@:5432/d?${query}`), query).toThrow(refusedMessage);
      expect(() => parse(`postgresql://u:p@127.0.0.1:5432/d?${query}`), `127.0.0.1 ${query}`).toThrow(refusedMessage);
    }
    expect(parse("postgresql://u:p@127.0.0.1:5432/d?options=-cx%3D1").childQuery, "an escaped = stays allowed").toBe("options=-cx%3D1");
  });

  live("NODE-QUERY-SECOND-EQUALS-BEFORE-SIDE-EFFECTS: a raw second = leaves the role password unchanged and writes no URI file", { timeout: 240_000 }, async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const { cluster, key, root } = await startCluster();
    const first = secret(root, "first.uri", cluster.uri(DATABASE));
    const out = path.join(root, "out", "uri");
    const provisioned = await provisionDeploymentPostgres({ adminUriPath: first, keyPath: key, deploymentId: DEPLOYMENT, uriOut: out });
    const hash = async () => (await sql(cluster.uri(DATABASE), "SELECT rolpassword FROM pg_authid WHERE rolname = $1", [provisioned.role]))[0]?.rolpassword;
    const before = await hash();
    expect(typeof before).toBe("string");
    const kept = readFileSync(out, "utf8");
    const second = path.join(root, "second", "uri");
    const bad = [secret(root, "eq-options.uri", `${cluster.uri(DATABASE)}?options=-cx=1`), secret(root, "eq-host.uri", `postgresql://admin:${cluster.password}@:${cluster.port}/${DATABASE}?host=/tmp/a=b`)];
    for (const admin of bad) {
      await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: second }), admin).rejects.toMatchObject({ message: refusedMessage });
      await expect(eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT }), `${admin} (erase)`).rejects.toMatchObject({ message: refusedMessage });
    }
    expect(await hash()).toBe(before);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(path.dirname(second))).toBe(false);
    expect(readFileSync(out, "utf8")).toBe(kept);
  });

  it("NODE-ENV-REFUSED-BEFORE-CONNECT: NODE_TLS_REJECT_UNAUTHORIZED set to any value, or a non-empty NODE_OPTIONS, is config_refused for provision and erase, and nothing connects or is written", async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const root = scratch(), seen = await sentinelListener();
    const key = secret(root, "key", KEY);
    const admin = secret(root, "admin.uri", `postgresql://admin:pw@127.0.0.1:${seen.port}/postgres`);
    const out = path.join(root, "out", "uri");
    const stubs: Array<Record<string, string>> = [{ NODE_TLS_REJECT_UNAUTHORIZED: "0" }, { NODE_TLS_REJECT_UNAUTHORIZED: "1" }, { NODE_TLS_REJECT_UNAUTHORIZED: "" },
      { NODE_TLS_REJECT_UNAUTHORIZED: "false" }, { NODE_OPTIONS: "--max-old-space-size=256" }, { NODE_OPTIONS: " " }];
    for (const stub of stubs) {
      await withEnvironment(stub, async () => {
        const name = JSON.stringify(stub);
        await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: out }), `provision ${name}`).rejects.toMatchObject({ message: refusedMessage });
        await expect(eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT }), `erase ${name}`).rejects.toMatchObject({ message: refusedMessage });
      });
    }
    expect(seen.connections()).toBe(0);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(path.dirname(out))).toBe(false);
  });

  live("NODE-ENV-REFUSED-ROLE-UNCHANGED: with NODE_TLS_REJECT_UNAUTHORIZED or NODE_OPTIONS set, provision and erase leave the role, its password and the URI file as they were", { timeout: 240_000 }, async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const { cluster, admin, key, root } = await startCluster();
    const out = path.join(root, "out", "uri");
    const provisioned = await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: out });
    const state = async () => JSON.stringify(await sql(cluster.uri(DATABASE), "SELECT rolname, rolpassword FROM pg_authid WHERE rolname = $1", [provisioned.role]));
    const before = await state(), kept = readFileSync(out, "utf8");
    for (const stub of [{ NODE_TLS_REJECT_UNAUTHORIZED: "0" }, { NODE_OPTIONS: "--max-old-space-size=256" }]) {
      await withEnvironment(stub, async () => {
        await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: out }), `provision ${JSON.stringify(stub)}`).rejects.toMatchObject({ message: refusedMessage });
        await expect(eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT }), `erase ${JSON.stringify(stub)}`).rejects.toMatchObject({ message: refusedMessage });
      });
    }
    expect(await state()).toBe(before);
    expect(readFileSync(out, "utf8")).toBe(kept);
    expect(await eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT }), "the same call without the variable works").toEqual({ existed: true });
  });

  it("NODE-SOCKET-MALFORMED: a socket path with a comma or a space is refused", () => {
    const parse = parser();
    for (const host of ["%2Ftmp%2Fs%2Cdb.example.com", "%2Ftmp%2Fa%20b"]) expect(() => parse(`postgresql://u:p@:5432/d?host=${host}`), host).toThrow(refusedMessage);
  });

  it("NODE-HOST-NON-ASCII: a non-ASCII character in the authority or in ?host= is refused", () => {
    const parse = parser();
    expect(() => parse("postgres://u:p@db.\u212Aexample.com:5432/d?sslmode=verify-full")).toThrow(refusedMessage);
    expect(() => parse("postgres://u:p@:5432/d?host=d%C3%A9.example.com&sslmode=verify-full")).toThrow(refusedMessage);
  });

  it("NODE-UNKNOWN-SSLMODE-THROWS: the worker's ssl mapping throws on a mode outside the table", async () => {
    const source = (provision as unknown as { WORKER_SSL_MAPPING_SOURCE?: string }).WORKER_SSL_MAPPING_SOURCE;
    expect(typeof source, "postgres-provision.ts exports WORKER_SSL_MAPPING_SOURCE").toBe("string");
    const mapping = new Function(`${source}; return sslOptionFor;`)() as (mode: unknown) => unknown;
    expect(mapping(null)).toBe(false); expect(mapping("disable")).toBe(false);
    expect(mapping("require")).toEqual({ rejectUnauthorized: false }); expect(mapping("verify-full")).toEqual({ rejectUnauthorized: true });
    for (const mode of ["verify-ca", "prefer", "", undefined]) expect(() => mapping(mode), String(mode)).toThrow();
  });

  it("NODE-RESOLVER-ENV-HOSTNAME-REFUSED: with HOSTALIASES, LOCALDOMAIN and RES_OPTIONS set, a host name with sslmode=require is config_refused and nothing connects", async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const root = scratch(), seen = await sentinelListener();
    const key = secret(root, "key", KEY);
    const aliases = secret(root, "aliases", "dbalias 127.0.0.1\ndead:beef 127.0.0.1\n");
    const admins = [`postgresql://admin:pw@dbalias:${seen.port}/postgres?sslmode=require`, `postgresql://admin:pw@[dead:beef]:${seen.port}/postgres?sslmode=require`]
      .map((uri, index) => secret(root, `admin-${index}.uri`, uri));
    await withEnvironment({ HOSTALIASES: aliases, LOCALDOMAIN: "example.invalid", RES_OPTIONS: "ndots:5" }, async () => {
      for (const admin of admins) {
        await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") })).rejects.toMatchObject({ message: refusedMessage });
        await expect(eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT })).rejects.toMatchObject({ message: refusedMessage });
      }
    });
    expect(seen.connections()).toBe(0);
  });

  it("NODE-ADMIN-URI-REFUSED-NOTHING-CONNECTS: every refused vector answers config_refused through the public functions and nothing connects", async () => {
    const { provisionDeploymentPostgres } = api();
    const root = scratch(), seen = await sentinelListener();
    const key = secret(root, "key", KEY);
    for (const [index, row] of VECTORS.refuse.entries()) {
      if (/\s/u.test(row.uri)) continue;
      // Every row dials the sentinel if it is wrongly admitted: the port is replaced; db.example.com rows are also pointed at 127.0.0.1.
      const uri = (row.name.startsWith("non-loopback") ? row.uri : row.uri.replace("db.example.com:5432", `127.0.0.1:${seen.port}`)).replace(":5432/", `:${seen.port}/`);
      const admin = secret(root, `refused-${index}.uri`, uri);
      await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") }), row.name).rejects.toMatchObject({ message: refusedMessage });
    }
    expect(seen.connections()).toBe(0);
  });

  it("NODE-PG-QUERY-CREDENTIALS-REFUSED: ?user=, ?password=, ?passfile= and ?sslpassword= are config_refused and nothing connects", async () => {
    const { provisionDeploymentPostgres } = api();
    const root = scratch(), seen = await sentinelListener();
    const key = secret(root, "key", KEY);
    for (const [index, query] of ["user=other", "password=other", "passfile=%2Ftmp%2Fpgpass", "sslpassword=secret"].entries()) {
      const admin = secret(root, `credential-${index}.uri`, `postgresql://admin:pw@127.0.0.1:${seen.port}/postgres?${query}`);
      await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") }), query).rejects.toMatchObject({ message: refusedMessage });
    }
    expect(seen.connections()).toBe(0);
  });

  live("NODE-PG-ENV-IGNORED: every PG variable, USER, PGPASSFILE and NODE_PG_FORCE_NATIVE set to a sentinel changes nothing about the connection", { timeout: 240_000 }, async () => {
    const { provisionDeploymentPostgres, eraseDeploymentPostgres } = api();
    const { cluster, admin, key, root } = await startCluster();
    const seen = await sentinelListener();
    const sentinel = "SENTINEL-" + Math.random().toString(36).slice(2);
    const environment: Record<string, string> = {
      PGHOST: "127.0.0.1", PGPORT: String(seen.port), PGUSER: sentinel, PGPASSWORD: sentinel, PGDATABASE: sentinel, PGSSLMODE: "require", PGBINARY: "1", PGCLIENT_ENCODING: "LATIN1",
      PGREPLICATION: "database", PGSSLNEGOTIATION: "direct", PGAPPNAME: sentinel, PGPASSFILE: path.join(root, "no-such-pgpass"), PGCONNECT_TIMEOUT: "1", USER: sentinel, NODE_PG_FORCE_NATIVE: "1"
    };
    expect(Object.keys(environment).sort()).toEqual([...PG_ENVIRONMENT_NAMES].sort());
    const out = path.join(root, "out", "uri");
    // A watcher on the cluster records every parameter a session connects with.
    const watcher = await client(cluster.uri(DATABASE));
    cleanups.push(() => watcher.end());
    const result = await withEnvironment(environment, () => provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: out }).then(done => done, (error: Error) => error.message));
    expect(result).toMatchObject({ created: true, rotated: false });
    expect(seen.connections()).toBe(0);
    const names = (await watcher.query("SELECT DISTINCT application_name, usename FROM pg_stat_activity WHERE datname IS NOT NULL")).rows.map(row => `${String(row.application_name)}|${String(row.usename)}`);
    expect(names.join("\n")).not.toContain(sentinel);
    expect(await withEnvironment(environment, () => eraseDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT }).then(done => done, (error: Error) => error.message))).toEqual({ existed: true });
    expect(seen.connections()).toBe(0);
  });

  live("NODE-CHILD-URI-NO-ADMIN-QUERY: the child URI file carries only the allowed query keys", { timeout: 120_000 }, async () => {
    const { provisionDeploymentPostgres } = api();
    const { cluster, key, root } = await startCluster();
    const admin = secret(root, "admin-query.uri", `${cluster.uri(DATABASE)}?sslmode=disable&connect_timeout=5`);
    const out = path.join(root, "out", "uri");
    await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: out });
    const written = readFileSync(out, "utf8").trim();
    expect(new URL(written).search).toBe("?sslmode=disable");
  });

  live("NODE-ADMIN-URI-VECTORS-PROVISION: each accepted vector with a reachable target provisions and its child URI carries exactly the vector's child query", { timeout: 240_000 }, async () => {
    const { provisionDeploymentPostgres } = api();
    const { cluster, key, root } = await startCluster();
    const usable = VECTORS.accept.filter(row => row.name === "plain" || row.name === "sslmode disable" || row.name === "options kept for the child" ||
      row.name === "connect_timeout read by the admin connection only");
    expect(usable.length).toBeGreaterThan(2);
    for (const [index, row] of usable.entries()) {
      const target = row.uri.replace(/^postgresql:\/\/admin:pw@(?:db\.example\.com|127\.0\.0\.1):5432\/omega/u, `${cluster.uri(DATABASE)}`);
      const admin = secret(root, `vector-${index}.uri`, target);
      const out = path.join(root, `out-${index}`, "uri");
      await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: out });
      const search = new URL(readFileSync(out, "utf8").trim()).search;
      expect(search.replace(/^\?/u, ""), row.name).toBe(row.childQuery);
    }
  });
});

describe("the provisioning is bounded in time", () => {
  live("NODE-PROVISION-DEADLINE: a blocked advisory lock makes provision reject within the deadline and the admin session is closed", { timeout: 120_000 }, async () => {
    const { provisionDeploymentPostgres } = api();
    const { cluster, admin, key, root } = await startCluster();
    const first = await provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") });
    const { createHash } = await import("node:crypto");
    const lockKey = BigInt.asIntN(64, BigInt(`0x${createHash("sha256").update(first.role, "utf8").digest("hex").slice(0, 16)}`)).toString();
    const holder = await client(cluster.uri(DATABASE));
    cleanups.push(() => holder.end());
    await holder.query("SELECT pg_advisory_lock($1::bigint)", [lockKey]);
    const started = Date.now();
    const outcome = await Promise.race([
      provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri"), deadlineMs: 1500 } as ProvisionInput & { deadlineMs: number })
        .then(() => "resolved", (error: Error) => error.message),
      new Promise<string>(resolve => setTimeout(() => resolve("still waiting"), 15_000))
    ]);
    expect(outcome).toBe("bridge postgres provisioning failed: provision_failed");
    expect(Date.now() - started).toBeLessThan(10_000);
    // The blocked session is gone: only the holder and this watcher remain.
    let waiting = -1;
    for (let attempt = 0; attempt < 20 && waiting !== 0; attempt += 1) {
      waiting = Number((await sql(cluster.uri(DATABASE), "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname IS NOT NULL AND wait_event_type = 'Lock' AND usename = 'admin'"))[0]!.n);
      if (waiting !== 0) await new Promise(resolve => setTimeout(resolve, 250));
    }
    expect(waiting).toBe(0);
  });
});

describe("the child URI file is written without trusting a path twice", () => {
  interface Seams { platform?: NodeJS.Platform; beforeRename?: () => void }
  function writer(): (uriOut: string, uri: string, owner: Owner | undefined, seams?: Seams) => void {
    const found = (provision as unknown as { writeDeploymentUriFile?: (uriOut: string, uri: string, owner: Owner | undefined, seams?: Seams) => void }).writeDeploymentUriFile;
    expect(typeof found, "writeDeploymentUriFile is exported by postgres-provision.ts").toBe("function");
    return found!;
  }

  it("NODE-URI-WRITE-SWAP: without /proc, a directory swapped between the check and the rename is detected and refused", () => {
    const write = writer();
    const root = scratch();
    const directory = path.join(root, "out"), attacker = path.join(root, "attacker");
    mkdirSync(directory, { mode: 0o700 });
    mkdirSync(attacker, { mode: 0o700 });
    const uri = "postgresql://role:secret-child-password@127.0.0.1:5432/postgres";
    let swapped = false;
    expect(() => write(path.join(directory, "uri"), uri, undefined, {
      platform: "darwin",
      beforeRename: () => { swapped = true; renameSync(directory, path.join(root, "moved")); symlinkSync(attacker, directory); }
    })).toThrow(refusedMessage);
    expect(swapped).toBe(true);
    expect(existsSync(path.join(attacker, "uri"))).toBe(false);
    for (const left of existsSync(path.join(root, "moved")) ? readdirSync(path.join(root, "moved")) : []) {
      expect(readFileSync(path.join(root, "moved", left), "utf8"), "no child password is left behind").not.toContain("secret-child-password");
    }
  });

  it("NODE-URI-WRITE-NONLINUX-OWNER: on a platform without /proc an owner is refused", () => {
    const write = writer();
    const root = scratch();
    const directory = path.join(root, "out");
    mkdirSync(directory, { mode: 0o700 });
    expect(() => write(path.join(directory, "uri"), "postgresql://role:pw@127.0.0.1:5432/postgres", { uid: process.getuid!(), gid: process.getgid!() }, { platform: "darwin" })).toThrow(refusedMessage);
    expect(existsSync(path.join(directory, "uri"))).toBe(false);
  });

  it("NODE-URI-WRITE-NONLINUX-OK: without /proc an unswapped directory still gets a 0600 file", () => {
    const write = writer();
    const root = scratch();
    const directory = path.join(root, "out");
    mkdirSync(directory, { mode: 0o700 });
    write(path.join(directory, "uri"), "postgresql://role:pw@127.0.0.1:5432/postgres", undefined, { platform: "darwin" });
    expect(statSync(path.join(directory, "uri")).mode & 0o7777).toBe(0o600);
    expect(readFileSync(path.join(directory, "uri"), "utf8")).toBe("postgresql://role:pw@127.0.0.1:5432/postgres");
  });
});

describe("a URI write that fails after the password rotation", () => {
  interface Seams { platform?: NodeJS.Platform; beforeRename?: () => void }
  type WithSeams = (input: ProvisionInput, seams: Seams) => Promise<Provisioned>;
  function provisionWith(): WithSeams {
    const found = (provision as unknown as { provisionDeploymentPostgresWithSeams?: WithSeams }).provisionDeploymentPostgresWithSeams;
    expect(typeof found, "provisionDeploymentPostgresWithSeams is exported by postgres-provision.ts for the module's own checks").toBe("function");
    return found!;
  }

  live("NODE-WRITE-AFTER-ROTATION-PROVISION-FAILED: on a platform without /proc, a directory swapped after the rotation is provision_failed, not config_refused", { timeout: 240_000 }, async () => {
    const withSeams = provisionWith();
    const { admin, key, root } = await startCluster();
    const directory = path.join(root, "out"), attacker = path.join(root, "attacker");
    mkdirSync(directory, { mode: 0o700 });
    mkdirSync(attacker, { mode: 0o700 });
    let swapped = false;
    const attempt = withSeams({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(directory, "uri") }, {
      platform: "darwin",
      beforeRename: () => { swapped = true; renameSync(directory, path.join(root, "moved")); symlinkSync(attacker, directory); }
    });
    await expect(attempt).rejects.toMatchObject({ code: "provision_failed", message: "bridge postgres provisioning failed: provision_failed" });
    expect(swapped, "the swap ran, so the rotation had happened").toBe(true);
    expect(existsSync(path.join(attacker, "uri"))).toBe(false);
  });

  it("GUARD-URI-WRITE-OWN-REFUSAL: writeDeploymentUriFile on its own still answers config_refused for a swapped directory", () => {
    const found = (provision as unknown as { writeDeploymentUriFile?: (uriOut: string, uri: string, owner: undefined, seams: Seams) => void }).writeDeploymentUriFile;
    expect(typeof found).toBe("function");
    const root = scratch(), directory = path.join(root, "out"), attacker = path.join(root, "attacker");
    mkdirSync(directory, { mode: 0o700 });
    mkdirSync(attacker, { mode: 0o700 });
    expect(() => found!(path.join(directory, "uri"), "postgresql://role:pw@127.0.0.1:5432/postgres", undefined, {
      platform: "darwin", beforeRename: () => { renameSync(directory, path.join(root, "moved")); symlinkSync(attacker, directory); }
    })).toThrow(refusedMessage);
  });
});

describe("inputs are checked in full before any database change", () => {
  it("NODE-MODE-FULL-MASK: a key or admin file with a setuid bit (04600) is refused and nothing connects", async () => {
    const { provisionDeploymentPostgres } = api();
    const root = scratch(), seen = await sentinelListener();
    const uri = `postgresql://admin:pw@127.0.0.1:${seen.port}/postgres`;
    const admin = secret(root, "admin.uri", uri), key = secret(root, "key", KEY);
    const adminSetuid = secret(root, "admin.setuid", uri), keySetuid = secret(root, "key.setuid", KEY);
    chmodSync(adminSetuid, 0o4600);
    chmodSync(keySetuid, 0o4600);
    expect(statSync(keySetuid).mode & 0o7777).toBe(0o4600);
    for (const [name, secrets] of [["admin", { adminUriPath: adminSetuid, keyPath: key }], ["key", { adminUriPath: admin, keyPath: keySetuid }]] as const) {
      await expect(provisionDeploymentPostgres({ ...secrets, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") }), name).rejects.toMatchObject({ message: refusedMessage });
    }
    expect(seen.connections()).toBe(0);
  });

  it("NODE-OWNER-NULL: an owner of null is the fixed config_refused and nothing connects", async () => {
    const { provisionDeploymentPostgres } = api();
    const root = scratch(), seen = await sentinelListener();
    const admin = secret(root, "admin.uri", `postgresql://admin:pw@127.0.0.1:${seen.port}/postgres`), key = secret(root, "key", KEY);
    await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri"), owner: null as unknown as Owner }))
      .rejects.toMatchObject({ message: refusedMessage });
    expect(seen.connections()).toBe(0);
  });

  live("NODE-URIOUT-CHECKED-FIRST: a bad uriOut is refused with the role and schema unchanged", { timeout: 120_000 }, async () => {
    const { provisionDeploymentPostgres } = api();
    const { cluster, admin, key, root } = await startCluster();
    const catalog = async () => sql(cluster.uri(DATABASE), "SELECT (SELECT count(*)::int FROM pg_roles WHERE rolname LIKE 'omega_bridge_r_%') AS roles, (SELECT count(*)::int FROM pg_namespace WHERE nspname LIKE 'omega_bridge_%') AS schemas, (SELECT datacl::text FROM pg_database WHERE datname = current_database()) AS acl");
    const before = await catalog();
    const open = path.join(root, "open");
    mkdirSync(open, { mode: 0o755 });
    chmodSync(open, 0o755);
    for (const uriOut of ["relative/uri", path.join(open, "uri")]) {
      await expect(provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut }), uriOut).rejects.toMatchObject({ message: refusedMessage });
    }
    expect(await catalog()).toEqual(before);
  });
});

const PYTHON_FOR_STUB = process.env.OMEGA_BRIDGE_TEST_PYTHON ?? "python3";
