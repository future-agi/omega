/**
 * Phase 6C managed sandbox runtime - executed against the REAL local provider, a
 * REAL content-addressed artifact store, and a REAL temp rootDir. Nothing on the
 * path under test is mocked: files are written by the provider, snapshots go
 * through the store's hash-verified read/write, "restart" rebuilds the runtime
 * from the same on-disk rootDir, and tamper cases mutate the actual artifact bytes.
 */
import { appendFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "./harness-os-artifact-fs.js";
import {
  createContainerSandboxProvider,
  isContainerRuntimeAvailable
} from "./harness-os-sandbox-docker.js";
import {
  createLocalSandboxProvider,
  type SandboxProvider,
  type SandboxWorkspace,
  type ServiceRecord,
  type StartServiceInput
} from "./harness-os-sandbox.js";
import { createSecretBroker, type SecretSource } from "./harness-os-sandbox-secrets.js";
import {
  createManagedSandbox,
  createManagedSandboxMeterStore,
  createManagedSandboxSqliteStateStore,
  managedSandboxActivityAt,
  managedSandboxEffectiveActivityAt,
  ManagedSandboxError,
  OMEGA_MANAGED_SANDBOX_PROTOCOL,
  OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL,
  restoreSnapshotFiles,
  type ManagedSandbox,
  type ManagedSandboxRecord
} from "./harness-os/managed-sandbox/index.js";

const NODE = process.execPath;
const require = createRequire(import.meta.url);

/** Grab an ephemeral loopback port by binding then releasing a throwaway server. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** A `node -e` inline HTTP server that serves `body` (or the INJECTED_SVC_TOKEN env when body === null) on `port`. */
function inlineHttpServer(port: number, body: string | null): { command: string; argv: string[] } {
  const served = body === null ? "process.env.INJECTED_SVC_TOKEN||''" : JSON.stringify(body);
  const code = `require('http').createServer((rq,rs)=>rs.end(${served})).listen(${port},'127.0.0.1',()=>console.log('SVC_UP'))`;
  return { command: NODE, argv: ["-e", code] };
}

/** GET a loopback URL and resolve its body text. */
function httpGetBody(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 4_000 }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        out += c;
      });
      res.on("end", () => resolve(out));
    });
    req.once("timeout", () => {
      req.destroy();
      reject(new Error("http get timed out"));
    });
    req.once("error", reject);
  });
}

/** A raw TCP listener that occupies `port` and closes every connection immediately (blocks a rebind + a real probe). */
function occupyPort(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => sock.destroy());
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve(srv));
  });
}

interface TestSqliteDatabase {
  prepare(sql: string): { get(): unknown };
  close(): void;
}

interface TestSqliteModule {
  readonly DatabaseSync: new (databasePath: string) => TestSqliteDatabase;
}

function sqliteCount(databasePath: string, table: string): number {
  const { DatabaseSync } = require("node:sqlite") as TestSqliteModule;
  const db = new DatabaseSync(databasePath);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { readonly n: number };
    return row.n;
  } finally {
    db.close();
  }
}

function secretSource(values: Readonly<Record<string, string>>): SecretSource {
  return { get: (key) => values[key] };
}

/**
 * Wrap a provider so `collectArtifacts` throws for any workspace whose id is in `failWorkspaceIds`
 * (everything else delegates). This deterministically fails ONE sandbox's hibernate snapshot capture
 * - the reliable way to exercise sweepIdle's per-sandbox failure isolation without racing the fs.
 */
