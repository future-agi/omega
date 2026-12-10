// A revision entry is signed (its secretsMac, local-revision-mac.ts) only when its recorded secret names and settings are this invocation's
// own or come from a revision whose own MAC verifies: a rollback (or rotate-token) to an UNPROVEN revision, and a scale or env set from an
// unproven live revision, write the new entry without a MAC, so serving a record-sourced (possibly planted) entry never makes it proven.
// A fresh build deploy is signed as before. Scripted Docker and HTTP only: the stateful double of local-docker-rotate-token.test.ts
// (container env, `docker rename`, the served-token check) plus the image id a container runs; the deploy orchestration and record are real.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { changeLocalDockerEnv, deployLocalDocker, rollbackLocalDocker, scaleLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, readLocalRecord, writeLocalRecord, type LocalRevision } from "./local-record.js";
import { revisionSecretsProven } from "./local-revision-mac.js";
// A namespace import, so a test can replace the next minted token (vi.spyOn) while the rest read the real helpers.
import * as tokens from "../serve/token.js";

const { SERVE_TOKEN_ENV, serveTokenDigest } = tokens;
vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
const PORT = 18211;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
const IMAGE_ENV = ["PATH=/usr/local/bin:/usr/bin:/bin", "NODE_VERSION=22.23.3"];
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
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id?: string; env?: Record<string, string> }>();
  const volumes = new Map<string, { labels: Labels; runs: string[]; createdAt?: string }>();
  const images = new Set<string>();
  // A built image's labels, read from the Dockerfile's LABEL instruction as Docker would.
  const imageLabels = new Map<string, Labels>();
  const imageIds = new Map<string, string>();
  let identity = 0;
  const imageId = (tag: string) => {
    if (!imageIds.has(tag)) imageIds.set(tag, `sha256:${String(++identity).padStart(64, "0")}`);
    return imageIds.get(tag)!;
  };
  let failedRevision: number | undefined;
  let releaseExit = 0;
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
  const docker: DockerRunner = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "rename") {
      const entry = [...containers].find(([name, item]) => name === args[1] || item.id === args[1]);
      if (entry === undefined || containers.has(args[2]!)) return { code: 1, stdout: "", stderr: `Error: cannot rename ${args[1]}` };
      containers.delete(entry[0]);
      containers.set(args[2]!, entry[1]);
      return OK;
    }
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) {
        return result(JSON.stringify([{ Id: "sha256:runtime", Config: { Labels: {
          [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: runtimeContract
        }, Env: ["NODE_VERSION=22.23.3"] } }]));
      }
      const tag = [...images].find((item) => imageId(item) === args.at(-1) || item === args.at(-1));
      if (tag === undefined) return { code: 1, stdout: "", stderr: `Error: No such image: ${args.at(-1)}` };
      if (args.includes("{{json .Config.Labels}}")) return result(JSON.stringify(imageLabels.get(tag) ?? {}));
      if (args.includes("{{json .Config.Env}}")) return result(JSON.stringify(IMAGE_ENV));
      // The image's labels as built (its owner label included), as Docker reports them: a recorded release command re-runs only when the
      // live revision's Docker proof holds (recordedReleaseProvenHere).
      return result(JSON.stringify({ id: imageId(tag), labels: { ...imageLabels.get(tag), [LABELS.prefix]: PREFIX, [LABELS.name]: NAME },
        tags: tag.endsWith(":<none>") ? [] : [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map((image) => format === "{{.Tag}}" ? image.split(":")[1]!
        : format === "{{.ID}}" ? imageId(image) : image).join("\n"));
    }
    if (args[0] === "build") {
      const tag = args[args.indexOf("--tag") + 1]!;
      images.add(tag);
      const line = readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8").split("\n").find((item) => item.startsWith("LABEL ")) ?? "";
      imageLabels.set(tag, Object.fromEntries([...line.matchAll(/([a-z0-9.-]+)=("(?:[^"\\]|\\.)*")/g)].map((match) => [match[1]!, JSON.parse(match[2]!) as string])));
      return OK;
    }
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
      // A container's env as Docker reports it: the image's own ENV, then what docker run was given.
      if (format === "{{json .Config.Env}}" && "running" in item) {
        return result(JSON.stringify([...IMAGE_ENV, ...Object.entries(item.env ?? {}).map(([key, value]) => `${key}=${value}`)]));
      }
      if (format === "{{json .State}}" && "running" in item) {
        return result(JSON.stringify(item.running ? { Running: true, Status: "running", ExitCode: 0, FinishedAt: "0001-01-01T00:00:00Z" }
          : { Running: false, Status: "exited", ExitCode: 0, FinishedAt: "2026-11-20T00:00:00Z" }));
      }
      if (format.includes(".Id") && "running" in item) {
        item.id ??= String(++identity).padStart(64, "0");
        // `.Image` is the id of the image the container runs: its revision's image.
        return result(JSON.stringify({ id: item.id, labels: item.labels, ...(format.includes(".Image") ? { image: imageId(NAMES.image(Number(item.labels[LABELS.revision]))) } : {}) }));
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
      // Only the variables named on argv reach the container, with their values from docker's own environment.
      const env = Object.fromEntries(args.flatMap((arg, index) => {
        if (arg !== "--env") return [];
        const value = args[index + 1]!, at = value.indexOf("=");
        if (at >= 0) return [[value.slice(0, at), value.slice(at + 1)]];
        const given = options?.env?.[value];
        return given === undefined ? [] : [[value, given]];
      }));
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels, running: revision !== failedRevision, id, env,
        port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1])
      });
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const item = containers.get(args.at(-1)!) ?? [...containers.values()].find((value) => value.id === args.at(-1));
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
    if (args[0] === "info") return result("8\t16777216000");
    // The release command (local-docker-release.ts): no shared network, and the run exits with the scripted code.
    if (args[0] === "network" && args[1] === "inspect") return { code: 1, stdout: "", stderr: "Error: No such network" };
    if (args[0] === "run" && args.includes("--rm") && args.includes("--entrypoint")) return { ...OK, code: releaseExit };
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  // A managed boot reports its env like any container (the control fake alone answers []): the managed restore path and
  // the rotation read it there, so a seeded platform digest is what they see and what the restored boot gets.
  const control = controlExecFake().wrap(docker);
  const scripted: DockerRunner = async (args, options) =>
    args[0] === "container" && args[1] === "inspect" && args.includes("{{json .Config.Env}}") ? docker(args, options) : control(args, options);
  return {
    docker: scripted, calls, containers, images, imageLabels,
    fail(revision: number, mode: "health" | "run" = "health") { failedRevision = revision; failureMode = mode; },
    unhealthyRollback() { rollbackHealthy = false; },
    failRelease(code: number) { releaseExit = code; },
    refusePort(times: number, stderr: string, port?: number) { portRefusals = times; portRefusal = stderr; refusedPort = port; },
    fetch(url: string, init?: RequestInit) {
      const port = Number(new URL(url).port);
      const live = [...containers.values()].find((item) => item.running && item.port === port);
      if (live === undefined || (!rollbackHealthy && Number(live.labels[LABELS.revision]) === 1)) {
        return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      }
      // The served token check, as serve/token.ts does it: the bearer's digest against the digest in the container's env.
      if (!url.endsWith("/health")) {
        const bearer = String(new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
        if (live.env?.[SERVE_TOKEN_ENV] === undefined || serveTokenDigest(bearer) !== live.env[SERVE_TOKEN_ENV]) {
          return new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 });
        }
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
  temporary = await mkdtemp(path.join(tmpdir(), "omega-local-unproven-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = fakeDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => fake.fetch(url, init)));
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
const rollback = (revision: number, secrets: Record<string, string>) =>
  rollbackLocalDocker({ projectPath: root, name: NAME, revision, docker: fake.docker, healthTimeoutMs: 1, port: PORT, secrets } as Parameters<typeof rollbackLocalDocker>[0]);
const scale = (secrets: Record<string, string>) =>
  scaleLocalDocker({ projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1, port: PORT, memory: "1g", secrets } as LocalDockerDeployOptions);
const changeEnv = (secrets: Record<string, string>) =>
  changeLocalDockerEnv({ projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1, port: PORT, set: { A: "1" }, secrets } as Parameters<typeof changeLocalDockerEnv>[0]);
async function rotate(): Promise<unknown> {
  const { rotateLocalDockerToken } = await import("./local-docker-rotate-token.js");
  return rotateLocalDockerToken({ projectPath: root, name: NAME, docker: fake.docker, healthTimeoutMs: 1, portReleaseMs: 1 } as Parameters<typeof rotateLocalDockerToken>[0]);
}
const entryOf = (revision: number) => readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === revision)!;
const proven = (revision: number) => revisionSecretsProven({ projectRoot: root, name: NAME, revision: entryOf(revision) });
const signed = (revision: number) => Object.hasOwn(entryOf(revision), "secretsMac");
/** Rewrites revision n's entry in the record as a clone (or an edit) would: no Docker call, no new MAC. */
function rewrite(revision: number, change: (item: Record<string, unknown>) => Record<string, unknown>): void {
  const record = readLocalRecord(root, NAME)!;
  writeLocalRecord(root, { ...record, revisions: record.revisions.map((item) => item.revision === revision ? change({ ...item }) as unknown as LocalRevision : item) });
}
const unsign = (revision: number) => rewrite(revision, ({ secretsMac: _mac, ...item }) => item);
/** A rollback or rotate-token to a revision whose secrets MAC does not verify is refused now, whatever its secret-name count (local-docker.ts). */
const ROLLBACK_REFUSED = `Revision 1 of ${NAME} cannot be verified as written on this machine`;
/** A scale or env set from an unproven live revision is refused now (local-docker.ts refuseUnprovenReuse). */
const reuseRefused = (what: string) => `${what} of ${NAME} is refused: revision 1's record is not proven written on this machine`;
const SECRET = "S_TOKEN", VALUE = "sentinel-unproven-secret-value", PLANTED = "PLANTED_CLOUD_KEY", PLANTED_VALUE = "sentinel-planted-value";

describe("a rollback never signs a revision whose secrets MAC does not verify", () => {
  it("UNPROVEN-ROLLBACK-UNSIGNED: a rollback to an unsigned revision whose names the caller supplies is written without a MAC and stays unproven", async () => {
    await deploy({ secrets: { [SECRET]: VALUE } });
    await deploy({ secrets: { [SECRET]: VALUE } });
    unsign(1);
    expect(proven(1)).toBe(false);
    // Refused now: the unproven revision is not run, so the record keeps revision 2 live and revision 1 as it was.
    await expect(rollback(1, { [SECRET]: VALUE })).rejects.toThrow(ROLLBACK_REFUSED);
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
    expect(entryOf(1).environment?.secrets).toEqual([SECRET]);
    expect(signed(1)).toBe(false);
    expect(proven(1)).toBe(false);
    expect(readFileSync(path.join(root, ".omega", "deploy", "local", NAME, "deployment.json"), "utf8")).not.toContain(VALUE);
  });

  it("UNPROVEN-ROLLBACK-NO-SECRETS: an unsigned revision with no recorded secret is not signed by a rollback either", async () => {
    await deploy({ env: { A: "1" } });
    await deploy();
    unsign(1);
    await expect(rollback(1, {})).rejects.toThrow(ROLLBACK_REFUSED);
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
    expect(signed(1)).toBe(false);
    expect(proven(1)).toBe(false);
  });

  it("UNPROVEN-ROLLBACK-EDITED: a rollback to a revision whose names were edited after it was signed drops the stale MAC and writes none", async () => {
    await deploy({ secrets: { [SECRET]: VALUE } });
    await deploy({ secrets: { [SECRET]: VALUE } });
    rewrite(1, (item) => ({ ...item, environment: { env: {}, secrets: [PLANTED, SECRET] } }));
    expect(signed(1)).toBe(true);
    expect(proven(1)).toBe(false);
    await expect(rollback(1, { [SECRET]: VALUE, [PLANTED]: PLANTED_VALUE })).rejects.toThrow(ROLLBACK_REFUSED);
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
    expect(entryOf(1).environment?.secrets).toEqual([PLANTED, SECRET]);
    // Nothing is written for a refused rollback: the stale MAC stays as the edit left it, and still does not verify.
    expect(signed(1)).toBe(true);
    expect(proven(1)).toBe(false);
  });

  it("PROVEN-ROLLBACK-SIGNED: a rollback to a revision whose MAC verifies is signed again", async () => {
    await deploy({ secrets: { [SECRET]: VALUE } });
    await deploy({ secrets: { [SECRET]: VALUE } });
    expect(proven(1)).toBe(true);
    await rollback(1, { [SECRET]: VALUE });
    // The rollback's new revision (3) is signed, and revision 1 stays proven.
    expect(readLocalRecord(root, NAME)!.current).toBe(3);
    expect(entryOf(3).secretsMac).toMatch(/^[0-9a-f]{64}$/);
    expect(proven(3)).toBe(true);
    expect(proven(1)).toBe(true);
  });

  it("UNPROVEN-ROTATE-NO-SECRETS: rotate-token serving an unsigned live revision with no recorded secret leaves it unsigned; a signed one stays signed", async () => {
    await deploy({ env: { GREETING: "hello" } });
    await rotate();
    expect(proven(1)).toBe(true);
    unsign(1);
    await expect(rotate()).rejects.toThrow(ROLLBACK_REFUSED);
    expect(readLocalRecord(root, NAME)!.current).toBe(1);
    expect(signed(1)).toBe(false);
    expect(proven(1)).toBe(false);
  });
});

describe("a scale or env set from an unproven live revision writes an unsigned revision", () => {
  for (const [label, change] of [["a scale", scale], ["an env set", changeEnv]] as const) {
    it(`UNPROVEN-${label === "a scale" ? "SCALE" : "ENV"}-UNSIGNED: ${label} from an unsigned live revision writes the new revision without a MAC`, async () => {
      await deploy({ secrets: { [SECRET]: VALUE } });
      unsign(1);
      // Refused now: no new revision is written from an unproven live revision.
      await expect(change({ [SECRET]: VALUE })).rejects.toThrow(reuseRefused(label === "a scale" ? "A scale" : "An environment change"));
      expect(readLocalRecord(root, NAME)!.current).toBe(1);
      expect(readLocalRecord(root, NAME)!.revisions.map((item) => item.revision)).toEqual([1]);
      expect(entryOf(1).environment?.secrets).toEqual([SECRET]);
      expect(signed(1)).toBe(false);
      expect(proven(1)).toBe(false);
    });

    it(`UNPROVEN-${label === "a scale" ? "SCALE" : "ENV"}-EDITED: ${label} from a live revision whose names were edited writes the new revision without a MAC`, async () => {
      await deploy({ secrets: { [SECRET]: VALUE } });
      rewrite(1, (item) => ({ ...item, environment: { env: {}, secrets: [PLANTED, SECRET] } }));
      await expect(change({ [SECRET]: VALUE, [PLANTED]: PLANTED_VALUE })).rejects.toThrow(reuseRefused(label === "a scale" ? "A scale" : "An environment change"));
      expect(readLocalRecord(root, NAME)!.current).toBe(1);
      expect(readLocalRecord(root, NAME)!.revisions.map((item) => item.revision)).toEqual([1]);
      expect(entryOf(1).environment?.secrets).toEqual([PLANTED, SECRET]);
      expect(proven(1)).toBe(false);
    });

    it(`PROVEN-${label === "a scale" ? "SCALE" : "ENV"}-SIGNED: ${label} from a proven live revision is signed`, async () => {
      await deploy({ secrets: { [SECRET]: VALUE } });
      await change({ [SECRET]: VALUE });
      expect(readLocalRecord(root, NAME)!.current).toBe(2);
      expect(entryOf(2).secretsMac).toMatch(/^[0-9a-f]{64}$/);
      expect(proven(2)).toBe(true);
    });
  }

  it("UNPROVEN-ENV-RELEASE-REFUSED: an env set from an unsigned live revision with a recorded release command is refused before anything starts (the command is not proven this machine's)", async () => {
    await deploy({ secrets: { [SECRET]: VALUE }, releaseCommand: "node migrate.js" } as Partial<LocalDockerDeployOptions>);
    unsign(1);
    fake.failRelease(3);
    // Refused now by the live revision's own proof (refuseUnprovenReuse), before the release command is looked at.
    await expect(changeEnv({ [SECRET]: VALUE })).rejects.toThrow(reuseRefused("An environment change"));
    expect(readLocalRecord(root, NAME)!.revisions.map((item) => item.revision)).toEqual([1]);
    expect(signed(1)).toBe(false);
  });

  it("PROVEN-ENV-RELEASE-FAILED: from a proven live revision the failed revision is signed", async () => {
    await deploy({ secrets: { [SECRET]: VALUE }, releaseCommand: "node migrate.js" } as Partial<LocalDockerDeployOptions>);
    fake.failRelease(3);
    await expect(changeEnv({ [SECRET]: VALUE })).rejects.toThrow("Release command failed (exit 3");
    expect(entryOf(2)).toMatchObject({ status: "failed" });
    expect(proven(2)).toBe(true);
  });
});

describe("a fresh deploy is signed as before", () => {
  it("FRESH-DEPLOY-SIGNED: a build deploy over an unsigned live revision signs its own new revision, and leaves the old one as it was", async () => {
    await deploy({ secrets: { [SECRET]: VALUE } });
    unsign(1);
    await deploy({ secrets: { [SECRET]: VALUE } });
    expect(readLocalRecord(root, NAME)!.current).toBe(2);
    expect(entryOf(2).secretsMac).toMatch(/^[0-9a-f]{64}$/);
    expect(proven(2)).toBe(true);
    expect(signed(1)).toBe(false);
    expect(proven(1)).toBe(false);
  });
});
