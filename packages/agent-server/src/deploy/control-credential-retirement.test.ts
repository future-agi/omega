// Deterministic lifecycle checks using the existing scripted Docker seam; cloud execution only.
// Docker/control responses are simulated, while credential files and record generations are real.
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { deployLocalDocker } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import * as records from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { mintRevisionControlCredential } from "../serve/token.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));

const NAME = "fixture", OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
type Labels = Record<string, string>;
const labelsFrom = (args: readonly string[]): Labels => Object.fromEntries(
  args.flatMap((arg, index) => arg === "--label" ? [args[index + 1]!.split(/=(.*)/s).slice(0, 2)] : [])
);
let temporary: string, projectSerial: number;
beforeEach(async () => {
  vi.clearAllMocks();
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "credential-retirement-"));
  projectSerial = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(temporary, { recursive: true, force: true }); });

async function fixture() {
  const root = path.join(temporary, String(++projectSerial));
  await cp(FIXTURE, root, { recursive: true });
  // Adapted from local-docker-ownership.test.ts: retain real namespace checks and captured-ID removal.
  const calls: string[][] = [], control = controlExecFake();
  const containers = new Map<string, { labels: Labels; id: string; running: boolean }>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const state = { failRemove: false };
  let serial = 0;
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6), key = filter.slice(6, at);
    return Object.hasOwn(labels, key) && labels[key] === filter.slice(at + 1);
  });
  const wrapped = control.wrap(async (args) => {
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") return result(JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"]
    } }]));
    if (args[0] === "image" && ["ls", "rm", "prune"].includes(args[1]!)) return OK;
    if (args[0] === "container" && args[1] === "ls") {
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), createdAt: `created-${++serial}` });
      return result(name);
    }
    if (args[0] === "volume" && args[1] === "inspect") {
      const volume = volumes.get(args.at(-1)!);
      if (!volume) return { code: 1, stdout: "", stderr: "No such volume" };
      return result(JSON.stringify(args[args.indexOf("--format") + 1]!.includes(".CreatedAt") ? volume : volume.labels));
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0");
      containers.set(args[args.indexOf("--name") + 1]!, { labels: labelsFrom(args), id, running: true });
      return result(id);
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args.at(-1)!}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .State}}") return result(JSON.stringify({
        Running: found[1].running, Status: found[1].running ? "running" : "exited", ExitCode: found[1].running ? 0 : 137,
        FinishedAt: found[1].running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00.000Z"
      }));
      if (format.includes(".Id")) return result(JSON.stringify({ id: found[1].id, labels: found[1].labels }));
      if (format.includes("Labels")) return result(JSON.stringify(found[1].labels));
      if (format.includes(".State.Status")) return result(found[1].running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${found[1].running} 0` : String(found[1].running));
    }
    if (args[0] === "stop" || args[0] === "start") { if (found) found[1].running = args[0] === "start"; return OK; }
    if (args[0] === "rm") {
      if (state.failRemove) return { code: 1, stdout: "", stderr: "Simulated removal failure" };
      for (const ref of args.slice(1)) for (const [name, item] of containers) {
        if (name === ref || item.id === ref) containers.delete(name);
      }
      return OK;
    }
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected scripted Docker operation: ${args[0]} ${args[1]}`);
  });
  const docker: DockerRunner = loopbackGateFake(async (args, options) => { calls.push([...args]); return wrapped(args, options); });
  const launch = (port = 18451) => deployLocalDocker({ projectPath: root, name: NAME, port, docker, healthTimeoutMs: 1,
    managedRevision: { expectedAdmissionGeneration: records.readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
  const hasCredential = (revision: number) => existsSync(records.controlCredentialFileOf(root, NAME, revision));
  return { root, docker, launch, hasCredential, calls, containers, volumes, control, state };
}

it("a retired revision loses its control credential file", async () => {
  for (const port of [18451, 18452]) {
    const test = await fixture();
    await test.launch();
    const oldId = test.containers.get("omega-deploy-fixture-r1")!.id;
    expect(test.hasCredential(1)).toBe(true);
    await test.launch(port);
    expect(test.calls).toContainEqual(["rm", "--force", oldId]);
    expect(test.containers.has("omega-deploy-fixture-r1")).toBe(false);
    expect(test.hasCredential(1)).toBe(false);
    expect(test.hasCredential(2)).toBe(true);
    expect(records.readLocalRecord(test.root, NAME)?.current).toBe(2);
  }
  for (const failure of ["ready", "compensated"] as const) {
    const test = await fixture();
    await test.launch();
    const oldId = test.containers.get("omega-deploy-fixture-r1")!.id;
    if (failure === "ready") test.control.hooks.ready = async () => { throw new Error("Candidate not ready"); };
    else {
      test.control.hooks.afterActivate = async id => {
        [...test.containers.values()].find(item => item.id === id)!.running = false;
        throw new Error("Activation response lost");
      };
      test.control.hooks.state = async id => { if (id !== oldId) throw new Error("Candidate dead"); };
    }
    await expect(test.launch(18452)).rejects.toThrow();
    const candidateId = [...test.control.boots.keys()].find(id => id !== oldId)!;
    expect(test.calls).toContainEqual(["rm", "--force", candidateId]);
    expect(test.hasCredential(2)).toBe(false);
    expect(test.hasCredential(1)).toBe(true);
    expect(records.readLocalRecord(test.root, NAME)?.current).toBe(1);
    expect(records.readLocalRecord(test.root, NAME)?.pendingCutover).toBeUndefined();
  }
  const remove = (records as typeof records & { removeControlCredential?: (root: string, name: string, revision: number) => void }).removeControlCredential;
  expect(typeof remove).toBe("function");
  expect(() => remove!(temporary, NAME, 99)).not.toThrow();
});

it("the current and pending revisions keep their control credential files", async () => {
  // A competing writer wins between control readiness and this attempt's reservation.
  // The loser removes only its captured ID and must re-read which credential files are still referenced.
  for (const held of ["unreferenced", "current", "pending"] as const) {
    const test = await fixture();
    await test.launch();
    test.control.hooks.ready = async id => {
      const record = records.readLocalRecord(test.root, NAME)!;
      if (held === "pending") {
        records.reservePendingCutover(test.root, NAME, record.generation!, {
          operationId: "competing-cutover", runtime: test.control.boots.get(id)!.runtime,
          expectedAdmissionGeneration: record.managed!.receipt.committedAdmissionGeneration
        }, id, record.managed!.controlUrl);
      } else {
        records.writeLocalRecord(test.root, { ...record, ...(held === "current" ? { current: 2 } : {}) }, record.generation);
      }
    };
    await expect(test.launch(18452)).rejects.toThrow(/stale|generation|superseded/i);
    const removed = test.calls.filter(args => args[0] === "rm");
    expect(removed).toHaveLength(1);
    expect(removed[0]![2]).toMatch(/^[0-9a-f]{64}$/);
    expect(test.hasCredential(1)).toBe(true);
    expect(test.hasCredential(2)).toBe(held !== "unreferenced");
    expect(records.readLocalRecord(test.root, NAME)?.current).toBe(held === "current" ? 2 : 1);
    if (held === "pending") expect(records.readLocalRecord(test.root, NAME)?.pendingCutover?.runtime.revision).toBe(2);
  }
  const pending = await fixture();
  await pending.launch();
  pending.control.hooks.afterActivate = async () => { throw new Error("Activation response lost"); };
  pending.control.hooks.state = async () => { throw new Error("State unavailable"); };
  await expect(pending.launch(18452)).rejects.toThrow(/reconcil/);
  expect(records.readLocalRecord(pending.root, NAME)?.pendingCutover?.runtime.revision).toBe(2);
  expect(pending.hasCredential(1)).toBe(true);
  expect(pending.hasCredential(2)).toBe(true);
  expect(pending.containers.size).toBe(2);
  expect(pending.calls.filter(args => args[0] === "rm")).toEqual([]);

  // A failed Docker removal is not evidence that a boot has retired.
  for (const failReady of [false, true]) {
    const test = await fixture();
    await test.launch();
    test.state.failRemove = true;
    if (failReady) test.control.hooks.ready = async () => { throw new Error("Candidate not ready"); };
    if (failReady) await expect(test.launch(18452)).rejects.toThrow();
    else await test.launch(18452);
    expect(test.hasCredential(1)).toBe(true);
    expect(test.hasCredential(2)).toBe(true);
    expect(test.containers.size).toBe(2);
  }
});

it("keep-data teardown removes every control credential file", async () => {
  for (const recordState of ["present", "lost", "pending"] as const) {
    const test = await fixture();
    const deployed = await test.launch();
    if (recordState === "pending") {
      test.control.hooks.afterActivate = async () => { throw new Error("Activation response lost"); };
      test.control.hooks.state = async () => { throw new Error("State unavailable"); };
      await expect(test.launch(18452)).rejects.toThrow(/reconcil/);
    }
    const directory = records.recordDirectory(test.root, NAME);
    records.writeControlCredential(test.root, NAME, 17, mintRevisionControlCredential());
    records.writeControlCredential(test.root, "other-deployment", 1, mintRevisionControlCredential());
    const decoy = path.join(directory, "control-r1.credential.backup");
    const orphan = path.join(directory, "control-rorphan.credential");
    await writeFile(decoy, "unrelated fixture file");
    await writeFile(orphan, "obsolete fixture file");
    if (recordState === "lost") await rm(path.join(directory, "deployment.json"));
    const report = await teardownLocalDocker({ projectRoot: test.root, name: NAME, keepData: true, docker: test.docker });
    expect(report.keptData).toBe(true);
    expect(test.containers.size).toBe(0);
    expect(test.hasCredential(1)).toBe(false);
    expect(test.hasCredential(2)).toBe(false);
    expect(test.hasCredential(17)).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(decoy)).toBe(true);
    expect(existsSync(records.controlCredentialFileOf(test.root, "other-deployment", 1))).toBe(true);
    expect(existsSync(deployed.tokenFile)).toBe(true);
    expect(test.volumes.has(deployed.volume)).toBe(true);
    if (recordState !== "lost") expect(records.readLocalRecord(test.root, NAME)?.current).toBeNull();
    await expect(teardownLocalDocker({ projectRoot: test.root, name: NAME, keepData: true, docker: test.docker })).resolves.toMatchObject({ keptData: true });
  }
  const empty = await fixture();
  await expect(teardownLocalDocker({ projectRoot: empty.root, name: NAME, keepData: true, docker: empty.docker })).resolves.toMatchObject({ keptData: true });
});

it("TEARDOWN-KEEP-DATA-REVISION-LOGS keep-data teardown removes every kept revision log, which holds a revision's raw output", async () => {
  const test = await fixture();
  await test.launch();
  const directory = records.recordDirectory(test.root, NAME);
  const logs = ["revision-r1.log", "revision-r12.log", `revision-r2.log.${process.pid}.tmp`];
  for (const file of logs) await writeFile(path.join(directory, file), "Error: API_KEY=not-a-real-value\n");
  const decoy = path.join(directory, "revision-notes.txt");
  await writeFile(decoy, "unrelated fixture file");
  await teardownLocalDocker({ projectRoot: test.root, name: NAME, keepData: true, docker: test.docker });
  for (const file of logs) expect(existsSync(path.join(directory, file)), file).toBe(false);
  expect(existsSync(decoy)).toBe(true);
});