function providerFailingCaptureFor(base: SandboxProvider, failWorkspaceIds: ReadonlySet<string>): SandboxProvider {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "collectArtifacts") {
        return async (workspace: { id: string }, ...rest: unknown[]) => {
          if (failWorkspaceIds.has(workspace.id)) {
            throw new Error(`sabotaged snapshot capture for workspace ${workspace.id}`);
          }
          return (target.collectArtifacts as (...a: unknown[]) => unknown)(workspace, ...rest);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

/** Fail the next N workspace-destroy calls, then delegate normally to the owning provider. */
function providerFailingDestroy(base: SandboxProvider, failures: number): SandboxProvider {
  let remaining = failures;
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "destroyWorkspace") {
        return async (workspace: Parameters<SandboxProvider["destroyWorkspace"]>[0]) => {
          if (remaining > 0) {
            remaining -= 1;
            throw new Error("injected provider cleanup refusal");
          }
          return target.destroyWorkspace(workspace);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

/** Remove the root, then lose the destroy acknowledgement before the sidecar can be removed. */
function providerCrashingAfterRootRemoval(base: SandboxProvider): SandboxProvider {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "destroyWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          rmSync(workspace.rootDir, { recursive: true, force: true });
          throw new Error("injected crash after workspace removal");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

/** Complete provider cleanup, then lose the acknowledgement before managed state can clear. */
function providerLosingCleanupAcknowledgement(base: SandboxProvider): SandboxProvider {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "destroyWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          await target.destroyWorkspace(workspace);
          throw new Error("injected crash after ownership marker removal");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

function localOwnershipMarker(workspace: SandboxWorkspace): string {
  const key = createHash("sha256").update(workspace.id).digest("hex");
  return path.join(path.dirname(workspace.rootDir), ".omega-sandbox-ownership", `${key}.json`);
}

describe("Omega harness OS managed sandbox runtime (6C)", () => {
  let baseDir: string;
  let artifactRoot: string;
  let managedRoot: string;
  let provider: SandboxProvider;
  let artifacts: ArtifactFS;
  let managed: ManagedSandbox;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-base-"));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-art-"));
    managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-root-"));
    provider = createLocalSandboxProvider({ baseDir });
    artifacts = createArtifactFs({ root: artifactRoot });
    managed = createManagedSandbox({ provider, artifacts, rootDir: managedRoot });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
    await rm(managedRoot, { recursive: true, force: true });
  });

  /** Rebuild the managed runtime from the SAME on-disk rootDir + store (a process restart). */
  function restart(): ManagedSandbox {
    const freshProvider = createLocalSandboxProvider({ baseDir });
    const freshArtifacts = createArtifactFs({ root: artifactRoot });
    return createManagedSandbox({ provider: freshProvider, artifacts: freshArtifacts, rootDir: managedRoot });
  }

  it("allocates a named active sandbox, execs on it, and meters usage", async () => {
    const record = await managed.allocate({ id: "s1", label: "task-1" });
    expect(record.state).toBe("active");
    expect(record.generation).toBe(1);
    expect(record.providerKind).toBe("local");
    expect(record.workspace?.rootDir).toBeDefined();
    expect(existsSync(record.workspace!.rootDir)).toBe(true);

    const r1 = await managed.exec("s1", { command: NODE, args: ["-e", "process.stdout.write('A'.repeat(100))"] });
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout).toHaveLength(100);
    const expected1 = Buffer.byteLength(r1.stdout) + Buffer.byteLength(r1.stderr);

    let meter = managed.report("s1");
    expect(meter.execCount).toBe(1);
    expect(meter.outputBytes).toBe(expected1);
    expect(meter.wallMs).toBeGreaterThanOrEqual(0);
    expect(meter.updatedAt).toBeDefined();

    const r2 = await managed.exec("s1", { command: NODE, args: ["-e", "process.stdout.write('BB')"] });
    const expected2 = Buffer.byteLength(r2.stdout) + Buffer.byteLength(r2.stderr);
    meter = managed.report("s1");
    expect(meter.execCount).toBe(2);
    expect(meter.outputBytes).toBe(expected1 + expected2);
  });

  it("forwards a live-output observer through managedSandbox.exec so chunks stream to the caller", async () => {
    await managed.allocate({ id: "stream" });
    const chunks: { stream: string; data: string }[] = [];
    const result = await managed.exec(
      "stream",
      {
        command: NODE,
        args: ["-e", "process.stdout.write('chunk-a\\n'); process.stderr.write('err-b\\n'); process.stdout.write('chunk-c')"]
      },
      (chunk) => chunks.push({ stream: chunk.stream, data: chunk.data })
    );
    expect(result.exitCode).toBe(0);
    // The observer saw live chunks; concatenated per-stream they reconstruct the durable result exactly.
    expect(chunks.length).toBeGreaterThan(0);
    const streamedStdout = chunks.filter((c) => c.stream === "stdout").map((c) => c.data).join("");
    const streamedStderr = chunks.filter((c) => c.stream === "stderr").map((c) => c.data).join("");
    expect(streamedStdout).toBe(result.stdout);
    expect(streamedStderr).toBe(result.stderr);
    expect(streamedStdout).toContain("chunk-a");
    expect(streamedStdout).toContain("chunk-c");
    expect(streamedStderr).toContain("err-b");
    // Metering is unchanged by the presence of an observer.
    expect(managed.report("stream").execCount).toBe(1);
  });

  it("refuses to silently re-allocate a live id and fails closed on unknown ids", async () => {
    await managed.allocate({ id: "dup" });
    await expect(managed.allocate({ id: "dup" })).rejects.toMatchObject({ code: "duplicate_id" });
    await expect(managed.exec("ghost", { command: NODE, args: ["-e", ""] })).rejects.toMatchObject({
      code: "not_found"
    });
    expect(() => managed.report("ghost")).toThrow(ManagedSandboxError);
  });

  it("hibernate snapshots the files into a verified bundle and releases the live workspace", async () => {
    const record = await managed.allocate({ id: "h1", spec: { files: { "data.txt": "hello world" } } });
    const liveRoot = record.workspace!.rootDir;
    expect(existsSync(path.join(liveRoot, "data.txt"))).toBe(true);

    const hibernated = await managed.hibernate("h1");
    expect(hibernated.state).toBe("hibernated");
    expect(hibernated.workspace).toBeUndefined();
    expect(hibernated.snapshotRef).toBeDefined();
    // Compute released: the live workspace dir is gone.
    expect(existsSync(liveRoot)).toBe(false);
    // The snapshot bundle is a real, hash-verified artifact in the store.
    const integrity = await artifacts.verify(hibernated.snapshotRef!);
    expect(integrity.status).toBe("verified");

    // exec on a hibernated sandbox fails closed.
    await expect(managed.exec("h1", { command: NODE, args: ["-e", ""] })).rejects.toMatchObject({
      code: "not_active"
    });
  });

  it("resume restores exact file bytes (text, binary, and nested) into a fresh workspace", async () => {
    const binary = new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
    const text = "line-one\nline-two\n";
    const nested = new Uint8Array([9, 8, 7, 6, 5]);
    const record = await managed.allocate({
      id: "r1",
      spec: { files: { "notes.txt": text, "blob.bin": binary, "dir/deep/nested.bin": nested } }
    });
    const originalRoot = record.workspace!.rootDir;

    await managed.hibernate("r1");
    const resumed = await managed.resume("r1");
    expect(resumed.state).toBe("active");
    expect(resumed.generation).toBe(2); // fresh workspace minted => generation bumped
    const newRoot = resumed.workspace!.rootDir;
    expect(newRoot).not.toBe(originalRoot);

    expect(readFileSync(path.join(newRoot, "notes.txt")).equals(Buffer.from(text, "utf8"))).toBe(true);
    expect(readFileSync(path.join(newRoot, "blob.bin")).equals(Buffer.from(binary))).toBe(true);
    expect(readFileSync(path.join(newRoot, "dir/deep/nested.bin")).equals(Buffer.from(nested))).toBe(true);

    // The resumed workspace is live and executable.
    const cat = await managed.exec("r1", { command: NODE, args: ["-e", "process.stdout.write(require('fs').readFileSync('notes.txt','utf8'))"] });
    expect(cat.stdout).toBe(text);
  });

  it("resumes across a simulated restart by rehydrating the registry from disk", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await managed.allocate({ id: "restart-1", spec: { files: { "state.bin": bytes } } });
    await managed.hibernate("restart-1");

    // Rebuild the runtime from the same rootDir + store: a new process.
    const rebooted = restart();
    const rehydrated = rebooted.get("restart-1");
    expect(rehydrated?.state).toBe("hibernated");
    expect(rehydrated?.snapshotRef).toBeDefined();

    const resumed = await rebooted.resume("restart-1");
    expect(resumed.state).toBe("active");
    const newRoot = resumed.workspace!.rootDir;
    expect(readFileSync(path.join(newRoot, "state.bin")).equals(Buffer.from(bytes))).toBe(true);
  });

  it("fails closed on resume when the snapshot manifest is tampered, leaving the sandbox hibernated", async () => {
    await managed.allocate({ id: "tamper-1", spec: { files: { "keep.txt": "important" } } });
    const hibernated = await managed.hibernate("tamper-1");
    const ref = hibernated.snapshotRef!;

    // Corrupt the manifest artifact's bytes on disk (integrity is enforced on read).
    writeFileSync(artifacts.location(ref), Buffer.from("tampered-not-the-manifest"));

    let error: unknown;
    try {
      await managed.resume("tamper-1");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ManagedSandboxError);
    expect((error as ManagedSandboxError).code).toBe("snapshot_corrupt");
    // Fail-closed: still hibernated, snapshot ref retained for manual recovery.
    const after = managed.get("tamper-1");
    expect(after?.state).toBe("hibernated");
    expect(after?.snapshotRef).toBeDefined();
  });

  it("fails closed on resume when the snapshot manifest is missing", async () => {
    await managed.allocate({ id: "missing-1", spec: { files: { "keep.txt": "important" } } });
    const hibernated = await managed.hibernate("missing-1");
    rmSync(artifacts.location(hibernated.snapshotRef!));

    await expect(managed.resume("missing-1")).rejects.toMatchObject({ code: "snapshot_corrupt" });
    expect(managed.get("missing-1")?.state).toBe("hibernated");
  });

  it("fails closed when a per-file blob referenced by the manifest is tampered", async () => {
    await managed.allocate({ id: "tamper-2", spec: { files: { "a.txt": "alpha", "b.txt": "beta" } } });
    const hibernated = await managed.hibernate("tamper-2");
    // Read the manifest, then corrupt one of the FILE artifacts it references.
    const manifest = JSON.parse(await artifacts.getText(hibernated.snapshotRef!)) as {
      entries: { path: string; ref: { sha256: string; id: string; kind: string } }[];
    };
    expect(manifest.entries.length).toBe(2);
    writeFileSync(artifacts.location(manifest.entries[0]!.ref as never), Buffer.from("corrupted-file-body"));

    await expect(managed.resume("tamper-2")).rejects.toMatchObject({ code: "snapshot_corrupt" });
    expect(managed.get("tamper-2")?.state).toBe("hibernated");
  });

  it("destroy is idempotent, releases the workspace, and blocks further exec", async () => {
    const record = await managed.allocate({ id: "d1" });
    const liveRoot = record.workspace!.rootDir;
    await managed.exec("d1", { command: NODE, args: ["-e", "process.stdout.write('x')"] });

    const destroyed = await managed.destroy("d1");
    expect(destroyed.state).toBe("destroyed");
    expect(destroyed.workspace).toBeUndefined();
    expect(existsSync(liveRoot)).toBe(false);

    await expect(managed.exec("d1", { command: NODE, args: ["-e", ""] })).rejects.toMatchObject({
      code: "not_active"
    });

    // Idempotent: destroying the tombstone again is a no-op, not a throw.
    const again = await managed.destroy("d1");
    expect(again.state).toBe("destroyed");

    // The meter remains readable after destroy (dispute resolution).
    expect(managed.report("d1").execCount).toBe(1);
  });

  it("meters accrue across execs and survive a restart", async () => {
    await managed.allocate({ id: "m1" });
    await managed.exec("m1", { command: NODE, args: ["-e", "process.stdout.write('one')"] });
    await managed.exec("m1", { command: NODE, args: ["-e", "process.stdout.write('two')"] });
    const before = managed.report("m1");
    expect(before.execCount).toBe(2);
    expect(before.outputBytes).toBe(6);

    const rebooted = restart();
    const after = rebooted.report("m1");
    expect(after.execCount).toBe(2);
    expect(after.outputBytes).toBe(6);
    expect(after.wallMs).toBe(before.wallMs);
  });

  it("can store registry and meter state in SQLite and resume without JSONL state files", async () => {
    const sqlitePath = path.join(managedRoot, "managed-sandbox.sqlite");
    const stateStore = createManagedSandboxSqliteStateStore({ databasePath: sqlitePath });
    const sqliteManaged = createManagedSandbox({ provider, artifacts, stateStore });

    await sqliteManaged.allocate({ id: "sql-1", spec: { files: { "state.txt": "sqlite sandbox" } } });
    await sqliteManaged.exec("sql-1", { command: NODE, args: ["-e", "process.stdout.write('metered')"] });
    await sqliteManaged.hibernate("sql-1");
    sqliteManaged.close?.();

    expect(existsSync(sqlitePath)).toBe(true);
    expect(existsSync(path.join(managedRoot, "registry.jsonl"))).toBe(false);
    expect(existsSync(path.join(managedRoot, "meter.jsonl"))).toBe(false);
    // Cleanup confirmation compacts into the durable hibernate-intent row.
    expect(sqliteCount(sqlitePath, "omega_managed_sandbox_records")).toBe(2);
    expect(sqliteCount(sqlitePath, "omega_managed_sandbox_meter_deltas")).toBe(1);

    const rebooted = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts: createArtifactFs({ root: artifactRoot }),
      stateStore: createManagedSandboxSqliteStateStore({ databasePath: sqlitePath })
    });
    expect(rebooted.get("sql-1")?.state).toBe("hibernated");
    expect(rebooted.report("sql-1")).toMatchObject({ execCount: 1, outputBytes: "metered".length });

    const resumed = await rebooted.resume("sql-1");
    expect(resumed.state).toBe("active");
    expect(readFileSync(path.join(resumed.workspace!.rootDir, "state.txt"), "utf8")).toBe("sqlite sandbox");
    rebooted.close?.();
    expect(sqliteCount(sqlitePath, "omega_managed_sandbox_records")).toBe(3);
  });

  it("fails closed when exec requests secrets without a broker and does not meter", async () => {
    await managed.allocate({ id: "no-broker" });

    await expect(
      managed.exec("no-broker", {
        command: NODE,
        args: ["-e", "process.stdout.write(process.env.MISSING_TOKEN ?? 'not-run')"],
        secretKeys: ["MISSING_TOKEN"]
      })
    ).rejects.toMatchObject({ code: "secret_broker_unavailable" });

    expect(managed.report("no-broker").execCount).toBe(0);
  });

  it("injects granted secrets through the broker without writing values to audit", async () => {
    const secret = "sekret-42";
    const broker = createSecretBroker({ source: secretSource({ INJECTED_TOKEN: secret }) });
    managed = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, secretBroker: broker });
    await managed.allocate({ id: "with-secret", label: "secret-task" });
    broker.grant({
      key: "INJECTED_TOKEN",
      scope: { kind: "label", label: "secret-task" },
      reason: "test command needs scoped token"
    });

    const result = await managed.exec("with-secret", {
      command: NODE,
      args: ["-e", "process.stdout.write(`[${process.env.INJECTED_TOKEN ?? ''}]`)"],
      secretKeys: ["INJECTED_TOKEN"]
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`[${secret}]`);
    expect(managed.report("with-secret").execCount).toBe(1);
    expect(JSON.stringify(broker.audit())).toContain("INJECTED_TOKEN");
    expect(JSON.stringify(broker.audit())).not.toContain(secret);
  });

  it("refuses denied secret requests before provider exec and leaves meter unchanged", async () => {
    const broker = createSecretBroker({ source: secretSource({ OTHER_TOKEN: "value" }) });
    managed = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, secretBroker: broker });
    await managed.allocate({ id: "denied-secret", label: "ordinary-task" });

    await expect(
      managed.exec("denied-secret", {
        command: NODE,
        args: ["-e", "process.stdout.write('should-not-run')"],
        secretKeys: ["OTHER_TOKEN"]
      })
    ).rejects.toMatchObject({ code: "secret_denied" });

    expect(managed.report("denied-secret").execCount).toBe(0);
    expect(broker.audit().at(-1)).toMatchObject({ kind: "deny", key: "OTHER_TOKEN", reason: "not_granted" });
  });

  it("starts a reachable service, records a durable running intent, and meters service wall-time on stop", async () => {
    await managed.allocate({ id: "svc-1", label: "svc-task" });
    const port = await freePort();
    const server = inlineHttpServer(port, "OMEGA_SERVICE_OK");
    const record = await managed.startService("svc-1", {
      id: "web",
      command: server.command,
      argv: server.argv,
      ports: [{ containerPort: port, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 8_000
    });
    expect(record.status).toBe("running");
    const binding = record.ports[0]!;
    expect(binding.host).toBe("127.0.0.1");
    expect(binding.hostPort).toBe(port);
    expect(await httpGetBody(binding.url!)).toBe("OMEGA_SERVICE_OK");

    // The durable intent + live record are surfaced together with the intent status.
    const listed = await managed.listServices("svc-1");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ intentStatus: "running", record: { id: "web", status: "running" } });

    // Logs captured the startup marker.
    const logs = await managed.serviceLogs("svc-1", "web");
    expect(logs.stdout).toContain("SVC_UP");

    const stopped = await managed.stopService("svc-1", "web");
    expect(["killed", "exited"]).toContain(stopped.status);
    // Service wall-time is charged to the NEW meter dimension; exec dimensions are untouched.
    const meter = managed.report("svc-1");
    expect(meter.serviceCount).toBe(1);
    expect(meter.serviceWallMs).toBeGreaterThanOrEqual(0);
    expect(meter.execCount).toBe(0);
    // The intent transitioned to stopped (durably).
    const afterStop = await managed.listServices("svc-1");
    expect(afterStop[0]).toMatchObject({ intentStatus: "stopped" });
  });

  it("refuses a service secret request before provider start (no broker / denied) and records no intent", async () => {
    await managed.allocate({ id: "svc-nosecret" });
    const port = await freePort();
    const server = inlineHttpServer(port, "unreached");
    await expect(
      managed.startService("svc-nosecret", {
        id: "web",
        command: server.command,
        argv: server.argv,
        ports: [{ containerPort: port, protocol: "http" }],
        healthPath: "/",
        secretKeys: ["MISSING_TOKEN"]
      })
    ).rejects.toMatchObject({ code: "secret_broker_unavailable" });
    // Fail-closed BEFORE the provider started anything: no durable intent, no metered service.
    expect(await managed.listServices("svc-nosecret")).toHaveLength(0);
    expect(managed.report("svc-nosecret").serviceCount).toBe(0);

    const broker = createSecretBroker({ source: secretSource({ OTHER: "v" }) });
    const withBroker = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, secretBroker: broker });
    await withBroker.allocate({ id: "svc-denied", label: "plain" });
    const port2 = await freePort();
    const server2 = inlineHttpServer(port2, "unreached");
    await expect(
      withBroker.startService("svc-denied", {
        id: "web",
        command: server2.command,
        argv: server2.argv,
        ports: [{ containerPort: port2, protocol: "http" }],
        healthPath: "/",
        secretKeys: ["OTHER"]
      })
    ).rejects.toMatchObject({ code: "secret_denied" });
    expect(await withBroker.listServices("svc-denied")).toHaveLength(0);
    expect(broker.audit().at(-1)).toMatchObject({ kind: "deny", key: "OTHER" });
  });

  it("injects a granted secret into a service through the broker (value served, never audited)", async () => {
    const secret = "svc-sekret-77";
    const broker = createSecretBroker({ source: secretSource({ INJECTED_SVC_TOKEN: secret }) });
    const withBroker = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, secretBroker: broker });
    await withBroker.allocate({ id: "svc-secret", label: "secret-svc" });
    broker.grant({ key: "INJECTED_SVC_TOKEN", scope: { kind: "label", label: "secret-svc" }, reason: "service needs token" });

    const port = await freePort();
    const server = inlineHttpServer(port, null); // serves process.env.INJECTED_SVC_TOKEN
    const record = await withBroker.startService("svc-secret", {
      id: "web",
      command: server.command,
      argv: server.argv,
      ports: [{ containerPort: port, protocol: "http" }],
      healthPath: "/",
      secretKeys: ["INJECTED_SVC_TOKEN"],
      readinessTimeoutMs: 8_000
    });
    expect(await httpGetBody(record.ports[0]!.url!)).toBe(secret);
    expect(JSON.stringify(broker.audit())).not.toContain(secret);
    await withBroker.stopService("svc-secret", "web");
  });

  it("hibernate suspends services; a resume across a process restart re-starts the durable intent", async () => {
    await managed.allocate({ id: "svc-hib", label: "hib" });
    const port = await freePort();
    const server = inlineHttpServer(port, "RESUMED_OK");
    await managed.startService("svc-hib", {
      id: "web",
      command: server.command,
      argv: server.argv,
      ports: [{ containerPort: port, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 8_000
    });

    const hibernated = await managed.hibernate("svc-hib");
    expect(hibernated.state).toBe("hibernated");
    // The service intent is parked, not dropped.
    const suspendedList = await managed.listServices("svc-hib");
    expect(suspendedList[0]).toMatchObject({ intentStatus: "suspended" });
    // The one running period was metered when the service was suspended.
    expect(managed.report("svc-hib").serviceCount).toBe(1);

    // A fresh process (rebuilt from the same rootDir) still knows the parked intent.
    const rebooted = restart();
    const afterReboot = await rebooted.listServices("svc-hib");
    expect(afterReboot[0]).toMatchObject({ intentStatus: "suspended" });

    // Resume re-starts the parked service on the fresh workspace, reachable again.
    const resumed = await rebooted.resume("svc-hib");
    expect(resumed.state).toBe("active");
    const running = await rebooted.listServices("svc-hib");
    expect(running[0]).toMatchObject({ intentStatus: "running", record: { status: "running" } });
    expect(await httpGetBody(running[0]!.record.ports[0]!.url!)).toBe("RESUMED_OK");
    await rebooted.stopService("svc-hib", "web");
  });

  it("records a service that no longer starts on resume as exited (fail-closed per service), never dropped", async () => {
    await managed.allocate({ id: "svc-fail", label: "fail" });
    const port = await freePort();
    const server = inlineHttpServer(port, "STARTS_ONCE");
    await managed.startService("svc-fail", {
      id: "web",
      command: server.command,
      argv: server.argv,
      ports: [{ containerPort: port, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 1_500
    });
    await managed.hibernate("svc-fail");

    // Occupy the port so the resumed service can neither bind nor pass the reachability probe.
    const blocker = await occupyPort(port);
    try {
      const resumed = await managed.resume("svc-fail");
      // The resume itself succeeds - a single service failure never aborts it.
      expect(resumed.state).toBe("active");
      const listed = await managed.listServices("svc-fail");
      // The failed service is recorded exited with a reason, NOT silently dropped.
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ intentStatus: "exited" });
      expect(typeof listed[0]!.record.detail === "string" || listed[0]!.record.status === "exited").toBe(true);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  // --- Chat-scoped idle lifecycle: activity tracking, ensureActive, sweepIdle, cycle counters ---

  /** A managed runtime with a manually-advanceable ISO clock over the standard fixtures. */
  function managedWithClock(startIso = "2026-07-03T00:00:00.000Z"): { managed: ManagedSandbox; advance: (ms: number) => void; now: () => string } {
    let epoch = Date.parse(startIso);
    const now = (): string => new Date(epoch).toISOString();
    const m = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, nowIso: now });
    return { managed: m, advance: (ms) => { epoch += ms; }, now };
  }

  it("allocate seeds lastActivityAt = createdAt and touch refreshes it durably (restart-survivable)", async () => {
    const alloc = await managed.allocate({ id: "t1" });
    expect(alloc.lastActivityAt).toBe(alloc.createdAt);

    const touched = managed.touch("t1");
    const stamp = touched.lastActivityAt!;
    expect(stamp).toBeDefined();
    expect(Date.parse(stamp)).toBeGreaterThanOrEqual(Date.parse(alloc.createdAt));

    // Durable: a fresh process rebuilt from the same rootDir sees the touched stamp.
    const rebooted = restart();
    expect(rebooted.get("t1")?.lastActivityAt).toBe(stamp);

    // touch fails closed on an unknown id; is a no-op on a tombstone.
    expect(() => managed.touch("ghost")).toThrow(ManagedSandboxError);
    await managed.destroy("t1");
    expect(managed.touch("t1").state).toBe("destroyed");
  });

  it("exec advances the effective idle clock durably via the meter, so a just-exec'd sandbox is not swept", async () => {
    const { managed: m, advance, now } = managedWithClock();
    await m.allocate({ id: "act", spec: { files: { "f.txt": "F" } } }); // record activity = T0
    advance(10 * 60_000);
    await m.exec("act", { command: NODE, args: ["-e", "process.stdout.write('x')"] }); // meter accrual = T0 + 10min
    // The record's own clock is untouched by exec, but the meter carries the exec time.
    expect(m.get("act")!.lastActivityAt).toBe("2026-07-03T00:00:00.000Z");
    expect(managedSandboxEffectiveActivityAt(m.get("act")!, m.report("act").updatedAt)).toBe("2026-07-03T00:10:00.000Z");

    advance(60_000); // now = T0 + 11min; the exec was 1min ago.
    const report = await m.sweepIdle({ idleAfterMs: 5 * 60_000, now: now() });
    expect(report.hibernated).not.toContain("act"); // exec kept it active - not reaped.
    expect(m.get("act")?.state).toBe("active");

    // The exec-activity signal is durable: a fresh process folds the same meter accrual.
    const rebooted = restart();
    expect(managedSandboxEffectiveActivityAt(rebooted.get("act")!, rebooted.report("act").updatedAt)).toBe(
      "2026-07-03T00:10:00.000Z"
    );
  });

  it("managedSandboxActivityAt defaults a legacy record (no lastActivityAt) to its createdAt, no migration", () => {
    const legacy = {
      protocol: OMEGA_MANAGED_SANDBOX_PROTOCOL,
      id: "legacy-1",
      state: "active",
      providerKind: "local",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      generation: 1
    } as ManagedSandboxRecord;
    expect(legacy.lastActivityAt).toBeUndefined();
    expect(managedSandboxActivityAt(legacy)).toBe("2026-01-01T00:00:00.000Z");
    const modern = { ...legacy, lastActivityAt: "2026-05-05T05:05:05.000Z" } as ManagedSandboxRecord;
    expect(managedSandboxActivityAt(modern)).toBe("2026-05-05T05:05:05.000Z");

    // And a legacy line loaded from the registry stays field-free (no migration rewrote it).
    appendFileSync(path.join(managedRoot, "registry.jsonl"), JSON.stringify(legacy) + "\n");
    const rebooted = restart();
    expect(rebooted.get("legacy-1")?.lastActivityAt).toBeUndefined();
    expect(managedSandboxActivityAt(rebooted.get("legacy-1")!)).toBe("2026-01-01T00:00:00.000Z");
  });

  it("ensureActive resumes a hibernated sandbox (restarting its service), reports resumed, and is idempotent when active", async () => {
    await managed.allocate({ id: "wake", label: "wake" });
    const port = await freePort();
    const server = inlineHttpServer(port, "AWAKE_OK");
    await managed.startService("wake", {
      id: "web",
      command: server.command,
      argv: server.argv,
      ports: [{ containerPort: port, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 8_000
    });
    await managed.hibernate("wake");
    expect(managed.get("wake")?.state).toBe("hibernated");

    // ensureActive transparently wakes it and reports resumed:true.
    const first = await managed.ensureActive("wake");
    expect(first.resumed).toBe(true);
    expect(first.record.state).toBe("active");
    expect(first.record.resumeCount).toBe(1);
    expect(first.record.lastResumedAt).toBeDefined();
    // The suspended service was restarted on the fresh workspace and is reachable again.
    const svcs = await managed.listServices("wake");
    expect(svcs[0]).toMatchObject({ intentStatus: "running", record: { status: "running" } });
    expect(await httpGetBody(svcs[0]!.record.ports[0]!.url!)).toBe("AWAKE_OK");

    // ensureActive on an already-active sandbox just touches: resumed:false, no new workspace.
    const before = managed.get("wake")!.lastActivityAt!;
    const second = await managed.ensureActive("wake");
    expect(second.resumed).toBe(false);
    expect(second.record.state).toBe("active");
    expect(second.record.resumeCount).toBe(1); // NOT bumped: no wake happened.
    expect(Date.parse(second.record.lastActivityAt!)).toBeGreaterThanOrEqual(Date.parse(before));
    await managed.stopService("wake", "web");
  });

  it("ensureActive fails closed on an unknown id (not_found) and a destroyed id (destroyed)", async () => {
    await expect(managed.ensureActive("never")).rejects.toMatchObject({ code: "not_found" });
    await managed.allocate({ id: "gone" });
    await managed.destroy("gone");
    await expect(managed.ensureActive("gone")).rejects.toMatchObject({ code: "destroyed" });
  });

  it("concurrent ensureActive on the same hibernated id single-flights the resume (no double wake)", async () => {
    await managed.allocate({ id: "race", spec: { files: { "f.txt": "F" } } });
    await managed.hibernate("race");

    // Fire two ensureActive calls before either resolves; they must coalesce to ONE resume.
    const [a, b] = await Promise.all([managed.ensureActive("race"), managed.ensureActive("race")]);
    expect(a.resumed).toBe(true);
    expect(b.resumed).toBe(true);
    // A single wake => generation bumped exactly once (2), resumeCount exactly 1.
    expect(managed.get("race")?.generation).toBe(2);
    expect(managed.get("race")?.resumeCount).toBe(1);
    expect(a.record.workspace?.id).toBe(b.record.workspace?.id);
  });

  it("sweepIdle hibernates only past-idle active sandboxes, leaving fresh ones active", async () => {
    const { managed: m, advance, now } = managedWithClock();
    await m.allocate({ id: "old", spec: { files: { "a.txt": "A" } } }); // activity = T0
    advance(10 * 60_000);
    await m.allocate({ id: "fresh", spec: { files: { "b.txt": "B" } } }); // activity = T0 + 10min
    advance(60_000); // now = T0 + 11min

    const report = await m.sweepIdle({ idleAfterMs: 5 * 60_000, now: now() });
    // old: idle 11min >= 5min => hibernated. fresh: idle 1min < 5min => untouched.
    expect(report.hibernated).toEqual(["old"]);
    expect(report.skipped).toEqual([]);
    expect(m.get("old")?.state).toBe("hibernated");
    expect(m.get("fresh")?.state).toBe("active");
    // hibernate cycle bookkeeping recorded on the parked sandbox.
    expect(m.get("old")?.hibernateCount).toBe(1);
    expect(m.get("old")?.lastHibernatedAt).toBe(now());
  });

  it("sweepIdle skips a sandbox with an in-flight exec (never kills mid-work)", async () => {
    const alloc = await managed.allocate({ id: "busy" });
    // Kick off a slow exec WITHOUT awaiting; the in-flight counter is set synchronously.
    const execP = managed.exec("busy", { command: NODE, args: ["-e", "setTimeout(() => process.stdout.write('done'), 400)"] });
    // Sweep with a far-future 'now' so 'busy' is well past idle, tiny idleAfterMs.
    const future = new Date(Date.parse(alloc.createdAt) + 60_000).toISOString();
    const report = await managed.sweepIdle({ idleAfterMs: 1_000, now: future });

    expect(report.hibernated).not.toContain("busy");
    expect(report.skipped).toContainEqual(expect.objectContaining({ id: "busy", reason: "in_flight_exec" }));
    expect(managed.get("busy")?.state).toBe("active"); // not parked mid-work.

    const result = await execP; // let the exec finish cleanly.
    expect(result.stdout).toBe("done");
  });

  it("sweepIdle isolates a per-sandbox hibernate failure and still parks the others", async () => {
    // The proxy reads this set at capture-time, so we arm the sabotage AFTER the workspace id exists.
    const failWorkspaceIds = new Set<string>();
    const m = createManagedSandbox({
      provider: providerFailingCaptureFor(provider, failWorkspaceIds),
      artifacts,
      rootDir: managedRoot
    });
    // 'aaa-bad' sorts first (attempted first); if its failure aborted the sweep, 'zzz-good' would not park.
    const bad = await m.allocate({ id: "aaa-bad", spec: { files: { "x.txt": "X" } } });
    await m.allocate({ id: "zzz-good", spec: { files: { "y.txt": "Y" } } });
    failWorkspaceIds.add(bad.workspace!.id); // sabotage ONLY the bad sandbox's snapshot capture.

    const future = new Date(Date.now() + 60_000).toISOString();
    const report = await m.sweepIdle({ idleAfterMs: 1_000, now: future });

    expect(report.hibernated).toEqual(["zzz-good"]);
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0]).toMatchObject({ id: "aaa-bad", reason: "hibernate_failed" });
    expect(report.skipped[0]!.detail).toBeTruthy();
    // Fail-closed: the failed sandbox is left active (its snapshot never committed), the good one parked.
    expect(m.get("aaa-bad")?.state).toBe("active");
    expect(m.get("zzz-good")?.state).toBe("hibernated");
  });

  it("tracks hibernate/resume cycle counts and timestamps across cycles, durably", async () => {
    const { managed: m, advance, now } = managedWithClock();
    await m.allocate({ id: "cyc", spec: { files: { "f.txt": "F" } } });
    let rec = m.get("cyc")!;
    expect(rec.hibernateCount).toBe(0);
    expect(rec.resumeCount).toBe(0);
    expect(rec.lastHibernatedAt).toBeUndefined();
    expect(rec.lastResumedAt).toBeUndefined();

    advance(1_000);
    await m.hibernate("cyc");
    rec = m.get("cyc")!;
    expect(rec.hibernateCount).toBe(1);
    expect(rec.lastHibernatedAt).toBe(now());

    advance(1_000);
    await m.resume("cyc");
    rec = m.get("cyc")!;
    expect(rec.resumeCount).toBe(1);
    expect(rec.lastResumedAt).toBe(now());

    advance(1_000);
    await m.hibernate("cyc");
    advance(1_000);
    await m.resume("cyc");
    rec = m.get("cyc")!;
    expect(rec.hibernateCount).toBe(2);
    expect(rec.resumeCount).toBe(2);

    // Cycle counters are durable across a restart.
    const rebooted = restart();
    expect(rebooted.get("cyc")?.hibernateCount).toBe(2);
    expect(rebooted.get("cyc")?.resumeCount).toBe(2);
  });

  it("isolates colliding sandbox ids, meters, and snapshots by tenant across JSONL restarts", async () => {
    const tenantA = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, tenantId: "tenant-a" });
    const tenantB = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, tenantId: "tenant-b" });

    await tenantA.allocate({ id: "shared", spec: { files: { "owner.txt": "A" } } });
    await tenantB.allocate({ id: "shared", spec: { files: { "owner.txt": "B" } } });
    await tenantA.exec("shared", { command: NODE, args: ["-e", "process.stdout.write('a')"] });
    await tenantB.exec("shared", { command: NODE, args: ["-e", "process.stdout.write('bb')"] });
    await tenantA.hibernate("shared");
    await tenantB.hibernate("shared");

    const restartedA = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts: createArtifactFs({ root: artifactRoot }),
      rootDir: managedRoot,
      tenantId: "tenant-a"
    });
    const restartedB = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts: createArtifactFs({ root: artifactRoot }),
      rootDir: managedRoot,
      tenantId: "tenant-b"
    });

    expect(restartedA.list()).toHaveLength(1);
    expect(restartedB.list()).toHaveLength(1);
    expect(restartedA.get("shared")?.tenantId).toBe("tenant-a");
    expect(restartedB.get("shared")?.tenantId).toBe("tenant-b");
    expect(restartedA.report("shared")).toMatchObject({ execCount: 1, outputBytes: 1 });
    expect(restartedB.report("shared")).toMatchObject({ execCount: 1, outputBytes: 2 });

    const [resumedA, resumedB] = await Promise.all([restartedA.resume("shared"), restartedB.resume("shared")]);
    expect(readFileSync(path.join(resumedA.workspace!.rootDir, "owner.txt"), "utf8")).toBe("A");
    expect(readFileSync(path.join(resumedB.workspace!.rootDir, "owner.txt"), "utf8")).toBe("B");
  });

  it("rejects a valid snapshot root substituted from another sandbox", async () => {
    await managed.allocate({ id: "snapshot-owner", spec: { files: { "owner.txt": "owner" } } });
    await managed.allocate({ id: "snapshot-victim", spec: { files: { "victim.txt": "victim" } } });
    const owner = await managed.hibernate("snapshot-owner");
    const victim = await managed.hibernate("snapshot-victim");
    appendFileSync(
      path.join(managedRoot, "registry.jsonl"),
      `${JSON.stringify({ ...victim, snapshotRef: owner.snapshotRef, updatedAt: new Date().toISOString() })}\n`
    );

    const rebooted = restart();
    await expect(rebooted.resume("snapshot-victim")).rejects.toMatchObject({ code: "snapshot_corrupt" });
    expect(rebooted.get("snapshot-victim")?.state).toBe("hibernated");
    expect(rebooted.get("snapshot-victim")?.workspace).toBeUndefined();
  });

  it("rejects unsafe, control-character, and duplicate paths in hash-valid snapshot manifests", async () => {
    const fileRef = await artifacts.put("payload", { kind: "file", label: "payload.txt" });
    const forgedManifest = (entries: Array<{ path: string; ref: typeof fileRef }>) =>
      artifacts.put(
        JSON.stringify({
          protocol: OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL,
          tenantId: "local",
          sandboxId: "forged",
          sourceWorkspaceId: "source-workspace",
          createdAt: new Date().toISOString(),
          entries
        }),
        { kind: "snapshot", mediaType: "application/json" }
      );

    for (const entries of [
      [{ path: "../escape.txt", ref: fileRef }],
      [{ path: "bad\u0000name.txt", ref: fileRef }],
      [
        { path: "duplicate.txt", ref: fileRef },
        { path: "duplicate.txt", ref: fileRef }
      ]
    ]) {
      const manifestRef = await forgedManifest(entries);
      await expect(
        restoreSnapshotFiles(artifacts, manifestRef, { tenantId: "local", sandboxId: "forged" })
      ).rejects.toMatchObject({ code: "snapshot_corrupt" });
    }
  });

  it("fences a persisted active binding, then proof-adopts it with the current provider after hard restart", async () => {
    const active = await managed.allocate({ id: "restart-active", spec: { files: { "state.txt": "live" } } });
    const rebooted = restart();

    expect(rebooted.get("restart-active")).toMatchObject({
      state: "recovery_required",
      pendingCleanup: { id: active.workspace!.id }
    });
    expect(rebooted.get("restart-active")?.workspace).toBeUndefined();
    await expect(rebooted.exec("restart-active", { command: NODE, args: ["-e", "process.exit(0)"] })).rejects.toMatchObject({
      code: "recovery_required"
    });
    await expect(rebooted.ensureActive("restart-active")).rejects.toMatchObject({ code: "recovery_required" });

    const recovered = await rebooted.recover("restart-active", { approvedBaseDir: baseDir });
    expect(recovered).toMatchObject({ state: "active", generation: active.generation });
    expect(recovered.lastActivityAt).toBe(active.lastActivityAt);
    expect(recovered.workspace?.providerId).not.toBe(active.workspace?.providerId);
    expect(recovered.workspace?.rootDir).toBe(active.workspace?.rootDir);
    const read = await rebooted.exec("restart-active", {
      command: NODE,
      args: ["-e", "process.stdout.write(require('fs').readFileSync('state.txt','utf8'))"]
    });
    expect(read.stdout).toBe("live");

    const destroyed = await rebooted.destroy("restart-active", { approvedBaseDir: baseDir });
    expect(destroyed).toMatchObject({ state: "destroyed" });
    expect(destroyed.pendingCleanup).toBeUndefined();
  });

  it("refuses cross-tenant adoption of a copied persisted workspace binding", async () => {
    const stateRoot = path.join(managedRoot, "tenant-adoption-attack");
    const tenantA = createManagedSandbox({
      tenantId: "tenant-a",
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts,
      rootDir: stateRoot
    });
    const active = await tenantA.allocate({ id: "shared", spec: { files: { "owner.txt": "tenant-a" } } });
    appendFileSync(
      path.join(stateRoot, "registry.jsonl"),
      `${JSON.stringify({ ...active, tenantId: "tenant-b" })}\n`
    );

    const tenantB = createManagedSandbox({
      tenantId: "tenant-b",
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts,
      rootDir: stateRoot
    });
    expect(tenantB.get("shared")).toMatchObject({ state: "recovery_required", tenantId: "tenant-b" });
    await expect(tenantB.recover("shared", { approvedBaseDir: baseDir })).rejects.toMatchObject({
      code: "recovery_failed"
    });
    expect(existsSync(active.workspace!.rootDir)).toBe(true);

    const restartedA = createManagedSandbox({
      tenantId: "tenant-a",
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts,
      rootDir: stateRoot
    });
    const recovered = await restartedA.recover("shared", { approvedBaseDir: baseDir });
    expect(recovered.state).toBe("active");
    expect(readFileSync(path.join(recovered.workspace!.rootDir, "owner.txt"), "utf8")).toBe("tenant-a");
    await restartedA.destroy("shared", { approvedBaseDir: baseDir });
  });

  it("keeps failed hibernate cleanup durable, blocks resume, and retries without a second snapshot", async () => {
    const owningProvider = createLocalSandboxProvider({ baseDir });
    const flaky = createManagedSandbox({
      provider: providerFailingDestroy(owningProvider, 1),
      artifacts,
      rootDir: path.join(managedRoot, "hibernate-cleanup")
    });
    await flaky.allocate({ id: "cleanup", spec: { files: { "state.txt": "safe" } } });

    await expect(flaky.hibernate("cleanup")).rejects.toMatchObject({ code: "cleanup_failed" });
    expect(flaky.get("cleanup")).toMatchObject({ state: "hibernated", cleanupError: "injected provider cleanup refusal" });
    expect(flaky.get("cleanup")?.pendingCleanup).toBeDefined();
    await expect(flaky.resume("cleanup")).rejects.toMatchObject({ code: "cleanup_pending" });

    const cleaned = await flaky.hibernate("cleanup");
    expect(cleaned.state).toBe("hibernated");
    expect(cleaned.pendingCleanup).toBeUndefined();
    expect(cleaned.hibernateCount).toBe(1);
    const resumed = await flaky.resume("cleanup");
    expect(readFileSync(path.join(resumed.workspace!.rootDir, "state.txt"), "utf8")).toBe("safe");
  });

  it("recovers a persisted hibernated cleanup tombstone after restart without reactivating it", async () => {
    const stateRoot = path.join(managedRoot, "hibernate-crash-recovery");
    const owningProvider = createLocalSandboxProvider({ baseDir });
    const crashing = createManagedSandbox({
      provider: providerFailingDestroy(owningProvider, 1),
      artifacts,
      rootDir: stateRoot
    });
    const active = await crashing.allocate({ id: "parked", spec: { files: { "state.txt": "parked" } } });
    const marker = localOwnershipMarker(active.workspace!);

    await expect(crashing.hibernate("parked")).rejects.toMatchObject({ code: "cleanup_failed" });
    expect(crashing.get("parked")).toMatchObject({ state: "hibernated", pendingCleanup: { id: active.workspace!.id } });
    expect(existsSync(active.workspace!.rootDir)).toBe(true);
    expect(existsSync(marker)).toBe(true);

    const rebooted = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts,
      rootDir: stateRoot
    });
    await expect(rebooted.resume("parked")).rejects.toMatchObject({ code: "cleanup_pending" });
    const cleaned = await rebooted.hibernate("parked", { approvedBaseDir: baseDir });
    expect(cleaned.state).toBe("hibernated");
    expect(cleaned.pendingCleanup).toBeUndefined();
    expect(cleaned.workspace).toBeUndefined();
    expect(existsSync(active.workspace!.rootDir)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    await expect(
      rebooted.exec("parked", { command: NODE, args: ["-e", "process.exit(0)"] })
    ).rejects.toMatchObject({ code: "not_active" });
  });

  it("keeps service metering open until failed hibernate cleanup is confirmed", async () => {
    let epochMs = 1_000;
    const owningProvider = createLocalSandboxProvider({ baseDir });
    const flaky = createManagedSandbox({
      provider: providerFailingDestroy(owningProvider, 1),
      artifacts,
      rootDir: path.join(managedRoot, "service-cleanup"),
      nowMs: () => epochMs
    });
    await flaky.allocate({ id: "service-cleanup" });
    const port = await freePort();
    const server = inlineHttpServer(port, "STILL_RUNNING");
    const service = await flaky.startService("service-cleanup", {
      id: "web",
      command: server.command,
      argv: server.argv,
      ports: [{ containerPort: port, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 8_000
    });

    epochMs = 1_500;
    await expect(flaky.hibernate("service-cleanup")).rejects.toMatchObject({ code: "cleanup_failed" });
    expect((await flaky.listServices("service-cleanup"))[0]?.intentStatus).toBe("running");
    expect(flaky.report("service-cleanup")).toMatchObject({ serviceCount: 0, serviceWallMs: 0 });
    expect(await httpGetBody(service.ports[0]!.url!)).toBe("STILL_RUNNING");

    epochMs = 2_500;
    await flaky.hibernate("service-cleanup");
    expect((await flaky.listServices("service-cleanup"))[0]?.intentStatus).toBe("suspended");
    expect(flaky.report("service-cleanup")).toMatchObject({ serviceCount: 1, serviceWallMs: 1_500 });
  });

  it("recovers a destroyed cleanup tombstone after restart when the root and proof still exist", async () => {
    const owningProvider = createLocalSandboxProvider({ baseDir });
    const stateRoot = path.join(managedRoot, "destroy-cleanup");
    const flaky = createManagedSandbox({
      provider: providerFailingDestroy(owningProvider, 1),
      artifacts,
      rootDir: stateRoot
    });
    const active = await flaky.allocate({ id: "doomed" });
    const marker = localOwnershipMarker(active.workspace!);

    await expect(flaky.destroy("doomed")).rejects.toMatchObject({ code: "cleanup_failed" });
    expect(flaky.get("doomed")?.state).toBe("destroyed");
    expect(flaky.get("doomed")?.pendingCleanup).toBeDefined();
    await expect(flaky.exec("doomed", { command: NODE, args: ["-e", "process.exit(0)"] })).rejects.toMatchObject({
      code: "not_active"
    });
    expect(existsSync(active.workspace!.rootDir)).toBe(true);
    expect(existsSync(marker)).toBe(true);

    const rebooted = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts,
      rootDir: stateRoot
    });
    const retried = await rebooted.destroy("doomed", { approvedBaseDir: baseDir });
    expect(retried.state).toBe("destroyed");
    expect(retried.pendingCleanup).toBeUndefined();
    expect(existsSync(active.workspace!.rootDir)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("finishes cleanup after a crash removed the root but left the provider proof", async () => {
    const stateRoot = path.join(managedRoot, "root-removed-crash");
    const owningProvider = createLocalSandboxProvider({ baseDir });
    const crashing = createManagedSandbox({
      provider: providerCrashingAfterRootRemoval(owningProvider),
      artifacts,
      rootDir: stateRoot
    });
    const active = await crashing.allocate({ id: "root-gone" });
    const marker = localOwnershipMarker(active.workspace!);

    await expect(crashing.destroy("root-gone")).rejects.toMatchObject({ code: "cleanup_failed" });
    expect(crashing.get("root-gone")).toMatchObject({ state: "destroyed", pendingCleanup: { id: active.workspace!.id } });
    expect(existsSync(active.workspace!.rootDir)).toBe(false);
    expect(existsSync(marker)).toBe(true);

    const rebooted = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts,
      rootDir: stateRoot
    });
    const cleaned = await rebooted.destroy("root-gone", { approvedBaseDir: baseDir });
    expect(cleaned.state).toBe("destroyed");
    expect(cleaned.pendingCleanup).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });

  it("treats missing root and proof as an idempotent cleanup retry after acknowledgement loss", async () => {
    const stateRoot = path.join(managedRoot, "marker-removed-crash");
    const owningProvider = createLocalSandboxProvider({ baseDir });
    const crashing = createManagedSandbox({
      provider: providerLosingCleanupAcknowledgement(owningProvider),
      artifacts,
      rootDir: stateRoot
    });
    const active = await crashing.allocate({ id: "already-clean" });
    const marker = localOwnershipMarker(active.workspace!);

    await expect(crashing.destroy("already-clean")).rejects.toMatchObject({ code: "cleanup_failed" });
    expect(crashing.get("already-clean")).toMatchObject({
      state: "destroyed",
      pendingCleanup: { id: active.workspace!.id }
    });
    expect(existsSync(active.workspace!.rootDir)).toBe(false);
    expect(existsSync(marker)).toBe(false);

    const rebooted = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts,
      rootDir: stateRoot
    });
    const cleaned = await rebooted.destroy("already-clean", { approvedBaseDir: baseDir });
    expect(cleaned.state).toBe("destroyed");
    expect(cleaned.pendingCleanup).toBeUndefined();
  });

  it("keeps a pre-token cleanup tombstone pending for explicit operator cleanup", async () => {
    const stateRoot = path.join(managedRoot, "legacy-cleanup");
    const owningProvider = createLocalSandboxProvider({ baseDir });
    const crashing = createManagedSandbox({
      provider: providerFailingDestroy(owningProvider, 1),
      artifacts,
      rootDir: stateRoot
    });
    const active = await crashing.allocate({ id: "legacy-cleanup" });
    await expect(crashing.destroy("legacy-cleanup")).rejects.toMatchObject({ code: "cleanup_failed" });
    const pending = crashing.get("legacy-cleanup")!;
    const legacyWorkspace = { ...pending.pendingCleanup } as { -readonly [K in keyof SandboxWorkspace]?: SandboxWorkspace[K] };
    delete legacyWorkspace.recoveryToken;
    appendFileSync(
      path.join(stateRoot, "registry.jsonl"),
      `${JSON.stringify({ ...pending, pendingCleanup: legacyWorkspace })}\n`
    );

    const rebooted = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts,
      rootDir: stateRoot
    });
    await expect(
      rebooted.destroy("legacy-cleanup", { approvedBaseDir: baseDir })
    ).rejects.toMatchObject({ code: "cleanup_failed" });
    expect(rebooted.get("legacy-cleanup")).toMatchObject({ state: "destroyed", pendingCleanup: legacyWorkspace });
    expect(existsSync(active.workspace!.rootDir)).toBe(true);
    expect(existsSync(localOwnershipMarker(active.workspace!))).toBe(true);
  });

  it("serializes explicit hibernate behind an exec and snapshots the completed write", async () => {
    await managed.allocate({ id: "exec-race" });
    const exec = managed.exec("exec-race", {
      command: NODE,
      args: ["-e", "setTimeout(() => require('fs').writeFileSync('done.txt', 'yes'), 150)"]
    });
    const hibernate = managed.hibernate("exec-race");
    await Promise.all([exec, hibernate]);
    expect(managed.get("exec-race")?.state).toBe("hibernated");

    const resumed = await managed.resume("exec-race");
    expect(readFileSync(path.join(resumed.workspace!.rootDir, "done.txt"), "utf8")).toBe("yes");
  });

  it("rechecks activity after a slow idle snapshot and refuses a stale hibernate decision", async () => {
    let epoch = Date.parse("2026-07-10T00:00:00.000Z");
    let captureStarted!: () => void;
    let releaseCapture!: () => void;
    const started = new Promise<void>((resolve) => { captureStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseCapture = resolve; });
    const delayedProvider = new Proxy(provider, {
      get(target, prop, receiver) {
        if (prop === "collectArtifacts") {
          return async (...args: Parameters<SandboxProvider["collectArtifacts"]>) => {
            captureStarted();
            await gate;
            return target.collectArtifacts(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    const clocked = createManagedSandbox({
      provider: delayedProvider,
      artifacts,
      rootDir: path.join(managedRoot, "activity-race"),
      nowIso: () => new Date(epoch).toISOString()
    });
    await clocked.allocate({ id: "activity-race", spec: { files: { "f.txt": "F" } } });

    const sweep = clocked.sweepIdle({ idleAfterMs: 5 * 60_000, now: "2026-07-10T00:10:00.000Z" });
    await started;
    epoch += 9 * 60_000;
    clocked.touch("activity-race");
    releaseCapture();

    const report = await sweep;
    expect(report.hibernated).toEqual([]);
    expect(report.skipped).toEqual([{ id: "activity-race", reason: "activity_changed" }]);
    expect(clocked.get("activity-race")?.state).toBe("active");
  });

  it("rejects malformed provider usage evidence without corrupting the durable meter", async () => {
    const malformed = new Proxy(provider, {
      get(target, prop, receiver) {
        if (prop === "exec") {
          return async (...args: Parameters<SandboxProvider["exec"]>) => {
            const result = await target.exec(...args);
            return { ...result, evidence: { ...result.evidence, metadata: { stdoutBytes: -10, stderrBytes: 0 } } };
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    const guarded = createManagedSandbox({ provider: malformed, artifacts, rootDir: path.join(managedRoot, "bad-provider") });
    await guarded.allocate({ id: "bad-evidence" });

    await expect(guarded.exec("bad-evidence", { command: NODE, args: ["-e", "process.stdout.write('ran')"] })).rejects.toMatchObject({
      code: "provider_invalid"
    });
    expect(guarded.report("bad-evidence")).toMatchObject({ execCount: 0, wallMs: 0, outputBytes: 0 });
  });

  it("refuses malformed provider service records and cleans up before persisting intent", async () => {
    let cleanupCalls = 0;
    const malformed = new Proxy(provider, {
      get(target, prop, receiver) {
        if (prop === "startService") {
          return async (workspace: SandboxWorkspace, input: StartServiceInput): Promise<ServiceRecord> => ({
            id: input.id,
            workspaceId: `${workspace.id}-wrong`,
            status: "running",
            providerKind: target.kind,
            ports: [{ containerPort: input.ports[0]!.containerPort, protocol: "tcp", hostPort: 40_001, host: "127.0.0.1" }],
            startedAt: new Date().toISOString()
          });
        }
        if (prop === "stopService") {
          return async (workspace: SandboxWorkspace, serviceId: string): Promise<ServiceRecord> => {
            cleanupCalls += 1;
            return {
              id: serviceId,
              workspaceId: workspace.id,
              status: "killed",
              providerKind: target.kind,
              ports: [],
              startedAt: new Date().toISOString(),
              stoppedAt: new Date().toISOString()
            };
          };
        }
        if (prop === "listServices") {
          return async (): Promise<readonly ServiceRecord[]> => [];
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    const guarded = createManagedSandbox({ provider: malformed, artifacts, rootDir: path.join(managedRoot, "bad-service") });
    await guarded.allocate({ id: "bad-service" });

    await expect(
      guarded.startService("bad-service", {
        id: "svc",
        command: NODE,
        argv: ["-e", "setInterval(() => {}, 1000)"],
        ports: [{ containerPort: 40_001 }]
      })
    ).rejects.toMatchObject({ code: "provider_invalid" });
    expect(cleanupCalls).toBe(1);
    expect(await guarded.listServices("bad-service")).toEqual([]);
  });

  it("keeps a sandbox active when provider snapshot refs are not durably readable", async () => {
    const malformed = new Proxy(provider, {
      get(target, prop, receiver) {
        if (prop === "collectArtifacts") {
          return async (...args: Parameters<SandboxProvider["collectArtifacts"]>) => {
            const refs = await target.collectArtifacts(...args);
            return refs.map((ref) => ({ ...ref, id: `sha256-${"0".repeat(64)}`, sha256: "0".repeat(64) }));
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    const guarded = createManagedSandbox({ provider: malformed, artifacts, rootDir: path.join(managedRoot, "bad-snapshot") });
    await guarded.allocate({ id: "bad-snapshot", spec: { files: { "state.txt": "still-live" } } });

    await expect(guarded.hibernate("bad-snapshot")).rejects.toMatchObject({ code: "snapshot_corrupt" });
    expect(guarded.get("bad-snapshot")?.state).toBe("active");
    const result = await guarded.exec("bad-snapshot", {
      command: NODE,
      args: ["-e", "process.stdout.write(require('fs').readFileSync('state.txt', 'utf8'))"]
    });
    expect(result.stdout).toBe("still-live");
  });

  it("isolates colliding tenant identities in one SQLite state database across restart", async () => {
    const sqlitePath = path.join(managedRoot, "tenant-state.sqlite");
    for (const [tenantId, content] of [["sqlite-a", "A"], ["sqlite-b", "B"]] as const) {
      const scoped = createManagedSandbox({
        provider,
        artifacts,
        tenantId,
        stateStore: createManagedSandboxSqliteStateStore({ databasePath: sqlitePath, tenantId })
      });
      await scoped.allocate({ id: "shared", spec: { files: { "tenant.txt": content } } });
      await scoped.exec("shared", { command: NODE, args: ["-e", `process.stdout.write('${content}')`] });
      await scoped.hibernate("shared");
      scoped.close?.();
    }

    for (const [tenantId, content] of [["sqlite-a", "A"], ["sqlite-b", "B"]] as const) {
      const scoped = createManagedSandbox({
        provider: createLocalSandboxProvider({ baseDir }),
        artifacts: createArtifactFs({ root: artifactRoot }),
        tenantId,
        stateStore: createManagedSandboxSqliteStateStore({ databasePath: sqlitePath, tenantId })
      });
      expect(scoped.list()).toHaveLength(1);
      expect(scoped.get("shared")?.tenantId).toBe(tenantId);
      expect(scoped.report("shared")).toMatchObject({ execCount: 1, outputBytes: 1 });
      const resumed = await scoped.resume("shared");
      expect(readFileSync(path.join(resumed.workspace!.rootDir, "tenant.txt"), "utf8")).toBe(content);
      scoped.close?.();
    }
  });

  it("defers SQLite close until an accepted exec has durably metered", async () => {
    let execStarted!: () => void;
    let releaseExec!: () => void;
    const started = new Promise<void>((resolve) => { execStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseExec = resolve; });
    const delayed = new Proxy(provider, {
      get(target, prop, receiver) {
        if (prop === "exec") {
          return async (...args: Parameters<SandboxProvider["exec"]>) => {
            execStarted();
            await gate;
            return target.exec(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    const sqlitePath = path.join(managedRoot, "close-race.sqlite");
    const guarded = createManagedSandbox({
      provider: delayed,
      artifacts,
      stateStore: createManagedSandboxSqliteStateStore({ databasePath: sqlitePath })
    });
    await guarded.allocate({ id: "close-race" });

    const execution = guarded.exec("close-race", { command: NODE, args: ["-e", "process.stdout.write('metered')"] });
    await started;
    guarded.close?.();
    expect(() => guarded.get("close-race")).toThrowError(expect.objectContaining({ code: "runtime_closed" }));
    releaseExec();
    expect((await execution).stdout).toBe("metered");

    const rebooted = createManagedSandbox({
      provider: createLocalSandboxProvider({ baseDir }),
      artifacts,
      stateStore: createManagedSandboxSqliteStateStore({ databasePath: sqlitePath })
    });
    expect(rebooted.report("close-race")).toMatchObject({ execCount: 1, outputBytes: 7 });
    rebooted.close?.();
  });

  it("fails closed on corrupt JSONL state and folds idempotent service meter events once", async () => {
    const meterRoot = path.join(managedRoot, "meter-integrity");
    const meterStore = createManagedSandboxMeterStore({ rootDir: meterRoot, tenantId: "tenant-meter" });
    const delta = {
      tenantId: "tenant-meter",
      id: "metered",
      eventId: "service-period-1",
      kind: "service" as const,
      wallMs: 0,
      outputBytes: 0,
      serviceWallMs: 125,
      at: "2026-07-10T00:00:00.000Z"
    };
    meterStore.accrue(delta);
    meterStore.accrue(delta);
    expect(meterStore.report("metered")).toMatchObject({ serviceCount: 1, serviceWallMs: 125 });
    expect(() => meterStore.accrue({ ...delta, eventId: "bad", serviceWallMs: -1 })).toThrow(ManagedSandboxError);
    const reloadedMeter = createManagedSandboxMeterStore({ rootDir: meterRoot, tenantId: "tenant-meter" });
    expect(reloadedMeter.report("metered")).toMatchObject({ serviceCount: 1, serviceWallMs: 125 });

    await managed.allocate({ id: "valid-before-corruption" });
    appendFileSync(path.join(managedRoot, "registry.jsonl"), `${JSON.stringify({ protocol: "bad", id: "poison", state: "active" })}\n`);
    expect(() => restart()).toThrowError(expect.objectContaining({ code: "corrupt_state" }));
  });
});

const MANAGED_DOCKER_BIN = process.env.OMEGA_TEST_DOCKER_BIN ?? "docker";
const MANAGED_DOCKER_IMAGE = process.env.OMEGA_TEST_DOCKER_IMAGE ?? "alpine:latest";
// Docker with user-namespace remapping or in rootless mode maps the container's user ids to other host ids, so a
// container started with the caller's --user cannot read the caller's workspace there (docs: Known issues, Sandbox).
async function dockerUserIdRemapping(binaryPath: string): Promise<string | undefined> {
  const { execFile } = await import("node:child_process");
  const options = await new Promise<string>((resolve) => {
    execFile(binaryPath, ["info", "--format", "{{json .SecurityOptions}}"], { timeout: 25_000 }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });
  if (/name=userns/.test(options)) return "user-namespace remapping";
  if (/name=rootless/.test(options)) return "rootless mode";
  return undefined;
}
const MANAGED_DELETION_BASE = process.env.OMEGA_TEST_CONTAINER_DELETION_BASE;
const MANAGED_DELETION_MARKER = process.env.OMEGA_TEST_CONTAINER_DELETION_MARKER;
const MANAGED_DELETION_UID = Number(process.env.OMEGA_TEST_CONTAINER_DELETION_UID);
const HAS_MANAGED_CONTAINER_CAPABILITY =
  process.platform === "linux" && Number.isSafeInteger(MANAGED_DELETION_UID) && MANAGED_DELETION_UID > 0 &&
  process.getuid?.() === MANAGED_DELETION_UID && process.geteuid?.() === MANAGED_DELETION_UID &&
  typeof MANAGED_DELETION_BASE === "string" && typeof MANAGED_DELETION_MARKER === "string";

describe.skipIf(process.platform === "win32")("managed container portable default lifecycle", () => {
  it("creates, restart-adopts, and cleans a real Colima/Docker workspace through the public default", async (context) => {
    const probe = await isContainerRuntimeAvailable({
      binaryPath: MANAGED_DOCKER_BIN,
      image: MANAGED_DOCKER_IMAGE,
      timeoutMs: 25_000
    });
    if (!probe.available) {
      context.skip(`container runtime unavailable: ${probe.reason}`);
      return;
    }
    const remapping = await dockerUserIdRemapping(MANAGED_DOCKER_BIN);
    if (remapping !== undefined) {
      context.skip(`not run: this Docker uses ${remapping}, where a container started with your user id cannot read its workspace (a known issue)`);
      return;
    }
    const artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-managed-container-portable-artifacts-"));
    const managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-managed-container-portable-state-"));
    // The public default base is os.homedir()/.omega/container-sandboxes (defaultBaseDir in
    // harness-os/sandbox-docker/provider.ts), and the home-write guard (vitest.home-guard.ts) refuses writes under
    // the HOME this test process started with. So the case runs under a fresh temporary HOME, with OMEGA_HOME and
    // OMEGA_BRAIN_DIR inside it, and restores all three after. os.homedir() reads $HOME on POSIX (asserted below).
    // The temporary HOME is canonical because the portable base must be (no /var -> /private/var on macOS).
    // Known limit: Colima shares only the original home into its VM and the docker CLI finds its context under
    // $HOME/.docker, so on macOS with Colima this case needs a shared temporary HOME.
    const savedEnv = {
      HOME: process.env.HOME,
      OMEGA_HOME: process.env.OMEGA_HOME,
      OMEGA_BRAIN_DIR: process.env.OMEGA_BRAIN_DIR
    };
    const tempHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-managed-container-portable-home-")));
    const providerConfig = {
      binaryPath: MANAGED_DOCKER_BIN,
      image: MANAGED_DOCKER_IMAGE
    };
    try {
      process.env.HOME = tempHome;
      process.env.OMEGA_HOME = path.join(tempHome, ".omega");
      process.env.OMEGA_BRAIN_DIR = path.join(tempHome, ".omega", "brain");
      expect(os.homedir()).toBe(tempHome);
      const approvedBaseDir = path.join(os.homedir(), ".omega", "container-sandboxes");
      const artifacts = createArtifactFs({ root: artifactRoot });
      const first = createManagedSandbox({
        provider: createContainerSandboxProvider(providerConfig),
        artifacts,
        rootDir: managedRoot
      });
      const allocated = await first.allocate({
        id: "container-portable-restart",
        spec: { files: { "state.txt": "before-restart" } }
      });
      expect((await first.exec("container-portable-restart", {
        command: "sh",
        args: ["-c", "cat state.txt"]
      })).stdout).toBe("before-restart");

      const rebooted = createManagedSandbox({
        provider: createContainerSandboxProvider(providerConfig),
        artifacts: createArtifactFs({ root: artifactRoot }),
        rootDir: managedRoot
      });
      const recovered = await rebooted.recover("container-portable-restart", { approvedBaseDir });
      expect(recovered.state).toBe("active");
      expect(recovered.workspace?.providerId).not.toBe(allocated.workspace?.providerId);
      expect(recovered.workspace?.recoveryToken).not.toBe(allocated.workspace?.recoveryToken);
      expect((await rebooted.exec("container-portable-restart", {
        command: "sh",
        args: ["-c", "printf after-restart >> state.txt; cat state.txt"]
      })).stdout).toBe("before-restartafter-restart");

      const destroyed = await rebooted.destroy("container-portable-restart", { approvedBaseDir });
      expect(destroyed.state).toBe("destroyed");
      expect(destroyed.pendingCleanup).toBeUndefined();
      expect(existsSync(allocated.workspace!.rootDir)).toBe(false);
      const baseInfo = lstatSync(approvedBaseDir);
      expect(baseInfo.mode & 0o7777).toBe(0o700);
      expect(baseInfo.uid).toBe(process.geteuid?.());
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(artifactRoot, { recursive: true, force: true });
      await rm(managedRoot, { recursive: true, force: true });
      await rm(tempHome, { recursive: true, force: true });
    }
  }, 180_000);
});

describe.skipIf(!HAS_MANAGED_CONTAINER_CAPABILITY)("managed container durable lifecycle", () => {
  it("proof-adopts and cleans a real container workspace across a managed process restart", async (context) => {
    const probe = await isContainerRuntimeAvailable({
      binaryPath: MANAGED_DOCKER_BIN,
      image: MANAGED_DOCKER_IMAGE,
      timeoutMs: 25_000
    });
    if (!probe.available) {
      context.skip(`container runtime unavailable: ${probe.reason}`);
      return;
    }
    const artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-managed-container-artifacts-"));
    const managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-managed-container-state-"));
    const containerBase = mkdtempSync(path.join(MANAGED_DELETION_BASE as string, "omega-managed-container-base-"));
    const providerConfig = {
      baseDir: path.resolve(containerBase),
      binaryPath: MANAGED_DOCKER_BIN,
      image: MANAGED_DOCKER_IMAGE,
      workspaceDeletion: {
        mode: "dedicated-uid" as const,
        expectedUid: MANAGED_DELETION_UID,
        deploymentMarkerPath: MANAGED_DELETION_MARKER as string
      }
    };
    try {
      const artifacts = createArtifactFs({ root: artifactRoot });
      const first = createManagedSandbox({
        provider: createContainerSandboxProvider(providerConfig),
        artifacts,
        rootDir: managedRoot
      });
      const allocated = await first.allocate({
        id: "container-restart",
        spec: { files: { "state.txt": "before-restart" } }
      });
      const initial = await first.exec("container-restart", {
        command: "sh",
        args: ["-c", "cat state.txt"]
      });
      expect(initial.stdout).toBe("before-restart");

      const rebooted = createManagedSandbox({
        provider: createContainerSandboxProvider(providerConfig),
        artifacts: createArtifactFs({ root: artifactRoot }),
        rootDir: managedRoot
      });
      expect(rebooted.get("container-restart")).toMatchObject({
        state: "recovery_required",
        pendingCleanup: { id: allocated.workspace!.id }
      });
      const recovered = await rebooted.recover("container-restart", {
        approvedBaseDir: providerConfig.baseDir
      });
      expect(recovered.state).toBe("active");
      expect(recovered.workspace?.providerId).not.toBe(allocated.workspace?.providerId);
      const after = await rebooted.exec("container-restart", {
        command: "sh",
        args: ["-c", "printf after-restart >> state.txt; cat state.txt"]
      });
      expect(after.stdout).toBe("before-restartafter-restart");

      const destroyed = await rebooted.destroy("container-restart", {
        approvedBaseDir: providerConfig.baseDir
      });
      expect(destroyed.state).toBe("destroyed");
      expect(destroyed.pendingCleanup).toBeUndefined();
      expect(existsSync(allocated.workspace!.rootDir)).toBe(false);
    } finally {
      await rm(artifactRoot, { recursive: true, force: true });
      await rm(managedRoot, { recursive: true, force: true });
      await rm(containerBase, { recursive: true, force: true });
    }
  }, 180_000);
});
