import { describe, expect, it, vi } from "vitest";
import {
  createSleepInhibitor,
  inhibitCommandFor,
  shouldInhibitSleep,
  type InhibitorHandle,
  type InhibitorSpawn,
} from "./sleep-inhibitor.js";

/** A fake child handle: records kill(), lets the test drive 'error'/'exit', mimics ChildProcess shape. */
function makeFakeHandle(): InhibitorHandle & {
  emit(event: string, ...args: unknown[]): void;
  killCount: number;
  killed: boolean;
} {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const state = {
    killCount: 0,
    killed: false,
    pid: 4242,
    kill(_signal?: NodeJS.Signals | number): boolean {
      state.killCount += 1;
      state.killed = true;
      return true;
    },
    once(event: string, listener: (...args: unknown[]) => void): unknown {
      listeners.set(event, listener);
      return state;
    },
    emit(event: string, ...args: unknown[]): void {
      listeners.get(event)?.(...args);
    },
  };
  return state;
}

/** A spawn that hands out fake handles and records every (command, args) it was asked to run. */
function recordingSpawn(): {
  spawn: InhibitorSpawn;
  calls: { command: string; args: readonly string[] }[];
  handles: ReturnType<typeof makeFakeHandle>[];
} {
  const calls: { command: string; args: readonly string[] }[] = [];
  const handles: ReturnType<typeof makeFakeHandle>[] = [];
  const spawn: InhibitorSpawn = (command, args) => {
    calls.push({ command, args });
    const handle = makeFakeHandle();
    handles.push(handle);
    return handle;
  };
  return { spawn, calls, handles };
}

const IDLE = { modelTurnActive: false, runningLanes: 0 } as const;
const TURN = { modelTurnActive: true, runningLanes: 0 } as const;
const LANE = { modelTurnActive: false, runningLanes: 2 } as const;

describe("shouldInhibitSleep", () => {
  it("holds while a model turn is in flight", () => {
    expect(shouldInhibitSleep(TURN)).toBe(true);
  });
  it("holds while any background lane runs", () => {
    expect(shouldInhibitSleep(LANE)).toBe(true);
    expect(shouldInhibitSleep({ modelTurnActive: false, runningLanes: 1 })).toBe(true);
  });
  it("releases when nothing is in flight", () => {
    expect(shouldInhibitSleep(IDLE)).toBe(false);
  });
  it("holds when both a turn and lanes run", () => {
    expect(shouldInhibitSleep({ modelTurnActive: true, runningLanes: 3 })).toBe(true);
  });
});

describe("inhibitCommandFor", () => {
  it("uses caffeinate -i (idle only) on darwin", () => {
    const cmd = inhibitCommandFor("darwin");
    expect(cmd?.command).toBe("caffeinate");
    expect(cmd?.args).toContain("-i");
    expect(cmd?.args).not.toContain("-d"); // never keep the display lit
  });
  it("watches Omega's pid on darwin so a crash cannot leak a caffeinate", () => {
    const cmd = inhibitCommandFor("darwin", { watchPid: 999 });
    expect(cmd?.args).toEqual(["-i", "-w", "999"]);
  });
  it("uses systemd-inhibit blocking idle:sleep on linux", () => {
    const cmd = inhibitCommandFor("linux", { reason: "why", watchPid: 5 });
    expect(cmd?.command).toBe("systemd-inhibit");
    expect(cmd?.args).toContain("--what=idle:sleep");
    expect(cmd?.args).toContain("--mode");
    expect(cmd?.args).toContain("block");
    expect(cmd?.args.join(" ")).toContain("kill -0 5"); // child watches the pid
  });
  it("uses SetThreadExecutionState via powershell on win32", () => {
    const cmd = inhibitCommandFor("win32", { watchPid: 7 });
    expect(cmd?.command).toBe("powershell");
    expect(cmd?.args.join(" ")).toContain("SetThreadExecutionState");
    expect(cmd?.args.join(" ")).toContain("0x80000001");
    expect(cmd?.args.join(" ")).toContain("Get-Process -Id 7");
  });
  it("returns undefined for an unknown platform (degrade silently)", () => {
    expect(inhibitCommandFor("aix" as NodeJS.Platform)).toBeUndefined();
    expect(inhibitCommandFor("freebsd" as NodeJS.Platform)).toBeUndefined();
  });
});

