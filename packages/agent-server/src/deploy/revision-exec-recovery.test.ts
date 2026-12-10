// Cloud-only behavioral specifications: fake Docker, real host records, no host HTTP on exec paths.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import * as records from "./local-record.js";
import * as control from "./revision-control-client.js";
import type { ActivationReceipt, ActivationRequest, ControlReply, ControlRuntime } from "./revision-control-client.js";
import { reconcilePendingCutover } from "./revision-cutover.js";

type Bootstrap = (docker: DockerRunner, id: string, port: number, bearer: string,
  expected: Pick<ControlRuntime, "deploymentId" | "revision">, generation: number, timeoutMs?: number) => Promise<ActivationReceipt>;
type Compensate = (docker: DockerRunner, id: string, port: number, bearer: string,
  request: ActivationRequest, candidate: ControlRuntime, timeoutMs?: number) => Promise<ActivationReceipt>;
type Transport = {
  readonly candidate: (action: "activate" | "state", request: ActivationRequest) => Promise<ControlReply>;
  readonly compensate: (request: ActivationRequest, candidate: ControlRuntime) => Promise<ActivationReceipt>;
};
const api = control as typeof control & { readBootstrapReceipt?: Bootstrap; revisionCompensateExec?: Compensate };
// BASE can query state only with a known acknowledgement, and has no compensation verb.
// Both fallback drivers exercise existing behavior, not missing exports or collection errors.
const bootstrap: Bootstrap = api.readBootstrapReceipt ?? (async (docker, id, port, bearer, expected, _generation, timeout) =>
  await control.revisionControlExec(docker, id, port, bearer, expected, "state", undefined, timeout) as ActivationReceipt);
const compensate: Compensate = api.revisionCompensateExec ?? (async (docker, id, port, bearer, request, _candidate, timeout) =>
  await control.revisionControlExec(docker, id, port, bearer, request.runtime, "activate", request, timeout) as ActivationReceipt);
// The extra argument is ignored on BASE, which still tries host HTTP.
const reconcile = reconcilePendingCutover as (root: string, name: string, generation: number, bearer: string,
  deadCandidateId?: string, transport?: Transport) => ReturnType<typeof reconcilePendingCutover>;
