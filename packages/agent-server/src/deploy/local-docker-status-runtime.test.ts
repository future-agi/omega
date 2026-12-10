import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type DockerResult, type DockerRunner } from "./docker-runner.js";
import { localDockerStatus } from "./local-docker-ops.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, LOCAL_RECORD_SCHEMA, localNames, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import * as records from "./local-record.js";

const NAME = "runtime-fixture", PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME), ID = "a".repeat(64);
const STARTED = "2026-01-02T03:00:00.000Z", NOW = Date.parse("2026-01-02T04:02:03.999Z");
const FORMAT = '{"state":{{json .State}},"restartCount":{{json .RestartCount}},"image":{{json .Config.Image}}}';
const POLICY = "{{.HostConfig.RestartPolicy.Name}}";
const UNKNOWN = { startedAt: null, uptimeSeconds: null, restartCount: null, image: null, oomKilled: null };
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string;
function record(current: number | null = 2): LocalDeploymentRecord {
  return { schema: LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 43123, volume: NAMES.volume, studio: false, current,
    revisions: [3, 1, 2].map((revision) => ({ revision, image: NAMES.image(revision), container: NAMES.container(revision),
      createdAt: "2026-01-01T00:00:00Z", status: revision === 2 ? "live" as const : revision === 3 ? "failed" as const : "replaced" as const,
      bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64) })) };
}
function labels() {
  return { [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"), [LABELS.name]: NAME, [LABELS.prefix]: PREFIX };
}
function fakeDocker() {
  const calls: string[][] = [];
  const state: { identity: DockerResult | Error; runtime: DockerResult | Error; status: DockerResult | Error; policy: DockerResult | Error } = {
    identity: { ...OK, stdout: JSON.stringify({ id: ID, labels: labels() }) },
    runtime: { ...OK, stdout: JSON.stringify({ state: { StartedAt: STARTED, Running: true, OOMKilled: false }, restartCount: 4, image: "example/runtime:current" }) },
    status: { ...OK, stdout: "running\n" },
    policy: { ...OK, stdout: "unless-stopped\n" }
  };
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] !== "container" || args[1] !== "inspect") throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
    const result = args.includes("{{.State.Status}}") ? state.status : args.includes(FORMAT) ? state.runtime
      : args.includes(POLICY) ? state.policy : state.identity;
    if (result instanceof Error) throw result;
    return result;
  };
  return { docker, calls, state };
}
function status(docker: DockerRunner, now = () => NOW) {
  // Structural options keep this tests-only commit type-compatible with the base.
  const options = { projectRoot: root, name: NAME, docker, now };
  return localDockerStatus(options);
}
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-status-runtime-"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ status: "ok" })));
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("local status reports the current revision's uptime, restarts and image", async () => {
  writeLocalRecord(root, record());
  const fake = fakeDocker();
  expect(await status(fake.docker)).toMatchObject({ record: { current: 2 }, container: NAMES.container(2), state: "running",
    runtime: { startedAt: STARTED, uptimeSeconds: 3723, restartCount: 4, image: "example/runtime:current", oomKilled: false } });
  expect(fake.calls).toEqual([
    ["container", "inspect", "--format", "{{.State.Status}}", NAMES.container(2)],
    ["container", "inspect", "--format", expect.stringContaining(".Config.Labels"), NAMES.container(2)],
    ["container", "inspect", "--format", FORMAT, ID]
  ]);
  expect(await status(fake.docker, () => NOW + 60_000)).toMatchObject({ runtime: { uptimeSeconds: 3783 } });
  fake.state.runtime = { ...OK, stdout: JSON.stringify({ state: { StartedAt: STARTED, Running: true, OOMKilled: true }, restartCount: 0, image: "example/runtime:restarted" }) };
  expect(await status(fake.docker)).toMatchObject({ runtime: { uptimeSeconds: 3723, restartCount: 0, oomKilled: true } });
  for (const startedAt of ["not a date", "0001-01-01T00:00:00Z", null]) {
    fake.state.runtime = { ...OK, stdout: JSON.stringify({ state: { StartedAt: startedAt, OOMKilled: false }, restartCount: 0, image: "example/runtime:created" }) };
    expect(await status(fake.docker)).toMatchObject({ runtime: { ...UNKNOWN, restartCount: 0, image: "example/runtime:created", oomKilled: false } });
  }
});

