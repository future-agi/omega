import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComputerPipe, OpenComputerPipe } from "./cdp-pipe-bridge.js";
import { launchSandboxChromium, type SandboxExec } from "./sandbox-chromium.js";

type ExecResult = Awaited<ReturnType<SandboxExec>>;
const browsers: Awaited<ReturnType<typeof launchSandboxChromium>>[] = [];

function fakeSandbox(results: Partial<Record<string, ExecResult>> = {}) {
  const events: string[] = [];
  const pipe: ComputerPipe = {
    write: vi.fn(), onData: vi.fn(), onExit: vi.fn(), close: vi.fn(),
  };
  const exec = vi.fn<SandboxExec>(async (_command, args) => {
    const step = args[0] ?? "";
    events.push(step);
    return results[step] ?? {
      exitCode: 0,
      stdout: Buffer.from(step === "chromium-path" ? "/usr/bin/chromium\n" : ""),
      stderr: "",
    };
  });
  const openPipe = vi.fn<OpenComputerPipe>(async () => {
    events.push("bridge");
    return pipe;
  });
  return { exec, openPipe, pipe, events };
}

async function launch(options: Parameters<typeof launchSandboxChromium>[0]) {
  const browser = await launchSandboxChromium(options);
  browsers.push(browser);
  return browser;
}

afterEach(async () => {
  await Promise.all(browsers.splice(0).map((browser) => browser.close()));
});

