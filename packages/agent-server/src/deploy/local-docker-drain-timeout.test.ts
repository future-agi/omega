// --drain-timeout for local Docker: the deployment's own stop grace (Compose stop_grace_period / Fly kill_timeout).
// Scripted Docker and HTTP only (the stateful double of local-docker-redeploy-port.test.ts); health polling is one
// deterministic probe, while the deploy orchestration and the record persistence are real.
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, LocalDeployError, localNames, readLocalRecord } from "./local-record.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const PORT = 18090;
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
  temporary = await mkdtemp(path.join(tmpdir(), "omega-drain-timeout-"));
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
const deploy = (extra: Partial<LocalDockerDeployOptions> = {}) =>
  deployLocalDocker({ projectPath: root, docker: fake.docker, healthTimeoutMs: 1, port: PORT, ...extra });
const runOf = (revision: number) => fake.calls.find((args) => args[0] === "run" && args.includes("--detach") && args.includes(NAMES.container(revision)))!;
const optionOf = (args: readonly string[], name: string) => args[args.indexOf(name) + 1];
/** What the run asks the image's `omega` entrypoint to do: the arguments after the image (none: the image's own CMD). */
const commandOf = (args: readonly string[]) => args.slice(args.findIndex((arg) => arg.startsWith(`${NAMES.repository}:`)) + 1);
const stops = () => fake.calls.filter((args) => args[0] === "stop");

describe("omega deploy --local-docker --drain-timeout", () => {
  it("--drain-timeout sets the container stop timeout and every docker stop --time for that deployment", async () => {
    await deploy({ drainTimeoutS: 45 });
    expect(optionOf(runOf(1), "--stop-timeout")).toBe("45");
    await deploy({ drainTimeoutS: 45 });
    expect(optionOf(runOf(2), "--stop-timeout")).toBe("45");
    // The replaced revision drains for the deployment's own window, never the fixed 30 s.
    expect(stops()).toEqual([["stop", "--time", "45", NAMES.container(1)]]);
  });

  it("the drain timeout is persisted and used by a later stop and redeploy", async () => {
    await deploy({ drainTimeoutS: 90 });
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, revisions: [{ revision: 1, drainTimeoutS: 90 }] });
    // A later redeploy without the flag keeps the deployment's value, for the old revision's stop and the new container.
    await deploy();
    expect(stops()).toEqual([["stop", "--time", "90", NAMES.container(1)]]);
    expect(optionOf(runOf(2), "--stop-timeout")).toBe("90");
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 2, revisions: [{ revision: 1 }, { revision: 2, drainTimeoutS: 90 }] });
    // A new value replaces it; the revision it replaces still drains for the window it was started with.
    await deploy({ drainTimeoutS: 12 });
    expect(stops().at(-1)).toEqual(["stop", "--time", "90", NAMES.container(2)]);
    expect(optionOf(runOf(3), "--stop-timeout")).toBe("12");
    expect(readLocalRecord(root, NAME)!.revisions.at(-1)).toMatchObject({ revision: 3, drainTimeoutS: 12 });
  });

  it("a revision that never went live does not change the deployment's drain timeout", async () => {
    await deploy({ drainTimeoutS: 40 });
    fake.fail(2);
    await expect(deploy({ drainTimeoutS: 5 })).rejects.toThrow("Revision 1 is serving again.");
    await deploy();
    expect(optionOf(runOf(3), "--stop-timeout")).toBe("40");
    expect(stops().at(-1)).toEqual(["stop", "--time", "40", NAMES.container(1)]);
  });

  it("a keep-data teardown leaves a failed revision failed, so its drain timeout never becomes the deployment's", async () => {
    await deploy({ drainTimeoutS: 40 });
    fake.fail(2);
    await expect(deploy({ drainTimeoutS: 5 })).rejects.toThrow("Revision 1 is serving again.");
    await teardownLocalDocker({ projectRoot: root, name: NAME, docker: fake.docker, keepData: true });
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: null, revisions: [{ revision: 1, status: "replaced" }, { revision: 2, status: "failed" }] });
    await deploy();
    expect(optionOf(runOf(3), "--stop-timeout")).toBe("40");
  });

  it("the serve drain window is set below the stop timeout", async () => {
    for (const [index, seconds] of [45, 3, 3600].entries()) {
      await deploy({ drainTimeoutS: seconds });
      const command = commandOf(runOf(index + 1));
      expect(command.slice(0, 1)).toEqual(["serve"]);
      const grace = Number(optionOf(command, "--grace-ms"));
      expect(Number.isInteger(grace) && grace > 0).toBe(true);
      expect(grace).toBeLessThan(seconds * 1000);
      // Margin: a third of the window, at most 10 s (30 s keeps today's 20 s serve grace); omega serve takes at most 600 s.
      expect(grace).toBe(Math.min(600_000, seconds * 1000 - Math.min(10_000, Math.floor(seconds * 1000 / 3))));
    }
  });

  it("an out-of-range --drain-timeout is refused before docker runs", async () => {
    for (const value of [0, -1, 3601, 1.5, Number.NaN, "30" as unknown as number]) {
      await expect(deploy({ drainTimeoutS: value })).rejects.toThrow(LocalDeployError);
      await expect(deploy({ drainTimeoutS: value })).rejects.toThrow("--drain-timeout must be a whole number of seconds from 1 to 3600");
    }
    expect(fake.calls).toEqual([]);
    expect(readLocalRecord(root, NAME)).toBeUndefined();
    await expect(deployLocalDocker({ projectPath: root, docker: fake.docker, name: NAME, drainTimeoutS: 20,
      imageUri: `acme/app@sha256:${"a".repeat(64)}` })).rejects.toThrow("--image-uri cannot use drainTimeoutS");
    expect(fake.calls).toEqual([]);
  });

  it("without the flag, the stop timeout stays 30 s", async () => {
    await deploy();
    expect(optionOf(runOf(1), "--stop-timeout")).toBe("30");
    // The image's own CMD (omega serve with the 20 s grace) is not overridden.
    expect(commandOf(runOf(1))).toEqual([]);
    expect(Object.hasOwn(readLocalRecord(root, NAME)!.revisions[0]!, "drainTimeoutS")).toBe(false);
    await deploy();
    expect(stops()).toEqual([["stop", "--time", "30", NAMES.container(1)]]);
    expect(optionOf(runOf(2), "--stop-timeout")).toBe("30");
    expect(commandOf(runOf(2))).toEqual([]);
  });
});
