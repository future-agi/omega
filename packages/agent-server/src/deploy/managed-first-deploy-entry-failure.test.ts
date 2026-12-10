// A first managed deploy whose entry fails to load (walk-lead gdqacon, Console-on-Core step 6): it used to keep its bootstrap
// reservation ("Bootstrap outcome unknown; container retained for reconciliation."), never name the entry, and every later deploy
// looped on the same line while env set, rollback and stop were refused. Now the failed boot is stopped by id and proven dead, its
// reservation is released at the generation it committed, the failure names the entry and its cause, and the next deploy goes on.
// Same deterministic Docker/control simulation as managed-same-port-rollback.test.ts, with the loopback gate answered as a local
// daemon would (testing/loopback-gate-fake.ts) so the entries check reads the fake /studio/v1/entries. Cloud execution only.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { LABELS, readLocalRecord } from "./local-record.js";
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
  // The owner a real namespace check derives (the sha256 of the project's real path), so a boot carries the owner the proof checks.
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, root: string) => createHash("sha256").update(realpathSync(root)).digest("hex")), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const NAME = "fixture";
const imageIdOf = (ref: string) => `sha256:${createHash("sha256").update(ref).digest("hex")}`;
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let calls: string[][];
let containers: Map<string, { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions }>;
let contract: string;
let serial: number;
let stopping: () => void;
let failRun: boolean;
let stopIgnored: boolean;
let entryFails: boolean;
const ok = { code: 0, stdout: "", stderr: "" };
const runLabels = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, i) => {
  if (args[i - 1] !== "--label") return [];
  const at = arg.indexOf("=");
  return [[arg.slice(0, at), arg.slice(at + 1)]];
}));
const launch = (port = 18451, extra: Partial<LocalDockerDeployOptions> = {}) => deployLocalDocker({ projectPath: root, name: NAME, port, docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 }, ...extra });
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  stopping = () => {};
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "5".repeat(64));
  failRun = false; stopIgnored = false; entryFails = false;
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "first-deploy-entry-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake(); calls = []; containers = new Map(); contract = "7"; serial = 0;
  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "image" && args[1] === "inspect") {
      // A revision image a deploy built carries the labels the deploy gives it (bundle, revision, name, prefix, owner).
      const ref = args.at(-1)!, format = args.includes("--format") ? args[args.indexOf("--format") + 1]! : "";
      const entry = readLocalRecord(root, NAME)?.revisions.find(item => item.image === ref && ref === `omega-deploy-${NAME}:r${item.revision}`);
      const built = entry === undefined ? undefined : { [LABELS.managed]: "local-docker", [LABELS.bundle]: entry.bundleSha256, [LABELS.revision]: String(entry.revision),
        [LABELS.name]: NAME, [LABELS.prefix]: "omega-deploy", [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex") };
      if (built !== undefined && format.includes(".Config.Labels")) return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: imageIdOf(ref), labels: built }) : JSON.stringify(built) };
    }
    if (args[0] === "image" && args[1] === "inspect") return { ...ok, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: contract }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "run" && args.includes("--detach")) {
      if (failRun) { failRun = false; return { code: 1, stdout: "", stderr: "candidate run failed" }; }
      const id = (++serial).toString(16).padStart(64, "0");
      const runOptions = { ...options };
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, args, options: runOptions });
      control.started(args, id, runOptions);
      return { ...ok, stdout: id };
    }
    if (args[0] === "rename") {
      const from = [...containers].find(([name, item]) => name === args[1] || item.id === args[1]);
      if (from) { containers.delete(from[0]); containers.set(args[2]!, from[1]); }
      return ok;
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["GREETING=original", "OMEGA_SERVE_TOKEN=sha256:fixture-digest"]) };
      const item = found[1];
      // The labels Docker reports are the ones the fake container was run with (managed, prefix, name, revision and the owner
      // assertLocalNamespaceOwner returns), so the plain-deploy live-container check sees this deployment's own container.
      return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: item.id, image: imageIdOf(item.args.find(arg => arg.startsWith(`omega-deploy-${NAME}:r`)) ?? ""), labels: runLabels(item.args) })
        : format.includes("json .State") ? JSON.stringify({ Running: item.running, Status: item.running ? "running" : "exited",
          ExitCode: 1, FinishedAt: item.running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00Z" })
        : String(item.running) };
    }
    if (args[0] === "stop" && found) { stopping(); if (!stopIgnored) found[1].running = false; }
    if (args[0] === "start" && found) { found[1].running = true; control.started(found[1].args, found[1].id, found[1].options); }
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return ok;
  };
  docker = loopbackGateFake(docker);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: entryFails
    ? [{ id: "greet", status: "ready", loadError: null }, { id: "remember", status: "error", loadError: { code: "module_failed", message: "Cannot find module './remember.js'", hint: "Set REMEMBER_STORE_URL" } }]
    : [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

const ID = (n: number) => n.toString(16).padStart(64, "0");
const runs = () => calls.filter(args => args[0] === "run" && args.includes("--detach"));
const generationArg = (args: readonly string[]) => Number(args[args.indexOf("--revision-admission-generation") + 1]);

const NAMED = /agent remember did not load \(module_failed\): Cannot find module '\.\/remember\.js'\. Next step: Set REMEMBER_STORE_URL/;
const running = () => [...containers.values()].filter(item => item.running);

describe("first managed deploy with an entry that fails to load", () => {
  it("FIRST-DEPLOY-ENTRY-FAILS: names the entry and its cause, stops its boot by id and holds no reservation", async () => {
    entryFails = true;
    const failure = await launch().then(() => undefined, (error: unknown) => error as Error);
    expect(failure?.message).toMatch(NAMED);
    expect(failure?.message).not.toMatch(/Bootstrap outcome unknown/);
    const record = readLocalRecord(root, NAME)!;
    expect(record.pendingBootstrap).toBeUndefined();
    expect(record.current).toBeNull();
    expect(calls).toContainEqual(["stop", ID(1)]);
    expect(running()).toEqual([]);
  });

  it("FIRST-DEPLOY-NEXT-DEPLOY: the next deploy is not refused; with the entry fixed it goes live above the generation the failed boot committed", async () => {
    entryFails = true;
    await expect(launch()).rejects.toThrow(NAMED);
    entryFails = false;
    await expect(launch()).resolves.toBeDefined();
    const record = readLocalRecord(root, NAME)!;
    expect(record.pendingBootstrap).toBeUndefined();
    expect(record.current).toBe(2);
    expect(runs().map(generationArg)).toEqual([0, 1]);
  });

  it("FIRST-DEPLOY-STILL-FAILING: a second deploy with the entry still broken fails the same named way, never in a loop", async () => {
    entryFails = true;
    await expect(launch()).rejects.toThrow(NAMED);
    await expect(launch()).rejects.toThrow(NAMED);
    expect(readLocalRecord(root, NAME)?.pendingBootstrap).toBeUndefined();
    expect(running()).toEqual([]);
  });

  it("FIRST-DEPLOY-UNPROVEN: a failed first boot that cannot be proven dead still keeps its reservation (outcome unknown)", async () => {
    entryFails = true;
    stopIgnored = true;
    await expect(launch()).rejects.toThrow(/Bootstrap outcome unknown/);
    expect(readLocalRecord(root, NAME)?.pendingBootstrap).toMatchObject({ revision: 1, candidateContainerId: ID(1) });
  });

  it("FIRST-DEPLOY-RECONCILE: a held reservation whose boot committed and whose entry fails is stopped and released by the next deploy, which goes on", async () => {
    // The state an earlier build left: the failed first boot could not be proven dead, so its reservation was kept.
    entryFails = true;
    stopIgnored = true;
    await expect(launch()).rejects.toThrow(/Bootstrap outcome unknown/);
    stopIgnored = false;
    // The next deploy reads the boot's receipt, finds the entry failing, stops it and releases the reservation; its own boot then
    // fails the same named way (the entry is still broken), not "outcome unknown".
    await expect(launch()).rejects.toThrow(NAMED);
    expect(calls).toContainEqual(["stop", ID(1)]);
    expect(readLocalRecord(root, NAME)?.pendingBootstrap).toBeUndefined();
    entryFails = false;
    await expect(launch()).resolves.toBeDefined();
    expect(readLocalRecord(root, NAME)?.current).toBe(3);
  });
});
