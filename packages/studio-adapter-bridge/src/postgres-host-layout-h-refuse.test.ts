// Layout H (a child identity other than the host's): the platform provisions the deployment database before the start, and serve
// never provisions. The admin URI path or key path variable in the host configuration is refused with one fixed, value-free message,
// before any connection or file; the platform marker grants nothing without the child's own URI file. Off Layout H nothing changes.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import * as host from "./postgres-host.js";
import * as proc from "./process.js";
import {
  BRIDGE_CHILD_GID_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE,
  BRIDGE_POSTGRES_KEY_PATH_VARIABLE, eraseBridgePostgres, provisionBridgePostgres
} from "./postgres-host.js";

const REFUSED_MESSAGE = "bridge postgres provisioning refused under Layout H";
const REFUSED_LINE = "Layout H refused the bridge postgres provisioning: the platform provisions the deployment database before the start\n";
const CONFIG_REFUSED = "bridge postgres configuration refused";
const uid = process.getuid!(), gid = process.getgid!();
const child = { uid: uid + 1, gid: gid + 1 };
const ids = { [BRIDGE_CHILD_UID_VARIABLE]: String(uid + 1), [BRIDGE_CHILD_GID_VARIABLE]: String(gid + 1) };

const roots: string[] = [], servers: Server[] = [];
const savedTmpdir = process.env.TMPDIR;
afterEach(async () => {
  vi.restoreAllMocks();
  if (savedTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmpdir;
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A loopback listener that counts connections: the admin URI points at it, so any connection attempt is seen. */
async function listener(): Promise<{ port: number; connections: () => number }> {
  let count = 0;
  const server = createServer((socket) => { count += 1; socket.destroy(); });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { port: typeof address === "object" && address !== null ? address.port : 0, connections: () => count };
}

/** Fixtures under the package directory; TMPDIR points at an empty directory of its own so a written URI directory would show. */
async function rig() {
  const root = mkdtempSync(path.join(process.cwd(), ".omega-pg-layout-h-refuse-"));
  roots.push(root);
  const temp = path.join(root, "tmp"), data = path.join(root, "data");
  mkdirSync(temp, { mode: 0o700 });
  process.env.TMPDIR = temp;
  const { port, connections } = await listener();
  const admin = path.join(root, "admin.uri"), key = path.join(root, "key"), childFile = path.join(root, "child.uri");
  writeFileSync(admin, `postgresql://admin:ADMIN-SECRET@127.0.0.1:${port}/postgres`, { mode: 0o600 });
  writeFileSync(key, "k".repeat(40), { mode: 0o600 });
  writeFileSync(childFile, `postgresql://role-p@127.0.0.1:${port}/db`, { mode: 0o600 });
  const written = (): string[] => readdirSync(temp);
  return { root, admin, key, childFile, data, connections, written };
}

async function refusal(attempt: () => Promise<unknown>): Promise<string> {
  try { await attempt(); return "no refusal"; } catch (error) { return (error as Error).message; }
}

describe("serve refuses the bridge postgres provisioning under Layout H", () => {
  it("LAYOUT-H-REFUSED-MESSAGE-IS-EXPORTED: the refusal is one exported constant with no path or value in it", () => {
    expect((host as Record<string, unknown>).BRIDGE_LAYOUT_H_PROVISION_REFUSED).toBe(REFUSED_MESSAGE);
  });

  it("LAYOUT-H-REFUSES-ADMIN-VARIABLES (a): a Layout H owner with the admin URI path and key path is refused for provision and erase: no connection, no file", async () => {
    const { admin, key, data, root, connections, written } = await rig();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const environment = { ...ids, [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key };
    expect(await refusal(() => provisionBridgePostgres({ environment, dataDir: data, cwd: root, childOwner: child }))).toBe(REFUSED_MESSAGE);
    expect(await refusal(() => eraseBridgePostgres({ environment, dataDir: data, cwd: root, childOwner: child }))).toBe(REFUSED_MESSAGE);
    // The owner from the host configuration's child ids alone takes the same rule.
    expect(await refusal(() => provisionBridgePostgres({ environment, dataDir: data, cwd: root }))).toBe(REFUSED_MESSAGE);
    // Either variable alone is enough.
    expect(await refusal(() => provisionBridgePostgres({ environment: { ...ids, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key }, dataDir: data, cwd: root }))).toBe(REFUSED_MESSAGE);
    expect(await refusal(() => provisionBridgePostgres({ environment: { ...ids, [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin }, dataDir: data, cwd: root }))).toBe(REFUSED_MESSAGE);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connections()).toBe(0);
    expect(written()).toEqual([]);
    const lines = stderr.mock.calls.map((call) => String(call[0]));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toBe(REFUSED_LINE);
      for (const value of [admin, key, root, "ADMIN-SECRET"]) expect(line).not.toContain(value);
    }
  });

  it("LAYOUT-H-MARKER-GRANTS-NOTHING (b): a Layout H owner with OMEGA_BRIDGE_PLATFORM_PROVISIONED=1 but no child URI file is refused", async () => {
    const { data, root, connections, written } = await rig();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const environment = { ...ids, [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1" };
    expect(await refusal(() => provisionBridgePostgres({ environment, dataDir: data, cwd: root, childOwner: child }))).toBe(REFUSED_MESSAGE);
    expect(await refusal(() => provisionBridgePostgres({ environment, dataDir: data, cwd: root }))).toBe(REFUSED_MESSAGE);
    expect(stderr.mock.calls.map((call) => String(call[0]))).toEqual([REFUSED_LINE, REFUSED_LINE]);
    expect(connections()).toBe(0);
    expect(written()).toEqual([]);
  });

  it("LAYOUT-H-CHILD-FILE-WITH-ADMIN (c): a Layout H owner with the child URI file and the admin variables is refused, with or without the marker", async () => {
    const { admin, key, childFile, data, root, connections, written } = await rig();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const environment = { ...ids, [BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]: childFile, [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key };
    expect(await refusal(() => provisionBridgePostgres({ environment, dataDir: data, cwd: root, childOwner: child }))).toBe(REFUSED_MESSAGE);
    expect(await refusal(() => eraseBridgePostgres({ environment, dataDir: data, cwd: root, childOwner: child }))).toBe(REFUSED_MESSAGE);
    expect(stderr.mock.calls.map((call) => String(call[0]))).toEqual([REFUSED_LINE, REFUSED_LINE]);
    // With the marker as well, the misconfigured-platform refusal (refuseAdminInPlatformContainer) answers first, as before.
    const marked = { ...environment, [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1" };
    expect(await refusal(() => provisionBridgePostgres({ environment: marked, dataDir: data, cwd: root, childOwner: child }))).toBe(CONFIG_REFUSED);
    expect(await refusal(() => eraseBridgePostgres({ environment: marked, dataDir: data, cwd: root, childOwner: child }))).toBe(CONFIG_REFUSED);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connections()).toBe(0);
    expect(written()).toEqual([]);
  });

  it("LAYOUT-H-PLATFORM-FILE-PASSES: a Layout H owner with the marker and the child URI file only gets that file as-is; erase does nothing", async () => {
    const { childFile, data, root, connections, written } = await rig();
    const environment = { ...ids, [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1", [BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]: childFile };
    expect((await provisionBridgePostgres({ environment, dataDir: data, cwd: root, childOwner: child }))?.file).toBe(childFile);
    expect(await eraseBridgePostgres({ environment, dataDir: data, cwd: root, childOwner: child })).toBe(false);
    expect(connections()).toBe(0);
    expect(written()).toEqual([]);
  });

  it("OFF-LAYOUT-H-UNCHANGED: no child owner, the marker alone still provisions nothing and refuses nothing", async () => {
    const { data, root } = await rig();
    expect(await provisionBridgePostgres({ environment: { [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1" }, dataDir: data, cwd: root })).toBeUndefined();
    expect(await provisionBridgePostgres({ environment: { [BRIDGE_CHILD_UID_VARIABLE]: String(uid), [BRIDGE_CHILD_GID_VARIABLE]: String(gid), [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1" }, dataDir: data, cwd: root })).toBeUndefined();
  });

  it("LAYOUT-H-ERASE-MARKER-UNCHANGED: erase with the marker and no admin variable decides nothing from the child ids, malformed ones included (as before)", async () => {
    const { data, root } = await rig();
    const environment = { [BRIDGE_CHILD_UID_VARIABLE]: "abc", [BRIDGE_CHILD_GID_VARIABLE]: "1", [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1" };
    expect(await eraseBridgePostgres({ environment, dataDir: data, cwd: root })).toBe(false);
  });

  it("LAYOUT-H-ADMIN-NEVER-IN-CHILD-ENV: after the platform provisioned, the hand-off child gets the child URI file only; the admin URI path and key path (names and values) are in no serve or child environment", async () => {
    const { admin, key, childFile, data, root } = await rig();
    const agent = path.join(root, "agent");
    mkdirSync(agent);
    let seen: Record<string, string> | undefined;
    const SENTINEL = new Error("sentinel-spawn");
    const hostConfiguration = { [BRIDGE_PLATFORM_PROVISIONED_VARIABLE]: "1", [BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]: childFile };
    // The project's own environment names the admin variables: they are not host configuration, so they neither refuse nor pass.
    const environment = { [BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE]: admin, [BRIDGE_POSTGRES_KEY_PATH_VARIABLE]: key, PATH: process.env.PATH ?? "" };
    const startWithSeams = (proc as unknown as Record<string, (o: unknown, s: unknown) => Promise<unknown>>).startBridgeProcessWithSeams!;
    const begin = (env: string[]): Promise<unknown> => startWithSeams({
      root, dataDir: data, environment, hostConfiguration, childOwner: child, output: () => undefined,
      command: { argv: [process.execPath, "-e", "0"], cwd: agent, env }
    }, {
      prepareChildDataDirs: () => undefined, readStatus: () => "NoNewPrivs:\t1\nCapBnd:\t0000000000000000\n", access: () => undefined, log: () => undefined,
      spawn: (_program: string, _args: string[], options: { env: Record<string, string> }): ChildProcess => { seen = { ...options.env }; throw SENTINEL; }
    }).then(() => undefined, (error: unknown) => error);
    // A project command that declares the admin names is refused before any spawn.
    const declared = await begin([BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE]);
    expect(declared).not.toBe(SENTINEL);
    expect(seen).toBeUndefined();
    expect(await begin([])).toBe(SENTINEL);
    expect(seen?.[BRIDGE_POSTGRES_CHILD_FILE_VARIABLE]).toBe(childFile);
    const names = Object.keys(seen ?? {});
    expect(names.filter((name) => name === BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE || name === BRIDGE_POSTGRES_KEY_PATH_VARIABLE || name === BRIDGE_PLATFORM_PROVISIONED_VARIABLE)).toEqual([]);
    for (const value of Object.values(seen ?? {})) for (const secret of [admin, key]) expect(value).not.toContain(secret);
    // Serve's own view (the host environment the bridge reads) holds no admin name either.
    const serve = host.bridgeHostEnvironment(environment, hostConfiguration);
    expect(Object.keys(serve).filter((name) => serve[name] !== undefined && (name === BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE || name === BRIDGE_POSTGRES_KEY_PATH_VARIABLE))).toEqual([]);
  });
});
