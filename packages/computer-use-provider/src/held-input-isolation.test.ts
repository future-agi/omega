import { expect, it, vi } from "vitest";
import { ComputerUseController } from "./controller.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";

// A separately approved key tap must not become a shortcut under another call's modifier.
it("does not interleave keyboard input while a held modifier belongs to another action", async () => {
  const log: string[] = [];
  const exec: SandboxExec = async (_program, argv) => {
    log.push(argv[0]!);
    return { exitCode: 0, stdout: Buffer.from(argv[0] === "getdisplaygeometry" ? "800 600" : ""), stderr: "" };
  };
  const controller = new ComputerUseController({ desktop: new SandboxComputerDesktop({ exec }), screenshotAfterAction: false });
  const abort = new AbortController();
  const held = controller.perform({ type: "hold_key", key: "ctrl", duration: 10 }, { signal: abort.signal }).catch(() => undefined);
  try {
    await vi.waitFor(() => expect(log).toContain("keydown"), { interval: 2, timeout: 500 });
    const tap = controller.perform({ type: "key", keys: "s" }).catch(() => undefined);
    await new Promise<void>((done) => setImmediate(done));
    abort.abort();
    await Promise.all([held, tap]);
    expect(log).toContain("keyup");
    if (log.includes("key")) expect(log.indexOf("key")).toBeGreaterThan(log.indexOf("keyup"));
  } finally {
    abort.abort();
    await held;
  }
});
