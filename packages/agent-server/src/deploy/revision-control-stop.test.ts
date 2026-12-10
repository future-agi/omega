// Fake Docker/fetch and isolated client-script execution; no live containers. Rig-only execution.
import { runInNewContext } from "node:vm";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerRunner, DockerResult } from "./docker-runner.js";
import { revisionControl, revisionControlExec } from "./revision-control-client.js";

type Runtime = { deploymentId: string; revision: number; runtimeId: string; incarnation: string };
type Action = "stop" | "resume";
type Request = { runtime: Runtime; expectedAdmissionGeneration: number; opSeq: number; by: string; reason?: string; cancelInFlight?: boolean };
// Structural signatures make RED collectable against the existing product exports.
type Http = (url: string, bearer: string, expected: Runtime, action: Action, request?: unknown, timeoutMs?: number) => Promise<unknown>;
type Exec = (docker: DockerRunner, id: string, port: number, bearer: string, expected: Runtime, action: Action, request?: unknown, timeoutMs?: number) => Promise<unknown>;
const http = revisionControl as unknown as Http;
const exec = revisionControlExec as unknown as Exec;
const runtime: Runtime = { deploymentId: "stop-fixture", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
const request: Request = { runtime, expectedAdmissionGeneration: 8, by: "operator", reason: "maintenance", cancelInFlight: true, opSeq: 1 };
const stopped = { at: "2026-11-16T00:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: true };
const endpoint = "http://127.0.0.1:8791";
const bearer = "stop-client-fixture-only";
const id = "b".repeat(64);
const failure = { name: "RevisionControlError", outcome: "unknown", message: expect.not.stringContaining(bearer) };
const envelope = (body: unknown, status = 200): DockerResult => ({ code: 0, stdout: JSON.stringify({ status, body }) + "\n", stderr: "" });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("emergency stop clients", () => {
  it("POSTs validated stop/resume bodies through HTTP and the actual in-container script", async () => {
    for (const action of ["stop", "resume"] as const) {
      const req = action === "stop" ? request : { runtime, expectedAdmissionGeneration: 8, by: "operator", opSeq: 2 };
      const reply = { stopped: action === "stop" ? stopped : null };
      const fetcher = vi.fn(async () => Response.json(reply));
      vi.stubGlobal("fetch", fetcher);
      await expect(http(endpoint, bearer, runtime, action, req)).resolves.toEqual(reply);
      expect(fetcher).toHaveBeenCalledWith(`${endpoint}/revision/${action}`, expect.objectContaining({ method: "POST", body: JSON.stringify(req) }));
      const docker = vi.fn<DockerRunner>(async () => envelope(reply));
      await expect(exec(docker, id, 8791, bearer, runtime, action, req)).resolves.toEqual(reply);
      expect(docker).toHaveBeenCalledTimes(1);
      const [args, options] = docker.mock.calls[0]!;
      expect(args).toEqual(["exec", "-i", "-u", "0", id, "node", "-e", expect.any(String), action, "8791"]);
      expect(args.join(" ")).not.toContain(bearer);
      expect(options?.input).toBe(JSON.stringify({ credential: bearer, request: req }) + "\n");
      expect(options).not.toHaveProperty("env");
      const scriptFetch = vi.fn(async () => ({ status: 200, json: async () => reply }));
      const write = vi.fn((_line: string, callback: () => void) => callback());
      const timeout = vi.fn(() => new AbortController().signal);
      await runInNewContext(args[7]!, { Buffer, fetch: scriptFetch, AbortSignal: { timeout },
        process: { argv: ["node", action, "8791"], stdin: Readable.from([Buffer.from(options!.input!)]), stdout: { write }, exit: vi.fn() } });
      expect(scriptFetch).toHaveBeenCalledWith(`${endpoint}/revision/${action}`, expect.objectContaining({ method: "POST", body: JSON.stringify(req),
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" } }));
      expect(timeout).toHaveBeenCalledWith(2_000);
      expect(options!.timeoutMs).toBeGreaterThan(2_000);
      expect(write.mock.calls[0]![0]).toBe(JSON.stringify({ status: 200, body: reply }) + "\n");
    }
  });

  it("validates own request fields before either transport is used", async () => {
    const inheritedRead = vi.fn(() => { throw new Error("inherited actor read"); });
    const inherited = Object.assign(Object.create(Object.defineProperty({}, "by", { get: inheritedRead })), { runtime, expectedAdmissionGeneration: 8, opSeq: 1 });
    const fetcher = vi.fn();
    const docker = vi.fn<DockerRunner>();
    vi.stubGlobal("fetch", fetcher);
    for (const action of ["stop", "resume"] as const) {
      for (const bad of [undefined, null, {}, inherited, Object.create(request), { ...request, by: "" }, { ...request, by: "x".repeat(257) },
        { ...request, expectedAdmissionGeneration: -1 }, { ...request, expectedAdmissionGeneration: 1.5 },
        { ...request, expectedAdmissionGeneration: Number.MAX_SAFE_INTEGER }, { ...request, runtime: Object.create(runtime) },
        { ...request, runtime: { ...runtime, incarnation: "" } }, { ...request, runtime: { ...runtime, revision: 3 } }]) {
        await expect(http(endpoint, bearer, runtime, action, bad)).rejects.toThrow();
        await expect(exec(docker, id, 8791, bearer, runtime, action, bad)).rejects.toThrow();
      }
      for (const timeout of [1, 2_000]) await expect(exec(docker, id, 8791, bearer, runtime, action, request, timeout)).rejects.toThrow();
    }
    for (const fields of [{ reason: "x".repeat(281) }, { reason: "line\nbreak" }, { reason: 1 }, { cancelInFlight: "true" }]) {
      await expect(http(endpoint, bearer, runtime, "stop", { ...request, ...fields })).rejects.toThrow();
      await expect(exec(docker, id, 8791, bearer, runtime, "stop", { ...request, ...fields })).rejects.toThrow();
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
    expect(inheritedRead).not.toHaveBeenCalled();
  });

  it("rejects malformed state and ambiguous transport outcomes without retrying", async () => {
    const malformed: unknown[] = [null, {}, { stopped: false }, { stopped: {} }, { stopped: { ...stopped, at: "" } },
      { stopped: { ...stopped, at: 123 } }, { stopped: { ...stopped, by: "" } }, { stopped: { ...stopped, cancelInFlight: "true" } },
      { stopped: { ...stopped, reason: "x".repeat(281) } }, { stopped: { ...stopped, reason: "line\nbreak" } },
      { phase: "active", runtime, operationId: "activate-two", committedAdmissionGeneration: 8 }];
    for (const action of ["stop", "resume"] as const) {
      for (const body of malformed) {
        vi.stubGlobal("fetch", vi.fn(async () => Response.json(body)));
        const docker = vi.fn<DockerRunner>(async () => envelope(body));
        await expect(http(endpoint, bearer, runtime, action, request)).rejects.toMatchObject(failure);
        await expect(exec(docker, id, 8791, bearer, runtime, action, request)).rejects.toMatchObject(failure);
        expect(docker).toHaveBeenCalledTimes(1);
      }
      const inheritedRead = vi.fn(() => { throw new Error("inherited state read"); });
      const inherited = Object.create(Object.defineProperty({}, "stopped", { get: inheritedRead }));
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => inherited })));
      await expect(http(endpoint, bearer, runtime, action, request)).rejects.toMatchObject(failure);
      expect(inheritedRead).not.toHaveBeenCalled();
      for (const status of [401, 404, 409, 500]) {
        vi.stubGlobal("fetch", vi.fn(async () => Response.json({ stopped }, { status })));
        await expect(http(endpoint, bearer, runtime, action, request)).rejects.toMatchObject(failure);
        await expect(exec(async () => envelope({ stopped }, status), id, 8791, bearer, runtime, action, request)).rejects.toMatchObject(failure);
      }
      vi.stubGlobal("fetch", vi.fn(async () => { throw new Error(bearer); }));
      await expect(http(endpoint, bearer, runtime, action, request)).rejects.toMatchObject(failure);
      for (const docker of [async () => { throw new Error(bearer); }, async () => ({ ...envelope({ stopped }), code: 1 }),
        async () => ({ code: 0, stdout: "x".repeat(65_537), stderr: bearer })]) {
        await expect(exec(docker, id, 8791, bearer, runtime, action, request)).rejects.toMatchObject(failure);
      }
    }
  });

  it("settles HTTP and exec deadlines as unknown with no retry", async () => {
    vi.useFakeTimers();
    for (const action of ["stop", "resume"] as const) {
      for (const stage of ["headers", "body"] as const) {
        vi.stubGlobal("fetch", vi.fn(async () => stage === "headers" ? new Promise<Response>(() => undefined)
          : { ok: true, json: () => new Promise(() => undefined) }));
        const pending = http(endpoint, bearer, runtime, action, request, 25).catch(error => error);
        await vi.advanceTimersByTimeAsync(25);
        expect(await pending).toMatchObject(failure);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      }
      const docker = vi.fn<DockerRunner>(() => new Promise(() => undefined));
      const pending = exec(docker, id, 8791, bearer, runtime, action, request, 3_000).catch(error => error);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await pending).toMatchObject(failure);
      expect(docker).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
