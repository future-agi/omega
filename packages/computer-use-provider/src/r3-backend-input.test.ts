import { describe, expect, it, vi } from "vitest";
import { ComputerActionError } from "./actions.js";
import { DockerDesktop } from "./docker-desktop.js";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";
import { isAppLookup } from "./test-desktop.test-support.js";

// A stateful fake display behind each real adapter. A command's presses and releases take effect
// before its acknowledgement, which a test can defer, fail (nonzero exit) or reject (throw).
type Outcome = "ok" | "exit" | "throw";
interface Step { readonly result?: Outcome; readonly apply?: "all" | "none" | "downs"; readonly ack?: Promise<void> }
type Script = (args: readonly string[]) => Step | undefined;
type Backend = "docker" | "sandbox";
const BACKENDS = ["docker", "sandbox"] as const;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function display(script: Script = () => undefined) {
  const log: string[] = [];
  const held = new Set<string>();
  async function xdotool(args: readonly string[]): Promise<Outcome> {
    log.push(args.join(" "));
    const step = script(args) ?? {};
    const mode = step.apply ?? "all";
    for (const [i, op] of args.entries()) {
      if (mode === "none" || !["keydown", "keyup", "mousedown", "mouseup"].includes(op)) continue;
      const operand = args[i + (args[i + 1] === "--" ? 2 : 1)]!;
      const id = `${op.startsWith("key") ? "key" : "button"} ${operand}`;
      if (op.endsWith("down")) held.add(id);
      else if (mode === "all") held.delete(id);
    }
    await step.ack;
    return step.result ?? "ok";
  }
  return { log, held, xdotool, reads: 0 };
}

const empty = new Uint8Array();

async function desktopFor(backend: Backend, fake: ReturnType<typeof display>) {
  const desktop = backend === "docker"
    ? new DockerDesktop({ name: "r3-backend", readyPollMs: 1, runner: async argv => {
        const ok = { code: 0, stdout: empty, stderr: "", timedOut: false };
        if (argv[1] !== "exec") {
          if (argv[1] === "rm") fake.log.push("docker rm");
          return ok;
        }
        const rest = argv.slice(argv.indexOf("r3-backend") + 1);
        if (rest[0] === "test" || isAppLookup(rest)) return ok;
        if (rest[0] !== "/usr/bin/xdotool") {
          fake.log.push(rest[0] === "sh" ? "sh" : rest[0]!);
          // The viewer's first command stores its password and prints the private directory; the later `sh` commands (the port probe) fail.
          if (rest.includes("omega-vnc-passwd")) return { ...ok, stdout: new TextEncoder().encode("/tmp/omega-vnc.Fake\n") };
          return { ...ok, code: rest[0] === "sh" ? 1 : 0 };
        }
        // The Docker desktop reads the pointer by `docker exec` at its first pointer action after a start: counted here, and logged by the stand-in.
        if (rest[1] === "getmouselocation") fake.reads += 1;
        const outcome = await fake.xdotool(rest.slice(1));
        if (outcome === "throw") throw new Error("lost docker exec acknowledgement");
        return { ...ok, code: outcome === "exit" ? 1 : 0 };
      } })
    : new SandboxComputerDesktop({ exec: async (command, args) => {
        if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800"), stderr: "" };
        if (command !== "xdotool") throw new Error(`unexpected sandbox command ${command}`);
        // The sandbox desktop reads the pointer at its first pointer action after a start (it attaches to a display it did not start).
        // The read is no input: it is counted and logged once, as the Docker desktop's read is, presses nothing, and answers nothing it
        // can parse, so moves keep `--sync`.
        if (args[0] === "getmouselocation") { fake.reads += 1; fake.log.push(args.join(" ")); return { exitCode: 0, stdout: empty, stderr: "" }; }
        const outcome = await fake.xdotool(args);
        if (outcome === "throw") throw new Error("lost sandbox acknowledgement");
        return { exitCode: outcome === "exit" ? 1 : 0, stdout: empty, stderr: "" };
      } });
  await desktop.start();
  return desktop;
}

