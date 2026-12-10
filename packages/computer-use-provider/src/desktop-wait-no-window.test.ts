import { describe, expect, it } from "vitest";

import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { ComputerDesktopError } from "./sandbox-provider-exec.js";

/**
 * `xdotool search` exits 1, with nothing on stdout or stderr, when no visible window matches. For `waitForWindow` that means
 * "no such window yet": the wait goes on and ends in the typed `wait_timeout`, as the docs say. A search that fails for
 * another reason (stderr, or another exit code) still fails at once, and a window that closes between the search and
 * reading its name is skipped.
 */
type ExecResult = Awaited<ReturnType<SandboxExec>>;
const ok = (stdout = ""): ExecResult => ({ exitCode: 0, stdout: new TextEncoder().encode(stdout), stderr: "" });
const exited = (exitCode: number, stderr = ""): ExecResult => ({ exitCode, stdout: new Uint8Array(), stderr });

/** A desktop whose n-th window search (from 0) answers `searchAt(n)`; `getwindowname` answers from `names`. */
function windowDesktop(searchAt: (poll: number) => ExecResult, names: Record<string, ExecResult> = {}) {
  const state = { searches: 0 };
  const exec: SandboxExec = async (command, args) => {
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return ok("1280 800\n");
    if (command === "xdotool" && args[0] === "search") return searchAt(state.searches++);
    if (command === "xdotool" && args[0] === "getwindowname") return names[String(args[1])] ?? exited(1);
    return ok();
  };
  return { desktop: new SandboxComputerDesktop({ exec }), state };
}

async function rejection(promise: Promise<unknown>): Promise<Error & { reason?: string }> {
  try { await promise; } catch (cause) { return cause as Error & { reason?: string }; }
  throw new Error("expected a rejection");
}

describe("waitForWindow when no window is visible", () => {
  it("keeps waiting while the search finds no window, and ends in the typed wait_timeout after timeoutMs", async () => {
    const { desktop, state } = windowDesktop(() => exited(1));
    await desktop.start();
    const started = performance.now();
    const error = await rejection(desktop.waitForWindow("walk-no-such-window", { timeoutMs: 120, intervalMs: 5 }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect(error.reason).toBe("wait_timeout");
    expect(error.message).toMatch(/no window titled "walk-no-such-window" appeared within 120 ms\. Check the app started, or raise timeoutMs\.$/u);
    expect(performance.now() - started).toBeGreaterThanOrEqual(110);
    expect(state.searches).toBeGreaterThan(1);
  });

  it("resolves once a window appears after searches that found none", async () => {
    const { desktop } = windowDesktop((poll) => (poll < 3 ? exited(1) : ok("7\n")), { "7": ok("Terminal\n") });
    await desktop.start();
    const outcome = await desktop.waitForWindow("Terminal", { timeoutMs: 2000, intervalMs: 5 });
    expect(outcome.title).toBe("Terminal");
  });

  it("skips a window that closed between the search and reading its name", async () => {
    const { desktop } = windowDesktop(() => ok("7 8\n"), { "8": ok("Terminal\n") });
    await desktop.start();
    expect(await desktop.windowTitles()).toEqual(["Terminal"]);
  });

  it("fails at once when the search fails for another reason", async () => {
    const { desktop } = windowDesktop(() => exited(1, "Error: Can't open display: :99"));
    await desktop.start();
    const started = performance.now();
    const error = await rejection(desktop.waitForWindow("Terminal", { timeoutMs: 2000, intervalMs: 5 }));
    expect(error.message).toMatch(/'xdotool' in the sandbox desktop failed \(exit 1\)/u);
    expect(performance.now() - started).toBeLessThan(1500);
    const other = windowDesktop(() => exited(2));
    await other.desktop.start();
    expect((await rejection(other.desktop.windowTitles())).message).toMatch(/failed \(exit 2\)/u);
  });
});
