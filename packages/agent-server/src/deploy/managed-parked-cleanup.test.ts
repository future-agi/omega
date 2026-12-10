// D2I-r2: a parked previous boot (`<container>-retired-<id8>`) never outlives its deployment's next deploy or teardown, and is only
// ever found by the deployment's labels. Deterministic Docker/control simulation (labels kept through run and rename). Cloud execution only.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { readControlCredential, readLocalRecord, writeLocalRecord } from "./local-record.js";
import { revisionControlDigest } from "../serve/token.js";
import { waitForHealth } from "./health-wait.js";
import { controlExecFake } from "./testing/control-exec-fake.js";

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
let containers: Map<string, { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions; labels: Record<string, string> }>;
let contract: string;
let serial: number;
let stopping: () => void;
let failRun: boolean;
let stopIgnored: boolean;
let keepOnRemove: Set<string>;
const ok = { code: 0, stdout: "", stderr: "" };
function barrier() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, wait: async () => { enter(); await held; } };
}
const launch = (port = 18451, extra: Partial<LocalDockerDeployOptions> = {}) => deployLocalDocker({ projectPath: root, name: NAME, port, docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 }, ...extra });
const observe = <T>(pending: Promise<T>) => pending.then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
async function reached(gate: ReturnType<typeof barrier>, pending: Promise<unknown>) {
  await Promise.race([gate.entered, pending.then(() => { throw new Error("Deploy settled before readiness barrier"); })]);
}
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  stopping = () => {};
  failRun = false; stopIgnored = false; keepOnRemove = new Set();
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "same-port-rollback-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake(); calls = []; containers = new Map(); contract = "7"; serial = 0;
  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "image" && args[1] === "inspect") return { ...ok, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: contract }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "run" && args.includes("--detach")) {
      if (failRun) { failRun = false; return { code: 1, stdout: "", stderr: "candidate run failed" }; }
      const id = (++serial).toString(16).padStart(64, "0");
      const runOptions = { ...options };
      const labels: Record<string, string> = {};
      args.forEach((arg, index) => { if (arg === "--label") { const [key, ...rest] = args[index + 1]!.split("="); labels[key!] = rest.join("="); } });
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, args, options: runOptions, labels });
      control.started(args, id, runOptions);
      return { ...ok, stdout: id };
    }
    if (args[0] === "rename") {
      const from = [...containers].find(([name, item]) => name === args[1] || item.id === args[1]);
      if (from) { containers.delete(from[0]); containers.set(args[2]!, from[1]); }
      return ok;
    }
    if (args[0] === "container" && args[1] === "ls") {
      const wanted = args.flatMap((arg, index) => args[index - 1] === "--filter" && arg.startsWith("label=") ? [arg.slice(6)] : []);
      const format = args[args.indexOf("--format") + 1]!;
      const byName = args.flatMap((arg, index) => args[index - 1] === "--filter" && arg.startsWith("name=") ? [arg.slice(5)] : []);
      if (wanted.length === 0 && !(byName.length > 0 && format.includes("{{.ID}}"))) return ok;
      const rows = [...containers].filter(([name]) => byName.every(part => name.includes(part))).filter(([, item]) => wanted.every(pair => item.labels[pair.slice(0, pair.indexOf("="))] === pair.slice(pair.indexOf("=") + 1)))
        .map(([name, item]) => format.replace("{{.ID}}", item.id).replace("{{.Names}}", name));
      return { ...ok, stdout: rows.join("\n") };
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .Config.Labels}}") return { ...ok, stdout: JSON.stringify(found[1].labels) };
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["GREETING=original", "OMEGA_SERVE_TOKEN=sha256:fixture-digest"]) };
      const item = found[1];
      return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: item.id, labels: item.labels })
        : format.includes("json .State") ? JSON.stringify({ Running: item.running, Status: item.running ? "running" : "exited",
          ExitCode: 1, FinishedAt: item.running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00Z" })
        : String(item.running) };
    }
    if (args[0] === "stop" && found) { stopping(); if (!stopIgnored) found[1].running = false; }
    if (args[0] === "start" && found) { found[1].running = true; control.started(found[1].args, found[1].id, found[1].options); }
    if (args[0] === "rm") {
      const targets = [...containers].filter(([name, item]) => args.includes(name) || args.includes(item.id));
      if (targets.some(([, item]) => keepOnRemove.has(item.id))) return { code: 1, stdout: "", stderr: "removal refused" };
      for (const [name] of targets) containers.delete(name);
    }
    return ok;
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