function track(pending: Promise<unknown>) {
  const state = { outcome: "pending" as "pending" | "ok" | "error", error: undefined as unknown };
  void pending.then(() => { state.outcome = "ok"; }, (error: unknown) => { state.outcome = "error"; state.error = error; });
  return state;
}

const flush = () => new Promise<void>(done => setImmediate(done));
const until = (check: () => void) => vi.waitFor(check, { interval: 1, timeout: 1000 });
const TAP = "key --clearmodifiers --delay 40 -- s";
// The one pointer read: the pointer's point is unknown at boot, so the first pointer action reads it.
const READ = "getmouselocation --shell";

describe.each(BACKENDS)("%s: one input scope at a time (#3572 P1, #3574 P1 isolation)", backend => {
  it("stages a competing tap during a hold with deferred release: no tap before confirmation, exactly one after", async () => {
    const release = deferred();
    const fake = display(args => (args[0] === "keyup" ? { ack: release.promise } : undefined));
    const desktop = await desktopFor(backend, fake);
    const hold = track(desktop.perform({ type: "hold_key", key: "ctrl", duration: 0.02 }));
    await until(() => expect(fake.log).toEqual(["keydown -- ctrl"]));
    const tap = track(desktop.perform({ type: "key", keys: "s" }));
    await until(() => expect(fake.log).toEqual(["keydown -- ctrl", "keyup -- ctrl"]));
    await flush();
    expect(fake.log).not.toContain(TAP);
    expect([hold.outcome, tap.outcome]).toEqual(["pending", "pending"]);
    release.resolve();
    await until(() => expect(tap.outcome).toBe("ok"));
    expect(hold.outcome).toBe("ok");
    expect(fake.log).toEqual(["keydown -- ctrl", "keyup -- ctrl", TAP]);
    expect(fake.held.size).toBe(0);
  });

  it("does not admit a competing click under a held mouse button or modifier", async () => {
    const release = deferred();
    const fake = display(args => (args[0] === "keyup" ? { ack: release.promise } : undefined));
    const desktop = await desktopFor(backend, fake);
    const modified = track(desktop.perform({ type: "click", x: 4, y: 5, button: "left", clicks: 1, modifiers: ["shift"] }));
    await until(() => expect(fake.log.at(-1)).toBe("keyup -- shift"));
    const click = track(desktop.perform({ type: "click", x: 8, y: 9, button: "left", clicks: 1 }));
    await flush();
    expect(fake.log).toHaveLength(4); // + the one pointer read: the point is unknown at boot
    release.resolve();
    await until(() => expect(click.outcome).toBe("ok"));
    expect(modified.outcome).toBe("ok");
    expect(fake.log.slice(4)).toEqual(["mousemove --sync 8 9 click --repeat 1 --delay 80 1"]);
  });

  it("stop closes admission, aborts and drains the active hold before it returns", async () => {
    const release = deferred();
    const fake = display(args => (args[0] === "keyup" ? { ack: release.promise } : undefined));
    const desktop = await desktopFor(backend, fake);
    const hold = track(desktop.perform({ type: "hold_key", key: "ctrl", duration: 10 }));
    await until(() => expect(fake.log).toEqual(["keydown -- ctrl"]));
    const queued = track(desktop.perform({ type: "key", keys: "s" }));
    const stopping = track(desktop.stop());
    await until(() => expect(fake.log).toEqual(["keydown -- ctrl", "keyup -- ctrl"]));
    await flush();
    // The keyup is dispatched but not acknowledged: stop() has neither removed the container nor detached.
    expect(stopping.outcome).toBe("pending");
    expect(fake.log).not.toContain("docker rm");
    expect(desktop.isRunning()).toBe(true);
    // A perform issued while stop() drains is refused at once, with nothing dispatched.
    const during = track(desktop.perform({ type: "key", keys: "s" }));
    await flush();
    expect(during.outcome).toBe("error");
    expect(String(during.error)).toMatch(/stopping/);
    expect(fake.log).toEqual(["keydown -- ctrl", "keyup -- ctrl"]);
    expect([hold.outcome, queued.outcome]).toEqual(["pending", "pending"]);
    release.resolve();
    await until(() => expect(stopping.outcome).toBe("ok"));
    expect(desktop.isRunning()).toBe(false);
    expect(fake.held.size).toBe(0);
    expect(fake.log).toEqual(backend === "docker" ? ["keydown -- ctrl", "keyup -- ctrl", "docker rm"] : ["keydown -- ctrl", "keyup -- ctrl"]);
    await until(() => expect([hold.outcome, queued.outcome]).toEqual(["error", "error"]));
    await expect(desktop.perform({ type: "key", keys: "s" })).rejects.toThrow(/not running/);
    expect(fake.log).not.toContain(TAP);
  });

  it("a restarted desktop receives only its own input, never an old scope's release", async () => {
    const fake = display(args => (args[0] === "keyup" ? { result: "exit", apply: "none" } : undefined));
    const desktop = await desktopFor(backend, fake);
    const hold = track(desktop.perform({ type: "hold_key", key: "ctrl", duration: 10 }));
    await until(() => expect(fake.log).toEqual(["keydown -- ctrl"]));
    // Docker confirms removal; a sandbox cannot confirm the release, so its stop() must reject.
    expect(await desktop.stop().then(() => "ok", () => "error")).toBe(backend === "docker" ? "ok" : "error");
    await until(() => expect(hold.outcome).toBe("error"));
    if (backend === "docker") {
      // The release was attempted in the container that took the press, before removal.
      expect(fake.log).toEqual(["keydown -- ctrl", "keyup -- ctrl", "keyup -- ctrl", "docker rm"]);
      await desktop.start();
      const before = fake.log.length;
      await desktop.perform({ type: "key", keys: "s" });
      expect(fake.log.slice(before)).toEqual([TAP]);
    } else {
      // Detach cannot confirm the release: the sandbox stays attached and input stays blocked.
      expect(desktop.isRunning()).toBe(true);
      const before = fake.log.length;
      await expect(desktop.perform({ type: "key", keys: "s" })).rejects.toThrow(/further input is blocked/);
      expect(fake.log.slice(before)).toEqual(["keyup -- ctrl"]);
    }
  });
});

