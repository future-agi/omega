import { describe, expect, it, vi } from "vitest";

import type { CommandOptions, CommandResult, CommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import type { InputSessionHandlers, InputSessionProcess, InputSessionSpawner } from "./input-session.js";

function fakeRunner() {
  const calls: (readonly string[])[] = [];
  const runner: CommandRunner = async (argv: readonly string[], _options: CommandOptions): Promise<CommandResult> => {
    calls.push(argv);
    return { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
  };
  return { runner, calls };
}

type Reply = { readonly code?: number; readonly stderr?: string; readonly die?: boolean; readonly hang?: boolean };

/** A stand-in session process: speaks the line protocol and records the decoded argument vectors it was asked to run. */
function standIn(
  script: (args: string[], index: number) => Reply = () => ({}),
  options: { readonly failToStart?: (spawn: number) => boolean; readonly manualReady?: (spawn: number) => boolean } = {}
) {
  const spawns: { argv: readonly string[]; killed: boolean; ran: string[][]; handlers: InputSessionHandlers; ready: () => void }[] = [];
  const spawner: InputSessionSpawner = (argv, handlers) => {
    const record = { argv, killed: false, ran: [] as string[][], handlers, ready: () => handlers.onLine("READY") };
    spawns.push(record);
    const failing = options.failToStart?.(spawns.length) === true;
    const manual = options.manualReady?.(spawns.length) === true;
    queueMicrotask(() => {
      if (failing) handlers.onExit({ code: 1, stderr: "no perl" });
      else if (!manual) handlers.onLine("READY");
    });
    const process: InputSessionProcess = {
      write(text) {
        if (record.killed) throw new Error("write after kill");
        const [seq, ...enc] = text.trimEnd().split(" ");
        const args = enc.map((part) => Buffer.from(part.slice(1), "hex").toString("utf8"));
        record.ran.push(args);
        const reply = script(args, record.ran.length - 1);
        if (reply.hang) return;
        queueMicrotask(() => {
          if (reply.die) { handlers.onExit({ code: 137, stderr: "" }); return; }
          handlers.onLine(`A ${seq} ${reply.code ?? 0} =${Buffer.from(reply.stderr ?? "").toString("hex")}`);
        });
      },
      kill() { record.killed = true; }
    };
    return process;
  };
  return { spawner, spawns };
}

async function started(extra: ConstructorParameters<typeof DockerDesktop>[0] = {}) {
  const { runner, calls } = fakeRunner();
  const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1, ...extra });
  await desktop.start();
  return { desktop, calls };
}

const execsOf = (calls: readonly (readonly string[])[]) => calls.filter((argv) => argv[1] === "exec" && argv.includes("/usr/bin/xdotool"));
/** The one pointer read by `docker exec` (never through the session): the point is unknown at boot. */
const POINTER_READ = ["docker", "exec", "d", "/usr/bin/xdotool", "getmouselocation", "--shell"];