describe("launchSandboxChromium", () => {
  it("starts the desktop, resolves Chromium, then opens a headful bridge on the same DISPLAY", async () => {
    const sandbox = fakeSandbox();
    const browser = await launch(sandbox);
    expect(sandbox.events).toEqual(["start", "chromium-path", "bridge"]);
    expect(sandbox.exec.mock.calls).toEqual([
      ["omega-desktop", ["start"], { env: { DISPLAY: ":99" } }],
      ["omega-desktop", ["chromium-path"]],
    ]);
    expect(sandbox.openPipe).toHaveBeenCalledTimes(1);
    const opened = sandbox.openPipe.mock.calls[0]![0];
    expect(opened.env).toEqual({ DISPLAY: ":99" });
    expect(opened.argv).toEqual([
      "sh", "-c", 'exec "$0" "$@" 3<&0 4>&1 1>&2', "/usr/bin/chromium",
      "--remote-debugging-pipe", "--user-data-dir=/tmp/omega-chromium",
      "--no-first-run", "--no-default-browser-check", "--no-sandbox",
      "--window-size=1280,800", "--start-maximized",
    ]);
    expect(opened.argv.some((arg) => arg.startsWith("--headless"))).toBe(false);
    expect(browser.display).toBe(":99");
    expect(browser.wsEndpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9]{32}$/u);
  });

  it("forwards custom display, literal paths, proxy, window size and abort signal", async () => {
    const chromiumPath = "/opt/browser dir/chromium";
    const sandbox = fakeSandbox({
      "chromium-path": { exitCode: 0, stdout: Buffer.from(`${chromiumPath}\r\n`), stderr: "" },
    });
    const controller = new AbortController();
    const browser = await launch({
      ...sandbox,
      display: ":42",
      userDataDir: "/tmp/profile;literal",
      proxyServer: "http://127.0.0.1:8080",
      windowSize: "1600,900",
      signal: controller.signal,
    });
    expect(sandbox.exec).toHaveBeenNthCalledWith(1, "omega-desktop", ["start"], { env: { DISPLAY: ":42" } });
    const opened = sandbox.openPipe.mock.calls[0]![0];
    expect(opened.env).toEqual({ DISPLAY: ":42" });
    expect(opened.signal).toBe(controller.signal);
    expect(opened.argv).toContain(chromiumPath);
    expect(opened.argv).toContain("--user-data-dir=/tmp/profile;literal");
    expect(opened.argv).toContain("--proxy-server=http://127.0.0.1:8080");
    expect(opened.argv).toContain("--window-size=1600,900");
    expect(opened.argv).toContain("--start-maximized");
    expect(opened.argv.some((arg) => arg.startsWith("--headless"))).toBe(false);
    expect(browser.display).toBe(":42");
  });

  it.each(["chromium", "./chromium", "", "   \n"])("refuses a non-absolute chromium-path result %j before opening a pipe", async (path) => {
    const sandbox = fakeSandbox({
      "chromium-path": { exitCode: 0, stdout: Buffer.from(path), stderr: "" },
    });
    await expect(launch(sandbox)).rejects.toThrow(/chromium-path.*absolute/iu);
    expect(sandbox.openPipe).not.toHaveBeenCalled();
  });

  it("refuses a NUL-containing chromium-path without echoing its output", async () => {
    const sandbox = fakeSandbox({
      "chromium-path": { exitCode: 0, stdout: Buffer.from("/usr/bin/chromium\0unexpected-output"), stderr: "" },
    });
    const error: unknown = await launch(sandbox).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Expected a launch failure");
    expect(error.message).toMatch(/chromium-path/iu);
    expect(error.message).not.toContain("unexpected-output");
    expect(sandbox.openPipe).not.toHaveBeenCalled();
  });

  it.each([
    { step: "start", label: "omega-desktop start", calls: 1 },
    { step: "chromium-path", label: "chromium-path", calls: 2 },
  ])("reports a bounded $label failure with short stderr and no DISPLAY value", async ({ step, label, calls }) => {
    const display = ":31415";
    const sandbox = fakeSandbox({
      [step]: {
        exitCode: 7,
        stdout: Buffer.from("unused-command-output"),
        stderr: `desktop unavailable on ${display}; ${"diagnostic ".repeat(100)}tail-marker`,
      },
    });
    const error: unknown = await launch({ ...sandbox, display }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Expected a launch failure");
    expect(error.message).toContain(label);
    expect(error.message).toContain("7");
    expect(error.message).toContain("desktop unavailable");
    expect(error.message).not.toContain(display);
    expect(error.message).not.toContain("unused-command-output");
    expect(error.message).not.toContain("tail-marker");
    expect(error.message.length).toBeLessThanOrEqual(512);
    expect(sandbox.exec).toHaveBeenCalledTimes(calls);
    expect(sandbox.openPipe).not.toHaveBeenCalled();
  });

  it("closes the bridge and pipe exactly once, including repeated close calls", async () => {
    const sandbox = fakeSandbox();
    const browser = await launch(sandbox);
    expect(sandbox.pipe.close).not.toHaveBeenCalled();
    await Promise.all([browser.close(), browser.close()]);
    expect(sandbox.pipe.close).toHaveBeenCalledTimes(1);
    expect(sandbox.exec).toHaveBeenCalledTimes(2);
  });

  it("does not start the desktop for an already-aborted signal", async () => {
    const sandbox = fakeSandbox();
    const controller = new AbortController();
    controller.abort();
    await expect(launch({ ...sandbox, signal: controller.signal })).rejects.toThrow();
    expect(sandbox.exec).not.toHaveBeenCalled();
    expect(sandbox.openPipe).not.toHaveBeenCalled();
  });

  it("stops between desktop startup and path lookup when aborted", async () => {
    const sandbox = fakeSandbox();
    const controller = new AbortController();
    sandbox.exec.mockImplementationOnce(async () => {
      controller.abort();
      return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
    });
    await expect(launch({ ...sandbox, signal: controller.signal })).rejects.toThrow();
    expect(sandbox.exec).toHaveBeenCalledTimes(1);
    expect(sandbox.openPipe).not.toHaveBeenCalled();
  });

  it("forwards post-launch aborts to close the bridge", async () => {
    const sandbox = fakeSandbox();
    const controller = new AbortController();
    const browser = await launch({ ...sandbox, signal: controller.signal });
    controller.abort();
    await browser.close();
    expect(sandbox.pipe.close).toHaveBeenCalledTimes(1);
  });
});