describe("docker viewer handoff (#3572 P1)", () => {
  it("does not start the viewer until a held modifier's release is confirmed", async () => {
    const release = deferred();
    const fake = display(args => (args[0] === "keyup" ? { ack: release.promise } : undefined));
    const desktop = await desktopFor("docker", fake) as DockerDesktop;
    const hold = track(desktop.perform({ type: "hold_key", key: "ctrl", duration: 0 }));
    await until(() => expect(fake.log).toEqual(["keydown -- ctrl", "keyup -- ctrl"]));
    const viewer = desktop.openViewer().catch((error: unknown) => error);
    await flush();
    expect(fake.log).not.toContain("x11vnc");
    release.resolve();
    expect(await viewer).toBeInstanceOf(Error); // the fake's VNC port probe fails
    expect(hold.outcome).toBe("ok");
    expect(fake.log).toEqual(["keydown -- ctrl", "keyup -- ctrl", "sh", "x11vnc", "sh", "sh"]);
  });
});

describe.each(BACKENDS)("%s: drag release guard (#3572 P2)", backend => {
  it.each(["exit", "throw"] as const)("releases the drag button when the chained command fails after pressing (%s)", async result => {
    const fake = display(args => (args.includes("mousedown") && args[0] === "mousemove" ? { result, apply: "downs" } : undefined));
    const desktop = await desktopFor(backend, fake);
    await expect(desktop.perform({ type: "drag", from: { x: 1, y: 2 }, to: { x: 5, y: 6 }, button: "right" })).rejects.toThrow();
    expect(fake.log).toEqual([
      READ, // the point is unknown at boot
      "mousemove --sync 1 2 mousedown 3 sleep 0.05 mousemove --sync 3 4 sleep 0.05 mousemove --sync 5 6 sleep 0.05 mouseup 3",
      "mouseup 3"
    ]);
    expect(fake.held.size).toBe(0);
  });
});