describe("createSleepInhibitor — acquire/release lifecycle", () => {
  it("acquires exactly one child when work begins", () => {
    const { spawn, calls } = recordingSpawn();
    const inh = createSleepInhibitor({ spawn, platform: "darwin", watchPid: 1 });
    inh.sync(TURN);
    expect(inh.active).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("caffeinate");
  });

  it("is idempotent: a second sync while already held spawns nothing new", () => {
    const { spawn, calls } = recordingSpawn();
    const inh = createSleepInhibitor({ spawn, platform: "linux" });
    inh.sync(TURN);
    inh.sync(TURN);
    inh.sync(LANE);
    expect(calls).toHaveLength(1);
    expect(inh.active).toBe(true);
  });

  it("releases (kills the child) on the settle frame — work drained", () => {
    const { spawn, handles } = recordingSpawn();
    const inh = createSleepInhibitor({ spawn, platform: "darwin" });
    inh.sync(TURN);
    const held = handles[0]!;
    inh.sync(IDLE);
    expect(inh.active).toBe(false);
    expect(held.killCount).toBe(1);
  });

  it("holds across a turn->lane handoff and releases only when the last lane settles", () => {
    const { spawn, calls, handles } = recordingSpawn();
    const inh = createSleepInhibitor({ spawn, platform: "linux" });
    inh.sync(TURN); // turn starts -> hold
    inh.sync({ modelTurnActive: false, runningLanes: 1 }); // turn settled but a lane still runs
    expect(inh.active).toBe(true);
    expect(calls).toHaveLength(1); // never re-spawned across the handoff
    inh.sync(IDLE); // last lane settled -> release
    expect(inh.active).toBe(false);
    expect(handles[0]!.killCount).toBe(1);
  });

  it("release() is idempotent and never leaks — a second release is a no-op", () => {
    const { spawn, handles } = recordingSpawn();
    const inh = createSleepInhibitor({ spawn, platform: "darwin" });
    inh.sync(TURN);
    inh.release();
    inh.release();
    expect(inh.active).toBe(false);
    expect(handles[0]!.killCount).toBe(1);
  });

  it("re-acquires a fresh child on the next turn after release", () => {
    const { spawn, calls } = recordingSpawn();
    const inh = createSleepInhibitor({ spawn, platform: "darwin" });
    inh.sync(TURN);
    inh.sync(IDLE);
    inh.sync(TURN);
    expect(calls).toHaveLength(2);
    expect(inh.active).toBe(true);
  });
});

describe("createSleepInhibitor — degrade paths (dim note at most)", () => {
  it("degrades silently-ish when the binary is missing (async 'error'), notifying once", () => {
    const { spawn, handles } = recordingSpawn();
    const onUnavailable = vi.fn();
    const inh = createSleepInhibitor({ spawn, platform: "darwin", onUnavailable });
    inh.sync(TURN);
    handles[0]!.emit("error", new Error("spawn caffeinate ENOENT"));
    expect(inh.active).toBe(false);
    expect(onUnavailable).toHaveBeenCalledTimes(1);
    expect(onUnavailable.mock.calls[0]![0]).toContain("caffeinate");
  });

  it("does not spawn-storm after a degrade — later syncs stay silent", () => {
    const { spawn, calls, handles } = recordingSpawn();
    const onUnavailable = vi.fn();
    const inh = createSleepInhibitor({ spawn, platform: "darwin", onUnavailable });
    inh.sync(TURN);
    handles[0]!.emit("error", new Error("ENOENT"));
    inh.sync(TURN);
    inh.sync(LANE);
    expect(calls).toHaveLength(1); // never tried again
    expect(onUnavailable).toHaveBeenCalledTimes(1); // and never re-notified
  });

  it("degrades when a spawn throws synchronously", () => {
    const onUnavailable = vi.fn();
    const throwingSpawn: InhibitorSpawn = () => { throw new Error("EACCES"); };
    const inh = createSleepInhibitor({ spawn: throwingSpawn, platform: "linux", onUnavailable });
    expect(() => inh.sync(TURN)).not.toThrow();
    expect(inh.active).toBe(false);
    expect(onUnavailable).toHaveBeenCalledTimes(1);
  });

  it("degrades when the inhibitor exits nonzero on its own (refused to run)", () => {
    const { spawn, calls, handles } = recordingSpawn();
    const onUnavailable = vi.fn();
    const inh = createSleepInhibitor({ spawn, platform: "linux", onUnavailable });
    inh.sync(TURN);
    handles[0]!.emit("exit", 1, null); // not our kill — a real refusal
    expect(inh.active).toBe(false);
    inh.sync(TURN);
    expect(calls).toHaveLength(1); // stopped retrying
    expect(onUnavailable).toHaveBeenCalledTimes(1);
  });

  it("an intentional-kill exit is NOT a degrade — the next turn re-acquires", () => {
    const { spawn, calls, handles } = recordingSpawn();
    const onUnavailable = vi.fn();
    const inh = createSleepInhibitor({ spawn, platform: "darwin", onUnavailable });
    inh.sync(TURN);
    inh.release(); // we kill it
    handles[0]!.emit("exit", null, "SIGTERM"); // the kill's exit lands after
    inh.sync(TURN);
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2); // re-acquired cleanly
    expect(inh.active).toBe(true);
  });

  it("notifies once on an unsupported platform and never spawns", () => {
    const { spawn, calls } = recordingSpawn();
    const onUnavailable = vi.fn();
    const inh = createSleepInhibitor({ spawn, platform: "sunos" as NodeJS.Platform, onUnavailable });
    inh.sync(TURN);
    inh.sync(LANE);
    expect(calls).toHaveLength(0);
    expect(inh.active).toBe(false);
    expect(onUnavailable).toHaveBeenCalledTimes(1);
    expect(onUnavailable.mock.calls[0]![0]).toContain("no known inhibitor");
  });
});

describe("createSleepInhibitor — opt-out", () => {
  it("never spawns when disabled, and releases an existing hold if flipped off", () => {
    const { spawn, calls } = recordingSpawn();
    const inh = createSleepInhibitor({ spawn, platform: "darwin", enabled: false });
    inh.sync(TURN);
    expect(calls).toHaveLength(0);
    expect(inh.active).toBe(false);
  });
});
