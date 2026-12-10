// CASE 4: a managed candidate whose activation fails is removed by its captured run id and the old revision
// serves again, with no stop-before-start window (the old container is never stopped before a candidate is active).
// Evidence class: Scripted Docker simulation, NOT live Docker proof. Real deployLocalDocker orchestration,
// real record files/CAS and real reconcilePendingCutover; Docker, the in-container control endpoint
// (testing/control-exec-fake.ts) and HTTP health are simulated.
// Managed-design note: removal by run id is only authorised once the candidate is PROVEN dead
// (local-docker.ts provenDeadContainer + revision-cutover.ts "HTTP failure alone is never death").
// A live candidate that merely refuses activation is retained for reconciliation; that is pinned too.
import { readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, localNames, localRecordGeneration, readControlCredential, readLocalRecord, recordDirectory, writeControlCredential, writeLocalRecord } from "./local-record.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME);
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

// Copied from stateful-revision-deploy.test.ts (immutable container ids), plus a dead-container overlay:
// a dead id refuses exec and inspects as an exited State, exactly as provenDeadContainer requires.
function scriptedDocker() {
  const calls: string[][] = [];
  const control = controlExecFake();
  const containers = new Map<string, { labels: Labels; running: boolean; port: number; id: string }>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const images = new Map<string, string>();
  const dead = new Set<string>();
  // Docker's restart policy, per immutable id: `docker run --restart P`, changed only by `docker update --restart P <id>`.
  // A crash under any policy but "no" makes Docker bring the same id back as a NEW process (incarnation): the
  // container inspects as restarting once, then as running again, and the new boot re-prepares at its start-up generation.
  const policies = new Map<string, string>();
  const launches = new Map<string, { args: readonly string[]; options: Parameters<DockerRunner>[1] }>();
  const restarting = new Set<string>();
  const restarts = new Map<string, number>();
  const crash = (id: string) => {
    for (const item of containers.values()) if (item.id === id) item.running = false;
    if ((policies.get(id) ?? "no") === "no") { dead.add(id); return; }
    restarting.add(id);
  };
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
      if (!target) return { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args[3]}` };
      policies.set(target.id, args[2]!);
      return result(target.id);
    }
    if (args[0] === "container" && args[1] === "inspect" && args.includes("{{json .State}}") && restarting.has(args.at(-1)!)) {
      const id = args.at(-1)!;
      restarting.delete(id);
      // Docker restarts the process under the same id: a new incarnation, unrelated to the captured one.
      restarts.set(id, (restarts.get(id) ?? 0) + 1);
      control.started(launches.get(id)!.args, id, launches.get(id)!.options);
      for (const item of containers.values()) if (item.id === id) item.running = true;
      return result(JSON.stringify({ Status: "restarting", Running: true, Restarting: true, ExitCode: 137, RestartCount: restarts.get(id),
        StartedAt: "2026-11-18T00:00:00Z", FinishedAt: "2026-11-18T00:00:01Z" }));
    }
    if (args[0] === "exec" && restarting.has(args[4]!)) {
      return { code: 1, stdout: "", stderr: `Error response from daemon: Container ${args[4]} is restarting, wait until the container is running` };
    }
    if (args[0] === "exec") {
      if (dead.has(args[4]!)) return { code: 1, stdout: "", stderr: `Error response from daemon: container ${args[4]} is not running` };
      return control.exec(args, options);
    }
    if (args[0] === "container" && args[1] === "inspect" && args.includes("{{json .State}}") && dead.has(args.at(-1)!)) {
      return { ...OK, stdout: JSON.stringify({ Status: "exited", Running: false, ExitCode: 137, FinishedAt: "2026-11-18T00:00:00Z" }) };
    }
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) return result(JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Config: { Labels: {
        [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT
      }, Env: ["NODE_VERSION=22.23.3"] } }]));
      const image = [...images].find(([tag, id]) => tag === args.at(-1) || id === args.at(-1));
      if (!image) return { code: 1, stdout: "", stderr: "No such image" };
      return result(JSON.stringify({ id: image[1], labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME }, tags: [image[0]] }));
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
      const policy = policies.get(args.at(-1)!);
      return policy === undefined ? { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${args.at(-1)}` } : result(policy);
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
      policies.set(id, args.includes("--restart") ? args[args.indexOf("--restart") + 1]! : "no");
      launches.set(id, { args: [...args], options });
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const ref = args.at(-1)!;
      const item = containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref);
      if (item) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) for (const [name, item] of containers) {
        if (name === ref || item.id === ref) containers.delete(name);
      }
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
    docker: loopbackGateFake(docker), calls, containers, control, dead, overrides, policies, restarts, crash,
    fetch(input: string) {
      const url = new URL(input);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("Fixture only supports loopback");
      const live = [...containers.values()].find((item) => item.running && item.port === Number(url.port));
      if (!live || !control.active(live.id)) return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      return new Response(JSON.stringify(url.pathname === "/health"
        ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: Number(live.labels[LABELS.revision]) } }
        : { entries: [{ id: "greet", status: "ready", loadError: null }] }), { status: 200 });
    }
  };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof scriptedDocker>;
beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  temporary = await mkdtemp(path.join(SCRATCH, "a6-case4-"));
  root = path.join(temporary, "project");
  await cp(FIXTURE, root, { recursive: true });
  fake = scriptedDocker();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => fake.fetch(url)));
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(probe);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});
const deploy = (port: number) => deployLocalDocker({ projectPath: root, docker: fake.docker, port,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 } });
const probe: typeof waitForHealth = async (base, options = {}) => {
  const response = fake.fetch(`${base}/health`);
  const body = await response.json();
  if (response.status !== 200 || body.deployment?.revision !== options.revision) throw new Error("Scripted candidate not ready");
  return body;
};
const isExec = (args: readonly string[], id: string, action: string) => args[0] === "exec" && args[4] === id && args[8] === action;
const touches = (args: readonly string[], refs: readonly string[]) => refs.includes(args.at(-1)!) || args.slice(1).some((arg) => refs.includes(arg));

describe("case 4: managed activation failure restores the old revision without a stop-before-start window", () => {
  it("candidate dying during activation is compensated, removed by its run id, and the old revision serves again", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    expect(readLocalRecord(root, NAME)?.managed?.containerId).toBe(oldId);
    fake.calls.length = 0;
    let candidateId: string | undefined;
    // The candidate commits activation and then crashes before replying: the reply is lost (transport failure).
    fake.control.hooks.afterActivate = async (id) => {
      candidateId = id;
      for (const item of fake.containers.values()) if (item.id === id) item.running = false;
      fake.dead.add(id);
      throw new Error("candidate crashed mid-activation");
    };
    // Settled, not unknown: the compensation committed and the candidate is gone, so the error says so.
    await expect(deploy(18081)).rejects.toThrow("Revision 2 did not activate; revision 1 still serves at admission generation 3. " +
      "Its candidate container was removed.");

    expect(candidateId).toMatch(/^[0-9a-f]{64}$/);
    expect(candidateId).not.toBe(oldId);
    const calls = fake.calls;
    const runAt = calls.findIndex((args) => args[0] === "run" && args.includes("--detach"));
    const activateAt = calls.findIndex((args) => isExec(args, candidateId!, "activate"));
    const compensateAt = calls.findIndex((args) => isExec(args, oldId, "compensate"));
    const rmAt = calls.findIndex((args) => args[0] === "rm");
    expect(runAt).toBeGreaterThanOrEqual(0);
    expect(calls[runAt]).toContain(NAMES.container(2));
    expect(runAt).toBeLessThan(activateAt);
    expect(activateAt).toBeLessThan(compensateAt);
    expect(compensateAt).toBeLessThan(rmAt);
    // Removed by its captured immutable run id, never by the reusable name; exactly one removal.
    expect(calls.filter((args) => args[0] === "rm")).toEqual([["rm", "--force", candidateId]]);
    expect(fake.containers.has(NAMES.container(2))).toBe(false);
    // No stop-before-start window: the old container was never stopped, removed or restarted.
    const oldRefs = [oldId, NAMES.container(1)];
    expect(calls.filter((args) => ["stop", "start", "rm", "kill"].includes(args[0]!) && touches(args, oldRefs))).toEqual([]);
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true });
    // The old revision serves again under a compensation receipt committed after the candidate's generation.
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(1);
    expect(Object.hasOwn(record, "pendingCutover")).toBe(false);
    expect(record.managed?.containerId).toBe(oldId);
    expect(record.managed?.receipt.runtime.revision).toBe(1);
    expect(record.managed?.receipt.committedAdmissionGeneration).toBe(3);
    const health = fake.fetch("http://127.0.0.1:18080/health");
    expect(health.status).toBe(200);
    expect((await health.json()).deployment.revision).toBe(1);

    // The restored record is settled: the next managed deploy is not blocked by the failed attempt.
    fake.control.hooks.afterActivate = async () => {};
    const next = await deploy(18082);
    expect(next.previousRevision).toBe(1);
    expect(readLocalRecord(root, NAME)?.current).toBe(next.revision);
  });

  // RED: a candidate that crashes during activation BEFORE committing admission is never removed and wedges the
  // deployment. reconcilePendingCutover (revision-cutover.ts:52-60) only knows "compensate through the previous
  // controller", which assumes the candidate committed G+1; the real previous controller refuses compensation when
  // the shared admission generation never moved (serve/revision-runtime.ts:100-103), and the fake mirrors that CAS.
  it("candidate crashing before its activation commits is removed by run id and the deployment is not wedged", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    fake.calls.length = 0;
    let candidateId: string | undefined;
    fake.control.hooks.activate = async (id) => {
      if (id === oldId) return; // The compensation call on the previous controller shares this hook.
      candidateId = id;
      for (const item of fake.containers.values()) if (item.id === id) item.running = false;
      fake.dead.add(id);
      throw new Error("candidate crashed before committing activation");
    };
    await expect(deploy(18081)).rejects.toThrow("Revision 2 did not activate; revision 1 still serves at admission generation 1. " +
      "Its candidate container was removed.");
    fake.control.hooks.activate = async () => {};
    expect(candidateId).toMatch(/^[0-9a-f]{64}$/);
    // Holds: the old revision was never stopped and still serves at its untouched admission generation.
    const oldRefs = [oldId, NAMES.container(1)];
    expect(fake.calls.filter((args) => ["stop", "start", "rm", "kill"].includes(args[0]!) && touches(args, oldRefs))).toEqual([]);
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true });
    expect((await fake.fetch("http://127.0.0.1:18080/health").json()).deployment.revision).toBe(1);
    // Defect: the proven-dead candidate is not removed by its run id, and pendingCutover is left behind.
    expect.soft(fake.calls.filter((args) => args[0] === "rm")).toEqual([["rm", "--force", candidateId]]);
    expect.soft(Object.hasOwn(readLocalRecord(root, NAME)!, "pendingCutover")).toBe(false);
    // Defect: every later deploy refuses with "Pending cutover is unknown", although the candidate is provably dead.
    const next = await deploy(18082).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));
    expect(next).toBeUndefined();
  });

  // RED (broker2 lens P2-1): candidates ran with `--restart unless-stopped`, so a real crash or OOM before the activation
  // commits does not leave an exited container: Docker restarts the same id as a new incarnation. The captured
  // incarnation is gone, yet provenDeadContainer sees "restarting" and then "running", and the new boot's runtime
  // never matches the reservation, so the outcome stayed unknown and every later deploy refused.
  it("candidate crashing before its activation commits is not restarted as a new incarnation that wedges the deployment", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    fake.calls.length = 0;
    let candidateId: string | undefined;
    fake.control.hooks.activate = async (id) => {
      if (id === oldId) return;
      candidateId = id;
      fake.crash(id); // OOM-killed: Docker applies the container's restart policy.
      throw new Error("candidate OOM-killed before committing activation");
    };
    const failed = await deploy(18081).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));
    fake.control.hooks.activate = async () => {};
    expect(failed).toBe("Revision 2 did not activate; revision 1 still serves at admission generation 1. Its candidate container was removed.");
    expect(candidateId).toMatch(/^[0-9a-f]{64}$/);
    // The old revision was never stopped and still serves at its untouched admission generation.
    const oldRefs = [oldId, NAMES.container(1)];
    expect(fake.calls.filter((args) => ["stop", "start", "rm", "kill"].includes(args[0]!) && touches(args, oldRefs))).toEqual([]);
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true });
    expect((await fake.fetch("http://127.0.0.1:18080/health").json()).deployment.revision).toBe(1);
    // The captured incarnation's death is final: no new incarnation of the candidate, and it is removed by its run id.
    expect.soft(fake.restarts.get(candidateId!) ?? 0).toBe(0);
    expect.soft(fake.calls.filter((args) => args[0] === "rm")).toEqual([["rm", "--force", candidateId]]);
    expect.soft(Object.hasOwn(readLocalRecord(root, NAME)!, "pendingCutover")).toBe(false);
    // Not wedged: the next deploy goes through and its committed candidate keeps Docker's crash restarts.
    const next = await deploy(18082).then((value) => value, (error: unknown) => error instanceof Error ? error.message : String(error));
    expect(typeof next === "string" ? next : undefined).toBeUndefined();
    const live = readLocalRecord(root, NAME)!.managed!.containerId;
    expect(fake.containers.get(NAMES.container(3))?.id).toBe(live);
    expect(fake.policies.get(live)).toBe("unless-stopped");
  });

  it("a candidate runs with --restart no until its cutover commits, then gets unless-stopped by its exact id", async () => {
    await deploy(18080);
    fake.calls.length = 0;
    await deploy(18081);
    const live = readLocalRecord(root, NAME)!.managed!.containerId;
    const run = fake.calls.find((args) => args[0] === "run" && args.includes("--detach"))!;
    expect(run[run.indexOf("--restart") + 1]).toBe("no");
    const updates = fake.calls.filter((args) => args[0] === "update");
    expect(updates).toEqual([["update", "--restart", "unless-stopped", live]]);
    // The policy changes only after the record names the candidate live, and before the old revision is retired.
    const updateAt = fake.calls.indexOf(updates[0]!);
    expect(updateAt).toBeLessThan(fake.calls.findIndex((args) => args[0] === "stop"));
    expect(fake.policies.get(live)).toBe("unless-stopped");
  });

  // Decision: a failed `docker update` after the commit keeps the committed outcome. Authority already moved to a
  // healthy candidate whose entries loaded; undoing it would need a fenced compensation of the old boot and a
  // stop-before-start window. The deploy succeeds and says exactly which command restores crash restarts.
  it("a failed restart-policy update after the commit keeps the committed revision live and reports the exact command", async () => {
    await deploy(18080);
    fake.overrides.push((args) => args[0] === "update" ? { code: 1, stdout: "", stderr: "Error response from daemon: update failed" } : undefined);
    const lines: string[] = [];
    const result = await deployLocalDocker({ projectPath: root, docker: fake.docker, port: 18081, log: (line) => lines.push(line),
      managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)!.managed!.receipt.committedAdmissionGeneration } });
    const record = readLocalRecord(root, NAME)!;
    expect(result.revision).toBe(2);
    expect(record.current).toBe(2);
    expect(Object.hasOwn(record, "pendingCutover")).toBe(false);
    const live = record.managed!.containerId;
    expect(fake.containers.get(NAMES.container(2))?.id).toBe(live);
    expect(fake.policies.get(live)).toBe("no");
    expect(lines.filter((line) => line.startsWith("Warning:"))).toEqual([
      `Warning: revision 2 is live, but Docker did not set its restart policy (Error response from daemon: update failed). ` +
      `It will not restart after a crash until you run: docker update --restart unless-stopped ${live}`]);
    expect((await fake.fetch("http://127.0.0.1:18081/health").json()).deployment.revision).toBe(2);
  });

  it("the restart-policy warning carries Docker's error on one line, capped at 300 characters", async () => {
    await deploy(18080);
    const stderr = `Error response from daemon: update failed\n\tcause:  ${"x".repeat(600)}\n`;
    fake.overrides.push((args) => args[0] === "update" ? { code: 1, stdout: "", stderr } : undefined);
    const lines: string[] = [];
    await deployLocalDocker({ projectPath: root, docker: fake.docker, port: 18081, log: (line) => lines.push(line),
      managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)!.managed!.receipt.committedAdmissionGeneration } });
    const warnings = lines.filter((line) => line.startsWith("Warning:"));
    expect(warnings).toHaveLength(1);
    const detail = /\((.*)\)\. It will not restart/s.exec(warnings[0]!)![1]!;
    expect(detail).not.toMatch(/[\n\r\t]/);
    expect(detail).toHaveLength(300);
    expect(detail.startsWith("Error response from daemon: update failed cause: xxx")).toBe(true);
    expect(detail.endsWith("…")).toBe(true);
  });

  it("a deployer killed between the commit and docker update leaves --restart no only until the next deploy re-adopts it and removes the old boot by its exact id", async () => {
    await deploy(18080);
    // Seed the state a kill leaves: capture the record, the old boot and its credential at the moment the deployer reaches
    // docker update (after commitPendingCutover), let the attempt finish, then put back exactly what was captured.
    const file = path.join(recordDirectory(root, NAME), "deployment.json");
    let killed: { record: string; credential: string; old: NonNullable<ReturnType<typeof fake.containers.get>> } | undefined;
    fake.overrides.push((args) => {
      if (args[0] === "update" && killed === undefined) {
        killed = { record: readFileSync(file, "utf8"), credential: readControlCredential(root, NAME, 1)!, old: { ...fake.containers.get(NAMES.container(1))! } };
      }
      return undefined;
    });
    await deploy(18081);
    fake.overrides.length = 0;
    writeFileSync(file, killed!.record);
    writeControlCredential(root, NAME, 1, killed!.credential);
    fake.containers.set(NAMES.container(1), killed!.old);
    const live = readLocalRecord(root, NAME)!.managed!.containerId;
    fake.policies.set(live, "no");
    // The killed state: revision 2 committed live on --restart no, and revision 1 never stopped or removed.
    expect(readLocalRecord(root, NAME)).toMatchObject({ current: 2 });
    expect(Object.hasOwn(readLocalRecord(root, NAME)!, "pendingCutover")).toBe(false);
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: killed!.old.id, running: true });
    fake.calls.length = 0;
    // The next deploy fails before any cutover (its candidate refuses activation), so revision 2 stays live.
    fake.overrides.push((args) => args[0] === "exec" && args[8] === "activate" && args[4] !== live
      ? { ...OK, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict" } }) } : undefined);
    await expect(deploy(18082)).rejects.toThrow(/reconciliation/);
    const update = fake.calls.findIndex((args) => args[0] === "update");
    expect(fake.calls[update]).toEqual(["update", "--restart", "unless-stopped", live]);
    expect(update).toBeLessThan(fake.calls.findIndex((args) => args[0] === "run" && args.includes("--detach")));
    expect(fake.policies.get(live)).toBe("unless-stopped");
    expect(readLocalRecord(root, NAME)!.managed!.containerId).toBe(live);
    // The commit named the old boot as retired: the next deploy stops and removes it by its exact id before it builds,
    // never by name, and never starts or updates it.
    const oldRefs = [killed!.old.id, NAMES.container(1)];
    expect(fake.calls.filter((args) => ["stop", "start", "rm", "kill", "update"].includes(args[0]!) && touches(args, oldRefs))).toEqual([
      ["stop", "--time", "30", killed!.old.id], ["rm", "--force", killed!.old.id]]);
    const removedAt = fake.calls.findIndex((args) => args[0] === "rm" && args.at(-1) === killed!.old.id);
    expect(removedAt).toBeGreaterThanOrEqual(0);
    expect(removedAt).toBeLessThan(fake.calls.findIndex((args) => args[0] === "build"));
    expect(fake.containers.has(NAMES.container(1))).toBe(false);
    expect(readControlCredential(root, NAME, 1)).toBeUndefined();
    expect(Object.hasOwn(readLocalRecord(root, NAME)!, "retiring")).toBe(false);
  });

  it("a candidate removed before a concurrent writer moved the record is reported removed, and the retry releases the reservation", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    let candidateId: string | undefined;
    fake.control.hooks.activate = async (id) => {
      if (id === oldId) return;
      candidateId = id;
      fake.crash(id);
      throw new Error("candidate crashed before committing activation");
    };
    // Another writer moves the record on while the dead candidate is being removed.
    fake.overrides.push((args) => {
      if (args[0] === "rm" && args.at(-1) === candidateId) {
        const held = readLocalRecord(root, NAME)!;
        writeLocalRecord(root, held, localRecordGeneration(held));
      }
      return undefined;
    });
    await expect(deploy(18081)).rejects.toThrow(
      "Managed cutover needs reconciliation; the dead candidate container was removed and its reservation was retained.");
    fake.overrides.length = 0;
    fake.control.hooks.activate = async () => {};
    expect(fake.containers.get(NAMES.container(2))).toBeUndefined();
    expect(readLocalRecord(root, NAME)!.pendingCutover?.candidateContainerId).toBe(candidateId);
    // Docker-confirmed absence is death: the next deploy releases the reservation without compensating and proceeds.
    fake.calls.length = 0;
    const next = await deploy(18082);
    expect(next.previousRevision).toBe(1);
    expect(fake.calls.some((args) => isExec(args, oldId, "compensate"))).toBe(false);
    expect(Object.hasOwn(readLocalRecord(root, NAME)!, "pendingCutover")).toBe(false);
  });

  it("a live candidate that refuses activation keeps the old revision serving and is retained, not deleted on an HTTP failure", async () => {
    await deploy(18080);
    const oldId = fake.containers.get(NAMES.container(1))!.id;
    fake.calls.length = 0;
    // Real control server maps any activate failure to 409 activation_conflict (serve/revision-control.ts:180).
    fake.overrides.push((args) => args[0] === "exec" && args[8] === "activate" && args[4] !== oldId
      ? { ...OK, stdout: JSON.stringify({ status: 409, body: { error: "activation_conflict" } }) } : undefined);
    await expect(deploy(18081)).rejects.toThrow(/reconciliation/);

    const candidate = fake.containers.get(NAMES.container(2))!;
    expect(candidate.running).toBe(true);
    const calls = fake.calls;
    expect(calls.some((args) => isExec(args, candidate.id, "activate"))).toBe(true);
    expect(calls.filter((args) => args[0] === "rm")).toEqual([]);
    expect(calls.some((args) => isExec(args, oldId, "compensate"))).toBe(false);
    const oldRefs = [oldId, NAMES.container(1)];
    expect(calls.filter((args) => ["stop", "start", "rm", "kill"].includes(args[0]!) && touches(args, oldRefs))).toEqual([]);
    expect(fake.containers.get(NAMES.container(1))).toMatchObject({ id: oldId, running: true });
    const record = readLocalRecord(root, NAME)!;
    expect(record.current).toBe(1);
    expect(record.managed?.containerId).toBe(oldId);
    expect(record.pendingCutover?.candidateContainerId).toBe(candidate.id);
    expect((await fake.fetch("http://127.0.0.1:18080/health").json()).deployment.revision).toBe(1);

  });
});
