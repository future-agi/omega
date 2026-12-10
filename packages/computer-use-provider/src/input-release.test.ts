import { afterEach, describe, expect, it, vi } from "vitest";
import { DockerDesktop } from "./docker-desktop.js";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";

// Observe the xdotool operations the real adapters actually dispatch. A fault can happen
// *after* a press takes effect but before its command returns (or reaches a chained up).
async function fixture(backend: "docker" | "sandbox", failAfter?: string) {
  const events: string[] = [];
  const run = (argv: readonly string[]) => {
    if (argv[0] !== "xdotool" && argv[0] !== "/usr/bin/xdotool") throw new Error("unexpected program in input fixture");
    if (argv[1] === "getdisplaygeometry") return new TextEncoder().encode("640 480\n");
    for (const [i, op] of argv.entries()) {
      let event: string;
      if (op === "keydown" || op === "keyup" || op === "mousedown" || op === "mouseup") {
        const operand = argv[i + (argv[i + 1] === "--" ? 2 : 1)];
        event = `${op} ${operand}`;
      } else if (op === "click") event = op;
      else continue;
      events.push(event);
      if (event === failAfter) throw new Error("simulated executor failure after input");
    }
    return new Uint8Array();
  };
  const desktop = backend === "docker"
    ? new DockerDesktop({ name: "input-release", runner: async argv => {
        const stdout = argv[1] === "run" || argv[3] === "test" ? new Uint8Array() : run(argv.slice(3));
        return { code: 0, stdout, stderr: "", timedOut: false };
      } })
    : new SandboxComputerDesktop({ exec: async (cmd, args) => ({ exitCode: 0, stdout: run([cmd, ...args]), stderr: "" }) });
  await desktop.start();
  return { desktop, events };
}

const hold = { type: "hold_key", key: "Return", duration: 0.25 } as const;
const press = { type: "left_mouse_down" } as const;

describe.each(["docker", "sandbox"] as const)("%s action-scoped input release (fake executor)", backend => {
  afterEach(() => { vi.useRealTimers(); });

  it("holds a key for the requested seconds and releases it before returning", async () => {
    const { desktop, events } = await fixture(backend);
    vi.useFakeTimers();
    const outcome = desktop.perform(hold).then(() => "ok", () => "error");
    await vi.advanceTimersByTimeAsync(249);
    expect(events).toEqual(["keydown Return"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe("ok");
    expect(events).toEqual(["keydown Return", "keyup Return"]);
  });

  it("releases an unmatched left_mouse_down without waiting for another action or stop", async () => {
    const { desktop, events } = await fixture(backend);
    await desktop.perform(press);
    expect(events).toEqual(["mousedown 1", "mouseup 1"]);
  });

  it("dispatches a standalone left_mouse_up to the display", async () => {
    const { desktop, events } = await fixture(backend);
    await desktop.perform({ type: "left_mouse_up" });
    expect(events).toEqual(["mouseup 1"]);
  });

  it.each([
    [hold, "keydown Return", "keyup Return"],
    [press, "mousedown 1", "mouseup 1"]
  ] as const)("cleans up a possibly applied %j when the press command throws", async (action, down, up) => {
    const { desktop, events } = await fixture(backend, down);
    await expect(desktop.perform(action)).rejects.toThrow();
    expect(events).toEqual([down, up]);
  });

  it("releases a held key on abort without waiting out the remaining duration", async () => {
    const { desktop, events } = await fixture(backend);
    vi.useFakeTimers();
    const abort = new AbortController();
    let outcome = "pending";
    void desktop.perform({ ...hold, duration: 10 }, { signal: abort.signal }).then(
      () => { outcome = "ok"; }, () => { outcome = "error"; }
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(["keydown Return"]);
    expect(outcome).toBe("pending");
    abort.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["keydown Return", "keyup Return"]);
    expect(outcome).toBe("error");
  });

  it.each([
    { type: "click", x: 2, y: 3, clicks: 3, button: "left", modifiers: ["shift"] },
    { type: "scroll", x: 2, y: 3, direction: "up", amount: 2, modifiers: ["shift"] }
  ] as const)("holds the modifier across $type and releases it even on failure", async action => {
    for (const failAfter of [undefined, "click"]) {
      const { desktop, events } = await fixture(backend, failAfter);
      const perform = desktop.perform(action);
      if (failAfter !== undefined) await expect(perform).rejects.toThrow();
      else await perform;
      expect(events).toEqual(["keydown shift", "click", "keyup shift"]);
    }
  });
});