const ID = (n: number) => n.toString(16).padStart(64, "0");
const PARKED = `${OLD}-retired-`;
const failCandidateHealth = () => vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("Candidate is unhealthy"));
const realOwner = () => createHash("sha256").update(realpathSync(root)).digest("hex");
/** Deployments created through the fixture carry its stand-in owner; teardown checks the real one. */
const ownedByRoot = () => { for (const item of containers.values()) if (item.labels["org.omega.deploy.owner"] !== undefined) item.labels["org.omega.deploy.owner"] = realOwner(); };
/** A container left parked by a crash: renamed out of the way, stopped, carrying the labels of `of` (another deployment's, or none). */
function strand(suffix: string, id: number, labels: Record<string, string>) {
  containers.set(`${PARKED}${suffix}`, { id: ID(id), running: false, args: [], options: {} as DockerCallOptions, labels });
}
const ours = () => ({ ...containers.get(OLD)!.labels });
const removed = (id: string) => calls.some(args => args[0] === "rm" && args.at(-1) === id);
const stopped = (id: string) => calls.findIndex(args => args[0] === "stop" && args[1] === id);

describe("parked previous boots at the next deploy", () => {
  it("a parked container of this deployment that no revision records is stopped, proven dead and removed by id before the new deploy boots", async () => {
    await launch();
    strand("deadbeef", 90, ours());
    calls.length = 0;
    await launch();
    const stop = stopped(ID(90)), remove = calls.findIndex(args => args[0] === "rm" && args.at(-1) === ID(90));
    expect(stop).toBeGreaterThan(-1);
    expect(remove).toBeGreaterThan(stop);
    expect(calls.findIndex(args => args[0] === "container" && args.includes("{{json .State}}") && args.at(-1) === ID(90))).toBeGreaterThan(stop);
    expect(remove).toBeLessThan(calls.findIndex(args => args[0] === "run" && args.includes("--detach")));
    expect(containers.has(`${PARKED}deadbeef`)).toBe(false);
  });

  it("another deployment's parked container is never removed", async () => {
    await launch();
    strand("deadbeef", 90, { ...ours(), "org.omega.deploy.name": "other" });
    calls.length = 0;
    await launch();
    expect(removed(ID(90))).toBe(false);
    expect(stopped(ID(90))).toBe(-1);
    expect(containers.has(`${PARKED}deadbeef`)).toBe(true);
  });

  it("a parked container without our label is never removed by name", async () => {
    await launch();
    strand("deadbeef", 90, {});
    calls.length = 0;
    await launch();
    expect(removed(ID(90))).toBe(false);
    expect(stopped(ID(90))).toBe(-1);
    expect(containers.has(`${PARKED}deadbeef`)).toBe(true);
  });

  it("a labelled container that merely looks parked under another name pattern is left alone", async () => {
    await launch();
    containers.set("omega-deploy-fixture-front-retired-deadbeef", { id: ID(91), running: false, args: [], options: {} as DockerCallOptions, labels: ours() });
    calls.length = 0;
    await launch();
    expect(removed(ID(91))).toBe(false);
  });

  it("the container serving traffic and the recorded boot are never removed by the cleanup", async () => {
    await launch();
    const serving = readLocalRecord(root, NAME)!.managed!.containerId;
    strand("deadbeef", 90, ours());
    calls.length = 0;
    await launch();
    // Before the new deploy boots, the cleanup touches nothing but the parked container (the redeploy replaces the old boot only afterwards).
    const beforeBoot = calls.slice(0, calls.findIndex(args => args[0] === "run" && args.includes("--detach")));
    expect(beforeBoot.some(args => ["stop", "rm", "rename", "kill"].includes(args[0]!) && args.includes(serving))).toBe(false);
    expect(beforeBoot.some(args => args[0] === "rm" && args.includes(ID(90)))).toBe(true);
  });

  it("a parked container that cannot be proven dead is not removed", async () => {
    await launch();
    strand("deadbeef", 90, ours());
    containers.get(`${PARKED}deadbeef`)!.running = true;
    stopIgnored = true;
    calls.length = 0;
    await launch();
    expect(stopped(ID(90))).toBeGreaterThan(-1);
    expect(removed(ID(90))).toBe(false);
  });

  it("a crash after the replacement was consumed, before the parked boot was removed, leaves nothing parked after the next deploy", async () => {
    await launch();
    failCandidateHealth();
    keepOnRemove.add(ID(1));
    await expect(launch()).rejects.toThrow(/Revision 1 is serving again/);
    const parked = [...containers.keys()].filter(name => name.startsWith(PARKED));
    expect(parked).toHaveLength(1);
    keepOnRemove.clear();
    const serving = readLocalRecord(root, NAME)!.managed!.containerId;
    calls.length = 0;
    await launch();
    expect([...containers.keys()].filter(name => name.startsWith(PARKED))).toEqual([]);
    const beforeBoot = calls.slice(0, calls.findIndex(args => args[0] === "run" && args.includes("--detach")));
    expect(beforeBoot.some(args => ["stop", "rm", "rename", "kill"].includes(args[0]!) && args.includes(serving))).toBe(false);
  });
});

