import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import * as records from "./local-record.js";

// Synthetic Docker runner and a local /health stand-in: no daemon, no network beyond 127.0.0.1.
const NAME = "restart-fixture", PREFIX = records.DEFAULT_RESOURCE_PREFIX, ID = "f".repeat(64);
const NAMES = records.localNames(PREFIX, NAME);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string, server: Server, healthStatus: number, port: number;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-restart-")));
  healthStatus = 200;
  server = createServer((_request, response) => {
    response.writeHead(healthStatus, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok", deployment: { revision: 2 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

function record(extra: Record<string, unknown> = {}, drainTimeoutS?: number): void {
  records.writeLocalRecord(root, { schema: records.LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port, volume: NAMES.volume, studio: false,
    current: 2, revisions: [1, 2].map((revision) => ({ revision, image: NAMES.image(revision), container: NAMES.container(revision),
      createdAt: "2026-11-01T00:00:00Z", status: revision === 2 ? "live" as const : "replaced" as const, bundleSha256: String(revision).repeat(64),
      contentSha256: "c".repeat(64), ...(revision === 2 && drainTimeoutS !== undefined ? { drainTimeoutS } : {}) })), } as records.LocalDeploymentRecord);
  // Fields the writer fences (managed, pending cutover) are put in the file as an older deployer or a crash left them.
  if (Object.keys(extra).length > 0) {
    const file = path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...extra }));
  }
}

function fakeDocker(options: { owner?: string; missing?: boolean } = {}) {
  const calls: string[][] = [];
  const owner = options.owner ?? createHash("sha256").update(root).digest("hex");
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "restart") return { ...OK, stdout: ID };
    if (options.missing === true) return { code: 1, stdout: "", stderr: "Error: No such container" };
    if (args.includes("{{.State.Running}} {{.RestartCount}}") || args.includes("{{.State.Running}}")) return { ...OK, stdout: "true 0" };
    return { ...OK, stdout: JSON.stringify({ id: ID, labels: { [records.LABELS.owner]: owner, [records.LABELS.name]: NAME, [records.LABELS.prefix]: PREFIX } }) };
  };
  return { docker, calls };
}
const load = async () => (await import("./local-docker-restart.js")).restartLocalDocker;
const restarts = (calls: string[][]) => calls.filter((args) => args[0] === "restart");

describe("restartLocalDocker", () => {
  it("restart restarts the live revision's container by its immutable id with the recorded drain timeout, then waits for /health", async () => {
    record({}, 45);
    const fake = fakeDocker();
    const done = await (await load())({ projectRoot: root, name: NAME, docker: fake.docker, healthTimeoutMs: 5000 });
    expect(restarts(fake.calls)).toEqual([["restart", "--time", "45", ID]]);
    expect(done).toMatchObject({ name: NAME, revision: 2, container: ID.slice(0, 12), url: `http://127.0.0.1:${port}`, drainTimeoutS: 45 });
    // The same container and revision: no new image, no removal, no new run, and the record is unchanged.
    expect(fake.calls.some((args) => ["run", "rm", "build", "create"].includes(args[0]!))).toBe(false);
    expect(records.readLocalRecord(root, NAME)?.current).toBe(2);
  });

  it("restart uses the default 30 s stop window when the revision records none", async () => {
    record();
    const fake = fakeDocker();
    await (await load())({ projectRoot: root, name: NAME, docker: fake.docker, healthTimeoutMs: 5000 });
    expect(restarts(fake.calls)).toEqual([["restart", "--time", "30", ID]]);
  });

  it("restart with no record answers undefined and runs no docker command", async () => {
    const fake = fakeDocker();
    expect(await (await load())({ projectRoot: root, name: NAME, docker: fake.docker })).toBeUndefined();
    expect(fake.calls).toEqual([]);
  });

  // Replaced (M4b): this test pinned "restart refuses a managed deployment". A managed restart is now a second bootstrap
  // (local-docker-restart-managed.test.ts); here a managed deployment that is stopped still refuses and never `docker restart`s.
  it("restart of a managed deployment that is stopped refuses before docker restarts anything", async () => {
    record({ managed: { containerId: ID, controlUrl: "http://127.0.0.1:1", receipt: {} as never }, stopped: { at: "2026-01-01T00:00:00Z", cancelInFlight: false } });
    const fake = fakeDocker();
    await expect((await load())({ projectRoot: root, name: NAME, docker: fake.docker })).rejects.toThrow(/stopped/i);
    expect(restarts(fake.calls)).toEqual([]);
  });

  it("restart refuses a deployment whose cutover is pending", async () => {
    record({ pendingCutover: { phase: "reserved" } as never });
    const fake = fakeDocker();
    await expect((await load())({ projectRoot: root, name: NAME, docker: fake.docker })).rejects.toThrow(/cutover|pending/i);
    expect(restarts(fake.calls)).toEqual([]);
  });

  it("restart refuses a container this deployment does not own, or one that is gone, before restarting", async () => {
    record();
    for (const fake of [fakeDocker({ owner: "0".repeat(64) }), fakeDocker({ missing: true })]) {
      await expect((await load())({ projectRoot: root, name: NAME, docker: fake.docker })).rejects.toThrow(/no container|does not own|not name/i);
      expect(restarts(fake.calls)).toEqual([]);
    }
  });

  it("restart fails when /health does not answer 200 in time, and says so", async () => {
    record();
    healthStatus = 503;
    const fake = fakeDocker();
    await expect((await load())({ projectRoot: root, name: NAME, docker: fake.docker, healthTimeoutMs: 600 })).rejects.toThrow(/healthy/i);
    expect(restarts(fake.calls)).toHaveLength(1);
  });
});
