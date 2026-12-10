// Watch orchestration uses only injected deployments, events and fake timers: no Docker or filesystem events.
import { EventEmitter } from "node:events";
import { watch as watchDirectory } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import * as deployOutput from "./deploy-connection-output.js";
import { ignoredPath, watchLocalDeploy, type WatchDeployResult } from "./deploy-watch.js";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  checkDeployProject: vi.fn(),
  deployLocalDocker: vi.fn()
}));
vi.mock("node:fs", async (original) => ({
  ...await original<typeof import("node:fs")>(),
  watch: vi.fn()
}));

const URL = "http://127.0.0.1:43123";
const live = (revision = 1): WatchDeployResult => ({ ok: true, url: URL, revision });

function deferredDeploy() {
  let resolve!: (result: WatchDeployResult) => void;
  const promise = new Promise<WatchDeployResult>((done) => { resolve = done; });
  return { promise, resolve };
}

function harness() {
  const controller = new AbortController();
  const deploy = vi.fn(async (): Promise<WatchDeployResult> => live());
  const close = vi.fn();
  const io = { print: vi.fn<(line: string) => void>(), printError: vi.fn<(line: string) => void>() };
  let onChange: (relPath: string) => void = () => { throw new Error("watch has not started"); };
  const watch = vi.fn((_directory: string, listener: (relPath: string) => void) => {
    onChange = listener;
    return { close };
  });
  return {
    controller, deploy, close, io, watch,
    change: (relPath: string) => onChange(relPath),
    start: () => watchLocalDeploy({ projectDir: "/project", deploy, watch, io, signal: controller.signal })
  };
}