describe("sandbox: ambiguous press termination (#3572 P2)", () => {
  it.each([
    [{ type: "hold_key", key: "Return", duration: 0 }, "keydown"],
    [{ type: "left_mouse_down" }, "mousedown"],
    [{ type: "drag", from: { x: 1, y: 2 }, to: { x: 5, y: 6 }, button: "left" }, "mousemove"]
  ] as const)("keeps input blocked after a rejected %j press even once its release is acknowledged", async (action, op) => {
    const fake = display(args => (args[0] === op ? { result: "throw" } : undefined));
    const desktop = await desktopFor("sandbox", fake);
    await expect(desktop.perform(action)).rejects.toThrow();
    expect(fake.held.size).toBe(0);
    const before = fake.log.length;
    for (const next of [{ type: "key", keys: "a" }, { type: "click", x: 1, y: 1, button: "left", clicks: 1 }] as const) {
      await expect(desktop.perform(next)).rejects.toThrow(/without confirmed termination/);
    }
    expect(fake.log.length).toBe(before);
  });

  it("a press that terminated with a nonzero exit is released and does not block input", async () => {
    const fake = display(args => (args[0] === "mousedown" ? { result: "exit" } : undefined));
    const desktop = await desktopFor("sandbox", fake);
    await expect(desktop.perform({ type: "left_mouse_down" })).rejects.toThrow(/exit 1/);
    await desktop.perform({ type: "key", keys: "s" });
    expect(fake.log).toEqual(["mousedown 1", "mouseup 1", TAP]);
  });
});

describe.each(BACKENDS)("%s: wait is validated before it reaches the timer (#3572 P3)", backend => {
  it.each([-5, 1.5, 10_001, Number.NaN])("refuses ms %s", async ms => {
    const desktop = await desktopFor(backend, display());
    const outcome = await Promise.race([
      desktop.perform({ type: "wait", ms }).then(() => "resolved", (error: unknown) => error),
      new Promise(done => setTimeout(() => done("pending"), 50))
    ]);
    expect(outcome).toBeInstanceOf(ComputerActionError);
  });
});

describe.each(BACKENDS)("%s: release acknowledgement bounds the action (#3574 P1, #3573 P1)", backend => {
  it.each([
    [{ type: "hold_key", key: "Return", duration: 10 }, "keydown -- Return", "keyup -- Return"],
    [{ type: "left_mouse_down", x: 3, y: 4 }, "mousedown 1", "mouseup 1"]
  ] as const)("abort while %j's press is in flight still releases, and settles only after release is confirmed", async (action, down, up) => {
    const downAck = deferred();
    const upAck = deferred();
    const fake = display(args => {
      const line = args.join(" ");
      return line === down ? { ack: downAck.promise } : line === up ? { ack: upAck.promise } : undefined;
    });
    const desktop = await desktopFor(backend, fake);
    const abort = new AbortController();
    const outcome = track(desktop.perform(action, { signal: abort.signal }));
    await until(() => expect(fake.log.at(-1)).toBe(down));
    abort.abort();
    await flush();
    expect(outcome.outcome).toBe("pending");
    // No release overtakes the press still in flight: the down stays last until it is acknowledged.
    expect(fake.log.at(-1)).toBe(down);
    expect(fake.log).not.toContain(up);
    downAck.resolve();
    await until(() => expect(fake.log.at(-1)).toBe(up));
    await flush();
    expect(outcome.outcome).toBe("pending");
    upAck.resolve();
    await until(() => expect(outcome.outcome).toBe("error"));
    expect(fake.log.filter(line => line === up)).toHaveLength(1);
    expect(fake.held.size).toBe(0);
  });

  it.each([
    ["normal", { type: "hold_key", key: "Return", duration: 0 }, undefined, "ok"],
    ["throwing", { type: "click", x: 2, y: 3, button: "left", clicks: 1, modifiers: ["shift"] }, "click", "error"]
  ] as const)("a %s action does not settle before its release is confirmed", async (_name, action, failOn, expected) => {
    const upAck = deferred();
    const fake = display(args => {
      if (args[0] === "keyup") return { ack: upAck.promise };
      return failOn !== undefined && args.includes(failOn) ? { result: "exit" } : undefined;
    });
    const desktop = await desktopFor(backend, fake);
    const outcome = track(desktop.perform(action));
    await until(() => expect(fake.log.at(-1)).toMatch(/^keyup/));
    await flush();
    expect(outcome.outcome).toBe("pending");
    upAck.resolve();
    await until(() => expect(outcome.outcome).toBe(expected));
    expect(fake.held.size).toBe(0);
  });
});

