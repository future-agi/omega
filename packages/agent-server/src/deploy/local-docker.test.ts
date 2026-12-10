// The local Docker deployer against a scripted docker (no Docker needed): what it asks docker to build and
// run. The project image's labels are on every image a build commits (one LABEL right after FROM, no
// `--label`), the container is given the server token's digest and never the token, names a deployment
// sets itself cannot be settings or secrets, a runtime image the caller named is never rebuilt or removed
// unless asked, and teardown removes children before the images they build on. `docker image inspect` is
// answered the way Docker 29.2 answers it (captured on Colima), not with a shape it never prints.

import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveTokenDigest } from "../serve/token.js";
import { DockerError, type DockerCallOptions, type DockerResult, type DockerRunner } from "./docker-runner.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL, SERVE_CONTAINER_PORT } from "./dockerfile.js";
import { deployLocalDocker, projectBuildArgs } from "./local-docker.js";
import { removeLabelledImages } from "./local-docker-ops.js";
import { LABELS, LocalDeployError } from "./local-record.js";
import { chooseRuntime, ensureRuntime } from "./local-runtime.js";
import * as runtimeImages from "./runtime-image.js";
import * as runtimeSources from "./runtime-source.js";
import { runtimeImageState } from "./runtime-image.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };

interface Call { readonly args: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly dockerfile?: string }

/** An image the docker double has: its ID and its labels, when it has any (Docker then omits Config.Labels). */
interface FakeImage { readonly id: string; readonly labels?: Readonly<Record<string, string>> }

/** What the SBOM read back out of a scripted build says: a runtime with one package, no project packages. */
const SCRIPTED_SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
const CURRENT_RUNTIME: FakeImage = { id: "sha256:runtime", labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT } };
/** A pulled image such as alpine:3.19: no labels at all. */
const PULLED: FakeImage = { id: "sha256:6baf43584bcb" };

/**
 * `docker image inspect` as Docker 29.2.1 answers it: a JSON array of the images found, whose Config has no
 * Labels key when the image has no labels; an unknown reference adds "No such image" and exit 1 (the
 * found ones are still printed); a --format template that reads .Config.Labels of an image without labels
 * fails with exit 1.
 */
