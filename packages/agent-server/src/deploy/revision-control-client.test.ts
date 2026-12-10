// S5h: real host-record CAS/crash coverage; HTTP is simulated. Execute only on the cloud rig.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForHealth } from "./health-wait.js";
import * as records from "./local-record.js";
import type { LocalDeploymentRecord } from "./local-record.js";

type Runtime = { deploymentId: string; revision: number; runtimeId: string; incarnation: string };
type Request = { operationId: string; runtime: Runtime; expectedAdmissionGeneration: number };
type Receipt = { phase: "active"; operationId: string; runtime: Runtime; committedAdmissionGeneration: number };
type Managed = { containerId: string; controlUrl: string; receipt: Receipt };
type Pending = Request & { phase: "reserved"; expectedRecordGeneration: number; candidateContainerId: string; controlUrl: string; previous: Managed };
type Record = LocalDeploymentRecord & { managed?: Managed; pendingCutover?: Pending };
type Reserve = (root: string, name: string, generation: number, request: Request, containerId: string, controlUrl: string) => void;
type Commit = (root: string, next: LocalDeploymentRecord, generation: number, receipt: Receipt) => void;
type Control = (url: string, bearer: string, expected: { deploymentId: string; revision: number }, action?: "ready" | "activate" | "state", request?: Request, timeoutMs?: number) => Promise<unknown>;
const NAME = "revision-fixture";
const URL = "http://127.0.0.1:19002";
const OLD: Runtime = { deploymentId: NAME, revision: 1, runtimeId: "old-runtime", incarnation: "old-boot" };
const CANDIDATE: Runtime = { deploymentId: NAME, revision: 2, runtimeId: "new-runtime", incarnation: "new-boot" };
const REQUEST: Request = { operationId: "cutover-one", runtime: CANDIDATE, expectedAdmissionGeneration: 7 };
const RECEIPT: Receipt = { phase: "active", operationId: REQUEST.operationId, runtime: CANDIDATE, committedAdmissionGeneration: 8 };
const MANAGED: Managed = {
  containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:19001",
  receipt: { phase: "active", operationId: "bootstrap", runtime: OLD, committedAdmissionGeneration: 7 }
};
const SCRATCH = fileURLToPath(new globalThis.URL("../../.omega", import.meta.url));
const clientSource = new globalThis.URL("./revision-control-client.ts", import.meta.url).href;
const recordApi = records as typeof records & { reservePendingCutover?: Reserve; commitPendingCutover?: Commit };
// Explicit BASE driver: the old deployer publishes current/port through writeLocalRecord after
// ordinary health. It has no pending reservation or authenticated activation receipt check.
// Feature detection only rebinds that driver; no assertion or fixture changes in the fix commit.
const reserve: Reserve = recordApi.reservePendingCutover ?? ((root, name, generation, request) => {
  records.writeLocalRecord(root, { ...records.readLocalRecord(root, name)!, current: request.runtime.revision, port: 18081 }, generation);
});
const commit: Commit = recordApi.commitPendingCutover ?? ((root, next, generation) => records.writeLocalRecord(root, next, generation));
let control: Control;
let root: string;
const read = () => records.readLocalRecord(root, NAME)! as Record;
const reserveCandidate = (generation: number, request = REQUEST) => reserve(root, NAME, generation, request, "b".repeat(64), URL);
const nextRecord = (): Record => ({ ...read(), current: 2, port: 18081, revisions: [
  { ...read().revisions[0]!, status: "replaced" },
  { ...read().revisions[0]!, revision: 2, image: "fixture:r2", container: "fixture-r2" }
] });

beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "revision-control-"));
  const initial: Record = {
    schema: "omega-local-deployment/1", name: NAME, prefix: "fixture", port: 18080,
    volume: "fixture-data", studio: true, current: 1, managed: MANAGED,
    revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z", status: "live", bundleSha256: "a", contentSha256: "b" }]
  };
  records.writeLocalRecord(root, initial, 0);
  control = existsSync(fileURLToPath(clientSource))
    ? (await import(/* @vite-ignore */ clientSource) as { revisionControl: Control }).revisionControl
    : ((url, _bearer, expected) => waitForHealth(url, { revision: expected.revision, timeoutMs: 20, intervalMs: 1 }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

describe("managed deployment control and pending host CAS", () => {
  it("pending cutover CAS retains current endpoint and records both generation domains", () => {
    const request = structuredClone(REQUEST);
    reserveCandidate(1, request);
    request.operationId = "caller-mutated";
    request.runtime.incarnation = "caller-mutated";
    expect(read()).toMatchObject({
      current: 1, port: 18080, generation: 2, managed: MANAGED,
      pendingCutover: { ...REQUEST, phase: "reserved", expectedRecordGeneration: 1, candidateContainerId: "b".repeat(64), controlUrl: URL, previous: MANAGED }
    });
    const pending = read();
    expect(() => commit(root, nextRecord(), 2, { ...RECEIPT, committedAdmissionGeneration: 3 })).toThrow();
    expect(() => commit(root, nextRecord(), 2, { ...RECEIPT, operationId: "other-operation" })).toThrow();
    expect(() => commit(root, nextRecord(), 2, { ...RECEIPT, runtime: { ...CANDIDATE, incarnation: "other-boot" } })).toThrow();
    expect(read()).toEqual(pending);
    commit(root, nextRecord(), 2, RECEIPT);
    expect(read()).toMatchObject({ current: 2, port: 18081, generation: 3, managed: { containerId: "b".repeat(64), controlUrl: URL, receipt: RECEIPT } });
    expect(read()).not.toHaveProperty("pendingCutover");
    expect(() => commit(root, nextRecord(), 2, RECEIPT)).toThrow();
  });

  it("a stale ready candidate cannot reserve or acknowledge a later record generation", async () => {
    const acknowledge = vi.fn();
    reserveCandidate(1);
    const winner = read();
    const stale = { ...REQUEST, operationId: "stale-ready", runtime: { ...CANDIDATE, incarnation: "stale-boot" } };
    const reserveAndAcknowledge = async (generation: number) => {
      reserveCandidate(generation, stale);
      await acknowledge();
    };
    await expect(reserveAndAcknowledge(1)).rejects.toThrow(/stale|generation/i);
    // Even an up-to-date host generation is not permission to bypass an unresolved reservation.
    await expect(reserveAndAcknowledge(2)).rejects.toThrow(/pending|reserved/i);
    expect(acknowledge).not.toHaveBeenCalled();
    expect(read()).toEqual(winner);
    commit(root, nextRecord(), 2, RECEIPT);
    await expect(reserveAndAcknowledge(3)).rejects.toThrow(/admission|generation/i);
    expect(acknowledge).not.toHaveBeenCalled();
    const inherited = Object.create({ get operationId() { throw new Error("inherited getter was read"); } }) as Request;
    Object.assign(inherited, { runtime: { ...CANDIDATE, revision: 3 }, expectedAdmissionGeneration: 8 });
    expect(() => reserveCandidate(3, inherited)).toThrow(/invalid/i);
    expect(read().generation).toBe(3);
  });

  it("control client rejects mismatched identity and malformed activation receipt", async () => {
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const healthCompatible = { status: "ok", deployment: { name: NAME, revision: 2 } };
    const malformed: unknown[] = [
      { ...RECEIPT, runtime: { ...CANDIDATE, incarnation: "wrong-boot" } },
      { ...RECEIPT, runtime: { ...CANDIDATE, runtimeId: "wrong-runtime" } },
      { ...RECEIPT, runtime: { ...CANDIDATE, deploymentId: "wrong-deployment" } },
      { ...RECEIPT, runtime: { ...CANDIDATE, revision: 3 } },
      { ...RECEIPT, committedAdmissionGeneration: 2 },
      { ...RECEIPT, committedAdmissionGeneration: "8" },
      { ...RECEIPT, operationId: "wrong-operation" },
      { ...RECEIPT, phase: "prepared" },
      { phase: "active", runtime: CANDIDATE }
    ];
    for (const body of malformed) {
      vi.stubGlobal("fetch", vi.fn(async () => reply({ ...healthCompatible, ...body as object })));
      await expect(control(URL, "fixture-bearer", CANDIDATE, "activate", REQUEST)).rejects.toMatchObject({ name: "RevisionControlError", outcome: "unknown" });
    }
    // Even custom transports returning objects directly may not supply authority through prototypes.
    const inherited = Object.create({ get phase() { throw new Error("inherited getter was read"); } });
    Object.assign(inherited, { operationId: REQUEST.operationId, runtime: CANDIDATE, committedAdmissionGeneration: 8 });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => inherited })));
    await expect(control(URL, "fixture-bearer", CANDIDATE, "activate", REQUEST)).rejects.toMatchObject({ outcome: "unknown" });
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => reply(init.method === "POST" ? RECEIPT : { phase: "prepared", protocol: 1, runtime: CANDIDATE }));
    vi.stubGlobal("fetch", fetcher);
    await expect(control(URL, "fixture-bearer", CANDIDATE)).resolves.toEqual({ phase: "prepared", protocol: 1, runtime: CANDIDATE });
    await expect(control(URL, "fixture-bearer", CANDIDATE, "activate", REQUEST)).resolves.toEqual(RECEIPT);
    const [url, init] = fetcher.mock.calls[1]!;
    expect(url).toBe(`${URL}/revision/activate`);
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer fixture-bearer", "content-type": "application/json" } });
    expect(JSON.parse(init.body as string)).toEqual(REQUEST);
    expect(url).not.toContain("fixture-bearer");
    vi.stubGlobal("fetch", vi.fn(async () => reply(RECEIPT)));
    await expect(control(URL, "fixture-bearer", CANDIDATE, "state", REQUEST)).resolves.toEqual(RECEIPT);
    const neverSend = vi.fn();
    vi.stubGlobal("fetch", neverSend);
    await expect(control("http://example.invalid:19002", "fixture-bearer", CANDIDATE, "activate", REQUEST)).rejects.toThrow();
    await expect(control(URL, "fixture-bearer", CANDIDATE, "activate", Object.create(REQUEST) as Request)).rejects.toThrow();
    await expect(control(URL, "fixture-bearer", CANDIDATE, "activate", REQUEST, NaN)).rejects.toThrow();
    expect(neverSend).not.toHaveBeenCalled();
    // Both header and body stalls must settle even if the injected transport ignores AbortSignal.
    for (const stage of ["headers", "body"] as const) {
      vi.useFakeTimers();
      let signal: AbortSignal | null | undefined;
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
        signal = init.signal;
        return stage === "headers" ? new Promise<Response>(() => undefined) : { ok: true, status: 200, json: () => new Promise(() => undefined) } as Response;
      }));
      const outcome = control(URL, "fixture-bearer", CANDIDATE, "activate", REQUEST, 25).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(25);
      expect(await outcome).toMatchObject({ name: "RevisionControlError", outcome: "unknown" });
      expect(signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("transport included fixture-bearer"); }));
    await expect(control(URL, "fixture-bearer", CANDIDATE, "activate", REQUEST)).rejects.toMatchObject({ outcome: "unknown", message: expect.not.stringContaining("fixture-bearer") });
  });

  it("pending record survives a writer crash without a live-lock bypass", async () => {
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const [source, root, name, serialized, endpoint] = process.argv.slice(1);
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (String(to).endsWith("/deployment.json")) {
          process.send({ held: true });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
      };
      syncBuiltinESMExports();
      const api = await import(source);
      const request = JSON.parse(serialized);
      if (api.reservePendingCutover) api.reservePendingCutover(root, name, 1, request, "b".repeat(64), endpoint);
      else api.writeLocalRecord(root, { ...api.readLocalRecord(root, name), current: request.runtime.revision, port: 18081 }, 1);
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script,
      new globalThis.URL("./local-record.ts", import.meta.url).href, root, NAME, JSON.stringify(REQUEST), URL],
    { stdio: ["ignore", "ignore", "pipe", "ipc"], env: { PATH: process.env.PATH, HOME: root } });
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
    const exited = new Promise<void>((resolve, reject) => { child.once("exit", () => resolve()); child.once("error", reject); });
    const held = new Promise<void>((resolve) => { child.once("message", () => resolve()); });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([held, exited.then(() => { throw new Error(`Writer exited early: ${stderr}`); }),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Writer did not reach rename barrier")), 10_000); })]);
      clearTimeout(timer);
      expect(() => records.writeLocalRecord(root, read(), 2)).toThrow(/locked/i);
      expect(read().generation).toBe(2);
      child.kill("SIGKILL");
      await exited;
      expect(read()).toMatchObject({ current: 1, port: 18080, pendingCutover: { ...REQUEST, expectedRecordGeneration: 1 } });
      expect(() => reserveCandidate(2, { ...REQUEST, operationId: "after-crash" })).toThrow(/pending|reserved/i);
      // The actual finalizer reclaims only the dead lock and consumes the persisted operation.
      commit(root, nextRecord(), 2, RECEIPT);
      expect(read()).toMatchObject({ current: 2, generation: 3, managed: { receipt: RECEIPT } });
      expect(read()).not.toHaveProperty("pendingCutover");
      expect(() => commit(root, nextRecord(), 2, RECEIPT)).toThrow();
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  });
});
