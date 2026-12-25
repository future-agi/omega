import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioOriginPolicy } from "@omega/studio";
import { StudioRequestGate } from "@omega/studio";
import { parseStudioDevArgs, studioDevCommand, studioDevHelp, studioDevUsage } from "./dev-command.js";
import { startStudioDev, type StudioDevHandle } from "./dev-start.js";
import { printStudioDevStart } from "./dev-print.js";
import { runStudioDevInTerminal } from "./dev-terminal.js";

vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn: vi.fn() }));
vi.mock("./dev-start.js", () => ({
  startStudioDev: vi.fn(),
  StudioTypeScriptNodeVersionRefusal: class { static is() { return false; } }
}));
vi.mock("./dev-print.js", () => ({ printStudioDevStart: vi.fn() }));
vi.mock("./dev-terminal.js", () => ({ runStudioDevInTerminal: vi.fn() }));
vi.mock("./dev-observation.js", () => ({ observationError: () => ({ code: "OBS_TRANSPORT_REFUSED" }) }));

const publicUrl = "https://wire-test.trycloudflare.com";
const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
let previousExitCode: typeof process.exitCode;
function tty(value: boolean) { Object.defineProperty(process.stdout, "isTTY", { value, configurable: true }); }
function fixture() {
  const origins = new StudioOriginPolicy();
  let finish!: () => void, fail!: (error: Error) => void;
  const wait = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  const close = vi.fn(async () => { finish(); });
  const admit = vi.fn((origin: string) => origins.allowRuntime(origin));
  const handle = {
    server: { host: "127.0.0.1", port: 4217, [Symbol.for("omega.studio.visitorPort")]: 4218 }, allowRuntimeOrigin: admit,
    key: { origin: "kept" }, worker: {}, wait, close
  } as unknown as StudioDevHandle;
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(),
    kill: vi.fn((_signal?: NodeJS.Signals | number): boolean => { child.emit("exit", 0, null); return true; })
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  let runtimePrint: (line: string) => void = () => undefined;
  vi.mocked(startStudioDev).mockImplementation(async (_args, options) => {
    runtimePrint = (options !== undefined && Object.hasOwn(options, "print") ? options.print : undefined) ?? (() => undefined);
    runtimePrint("worker startup");
    return handle;
  });
  vi.mocked(printStudioDevStart).mockImplementation((_server, _store, print) => { print("Studio startup"); });
  const gate = new StudioRequestGate({
    bindHost: "127.0.0.1", origins,
    token: { accepts: (value: string | undefined) => value === "Bearer test-only-key" } as unknown as ConstructorParameters<typeof StudioRequestGate>[0]["token"]
  });
  function request(origin: string, authorized = true, host = "127.0.0.1:4217") {
    const req = { headers: { host, origin, ...(authorized ? { authorization: "Bearer test-only-key" } : {}) }, method: "GET" } as IncomingMessage;
    const res = { setHeader: vi.fn() } as unknown as ServerResponse;
    return gate.check(req, res, "/studio/v1/threads");
  }
  return { origins, child, handle, close, admit, finish, fail, request, runtimePrint: (line: string) => runtimePrint(line) };
}
async function announce(f: ReturnType<typeof fixture>) {
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  f.child.stderr.write(`${publicUrl}\n`);
}
function output(): string {
  return vi.mocked(process.stdout.write).mock.calls.map(([chunk]) => String(chunk)).join("");
}
const observationArgs = () => [
  "--observe-operator-socket", "/tmp/operator.sock", "--observe-operator-pid", "1",
  "--observe-attempt-id", "a".repeat(64), "--observe-observer-sha256", "b".repeat(64)
];