function imageInspect(images: Readonly<Record<string, FakeImage>>, args: readonly string[]): DockerResult {
  const at = args.indexOf("--format");
  const format = at < 0 ? undefined : args[at + 1]!;
  const refs = args.slice(2).filter((_, index) => at < 0 || (index + 2 !== at && index + 2 !== at + 1));
  const missing = refs.filter((ref) => images[ref] === undefined);
  const found = refs.flatMap((ref) => images[ref] === undefined ? [] : [images[ref]!]);
  const stderr = missing.map((ref) => `Error response from daemon: No such image: ${ref}\n`).join("");
  const code = missing.length > 0 ? 1 : 0;
  if (format === undefined) {
    const json = found.map((image) => ({
      Id: image.id, RepoTags: [], Config: { Env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"], Cmd: ["/bin/sh"], ...(image.labels === undefined ? {} : { Labels: image.labels }) }
    }));
    return { code, stdout: `${JSON.stringify(json, null, 4)}\n`, stderr };
  }
  let stdout = "";
  for (const image of found) {
    if (format.includes(".Config.Labels") && image.labels === undefined) {
      return { code: 1, stdout, stderr: `template parsing error: template: :1:${format.indexOf(".Config.Labels") + 1}: executing "" at <.Config.Labels>: map has no entry for key "Labels"\n` };
    }
    stdout += `${format.replace("{{json .Id}}", JSON.stringify(image.id)).replace("{{.Id}}", image.id).replace("{{json .Config.Labels}}", JSON.stringify(image.labels))}\n`;
  }
  return { code, stdout, stderr };
}

/** A docker that answers what a first deploy asks; a build records the Dockerfile in its context. */
function scriptedDocker(calls: Call[], images: Readonly<Record<string, FakeImage>> = { [DEFAULT_RUNTIME_IMAGE]: CURRENT_RUNTIME }): DockerRunner {
  return loopbackGateFake(controlExecFake().wrap(async (args: readonly string[], options: DockerCallOptions = {}) => {
    const call: Call = { args: [...args], env: { ...(options.env ?? {}) } };
    if (args[0] === "build") {
      calls.push({ ...call, dockerfile: readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8") });
      return OK;
    }
    calls.push(call);
    if (args[0] === "container" && args[1] === "inspect") return { ...OK, stdout: "true 0\n" };
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return { ...OK, stdout: `${JSON.stringify(SCRIPTED_SBOM)}\n` };
    if (args[0] === "image" && args[1] === "inspect") return imageInspect(images, args);
    return OK;
  }));
}

/** The calls that would change a runtime image: a build, or a removal. */
const imageChanges = (calls: readonly Call[]) => calls.filter((call) => call.args[0] === "build" || (call.args[0] === "image" && call.args[1] === "rm"));

let root: string;
let server: Server;
let port: number;

beforeEach(async () => {
  root = path.join(await mkdtemp(path.join(tmpdir(), "omega-local-docker-")), "project");
  await cp(FIXTURE, root, { recursive: true });
  // The deployed server, as the deployer sees it on 127.0.0.1: healthy at revision 1, no entries.
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url === "/health" ? JSON.stringify({ status: "ok", worker: "ready", deployment: { name: "fixture", revision: 1 } }) : JSON.stringify({ entries: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
  await rm(path.dirname(root), { recursive: true, force: true });
});

describe("deployLocalDocker against a scripted docker", () => {
  // The bridge-image path needs a contract-6 runtime on Node >= 22.18, which this scripted docker does not model;
  // container-dockerfile.test.ts covers build.command with a pinned bridge image.
  it.each(["runtime"])("passes build.command to a %s project image during deploy", async (shape) => {
    const file = path.join(root, "omega.studio.json");
    const manifest = JSON.parse(await readFile(file, "utf8"));
    const image = `registry.example.com/team/agent@sha256:${"a".repeat(64)}`;
    await writeFile(file, JSON.stringify({
      ...manifest,
      ...(shape === "bridge" ? { entries: [], bridge: { image, command: ["/opt/container-go/bridge"] } } : {}),
      build: { command: ["npm", "run", "build"] }
    }));
    const calls: Call[] = [];
    await deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, docker: scriptedDocker(calls) });
    const build = calls.find((call) => call.args[0] === "build" && call.args.includes("sdunit-fixture:r1"));
    expect(build?.dockerfile).toContain('RUN ["npm","run","build"]');
    if (shape === "bridge") expect(build?.dockerfile).toContain(`FROM ${image} AS omega-container`);
  });

  it.each(["omitted", "own"] as const)("keeps the ordinary %s port and own entry-status contract", async mode => {
    const calls: Call[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => Response.json(String(input).endsWith("/health")
      ? { status: "ok", worker: "ready", deployment: { name: "fixture", revision: 1 } }
      : { entries: [{ id: "greet", status: "ready", loadError: null }] }));
    const options = { projectPath: root, name: "fixture", prefix: "sdunit", docker: scriptedDocker(calls), ...(mode === "own" ? { port } : {}) };
    expect(Object.hasOwn(options, "port")).toBe(mode === "own");
    const deployed = await deployLocalDocker(options);
    if (mode === "own") expect(deployed.port).toBe(port);
    else expect(deployed.port).toBeGreaterThan(0);
    const run = calls.find(call => call.args[0] === "run" && call.args.includes("--detach"))!;
    expect(run.args).toContain(`127.0.0.1:${deployed.port}:${SERVE_CONTAINER_PORT}`);
    expect(deployed.entries).toEqual([{ id: "greet", status: "ready", error: null }]);
    expect(Object.getOwnPropertyDescriptor(deployed.entries[0]!, "status")).toEqual({ value: "ready", writable: true, enumerable: true, configurable: true });
  });

  it("omits incomplete entry summaries without an own required status", async () => {
    const calls: Call[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => Response.json(String(input).endsWith("/health")
      ? { status: "ok", worker: "ready", deployment: { name: "fixture", revision: 1 } }
      : { entries: [{ id: "greet", loadError: null }] }));
    const deployed = await deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, docker: scriptedDocker(calls) });
    expect(deployed.entries).toEqual([]);
  });

  it("labels every image the build commits and gives the container the token's digest, never the token", async () => {
    const calls: Call[] = [];
    const deployed = await deployLocalDocker({
      projectPath: root, name: "fixture", prefix: "sdunit", port, env: { GREETING: "hi" }, secrets: { API_KEY: "s3cret" }, docker: scriptedDocker(calls)
    });
    expect(deployed).toMatchObject({ revision: 1, url: `http://127.0.0.1:${port}` });
    const build = calls.find((call) => call.args[0] === "build")!;
    expect(build.args).not.toContain("--label");
    expect(build.args).toEqual(projectBuildArgs("sdunit-fixture:r1", build.args.at(-1)!));
    const instructions = build.dockerfile!.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    expect(instructions[0]).toBe("FROM omega-serve-runtime:local");
    expect(instructions[1]).toMatch(/^LABEL /);
    expect(instructions.filter((line) => line.startsWith("LABEL "))).toHaveLength(1);
    for (const [key, value] of [[LABELS.managed, "local-docker"], [LABELS.prefix, "sdunit"], [LABELS.name, "fixture"], [LABELS.revision, "1"]]) {
      expect(instructions[1]).toContain(`${key}="${value}"`);
    }
    expect(instructions[1]).toContain(`${LABELS.bundle}="${deployed.bundle.sha256}"`);

    const token = (await readFile(deployed.tokenFile, "utf8")).trim();
    const run = calls.find((call) => call.args[0] === "run" && call.args.includes("--detach"))!;
    // The SBOM is read out of the built image with no network and nothing of the project started.
    const sbomRead = calls.find((call) => call.args[0] === "run" && call.args.includes("--rm"))!;
    expect(sbomRead.args).toEqual(["run", "--rm", "--network", "none", "--entrypoint", "cat", "sdunit-fixture:r1", "/srv/omega/sbom/sbom.json"]);
    expect(deployed.sbom).toMatchObject({ runtimePackages: 1, projectPackages: 0 });
    expect(deployed.dependencies).toBeNull();
    expect(run.env.OMEGA_SERVE_TOKEN).toBe(serveTokenDigest(token));
    expect(run.env.API_KEY).toBe("s3cret");
    expect(run.args.slice(run.args.indexOf("OMEGA_SERVE_TOKEN") - 1, run.args.indexOf("OMEGA_SERVE_TOKEN") + 1)).toEqual(["--env", "OMEGA_SERVE_TOKEN"]);
    // The token itself is in no argument and no variable of any docker call.
    for (const call of calls) {
      expect(JSON.stringify(call.args)).not.toContain(token);
      expect(Object.values(call.env)).not.toContain(token);
    }
    expect(createHash("sha256").update(token).digest("hex")).toBe(run.env.OMEGA_SERVE_TOKEN!.slice("sha256:".length));
  });

  it("never rebuilds or removes a runtime image the caller named that predates the token digest, unless asked", async () => {
    const calls: Call[] = [];
    const old: FakeImage = { id: "sha256:old", labels: { [RUNTIME_IMAGE_LABEL]: "serve" } };
    await expect(deployLocalDocker({
      projectPath: root, name: "fixture", prefix: "sdunit", port, runtimeImage: "acme/omega-runtime:1", workspaceRoot: path.dirname(root),
      docker: scriptedDocker(calls, { "acme/omega-runtime:1": old })
    })).rejects.toThrow("acme/omega-runtime:1 was built for an older omega serve");
    expect(imageChanges(calls)).toEqual([]);
  });

  it("refuses a caller-named image without labels (a pulled image) instead of building the runtime into its tag", async () => {
    const calls: Call[] = [];
    // workspaceRoot has no Omega workspace: were the image taken for missing, the build would fail there, not stage this checkout.
    const deploying = deployLocalDocker({
      projectPath: root, name: "fixture", prefix: "sdunit", port, runtimeImage: "sdverify2-rt:old", workspaceRoot: path.dirname(root),
      docker: scriptedDocker(calls, { "sdverify2-rt:old": PULLED })
    });
    await expect(deploying).rejects.toBeInstanceOf(LocalDeployError);
    await expect(deploying).rejects.toThrow(`sdverify2-rt:old is not an Omega serve runtime (it has no ${RUNTIME_IMAGE_LABEL} label). Pass --rebuild-runtime`);
    expect(imageChanges(calls)).toEqual([]);
    // Namespace ownership is checked read-only before runtime inspection. Keep the same
    // refusal and forbid every mutation, not merely builds, runs and volume creation.
    const filters = ["--filter", "label=org.omega.deploy.prefix=sdunit", "--filter", "label=org.omega.deploy.name=fixture"];
    expect(calls.map((call) => call.args)).toEqual([
      ["container", "ls", "--all", ...filters, "--format", "{{.Names}}"],
      ["container", "ls", "--all", "--filter", "name=sdunit-fixture-", "--format", "{{.Names}}"],
      ["volume", "ls", ...filters, "--format", "{{.Name}}"],
      ["volume", "ls", "--filter", "name=sdunit-fixture-data", "--format", "{{.Name}}"],
      ["network", "ls", ...filters, "--format", "{{.Name}}"],
      ["network", "ls", "--filter", "name=sdunit-fixture-net", "--format", "{{.Name}}"],
      ["image", "ls", "--all", ...filters, "--format", "{{.ID}}"],
      ["image", "inspect", "sdverify2-rt:old"]
    ]);
  });

  it("stops with the daemon's error when it cannot inspect the runtime image, building nothing", async () => {
    const calls: Call[] = [];
    const unreachable = "failed to connect to the docker API at unix:///nonexistent.sock; check if the path is correct and if the daemon is running: " +
      "dial unix /nonexistent.sock: connect: no such file or directory";
    const docker: DockerRunner = async (args, options) => {
      if (args[0] === "image" && args[1] === "inspect") { calls.push({ args: [...args], env: {} }); return { code: 1, stdout: "[]\n", stderr: `${unreachable}\n` }; }
      return scriptedDocker(calls)(args, options);
    };
    await expect(deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, workspaceRoot: path.dirname(root), docker }))
      .rejects.toThrow(`Could not inspect the runtime image ${DEFAULT_RUNTIME_IMAGE} (docker image inspect exit 1): ${unreachable}`);
    expect(imageChanges(calls)).toEqual([]);
  });

  it("refuses a setting or secret named like a variable the deployment sets itself", async () => {
    for (const reserved of ["OMEGA_SERVE_TOKEN", "OMEGA_DEPLOY_NAME", "OMEGA_DEPLOY_REVISION"]) {
      const calls: Call[] = [];
      await expect(deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, env: { [reserved]: "x" }, docker: scriptedDocker(calls) }))
        .rejects.toThrow(`${reserved} is set by the deployment itself`);
      await expect(deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, secrets: { [reserved]: "x" }, docker: scriptedDocker(calls) }))
        .rejects.toBeInstanceOf(LocalDeployError);
      expect(calls).toEqual([]);
    }
  });

  it("builds omega-serve-runtime:local when it is missing, even from a released package with OMEGA_RUNTIME_IMAGE set", async () => {
    vi.stubEnv("OMEGA_RUNTIME_IMAGE", "registry.example.com/team/runtime:2");
    const released = { kind: "package", root: "/opt/omega", name: "@future-agi/omega", version: "1.4.0", bin: "dist/index.js" } as const;
    vi.spyOn(runtimeSources, "runtimeSource").mockReturnValue(released);
    const calls: Call[] = [];
    const images: Record<string, FakeImage> = {};
    const build = vi.spyOn(runtimeImages, "buildRuntimeImage").mockImplementation(async ({ image }) => {
      images[image] = CURRENT_RUNTIME;
      return { image, source: released };
    });
    await deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, docker: scriptedDocker(calls, images) });
    expect(build).toHaveBeenCalledOnce();
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ image: DEFAULT_RUNTIME_IMAGE, because: "missing" }));
    const project = calls.find((call) => call.args[0] === "build" && call.args.includes("sdunit-fixture:r1"));
    expect(project?.dockerfile?.split("\n")).toContain(`FROM ${DEFAULT_RUNTIME_IMAGE}`);
  });
});