describe("watchLocalDeploy", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("returns non-zero for a failed first deploy without starting a watcher", async () => {
    const h = harness();
    h.deploy.mockResolvedValueOnce({ ok: false, message: "initial build failed" });
    expect(await h.start()).toBe(1);
    expect(h.watch).not.toHaveBeenCalled();
    expect(h.io.printError).toHaveBeenCalledWith("initial build failed");
  });

  it("starts watching only after the initial deployment succeeds", async () => {
    const h = harness(), first = deferredDeploy();
    h.deploy.mockReturnValueOnce(first.promise);
    const done = h.start();
    expect(h.deploy).toHaveBeenCalledTimes(1);
    expect(h.watch).not.toHaveBeenCalled();
    first.resolve(live());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.watch).toHaveBeenCalledWith("/project", expect.any(Function));
    h.controller.abort();
    expect(await done).toBe(0);
  });

  it("coalesces a debounced burst, normalizes duplicate paths, and prints at most three names", async () => {
    const h = harness(), done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.change("./src/a.ts");
    await vi.advanceTimersByTimeAsync(200);
    h.change("src\\a.ts");
    h.change("src/b.ts");
    h.change("src/c.ts");
    h.change("src/d.ts");
    await vi.advanceTimersByTimeAsync(299);
    expect(h.deploy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.deploy).toHaveBeenCalledTimes(2);
    expect(h.io.print).toHaveBeenCalledWith("watch: redeploying (4 changed: src/a.ts, src/b.ts, src/c.ts…)");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.deploy).toHaveBeenCalledTimes(2);
    h.controller.abort();
    await done;
  });

  it("serializes deployments and coalesces changes during a deploy into exactly one follow-up", async () => {
    const h = harness(), second = deferredDeploy(), third = deferredDeploy();
    h.deploy.mockResolvedValueOnce(live()).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    const done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.change("a.ts");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.deploy).toHaveBeenCalledTimes(2);
    h.change("b.ts");
    h.change("b.ts");
    h.change("c.ts");
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.deploy).toHaveBeenCalledTimes(2);
    second.resolve(live(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.deploy).toHaveBeenCalledTimes(3);
    expect(h.io.print).toHaveBeenCalledWith("watch: redeploying (2 changed: b.ts, c.ts)");
    third.resolve(live(3));
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.deploy).toHaveBeenCalledTimes(3);
    h.controller.abort();
    await done;
  });

  it("ignores generated state and editor events both idle and during a deploy", async () => {
    const h = harness(), second = deferredDeploy();
    h.deploy.mockResolvedValueOnce(live()).mockReturnValueOnce(second.promise);
    const done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    const ignored = [".git/index", "node_modules/pkg/index.js", ".omega/deploy/local/demo/project.tar.gz", ".omega/build/context", "src/.#agent.ts", "src/agent.ts.swp", "src/agent.ts~", "4913", ".DS_Store", "../outside.ts"];
    for (const file of ignored) h.change(file);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.deploy).toHaveBeenCalledTimes(1);
    h.change("agent.ts");
    await vi.advanceTimersByTimeAsync(300);
    for (const file of ignored) h.change(file);
    second.resolve(live(2));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.deploy).toHaveBeenCalledTimes(2);
    h.controller.abort();
    await done;
  });

  it("does not suppress dist because bundleProject returns bytes rather than writing dist", async () => {
    const h = harness(), done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.change("dist/agent.js");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.deploy).toHaveBeenCalledTimes(2);
    h.controller.abort();
    await done;
  });

  it("keeps watching after a failed redeploy and deploys the next change", async () => {
    const h = harness();
    h.deploy.mockResolvedValueOnce(live()).mockResolvedValueOnce({ ok: false, message: "build failed" }).mockResolvedValueOnce(live(3));
    const done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.change("agent.ts");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.io.printError).toHaveBeenCalledWith("build failed");
    expect(h.close).not.toHaveBeenCalled();
    h.change("agent.ts");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.deploy).toHaveBeenCalledTimes(3);
    expect(h.watch).toHaveBeenCalledTimes(1);
    h.controller.abort();
    expect(await done).toBe(0);
    expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${URL} keeps serving revision 3`);
  });

  it("retains the last successful URL and revision when the latest deploy fails", async () => {
    const h = harness();
    h.deploy.mockResolvedValueOnce(live(4)).mockResolvedValueOnce({ ok: false, url: "http://127.0.0.1:9", revision: 5 });
    const done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.change("agent.ts");
    await vi.advanceTimersByTimeAsync(300);
    h.controller.abort();
    await done;
    expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${URL} keeps serving revision 4`);
    expect(h.io.printError.mock.calls.flat().join("\n")).not.toContain("URL changed");
  });

  it("contains rejected deployments without echoing arbitrary exception details", async () => {
    const h = harness();
    h.deploy.mockResolvedValueOnce(live()).mockRejectedValueOnce(new Error("private diagnostic")).mockResolvedValueOnce(live(3));
    const done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.change("agent.ts");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.io.printError).toHaveBeenCalledWith("watch: deploy failed");
    expect(h.io.printError.mock.calls.flat().join("\n")).not.toContain("private diagnostic");
    h.change("agent.ts");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.deploy).toHaveBeenCalledTimes(3);
    h.controller.abort();
    await done;
  });

  it("abort closes immediately but waits for the in-flight deploy and drops its pending follow-up", async () => {
    const h = harness(), second = deferredDeploy();
    h.deploy.mockResolvedValueOnce(live()).mockReturnValueOnce(second.promise);
    let settled = false;
    const done = h.start().then((code) => { settled = true; return code; });
    await vi.advanceTimersByTimeAsync(0);
    h.change("a.ts");
    await vi.advanceTimersByTimeAsync(300);
    h.change("b.ts");
    h.controller.abort();
    expect(h.close).toHaveBeenCalledTimes(1);
    h.change("late.ts");
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(false);
    expect(h.io.print.mock.calls.flat().join("\n")).not.toContain("watch: stopped;");
    second.resolve(live(2));
    expect(await done).toBe(0);
    expect(h.deploy).toHaveBeenCalledTimes(2);
    expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${URL} keeps serving revision 2`);
    expect(h.io.print).toHaveBeenCalledWith(expect.stringContaining("omega deploy teardown --local-docker"));
  });

  it("reads a deploy result's fields as own fields only: a polluted Object.prototype supplies no URL or revision", async () => {
    const h = harness();
    h.deploy.mockResolvedValueOnce({ ok: true });
    const proto = Object.prototype as Record<string, unknown>;
    Object.defineProperty(proto, "url", { value: "http://polluted.invalid", configurable: true, writable: true });
    Object.defineProperty(proto, "revision", { value: 666, configurable: true, writable: true });
    let code: number;
    try {
      const done = h.start();
      await vi.advanceTimersByTimeAsync(0);
      h.controller.abort();
      code = await done;
    } finally {
      Reflect.deleteProperty(proto, "url");
      Reflect.deleteProperty(proto, "revision");
    }
    expect(code).toBe(0);
    const printed = h.io.print.mock.calls.map((call) => call[0]).join("\n");
    expect(printed).not.toContain("polluted.invalid");
    expect(printed).not.toContain("666");
    expect(printed).toContain("watch: deployed (URL unavailable) revision unknown");
    expect(h.io.printError).not.toHaveBeenCalled();
  });

  it("abort cancels a queued debounce and ignores late events", async () => {
    const h = harness(), done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.change("a.ts");
    h.controller.abort();
    expect(await done).toBe(0);
    h.change("b.ts");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.deploy).toHaveBeenCalledTimes(1);
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it("abort during the first deployment waits without ever starting the watcher", async () => {
    const h = harness(), first = deferredDeploy();
    h.deploy.mockReturnValueOnce(first.promise);
    const done = h.start();
    h.controller.abort();
    first.resolve(live(7));
    expect(await done).toBe(0);
    expect(h.watch).not.toHaveBeenCalled();
    expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${URL} keeps serving revision 7`);
  });

  it("does not deploy when already aborted", async () => {
    const h = harness();
    h.controller.abort();
    expect(await h.start()).toBe(0);
    expect(h.deploy).not.toHaveBeenCalled();
    expect(h.watch).not.toHaveBeenCalled();
  });

  it("warns with both URLs if a successful redeploy changes the original URL", async () => {
    const h = harness(), changed = "http://127.0.0.1:43124";
    h.deploy.mockResolvedValueOnce(live()).mockResolvedValueOnce({ ok: true, url: changed, revision: 2 });
    const done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.change("agent.ts");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.io.printError).toHaveBeenCalledWith(`watch: warning: URL changed from ${URL} to ${changed}`);
    h.controller.abort();
    await done;
    expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${changed} keeps serving revision 2`);
  });

  it("warns again when a later deploy returns to the original URL", async () => {
    const h = harness(), changed = "http://127.0.0.1:43124";
    h.deploy.mockResolvedValueOnce(live()).mockResolvedValueOnce({ ok: true, url: changed, revision: 2 }).mockResolvedValueOnce(live(3));
    const done = h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.change("agent.ts");
    await vi.advanceTimersByTimeAsync(300);
    h.change("agent.ts");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.io.printError).toHaveBeenCalledWith(`watch: warning: URL changed from ${changed} to ${URL}`);
    h.controller.abort();
    await done;
  });

  it("returns non-zero if the watcher cannot start and leaves the successful deploy alone", async () => {
    const h = harness();
    h.watch.mockImplementationOnce(() => { throw new Error("watch unavailable"); });
    expect(await h.start()).toBe(1);
    expect(h.deploy).toHaveBeenCalledTimes(1);
    expect(h.io.printError).toHaveBeenCalledWith("watch: filesystem watcher failed; watching stopped");
    expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${URL} keeps serving revision 1`);
  });
});

