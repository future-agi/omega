// DELETE /studio/v1/deployments/{deploymentId}/data over real Studio HTTP, SQLite and (for the Postgres cases) a REAL
// scram-authenticated cluster from the pgserver wheel: the deployment's data erase stops new work, erases the host's bridge
// Postgres role and schema FIRST (host erase is authoritative), then deletes every thread, and writes a value-free receipt.
// On any erase failure the thread records are KEPT, the answer is the fixed erase_incomplete code, and a retry completes.
// Studio in this repository has no workspace, organisation or lifecycle-purge erase; this route is its only tenant-data erase.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, startBridgeProcess, BRIDGE_POSTGRES_PYTHON_VARIABLE, bridgeDataRoot, bridgeProcessDataDir, provisionBridgePostgres } from "@omega/studio-adapter-bridge";
import { StudioClient, type StudioReceiptList } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { StudioProject } from "./project/types.js";

const REPO = path.resolve(new URL("../../..", import.meta.url).pathname);
const PYTHON = process.env.OMEGA_BRIDGE_TEST_PYTHON ?? path.join(process.env.HOME ?? "", "py312", "bin", "python");
const PYTHON_ROOT = path.join(REPO, "sdks", "python");
const pgserverBin = ((): string | undefined => {
  if (!existsSync(PYTHON)) return undefined;
  const found = spawnSync(PYTHON, ["-I", "-c", "import pgserver,pathlib;print(pathlib.Path(pgserver.__file__).parent/'pginstall'/'bin')"], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : undefined;
})();
const POSTGRES = pgserverBin !== undefined;

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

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
  async start(): Promise<void> {
    this.port = await freePort();
    const pwfile = path.join(this.root, "pw");
    writeFileSync(pwfile, this.password);
    execFileSync(path.join(pgserverBin!, "initdb"), ["-D", path.join(this.root, "data"), "-U", "admin", `--pwfile=${pwfile}`, "--auth=scram-sha-256"], { stdio: "ignore" });
    execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", path.join(this.root, "data"), "-o", `-c listen_addresses=127.0.0.1 -p ${this.port} -c unix_socket_directories=${this.root}`,
      "-l", path.join(this.root, "log"), "-w", "start"], { stdio: "ignore" });
  }
  uri(database = "postgres", user = "admin", password = this.password): string { return `postgresql://${user}:${password}@127.0.0.1:${this.port}/${database}`; }
  stop(): void { try { execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", path.join(this.root, "data"), "-m", "immediate", "stop"], { stdio: "ignore" }); } catch { /* already stopped */ } }
}

function python(script: string, environment: Record<string, string> = {}): string {
  const done = spawnSync(PYTHON, ["-I", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(PYTHON_ROOT)})\n${script}`], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", OMEGA_BRIDGE_SERDE_RESTRICTED: "1", ...environment }, timeout: 120_000 });
  if (done.status !== 0) throw new Error(`python failed: ${done.stderr.slice(-400)}`);
  return done.stdout.trim();
}
const SEED = `
import asyncio, os, pathlib
from omega_bridge import persistence as p
data = str(pathlib.Path(os.environ["DATA"]).resolve())
target = p.configure(os.environ, data)
CP = "1ef4f797-8335-6428-8001-8a1503f9b001"
def checkpoint(value):
    return {"v": 4, "id": CP, "ts": "2024-07-31T20:14:19.804150+00:00", "channel_values": {"k": [value]}, "channel_versions": {"k": value}, "versions_seen": {}, "updated_channels": None}
async def seed():
    cfg = {"configurable": {"thread_id": "t", "checkpoint_ns": ""}}
    async with p.open_saver(target, data) as saver:
        await saver.aput(cfg, checkpoint("1"), {"source": "loop", "step": 1}, {"k": "1"})
        await saver.aput_writes({"configurable": {"thread_id": "t", "checkpoint_ns": "", "checkpoint_id": CP}}, [("ch", "w")], "task-1")
    async with p.open_store(target, data) as store:
        await store.aput(("n",), "k", {"v": 1})
asyncio.run(seed())
print("seeded")
`;
const QUERY = `
import os, psycopg
with psycopg.connect(os.environ["ADMIN"], autocommit=True) as c:
    row = c.execute(os.environ["SQL"], (os.environ.get("ARG"),) if os.environ.get("ARG") else None).fetchone()
    print(row[0])
`;
const EXEC = `
import os, psycopg
with psycopg.connect(os.environ["ADMIN"], autocommit=True) as c:
    c.execute(os.environ["SQL"])
print(1)
`;
const query = (admin: string, sql: string, arg?: string): string => python(QUERY, { ADMIN: admin, SQL: sql, ...(arg === undefined ? {} : { ARG: arg }) });
const loginRefused = (uri: string): boolean => python(`
import psycopg
try:
    psycopg.connect(${JSON.stringify(uri)}, connect_timeout=5).close(); print("open")
except psycopg.OperationalError:
    print("refused")`) === "refused";

interface Fixture {
  readonly dir: string; readonly root: string; readonly server: StudioServerHandle; readonly client: StudioClient; readonly devStore: StudioDevStore;
  readonly environment: Record<string, string>; readonly dataRoot: string;
}
const ENV_NAMES = [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE];

async function start(host: Record<string, string> = {}): Promise<Fixture> {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-erase-"));
  const root = path.join(dir, "project");
  mkdirSync(root, { recursive: true });
  const saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  Object.assign(process.env, host);
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "erase-fixture", root, source: "manifest", secretValues: [],
    entries: [{ id: "echo", kind: "workflow", label: "Echo", source: { module: "./fixture.ts", export: "workflow" }, body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo, runnerOptions: {} } } }]
  };
  const server = await startStudioServer({ project, devStore, identity: { mode: "serve", deployment: { name: "dep-a", revision: 1 }, authHandlers: false } });
  cleanups.push(async () => {
    await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true });
    for (const name of ENV_NAMES) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  });
  return { dir, root, server, devStore, client: new StudioClient({ baseUrl: server.url, token: server.token }), environment: host, dataRoot: bridgeDataRoot(root, process.env) };
}
const erase = (fixture: Fixture, deploymentId = "dep-a") => fetch(`${fixture.server.url}/studio/v1/deployments/${deploymentId}/data`, {
  method: "DELETE", headers: { authorization: `Bearer ${fixture.server.token}` }
});
const receipts = (client: StudioClient) => client.send<StudioReceiptList>("GET", "/studio/v1/receipts");

describe("data erase without a bridge database (the single-URI and SQLite case is unchanged)", () => {
  it("ERASE-ROUTE-DELETES-EVERY-THREAD-AND-STOPS-THE-DEPLOYMENT: counts only, bridgePostgres not_configured", async () => {
    const fixture = await start();
    const a = await fixture.client.createThread({ entryId: "echo" }), b = await fixture.client.createThread({ entryId: "echo" });
    const answer = await erase(fixture);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ deploymentId: "dep-a", threadsDeleted: 2, threadsKept: 0, bridgePostgres: "not_configured" });
    for (const thread of [a, b]) await expect(fixture.client.getThread(thread.id)).rejects.toMatchObject({ code: "thread_not_found" });
    expect((await fixture.client.send<{ stopped: unknown }>("GET", "/studio/v1/deployment/stop")).stopped).not.toBeNull();
  });

  it("ERASE-ROUTE-UNKNOWN-DEPLOYMENT-IS-404-AND-ERASES-NOTHING: another deployment's id reveals nothing and deletes nothing", async () => {
    const fixture = await start();
    const thread = await fixture.client.createThread({ entryId: "echo" });
    const answer = await erase(fixture, "dep-b");
    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ error: { code: "not_found", message: "Deployment not found" } });
    expect((await fixture.client.getThread(thread.id)).id).toBe(thread.id);
    expect((await fixture.client.send<{ stopped: unknown }>("GET", "/studio/v1/deployment/stop")).stopped).toBeNull();
  });

  it("ERASE-ROUTE-RECEIPT-IS-VALUE-FREE: the eraseDeploymentData receipt holds counts, no thread id, no path", async () => {
    const fixture = await start();
    const thread = await fixture.client.createThread({ entryId: "echo" });
    await erase(fixture);
    const list = await receipts(fixture.client);
    const receipt = list.receipts.find((item) => item.operationId === "eraseDeploymentData");
    expect(receipt).toBeDefined();
    const text = JSON.stringify(receipt);
    expect(text).not.toContain(thread.id);
    expect(text).not.toContain(fixture.dir);
    expect(receipt!.detail).toEqual({ threadsDeleted: 1, threadsKept: 0, bridgePostgres: "not_configured" });
  });
});

describe.skipIf(!POSTGRES)("data erase with a host bridge database (real scram cluster)", () => {
  let cluster: Cluster, directory: string, admin: string;
  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "studio-erase-pg-"));
    cluster = new Cluster(directory);
    await cluster.start();
    python(EXEC, { ADMIN: cluster.uri(), SQL: "CREATE DATABASE omega_h" });
    admin = cluster.uri("omega_h");
  }, 120_000);
  afterAll(() => { cluster?.stop(); if (directory !== undefined) rmSync(directory, { recursive: true, force: true }); });

  function hostEnvironment(): Record<string, string> {
    const adminFile = path.join(directory, "admin.uri"), keyFile = path.join(directory, "key");
    writeFileSync(adminFile, admin, { mode: 0o600 });
    writeFileSync(keyFile, "k".repeat(40), { mode: 0o600 });
    return { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: adminFile, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: keyFile, [BRIDGE_POSTGRES_PYTHON_VARIABLE]: PYTHON };
  }
  /** What the host does at a bridge start: provision the deployment's role and schema, then the child writes its rows. */
  async function provisionAndSeed(fixture: Fixture, dataDir: string): Promise<{ uri: string; schema: string; role: string }> {
    const child = await provisionBridgePostgres({ environment: { ...process.env, ...fixture.environment }, dataDir, cwd: fixture.root });
    const uri = readFileSync(child!.file, "utf8").trim();
    const file = child!.file;
    python(SEED, { [BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]: file, DATA: dataDir });
    const role = new URL(uri).username;
    const schema = "omega_bridge_" + role.slice("omega_bridge_r_".length);
    child!.cleanup();
    return { uri, schema, role };
  }
  const TABLES = ["checkpoints", "checkpoint_blobs", "checkpoint_writes", "store"] as const;
  const rows = (schema: string): number => Number(query(admin, `SELECT count(*) FROM "${schema}".checkpoints`));
  const tableRows = (schema: string): Record<string, number> => Object.fromEntries(TABLES.map((table) => [table, Number(query(admin, `SELECT count(*) FROM "${schema}"."${table}"`))]));
  const tablesLeft = (schema: string): number => Number(query(admin, "SELECT count(*) FROM pg_tables WHERE schemaname = %s", schema));
  const exists = (sql: string, arg: string): boolean => Number(query(admin, sql, arg)) > 0;
  const dataDirOf = (fixture: Fixture): string => bridgeProcessDataDir(fixture.dataRoot);

  it("ERASE-ROUTE-LEAVES-ZERO-ROWS-ROLE-CANNOT-LOG-IN-OTHER-DEPLOYMENT-INTACT: schema and role gone, scram login refused, B untouched", async () => {
    const fixture = await start(hostEnvironment());
    const a = await provisionAndSeed(fixture, dataDirOf(fixture));
    const b = await provisionAndSeed(fixture, path.join(fixture.dir, "other-deployment", "process"));
    // Every one of the four tables holds rows for BOTH deployments, written through the real saver and store.
    const bBefore = tableRows(b.schema);
    for (const rowsOf of [tableRows(a.schema), bBefore]) for (const table of TABLES) expect(rowsOf[table], table).toBeGreaterThanOrEqual(1);
    const thread = await fixture.client.createThread({ entryId: "echo" });
    const answer = await erase(fixture);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ deploymentId: "dep-a", threadsDeleted: 1, threadsKept: 0, bridgePostgres: "erased" });
    // A's scope: none of the four tables is left (the dropped schema holds no table, so no row), and B's rows are untouched.
    expect(tablesLeft(a.schema)).toBe(0);
    for (const table of TABLES) expect(query(admin, "SELECT coalesce(to_regclass(%s)::text, 'gone')", `"${a.schema}"."${table}"`), table).toBe("gone");
    expect(tableRows(b.schema)).toEqual(bBefore);
    expect(exists("SELECT count(*) FROM pg_namespace WHERE nspname = %s", a.schema)).toBe(false);
    expect(exists("SELECT count(*) FROM pg_roles WHERE rolname = %s", a.role)).toBe(false);
    expect(loginRefused(a.uri)).toBe(true);
    expect(exists("SELECT count(*) FROM pg_roles WHERE rolname = %s", b.role)).toBe(true);
    await expect(fixture.client.getThread(thread.id)).rejects.toMatchObject({ code: "thread_not_found" });
  }, 180_000);

  it("ERASE-ROUTE-FAILS-CLOSED-KEEPS-RECORDS-NAMES-THE-FAILURE-AND-RETRY-COMPLETES: erase_incomplete: bridge_postgres, no value, then idempotent", async () => {
    const host = hostEnvironment();
    const fixture = await start(host);
    const a = await provisionAndSeed(fixture, dataDirOf(fixture));
    const thread = await fixture.client.createThread({ entryId: "echo" });
    const failing = path.join(fixture.dir, "failing-helper.sh");
    writeFileSync(failing, "#!/bin/sh\necho '{\"ok\":false,\"verb\":\"erase\",\"code\":\"erase_incomplete\"}'\nexit 6\n");
    chmodSync(failing, 0o700);
    process.env[BRIDGE_POSTGRES_PYTHON_VARIABLE] = failing;
    const refused = await erase(fixture);
    expect(refused.status).toBe(500);
    const body = await refused.text();
    expect(JSON.parse(body)).toEqual({ error: { code: "erase_incomplete", message: "erase_incomplete: bridge_postgres", details: { store: "bridge_postgres" } } });
    for (const secret of [cluster.password, host[BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]!, host[BRIDGE_POSTGRES_KEY_PATH_VARIABLE]!, fixture.dir, a.uri]) expect(body).not.toContain(secret);
    // Kept: the thread record, the deployment's schema and role.
    expect((await fixture.client.getThread(thread.id)).id).toBe(thread.id);
    expect(rows(a.schema)).toBe(1);
    expect(exists("SELECT count(*) FROM pg_roles WHERE rolname = %s", a.role)).toBe(true);
    // The retry completes, and a second retry is idempotent.
    process.env[BRIDGE_POSTGRES_PYTHON_VARIABLE] = PYTHON;
    const retried = await erase(fixture);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ deploymentId: "dep-a", threadsDeleted: 1, threadsKept: 0, bridgePostgres: "erased" });
    expect(exists("SELECT count(*) FROM pg_namespace WHERE nspname = %s", a.schema)).toBe(false);
    const again = await erase(fixture);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ deploymentId: "dep-a", threadsDeleted: 0, threadsKept: 0, bridgePostgres: "erased" });
    await expect(fixture.client.getThread(thread.id)).rejects.toMatchObject({ code: "thread_not_found" });
  }, 180_000);

  it("ERASE-ROUTE-STOPS-BRIDGE-CHILDREN-BEFORE-HOST-ERASE-AND-REFUSES-STARTS-DURING-IT: a live child exits before the erase helper runs, and a start meanwhile is refused", async () => {
    const host = hostEnvironment();
    const fixture = await start(host);
    await provisionAndSeed(fixture, dataDirOf(fixture));
    const agent = path.join(fixture.root, "agent");
    mkdirSync(agent, { recursive: true });
    const command = { argv: [process.execPath, "-e", "setInterval(()=>{},1000)"], cwd: agent, env: [] as string[] };
    const child = await startBridgeProcess({ command, root: fixture.root, dataDir: path.join(fixture.dir, "child-data"), environment: {}, output: () => undefined });
    // A slow host erase: the helper records whether the child was already gone when it started, then waits.
    const slow = path.join(fixture.dir, "slow-helper.sh"), seen = path.join(fixture.dir, "child-gone-when-helper-ran");
    writeFileSync(slow, `#!/bin/sh\nsleep 1\nexec ${PYTHON} "$@"\n`, { mode: 0o700 });
    process.env[BRIDGE_POSTGRES_PYTHON_VARIABLE] = slow;
    const pending = erase(fixture);
    await new Promise((resolve) => setTimeout(resolve, 400));
    writeFileSync(seen, child.exit() === undefined ? "alive" : "gone");
    await expect(startBridgeProcess({ command, root: fixture.root, dataDir: path.join(fixture.dir, "late-data"), environment: {}, output: () => undefined }))
      .rejects.toThrow("bridge starts are refused while the deployment data is erased");
    expect((await pending).status).toBe(200);
    expect(readFileSync(seen, "utf8")).toBe("gone");
    expect(child.exit()).toBeDefined();
    // After the erase, starts are allowed again.
    const after = await startBridgeProcess({ command, root: fixture.root, dataDir: path.join(fixture.dir, "after-data"), environment: {}, output: () => undefined });
    expect(after.exit()).toBeUndefined();
    after.stop();
    await after.exited;
  }, 180_000);
});