const NAME = "exec-recovery-fixture", OLD_ID = "a".repeat(64), ID = "b".repeat(64), PORT = 8791;
const BEARER = "exec-recovery-fixture-only";
const OLD: ControlRuntime = { deploymentId: NAME, revision: 1, runtimeId: "old", incarnation: "old-boot" };
const NEXT: ControlRuntime = { deploymentId: NAME, revision: 2, runtimeId: "next", incarnation: "next-boot" };
const REQUEST: ActivationRequest = { operationId: "replace-two", runtime: NEXT, expectedAdmissionGeneration: 7 };
const BOOTSTRAP: ActivationReceipt = { phase: "active", operationId: `bootstrap-${OLD.incarnation}`, runtime: OLD, committedAdmissionGeneration: 7 };
const ACTIVE: ActivationReceipt = { phase: "active", operationId: REQUEST.operationId, runtime: NEXT, committedAdmissionGeneration: 8 };
const COMPENSATION: ActivationRequest = { ...REQUEST, runtime: OLD, expectedAdmissionGeneration: 8 };
const RESTORED: ActivationReceipt = { ...ACTIVE, runtime: OLD, committedAdmissionGeneration: 9 };
const PREPARED = { phase: "prepared", protocol: 1, runtime: NEXT } as const;
const envelope = (body: unknown, status = 200): DockerResult => ({ code: 0, stdout: JSON.stringify({ status, body }), stderr: "" });
function fakeDocker(result: DockerResult | (() => Promise<DockerResult>)) {
  const calls: { args: readonly string[]; options: DockerCallOptions | undefined }[] = [];
  const run: DockerRunner = async (args, options) => {
    calls.push({ args: [...args], options });
    return typeof result === "function" ? result() : result;
  };
  return { run, calls };
}
async function checkScript(call: ReturnType<typeof fakeDocker>["calls"][number], action: string, body?: unknown) {
  const fetcher = vi.fn(async () => ({ status: 200, json: async () => ({}) }));
  await runInNewContext(call.args[7]!, { Buffer,
    process: { argv: ["node", action, String(PORT)], stdin: Readable.from([Buffer.from(call.options!.input!)]),
      stdout: { write: (_line: string, done: () => void) => done() }, exit: vi.fn() },
    fetch: fetcher, AbortSignal: { timeout: () => new AbortController().signal }
  });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:${PORT}/revision/${action}`, {
    method: body === undefined ? "GET" : "POST", redirect: "error",
    headers: { authorization: `Bearer ${BEARER}`, "content-type": "application/json" }, signal: expect.anything(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}
const roots: string[] = [];
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Host HTTP is forbidden on exec paths"); }));
});
afterEach(async () => {
  try { expect(globalThis.fetch).not.toHaveBeenCalled(); }
  finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  }
});

it("a managed bootstrap receipt is read over exec only for its expected generation", async () => {
  const docker = fakeDocker(envelope(BOOTSTRAP));
  const receipt = await bootstrap(docker.run, OLD_ID, PORT, BEARER, OLD, 6);
  expect(receipt).toEqual(BOOTSTRAP);
  expect(receipt.runtime).not.toBe(OLD);
  expect(docker.calls).toHaveLength(1);
  expect(docker.calls[0]!.args).toEqual(["exec", "-i", "-u", "0", OLD_ID, "node", "-e", expect.any(String), "state", String(PORT)]);
  expect(docker.calls[0]!.args.join(" ")).not.toContain(BEARER);
  expect(docker.calls[0]!.options).toEqual({ input: JSON.stringify({ credential: BEARER }) + "\n", timeoutMs: 3_000 });
  await checkScript(docker.calls[0]!, "state");
  for (const body of [
    { ...BOOTSTRAP, phase: "prepared" }, { ...BOOTSTRAP, phase: "activating" }, { ...BOOTSTRAP, phase: "ownership-lost" },
    { ...BOOTSTRAP, operationId: "not-bootstrap" }, { ...BOOTSTRAP, committedAdmissionGeneration: 6 },
    { ...BOOTSTRAP, committedAdmissionGeneration: 8 }, { ...BOOTSTRAP, committedAdmissionGeneration: "7" },
    { ...BOOTSTRAP, runtime: { ...OLD, deploymentId: "other" } }, { ...BOOTSTRAP, runtime: NEXT },
    { ...BOOTSTRAP, runtime: { ...OLD, incarnation: "other-boot" } }, null
  ]) await expect(bootstrap(fakeDocker(envelope(body)).run, OLD_ID, PORT, BEARER, OLD, 6)).rejects.toMatchObject({ outcome: "rejected" });
  const inheritedRead = vi.fn(() => { throw new Error("Inherited field read"); });
  const inherited = Object.create(Object.defineProperty({}, "deploymentId", { get: inheritedRead })) as ControlRuntime;
  Object.assign(inherited, { revision: 1 });
  await expect(bootstrap(docker.run, OLD_ID, PORT, BEARER, inherited, 6)).rejects.toMatchObject({ outcome: "rejected" });
  expect(inheritedRead).not.toHaveBeenCalled();
  for (const generation of [-1, NaN, 1.5, Number.MAX_SAFE_INTEGER]) {
    await expect(bootstrap(docker.run, OLD_ID, PORT, BEARER, OLD, generation)).rejects.toMatchObject({ outcome: "rejected" });
  }
  for (const result of [envelope(BOOTSTRAP, 500), { ...envelope(BOOTSTRAP), code: 1 },
    { code: 0, stdout: BEARER, stderr: "" }, { ...envelope(BOOTSTRAP), stdout: "x".repeat(65537) }]) {
    await expect(bootstrap(fakeDocker(result).run, OLD_ID, PORT, BEARER, OLD, 6)).rejects.toMatchObject({ outcome: "rejected", message: expect.not.stringContaining(BEARER) });
  }
});

it("compensation over exec posts the fenced request with the candidate and returns the previous receipt", async () => {
  const docker = fakeDocker(envelope(RESTORED));
  await expect(compensate(docker.run, OLD_ID, PORT, BEARER, COMPENSATION, NEXT)).resolves.toEqual(RESTORED);
  expect(docker.calls).toHaveLength(1);
  const call = docker.calls[0]!;
  expect(call.args).toEqual(["exec", "-i", "-u", "0", OLD_ID, "node", "-e", expect.any(String), "compensate", String(PORT)]);
  expect(call.args.join(" ")).not.toContain(BEARER);
  expect(call.args.join(" ")).not.toContain(REQUEST.operationId);
  expect(call.options).toEqual({ input: JSON.stringify({ credential: BEARER, request: { ...COMPENSATION, candidate: NEXT } }) + "\n", timeoutMs: 3_000 });
  await checkScript(call, "compensate", { ...COMPENSATION, candidate: NEXT });
  for (const body of [ACTIVE, { ...RESTORED, operationId: "wrong" }, { ...RESTORED, committedAdmissionGeneration: 8 },
    { ...RESTORED, runtime: { ...OLD, incarnation: "restarted" } }, { ...RESTORED, phase: "prepared" }]) {
    await expect(compensate(fakeDocker(envelope(body)).run, OLD_ID, PORT, BEARER, COMPENSATION, NEXT)).rejects.toMatchObject({ outcome: "unknown" });
  }
  const unused = fakeDocker(envelope(RESTORED));
  await expect(compensate(unused.run, OLD_ID, PORT, BEARER, Object.create(COMPENSATION) as ActivationRequest, NEXT)).rejects.toMatchObject({ outcome: "unknown" });
  await expect(compensate(unused.run, OLD_ID, PORT, BEARER, COMPENSATION, Object.create(NEXT) as ControlRuntime)).rejects.toMatchObject({ outcome: "unknown" });
  await expect(compensate(unused.run, "old-name", PORT, BEARER, COMPENSATION, NEXT)).rejects.toMatchObject({ outcome: "unknown" });
  expect(unused.calls).toEqual([]);
  for (const result of [envelope(RESTORED, 409), { ...envelope(RESTORED), code: 137 },
    { code: 0, stdout: BEARER, stderr: "" }, { ...envelope(RESTORED), stdout: "é".repeat(33 * 1024) }]) {
    const failed = fakeDocker(result);
    await expect(compensate(failed.run, OLD_ID, PORT, BEARER, COMPENSATION, NEXT)).rejects.toMatchObject({ outcome: "unknown", message: expect.not.stringContaining(BEARER) });
    expect(failed.calls).toHaveLength(1);
  }
  vi.useFakeTimers();
  for (const mutate of [false, true]) {
    const stalled = fakeDocker(() => new Promise<DockerResult>(() => undefined));
    const pending = (mutate ? compensate(stalled.run, OLD_ID, PORT, BEARER, COMPENSATION, NEXT)
      : bootstrap(stalled.run, OLD_ID, PORT, BEARER, OLD, 6)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toMatchObject({ outcome: mutate ? "unknown" : "rejected" });
    expect(stalled.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  }
});

it("reconcile with an exec transport never uses host HTTP", async () => {
  const scratch = fileURLToPath(new URL("../../.omega", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "exec-reconcile-"));
  roots.push(root);
  records.writeLocalRecord(root, { schema: "omega-local-deployment/1", name: NAME, prefix: "fixture", port: 18080,
    volume: "fixture-data", studio: true, current: 1,
    revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }],
    managed: { containerId: OLD_ID, controlUrl: "http://127.0.0.1:19001", receipt: BOOTSTRAP }
  }, 0);
  records.reservePendingCutover(root, NAME, 1, REQUEST, ID, "http://127.0.0.1:19002");
  const reserved = records.readLocalRecord(root, NAME);
  let state: ControlReply = PREPARED, lostResponse = false, dead = false;
  const docker = fakeDocker(async (): Promise<DockerResult> => {
    const call = docker.calls.at(-1)!;
    if (call.args[4] === OLD_ID) return envelope(RESTORED);
    if (dead) throw new Error("Candidate unavailable");
    if (call.args[8] === "activate") {
      state = ACTIVE;
      if (lostResponse) throw new Error("Activation reply lost");
    }
    return envelope(state);
  });
  const transport: Transport = {
    candidate: vi.fn((action, request) => control.revisionControlExec(docker.run, ID, PORT, BEARER, NEXT, action, request)),
    compensate: vi.fn((request, candidate) => compensate(docker.run, OLD_ID, PORT, BEARER, request, candidate))
  };
  expect(await reconcile(root, NAME, 2, BEARER, undefined, transport)).toEqual({ phase: "active", receipt: ACTIVE });
  expect(transport.candidate).toHaveBeenNthCalledWith(1, "state", REQUEST);
  expect(transport.candidate).toHaveBeenNthCalledWith(2, "activate", REQUEST);
  expect(records.readLocalRecord(root, NAME)).toEqual(reserved);
  state = PREPARED;
  lostResponse = true;
  expect(await reconcile(root, NAME, 2, BEARER, undefined, transport)).toEqual({ phase: "active", receipt: ACTIVE });
  expect(docker.calls.slice(-3).map(call => call.args[8])).toEqual(["state", "activate", "state"]);
  expect(await reconcile(root, NAME, 1, BEARER, undefined, transport)).toEqual({ phase: "unknown" });
  dead = true;
  expect(await reconcile(root, NAME, 2, BEARER, undefined, transport)).toEqual({ phase: "unknown" });
  expect(await reconcile(root, NAME, 2, BEARER, "c".repeat(64), transport)).toEqual({ phase: "unknown" });
  expect(transport.compensate).not.toHaveBeenCalled();
  expect(records.readLocalRecord(root, NAME)).toEqual(reserved);
  const inheritedRead = vi.fn(() => { throw new Error("Inherited transport read"); });
  const inherited = Object.create(Object.defineProperty({}, "candidate", { get: inheritedRead })) as Transport;
  expect(await reconcile(root, NAME, 2, BEARER, ID, inherited)).toEqual({ phase: "unknown" });
  expect(inheritedRead).not.toHaveBeenCalled();
  expect(await reconcile(root, NAME, 2, BEARER, ID, transport)).toEqual({ phase: "restored", receipt: RESTORED, cleanupCandidateId: ID });
  expect(transport.compensate).toHaveBeenCalledExactlyOnceWith(COMPENSATION, NEXT);
  expect(docker.calls.at(-1)!.args[4]).toBe(OLD_ID);
  expect(records.readLocalRecord(root, NAME)).toMatchObject({ current: 1, port: 18080, generation: 3, managed: { receipt: RESTORED } });
  expect(records.readLocalRecord(root, NAME)).not.toHaveProperty("pendingCutover");
});
