// A deployer killed after a managed cutover commits, before it stops and removes the previous boot, must not leak that
// boot: the commit names it as retired, and the next deploy stops and removes it by its exact id before it builds.
// Evidence class: scripted Docker simulation, NOT live Docker proof. Real deployLocalDocker orchestration, real record
// files and CAS; Docker, the in-container control endpoint (testing/control-exec-fake.ts) and HTTP health are simulated.
// The last test uses real in-process servers over one real SQLite store (no Docker) for the old boot's ownership fence.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as serving from "../serve/agent-server.js";
import { prepareManagedRevisionServer } from "../serve/managed-revision-server.js";
import { mintRevisionControlCredential, revisionControlDigest } from "../serve/token.js";
import type * as A from "./deployment-authority.js";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import * as records from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = records.DEFAULT_RESOURCE_PREFIX;
const NAMES = records.localNames(PREFIX, NAME);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
type Labels = Record<string, string>;
type Record_ = records.LocalDeploymentRecord & { retiring?: { revision: number; containerId: string } };
const read = () => records.readLocalRecord(root, NAME) as Record_ | undefined;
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

// Trimmed from a6-case4-activation-failure-restores.test.ts: immutable container ids, a dead-container overlay and
// per-call overrides, without the restart-policy incarnation machinery.
function scriptedDocker() {
  const calls: string[][] = [];
  const control = controlExecFake();
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id: string }>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const images = new Map<string, string>();
  const overrides: Array<(args: readonly string[]) => DockerResult | undefined> = [];
  let identity = 0;
  const nextId = () => (++identity).toString(16).padStart(64, "0");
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
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    for (const override of overrides) { const hit = override(args); if (hit) return hit; }
    if (args[0] === "update" && args[1] === "--restart" && args.length === 4) {
      const target = [...containers.values()].find((item) => item.id === args[3]);
      return target ? result(target.id) : { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args[3]}` };
    }
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) return result(JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Config: { Labels: {
        [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT
      }, Env: ["NODE_VERSION=22.23.3"] } }]));
      const image = [...images].find(([tag, id]) => tag === args.at(-1) || id === args.at(-1));
      if (!image) return { code: 1, stdout: "", stderr: "No such image" };
      return result(JSON.stringify({ id: image[1], labels: { [records.LABELS.prefix]: PREFIX, [records.LABELS.name]: NAME }, tags: [image[0]] }));
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result([...images].map(([tag, id]) => format === "{{.Tag}}" ? tag.split(":")[1]! : format === "{{.ID}}" ? id : tag).join("\n"));
    }
    if (args[0] === "build") { images.set(args[args.indexOf("--tag") + 1]!, `sha256:${nextId()}`); return OK; }
    if (args[0] === "container" && args[1] === "ls") {
      return result([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    }
    if (args[0] === "container" && args[1] === "inspect" && args.includes("{{.HostConfig.RestartPolicy.Name}}")) {
      const item = [...containers.values()].find((value) => value.id === args.at(-1));
      return item ? result("unless-stopped") : { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args.at(-1)}` };
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const ref = args.at(-1)!;
      const item = args[0] === "container" ? containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref) : volumes.get(ref);
      if (!item) return { code: 1, stdout: "", stderr: `No such ${args[0]}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".Id") && "id" in item) return result(JSON.stringify({ id: item.id, labels: item.labels }));
      if (format.includes(".CreatedAt") && "createdAt" in item) return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      const running = "running" in item && item.running;
      if (format.includes("json .State")) return result(JSON.stringify({ Status: running ? "running" : "exited", Running: running, ExitCode: 0,
        FinishedAt: running ? "0001-01-01T00:00:00Z" : "2026-11-18T00:00:00Z" }));
      if (format.includes(".State.Status")) return result(running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), createdAt: `created-${nextId()}` });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return result(JSON.stringify(SBOM));
    if (args[0] === "run" && args.includes("--detach")) {
      const id = nextId();
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels: labelsFrom(args), running: true, port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1]), id
      });
      control.started(args, id, options);
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const ref = args.at(-1)!;
      const item = containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref);
      if (item) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) for (const [name, item] of containers) if (name === ref || item.id === ref) containers.delete(name);
      return OK;
    }
    if (args[0] === "image" && args[1] === "rm") {
      for (const ref of args.slice(2)) for (const [tag, id] of images) if (tag === ref || id === ref) images.delete(tag);
      return OK;
    }
    if (args[0] === "image" && args[1] === "prune") return OK;
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected scripted Docker operation: ${args[0]} ${args[1]}`);
  };
  return {
    docker: loopbackGateFake(docker), calls, containers, control, overrides,
    fetch(input: string) {
      const url = new URL(input);
      const live = [...containers.values()].find((item) => item.running && item.port === Number(url.port));
      if (!live || !control.active(live.id)) return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      return new Response(JSON.stringify(url.pathname === "/health"
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: Number(live.labels[records.LABELS.revision]) } }
        : { entries: [{ id: "greet", status: "ready", loadError: null }] }), { status: 200 });
    }
  };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof scriptedDocker>;