describe("the persistent input session", () => {
  it("runs N actions through exactly one exec", async () => {
    const { spawner, spawns } = standIn();
    const { desktop, calls } = await started({ inputSession: spawner });
    for (let index = 0; index < 8; index += 1) await desktop.perform({ type: "move", x: index, y: index });
    await desktop.perform({ type: "type", text: "hello" });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.argv.slice(0, 4)).toEqual(["docker", "exec", "--interactive", "d"]);
    expect(spawns[0]!.ran).toHaveLength(9);
    expect(execsOf(calls)).toEqual([POINTER_READ]); // + the one pointer read: the point is unknown at boot
    expect(desktop.inputSessionStatus()).toMatchObject({ mode: "session", started: 1 });
    await desktop.stop();
  });

  it("runs the same argument vectors the per-action path runs", async () => {
    const actions = [
      { type: "click", x: 10, y: 20, button: "left", clicks: 2 },
      { type: "type", text: "-x; rm -rf /" },
      { type: "key", keys: "ctrl+a" },
      { type: "scroll", x: 5, y: 6, direction: "down", amount: 3 },
      { type: "drag", from: { x: 1, y: 2 }, to: { x: 30, y: 40 }, button: "left" },
      { type: "left_mouse_down", x: 7, y: 8 },
      { type: "left_mouse_up" },
      { type: "hold_key", key: "shift", duration: 0.01 },
      { type: "click", x: 3, y: 4, button: "right", clicks: 1, modifiers: ["ctrl"] }
    ] as const;
    const perAction = await started({ inputSession: false });
    const session = standIn();
    const viaSession = await started({ inputSession: session.spawner });
    for (const action of actions) {
      await perAction.desktop.perform(action);
      await viaSession.desktop.perform(action);
    }
    const expected = execsOf(perAction.calls).map((argv) => argv.slice(4));
    expect(expected.length).toBeGreaterThan(actions.length);
    // + the one pointer read: the point is unknown at boot; the session path sends it by docker exec, not through the session
    expect(expected[0]).toEqual(["getmouselocation", "--shell"]);
    expect(session.spawns[0]!.ran).toEqual(expected.slice(1));
    expect(execsOf(viaSession.calls)).toEqual([POINTER_READ]);
  });

  it("reports a failing action's error and runs the next action", async () => {
    const { spawner } = standIn((args) => (args[1] === "--sync" && args[2] === "1" ? { code: 1, stderr: "XGetInputFocus failed" } : {}));
    const { desktop } = await started({ inputSession: spawner });
    await expect(desktop.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow(/xdotool mousemove.*failed \(exit 1\).*XGetInputFocus failed/);
    await expect(desktop.perform({ type: "move", x: 2, y: 2 })).resolves.toBeUndefined();
  });

  it("restarts once after a session died during an action, and the next action uses the new session", async () => {
    const { spawner, spawns } = standIn((_args, index) => (index === 1 ? { die: true } : {}));
    const { desktop } = await started({ inputSession: spawner });
    await desktop.perform({ type: "move", x: 1, y: 1 });
    await expect(desktop.perform({ type: "move", x: 2, y: 2 })).rejects.toThrow(/input session/); // died mid-action: the action may have run
    await desktop.perform({ type: "move", x: 3, y: 3 });
    expect(spawns).toHaveLength(2);
    expect(spawns[0]!.killed).toBe(true);
    expect(spawns[1]!.ran).toEqual([["mousemove", "--sync", "3", "3"]]);
    expect(desktop.inputSessionStatus().mode).toBe("session");
  });

  it("falls back to one exec per action after the restart also fails, and records why", async () => {
    const { spawner, spawns } = standIn(() => ({}), { failToStart: () => true });
    const { desktop, calls } = await started({ inputSession: spawner });
    await desktop.perform({ type: "move", x: 4, y: 5 });
    await desktop.perform({ type: "move", x: 6, y: 7 });
    expect(spawns).toHaveLength(2); // the first attempt and one restart, never a third
    expect(execsOf(calls).map((argv) => argv.slice(4))).toEqual([["getmouselocation", "--shell"], ["mousemove", "--sync", "4", "5"], ["mousemove", "--sync", "6", "7"]]); // + the one pointer read at boot
    const status = desktop.inputSessionStatus();
    expect(status.mode).toBe("per-action");
    expect(status.fallbackReason).toMatch(/failed twice.*no perl/);
  });

  it("stop ends the session and rejects the action in flight; the dead session receives nothing more", async () => {
    const { spawner, spawns } = standIn((_args, index) => (index === 1 ? { hang: true } : {}));
    const { desktop } = await started({ inputSession: spawner });
    await desktop.perform({ type: "move", x: 1, y: 1 });
    const stuck = desktop.perform({ type: "move", x: 2, y: 2 });
    stuck.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await desktop.stop();
    await expect(stuck).rejects.toThrow();
    expect(spawns[0]!.killed).toBe(true);
    expect(spawns[0]!.ran).toHaveLength(2); // nothing more reaches the dead session
    await expect(desktop.perform({ type: "move", x: 9, y: 9 })).rejects.toThrow();
    expect(spawns[0]!.ran).toHaveLength(2);
    expect(spawns).toHaveLength(1);
  });

  it("restarts once when a session died while idle, without failing any action", async () => {
    const { spawner, spawns } = standIn();
    const { desktop } = await started({ inputSession: spawner });
    await desktop.perform({ type: "move", x: 1, y: 1 });
    spawns[0]!.handlers.onExit({ code: 137, stderr: "" });
    await desktop.perform({ type: "move", x: 2, y: 2 });
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.ran).toEqual([["mousemove", "--sync", "2", "2"]]);
    expect(desktop.inputSessionStatus().mode).toBe("session");
  });
});