describe("the runtime required by every local deployment", () => {
  it.each([undefined, false, true])("chooses contract 4 regardless of usesBuildKey=%s", (usesBuildKey) => {
    const options = usesBuildKey === undefined ? {} : { usesBuildKey };
    expect(chooseRuntime(options)).toMatchObject({ image: DEFAULT_RUNTIME_IMAGE, ownTag: true, contract: "4" });
    expect(chooseRuntime({ ...options, runtimeImage: "acme/runtime:local" })).toMatchObject({ ownTag: false, contract: "4" });
    expect(chooseRuntime({ ...options, node: 24 })).toMatchObject({ image: `${DEFAULT_RUNTIME_IMAGE}-node24`, contract: "4" });
  });

  it.each(["2", "3", undefined])("rebuilds its own runtime at contract %s as outdated", async (contract) => {
    const calls: Call[] = [];
    const images: Record<string, FakeImage> = {
      [DEFAULT_RUNTIME_IMAGE]: { id: "sha256:old", labels: { [RUNTIME_IMAGE_LABEL]: "serve", ...(contract === undefined ? {} : { [RUNTIME_CONTRACT_LABEL]: contract }) } }
    };
    const docker = scriptedDocker(calls, images);
    const build = vi.spyOn(runtimeImages, "buildRuntimeImage").mockImplementation(async ({ image }) => {
      images[image] = { id: "sha256:rebuilt", labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "4" } };
      return { image, source: { kind: "checkout", root } };
    });
    const lines: string[] = [];
    await expect(ensureRuntime({ docker, choice: chooseRuntime({}), log: (line) => { lines.push(line); } }))
      .resolves.toMatchObject({ image: DEFAULT_RUNTIME_IMAGE, id: "sha256:rebuilt", built: true });
    expect(build).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledWith({ docker, image: DEFAULT_RUNTIME_IMAGE, baseImage: "node:22-bookworm-slim", because: "outdated", onLine: expect.any(Function) });
    expect(lines).toEqual([expect.stringContaining("(the one on this host was built for an older omega serve)")]);
    expect(calls.some((call) => call.args.join(" ") === "image rm sha256:old")).toBe(true);
  });

  it.each([DEFAULT_RUNTIME_IMAGE, "acme/runtime:local"])("reuses a contract 4 runtime at %s without building", async (image) => {
    const calls: Call[] = [];
    const build = vi.spyOn(runtimeImages, "buildRuntimeImage");
    const docker = scriptedDocker(calls, { [image]: { id: "sha256:current4", labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "4" } } });
    const log = vi.fn();
    await expect(ensureRuntime({ docker, choice: chooseRuntime({ runtimeImage: image }), log }))
      .resolves.toMatchObject({ image, id: "sha256:current4", built: false });
    expect(build).not.toHaveBeenCalled();
    expect(imageChanges(calls)).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["2", "3", undefined])("refuses a named runtime at contract %s with the non-root reason and rebuild hint", async (contract) => {
    const image = "acme/runtime:local";
    const calls: Call[] = [];
    const docker = scriptedDocker(calls, { [image]: { id: "sha256:old", labels: { [RUNTIME_IMAGE_LABEL]: "serve", ...(contract === undefined ? {} : { [RUNTIME_CONTRACT_LABEL]: contract }) } } });
    const build = vi.spyOn(runtimeImages, "buildRuntimeImage");
    const ensuring = ensureRuntime({ docker, choice: chooseRuntime({ runtimeImage: image }), log: vi.fn() });
    await expect(ensuring).rejects.toBeInstanceOf(LocalDeployError);
    await expect(ensuring).rejects.toThrow(`The runtime image ${image} was built for an older omega serve (its org.omega.runtime.contract label is below 4, so its files may be unreadable by its non-root user). Pass --rebuild-runtime to build the runtime into that tag from this omega, or name another image.`);
    expect(build).not.toHaveBeenCalled();
    expect(imageChanges(calls)).toEqual([]);
  });

  it.each([
    [DEFAULT_RUNTIME_IMAGE, "4"], ["acme/runtime:local", "4"], ["acme/runtime:local", "3"]
  ])("honors --rebuild-runtime for %s at contract %s", async (image, contract) => {
    const calls: Call[] = [];
    const images: Record<string, FakeImage> = {
      [image]: { id: "sha256:old", labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: contract } }
    };
    const build = vi.spyOn(runtimeImages, "buildRuntimeImage").mockImplementation(async ({ image: tag }) => {
      images[tag] = { id: "sha256:rebuilt", labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "4" } };
      return { image: tag, source: { kind: "checkout", root } };
    });
    await expect(ensureRuntime({ docker: scriptedDocker(calls, images), choice: chooseRuntime({ runtimeImage: image }), rebuild: true, log: vi.fn() }))
      .resolves.toMatchObject({ image, id: "sha256:rebuilt", built: true });
    expect(build).toHaveBeenCalledWith(expect.objectContaining({ image, because: "requested" }));
    if (image !== DEFAULT_RUNTIME_IMAGE) expect(imageChanges(calls)).toEqual([]);
  });
});