it("local status leaves runtime unknown for a missing or foreign container", async () => {
  writeLocalRecord(root, record());
  const invalid: (DockerResult | Error)[] = [
    { code: 1, stdout: "", stderr: "No such container" }, new Error("daemon unavailable"), { ...OK, stdout: "not JSON" },
    ...[
      { id: ID, labels: { ...labels(), [LABELS.owner]: "another-root" } },
      { id: ID, labels: { ...labels(), [LABELS.name]: "another-deploy" } },
      { id: ID, labels: { ...labels(), [LABELS.prefix]: "another-prefix" } },
      { id: ID, labels: {} }, { id: ID, labels: null }, { id: "mutable-name", labels: labels() }, { labels: labels() }, null
    ].map((value) => ({ ...OK, stdout: JSON.stringify(value) }))
  ];
  for (const identity of invalid) {
    const fake = fakeDocker(); fake.state.identity = identity;
    expect(await status(fake.docker)).toMatchObject({ runtime: UNKNOWN });
    expect(fake.calls.some((args) => args.includes(FORMAT))).toBe(false);
  }
  for (const runtime of [
    { code: 1, stdout: "", stderr: "No such container" }, new Error("inspection failed"),
    ...["not JSON", "[]", "{}", '{"state":null}', JSON.stringify({ state: { StartedAt: "bad", OOMKilled: "false" }, restartCount: -1, image: 7 })]
      .map((stdout) => ({ ...OK, stdout }))
  ]) {
    const fake = fakeDocker(); fake.state.runtime = runtime;
    expect(await status(fake.docker)).toMatchObject({ runtime: UNKNOWN });
    expect(fake.calls.at(-1)?.at(-1)).toBe(ID);
  }
  const missing = fakeDocker();
  missing.state.status = missing.state.identity = new Error("container disappeared");
  expect(await status(missing.docker)).toMatchObject({ state: "missing", runtime: UNKNOWN });
  writeLocalRecord(root, record(null));
  const none = fakeDocker();
  expect(await status(none.docker)).toMatchObject({ container: null, state: "none", runtime: UNKNOWN });
  expect(none.calls).toEqual([]);
});

it("local status flags a managed live revision that Docker would not restart after a crash", async () => {
  const runtime = { deploymentId: NAME, revision: 2, runtimeId: "runtime-2", incarnation: "boot-2" };
  writeLocalRecord(root, { ...record(), managed: { containerId: ID, controlUrl: "http://127.0.0.1:8791",
    receipt: { phase: "active", operationId: "bootstrap-boot-2", runtime, committedAdmissionGeneration: 2 } } }, 0);
  const fake = fakeDocker();
  fake.state.policy = { ...OK, stdout: "no\n" };
  const flagged = await status(fake.docker);
  expect(flagged).toMatchObject({ state: "running", restartOnCrash: false });
  // Read from the live boot's exact id, never its reusable name.
  expect(fake.calls).toContainEqual(["container", "inspect", "--format", POLICY, ID]);
  // The flag carries no Docker output.
  expect(JSON.stringify(flagged)).not.toContain("HostConfig");
  for (const policy of [{ ...OK, stdout: "unless-stopped\n" }, { ...OK, stdout: "always" }, { code: 1, stdout: "", stderr: "No such container" },
    new Error("daemon unavailable")]) {
    fake.state.policy = policy;
    expect(Object.hasOwn((await status(fake.docker))!, "restartOnCrash")).toBe(false);
  }
});

const RETIRED = "d".repeat(64), RETIRING = { revision: 1, containerId: RETIRED };
/** The record as Docker left it mid-cutover: written as JSON, as a deploy would, so `retiring` is plain own data. */
function saveJson(value: object): void {
  const directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(value));
}
function withWindow(value: LocalDeploymentRecord, seconds: number): LocalDeploymentRecord {
  return { ...value, revisions: value.revisions.map((item) => item.revision === 1 ? { ...item, drainTimeoutS: seconds } : item) };
}
/** Answers the retired container's state read (by its exact id) with `retired`; every other read as fakeDocker does. */
function retiringDocker(retired: DockerResult | Error) {
  const fake = fakeDocker();
  const docker: DockerRunner = async (args, options) => {
    if (args.at(-1) !== RETIRED) return fake.docker(args, options);
    fake.calls.push([...args]);
    if (retired instanceof Error) throw retired;
    return retired;
  };
  return { ...fake, docker };
}

/** A deploy holding this deployment's lifecycle lock, as withLocalLifecycle records it. */
function holdLifecycle(pid = process.pid): void {
  const directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "lifecycle-lock.json"), JSON.stringify({ pid, startedAt: Date.now(), op: "deploy", owner: "00000000-0000-4000-8000-000000000000" }));
}

