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
const NAME = "unmanaged-fixture", PREFIX = records.DEFAULT_RESOURCE_PREFIX, ID = "f".repeat(64);
const NAMES = records.localNames(PREFIX, NAME);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string, server: Server, healthStatus: number, port: number;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-unmanaged-")));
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
    // The labels runArgs gives the live revision's boot (managed=local-docker and its revision too), and no command override.
    return { ...OK, stdout: JSON.stringify({ id: ID, labels: { [records.LABELS.owner]: owner, [records.LABELS.name]: NAME, [records.LABELS.prefix]: PREFIX,
      [records.LABELS.managed]: "local-docker", [records.LABELS.revision]: "2" }, cmd: null }) };
  };
  return { docker, calls };
}
const mod = async () => import("./local-docker.js");
const verbs = (calls: string[][], verb: string) => calls.filter((args) => args[0] === verb);
const options = (docker: DockerRunner) => ({ projectRoot: root, name: NAME, docker, healthTimeoutMs: 800, request: { by: "test" } });

describe("stop/start of an UNMANAGED local deployment", () => {
  it("STOP-START-UNMANAGED: stop runs docker stop with the recorded drain window by immutable id and records stopped; start runs docker start, waits for /health and clears it", async () => {
    record({}, 45);
    const fake = fakeDocker();
    const { stopLocalDocker, resumeLocalDocker } = await mod();
    expect(await stopLocalDocker(options(fake.docker))).toMatchObject({ complete: true });
    expect(verbs(fake.calls, "stop")).toEqual([["stop", "--time", "45", ID]]);
    expect(records.readLocalRecord(root, NAME)?.stopped).toMatchObject({ by: "test" });
    expect(await resumeLocalDocker(options(fake.docker))).toMatchObject({ complete: true });
    expect(verbs(fake.calls, "start")).toEqual([["start", ID]]);
    expect(records.readLocalRecord(root, NAME)?.stopped ?? null).toBeNull();
    expect(fake.calls.some((args) => ["run", "rm", "build", "create"].includes(args[0]!))).toBe(false);
  });

  it("STOP-UNMANAGED-FOREIGN-CONTAINER-REFUSED: a container this deployment does not own, or a missing one, is never stopped or started and the record is unchanged", async () => {
    record();
    const file = path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
    const before = readFileSync(file, "utf8");
    const { stopLocalDocker, resumeLocalDocker } = await mod();
    for (const fake of [fakeDocker({ owner: "0".repeat(64) }), fakeDocker({ missing: true })]) {
      await expect(stopLocalDocker(options(fake.docker))).rejects.toThrow(/no container|does not own|not name|for revision \d+ is missing/i);
      await expect(resumeLocalDocker(options(fake.docker))).rejects.toThrow(/no container|does not own|not name|for revision \d+ is missing/i);
      expect([...verbs(fake.calls, "stop"), ...verbs(fake.calls, "start")]).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe(before);
    }
  });

  it("START-UNMANAGED-HEALTH-FAILS-REPORTS: a start whose /health never answers 200 rejects naming health, and the deployment stays marked stopped", async () => {
    record();
    const fake = fakeDocker();
    const { stopLocalDocker, resumeLocalDocker } = await mod();
    await stopLocalDocker(options(fake.docker));
    healthStatus = 503;
    await expect(resumeLocalDocker(options(fake.docker))).rejects.toThrow(/healthy/i);
    expect(verbs(fake.calls, "start")).toHaveLength(1);
    expect(records.readLocalRecord(root, NAME)?.stopped).toBeTruthy();
  });

  it("a managed deployment keeps the fenced path: an unmanaged-style docker stop is never issued for it", async () => {
    record({ managed: { containerId: ID, controlUrl: "http://127.0.0.1:1", receipt: {} as never } });
    const fake = fakeDocker();
    const { stopLocalDocker } = await mod();
    await expect(stopLocalDocker(options(fake.docker))).rejects.toThrow();
    expect(verbs(fake.calls, "stop")).toEqual([]);
  });
});