const probe: typeof waitForHealth = async (base, options = {}) => {
  const response = fake.fetch(`${base}/health`);
  const body = await response.json();
  if (response.status !== 200 || body.deployment?.revision !== options.revision) throw new Error("Scripted candidate not ready");
  return body;
};
beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "a6-kill-window-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = scriptedDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(probe);
});
// These tests pin the default-on lifecycle: the variable is unset, whatever the ambient environment holds.
beforeEach(() => { vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", undefined as unknown as string); });
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = (port: number, log?: (line: string) => void) => deployLocalDocker({ projectPath: root, docker: fake.docker, port,
  ...(log === undefined ? {} : { log }),
  managedRevision: { expectedAdmissionGeneration: read()?.managed?.receipt?.committedAdmissionGeneration ?? 0 } });
const NEXT_DEPLOY = " The next deploy removes the retired boot before it builds.";
const touches = (args: readonly string[], refs: readonly string[]) => args.slice(1).some((arg) => refs.includes(arg));
const lifecycle = (refs: readonly string[]) => fake.calls.filter((args) => ["stop", "start", "rm", "kill", "update"].includes(args[0]!) && touches(args, refs));
const killedAt = (id: string) => (args: readonly string[]): DockerResult | undefined => {
  if (args[0] === "stop" && args.at(-1) === id) throw new Error("Deployer killed before it stopped the previous boot");
  return undefined;
};

/** Revision 2 committed live beside revision 1, and the deployer was killed before it stopped revision 1. */
async function killedAfterParallelCommit() {
  await deploy(18080);
  const oldId = fake.containers.get(NAMES.container(1))!.id;
  const credential = records.readControlCredential(root, NAME, 1);
  expect(credential).toMatch(/^revision-control-/);
  fake.overrides.push(killedAt(oldId));
  const lines: string[] = [];
  const outcome = await deploy(18081, (line) => lines.push(line)).then(() => undefined, (error: unknown) => error);
  fake.overrides.length = 0;
  const record = read()!;
  expect(record).toMatchObject({ current: 2 });
  expect(record.managed?.containerId).toBe(fake.containers.get(NAMES.container(2))!.id);
  expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true });
  fake.calls.length = 0;
  return { oldId, credential, liveId: record.managed!.containerId, outcome, lines };
}

