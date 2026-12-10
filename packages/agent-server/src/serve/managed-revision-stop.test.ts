// Real managed listener/HTTP; candidate and injected stop control are deterministic doubles.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareAgentServerRevision } from "./agent-server-revision.js";
import { prepareManagedRevisionServer, type ManagedRevisionOptions } from "./managed-revision-server.js";

vi.mock("@omega/studio", () => ({ StudioDevStore: { open: vi.fn() }, revisionOverlapEnabled: () => false }));
vi.mock("./agent-server.js", () => ({ DEFAULT_SERVE_PORT: 8080 }));
vi.mock("./agent-server-revision.js", () => ({ prepareAgentServerRevision: vi.fn(), RevisionActivationError: class extends Error {} }));
const runtime = { deploymentId: "managed-stop", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
const activation = { operationId: "activate-two", runtime, expectedAdmissionGeneration: 7 };
const receipt = { protocol: 1, phase: "active", runtime, operationId: activation.operationId, committedAdmissionGeneration: 8 } as const;
const stopped = { at: "2026-11-16T00:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: true };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.clearAllMocks(); });

async function fixture(mode: "own" | "absent" | "inherited" = "own") {
  let lost = false;
  // The runtime gate's own refusal is "Revision ownership lost"; anything else thrown by the replay is not a supersession.
  const activate = vi.fn(async () => { if (lost) throw new Error("Revision ownership lost"); return receipt; });
  const standingAsync = vi.fn(async (): Promise<"current" | "superseded"> => lost ? "superseded" : "current");
  vi.mocked(prepareAgentServerRevision).mockReturnValue({ ready: async () => ({ projectPath: "/fixture", storePath: "/fixture/store.sqlite", runtime }),
    activate, standingAsync, close: async () => undefined } as never);
  const stop = vi.fn(async () => stopped);
  const resume = vi.fn(async () => null);
  const deploymentStopControl = { stop, resume };
  const credential = "managed-stop-control-fixture-only";
  const options = { projectPath: "/fixture", storePath: "/fixture/store.sqlite", token: "managed-stop-fixture-only",
    revisionMode: "candidate" as const, revisionControlPort: 0,
    env: { OMEGA_DEPLOY_NAME: runtime.deploymentId, OMEGA_DEPLOY_REVISION: String(runtime.revision),
      OMEGA_REVISION_CONTROL_DIGEST: `sha256:${createHash("sha256").update(credential).digest("hex")}` },
    ...(mode === "own" ? { deploymentStopControl } : {}) };
  const inheritedRead = vi.fn(() => { throw new Error("inherited stop option read"); });
  if (mode === "inherited") Object.setPrototypeOf(options, Object.defineProperty({}, "deploymentStopControl", { get: inheritedRead }));
  const server = prepareManagedRevisionServer(options as ManagedRevisionOptions);
  cleanups.push(() => server.close());
  const { controlPort } = await server.ready();
  const post = (action: string, body: unknown) => fetch(`http://127.0.0.1:${controlPort}/revision/${action}`, {
    method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const state = async () => (await (await fetch(`http://127.0.0.1:${controlPort}/revision/state`, {
    headers: { authorization: `Bearer ${credential}` } })).json()) as { phase: string };
  return { post, state, stop, resume, activate, standingAsync, inheritedRead, lose: () => { lost = true; } };
}

describe("managed revision injected stop control", () => {
  it("wires only the small injected interface and rechecks current authority before each call", async () => {
    const f = await fixture();
    const request = { runtime, expectedAdmissionGeneration: 8, by: "operator", reason: "maintenance", cancelInFlight: true, opSeq: 1 };
    expect((await f.post("stop", request)).status).toBe(409);
    expect(f.stop).not.toHaveBeenCalled();
    expect((await f.post("activate", activation)).status).toBe(200);
    const stop = await f.post("stop", request);
    expect(stop.status).toBe(200);
    expect(await stop.json()).toEqual({ stopped });
    // The actor recorded for a stop that arrives through the revision control path names that path.
    expect(f.stop).toHaveBeenCalledExactlyOnceWith({ by: "revision-control:operator", reason: "maintenance", cancelInFlight: true });
    const resume = await f.post("resume", { runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 2 });
    expect(resume.status).toBe(200);
    expect(await resume.json()).toEqual({ stopped: null });
    expect(f.resume).toHaveBeenCalledExactlyOnceWith({ by: "revision-control:operator" });
    expect(f.activate).toHaveBeenCalledTimes(3); // Activation, then current-authority replay for both controls.
    for (const action of ["stop", "resume"]) expect((await f.post(action, { ...request, expectedAdmissionGeneration: 7, opSeq: 3 })).status).toBe(409);
    f.lose();
    for (const action of ["stop", "resume"]) expect((await f.post(action, { ...request, opSeq: 3 })).status).toBe(409);
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.resume).toHaveBeenCalledTimes(1);
  });

  it("a transient failure of the acknowledged-activation replay fails that call only: nothing latched, no opSeq consumed", async () => {
    const f = await fixture();
    const request = { runtime, expectedAdmissionGeneration: 8, by: "operator", reason: "maintenance", cancelInFlight: true, opSeq: 1 };
    expect((await f.post("activate", activation)).status).toBe(200);
    // One store read fails (a plain Error, not the gate's ownership refusal) while the boot still holds its admission.
    f.activate.mockRejectedValueOnce(new Error("connection terminated unexpectedly"));
    const failed = await f.post("stop", request);
    expect(failed.status).toBe(409);
    expect(await failed.json()).toEqual({ error: "activation_conflict" });
    expect(f.stop).not.toHaveBeenCalled();
    expect((await f.state()).phase).toBe("active");
    // The same opSeq is still free: the failed call consumed none, and the boot was not latched ownership-lost.
    const retried = await f.post("stop", request);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ stopped });
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect((await f.post("resume", { runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 2 })).status).toBe(200);
    expect((await f.state()).phase).toBe("active");
  });

  it("latches ownership-lost on a positive supersession only, and stays latched", async () => {
    // The runtime gate's own refusal latches.
    const refused = await fixture();
    const request = { runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 1 };
    expect((await refused.post("activate", activation)).status).toBe(200);
    refused.activate.mockRejectedValueOnce(new Error("Revision ownership lost"));
    expect((await refused.post("stop", request)).status).toBe(409);
    expect((await refused.state()).phase).toBe("ownership-lost");
    for (const action of ["stop", "resume"]) expect(await (await refused.post(action, { ...request, opSeq: 2 })).json()).toEqual({ error: "activation_conflict" });
    expect(refused.stop).not.toHaveBeenCalled();
    expect(refused.resume).not.toHaveBeenCalled();
    // An unclassified replay failure latches when the read-only standing positively answers superseded.
    const superseded = await fixture();
    expect((await superseded.post("activate", activation)).status).toBe(200);
    superseded.activate.mockRejectedValueOnce(new Error("conflicting write"));
    superseded.standingAsync.mockResolvedValueOnce("superseded");
    expect((await superseded.post("stop", request)).status).toBe(409);
    for (const action of ["stop", "resume"]) expect((await superseded.post(action, { ...request, opSeq: 2 })).status).toBe(409);
    expect(superseded.stop).not.toHaveBeenCalled();
    expect(superseded.resume).not.toHaveBeenCalled();
  });

  it("an unknown standing after a failed replay is not a supersession: the call fails and nothing is latched", async () => {
    const request = { runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 1 };
    const unknown = await fixture();
    expect((await unknown.post("activate", activation)).status).toBe(200);
    unknown.activate.mockRejectedValueOnce(new Error("connection reset"));
    unknown.standingAsync.mockRejectedValueOnce(new Error("Revision standing unknown"));
    expect((await unknown.post("stop", request)).status).toBe(409);
    expect((await unknown.post("stop", request)).status).toBe(200);
    expect((await unknown.state()).phase).toBe("active");
  });

  it("refuses an actor Studio would refuse once prefixed with a fixed 400 before the opSeq, then records the prefixed actor", async () => {
    const f = await fixture();
    expect((await f.post("activate", activation)).status).toBe(200);
    const request = { runtime, expectedAdmissionGeneration: 8, by: "x".repeat(189), opSeq: 1 };
    for (const action of ["stop", "resume"]) {
      for (const by of [request.by, "op\u200berator"]) {
        const refused = await f.post(action, { ...request, by });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toEqual({ error: "invalid_stop_request", message: "The stop actor and reason must be bounded printable text" });
      }
    }
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect((await f.post("stop", { ...request, by: "x".repeat(188) })).status).toBe(200);
    expect(f.stop).toHaveBeenCalledExactlyOnceWith({ by: `revision-control:${"x".repeat(188)}` });
  });

  it("leaves both routes absent without an own injected control", async () => {
    for (const mode of ["absent", "inherited"] as const) {
      const f = await fixture(mode);
      expect((await f.post("activate", activation)).status).toBe(200);
      for (const action of ["stop", "resume"]) {
        expect((await f.post(action, { runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 2 })).status).toBe(404);
      }
      expect(f.stop).not.toHaveBeenCalled();
      expect(f.resume).not.toHaveBeenCalled();
      expect(f.inheritedRead).not.toHaveBeenCalled();
    }
  });
});
