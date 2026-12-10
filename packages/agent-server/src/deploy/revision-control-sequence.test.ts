// Deterministic transport fixtures; real client validation, no live Docker. Rig only.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerRunner } from "./docker-runner.js";
import { revisionControl, revisionControlExec } from "./revision-control-client.js";

const runtime = { deploymentId: "sequence-fixture", revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
const request = { runtime, expectedAdmissionGeneration: 3, by: "operator", opSeq: 7 };
const stopped = { at: "2026-11-16T00:00:00.000Z", by: "operator", cancelInFlight: false };
const endpoint = "http://127.0.0.1:8791", bearer = "sequence-client-fixture", id = "a".repeat(64);
const envelope = (status: number, body: unknown) => ({ code: 0, stdout: JSON.stringify({ status, body }), stderr: "" });
afterEach(() => { vi.unstubAllGlobals(); });

describe("operation-sequence client contract", () => {
  it.each(["stop", "resume"] as const)("validates and preserves opSeq on %s through both transports", async action => {
    const reply = { stopped: action === "stop" ? stopped : null };
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(reply));
    const docker = vi.fn<DockerRunner>(async () => envelope(200, reply));
    vi.stubGlobal("fetch", fetcher);
    await expect(revisionControl(endpoint, bearer, runtime, action, request)).resolves.toEqual(reply);
    await expect(revisionControlExec(docker, id, 8791, bearer, runtime, action, request)).resolves.toEqual(reply);
    expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toEqual(request);
    expect(JSON.parse(docker.mock.calls[0]![1]!.input as string).request).toEqual(request);
  });

  it("refuses absent, inherited and invalid opSeq before dispatch", async () => {
    const fetcher = vi.fn(), docker = vi.fn<DockerRunner>();
    vi.stubGlobal("fetch", fetcher);
    const { opSeq: _opSeq, ...without } = request;
    const inheritedRead = vi.fn(() => { throw new Error("inherited sequence read"); });
    const inherited = Object.assign(Object.create(Object.defineProperty({}, "opSeq", { get: inheritedRead })), without);
    for (const action of ["stop", "resume"] as const) {
      for (const body of [without, inherited, ...[0, -1, 1.5, "7", null, Number.MAX_SAFE_INTEGER + 1].map(opSeq => ({ ...request, opSeq }))]) {
        await expect(revisionControl(endpoint, bearer, runtime, action, body as typeof request)).rejects.toThrow();
        await expect(revisionControlExec(docker, id, 8791, bearer, runtime, action, body as typeof request)).rejects.toThrow();
      }
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
    expect(inheritedRead).not.toHaveBeenCalled();
  });

  it.each(["stop", "resume"] as const)("classifies only an explicit stale %s refusal as rejected", async action => {
    for (const [status, body, outcome] of [
      [409, { error: "stale_operation" }, "rejected"],
      [409, { error: "activation_conflict" }, "unknown"],
      [500, { error: "stale_operation" }, "unknown"],
      [409, {}, "unknown"]
    ] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));
      const docker = vi.fn<DockerRunner>(async () => envelope(status, body));
      await expect(revisionControl(endpoint, bearer, runtime, action, request)).rejects.toMatchObject({ outcome });
      await expect(revisionControlExec(docker, id, 8791, bearer, runtime, action, request)).rejects.toMatchObject({ outcome });
      expect(docker).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
});