describe("the persistent input session: stop and start races", () => {
  it("a stop then start while an action waits for READY rejects that action and leaves the new container's session untouched", async () => {
    const { spawner, spawns } = standIn(() => ({}), { manualReady: (spawn) => spawn === 1 });
    const { desktop } = await started({ inputSession: spawner });
    const stale = desktop.perform({ type: "move", x: 1, y: 1 });
    stale.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await desktop.stop();
    await desktop.start();
    await expect(stale).rejects.toThrow(/removed|stopping/);
    expect(spawns).toHaveLength(1); // the stale action started no second session
    await desktop.perform({ type: "move", x: 9, y: 9 });
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.killed).toBe(false);
    expect(spawns[1]!.ran).toEqual([["mousemove", "--sync", "9", "9"]]);
    expect(spawns[0]!.ran).toEqual([]);
  });

  it("an action admitted by one container is rejected when READY arrives after another container replaced it (white-box: the Stop drain makes this window unreachable through stop() and start())", async () => {
    const { spawner, spawns } = standIn(() => ({}), { manualReady: (spawn) => spawn === 1 });
    const { desktop } = await started({ inputSession: spawner });
    const stale = desktop.perform({ type: "move", x: 1, y: 1 });
    stale.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    (desktop as unknown as { instance: number }).instance += 1; // another container now holds the name
    spawns[0]!.ready();
    await expect(stale).rejects.toThrow(/removed/);
    expect(spawns[0]!.ran).toEqual([]);
    expect(spawns[0]!.killed).toBe(false); // the stale action did not close what is not its own
  });

  it("a stop that lands before READY rejects the action, spawns no second session and does not turn the fallback on", async () => {
    const { spawner, spawns } = standIn(() => ({}), { manualReady: () => true });
    const { desktop, calls } = await started({ inputSession: spawner });
    const pending = desktop.perform({ type: "move", x: 1, y: 1 });
    pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await desktop.stop();
    await expect(pending).rejects.toThrow(/removed|stopping|closed/);
    expect(spawns).toHaveLength(1);
    expect(desktop.inputSessionStatus()).toEqual({ mode: "session", started: 1 });
    expect(execsOf(calls)).toEqual([POINTER_READ]); // + the one pointer read: the point is unknown at boot
  });
});

describe("the persistent input session: deterministic errors and the fallback latch", () => {
  it("an action with a NUL argument is rejected without touching the session, and the next action uses the same session", async () => {
    const { spawner, spawns } = standIn();
    const { desktop, calls } = await started({ inputSession: spawner });
    await desktop.perform({ type: "move", x: 1, y: 1 });
    await expect(desktop.perform({ type: "type", text: "a\0b" })).rejects.toThrow();
    await desktop.perform({ type: "move", x: 2, y: 2 });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.killed).toBe(false);
    expect(spawns[0]!.ran.map((args) => args[0])).toEqual(["mousemove", "mousemove"]);
    expect(desktop.inputSessionStatus()).toEqual({ mode: "session", started: 1 });
    expect(execsOf(calls)).toEqual([POINTER_READ]); // + the one pointer read: the point is unknown at boot
  });

  it("a second command while one is in flight is refused without closing the session or the command in flight", async () => {
    const { spawner, spawns } = standIn((_args, index) => (index === 0 ? { hang: true } : {}));
    const { InputSession } = await import("./input-session.js");
    const session = new InputSession(["docker"], spawner);
    await session.whenReady();
    const first = session.run(["mousemove", "--sync", "1", "1"], 5_000);
    await expect(session.run(["mousemove", "--sync", "2", "2"], 5_000)).rejects.toThrow(/in flight/);
    expect(session.alive).toBe(true);
    expect(spawns[0]!.killed).toBe(false);
    const sequence = spawns[0]!.ran.length;
    spawns[0]!.handlers.onLine(`A ${sequence} 0 =`);
    await expect(first).resolves.toMatchObject({ code: 0, timedOut: false });
    session.close();
  });

  it("a fresh container starts on the session again after the fallback latched on the previous one", async () => {
    const { spawner, spawns } = standIn(() => ({}), { failToStart: (spawn) => spawn <= 2 });
    const { desktop, calls } = await started({ inputSession: spawner });
    await desktop.perform({ type: "move", x: 1, y: 1 });
    expect(desktop.inputSessionStatus().mode).toBe("per-action");
    await desktop.stop();
    await desktop.start();
    expect(desktop.inputSessionStatus()).toMatchObject({ mode: "session" });
    expect(desktop.inputSessionStatus().fallbackReason).toBeUndefined();
    await desktop.perform({ type: "move", x: 3, y: 3 });
    expect(spawns).toHaveLength(3);
    expect(spawns[2]!.ran).toEqual([["mousemove", "--sync", "3", "3"]]);
    // the first action, before the latch, and the one pointer read on each container: the point is unknown at boot
    expect(execsOf(calls)).toEqual([POINTER_READ, ["docker", "exec", "d", "/usr/bin/xdotool", "mousemove", "--sync", "1", "1"], POINTER_READ]);
  });
});

