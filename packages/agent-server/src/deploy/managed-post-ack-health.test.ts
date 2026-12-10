// Deterministic Docker/control simulation; record writes are real. Cloud execution only.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { readLocalRecord, type PendingCutover } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async original => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  assertLocalNamespaceOwner: vi.fn(async () => "fixture-owner"), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "fixture", OLD = "omega-deploy-fixture-r1", CANDIDATE = "omega-deploy-fixture-r2";
const OK = { code: 0, stdout: "", stderr: "" };
const runLabels = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, i) => {
  if (args[i - 1] !== "--label") return [];
  const at = arg.indexOf("=");
  return [[arg.slice(0, at), arg.slice(at + 1)]];
}));
let root: string, docker: DockerRunner, calls: string[][];
let control: ReturnType<typeof controlExecFake>;
let containers: Map<string, { id: string; running: boolean }>;
const launch = (port = 18451, managed = true) => deployLocalDocker({
  projectPath: root, name: NAME, port, docker, healthTimeoutMs: 1,
  ...(managed ? { managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } } : {})
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "post-ack-health-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  calls = []; containers = new Map(); control = controlExecFake();
  const labelsById = new Map<string, Record<string, string>>();
  let serial = 0;
  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "image" && args[1] === "inspect") return { ...OK, stdout: JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"]
    } }]) };
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true });
      labelsById.set(id, runLabels(args));
      control.started(args, id, options);
      return { ...OK, stdout: id };
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      // Docker reports the labels the fake container was run with (managed, prefix, name, revision and the owner
      // assertLocalNamespaceOwner returns), so the plain-deploy live-container check sees this deployment's own container.
      return { ...OK, stdout: format.includes(".Id") ? JSON.stringify({ id: found[1].id, labels: labelsById.get(found[1].id) ?? {} }) : String(found[1].running) };
    }
    if (args[0] === "stop" && found) found[1].running = false;
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return OK;
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

it("a post-ack candidate health failure keeps the reservation and the old revision current", async () => {
  await launch();
  const old = readLocalRecord(root, NAME)!;
  let reservation: PendingCutover | undefined;
  control.hooks.afterActivate = async () => { reservation = readLocalRecord(root, NAME)?.pendingCutover; };
  vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("Candidate serving health failed"));
  calls.length = 0;
  await expect(launch(18452)).rejects.toThrow(/reconcil/i);
  expect(reservation).toBeDefined();
  expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, port: 18451, managed: old.managed, pendingCutover: reservation });
  expect(readLocalRecord(root, NAME)?.generation).toBe(reservation!.expectedRecordGeneration + 1);
  expect(containers.get(OLD)).toEqual({ id: old.managed!.containerId, running: true });
  expect(containers.get(CANDIDATE)).toEqual({ id: reservation!.candidateContainerId, running: true });
  expect(control.active(reservation!.candidateContainerId)).toBe(true);
  expect(calls.filter(args => ["stop", "start", "rm", "logs"].includes(args[0]!))).toEqual([]);
});

it("post-ack strict entry failure cannot consume the reservation", async () => {
  await launch();
  const old = readLocalRecord(root, NAME)!;
  vi.mocked(fetch).mockImplementation(async () => Response.json({ entries: [] }));
  calls.length = 0;
  await expect(launch(18452)).rejects.toThrow(/reconcil/i);
  expect(readLocalRecord(root, NAME)).toMatchObject({ current: 1, managed: old.managed,
    pendingCutover: { candidateContainerId: containers.get(CANDIDATE)!.id, previous: old.managed } });
  expect(calls.filter(args => ["stop", "start", "rm"].includes(args[0]!))).toEqual([]);
});

it("without managedRevision a contract-7 runtime deploys on the legacy path", async () => {
  await launch(18451, false);
  expect(calls.filter(args => args[0] === "run" && args.includes("--detach"))[0]).not.toContain("--revision-mode");
  expect(readLocalRecord(root, NAME)?.managed).toBeUndefined();
  expect(calls.some(args => args[0] === "exec")).toBe(false);
  await launch();
  expect(readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration).toBe(1);
  expect(calls.filter(args => args[0] === "run" && args.includes("--detach")).at(-1)).toContain("--revision-mode");
  calls.length = 0;
  await launch(18452, false);
  expect(readLocalRecord(root, NAME)?.managed).toBeUndefined();
  expect(calls.some(args => args[0] === "exec")).toBe(false);
  const run = calls.findIndex(args => args[0] === "run" && args.includes("--detach"));
  expect(calls[run]).not.toContain("--revision-mode");
  const stop = calls.findIndex(args => args[0] === "stop");
  expect(stop).toBeGreaterThanOrEqual(0);
  expect(stop).toBeLessThan(run);
});
