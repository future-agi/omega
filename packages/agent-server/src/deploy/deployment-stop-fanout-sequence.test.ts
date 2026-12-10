// Deterministic fanout fixtures; no Docker or live provider. Execute on the rig only.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RevisionStopRequest } from "../serve/revision-control.js";
import { resumeDeploymentReplicas, stopDeploymentReplicas, type DeploymentReplica } from "./deployment-stop-fanout.js";
import { RevisionControlError } from "./revision-control-client.js";

const runtime = { deploymentId: "fanout-sequence", revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
const fence = { runtime, expectedAdmissionGeneration: 3 };
const request = { by: "operator", reason: "maintenance" };
const stopped = { at: "2026-11-16T00:00:00.000Z", ...request, cancelInFlight: false };
const replicas = ["one", "two"].map(id => ({ id, fence }));
afterEach(() => vi.useRealTimers());

describe("explicit fanout sequence allocator", () => {
  it("allocates for each replica and every retry, and shares authority across verbs", async () => {
    vi.useFakeTimers();
    let opSeq = 40;
    const allocateOpSeq = vi.fn(async () => ++opSeq);
    const seen = new Set<string>();
    const control = vi.fn(async (replica: DeploymentReplica, verb: "stop" | "resume", body: RevisionStopRequest) => {
      expect(body).toMatchObject({ ...fence, by: request.by, opSeq: expect.any(Number) });
      if (!seen.has(replica.id)) { seen.add(replica.id); throw new RevisionControlError("unknown"); }
      return verb === "stop" ? stopped : null;
    });
    const options = { replicas, request, allocateOpSeq, control, retries: 1 };
    const pending = stopDeploymentReplicas(options);
    await vi.advanceTimersByTimeAsync(30);
    expect(await pending).toMatchObject({ complete: true, replicas: [
      { attempts: 2, ambiguous: true }, { attempts: 2, ambiguous: true }
    ] });
    expect(allocateOpSeq).toHaveBeenCalledTimes(4);
    expect(control.mock.calls.map(([, , body]) => body.opSeq)).toEqual([41, 42, 43, 44]);
    expect((await resumeDeploymentReplicas(options)).complete).toBe(true);
    expect(control.mock.calls.slice(4).map(([, , body]) => body.opSeq)).toEqual([45, 46]);
    expect(allocateOpSeq).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("requires an own allocator and validates all intents before allocating or dispatching", async () => {
    const control = vi.fn(async () => stopped), allocateOpSeq = vi.fn(async () => 1);
    const options = { replicas, request, control };
    await expect(stopDeploymentReplicas(options as Parameters<typeof stopDeploymentReplicas>[0])).rejects.toThrow();
    const inheritedRead = vi.fn(() => { throw new Error("inherited allocator read"); });
    const inherited = Object.assign(Object.create(Object.defineProperty({}, "allocateOpSeq", { get: inheritedRead })), options);
    await expect(stopDeploymentReplicas(inherited)).rejects.toThrow();
    await expect(stopDeploymentReplicas({ ...options, allocateOpSeq,
      replicas: [replicas[0]!, { id: "invalid", fence: Object.create(fence) }] })).rejects.toThrow();
    expect(inheritedRead).not.toHaveBeenCalled();
    expect(allocateOpSeq).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  });

  it.each([undefined, null, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1])("does not invent a sequence for allocator result %s", async value => {
    const control = vi.fn(async () => stopped);
    const allocateOpSeq = vi.fn(async () => value as number);
    const result = await stopDeploymentReplicas({ replicas: [replicas[0]!], request, allocateOpSeq, control, retries: 0 });
    expect(result.complete).toBe(false);
    expect(control).not.toHaveBeenCalled();
    expect(allocateOpSeq).toHaveBeenCalledTimes(1);
  });

  it("does not dispatch an allocation that resolves after the attempt deadline", async () => {
    vi.useFakeTimers();
    let release!: (sequence: number) => void;
    const allocation = new Promise<number>(resolve => { release = resolve; });
    const allocateOpSeq = vi.fn(() => allocation), control = vi.fn(async () => stopped);
    const pending = stopDeploymentReplicas({ replicas: [replicas[0]!], request, allocateOpSeq, control, retries: 0, deadlineMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ complete: false, replicas: [{ outcome: "unknown" }] });
    release(1);
    await allocation;
    await vi.advanceTimersByTimeAsync(0);
    expect(control).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
