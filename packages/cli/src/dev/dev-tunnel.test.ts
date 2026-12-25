import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startDevTunnel } from "./dev-tunnel.js";

const url = "https://test-project.trycloudflare.com";
const notice = `Tunnel  ${url}  (Ctrl+C closes it)\nWhoever has this link and the key can read all runs this project has kept: what was typed, the answers and what the tools returned. They can't change or start anything.`;
function fixture(env: Record<string, string | undefined> = {}, signal = new AbortController().signal) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true)
  });
  const spawn = vi.fn(() => child as unknown as ChildProcess);
  const io = { print: vi.fn() };
  const start = () => startDevTunnel({ port: 4191, spawn, env, io, signal });
  return { child, spawn, io, start };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("dev quick tunnel", () => {
  it("parses the first URL from split stderr chunks and prints only the public notice", async () => {
    const f = fixture({ OMEGA_STUDIO_TOKEN: "must-not-leave-parent" });
    const pending = f.start();
    f.child.stderr.write("Starting https://test-project.trycloud");
    f.child.stderr.write("flare.com\n");
    const tunnel = await pending;
    expect(tunnel.url).toBe(url);
    expect(f.io.print.mock.calls).toEqual([[notice]]);
    f.child.stdout.write("https://ignored.trycloudflare.com\n");
    expect(f.io.print).toHaveBeenCalledTimes(1);
    tunnel.stop();
  });

  it("uses exactly the quick-tunnel arguments and only own PATH and HOME environment entries", async () => {
    const env = Object.assign(Object.create({ INHERITED_KEY: "never-forward" }), {
      PATH: "/usr/bin", HOME: "/home/dev", OMEGA_STUDIO_TOKEN: "must-not-leave-parent",
      FI_API_KEY: "never-forward", NODE_OPTIONS: "never-forward", OTHER: "never-forward"
    }) as Record<string, string | undefined>;
    const f = fixture(env);
    const pending = f.start();
    expect(f.spawn).toHaveBeenCalledWith("cloudflared", [
      "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:4191", "--http-host-header", "127.0.0.1:4191"
    ], { env: { PATH: "/usr/bin", HOME: "/home/dev" }, stdio: ["ignore", "pipe", "pipe"], shell: false });
    f.child.stdout.write(`${url}\n`);
    (await pending).stop();
  });

  it("ignores inherited PATH, HOME and executable overrides", async () => {
    const f = fixture(Object.create({ PATH: "/bad", HOME: "/bad", OMEGA_TUNNEL_COMMAND: "/bad" }));
    const pending = f.start();
    expect(f.spawn).toHaveBeenCalledWith("cloudflared", expect.any(Array), expect.objectContaining({ env: {} }));
    f.child.stdout.write(`${url}\n`);
    (await pending).stop();
  });

  it("uses OMEGA_TUNNEL_COMMAND as one executable, without shell interpretation", async () => {
    const f = fixture({ OMEGA_TUNNEL_COMMAND: "/tools/custom tunnel" });
    const pending = f.start();
    expect(f.spawn).toHaveBeenCalledWith("/tools/custom tunnel", [
      "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:4191", "--http-host-header", "127.0.0.1:4191"
    ], { env: {}, stdio: ["ignore", "pipe", "pipe"], shell: false });
    f.child.stdout.write(`${url}\n`);
    (await pending).stop();
  });

  it.each(["localhost", "::1"])("forwards to the selected loopback host %s without changing its bind", async (host) => {
    const f = fixture();
    const pending = startDevTunnel({ port: 4217, host, spawn: f.spawn, env: {}, io: f.io });
    const authority = host === "::1" ? "[::1]:4217" : "localhost:4217";
    expect(f.spawn).toHaveBeenCalledWith("cloudflared", [
      "tunnel", "--no-autoupdate", "--url", `http://${authority}`, "--http-host-header", authority
    ], expect.any(Object));
    f.child.stdout.write(`${url}\n`);
    (await pending).stop();
  });

  it("refuses non-loopback tunnel targets before spawning", async () => {
    const f = fixture();
    await expect(startDevTunnel({ port: 4191, host: "example.com", spawn: f.spawn, env: {}, io: f.io })).rejects.toThrow("loopback");
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it("does not inherit an optional tunnel host", async () => {
    const f = fixture();
    const options = Object.assign(Object.create({ host: "example.com" }), { port: 4191, spawn: f.spawn, env: {}, io: f.io });
    const pending = startDevTunnel(options);
    expect(f.spawn).toHaveBeenCalledWith("cloudflared", expect.arrayContaining(["http://127.0.0.1:4191", "--http-host-header", "127.0.0.1:4191"]), expect.any(Object));
    f.child.stdout.write(`${url}\n`);
    (await pending).stop();
  });

  it("rejects and stops the child when printing the ready notice throws", async () => {
    const f = fixture();
    f.io.print.mockImplementation(() => { throw new Error("output closed"); });
    const rejected = expect(f.start()).rejects.toThrow("output closed");
    expect(() => f.child.stderr.write(`${url}\n`)).not.toThrow();
    await rejected;
    expect(f.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("gives actionable ENOENT installation advice without printing a URL or child diagnostics", async () => {
    const f = fixture();
    const rejected = expect(f.start()).rejects.toThrow("Install cloudflared");
    f.child.emit("error", Object.assign(new Error("private diagnostic"), { code: "ENOENT" }));
    await rejected;
    expect(f.io.print).not.toHaveBeenCalled();
  });

  it("also handles synchronous spawn failures without leaking their message", async () => {
    const io = { print: vi.fn() };
    const spawn = () => { throw Object.assign(new Error("private diagnostic"), { code: "ENOENT" }); };
    await expect(startDevTunnel({ port: 4191, spawn, env: {}, io })).rejects.toThrow("brew install cloudflared");
    expect(io.print).not.toHaveBeenCalled();
  });

  it("times out after exactly 30 seconds and stops the child", async () => {
    const f = fixture();
    const rejected = expect(f.start()).rejects.toThrow("30 seconds");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(f.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(f.io.print).not.toHaveBeenCalled();
  });

  it("caps combined stdout and stderr at 64 KiB and ignores a URL beyond the cap", async () => {
    const f = fixture();
    const rejected = expect(f.start()).rejects.toThrow("64 KiB");
    f.child.stderr.write(Buffer.alloc(32_768, 97));
    f.child.stdout.write(`${"b".repeat(32_768)}\n${url}\n`);
    await rejected;
    expect(f.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(f.io.print).not.toHaveBeenCalled();
  });

  it("counts bytes rather than characters toward the output cap", async () => {
    const f = fixture();
    const rejected = expect(f.start()).rejects.toThrow("64 KiB");
    f.child.stderr.write("é".repeat(32_768));
    await rejected;
    expect(f.io.print).not.toHaveBeenCalled();
  });

  it("accepts a URL within the cap even if the same chunk has excessive trailing output", async () => {
    const f = fixture();
    const pending = f.start();
    f.child.stderr.write(`${url}\n${"x".repeat(70_000)}`);
    expect((await pending).url).toBe(url);
    (await pending).stop();
  });

  it("does not splice stderr and stdout together to invent a URL", async () => {
    const f = fixture();
    const pending = f.start();
    f.child.stderr.write("https://test-project.trycloud");
    f.child.stdout.write("flare.com\n");
    expect(f.io.print).not.toHaveBeenCalled();
    f.child.stderr.write("flare.com\n");
    (await pending).stop();
  });

  it("ignores foreign domains and invalid names before a genuine quick-tunnel URL", async () => {
    const f = fixture();
    const pending = f.start();
    f.child.stdout.write("https://test-project.trycloudflare.com.evil.invalid\nhttps://-bad.trycloudflare.com\n");
    expect(f.io.print).not.toHaveBeenCalled();
    f.child.stdout.write(`${url}\n`);
    expect((await pending).url).toBe(url);
    (await pending).stop();
  });

  it("makes stop idempotent and escalates SIGTERM to SIGKILL after five seconds", async () => {
    const f = fixture();
    const pending = f.start();
    f.child.stderr.write(`${url}\n`);
    const tunnel = await pending;
    tunnel.stop(); tunnel.stop();
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(f.child.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    tunnel.stop();
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(f.io.print.mock.calls).toEqual([[notice]]);
  });

  it("cancels escalation once the child exits, including synchronous exit during kill", async () => {
    const f = fixture();
    f.child.kill.mockImplementation(() => { f.child.emit("exit", 0, null); return true; });
    const pending = f.start();
    f.child.stderr.write(`${url}\n`);
    (await pending).stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.io.print.mock.calls).toEqual([[notice]]);
  });

  it("aborts both pending startup and an established tunnel", async () => {
    const controller = new AbortController();
    const f = fixture({}, controller.signal);
    const rejected = expect(f.start()).rejects.toThrow("aborted");
    controller.abort();
    await rejected;
    expect(f.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(f.io.print).not.toHaveBeenCalled();
    const running = new AbortController();
    const g = fixture({}, running.signal);
    const pending = g.start();
    g.child.stderr.write(`${url}\n`);
    await pending;
    running.abort();
    expect(g.child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(g.io.print.mock.calls).toEqual([[notice]]);
  });

  it("never spawns for an already-aborted signal", async () => {
    const controller = new AbortController(); controller.abort();
    const f = fixture({}, controller.signal);
    await expect(f.start()).rejects.toThrow("aborted");
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it("reports tunnel death once without exiting the parent or killing the local server", async () => {
    const f = fixture();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("must not exit"); });
    const previousExitCode = process.exitCode;
    try {
      const pending = f.start();
      f.child.stderr.write(`${url}\n`);
      const tunnel = await pending;
      f.child.emit("exit", 1, null);
      f.child.emit("close", 1, null);
      f.child.emit("error", new Error("private diagnostic"));
      expect(f.io.print.mock.calls).toEqual([[notice], ["Tunnel stopped; the local Studio server is still running."]]);
      expect(exit).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(previousExitCode);
      tunnel.stop();
      expect(f.child.kill).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { exit.mockRestore(); }
  });

  it("rejects an early exit without printing a public URL", async () => {
    const f = fixture();
    const rejected = expect(f.start()).rejects.toThrow("before announcing a URL");
    f.child.emit("exit", 1, null);
    await rejected;
    expect(f.io.print).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