/** The marker a deploy's reclaim writes beside the record while it stops the retired container. */
function markStopping(windowS: number, pid = process.pid): void {
  const directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "retired-stop.json"), JSON.stringify({ revision: 1, containerId: RETIRED, pid, startedAt: new Date(NOW).toISOString(), windowS }));
}

it("local status reports the retired revision as draining for the stop's window while a live deploy's marker names it", async () => {
  saveJson(withWindow({ ...record(), retiring: RETIRING }, 45));
  markStopping(45);
  const fake = retiringDocker({ ...OK, stdout: "running\n" });
  expect(await status(fake.docker)).toMatchObject({ state: "running", draining: { revision: 1, drainSeconds: 45 } });
  expect(fake.calls.some((call) => call.at(-1) === RETIRED), "the marker is read before any Docker call for the retired container").toBe(false);
  markStopping(30);
  expect((await status(fake.docker))?.draining).toEqual({ revision: 1, drainSeconds: 30 });
  // The window is measured against status's own clock: past window plus a minute, the marker is not trusted.
  const late = await status(fake.docker, () => NOW + (30 + 60) * 1000 + 1);
  expect(late).toMatchObject({ retiredRunning: { revision: 1 } });
  expect(Object.hasOwn(late!, "draining")).toBe(false);
});

it("local status reports a retired container left running with no deploy stopping it as retired and still running", async () => {
  saveJson(withWindow({ ...record(), retiring: RETIRING }, 45));
  for (const hold of [() => undefined, () => holdLifecycle(spawnSync(process.execPath, ["-e", ""]).pid),
    // A restart holds the lifecycle lock with op "deploy" and stops nothing; a marker whose process is gone is not trusted.
    () => holdLifecycle(), () => markStopping(45, spawnSync(process.execPath, ["-e", ""]).pid)]) {
    hold();
    const view = await status(retiringDocker({ ...OK, stdout: "running\n" }).docker);
    expect(view).toMatchObject({ state: "running", retiredRunning: { revision: 1 } });
    expect(Object.hasOwn(view!, "draining")).toBe(false);
  }
});

it("local status keeps today's view when the retired container stopped, is gone or cannot be read", async () => {
  saveJson(record());
  holdLifecycle();
  const today = await status(fakeDocker().docker);
  expect(Object.hasOwn(today!, "draining")).toBe(false);
  for (const answer of [{ ...OK, stdout: "exited\n" }, { code: 1, stdout: "", stderr: "Error: No such container: " + RETIRED },
    new Error("daemon unavailable")]) {
    saveJson({ ...record(), retiring: RETIRING });
    const view = await status(retiringDocker(answer).docker);
    expect(Object.hasOwn(view!, "draining")).toBe(false);
    const { retiring: _retiring, ...unchanged } = view!.record;
    expect({ ...view, record: unchanged }).toEqual(today);
  }
});

it("local status ignores an inherited or getter retiring field", async () => {
  const running = retiringDocker({ ...OK, stdout: "running\n" });
  const read = vi.spyOn(records, "readLocalRecord");
  read.mockReturnValue(Object.assign(Object.create({ retiring: RETIRING }) as LocalDeploymentRecord, record()));
  expect(Object.hasOwn((await status(running.docker))!, "draining")).toBe(false);
  const getter = record();
  Object.defineProperty(getter, "retiring", { get: () => RETIRING, enumerable: true });
  read.mockReturnValue(getter);
  expect(Object.hasOwn((await status(running.docker))!, "draining")).toBe(false);
  expect(running.calls.some((call) => call.at(-1) === RETIRED)).toBe(false);
});

it("local status names the live revision's limits, null for no limit, and none without a live revision", async () => {
  const fake = fakeDocker();
  const withLimits = (resources: unknown, current: number | null = 2) => {
    const base = record(current);
    return { ...base, revisions: base.revisions.map((item) => item.revision === 2 ? { ...item, resources } : item) } as LocalDeploymentRecord;
  };
  writeLocalRecord(root, withLimits({ memory: "768m" }));
  expect((await status(fake.docker))?.limits).toEqual({ memory: "768m", cpus: null });
  writeLocalRecord(root, withLimits({ memory: "1g", cpus: 1.5 }));
  expect((await status(fake.docker))?.limits).toEqual({ memory: "1g", cpus: 1.5 });
  writeLocalRecord(root, record());
  expect((await status(fake.docker))?.limits).toEqual({ memory: null, cpus: null });
  writeLocalRecord(root, record(null));
  expect(Object.hasOwn((await status(fake.docker))!, "limits")).toBe(false);
});
