// W5-B03-3: changed-port replacement failure must leave the restored endpoint intact.
// Scripted Docker and HTTP only. Health polling is replaced with one deterministic probe;
// the deploy/rollback orchestration, record persistence and status read path remain real.
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { localDockerStatus } from "./local-docker-ops.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord } from "./local-record.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const OLD_PORT = 18080;
const NEW_PORT = 18081;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
type Labels = Record<string, string>;

function labelsFrom(args: readonly string[]): Labels {
  const labels: Labels = {};
  args.forEach((arg, index) => {
    if (arg !== "--label") return;
    const text = args[index + 1]!;
    const at = text.indexOf("=");
    labels[text.slice(0, at)] = text.slice(at + 1);
  });
  return labels;
}

/** Stateful version of the existing scripted Docker seam, including create-if-absent volumes. */
function fakeDocker(runtimeContract = RUNTIME_CONTRACT) {
  const calls: string[][] = [];
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string }>();
  const volumes = new Map<string, { labels: Labels; runs: string[]; createdAt?: string }>();
  const images = new Set<string>();
  const imageIds = new Map<string, string>();
  let identity = 0;
  const imageId = (tag: string) => {
    if (!imageIds.has(tag)) imageIds.set(tag, `sha256:${String(++identity).padStart(64, "0")}`);
    return imageIds.get(tag)!;
  };
  let failedRevision: number | undefined;
  let failureMode: "health" | "run" = "health";
  let rollbackHealthy = true;
  let portRefusals = 0;
  let portRefusal = "";
  let refusedPort: number | undefined;
  const publishedPort = (args: readonly string[]) => args[0] === "start" ? containers.get(args.at(-1)!)?.port : Number(args[args.indexOf("--publish") + 1]!.split(":")[1]);
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6);
    return labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) {
        return result(JSON.stringify([{ Id: "sha256:runtime", Config: { Labels: {
          [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: runtimeContract
        }, Env: ["NODE_VERSION=22.23.3"] } }]));
      }
      const tag = [...images].find((item) => imageId(item) === args.at(-1) || item === args.at(-1));
      if (tag === undefined) return { code: 1, stdout: "", stderr: "No such image" };
      return result(JSON.stringify({ id: imageId(tag), labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME },
        tags: tag.endsWith(":<none>") ? [] : [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map((image) => format === "{{.Tag}}" ? image.split(":")[1]!
        : format === "{{.ID}}" ? imageId(image) : image).join("\n"));
    }
    if (args[0] === "build") { images.add(args[args.indexOf("--tag") + 1]!); return OK; }
    if (args[0] === "container" && args[1] === "ls") {
      const publish = args.find((arg) => arg.startsWith("publish="));
      if (publish !== undefined) return result([...containers].filter(([, item]) => item.running && item.port === Number(publish.slice(8))).map(([name]) => name).join("\n"));
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const name = args.at(-1)!;
      const item = args[0] === "container" ? containers.get(name) ?? [...containers.values()].find((value) => value.id === name) : volumes.get(name);
      if (item === undefined) return { code: 1, stdout: "", stderr: `No such ${args[0]}: ${name}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id") && "running" in item) {
        item.id ??= String(++identity).padStart(64, "0");
        return result(JSON.stringify({ id: item.id, labels: item.labels }));
      }
      if (format.includes(".CreatedAt") && "runs" in item) {
        item.createdAt ??= `created-${++identity}`;
        return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      }
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      const running = containers.get(name)?.running === true;
      if (format.includes(".State.Status")) return result(running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      // Docker never relabels an existing volume on `volume create`.
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), runs: [] });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    // Docker's own refusal while the host port is taken, for a run or the restart of a stopped revision.
    if (((args[0] === "run" && args.includes("--detach")) || args[0] === "start") && portRefusals > 0 && (refusedPort === undefined || publishedPort(args) === refusedPort)) {
      portRefusals -= 1;
      return { code: 125, stdout: "", stderr: portRefusal };
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const labels = labelsFrom(args);
      const revision = Number(labels[LABELS.revision]);
      if (revision === failedRevision && failureMode === "run") return { code: 1, stdout: "", stderr: "scripted docker run failure" };
      const id = String(++identity).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels, running: revision !== failedRevision, id,
        port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1])
      });
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const item = containers.get(args.at(-1)!);
      if (item !== undefined) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) {
        for (const [name, item] of containers) if (name === ref || item.id === ref) containers.delete(name);
      }
      return OK;
    }
    if (args[0] === "volume" && args[1] === "rm") { for (const name of args.slice(2)) volumes.delete(name); return OK; }
    if (args[0] === "image" && args[1] === "rm") {
      for (const ref of args.slice(2)) {
        for (const tag of images) if (tag === ref || imageId(tag) === ref) images.delete(tag);
      }
      return OK;
    }
    if (args[0] === "image" && args[1] === "prune") return OK;
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return {
    docker: controlExecFake().wrap(docker), calls, containers,
    fail(revision: number, mode: "health" | "run" = "health") { failedRevision = revision; failureMode = mode; },
    unhealthyRollback() { rollbackHealthy = false; },
    refusePort(times: number, stderr: string, port?: number) { portRefusals = times; portRefusal = stderr; refusedPort = port; },
    fetch(url: string) {
      const port = Number(new URL(url).port);
      const live = [...containers.values()].find((item) => item.running && item.port === port);
      if (live === undefined || (!rollbackHealthy && Number(live.labels[LABELS.revision]) === 1)) {
        return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      }
      return new Response(JSON.stringify(url.endsWith("/health")
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: Number(live.labels[LABELS.revision]) } }
        : { entries: [{ id: "greet", status: "ready", loadError: null }] }), { status: 200 });
    }
  };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof fakeDocker>;
beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-redeploy-port-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = fakeDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(async (base, options = {}) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    if (response.status !== 200 || (options.revision !== undefined && body.deployment?.revision !== options.revision)) {
      throw new Error("scripted revision is not healthy at requested endpoint");
    }
    return body;
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = (port?: number, studio?: boolean) => deployLocalDocker({
  projectPath: root, docker: fake.docker, healthTimeoutMs: 1,
  ...(port === undefined ? {} : { port }), ...(studio === undefined ? {} : { studio })
});

describe("local Docker rollback endpoint", () => {
  it.each(["health", "run"] as const)("restores the original endpoint after legacy changed-port %s failure", async (mode) => {
    // Preserve the pre-managed rollback contract; managed activation precedes ordinary health.
    fake = fakeDocker("4");
    await deploy(OLD_PORT, false);
    fake.fail(2, mode);
    vi.mocked(waitForHealth).mockClear();
    await expect(deploy(NEW_PORT, true)).rejects.toThrow("Revision 1 is serving again.");
    expect(waitForHealth).toHaveBeenLastCalledWith(`http://127.0.0.1:${OLD_PORT}`, { revision: 1, timeoutMs: 60_000 });
    const record = readLocalRecord(root, NAME)!;
    expect(record).toMatchObject({ current: 1, port: OLD_PORT, studio: false, volume: NAMES.volume });
    expect(record.revisions.map(({ revision, status }) => ({ revision, status }))).toEqual([
      { revision: 1, status: "live" }, { revision: 2, status: "failed" }
    ]);
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ running: true, port: OLD_PORT });
    expect(fake.containers.has(NAMES.container(2))).toBe(false);
    expect(fake.calls).toContainEqual(["start", NAMES.container(1)]);
    expect(await localDockerStatus({ projectRoot: root, name: NAME, docker: fake.docker })).toMatchObject({
      state: "running", url: `http://127.0.0.1:${OLD_PORT}`,
      health: { status: 200, body: { deployment: { revision: 1 } } }
    });
    // A later deploy without --port/--studio must inherit the restored revision's settings.
    const next = await deploy();
    expect(next).toMatchObject({ revision: 3, port: OLD_PORT, studioUrl: null });
    expect(fake.containers.get(NAMES.container(3))).toMatchObject({ running: true, port: OLD_PORT });
  });

  it("keeps original metadata even when the restarted legacy revision is not healthy yet", async () => {
    fake = fakeDocker("4");
    await deploy(OLD_PORT, false);
    fake.fail(2);
    fake.unhealthyRollback();
    await expect(deploy(NEW_PORT, true)).rejects.toThrow("Revision 1 was started again but is not healthy yet.");
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, port: OLD_PORT, studio: false });
    expect(waitForHealth).toHaveBeenLastCalledWith(`http://127.0.0.1:${OLD_PORT}`, { revision: 1, timeoutMs: 60_000 });
  });

  it("still restores the previous revision when the requested port is unchanged", async () => {
    await deploy(OLD_PORT);
    fake.fail(2);
    await expect(deploy(OLD_PORT)).rejects.toThrow("Revision 1 is serving again.");
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, port: OLD_PORT });
  });

  it("commits the requested endpoint only after a successful replacement", async () => {
    await deploy(OLD_PORT, false);
    const next = await deploy(NEW_PORT, true);
    expect(next).toMatchObject({ revision: 2, port: NEW_PORT, url: `http://127.0.0.1:${NEW_PORT}`, studioUrl: `http://127.0.0.1:${NEW_PORT}/` });
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 2, port: NEW_PORT, studio: true });
    expect(fake.containers.has(NAMES.container(1))).toBe(false);
  });

  it("retries Docker's 'port is already allocated' until the port is free, then serves the next revision on the same URL", async () => {
    await deploy(OLD_PORT);
    fake.refusePort(3, `Bind for 127.0.0.1:${OLD_PORT} failed: port is already allocated`);
    const next = await deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, portReleaseMs: 10_000 });
    expect(next).toMatchObject({ revision: 2, port: OLD_PORT, url: `http://127.0.0.1:${OLD_PORT}` });
    expect(fake.calls.filter((args) => args[0] === "run" && args.includes("--detach") && args.includes(NAMES.container(2)))).toHaveLength(4);
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 2, port: OLD_PORT });
  });

  it("past the bound on 'address already in use': fails closed naming Docker's holder, keeps the URL, records no live revision", async () => {
    await deploy(OLD_PORT);
    fake.refusePort(Number.POSITIVE_INFINITY, `listen tcp4 127.0.0.1:${OLD_PORT}: bind: address already in use`);
    fake.containers.set("other-app", { labels: {}, running: true, port: OLD_PORT });
    const failed = deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, portReleaseMs: 300 });
    await expect(failed).rejects.toThrow(`port ${OLD_PORT} on 127.0.0.1 is still held by container other-app`);
    await expect(failed).rejects.toThrow("Revision 1 could not be restarted");
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: null, port: OLD_PORT });
    expect(fake.containers.has(NAMES.container(2))).toBe(false);
  });

  it("a parallel cutover whose new port stays held fails closed on that port and leaves the old revision serving", async () => {
    await deploy(OLD_PORT, false);
    fake.refusePort(Number.POSITIVE_INFINITY, `Bind for 127.0.0.1:${NEW_PORT} failed: port is already allocated`, NEW_PORT);
    const failed = deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, portReleaseMs: 300, port: NEW_PORT });
    await expect(failed).rejects.toThrow(`port ${NEW_PORT} on 127.0.0.1 is still held by another process`);
    await expect(failed).rejects.toThrow("Revision 1 is serving again.");
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, port: OLD_PORT });
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ running: true, port: OLD_PORT });
  });

  it("records the requested endpoint for a first deployment failure without inventing a rollback", async () => {
    fake.fail(1);
    await expect(deploy(NEW_PORT, false)).rejects.toThrow("Revision 1 of serve-fixture did not become healthy");
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: null, port: NEW_PORT, studio: false, revisions: [{ revision: 1, status: "failed" }] });
    expect(fake.calls.filter((args) => args[0] === "start")).toEqual([]);
    expect(waitForHealth).toHaveBeenCalledTimes(1);
  });
});