describe("ignoredPath", () => {
  it.each([
    ".git", ".git/index", "./.omega/deploy/local/demo/context/project.tar.gz", "nested/node_modules/pkg/main.js",
    "nested\\.git\\index", "src/../.omega/build", "src/file.swp", "src/file~", "src/.#file", "src/4913",
    "nested/.DS_Store", "../escape.ts", "src/../../escape.ts", "..\\escape.ts", "/outside.ts", "C:\\outside.ts"
  ])("ignores %s", (file) => { expect(ignoredPath(file)).toBe(true); });

  it.each(["agent.ts", "./src/agent.ts", "src\\agent.ts", "src/../agent.ts", "dist/main.js", "node_modules-source/index.ts", "omega.studio.json", "."])(
    "watches %s", (file) => { expect(ignoredPath(file)).toBe(false); }
  );
});

describe("deploy --watch command diagnostics", () => {
  // Inert fixture text, registered with the real redactor to pin use of the command's output sink.
  const sensitiveSpan = "fixture-sensitive-span";
  const failureMessage = `container failed health check: ${sensitiveSpan}`;
  const containerLogs = `\n  Error: agent startup failed (${sensitiveSpan})\n    at boot (agent.ts:7)\n\t`;
  const diagnostic = "Container output:\nError: agent startup failed ([redacted])\n    at boot (agent.ts:7)";

  function deployed(revision: number): server.LocalDeployment {
    return {
      name: "demo", revision, previousRevision: revision === 1 ? null : 1, url: URL, port: 43123,
      container: `demo-r${revision}`, image: `demo:r${revision}`, volume: "demo-data",
      tokenFile: "/project/.omega/deploy/local/demo/token", studioUrl: null,
      runtimeImage: "runtime:test", runtimeBuilt: false,
      bundle: { files: 1, sha256: "a".repeat(64), contentSha256: "b".repeat(64), excluded: [] },
      dependencies: null,
      sbom: { file: "/project/sbom.json", sha256: "c".repeat(64), runtimePackages: 0, projectPackages: 0 },
      entries: [{ id: "agent", status: "ready", error: null }]
    };
  }

  function commandHarness() {
    const io = { print: vi.fn<(line: string) => void>(), printError: vi.fn<(line: string) => void>(), env: {} };
    const previousInt = process.listeners("SIGINT"), previousTerm = process.listeners("SIGTERM");
    const watcher = new class extends EventEmitter {
      readonly close = vi.fn();
      ref(): this { return this; }
      unref(): this { return this; }
    }();
    vi.mocked(watchDirectory).mockReturnValue(watcher);
    return {
      io, close: watcher.close,
      // composed-after: M1 (a plain --watch is managed by default; M1 lets --watch take --managed, then drop --unmanaged here).
      start: (watch = true) => deployCommand(["--local-docker", "--project", "/project", ...(watch ? ["--unmanaged", "--watch"] : [])], io),
      change: () => {
        // fs.watch is called as (dir, { recursive: true }, listener); vi.mocked picks the 2-argument overload's tuple type.
        const call = vi.mocked(watchDirectory).mock.calls.at(-1) as unknown as readonly unknown[] | undefined;
        const listener = call?.[2] as ((event: string, filename: string) => void) | undefined;
        if (listener === undefined) throw new Error("command watcher has not started");
        listener("change", "agent.ts");
      },
      // Invoke only this command's handler, not other listeners or a process-wide signal.
      stop: () => {
        for (const listener of process.listeners("SIGINT")) if (!previousInt.includes(listener)) listener("SIGINT");
      },
      expectSignalsRestored: () => {
        expect(process.listeners("SIGINT")).toEqual(previousInt);
        expect(process.listeners("SIGTERM")).toEqual(previousTerm);
      }
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(watchDirectory).mockReset();
    vi.mocked(server.deployLocalDocker).mockReset();
    vi.mocked(server.checkDeployProject).mockReset().mockReturnValue({
      root: "/project", name: "demo", manifestPath: "/project/omega.agent.json", source: "init",
      entries: [{ id: "agent", kind: "agent", module: "agent.ts" }], thirdPartyDependencies: [],
      build: { systemPackages: [], dockerfileLines: [] }, buildKey: false, stages: []
    });
    const output = deployOutput.createDeployOutputRedactor();
    output.remember(sensitiveSpan);
    vi.spyOn(deployOutput, "createDeployOutputRedactor").mockReturnValue(output);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("prints redacted LocalDeployError container output on an initial watch failure and never starts watching", async () => {
    const h = commandHarness();
    vi.mocked(server.deployLocalDocker).mockRejectedValue(new server.LocalDeployError(failureMessage, containerLogs));
    // Control: the same error already prints a multiline diagnostic without --watch.
    expect(await h.start(false)).toBe(1);
    expect(h.io.printError.mock.calls).toEqual([["container failed health check: [redacted]"], [diagnostic]]);
    h.io.printError.mockClear();
    const done = h.start();
    try {
      expect(await done).toBe(1);
      expect(watchDirectory).not.toHaveBeenCalled();
      expect(h.io.printError).toHaveBeenCalledWith(diagnostic);
      expect(h.io.printError).toHaveBeenCalledWith("container failed health check: [redacted]");
      expect(h.io.printError).toHaveBeenCalledTimes(2);
      expect([...h.io.print.mock.calls, ...h.io.printError.mock.calls].flat().join("\n")).not.toContain(sensitiveSpan);
      h.expectSignalsRestored();
    } finally { h.stop(); await done; }
  });

  it("prints redacted LocalDeployError container output on a failed redeploy and recovers on the next change", async () => {
    const h = commandHarness();
    vi.mocked(server.deployLocalDocker).mockResolvedValueOnce(deployed(1))
      .mockRejectedValueOnce(new server.LocalDeployError(failureMessage, containerLogs))
      .mockResolvedValueOnce(deployed(3));
    const done = h.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(watchDirectory).toHaveBeenCalledWith("/project", { recursive: true }, expect.any(Function));
      h.change();
      await vi.advanceTimersByTimeAsync(300);
      expect(server.deployLocalDocker).toHaveBeenCalledTimes(2);
      expect(h.io.printError).toHaveBeenCalledWith(diagnostic);
      expect(h.io.printError).toHaveBeenCalledWith("container failed health check: [redacted]");
      expect(h.io.printError).toHaveBeenCalledTimes(2);
      expect(h.close).not.toHaveBeenCalled();
      expect(h.io.print.mock.calls.flat().join("\n")).not.toContain("watch: stopped;");
      h.change();
      await vi.advanceTimersByTimeAsync(300);
      expect(server.deployLocalDocker).toHaveBeenCalledTimes(3);
      expect(watchDirectory).toHaveBeenCalledTimes(1);
      h.stop();
      expect(await done).toBe(0);
      expect(h.close).toHaveBeenCalledTimes(1);
      expect(h.io.print).toHaveBeenCalledWith(`watch: stopped; ${URL} keeps serving revision 3`);
      expect([...h.io.print.mock.calls, ...h.io.printError.mock.calls].flat().join("\n")).not.toContain(sensitiveSpan);
      h.expectSignalsRestored();
    } finally { h.stop(); await done; }
  });

  it.each([undefined, "", " \n\t "])("omits the container-output header for empty LocalDeployError logs %j", async (logs) => {
    const h = commandHarness();
    vi.mocked(server.deployLocalDocker).mockRejectedValueOnce(new server.LocalDeployError("build failed", logs));
    expect(await h.start()).toBe(1);
    expect(h.io.printError.mock.calls).toEqual([["build failed"]]);
    expect(watchDirectory).not.toHaveBeenCalled();
    h.expectSignalsRestored();
  });

  it("does not print arbitrary logs attached to a non-LocalDeployError", async () => {
    const h = commandHarness();
    vi.mocked(server.deployLocalDocker).mockRejectedValueOnce(Object.assign(new Error("plain failure"), { logs: "untyped diagnostic" }));
    expect(await h.start()).toBe(1);
    expect(h.io.printError.mock.calls).toEqual([["plain failure"]]);
    expect(watchDirectory).not.toHaveBeenCalled();
    h.expectSignalsRestored();
  });
});

describe("deploy --watch arguments", () => {
  const parse = (args: readonly string[]) => parseDeployArgs(args, "/project", {});

  it("refuses --watch without --local-docker", () => {
    expect(() => parse(["--watch"])).toThrow("--watch requires --local-docker alone");
  });
  it("refuses --watch with --json", () => {
    expect(() => parse(["--local-docker", "--watch", "--json"])).toThrow("--watch cannot be used with --json");
  });
  it("refuses --watch with --image-uri", () => {
    expect(() => parse(["--local-docker", "--watch", "--image-uri", `example.invalid/agent@sha256:${"a".repeat(64)}`, "--name", "demo"])).toThrow("--watch cannot be used with --image-uri");
  });
  // composed-after: M1
  it("accepts --local-docker --unmanaged --watch", () => {
    expect(parse(["--local-docker", "--unmanaged", "--watch"])).toMatchObject({ action: "deploy", target: "local-docker", watch: true, json: false });
  });
  it.each([
    ["--local-docker", "--control-plane", "http://127.0.0.1:9000"],
    ["--control-plane", "http://127.0.0.1:9000", "--local-docker"],
    ["--local-docker", "--region", "local"]
  ])("refuses mixed target flags %j", (...args) => {
    expect(() => parse([...args, "--watch"])).toThrow("--watch requires --local-docker alone");
  });
  it.each(["bundle", "status", "teardown", "list", "logs", "revisions", "rollback", "rotate-token"])("refuses --watch for %s", (action) => {
    expect(() => parse([action, "--local-docker", "--watch"])).toThrow("--watch supports a deploy only, not bundle or subcommands");
  });
  it.each(["build", "dockerfile", "import", "cron", "frameworks"])("rejects --watch before dispatching %s", async (action) => {
    const io = { print: vi.fn(), printError: vi.fn(), env: {} };
    expect(await deployCommand([action, "--local-docker", "--watch"], io)).toBe(1);
    expect(io.printError).toHaveBeenCalledWith("--watch supports a deploy only, not bundle or subcommands.");
  });
  it("documents watching, same-URL redeploys and the non-destructive stop", () => {
    const help = deployHelp();
    expect(help).toContain("--local-docker --watch");
    expect(help).toContain("same URL");
    expect(help).toContain("Ctrl-C stops watching");
    expect(help).toContain("omega deploy teardown --local-docker");
  });
});