describe("runtimeImageState", () => {
  const images: Record<string, FakeImage> = {
    current: CURRENT_RUNTIME,
    outdated: { id: "sha256:a", labels: { [RUNTIME_IMAGE_LABEL]: "serve" } },
    labelled: { id: "sha256:b", labels: { "org.opencontainers.image.title": "something else" } },
    pulled: PULLED
  };
  const docker: DockerRunner = async (args) => imageInspect(images, args);

  it("tells a runtime image from an older runtime, an image that is no runtime at all, and one Docker does not have", async () => {
    expect(await runtimeImageState(docker, "current")).toEqual({ state: "current", id: "sha256:runtime", nodeVersion: null });
    expect(await runtimeImageState(docker, "outdated")).toEqual({ state: "outdated", id: "sha256:a", nodeVersion: null });
    expect(await runtimeImageState(docker, "labelled")).toEqual({ state: "foreign", id: "sha256:b", nodeVersion: null });
    expect(await runtimeImageState(docker, "nowhere:1")).toEqual({ state: "missing", id: null, nodeVersion: null });
  });

  it("does not take an image without labels for a missing one (Docker 29 fails a --format that reads .Config.Labels on it)", async () => {
    expect((await docker(["image", "inspect", "--format", "{{json .Id}}\t{{json .Config.Labels}}", "pulled"])).stderr).toContain('map has no entry for key "Labels"');
    expect(await runtimeImageState(docker, "pulled")).toEqual({ state: "foreign", id: "sha256:6baf43584bcb", nodeVersion: null });
  });

  it("throws what the daemon said when inspect fails for any reason but a missing image", async () => {
    for (const stderr of [
      "failed to connect to the docker API at unix:///nonexistent.sock; check if the path is correct and if the daemon is running: dial unix /nonexistent.sock: connect: no such file or directory",
      "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock"
    ]) {
      const failing: DockerRunner = async () => ({ code: 1, stdout: "[]\n", stderr: `${stderr}\n` });
      await expect(runtimeImageState(failing, "rt")).rejects.toBeInstanceOf(DockerError);
      await expect(runtimeImageState(failing, "rt")).rejects.toThrow(stderr);
    }
    const garbled: DockerRunner = async () => ({ code: 0, stdout: "sha256:abc\n", stderr: "" });
    await expect(runtimeImageState(garbled, "rt")).rejects.toThrow("not a JSON array");
  });
});