describe("a cutover-window kill does not leak the previous managed boot", () => {
  it("the cutover commit names the previous boot as retired in the same write that moves authority", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    const file = path.join(records.recordDirectory(root, NAME), "deployment.json");
    let committed: Record_ | undefined;
    // docker update is the first step after the commit: read the record exactly as that write left it.
    fake.overrides.push((args) => { if (args[0] === "update" && committed === undefined) committed = JSON.parse(readFileSync(file, "utf8")); return undefined; });
    await deploy(18081);
    expect(committed?.current).toBe(2);
    expect(committed?.managed?.containerId).toBe(fake.containers.get(NAMES.container(2))!.id);
    expect(Object.hasOwn(committed!, "pendingCutover")).toBe(false);
    expect(committed?.retiring).toEqual({ revision: 1, containerId: oldId });
    // The deploy then removed the retired boot by its exact id and forgot it.
    expect(fake.containers.has(NAMES.container(1))).toBe(false);
    expect(Object.hasOwn(read()!, "retiring")).toBe(false);
    expect(records.readControlCredential(root, NAME, 1)).toBeUndefined();
  });

  it("a failed removal of the retired boot after a committed parallel cutover is a warning; the deploy still succeeds", async () => {
    const { oldId, outcome, lines } = await killedAfterParallelCommit();
    expect(outcome).toBeUndefined();
    expect(lines.filter((line) => line.startsWith("Warning: revision 2 is live."))).toEqual([
      `Warning: revision 2 is live. Deployer killed before it stopped the previous boot${NEXT_DEPLOY}`]);
    expect(read()?.retiring).toEqual({ revision: 1, containerId: oldId });
  });

  it("a same-deploy failed removal of the retired boot after a committed parallel cutover is one warning naming the id; the deploy succeeds and keeps the marker", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    fake.overrides.push((args) => args[0] === "rm" && args.at(-1) === oldId
      ? { code: 1, stdout: "", stderr: "Error response from daemon: removal of container is already in progress" } : undefined);
    const lines: string[] = [];
    expect(await deploy(18081, (line) => lines.push(line))).toMatchObject({ revision: 2, previousRevision: 1 });
    expect(lines.filter((line) => line.startsWith("Warning"))).toEqual([`Warning: revision 2 is live. Retired revision 1 container ${oldId} ` +
      `could not be removed; run: docker rm --force ${oldId}, then deploy again.${NEXT_DEPLOY}`]);
    expect(read()).toMatchObject({ current: 2, retiring: { revision: 1, containerId: oldId } });
    expect([...fake.containers.values()].some((item) => item.id === oldId)).toBe(true);
  });

  it("the retired boot is stopped with the drain timeout its revision was started with, in the same deploy and after a kill", async () => {
    const drained = (port: number, drainTimeoutS: number, log?: (line: string) => void) => deployLocalDocker({ projectPath: root, docker: fake.docker, port, drainTimeoutS,
      ...(log === undefined ? {} : { log }),
      managedRevision: { expectedAdmissionGeneration: read()?.managed?.receipt?.committedAdmissionGeneration ?? 0 } });
    await drained(18080, 45);
    const firstId = fake.containers.get(NAMES.container(1))!.id;
    await drained(18081, 90);
    expect(lifecycle([firstId, NAMES.container(1)])).toEqual([["stop", "--time", "45", firstId], ["rm", "--force", firstId]]);
    const secondId = fake.containers.get(NAMES.container(2))!.id;
    fake.overrides.push(killedAt(secondId));
    // Same-deploy: the kill is a warning and the deploy succeeds, keeping the marker (as in killedAfterParallelCommit).
    const lines: string[] = [];
    await expect(drained(18082, 20, (line) => lines.push(line))).resolves.toMatchObject({ revision: 3, previousRevision: 2 });
    expect(lines.filter((line) => line.startsWith("Warning: revision 3 is live."))).toHaveLength(1);
    fake.overrides.length = 0;
    expect(read()?.retiring).toEqual({ revision: 2, containerId: secondId });
    fake.calls.length = 0;
    await drained(18083, 20);
    expect(lifecycle([secondId, NAMES.container(2)])).toEqual([["stop", "--time", "90", secondId], ["rm", "--force", secondId]]);
  });

  it("the retired boot's stop is announced first, with the revision and the drain window", async () => {
    const drained = (port: number, drainTimeoutS: number, log: (line: string) => void) => deployLocalDocker({ projectPath: root, docker: fake.docker, port, drainTimeoutS, log,
      managedRevision: { expectedAdmissionGeneration: read()?.managed?.receipt?.committedAdmissionGeneration ?? 0 } });
    const lines: string[] = [];
    let announcedBeforeStop: boolean | undefined;
    await drained(18080, 45, (line) => lines.push(line));
    fake.overrides.push((args) => {
      if (args[0] === "stop" && args[1] === "--time") announcedBeforeStop = lines.includes("Stopping retired revision 1 (drains up to 45 s)");
      return undefined;
    });
    await drained(18081, 90, (line) => lines.push(line));
    expect(announcedBeforeStop).toBe(true);
    expect(lines.filter((line) => line.startsWith("Stopping retired revision"))).toEqual(["Stopping retired revision 1 (drains up to 45 s)"]);
  });

  it("reclaim writes its stop marker right before the retired boot's stop and removes it once the stop returns", async () => {
    const marker = () => path.join(records.recordDirectory(realpathSync(root), NAME), "retired-stop.json");
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    const seen: { before: unknown; atStop: unknown; mode: unknown } = { before: undefined, atStop: undefined, mode: undefined };
    fake.overrides.push((args) => {
      if (args[0] === "stop" && args.at(-1) === oldId) {
        seen.atStop = existsSync(marker()) ? JSON.parse(readFileSync(marker(), "utf8")) as unknown : null;
        seen.mode = existsSync(marker()) ? statSync(marker()).mode & 0o777 : null;
      }
      else if (args[0] === "run" && seen.before === undefined) seen.before = existsSync(marker());
      return undefined;
    });
    await deploy(18081);
    expect(seen.before, "no marker while the candidate starts").toBe(false);
    expect(seen.atStop).toEqual({ revision: 1, containerId: oldId, pid: process.pid, startedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) as unknown, windowS: 30 });
    expect(Date.parse((seen.atStop as { startedAt: string }).startedAt)).toBeLessThanOrEqual(Date.now());
    expect(seen.mode, "the marker is owner-only").toBe(0o600);
    expect(existsSync(marker()), "removed after the stop returned").toBe(false);
    expect((statSync(path.dirname(marker())).mode & 0o077), "the record directory stays owner-only").toBe(0);
  });

  it("reclaim removes its stop marker when the retired boot's stop throws", async () => {
    const marker = () => path.join(records.recordDirectory(realpathSync(root), NAME), "retired-stop.json");
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    let atStop: boolean | undefined;
    fake.overrides.push((args) => {
      if (args[0] === "stop" && args.at(-1) === oldId) { atStop = existsSync(marker()); throw new Error("Docker stop failed"); }
      return undefined;
    });
    await deploy(18081);
    expect(atStop).toBe(true);
    expect(existsSync(marker())).toBe(false);
    expect(read()?.retiring).toEqual({ revision: 1, containerId: oldId });
  });

  it("a marker that cannot be written does not block the stop: the boot is stopped and removed, no staged file is left, and the next deploy works", async () => {
    const marker = () => path.join(records.recordDirectory(realpathSync(root), NAME), "retired-stop.json");
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    // A non-empty directory where the marker goes: the staged file is written but cannot be renamed into place.
    mkdirSync(path.join(marker(), "occupied"), { recursive: true });
    const lines: string[] = [];
    expect(await deploy(18081, (line) => lines.push(line))).toMatchObject({ revision: 2, previousRevision: 1 });
    expect(lines).toContain("could not record the stop; status will show it as retired while it stops");
    expect(lifecycle([oldId, NAMES.container(1)])).toEqual([["stop", "--time", "30", oldId], ["rm", "--force", oldId]]);
    expect(read()?.retiring ?? null).toBeNull();
    expect(readdirSync(path.dirname(marker())).filter((file) => file.startsWith("retired-stop.json.") && file.endsWith(".tmp"))).toEqual([]);
    await expect(deploy(18082)).resolves.toMatchObject({ revision: 3, previousRevision: 2 });
  });

  it("a marker that cannot be removed keeps the stop's result: the boot is removed and the record forgets it", async () => {
    const marker = () => path.join(records.recordDirectory(realpathSync(root), NAME), "retired-stop.json");
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    fake.overrides.push((args) => {
      if (args[0] === "stop" && args.at(-1) === oldId) { rmSync(marker(), { force: true }); mkdirSync(path.join(marker(), "occupied"), { recursive: true }); }
      return undefined;
    });
    const lines: string[] = [];
    expect(await deploy(18081, (line) => lines.push(line))).toMatchObject({ revision: 2, previousRevision: 1 });
    expect(lines.some((line) => line.startsWith("could not remove the stop record"))).toBe(true);
    expect(lifecycle([oldId, NAMES.container(1)])).toEqual([["stop", "--time", "30", oldId], ["rm", "--force", oldId]]);
    expect(read()?.retiring ?? null).toBeNull();
  });

  it("teardown that keeps the data removes a stop marker too", async () => {
    await deploy(18080);
    const directory = records.recordDirectory(realpathSync(root), NAME);
    writeFileSync(path.join(directory, "retired-stop.json"), JSON.stringify({ revision: 1, containerId: "f".repeat(64), pid: process.pid, startedAt: new Date().toISOString(), windowS: 30 }));
    await teardownLocalDocker({ projectRoot: root, name: NAME, keepData: true, docker: fake.docker });
    expect(existsSync(path.join(directory, "retired-stop.json"))).toBe(false);
  });

  it("after a kill in the parallel cutover window, the next deploy stops and removes the retired boot by exact id before it builds", async () => {
    const { oldId, liveId } = await killedAfterParallelCommit();
    expect(read()?.retiring).toEqual({ revision: 1, containerId: oldId });
    const result = await deploy(18082);
    expect(result).toMatchObject({ revision: 3, previousRevision: 2 });
    expect(lifecycle([oldId, NAMES.container(1)])).toEqual([["stop", "--time", "30", oldId], ["rm", "--force", oldId]]);
    const removedAt = fake.calls.findIndex((args) => args[0] === "rm" && args.at(-1) === oldId);
    expect(removedAt).toBeGreaterThanOrEqual(0);
    expect(removedAt).toBeLessThan(fake.calls.findIndex((args) => args[0] === "build"));
    expect(fake.calls.findIndex((args) => args[0] === "stop" && args.at(-1) === oldId)).toBeLessThan(removedAt);
    expect(fake.containers.has(NAMES.container(1))).toBe(false);
    expect(records.readControlCredential(root, NAME, 1)).toBeUndefined();
    // Revision 3's own cutover retired revision 2 the same way.
    expect([...fake.containers.values()].some((item) => item.id === liveId)).toBe(false);
    expect(Object.hasOwn(read()!, "retiring")).toBe(false);
  });

  it("after a kill in the recovery window of an activated pending cutover, the next deploy removes the retired boot by exact id", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    // The candidate activated, then the deployer died before its health check: the reservation stays pending.
    vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("Crash after activation"));
    await expect(deploy(18081)).rejects.toThrow(/reconcil/i);
    expect(read()?.pendingCutover).toBeDefined();
    // The next deploy finalizes the activated candidate and is killed before it stops the previous boot.
    fake.overrides.push(killedAt(oldId));
    await expect(deploy(18082)).rejects.toThrow(/Deployer killed/);
    fake.overrides.length = 0;
    expect(read()).toMatchObject({ current: 2 });
    expect(Object.hasOwn(read()!, "pendingCutover")).toBe(false);
    expect(read()?.retiring).toEqual({ revision: 1, containerId: oldId });
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true });
    fake.calls.length = 0;
    await deploy(18083);
    expect(lifecycle([oldId, NAMES.container(1)])).toEqual([["stop", "--time", "30", oldId], ["rm", "--force", oldId]]);
    expect(fake.calls.findIndex((args) => args[0] === "rm" && args.at(-1) === oldId))
      .toBeLessThan(fake.calls.findIndex((args) => args[0] === "build"));
    expect(fake.containers.has(NAMES.container(1))).toBe(false);
    expect(records.readControlCredential(root, NAME, 1)).toBeUndefined();
  });

  /** Revision 2 committed live beside revision 1; the deployer did `step` on revision 1 by its exact id, then was killed. */
  async function killedAfterRetiredStep(step: "stop" | "rm") {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    const credential = records.readControlCredential(root, NAME, 1);
    expect(credential).toMatch(/^revision-control-/);
    const file = path.join(records.recordDirectory(root, NAME), "deployment.json");
    let atKill: Record_ | undefined;
    fake.overrides.push((args) => {
      if (args[0] !== step || args.at(-1) !== oldId) return undefined;
      // Docker finished the step; the deployer died before its next one.
      if (step === "stop") fake.containers.get(NAMES.container(1))!.running = false;
      else fake.containers.delete(NAMES.container(1));
      atKill = JSON.parse(readFileSync(file, "utf8")) as Record_;
      throw new Error(`Deployer killed after docker ${step}`);
    });
    await deploy(18081).catch(() => undefined);
    fake.overrides.length = 0;
    // What a killed deployer leaves: the record exactly as it was at the kill, and the old credential file.
    expect(atKill?.retiring).toEqual({ revision: 1, containerId: oldId });
    expect(read()).toEqual(atKill);
    expect(read()).toMatchObject({ current: 2 });
    expect(records.readControlCredential(root, NAME, 1)).toBe(credential);
    fake.calls.length = 0;
    return { oldId, liveId: read()!.managed!.containerId };
  }
  /** Whether the marker and the old credential were already gone when the deploy first built or ran a container. */
  function stateAtFirstBuildOrRun() {
    const seen: { retiring?: unknown; credential?: string; checked: boolean } = { checked: false };
    fake.overrides.push((args) => {
      if (!seen.checked && (args[0] === "build" || args[0] === "run")) {
        Object.assign(seen, { checked: true, retiring: read()?.retiring, credential: records.readControlCredential(root, NAME, 1) });
      }
      return undefined;
    });
    return seen;
  }
  const firstBuildOrRun = () => fake.calls.findIndex((args) => args[0] === "build" || args[0] === "run");

  it("R3: after a kill following the retired boot's docker stop, the next deploy removes the exited container by exact id, retires its credential and clears the marker before it builds", async () => {
    const { oldId, liveId } = await killedAfterRetiredStep("stop");
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: false });
    const seen = stateAtFirstBuildOrRun();
    expect(await deploy(18082)).toMatchObject({ revision: 3, previousRevision: 2 });
    const removedAt = fake.calls.findIndex((args) => args[0] === "rm" && args.at(-1) === oldId);
    const builtAt = firstBuildOrRun();
    expect(removedAt).toBeGreaterThanOrEqual(0);
    expect(builtAt).toBeGreaterThanOrEqual(0);
    expect(removedAt).toBeLessThan(builtAt);
    expect(seen).toEqual({ checked: true, retiring: undefined, credential: undefined });
    expect(lifecycle([oldId, NAMES.container(1)])).toEqual([["stop", "--time", "30", oldId], ["rm", "--force", oldId]]);
    expect(fake.containers.has(NAMES.container(1))).toBe(false);
    expect(records.readControlCredential(root, NAME, 1)).toBeUndefined();
    expect([...fake.containers.values()].some((item) => item.id === liveId)).toBe(false);
    expect(Object.hasOwn(read()!, "retiring")).toBe(false);
  });

  it("R4: after a kill following the retired boot's docker rm, Docker's no-such-container for its exact id counts as removed; the credential and marker go before the build", async () => {
    const { oldId } = await killedAfterRetiredStep("rm");
    expect(fake.containers.has(NAMES.container(1))).toBe(false);
    const gone = `Error: No such container: ${oldId}`;
    fake.overrides.push((args) => args.at(-1) === oldId && (["stop", "rm"].includes(args[0]!) || (args[0] === "container" && args[1] === "inspect"))
      ? { code: 1, stdout: "", stderr: gone } : undefined);
    const seen = stateAtFirstBuildOrRun();
    expect(await deploy(18082)).toMatchObject({ revision: 3, previousRevision: 2 });
    const builtAt = firstBuildOrRun();
    expect(builtAt).toBeGreaterThanOrEqual(0);
    const removedAt = fake.calls.findIndex((args) => args[0] === "rm" && args.at(-1) === oldId);
    expect(removedAt).toBeGreaterThanOrEqual(0);
    expect(removedAt).toBeLessThan(builtAt);
    expect(seen).toEqual({ checked: true, retiring: undefined, credential: undefined });
    // Only the exact id is ever addressed: never a stop or rm by the old container's name.
    expect(fake.calls.filter((args) => ["stop", "rm"].includes(args[0]!) && args.includes(NAMES.container(1)))).toEqual([]);
    expect(records.readControlCredential(root, NAME, 1)).toBeUndefined();
    expect(Object.hasOwn(read()!, "retiring")).toBe(false);
  });

  it("a retired boot that Docker does not remove refuses the deploy before it builds and keeps the marker", async () => {
    const { oldId, credential } = await killedAfterParallelCommit();
    fake.overrides.push((args) => args[0] === "rm" && args.at(-1) === oldId
      ? { code: 1, stdout: "", stderr: "Error response from daemon: removal of container is already in progress" } : undefined);
    const before = read();
    await expect(deploy(18082)).rejects.toThrow(`Retired revision 1 container ${oldId} could not be removed; run: docker rm --force ${oldId}, then deploy again.`);
    expect(fake.calls.some((args) => args[0] === "build")).toBe(false);
    expect(fake.calls.some((args) => args[0] === "run" && args.includes("--detach"))).toBe(false);
    expect(read()).toEqual(before);
    expect(records.readControlCredential(root, NAME, 1)).toBe(credential);
  });

  it("Docker's no-such-container for the retired boot's exact id counts as removed; for another id it does not", async () => {
    const { oldId } = await killedAfterParallelCommit();
    fake.containers.delete(NAMES.container(1));
    let named = "f".repeat(64);
    const gone = (args: readonly string[]): DockerResult | undefined => (args[0] === "rm" || (args[0] === "container" && args[1] === "inspect")) && args.at(-1) === oldId
      ? { code: 1, stdout: "", stderr: `Error: No such container: ${named}` } : undefined;
    fake.overrides.push(gone);
    const before = read();
    await expect(deploy(18082)).rejects.toThrow(`could not be removed; run: docker rm --force ${oldId}`);
    expect(read()).toEqual(before);
    named = oldId;
    fake.calls.length = 0;
    await deploy(18082);
    expect(fake.calls.some((args) => args[0] === "build")).toBe(true);
    expect(Object.hasOwn(read()!, "retiring")).toBe(false);
    expect(records.readControlCredential(root, NAME, 1)).toBeUndefined();
  });

  // Each row breaks one record-only guard; the deploy refuses, names the id, and sends Docker nothing for it.
  // The live row's id is the live container's, which the deploy addresses for its own reasons; every other row's id must
  // reach no Docker call at all.
  const guardRows: ReadonlyArray<readonly [string, (record: Record_) => Record_]> = [
    ["the retired boot is the live container", (record) => ({ ...record, retiring: { revision: 1, containerId: record.managed!.containerId } })],
    ["the retired revision is not a positive integer", (record) => ({ ...record, retiring: { revision: 0, containerId: "c".repeat(64) } })],
    ["the retired revision is fractional", (record) => ({ ...record, retiring: { revision: 1.5, containerId: "c".repeat(64) } })],
    ["the retired boot is the current revision", (record) => ({ ...record, retiring: { revision: record.current!, containerId: "c".repeat(64) } })],
    ["the retired boot's id is a container name", (record) => ({ ...record, retiring: { revision: 1, containerId: NAMES.container(1) } })],
    ["the live receipt is not the current revision's", (record) => ({ ...record, retiring: { revision: 1, containerId: "c".repeat(64) },
      managed: { ...record.managed!, receipt: { ...record.managed!.receipt, runtime: { ...record.managed!.receipt.runtime, revision: 1 } } } })],
    ["the live record has no receipt", (record) => {
      const managed: Partial<NonNullable<Record_["managed"]>> = { ...record.managed! };
      delete managed.receipt;
      return { ...record, retiring: { revision: 1, containerId: "c".repeat(64) }, managed } as Record_;
    }]
  ];
  it.each(guardRows)("a retired boot the record does not authorize is refused: %s", async (_label, seed) => {
    await deploy(18080);
    await deploy(18081);
    const held = read()!;
    const seeded = seed(held);
    records.writeLocalRecord(root, seeded, records.localRecordGeneration(held));
    const id = seeded.retiring!.containerId;
    const before = read();
    fake.calls.length = 0;
    await expect(deploy(18082)).rejects.toThrow(`Retired boot ${JSON.stringify(id)} does not match the deployment record`);
    expect(lifecycle([id])).toEqual([]);
    if (id !== held.managed!.containerId) expect(fake.calls.filter((args) => args.includes(id))).toEqual([]);
    expect(fake.calls.some((args) => args[0] === "build")).toBe(false);
    expect(read()).toEqual(before);
  });

  it("the retired boot is carried over by later writes and forgotten only by an exact generation and id CAS", async () => {
    const { oldId } = await killedAfterParallelCommit();
    const held = read()!, generation = records.localRecordGeneration(held);
    const without = { ...held };
    delete without.retiring;
    records.writeLocalRecord(root, without, generation);
    expect(read()?.retiring).toEqual({ revision: 1, containerId: oldId });
    const clear = (records as unknown as { clearRetiring: (root: string, name: string, generation: number, id: string) => void }).clearRetiring;
    expect(() => clear(root, NAME, generation, oldId)).toThrow("Stale retired boot.");
    expect(() => clear(root, NAME, generation + 1, "f".repeat(64))).toThrow("Stale retired boot.");
    expect(read()?.retiring).toEqual({ revision: 1, containerId: oldId });
    clear(root, NAME, generation + 1, oldId);
    expect(Object.hasOwn(read()!, "retiring")).toBe(false);
    expect(records.localRecordGeneration(read())).toBe(generation + 2);
    expect(() => clear(root, NAME, generation + 2, oldId)).toThrow("Stale retired boot.");
  });

  it("R6: after a kill-window leak, teardown that keeps the data and then a normal deploy succeed with no retired boot left", async () => {
    const { oldId } = await killedAfterParallelCommit();
    // The kept volume still holds the store's admission generation; the operator deploys against it, as after any teardown.
    const admission = read()!.managed!.receipt.committedAdmissionGeneration;
    await teardownLocalDocker({ projectRoot: root, name: NAME, keepData: true, docker: fake.docker });
    expect([...fake.containers.values()].some((item) => item.id === oldId)).toBe(false);
    expect(Object.hasOwn(read()!, "retiring")).toBe(false);
    expect(await deployLocalDocker({ projectPath: root, docker: fake.docker, port: 18082, managedRevision: { expectedAdmissionGeneration: admission } }))
      .toMatchObject({ revision: 3, previousRevision: null });
    expect(Object.hasOwn(read()!, "retiring")).toBe(false);
    expect(read()).toMatchObject({ current: 3 });
  });

  const runtime3 = { deploymentId: NAME, revision: 3, runtimeId: "runtime-3", incarnation: "incarnation-3" };
  const retiredFirst = (id: string) => `Retired boot ${id} is still recorded; the next deploy removes it before another cutover.`;
  it("a cutover is not reserved while the record names a retired boot", async () => {
    const { oldId } = await killedAfterParallelCommit();
    const held = read()!;
    const request = { operationId: "op-3", runtime: runtime3, expectedAdmissionGeneration: held.managed!.receipt.committedAdmissionGeneration };
    expect(() => records.reservePendingCutover(root, NAME, records.localRecordGeneration(held), request, "e".repeat(64), "http://127.0.0.1:4319"))
      .toThrow(retiredFirst(oldId));
    expect(read()).toEqual(held);
  });

  it("a reserved cutover does not commit over a retired boot the record still names", async () => {
    await deploy(18080);
    await deploy(18081);
    const held = read()!;
    expect(Object.hasOwn(held, "retiring")).toBe(false);
    const request = { operationId: "op-3", runtime: runtime3, expectedAdmissionGeneration: held.managed!.receipt.committedAdmissionGeneration };
    records.reservePendingCutover(root, NAME, records.localRecordGeneration(held), request, "e".repeat(64), "http://127.0.0.1:4319");
    // Seed what no writer produces any more: a reservation beside a retired boot.
    const file = path.join(records.recordDirectory(root, NAME), "deployment.json");
    const stray = "c".repeat(64);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), retiring: { revision: 1, containerId: stray } }));
    const before = read()!;
    const receipt = { phase: "active", operationId: "op-3", runtime: runtime3, committedAdmissionGeneration: request.expectedAdmissionGeneration + 1 } as const;
    expect(() => records.commitPendingCutover(root, { ...before, current: 3 }, records.localRecordGeneration(before), receipt)).toThrow(retiredFirst(stray));
    expect(read()).toEqual(before);
  });

  it("teardown that keeps the data forgets the retired boot with the other managed boots", async () => {
    const { oldId } = await killedAfterParallelCommit();
    expect(read()?.retiring).toEqual({ revision: 1, containerId: oldId });
    records.retireManagedBoots(root, NAME, records.localRecordGeneration(read()));
    const record = read()!;
    expect(record.current).toBeNull();
    expect(Object.hasOwn(record, "managed")).toBe(false);
    expect(Object.hasOwn(record, "retiring")).toBe(false);
  });

  it("a schema-1 record that carries a retired boot imports its container id", () => {
    const epoch: A.Epoch = { deployment: "demo", daemon: "engine1", root: "data1", volume: "omega-deploy-demo-data", nonce: "nonce1", epoch: 1, floor: 0 };
    const live = "a1".repeat(32), retired = "b2".repeat(32);
    const legacy = { schema: "omega-local-deployment/1", name: "demo", volume: "omega-deploy-demo-data", current: 2, generation: 5, revisions: [],
      managed: { containerId: live, controlUrl: "http://127.0.0.1:8791", receipt: { phase: "active", operationId: "op",
        runtime: { deploymentId: "demo", revision: 2, runtimeId: "r", incarnation: "i" }, committedAdmissionGeneration: 3 } },
      retiring: { revision: 1, containerId: retired } };
    expect(records.decodeLegacyRecord(Buffer.from(JSON.stringify(legacy)), epoch)).toMatchObject({ recordRevision: 5, checkpointGeneration: 3, ids: [live, retired] });
    expect(() => records.decodeLegacyRecord(Buffer.from(JSON.stringify({ ...legacy, retiring: { revision: 1, containerId: "r1" } })), epoch))
      .toThrow("Invalid legacy container identity.");
  });
});

