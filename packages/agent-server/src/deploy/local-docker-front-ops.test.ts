// Deterministic Docker simulation, real source record/CAS operations; no daemon or live traffic.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerRunner } from "./docker-runner.js";
import { assertLocalNamespaceOwner, localDockerStatus, teardownLocalDocker } from "./local-docker-ops.js";
import { LABELS, localNames, readLocalRecord, removeLocalRecord, tokenFileOf, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "front-fixture", PREFIX = "omega-deploy", NAMES = localNames(PREFIX, NAME);
const FRONT = `${PREFIX}-${NAME}-front`, NETWORK = `${PREFIX}-${NAME}-net`;
const FRONT_ID = "a".repeat(64), NETWORK_ID = "b".repeat(64), REVISION_ID = "c".repeat(64);
const ROLE = "org.omega.deploy.role";
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
type Front = { containerId: string; network: string; generation: number; targetRevision: number };
type RecordWithFront = LocalDeploymentRecord & { front?: Front };
type Resource = { id: string; labels: Record<string, string>; state?: string; createdAt?: string };
let root: string;
beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  root = mkdtempSync(path.join(SCRATCH, "front-ops-"));
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status: "ok" }));
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function fixture() {
  removeLocalRecord(root, NAME);
  const labels = { [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME,
    [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex") };
  const front: Front = { containerId: FRONT_ID, network: NETWORK, generation: 4, targetRevision: 2 };
  const record: RecordWithFront = { schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18451,
    volume: NAMES.volume, studio: true, current: 2, front, revisions: [{ revision: 2, container: NAMES.container(2),
      image: NAMES.image(2), createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }] };
  writeLocalRecord(root, record, 0);
  writeFileSync(tokenFileOf(root, NAME), "t".repeat(43), { mode: 0o600 });
  const containers = new Map<string, Resource>([
    [NAMES.container(2), { id: REVISION_ID, labels: { ...labels }, state: "running" }],
    [FRONT, { id: FRONT_ID, labels: { ...labels, [ROLE]: "front" }, state: "running" }]
  ]);
  const networks = new Map<string, Resource>([[NETWORK, { id: NETWORK_ID, labels: { ...labels } }]]);
  const volumes = new Map<string, Resource>([[NAMES.volume, { id: "volume", labels: { ...labels }, createdAt: "first-volume" }]]);
  const calls: string[][] = [];
  const hooks: { beforeRemove?: () => void; failNetwork?: boolean } = {};
  const matches = (name: string, item: Resource, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5));
    const at = filter.indexOf("=", 6);
    return item.labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const docker: DockerRunner = async args => {
    calls.push([...args]);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "image" && args[1] === "ls") return ok();
    const resources = args[0] === "container" ? containers : args[0] === "network" ? networks : args[0] === "volume" ? volumes : undefined;
    if (resources && args[1] === "ls") {
      return ok([...resources].filter(([name, item]) => matches(name, item, args)).map(([name, item]) =>
        args.at(-1) === "{{.ID}}" ? item.id : name).join("\n"));
    }
    if (resources && args[1] === "inspect") {
      const item = resources.get(args.at(-1)!) ?? [...resources.values()].find(value => value.id === args.at(-1));
      if (!item) return { code: 1, stdout: "", stderr: `No such ${args[0]}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format.includes(".State.Status")) return ok(item.state);
      if (format.includes(".CreatedAt")) return ok(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      return ok(JSON.stringify(format.includes(".Id") ? { id: item.id, labels: item.labels } : item.labels));
    }
    if (args[0] === "rm") {
      hooks.beforeRemove?.();
      for (const [name, item] of containers) if (args.slice(2).includes(item.id)) containers.delete(name);
      return ok();
    }
    if (resources && args[1] === "rm") {
      if (args[0] === "network" && hooks.failNetwork) return { code: 1, stdout: "", stderr: "Network removal failed" };
      for (const [name, item] of resources) if (args.slice(2).includes(args[0] === "volume" ? name : item.id)) resources.delete(name);
      return ok();
    }
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  const teardown = (keepData = false) => teardownLocalDocker({ projectRoot: root, name: NAME, docker, keepData });
  return { front, labels, containers, networks, volumes, docker, calls, hooks, teardown };
}
const read = () => readLocalRecord(root, NAME)! as RecordWithFront;
const mutations = (calls: string[][]) => calls.filter(args => args[0] === "rm" || args[1] === "rm");

it("teardown removes the front container and the deployment network", async () => {
  const f = fixture();
  await f.teardown();
  expect(f.containers.size).toBe(0);
  expect(f.networks.size).toBe(0);
  expect(f.calls).toContainEqual(["network", "rm", NETWORK_ID]);
  expect(f.calls.findIndex(args => args[0] === "rm")).toBeLessThan(f.calls.findIndex(args => args[0] === "network" && args[1] === "rm"));
  expect(readLocalRecord(root, NAME)).toBeUndefined();
  expect(NAMES).toMatchObject({ front: FRONT, network: NETWORK });
});

it("keep-data teardown removes the front and keeps the data volume", async () => {
  const f = fixture(), volume = f.volumes.get(NAMES.volume), before = read();
  expect(await f.teardown(true)).toMatchObject({ containers: [NAMES.container(2), FRONT], volumes: [], keptData: true });
  expect(f.networks.size).toBe(0);
  expect(f.containers.size).toBe(0);
  expect(f.volumes.get(NAMES.volume)).toBe(volume);
  expect(read()).toMatchObject({ current: null, generation: before.generation! + 1 });
  expect(read()).not.toHaveProperty("front");
  expect(readFileSync(tokenFileOf(root, NAME), "utf8")).toBe("t".repeat(43));
});

it("status reports the front and its target revision", async () => {
  const f = fixture();
  expect(await localDockerStatus({ projectRoot: root, name: NAME, docker: f.docker })).toMatchObject({
    container: NAMES.container(2), state: "running", front: { ...f.front, state: "running" }, url: "http://127.0.0.1:18451"
  });
  expect(f.calls).toContainEqual(["container", "inspect", "--format", "{{.State.Status}}", FRONT_ID]);
  f.containers.delete(FRONT);
  expect(await localDockerStatus({ projectRoot: root, name: NAME, docker: f.docker })).toMatchObject({ front: { ...f.front, state: "missing" } });
});

it("a foreign container with the front's name is never removed", async () => {
  const f = fixture();
  // Strip selection labels too: discovery must include the recorded front's exact name.
  f.containers.set(FRONT, { id: "d".repeat(64), labels: { [LABELS.owner]: "another-root" }, state: "running" });
  await expect(f.teardown()).rejects.toThrow(/not owned/);
  expect(mutations(f.calls)).toEqual([]);
  expect(f.containers.get(FRONT)?.id).toBe("d".repeat(64));
});

it.each(["container", "network"] as const)("verifies the complete %s ownership tuple before any deletion", async kind => {
  for (const key of [LABELS.owner, LABELS.managed, LABELS.prefix, LABELS.name, ...(kind === "container" ? [ROLE] : [])]) {
    const f = fixture(), resources = kind === "container" ? f.containers : f.networks;
    delete resources.get(kind === "container" ? FRONT : NETWORK)!.labels[key];
    await expect(f.teardown()).rejects.toThrow(/not owned/);
    expect(mutations(f.calls)).toEqual([]);
  }
});

it("a frontless record still refuses an unlabelled foreign container holding the front name", async () => {
  const f = fixture();
  const frontless = Object.fromEntries(Object.entries(read()).filter(([key]) => key !== "front" && key !== "generation")) as unknown as LocalDeploymentRecord;
  removeLocalRecord(root, NAME);
  writeLocalRecord(root, frontless, 0);
  f.networks.delete(NETWORK);
  f.containers.set(FRONT, { id: "d".repeat(64), labels: {}, state: "running" });
  await expect(assertLocalNamespaceOwner(f.docker, root, PREFIX, NAME, read())).rejects.toThrow(/not owned/);
  await expect(f.teardown()).rejects.toThrow(/not owned/);
  expect(mutations(f.calls)).toEqual([]);
  expect(f.containers.get(FRONT)?.id).toBe("d".repeat(64));
});

it("namespace preflight checks front and network ownership without a teardown inventory", async () => {
  const f = fixture();
  f.networks.get(NETWORK)!.labels[LABELS.owner] = "foreign";
  await expect(assertLocalNamespaceOwner(f.docker, root, PREFIX, NAME, read())).rejects.toThrow(/not owned/);
  expect(mutations(f.calls)).toEqual([]);
});

it("removes only captured front and network IDs after same-name replacements arrive", async () => {
  const f = fixture();
  f.hooks.beforeRemove = () => {
    f.containers.set(FRONT, { id: "d".repeat(64), labels: { [LABELS.owner]: "foreign" } });
    f.networks.set(NETWORK, { id: "e".repeat(64), labels: { [LABELS.owner]: "foreign" } });
  };
  await f.teardown(true);
  expect(f.containers.get(FRONT)?.id).toBe("d".repeat(64));
  expect(f.networks.get(NETWORK)?.id).toBe("e".repeat(64));
  expect(f.calls).toContainEqual(["network", "rm", NETWORK_ID]);
  expect(mutations(f.calls).some(args => args.includes(FRONT) || args.includes(NETWORK))).toBe(false);
});

it("discovers labelled front resources even when the local record is lost", async () => {
  const f = fixture();
  removeLocalRecord(root, NAME);
  await f.teardown();
  expect(f.networks.size).toBe(0);
  expect(f.containers.size).toBe(0);
});

it.each([false, true])("teardown removes an orphan labelled deployment network when the record and the front are both gone (keepData=%s)", async keepData => {
  const f = fixture(), volume = f.volumes.get(NAMES.volume);
  removeLocalRecord(root, NAME);
  f.containers.clear();
  expect(await f.teardown(keepData)).toMatchObject({ containers: [], keptData: keepData, volumes: keepData ? [] : [NAMES.volume] });
  expect(f.networks.size).toBe(0);
  expect(f.calls.filter(args => args[0] === "network" && args[1] === "rm")).toEqual([["network", "rm", NETWORK_ID]]);
  const inspected = f.calls.findIndex(args => args[0] === "network" && args[1] === "inspect" && args.at(-1) === NETWORK);
  expect(inspected).toBeGreaterThanOrEqual(0);
  expect(inspected).toBeLessThan(f.calls.findIndex(args => args[1] === "rm"));
  expect(f.volumes.get(NAMES.volume)).toBe(keepData ? volume : undefined);
  if (keepData) expect(f.calls.some(args => args[0] === "volume" && args[1] === "rm")).toBe(false);
});

it.each([LABELS.owner, LABELS.managed, LABELS.prefix, LABELS.name])("refuses an orphan same-name network with a missing or foreign %s label", async key => {
  for (const missing of [true, false]) {
    const f = fixture();
    removeLocalRecord(root, NAME);
    f.containers.clear();
    if (missing) delete f.networks.get(NETWORK)!.labels[key];
    else f.networks.get(NETWORK)!.labels[key] = "foreign";
    await expect(assertLocalNamespaceOwner(f.docker, root, PREFIX, NAME, undefined)).rejects.toThrow(/not owned/);
    await expect(f.teardown(true)).rejects.toThrow(/not owned/);
    expect(mutations(f.calls)).toEqual([]);
    expect(f.networks.get(NETWORK)?.id).toBe(NETWORK_ID);
  }
});

it("frontless preflight enumerates both labelled networks and the exact network name", async () => {
  const f = fixture();
  removeLocalRecord(root, NAME);
  f.containers.clear();
  await assertLocalNamespaceOwner(f.docker, root, PREFIX, NAME, undefined);
  expect(f.calls.filter(args => args[0] === "network" && args[1] === "ls")).toEqual([
    ["network", "ls", "--filter", `label=${LABELS.prefix}=${PREFIX}`, "--filter", `label=${LABELS.name}=${NAME}`, "--format", "{{.Name}}"],
    ["network", "ls", "--filter", `name=${NETWORK}`, "--format", "{{.Name}}"]
  ]);
  expect(f.calls.some(args => args[0] === "network" && args[1] === "inspect" && args.at(-1) === NETWORK)).toBe(true);
  expect(mutations(f.calls)).toEqual([]);
});

const networkDiscoveryFailures = (["label listing", "name listing", "inspect"] as const).flatMap(step =>
  (["nonzero exit", "throw"] as const).flatMap(failure =>
    (["preflight", "teardown", "keep-data teardown"] as const).map(operation => ({ step, failure, operation }))));

it.each(networkDiscoveryFailures)("network discovery failures fail closed before any teardown mutation ($operation, $step, $failure)", async ({ step, failure, operation }) => {
  const f = fixture(), before = read();
  const message = `Injected ${step} ${failure}`;
  const docker: DockerRunner = async (args, options) => {
    const target = step === "inspect" ? args[1] === "inspect" && args.at(-1) === NETWORK
      : args[1] === "ls" && (step === "name listing" ? args.includes(`name=${NETWORK}`)
        : args.includes(`label=${LABELS.prefix}=${PREFIX}`) && args.includes(`label=${LABELS.name}=${NAME}`));
    if (args[0] !== "network" || !target) return f.docker(args, options);
    if (failure === "throw") throw new Error(message);
    return { code: 1, stdout: "", stderr: message };
  };
  const result = operation === "preflight" ? assertLocalNamespaceOwner(docker, root, PREFIX, NAME, before)
    : teardownLocalDocker({ projectRoot: root, name: NAME, docker, keepData: operation === "keep-data teardown" });
  await expect(result).rejects.toThrow(message);
  expect(mutations(f.calls)).toEqual([]);
  expect(read()).toEqual(before);
});

it("orphan network teardown removes only the captured ID after a same-name replacement arrives", async () => {
  const f = fixture();
  removeLocalRecord(root, NAME);
  f.containers.delete(FRONT);
  f.hooks.beforeRemove = () => f.networks.set(NETWORK, { id: "e".repeat(64), labels: { [LABELS.owner]: "foreign" } });
  await f.teardown(true);
  expect(f.networks.get(NETWORK)?.id).toBe("e".repeat(64));
  expect(f.calls.filter(args => args[0] === "network" && args[1] === "rm")).toEqual([["network", "rm", NETWORK_ID]]);
});

it("a frontless deployment with no network makes no network removal call", async () => {
  const f = fixture();
  removeLocalRecord(root, NAME);
  f.containers.delete(FRONT);
  f.networks.clear();
  // Docker name filters are substring matches; an unlabelled near-name is not the exact namespace anchor.
  f.networks.set(`${NETWORK}-foreign`, { id: "e".repeat(64), labels: {} });
  await f.teardown(true);
  expect(f.calls.some(args => args[0] === "network" && (args[1] === "rm" || args[1] === "inspect"))).toBe(false);
  expect(f.networks.has(`${NETWORK}-foreign`)).toBe(true);
  expect(f.volumes.has(NAMES.volume)).toBe(true);
});

it("leaves front authority in the record when network removal fails", async () => {
  const f = fixture(), before = read();
  f.hooks.failNetwork = true;
  await expect(f.teardown(true)).rejects.toThrow(/Network removal failed/);
  expect(read()).toEqual(before);
});

it("front writes and retirement retain the record generation CAS", async () => {
  const f = fixture(), before = read();
  expect(() => writeLocalRecord(root, { ...before, front: { ...f.front, generation: 5 } } as RecordWithFront)).toThrow(/generation/i);
  writeLocalRecord(root, { ...before, front: { ...f.front, generation: 5 } } as RecordWithFront, before.generation);
  expect(() => writeLocalRecord(root, before, before.generation)).toThrow(/generation/i);
  f.hooks.beforeRemove = () => { const latest = read(); writeLocalRecord(root, { ...latest, port: 18452 }, latest.generation); };
  await expect(f.teardown(true)).rejects.toThrow(/generation/i);
  expect(read()).toMatchObject({ front: { generation: 5 }, port: 18452 });
});

it("ignores inherited caller options and inherited front metadata", async () => {
  const f = fixture(), inherited = vi.fn();
  const options = Object.assign(Object.create({ keepData: true, onObserved: inherited }), { projectRoot: root, name: NAME, docker: f.docker });
  expect(await teardownLocalDocker(options)).toMatchObject({ keptData: false, volumes: [NAMES.volume] });
  expect(inherited).not.toHaveBeenCalled();
  const again = fixture(), plain = { ...read() };
  delete plain.front;
  removeLocalRecord(root, NAME);
  writeLocalRecord(root, Object.assign(Object.create({ front: again.front }), plain), 0);
  expect(read()).not.toHaveProperty("front");
  expect(await localDockerStatus({ projectRoot: root, name: NAME, docker: again.docker })).not.toHaveProperty("front");
});
