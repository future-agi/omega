// A6 r3 (#8832, re-cut onto train12-next 9d91d46d): with the train's managed-by-default deploy (M1-M3; --unmanaged opts
// out), an identical repeat deploy of a MANAGED deployment stays at its live revision and starts nothing, as an unmanaged
// identical repeat already did. A never-managed live deployment is still adopted (no short-circuit), and any change still
// deploys a new revision. Deterministic Docker/control simulation (harness from A6 r2's managed-default.test.ts).
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { readLocalRecord } from "./local-record.js";
import { waitForHealth } from "./health-wait.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  assertLocalNamespaceOwner: vi.fn(async () => "fixture-owner"), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const NAME = "fixture", OLD = "omega-deploy-fixture-r1";
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let calls: string[][];
let containers: Map<string, { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions }>;
let contract: string;
let serial: number;
let failRun: boolean;
let leftoverVolume: boolean;
let lines: string[];
const ok = { code: 0, stdout: "", stderr: "" };
const generation = () => readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0;
// What omega deploy --local-docker passes by default on this train (managed; --unmanaged opts out).
const managedDeploy = (port = 18451, extra: Partial<LocalDockerDeployOptions> = {}) => deployLocalDocker({ projectPath: root, name: NAME, port, docker, log: (line) => lines.push(line),
  managedRevision: { expectedAdmissionGeneration: generation() }, ...extra });
const unmanagedDeploy = (port = 18451, extra: Partial<LocalDockerDeployOptions> = {}) => deployLocalDocker({ projectPath: root, name: NAME, port, docker, log: (line) => lines.push(line), ...extra });
const runLabels = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, index) => {
  if (arg !== "--label") return [];
  const label = args[index + 1]!, at = label.indexOf("=");
  return at < 0 ? [] : [[label.slice(0, at), label.slice(at + 1)]];
}));
const runs = () => calls.filter(args => args[0] === "run" && args.includes("--detach"));
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  failRun = false; leftoverVolume = false; lines = [];
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "managed-identical-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "fixture", entries: [], bridge: {
    image: `registry.example.invalid/team/agent@sha256:${"0".repeat(64)}`, command: ["/opt/container-go/bridge"] } }));
  control = controlExecFake(); calls = []; containers = new Map(); contract = "7"; serial = 0;
  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "image" && args[1] === "inspect") return { ...ok, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: contract }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "volume" && args[1] === "ls") return { ...ok, stdout: leftoverVolume ? "omega-deploy-fixture-data\n" : "" };
    if (args[0] === "run" && args.includes("--detach")) {
      if (failRun) { failRun = false; return { code: 1, stdout: "", stderr: "candidate run failed" }; }
      const id = (++serial).toString(16).padStart(64, "0");
      const runOptions = { ...options };
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, args, options: runOptions });
      control.started(args, id, runOptions);
      return { ...ok, stdout: id };
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["GREETING=original", "OMEGA_SERVE_TOKEN=sha256:fixture-digest"]) };
      // Docker reports the labels the container was run with, so the record-named live container is this deployment's own.
      return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: found[1].id, labels: runLabels(found[1].args) }) : String(found[1].running) };
    }
    if (args[0] === "stop" && found) found[1].running = false;
    if (args[0] === "start" && found) { found[1].running = true; control.started(found[1].args, found[1].id, found[1].options); }
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return ok;
  };
  docker = loopbackGateFake(docker);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

describe("identical repeat of a managed deployment (A6 r3)", () => {
  it("a managed repeat deploy with the same image and settings stays at revision 1, starts no container and leaves the record unchanged", async () => {
    const first = await managedDeploy(18451, { env: { GREETING: "one" } });
    expect(first.revision).toBe(1);
    const before = readLocalRecord(root, NAME);
    expect(before?.managed).toBeDefined();
    calls.length = 0;
    const repeat = await managedDeploy(18451, { env: { GREETING: "one" } });
    expect(repeat).toMatchObject({ revision: 1, image: first.image, container: first.container });
    expect(runs()).toEqual([]);
    expect(calls.filter(args => ["stop", "rm", "build"].includes(args[0]!))).toEqual([]);
    expect(readLocalRecord(root, NAME)).toEqual(before);
  });

  it("control: a changed setting still deploys a new managed revision", async () => {
    await managedDeploy(18451, { env: { GREETING: "one" } });
    expect((await managedDeploy(18452, { env: { GREETING: "two" } })).revision).toBe(2);
  });

  it("control: an unmanaged identical repeat stays at revision 1, as before", async () => {
    const first = await unmanagedDeploy(18451, { env: { GREETING: "one" } });
    calls.length = 0;
    expect(await unmanagedDeploy(18451, { env: { GREETING: "one" } })).toMatchObject({ revision: 1, container: first.container });
    expect(runs()).toEqual([]);
  });

  it("control: a managed deploy over a live never-managed deployment is still adopted, not short-circuited", async () => {
    await unmanagedDeploy(18451, { env: { GREETING: "one" } });
    expect(readLocalRecord(root, NAME)?.managed).toBeUndefined();
    await managedDeploy(18451, { env: { GREETING: "one" } });
    expect(readLocalRecord(root, NAME)?.managed).toBeDefined();
  });
});

// --install-command / --build-command: a bridge.image deployment's fingerprint covers the run's build overrides, so a
// repeat that changes only an override builds and starts a new revision, and a deploy without one keeps the fingerprint
// a deploy without the option has always recorded.
describe("identical repeat with build overrides", () => {
  it("a repeat that changes only a build override deploys a new revision; the same overrides again, in any order, are a no-op", async () => {
    expect((await unmanagedDeploy(18451, { env: { GREETING: "one" } })).revision).toBe(1);
    expect((await unmanagedDeploy(18451, { env: { GREETING: "one" }, buildOverrides: { command: ["make", "bundle"] } })).revision).toBe(2);
    calls.length = 0;
    expect(await unmanagedDeploy(18451, { env: { GREETING: "one" }, buildOverrides: { command: ["make", "bundle"] } })).toMatchObject({ revision: 2 });
    expect(runs()).toEqual([]);
    expect((await unmanagedDeploy(18451, { env: { GREETING: "one" }, buildOverrides: { install: ["npm", "ci"], command: ["make", "bundle"] } })).revision).toBe(3);
    calls.length = 0;
    expect(await unmanagedDeploy(18451, { env: { GREETING: "one" }, buildOverrides: { command: ["make", "bundle"], install: ["npm", "ci"] } })).toMatchObject({ revision: 3 });
    expect(runs()).toEqual([]);
  });

  it("a deploy without an override records the fingerprint a deploy without the option records", async () => {
    expect((await unmanagedDeploy(18451, { env: { GREETING: "one" } })).revision).toBe(1);
    const plain = readLocalRecord(root, NAME)?.revisions.find((item) => item.revision === 1)?.imageConfigSha256;
    expect(plain).toMatch(/^[0-9a-f]{64}$/);
    expect((await unmanagedDeploy(18451, { env: { GREETING: "one" }, buildOverrides: { install: ["npm", "ci"] } })).revision).toBe(2);
    expect(readLocalRecord(root, NAME)?.revisions.find((item) => item.revision === 2)?.imageConfigSha256).not.toBe(plain);
    expect((await unmanagedDeploy(18451, { env: { GREETING: "one" } })).revision).toBe(3);
    expect(readLocalRecord(root, NAME)?.revisions.find((item) => item.revision === 3)?.imageConfigSha256).toBe(plain);
  });
});