describe("removeLabelledImages", () => {
  /** Images by id with their parent; removing one another image is built on fails, as docker's does. */
  function imageGraph(images: Record<string, string | null>): { docker: DockerRunner; left: () => string[] } {
    const live = new Map(Object.entries(images));
    const docker: DockerRunner = async (args) => {
      if (args[0] === "image" && args[1] === "ls") return { ...OK, stdout: [...live.keys()].join("\n") };
      if (args[0] === "image" && args[1] === "rm") {
        const id = args.at(-1)!;
        if ([...live.values()].includes(id)) return { code: 1, stdout: "", stderr: `conflict: unable to delete ${id} (cannot be forced) - image has dependent child images` };
        live.delete(id);
        return OK;
      }
      return OK;
    };
    return { docker, left: () => [...live.keys()] };
  }

  it("removes children before the images they are built on, whatever order docker lists them in", async () => {
    const graph = imageGraph({ base: null, mid: "base", leaf: "mid", other: "base" });
    expect((await removeLabelledImages(graph.docker, [])).sort()).toEqual(["base", "leaf", "mid", "other"]);
    expect(graph.left()).toEqual([]);
  });

  it("names what it could not remove instead of reporting a clean teardown", async () => {
    // `held` is built on by an image without the deployment's labels, which teardown must not touch.
    const live = imageGraph({ held: null });
    const docker: DockerRunner = async (args, options) =>
      args[0] === "image" && args[1] === "rm" ? { code: 1, stdout: "", stderr: "conflict: image has dependent child images" } : live.docker(args, options);
    await expect(removeLabelledImages(docker, [])).rejects.toThrow("could not remove 1 image(s) of this deployment (held)");
  });
});

describe("a local revision's recorded environment", () => {
  it("ENV-LOCAL-RECORDS-NAMES-NOT-SECRET-VALUES keeps settings as name and value and secrets as names only", async () => {
    const calls: Call[] = [];
    await deployLocalDocker({
      projectPath: root, name: "fixture", prefix: "sdunit", port, env: { GREETING: "hi" }, secrets: { API_KEY: "s3cret-value-9" }, docker: scriptedDocker(calls)
    });
    const bytes = readFileSync(path.join(root, ".omega", "deploy", "local", "fixture", "deployment.json"), "utf8");
    expect(bytes).not.toContain("s3cret-value-9");
    const record = JSON.parse(bytes) as { revisions: { environment?: { env: Record<string, string>; secrets: string[] } }[] };
    expect(record.revisions[0]!.environment).toEqual({ env: { GREETING: "hi" }, secrets: ["API_KEY"] });
    expect(bytes).not.toContain("OMEGA_SERVE_TOKEN");
    expect(bytes).not.toContain("OMEGA_REVISION_CONTROL_DIGEST");
  });
});