beforeEach(() => {
  previousExitCode = process.exitCode;
  vi.resetAllMocks();
  vi.useFakeTimers();
  tty(false);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  process.exitCode = previousExitCode;
  if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
  else Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("omega dev tunnel wiring", () => {
  it("opts in explicitly, advertises the flag, and rejects a flag value", () => {
    expect(parseStudioDevArgs([], process.cwd(), {}).tunnel).toBe(false);
    expect(parseStudioDevArgs(["--tunnel"], process.cwd(), {}).tunnel).toBe(true);
    expect(() => parseStudioDevArgs(["--tunnel=true"], process.cwd(), {})).toThrow("takes no value");
    expect(studioDevUsage()).toContain("[--tunnel]");
    expect(studioDevHelp()).toContain("cloudflared");
    expect(studioDevHelp()).toContain("Studio key is still required");
  });

  it("admits only the spawned URL for this instance, keeps the key and Host gates, and stops on dev exit", async () => {
    const f = fixture();
    expect(() => f.request(publicUrl)).toThrow();
    const running = studioDevCommand(["--tunnel", "--no-open"]);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(output()).toBe("");
    f.child.stderr.write(`${publicUrl}\n`);
    await vi.waitFor(() => expect(printStudioDevStart).toHaveBeenCalledTimes(1));
    expect(f.admit).toHaveBeenCalledTimes(1); expect(f.admit).toHaveBeenCalledWith(publicUrl);
    expect(f.request(publicUrl)).toBe("continue");
    expect(() => f.request("https://other.trycloudflare.com")).toThrow();
    expect(() => f.request(publicUrl, false)).toThrow();
    expect(() => f.request(publicUrl, true, "wire-test.trycloudflare.com")).toThrow();
    expect(new StudioOriginPolicy().allows(publicUrl)).toBeUndefined();
    expect(spawn).toHaveBeenCalledWith("cloudflared", [
      "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:4218", "--http-host-header", "127.0.0.1:4218"
    ], expect.objectContaining({ shell: false }));
    expect(vi.mocked(startStudioDev).mock.calls[0]![0].host).toBe("127.0.0.1");
    const text = output();
    expect(text.split("worker startup")).toHaveLength(2);
    expect(text.split("Studio startup")).toHaveLength(2);
    expect(text.split(`Tunnel  ${publicUrl}`)).toHaveLength(2);
    expect(text).not.toContain("Bearer test-only-key");
    f.runtimePrint("worker reload");
    expect(output()).toContain("worker reload");
    f.finish();
    await running;
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no tunnel to a server without a door for visitors", async () => {
    const f = fixture();
    Object.assign(f.handle, { server: { host: "127.0.0.1", port: 4217 } });
    await expect(studioDevCommand(["--tunnel", "--no-open"])).rejects.toThrow("has no door for a dev tunnel");
    expect(spawn).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledOnce();
  });

  it("normalizes runtime admission without admitting wildcard or framing origins", () => {
    const origins = new StudioOriginPolicy(["https://existing.example"]);
    origins.allowRuntime("https://WIRE-TEST.trycloudflare.com:443");
    expect(origins.allows(publicUrl)).toBe(publicUrl);
    expect(origins.allows("https://existing.example")).toBe("https://existing.example");
    expect(origins.allows("https://other.trycloudflare.com")).toBeUndefined();
    expect(origins.embeds(publicUrl)).toBeUndefined();
    expect(() => origins.allowRuntime("not an origin")).toThrow();
  });

  it("does not spawn or delay normal startup without --tunnel", async () => {
    const f = fixture();
    const running = studioDevCommand(["--no-open"]);
    await vi.waitFor(() => expect(printStudioDevStart).toHaveBeenCalledTimes(1));
    expect(spawn).not.toHaveBeenCalled();
    expect(f.admit).not.toHaveBeenCalled();
    expect(output()).toBe("worker startup\nStudio startup\n");
    f.finish();
    await running;
  });

  it.each(["print", "wait"] as const)("preserves plain no-tunnel cleanup on a %s failure", async (phase) => {
    const f = fixture();
    const exitCode = process.exitCode;
    const failure = new Error("plain failure");
    if (phase === "print") vi.mocked(printStudioDevStart).mockImplementation(() => { throw failure; });
    const running = expect(studioDevCommand(["--no-open"])).rejects.toBe(failure);
    if (phase === "wait") {
      await vi.waitFor(() => expect(printStudioDevStart).toHaveBeenCalledTimes(1));
      f.fail(failure);
    }
    await running;
    expect(f.close).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(exitCode);
    f.finish();
  });

  it.each(["print", "wait"] as const)("closes observed dev once on a tunneled %s failure even if close rejects", async (phase) => {
    const f = fixture();
    f.close.mockRejectedValue(new Error("cleanup failure"));
    if (phase === "print") vi.mocked(printStudioDevStart).mockImplementation(() => { throw new Error("private print failure"); });
    const running = studioDevCommand(["--tunnel", ...observationArgs()]);
    await announce(f);
    if (phase === "wait") {
      await vi.waitFor(() => expect(printStudioDevStart).toHaveBeenCalledTimes(1));
      f.fail(new Error("private wait failure"));
    }
    await running;
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(process.stderr.write).toHaveBeenCalledTimes(1); expect(process.stderr.write).toHaveBeenCalledWith("OBS_TRANSPORT_REFUSED\n");
    expect(process.exitCode).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    f.finish();
  });

  it("stops the tunnel when the terminal returns without waiting for handle.wait", async () => {
    tty(true);
    const f = fixture();
    vi.mocked(runStudioDevInTerminal).mockResolvedValue(undefined);
    const running = studioDevCommand(["--tunnel", "--no-open"]);
    await announce(f);
    await running;
    expect(runStudioDevInTerminal).toHaveBeenCalledTimes(1);
    expect(printStudioDevStart).not.toHaveBeenCalled();
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    f.finish();
  });

  it("stops the tunnel and closes the dev handle when the terminal fails", async () => {
    tty(true);
    const f = fixture();
    vi.mocked(runStudioDevInTerminal).mockRejectedValue(new Error("terminal failed"));
    const running = expect(studioDevCommand(["--tunnel"])).rejects.toThrow("terminal failed");
    await announce(f);
    await running;
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it("stops the tunnel on a rejected dev wait", async () => {
    const f = fixture();
    const running = expect(studioDevCommand(["--tunnel"])).rejects.toThrow("shutdown failed");
    await announce(f);
    await vi.waitFor(() => expect(printStudioDevStart).toHaveBeenCalledTimes(1));
    f.fail(new Error("shutdown failed"));
    await running;
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it("aborts a pending tunnel if dev exits before its URL arrives", async () => {
    const f = fixture();
    const running = expect(studioDevCommand(["--tunnel"])).rejects.toThrow("aborted");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    f.finish();
    await running;
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(printStudioDevStart).not.toHaveBeenCalled();
    expect(output()).toBe("");
  });

  it("closes dev on spawn failure without printing startup or a public URL", async () => {
    const f = fixture();
    const running = expect(studioDevCommand(["--tunnel"])).rejects.toThrow("Install cloudflared");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    f.child.emit("error", Object.assign(new Error("private child diagnostic"), { code: "ENOENT" }));
    await running;
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.admit).not.toHaveBeenCalled();
    expect(printStudioDevStart).not.toHaveBeenCalled();
    expect(output()).toBe("");
    expect(process.exitCode).toBe(1);
  });

  it("stops before dev cleanup if origin admission fails", async () => {
    const f = fixture();
    f.admit.mockImplementation(() => { throw new Error("admission failed"); });
    f.close.mockImplementation(async () => { expect(f.child.kill).toHaveBeenCalledWith("SIGTERM"); f.finish(); });
    const running = expect(studioDevCommand(["--tunnel"])).rejects.toThrow("admission failed");
    await announce(f);
    await running;
    expect(output()).toBe("");
    expect(f.close).toHaveBeenCalledTimes(1);
  });

  it("cleans up an established tunnel when startup output fails", async () => {
    const f = fixture();
    vi.mocked(process.stdout.write).mockImplementation(() => { throw new Error("output closed"); });
    const running = expect(studioDevCommand(["--tunnel"])).rejects.toThrow("output closed");
    await announce(f);
    await running;
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(printStudioDevStart).not.toHaveBeenCalled();
  });

  it("also wraps observed non-terminal startup and exit exactly once", async () => {
    const f = fixture();
    const running = studioDevCommand(["--tunnel", ...observationArgs()]);
    await announce(f);
    await vi.waitFor(() => expect(printStudioDevStart).toHaveBeenCalledTimes(1));
    expect(f.request(publicUrl)).toBe("continue");
    f.runtimePrint("observed live line");
    expect(output()).toContain("observed live line");
    f.finish();
    await running;
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(output().split("Studio startup")).toHaveLength(2);
  });

  it("keeps observed error masking while stopping a failed tunnel start", async () => {
    const f = fixture();
    const running = studioDevCommand(["--tunnel", ...observationArgs()]);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    f.child.emit("error", Object.assign(new Error("private child diagnostic"), { code: "ENOENT" }));
    await running;
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    expect(output()).toBe("");
    expect(process.stderr.write).toHaveBeenCalledTimes(1); expect(process.stderr.write).toHaveBeenCalledWith("OBS_TRANSPORT_REFUSED\n");
  });
});