describe("parked previous boots at teardown", () => {
  it.each([false, true])("teardown (keep data: %s) removes the deployment's parked container found by label, with the live one", async keepData => {
    await launch();
    strand("deadbeef", 90, ours());
    ownedByRoot();
    const live = containers.get(OLD)!.id;
    calls.length = 0;
    const report = await teardownLocalDocker({ projectRoot: root, name: NAME, docker, keepData });
    const removal = calls.find(args => args[0] === "rm" && args.includes(ID(90)))!;
    expect(removal).toBeDefined();
    expect(removal).toContain(live);
    expect(report.containers).toContain(`${PARKED}deadbeef`);
    expect(containers.size).toBe(0);
  });

  it("teardown never removes a parked-looking container that does not carry the deployment's labels", async () => {
    await launch();
    strand("deadbeef", 90, {});
    ownedByRoot();
    calls.length = 0;
    await teardownLocalDocker({ projectRoot: root, name: NAME, docker });
    expect(removed(ID(90))).toBe(false);
    expect(calls.some(args => args[0] === "rm" && args.includes(ID(90)))).toBe(false);
    expect(containers.has(`${PARKED}deadbeef`)).toBe(true);
  });

  it("teardown never removes another deployment's parked container", async () => {
    await launch();
    strand("deadbeef", 90, { ...ours(), "org.omega.deploy.name": "other" });
    ownedByRoot();
    calls.length = 0;
    await teardownLocalDocker({ projectRoot: root, name: NAME, docker });
    expect(calls.some(args => args[0] === "rm" && args.includes(ID(90)))).toBe(false);
  });

  it("a crash with a parked boot left, then teardown, leaves no container of the deployment and never needs the parked name", async () => {
    await launch();
    failCandidateHealth();
    keepOnRemove.add(ID(1));
    await expect(launch()).rejects.toThrow();
    keepOnRemove.clear();
    ownedByRoot();
    await teardownLocalDocker({ projectRoot: root, name: NAME, docker });
    expect(containers.size).toBe(0);
  });
});