// Until the retired boot is removed it still runs. After the commit, the shared store's admission row names the new
// revision, so the old boot's ownership fence must refuse a run sent to its own URL: nothing executes, nothing is written.
it("a run sent to the retired boot's URL after the cutover commit neither executes nor writes", async () => {
  const BEARER = "a6-kill-window-fixture-only-bearer", DEPLOYMENT = "a6-kill-window-fixture";
  vi.unstubAllGlobals(); // Real loopback HTTP here, not the scripted Docker fetch.
  const scratch = mkdtempSync(path.join(SCRATCH, "a6-kill-window-fence-"));
  const cleanups: Array<() => unknown> = [() => rmSync(scratch, { recursive: true, force: true })];
  try {
    const storePath = path.join(scratch, "studio.sqlite");
    const start = vi.spyOn(serving, "startAgentServer");
    const base = { projectPath: FIXTURE, storePath, host: "127.0.0.1", port: 0, token: BEARER, getuid: () => 1000, revisionControlPort: 0 };
    const old = prepareManagedRevisionServer({ ...base, revisionMode: "bootstrap", revisionAdmissionGeneration: 0,
      env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(mintRevisionControlCredential()) } });
    cleanups.unshift(() => old.close());
    expect(await old.ready()).toMatchObject({ phase: "active" });
    const oldUrl = (await start.mock.results[0]!.value as serving.AgentServerHandle).url;
    const oldClient = new StudioClient({ baseUrl: oldUrl, token: BEARER });
    const first = await oldClient.run({ entry: "greet", input: { name: "before" } });
    expect((await oldClient.getRun(first.id)).status).toBe("succeeded");

    const credential = mintRevisionControlCredential();
    const candidate = prepareManagedRevisionServer({ ...base, revisionMode: "candidate", revisionAdmissionGeneration: 1,
      env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "2", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(credential) } });
    cleanups.unshift(() => candidate.close());
    const ready = await candidate.ready();
    expect(ready.phase).toBe("prepared");
    const control = (route: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${ready.controlPort}/revision/${route}`, { ...init,
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, signal: AbortSignal.timeout(60_000) });
    const prepared = await (await control("ready")).json() as { runtime: unknown };
    const activated = await control("activate", { method: "POST",
      body: JSON.stringify({ operationId: "a6-kill-window", runtime: prepared.runtime, expectedAdmissionGeneration: 1 }) });
    let receipt: { phase?: string; committedAdmissionGeneration?: number } | undefined = activated.status === 200 ? await activated.json() : (await activated.arrayBuffer(), undefined);
    for (const until = Date.now() + 60_000; receipt?.phase !== "active" && Date.now() < until; await new Promise(done => setTimeout(done, 200))) {
      receipt = await (await control("state")).json();
    }
    expect(receipt).toMatchObject({ phase: "active", committedAdmissionGeneration: 2 });

    // The commit happened; the old boot was not stopped. Send it a run on its own URL.
    const runsBefore = storeRuns(storePath);
    const outcome = await oldClient.run({ entry: "greet", input: { name: "retired-boot-probe-7f3c" } })
      .then(async (run) => ({ accepted: run.id, status: (await oldClient.getRun(run.id).catch(() => undefined))?.status }),
        (error: unknown) => ({ refused: error instanceof Error ? { name: error.name, message: error.message, ...error } : String(error) }));
    // Default-on: the front's pre-body admission handshake refuses first, because the retired boot lost admission at the
    // commit. The request never reaches Studio, so there is no store write to fence (the run count below proves nothing was written).
    expect(outcome).toEqual({ refused: { name: "StudioClientError", message: "This agent server is shutting down and starts no new runs; retry against its replacement.", status: 503, code: "server_closing", details: undefined } });
    // Positive control: the old listener still answers reads on the same URL; only the write was fenced.
    expect((await oldClient.getRun(first.id)).status).toBe("succeeded");
    expect(storeRuns(storePath)).toEqual(runsBefore);
    expect(storeRuns(storePath).some((row) => JSON.stringify(row).includes("retired-boot-probe-7f3c"))).toBe(false);
  } finally {
    for (const close of cleanups) await close();
    vi.restoreAllMocks();
  }
}, 120_000);

function storeRuns(storePath: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(storePath, { readOnly: true });
  try { return db.prepare("SELECT * FROM studio_runs ORDER BY rowid").all() as Array<Record<string, unknown>>; } finally { db.close(); }
}
