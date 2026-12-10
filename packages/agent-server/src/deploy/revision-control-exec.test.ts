// Fake Docker and an isolated client-script harness only; execute on the cloud rig.
import { runInNewContext } from "node:vm";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import * as control from "./revision-control-client.js";
import type { ActivationRequest, ControlReply, ControlRuntime } from "./revision-control-client.js";

type Action = "ready" | "activate" | "state";
type Exec = (docker: DockerRunner, containerId: string, controlPort: number, bearer: string,
  expected: Pick<ControlRuntime, "deploymentId" | "revision">, action?: Action, request?: ActivationRequest, timeoutMs?: number) => Promise<ControlReply>;
const api = control as typeof control & { revisionControlExec?: Exec; REVISION_CONTROL_PORT_IN_CONTAINER?: number };
// BASE uses the existing HTTP transport. It neither invokes Docker nor observes its failures/replies.
// Feature detection switches drivers without changing fixtures or assertions in the product commit.
const exec: Exec = api.revisionControlExec ?? ((_docker, _id, port, bearer, expected, action, request, timeoutMs) =>
  control.revisionControl(`http://127.0.0.1:${port}`, bearer, expected, action, request, timeoutMs));
const ID = "b".repeat(64);
const PORT = 8791;
const BEARER = "exec-control-fixture-only";
const RUNTIME: ControlRuntime = { deploymentId: "exec-fixture", revision: 2, runtimeId: "candidate", incarnation: "boot-two" };
const REQUEST: ActivationRequest = { operationId: "activate-two", runtime: RUNTIME, expectedAdmissionGeneration: 7 };
const PREPARED = { phase: "prepared", protocol: 1, runtime: RUNTIME } as const;
const RECEIPT = { phase: "active", operationId: REQUEST.operationId, runtime: RUNTIME, committedAdmissionGeneration: 8 } as const;
const envelope = (body: unknown = PREPARED, status = 200): DockerResult => ({ code: 0, stdout: `${JSON.stringify({ status, body })}\n`, stderr: "" });
function fakeDocker(result: DockerResult | (() => Promise<DockerResult>) = envelope()) {
  const calls: { args: readonly string[]; options: DockerCallOptions | undefined }[] = [];
  const run: DockerRunner = async (args, options) => {
    calls.push({ args: [...args], options });
    return typeof result === "function" ? result() : result;
  };
  return { run, calls };
}
const outcome = (action: Action) => ({ name: "RevisionControlError", outcome: action === "activate" ? "unknown" : "rejected",
  message: expect.not.stringContaining(BEARER) });

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/ready") ? PREPARED : RECEIPT))));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("docker exec revision control", () => {
  it("exec control passes the bearer only through the docker child environment", async () => {
    let script: string | undefined;
    for (const action of ["ready", "activate", "state"] as const) {
      const body = action === "ready" ? PREPARED : RECEIPT;
      const request = action === "ready" ? undefined : REQUEST;
      const docker = fakeDocker(envelope(body));
      await expect(exec(docker.run, ID, PORT, BEARER, RUNTIME, action, request, 3_000)).resolves.toEqual(body);
      expect(docker.calls).toHaveLength(1);
      const { args, options } = docker.calls[0]!;
      expect(args).toEqual(["exec", "-i", "-u", "0", ID, "node", "-e", expect.any(String), action, String(PORT)]);
      expect(args.join(" ")).not.toContain(BEARER);
      expect(args.join(" ")).not.toContain(REQUEST.operationId);
      expect(options).toEqual({ input: JSON.stringify({ credential: BEARER, request }) + "\n", timeoutMs: 3_000 });
      expect(options).not.toHaveProperty("onLine");
      if (script !== undefined) expect(args[7]).toBe(script);
      script = args[7]!;
      const write = vi.fn((_line: string, callback: () => void) => callback());
      const exit = vi.fn();
      const timeout = vi.fn((_ms: number) => new AbortController().signal);
      const fetcher = vi.fn(async () => ({ status: 200, json: async () => body }));
      await runInNewContext(script, { Buffer,
        process: { argv: ["node", action, String(PORT)], stdin: Readable.from([Buffer.from(options!.input!)]), stdout: { write }, exit },
        fetch: fetcher, AbortSignal: { timeout } });
      expect(fetcher).toHaveBeenCalledWith(`http://127.0.0.1:${PORT}/revision/${action}`, {
        method: action === "activate" ? "POST" : "GET", redirect: "error",
        headers: { authorization: `Bearer ${BEARER}`, "content-type": "application/json" }, signal: expect.anything(),
        ...(action === "activate" ? { body: JSON.stringify(request) } : {})
      });
      expect(timeout).toHaveBeenCalledTimes(1);
      expect(timeout.mock.calls[0]![0]).toBeGreaterThan(0);
      expect(timeout.mock.calls[0]![0]).toBeLessThan(options!.timeoutMs!);
      expect(write.mock.calls.map(([line]) => line)).toEqual([`${JSON.stringify({ status: 200, body })}\n`]);
      expect(write.mock.calls[0]![0]).not.toContain(BEARER);
      expect(exit).toHaveBeenCalledWith(0);
    }
    expect(api).not.toHaveProperty("REVISION_CONTROL_BEARER_ENV");
    expect(api.REVISION_CONTROL_PORT_IN_CONTAINER).toBe(PORT);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    // The script always emits one sanitized envelope, including fetch and JSON failures.
    for (const badJson of [false, true]) {
      const write = vi.fn((_line: string, callback: () => void) => callback());
      const exit = vi.fn();
      await runInNewContext(script!, { Buffer,
        process: { argv: ["node", "ready", String(PORT)], stdin: Readable.from([Buffer.from(JSON.stringify({ credential: BEARER }) + "\n")]), stdout: { write }, exit },
        AbortSignal: { timeout: () => new AbortController().signal },
        fetch: async () => {
          if (!badJson) throw new Error(BEARER);
          return { status: 200, json: async () => { throw new Error(BEARER); } };
        }
      });
      expect(write.mock.calls.map(([line]) => line)).toEqual([`${JSON.stringify({ status: badJson ? 200 : 0, body: null })}\n`]);
      expect(exit).toHaveBeenCalledWith(0);
    }
  });

  it("exec control refuses a non-identity container id or invalid port before running docker", async () => {
    const docker = fakeDocker();
    for (const id of ["candidate-name", "a".repeat(12), "A".repeat(64), "g".repeat(64), `${ID}\n`, `--${ID}`]) {
      await expect(exec(docker.run, id, PORT, BEARER, RUNTIME)).rejects.toThrow();
    }
    for (const port of [0, -1, 65536, 1.5, NaN, Infinity, "8791" as unknown as number]) {
      await expect(exec(docker.run, ID, port, BEARER, RUNTIME)).rejects.toThrow();
    }
    for (const action of ["compensate", "activate/../../state", "toString"] as Action[]) {
      await expect(exec(docker.run, ID, PORT, BEARER, RUNTIME, action, REQUEST)).rejects.toThrow();
    }
    for (const timeout of [0, -1, NaN, Infinity, 2_147_483_648]) {
      await expect(exec(docker.run, ID, PORT, BEARER, RUNTIME, "ready", undefined, timeout)).rejects.toThrow();
    }
    await expect(exec(docker.run, ID, PORT, BEARER, RUNTIME, "activate")).rejects.toThrow();
    await expect(exec(docker.run, ID, PORT, BEARER, RUNTIME, "activate", Object.create(REQUEST) as ActivationRequest)).rejects.toThrow();
    const inheritedRead = vi.fn(() => { throw new Error("inherited getter read"); });
    const inherited = Object.create(Object.defineProperty({}, "deploymentId", { get: inheritedRead })) as ControlRuntime;
    Object.assign(inherited, { revision: RUNTIME.revision });
    await expect(exec(docker.run, ID, PORT, BEARER, inherited)).rejects.toThrow();
    expect(inheritedRead).not.toHaveBeenCalled();
    await expect(exec(docker.run, ID, PORT, BEARER, RUNTIME, "activate", { ...REQUEST, expectedAdmissionGeneration: -1 })).rejects.toThrow();
    await expect(exec(docker.run, ID, PORT, BEARER, RUNTIME, "activate", { ...REQUEST, runtime: { ...RUNTIME, revision: 3 } })).rejects.toThrow();
    expect(docker.calls).toEqual([]);
    for (const port of [1, 65535]) await expect(exec(docker.run, ID, port, BEARER, RUNTIME)).resolves.toEqual(PREPARED);
    expect(docker.calls).toHaveLength(2);
  });

  it("a failed, timed-out or non-2xx exec maps to the fail-closed control errors", async () => {
    const valid = envelope(RECEIPT);
    const failures: (DockerResult | (() => Promise<DockerResult>))[] = [
      { ...valid, code: 1, stderr: BEARER }, { ...valid, code: 137 },
      async () => { throw new Error(`docker included ${BEARER}`); },
      { ...valid, stdout: BEARER }, { ...valid, stdout: `${valid.stdout}${valid.stdout}` },
      { ...valid, stdout: valid.stdout + " ".repeat(64 * 1024) },
      // Byte cap, not a UTF-16 character cap; this envelope is otherwise valid.
      { ...valid, stdout: JSON.stringify({ status: 200, body: { ...RECEIPT, padding: "é".repeat(33 * 1024) } }) },
      ...[0, 199, 300, 401, 500].map((status) => envelope(RECEIPT, status)),
      { ...valid, stdout: JSON.stringify({ status: "200", body: RECEIPT }) },
      Object.create(valid) as DockerResult
    ];
    for (const action of ["activate", "ready", "state"] as const) {
      for (const failure of failures) {
        const docker = fakeDocker(failure);
        await expect(exec(docker.run, ID, PORT, BEARER, RUNTIME, action, action === "ready" ? undefined : REQUEST)).rejects.toMatchObject(outcome(action));
        expect(docker.calls).toHaveLength(1); // In particular, never retry an activation.
      }
      vi.useFakeTimers();
      const docker = fakeDocker(() => new Promise<DockerResult>(() => undefined));
      const pending = exec(docker.run, ID, PORT, BEARER, RUNTIME, action, action === "ready" ? undefined : REQUEST, 3_000)
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await pending).toMatchObject(outcome(action));
      expect(docker.calls).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
    const limit = valid.stdout.padEnd(64 * 1024, " ");
    await expect(exec(fakeDocker({ ...valid, stdout: limit }).run, ID, PORT, BEARER, RUNTIME, "activate", REQUEST)).resolves.toEqual(RECEIPT);
  });

  it("an exec reply naming another runtime is rejected by the shared reply validation", async () => {
    const malformed = [
      { ...RECEIPT, runtime: { ...RUNTIME, deploymentId: "other-deployment" } },
      { ...RECEIPT, runtime: { ...RUNTIME, revision: 3 } },
      { ...RECEIPT, runtime: { ...RUNTIME, runtimeId: "other-runtime" } },
      { ...RECEIPT, runtime: { ...RUNTIME, incarnation: "other-boot" } },
      { ...RECEIPT, operationId: "other-operation" }, { ...RECEIPT, committedAdmissionGeneration: 7 },
      { ...RECEIPT, committedAdmissionGeneration: "8" }, PREPARED,
      { ...RECEIPT, phase: "ownership-lost" }, { ...RECEIPT, phase: "unknown" }
    ];
    for (const body of malformed) {
      await expect(exec(fakeDocker(envelope(body)).run, ID, PORT, BEARER, RUNTIME, "activate", REQUEST)).rejects.toMatchObject(outcome("activate"));
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body))));
      await expect(control.revisionControl(`http://127.0.0.1:${PORT}`, BEARER, RUNTIME, "activate", REQUEST)).rejects.toMatchObject(outcome("activate"));
    }
    const activating = { phase: "activating", operationId: REQUEST.operationId, runtime: RUNTIME };
    const lost = { ...activating, phase: "ownership-lost" };
    const cases: [Action, unknown, ActivationRequest | undefined][] = [
      ["ready", PREPARED, undefined], ["state", PREPARED, REQUEST], ["activate", RECEIPT, REQUEST],
      ["state", RECEIPT, REQUEST], ["activate", activating, REQUEST], ["state", activating, REQUEST], ["state", lost, REQUEST]
    ];
    for (const [action, body, request] of cases) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body))));
      await expect(exec(fakeDocker(envelope(body)).run, ID, PORT, BEARER, RUNTIME, action, request)).resolves.toEqual(body);
      await expect(control.revisionControl(`http://127.0.0.1:${PORT}`, BEARER, RUNTIME, action, request)).resolves.toEqual(body);
    }
    for (const body of [RECEIPT, activating, lost, { ...PREPARED, protocol: 2 }]) {
      await expect(exec(fakeDocker(envelope(body)).run, ID, PORT, BEARER, RUNTIME)).rejects.toMatchObject(outcome("ready"));
    }
  });
});