describe("the persistent input session: the xdotool program and the ready deadline", () => {
  it("runs the image's absolute xdotool in the reader and in the per-action exec", async () => {
    const { INPUT_SESSION_READER, XDOTOOL_PATH } = (await import("./input-session.js")) as { INPUT_SESSION_READER: string; XDOTOOL_PATH?: string };
    expect(XDOTOOL_PATH).toBe("/usr/bin/xdotool");
    expect(INPUT_SESSION_READER).toContain('exec { "/usr/bin/xdotool" }');
    const { desktop, calls } = await started({ inputSession: false });
    await desktop.perform({ type: "move", x: 1, y: 2 });
    expect(calls.at(-1)).toEqual(["docker", "exec", "d", "/usr/bin/xdotool", "mousemove", "--sync", "1", "2"]);
  });

  it("a session that never prints READY reaches the timeout cleanup at commandTimeoutMs", async () => {
    const { spawner } = standIn(() => ({}), { manualReady: () => true });
    const { desktop, calls } = await started({ inputSession: spawner, commandTimeoutMs: 1_000 });
    vi.useFakeTimers();
    try {
      let outcome: unknown;
      const pending = desktop.perform({ type: "move", x: 1, y: 1 }).then(() => "resolved", (error: Error) => { outcome = error; return "rejected"; });
      await vi.advanceTimersByTimeAsync(1_050);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/timed out/);
      expect(await pending).toBe("rejected");
      expect(calls.some((argv) => argv[1] === "rm" && argv.includes("--force"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the persistent input session follows the per-action timeout and unconfirmed rules", () => {
  it("a command that hangs past commandTimeoutMs removes the container and says not to replay", async () => {
    const { spawner } = standIn((_args, index) => (index === 0 ? { hang: true } : {}));
    const { desktop, calls } = await started({ inputSession: spawner, commandTimeoutMs: 40 });
    await expect(desktop.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow(/timed out; the container is removed.*do not replay/);
    expect(calls.some((argv) => argv[1] === "rm" && argv.includes("--force"))).toBe(true);
    expect(desktop.isRunning()).toBe(false);
  });

  it("a type command whose session died blocks later input until stop, but a lost move does not", async () => {
    const lostMove = standIn((args) => (args[2] === "1" ? { die: true } : {}));
    const moved = await started({ inputSession: lostMove.spawner });
    await expect(moved.desktop.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow(/input session/);
    await expect(moved.desktop.perform({ type: "move", x: 2, y: 2 })).resolves.toBeUndefined();

    const lostType = standIn((args) => (args[0] === "type" ? { die: true } : {}));
    const typed = await started({ inputSession: lostType.spawner });
    await expect(typed.desktop.perform({ type: "type", text: "hi" })).rejects.toThrow(/input session/);
    await expect(typed.desktop.perform({ type: "move", x: 2, y: 2 })).rejects.toThrow(/input stays blocked/);
    await typed.desktop.stop();
    await typed.desktop.start();
    await expect(typed.desktop.perform({ type: "move", x: 3, y: 3 })).resolves.toBeUndefined();
  });

  it("a nonzero exit of a type command blocks later input; that of a move does not", async () => {
    const failing = standIn((args) => (args[0] === "type" || args[2] === "1" ? { code: 1, stderr: "failed" } : {}));
    const moved = await started({ inputSession: failing.spawner });
    await expect(moved.desktop.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow(/failed \(exit 1\)/);
    await expect(moved.desktop.perform({ type: "move", x: 2, y: 2 })).resolves.toBeUndefined();
    await expect(moved.desktop.perform({ type: "type", text: "x" })).rejects.toThrow(/failed \(exit 1\)/);
    await expect(moved.desktop.perform({ type: "move", x: 3, y: 3 })).rejects.toThrow(/input stays blocked/);
  });
});
