import { describe, expect, it } from "vitest";

import { ComputerDesktopError } from "./desktop-error.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import type { CommandResult, CommandRunner } from "./command-runner.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";

const exec: SandboxExec = async (command, args) => ({
  exitCode: 0,
  stdout: new TextEncoder().encode(command === "xdotool" && args[0] === "getdisplaygeometry" ? "1280 800\n" : ""),
  stderr: ""
});

/** A viewer whose open the test settles by hand, and which counts how many endpoints are live. */
function manualViewer() {
  const state = { opened: 0, live: 0, closes: 0 };
  const pending: Array<() => void> = [];
  const open = (): Promise<ComputerViewerEndpoint> => new Promise((resolve) => {
    state.opened += 1;
    pending.push(() => {
      state.live += 1;
      let closed = false;
      resolve({ protocol: "vnc", host: "127.0.0.1", port: 5900 + state.opened, password: "abcd1234", async close() { if (closed) return; closed = true; state.closes += 1; state.live -= 1; } });
    });
  });
  return { state, open, settle: () => pending.shift()!() };
}

const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How a call ended: its typed reason, "fulfilled", or "pending" when it had not ended after 100 ms. */
async function outcome(promise: Promise<unknown>): Promise<string> {
  return Promise.race([
    promise.then(() => "fulfilled", (error: unknown) => (error instanceof ComputerDesktopError ? error.reason : "refused")),
    later(100).then(() => "pending")
  ]);
}

describe("a viewer opened while the desktop stops", () => {
  it("F2P-VIEWER-STOP-RACE: stop() while the open is pending leaves no live endpoint", async () => {
    const viewer = manualViewer();
    const desktop = new SandboxComputerDesktop({ exec, viewer: viewer.open });
    await desktop.start();
    const opening = desktop.openViewer!().then(() => "opened", () => "refused");
    const stopping = desktop.stop();
    await later(50);
    viewer.settle();
    await Promise.all([opening, stopping]);
    expect(viewer.state.live).toBe(0);
    expect(viewer.state.closes).toBe(viewer.state.opened);
  });

  it("F2P-VIEWER-OPEN-AFTER-STOP: an open that begins once stop() has begun is refused and opens nothing", async () => {
    const viewer = manualViewer();
    const desktop = new SandboxComputerDesktop({ exec, viewer: viewer.open });
    await desktop.start();
    const stopping = desktop.stop();
    const late = outcome(desktop.openViewer!());
    expect(await late).toBe("refused");
    await stopping;
    expect(viewer.state.opened).toBe(0);
  });
});

describe("one viewer at a time", () => {
  it("F2P-VIEWER-CONCURRENT-SANDBOX: a second open while one is pending or live is refused with viewer_already_open", async () => {
    const viewer = manualViewer();
    const desktop = new SandboxComputerDesktop({ exec, viewer: viewer.open });
    await desktop.start();
    const first = desktop.openViewer!();
    const second = outcome(desktop.openViewer!());
    expect(await second).toBe("viewer_already_open");
    viewer.settle();
    const endpoint = await first;
    expect(await outcome(desktop.openViewer!())).toBe("viewer_already_open");
    expect(viewer.state.opened).toBe(1);
    await endpoint.close();
    const again = desktop.openViewer!();
    viewer.settle();
    await again;
    expect(viewer.state.opened).toBe(2);
    await desktop.stop();
    expect(viewer.state.live).toBe(0);
  });

  it("F2P-VIEWER-CONCURRENT-DOCKER: the same on the Docker desktop, which starts x11vnc only for the first", async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (argv) => {
      calls.push([...argv]);
      const stdout = argv.includes("omega-vnc-passwd") ? "/tmp/omega-vnc.Zz9\n" : "";
      return { code: 0, stdout: new TextEncoder().encode(stdout), stderr: "", timedOut: false } satisfies CommandResult;
    };
    const desktop = new DockerDesktop({ name: "omega-cu-viewer-test", runner, readyPollMs: 1 });
    await desktop.start();
    const results = await Promise.allSettled([desktop.openViewer(), desktop.openViewer()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect((refused.reason as ComputerDesktopError).reason).toBe("viewer_already_open");
    expect(calls.filter((argv) => argv.includes("x11vnc"))).toHaveLength(1);
    const live = (results.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<ComputerViewerEndpoint>).value;
    await live.close();
    const next = await desktop.openViewer();
    await next.close();
    await desktop.stop();
  });
});
