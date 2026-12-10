// Real host/client/listener with simulated Docker and stop state. Not a live-container proof; rig only.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startRevisionControlServer, type StopState } from "../serve/revision-control.js";
import type { DockerRunner } from "./docker-runner.js";
import { resumeLocalDocker, stopLocalDocker } from "./local-docker.js";
import { LABELS, localRecordGeneration, readLocalRecord, writeControlCredential, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import { revisionControl } from "./revision-control-client.js";

const credential = `revision-control-${"s".repeat(43)}`;
const runtime = { deploymentId: "sequence-fixture", revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
const stopped = { at: "2026-11-16T00:00:00.000Z", by: "operator", cancelInFlight: false };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture(lastOpSeq?: number) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-op-sequence-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const receipt = { runtime, phase: "active" as const, operationId: "bootstrap-boot-one", committedAdmissionGeneration: 3 };
  const record: LocalDeploymentRecord = { schema: "omega-local-deployment/1", name: runtime.deploymentId,
    prefix: "seq", port: 18119, volume: "seq-data", studio: true, current: 1, stopped, revisions: [],
    ...(lastOpSeq === undefined ? {} : { lastOpSeq }),
    managed: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:8791", receipt } };
  writeLocalRecord(root, record, 0);
  writeControlCredential(root, record.name, 1, credential);
  let live: StopState = stopped;
  const stop = vi.fn(async () => { live = stopped; return live; });
  const resume = vi.fn(async () => { live = null; return live; });
  const server = await startRevisionControlServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(credential).digest("hex")}`,
    ready: async () => ({ protocol: 1, phase: "prepared", runtime }), activate: async () => receipt,
    state: async () => ({ ...receipt, protocol: 1 }), stop, resume });
  cleanups.push(() => server.close(0));
  const endpoint = `http://127.0.0.1:${server.port}`;
  // The managed boot a genuine deploy leaves: the record's containerId inspects as itself with this deployment's labels
  // (owner = sha256 of the project's real path, revision = the live revision). Every other call reaches the wrapped fake untouched.
  const identity = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
  const labels = { [LABELS.managed]: "local-docker", [LABELS.prefix]: record.prefix, [LABELS.name]: record.name,
    [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"), [LABELS.revision]: String(runtime.revision) };
  const proven = (inner: DockerRunner): DockerRunner => async (args, options) =>
    args.length === 5 && args[0] === "container" && args[1] === "inspect" && args[2] === "--format" && args[3] === identity && args[4] === record.managed!.containerId
      ? { code: 0, stdout: JSON.stringify({ id: record.managed!.containerId, labels }), stderr: "" }
      : inner(args, options);
  const docker: DockerRunner = proven(async (args, options) => {
    const action = args.at(-2)!, input = JSON.parse(options!.input as string);
    const response = await fetch(`${endpoint}/revision/${action}`, {
      method: action === "state" ? "GET" : "POST",
      headers: { authorization: `Bearer ${input.credential}`, "content-type": "application/json" },
      ...(action === "state" ? {} : { body: JSON.stringify(input.request) }) });
    return { code: 0, stdout: JSON.stringify({ status: response.status, body: await response.json() }), stderr: "" };
  });
  const snapshot = () => readLocalRecord(root, record.name)! as LocalDeploymentRecord & { lastOpSeq?: number };
  return { root, record, receipt, endpoint, docker, proven, stop, resume, snapshot, live: () => live,
    options: { projectRoot: root, name: record.name, request: { by: "operator" }, retries: 0, docker } };
}

describe("durable local operation-sequence allocation", () => {
  it("a late older resume cannot overwrite an acknowledged newer stop; unknown sequence is not reused", async () => {
    const f = await fixture();
    let late!: () => Promise<unknown>;
    const sequences: number[] = [], persisted: Array<number | undefined> = [];
    const docker: DockerRunner = f.proven(async (args, options) => {
      if (args.at(-2) === "state") return f.docker(args, options);
      const body = JSON.parse(options!.input as string).request;
      sequences.push(body.opSeq);
      persisted.push(f.snapshot().lastOpSeq); // Observe persistence before delivery.
      if (args.at(-2) === "resume") {
        late = () => revisionControl(f.endpoint, credential, runtime, "resume", body);
        return { code: 1, stdout: "", stderr: "fixture unknown delivery" };
      }
      return f.docker(args, options);
    });
    const options = { ...f.options, docker };
    expect(await resumeLocalDocker(options)).toMatchObject({ complete: false, replicas: [{ outcome: "unknown" }] });
    expect(f.snapshot()).toMatchObject({ lastOpSeq: 1, pendingDelivery: { op: "resume" } });
    expect((await stopLocalDocker(options)).complete).toBe(true);
    expect(sequences).toEqual([1, 2]);
    expect(persisted).toEqual([1, 2]);
    expect(f.snapshot()).toMatchObject({ lastOpSeq: 2, pendingDelivery: { op: "resume" } });
    await expect(late()).rejects.toMatchObject({ outcome: "rejected" });
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.live()).toEqual(stopped);
    await expect(resumeLocalDocker(options)).rejects.toThrow(/delivery unresolved/i);
  });

  it("allocates again for every retry after an unknown delivery", async () => {
    const f = await fixture(40), sequences: number[] = [], persisted: Array<number | undefined> = [];
    let first!: () => void;
    const entered = new Promise<void>(resolve => { first = resolve; });
    const docker: DockerRunner = f.proven(async (args, options) => {
      if (args.at(-2) === "state") return { code: 0, stdout: JSON.stringify({ status: 200, body: f.receipt }), stderr: "" };
      const body = JSON.parse(options!.input as string).request;
      sequences.push(body.opSeq);
      persisted.push(f.snapshot().lastOpSeq);
      if (sequences.length === 1) { first(); return { code: 1, stdout: "", stderr: "fixture lost ack" }; }
      return { code: 0, stdout: JSON.stringify({ status: 200, body: { stopped } }), stderr: "" };
    });
    vi.useFakeTimers();
    const pending = stopLocalDocker({ ...f.options, docker, retries: 1 });
    await entered;
    await vi.advanceTimersByTimeAsync(30);
    expect(await pending).toMatchObject({ complete: true, replicas: [{ attempts: 2, ambiguous: true }] });
    expect(sequences).toEqual([41, 42]);
    expect(persisted).toEqual([41, 42]);
    expect(f.snapshot().lastOpSeq).toBe(42);
  });

  it("preserves the sequence across replacement records and refuses rollback or exhaustion", async () => {
    const f = await fixture(50);
    const { lastOpSeq: _lastOpSeq, ...replacement } = f.snapshot();
    writeLocalRecord(f.root, replacement, localRecordGeneration(f.snapshot()));
    expect(f.snapshot().lastOpSeq).toBe(50);
    expect(() => writeLocalRecord(f.root, { ...replacement, lastOpSeq: 49 } as LocalDeploymentRecord,
      localRecordGeneration(f.snapshot()))).toThrow(/sequence/i);
    expect((await stopLocalDocker(f.options)).complete).toBe(true);
    expect(f.snapshot().lastOpSeq).toBe(51);
    const exhausted = await fixture(Number.MAX_SAFE_INTEGER);
    await expect(stopLocalDocker(exhausted.options)).rejects.toThrow(/sequence/i);
    expect(exhausted.stop).not.toHaveBeenCalled();
    expect(exhausted.snapshot().lastOpSeq).toBe(Number.MAX_SAFE_INTEGER);
  });
});