describe.each(BACKENDS)("%s: unconfirmed release recovery delta (#3574 P1, #3573 P1)", backend => {
  const presses = [
    ["key", { type: "hold_key", key: "Return", duration: 0 }, "keydown -- Return", "keyup -- Return"],
    ["pointer", { type: "left_mouse_down" }, "mousedown 1", "mouseup 1"]
  ] as const;
  const challenges = [
    ["key", { type: "key", keys: "a" }, ["key --clearmodifiers --delay 40 -- a"]],
    // + the one pointer read before a pointer challenge: the point is unknown at boot
    ["pointer", { type: "click", x: 5, y: 6, button: "left", clicks: 1 }, [READ, "mousemove --sync 5 6 click --repeat 1 --delay 80 1"]]
  ] as const;
  for (const [pressKind, press, down, up] of presses) {
    for (const failure of ["exit", "throw"] as const) {
      for (const [challengeKind, challenge, dispatched] of challenges) {
        it(`${pressKind} release fails (${failure}); a ${challengeKind} input is refused, then released exactly once before it runs`, async () => {
          let unavailable = true;
          const fake = display(args => (unavailable && args.join(" ") === up ? { result: failure, apply: "none" } : undefined));
          const desktop = await desktopFor(backend, fake);
          await expect(desktop.perform(press)).rejects.toThrow("release is unconfirmed");
          expect(fake.log).toEqual([down, up, up]);
          await expect(desktop.perform(challenge)).rejects.toThrow("further input is blocked");
          expect(fake.log.slice(3)).toEqual([up]);
          expect([...fake.held]).toEqual([pressKind === "key" ? "key Return" : "button 1"]);
          unavailable = false;
          await desktop.perform(challenge);
          expect(fake.log.slice(4)).toEqual([up, ...dispatched]);
          expect(fake.held.size).toBe(0);
        });
      }
    }
  }
});

describe.each(BACKENDS)("%s: pointer operands and ordering (#3574 P2)", backend => {
  it("presses every modifier in order around the exact triple click and releases in reverse", async () => {
    const fake = display();
    const desktop = await desktopFor(backend, fake);
    await desktop.perform({ type: "click", x: 7, y: 9, button: "left", clicks: 3, modifiers: ["shift", "ctrl"] });
    expect(fake.log).toEqual([
      "keydown -- shift", "keydown -- ctrl", READ, "mousemove --sync 7 9 click --repeat 3 --delay 80 1", "keyup -- ctrl", "keyup -- shift"
    ]);
    expect(fake.held.size).toBe(0);
    expect(fake.reads).toBe(1);
  });

  it("scrolls the requested wheel direction and count at the requested point under the modifier", async () => {
    const fake = display();
    const desktop = await desktopFor(backend, fake);
    await desktop.perform({ type: "scroll", x: 11, y: 12, direction: "down", amount: 4, modifiers: ["alt"] });
    await desktop.perform({ type: "scroll", x: 13, y: 14, direction: "left", amount: 1, modifiers: ["super"] });
    expect(fake.log).toEqual([
      "keydown -- alt", READ, "mousemove --sync 11 12 click --repeat 4 --delay 40 5", "keyup -- alt",
      "keydown -- super", "mousemove --sync 13 14 click --repeat 1 --delay 40 6", "keyup -- super"
    ]);
    // One read, at the first pointer action; the confirmed scroll leaves the pointer known at its point.
    expect(fake.reads).toBe(1);
  });

  it.each(["exit", "throw"] as const)("a second modifier that fails after taking effect (%s) is released with the first, and no click is sent", async result => {
    const fake = display(args => (args.join(" ") === "keydown -- ctrl" ? { result } : undefined));
    const desktop = await desktopFor(backend, fake);
    await expect(desktop.perform({ type: "click", x: 7, y: 9, button: "left", clicks: 3, modifiers: ["shift", "ctrl"] })).rejects.toThrow();
    expect(fake.log).toEqual(["keydown -- shift", "keydown -- ctrl", "keyup -- ctrl", "keyup -- shift"]);
    expect(fake.held.size).toBe(0);
  });
});
