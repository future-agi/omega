import { describe, expect, it, vi } from "vitest";
import { DockerDesktop } from "./docker-desktop.js";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";
import { isAppLookup } from "./test-desktop.test-support.js";

// A stateful fake display behind each real adapter, as in r3-backend-input.test.ts, plus:
// - "ack <line>" is logged when a deferred acknowledgement resolves, so ordering is asserted against
//   the acknowledgement itself, not against a scheduler tick;
// - Docker execs are tagged with the container they reached: each `docker run` creates container n+1,
//   a confirmed `docker rm` leaves none, so an old scope's command in a later container is visible;
// - `docker rm` and an exec can be scripted to exit nonzero or time out.
type Outcome = "ok" | "exit" | "throw" | "timeout";
interface Step { readonly result?: Outcome; readonly apply?: "all" | "none" | "downs"; readonly ack?: Promise<void> }
type Script = (args: readonly string[]) => Step | undefined;
type Backend = "docker" | "sandbox";
const BACKENDS = ["docker", "sandbox"] as const;
const NAME = "r4-backend";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function display(script: Script = () => undefined) {
  const log: string[] = [];
  const held = new Set<string>();
  const execs: { container: number | undefined; line: string }[] = [];
  const docker = { container: undefined as number | undefined, runs: 0, rm: (): Outcome => "ok" };
  async function xdotool(args: readonly string[]): Promise<Outcome> {
    const line = args.join(" ");
    log.push(line);
    execs.push({ container: docker.container, line });
    const step = script(args) ?? {};
    const mode = step.apply ?? "all";
    for (const [i, op] of args.entries()) {
      if (mode === "none" || !["keydown", "keyup", "mousedown", "mouseup"].includes(op)) continue;
      const operand = args[i + (args[i + 1] === "--" ? 2 : 1)]!;
      const id = `${op.startsWith("key") ? "key" : "button"} ${operand}`;
      if (op.endsWith("down")) held.add(id);
      else if (mode === "all") held.delete(id);
    }
    if (step.ack !== undefined) {
      await step.ack;
      log.push(`ack ${line}`);
    }
    return step.result ?? "ok";
  }
  return { log, held, execs, docker, xdotool, reads: 0 };
}

const empty = new Uint8Array();

async function desktopFor(backend: Backend, fake: ReturnType<typeof display>) {
  const desktop = backend === "docker"
    ? new DockerDesktop({ name: NAME, readyPollMs: 1, runner: async argv => {
        const ok = { code: 0, stdout: empty, stderr: "", timedOut: false };
        if (argv[1] === "run") {
          fake.docker.container = ++fake.docker.runs;
          fake.log.push("docker run");
          return ok;
        }
        if (argv[1] === "rm") {
          const outcome = fake.docker.rm();
          fake.log.push(`docker rm ${outcome}`);
          if (outcome === "ok") fake.docker.container = undefined;
          return outcome === "timeout" ? { ...ok, timedOut: true } : { ...ok, code: outcome === "ok" ? 0 : 1 };
        }
        if (argv[1] !== "exec") return ok;
        const rest = argv.slice(argv.indexOf(NAME) + 1);
        if (rest[0] === "test" || isAppLookup(rest)) return ok;
        if (rest[0] !== "/usr/bin/xdotool") {
          fake.log.push(rest[0] === "sh" ? "sh" : rest[0]!);
          // The viewer's first command stores its password and prints the private directory; the later `sh` commands (the port probe) fail.
          if (rest.includes("omega-vnc-passwd")) return { ...ok, stdout: new TextEncoder().encode("/tmp/omega-vnc.Fake\n") };
          return { ...ok, code: rest[0] === "sh" ? 1 : 0 };
        }
        if (fake.docker.container === undefined) return { ...ok, code: 1, stderr: "No such container" };
        const outcome = await fake.xdotool(rest.slice(1));
        if (outcome === "throw") throw new Error("lost docker exec acknowledgement");
        return outcome === "timeout" ? { ...ok, timedOut: true } : { ...ok, code: outcome === "exit" ? 1 : 0 };
      } })
    : new SandboxComputerDesktop({ exec: async (command, args) => {
        if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800"), stderr: "" };
        if (command !== "xdotool") throw new Error(`unexpected sandbox command ${command}`);
        // The sandbox desktop reads the pointer at its first pointer action after a start (it attaches to a display it did not start).
        // The read is no input: it is counted and logged once, as the Docker desktop's read is, presses nothing, and answers nothing it
        // can parse, so moves keep `--sync`.
        if (args[0] === "getmouselocation") { fake.reads += 1; fake.log.push(args.join(" ")); return { exitCode: 0, stdout: empty, stderr: "" }; }
        const outcome = await fake.xdotool(args);
        if (outcome === "throw" || outcome === "timeout") throw new Error("lost sandbox acknowledgement");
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
const KEY_A = "key --clearmodifiers --delay 40 -- a";
const CLICK = "mousemove --sync 8 9 click --repeat 1 --delay 80 1";
const DRAG = "mousemove --sync 1 2 mousedown 3 sleep 0.05 mousemove --sync 3 4 sleep 0.05 mousemove --sync 5 6 sleep 0.05 mouseup 3";
const drag = { type: "drag", from: { x: 1, y: 2 }, to: { x: 5, y: 6 }, button: "right" } as const;
// The one pointer read: the point is unknown at boot, so the first pointer action reads it once. These
// stand-ins answer it with nothing parseable, so the leading mousemove keeps --sync.
const READ = "getmouselocation --shell";

describe.each(BACKENDS)("%s: pointer and scoped challengers wait for the active scope's confirmed release (lens 4441 P2-c)", backend => {
  it("a left_mouse_down scope with a deferred mouseup ack admits no key or click until the ack", async () => {
    const up = deferred();
    const fake = display(args => (args.join(" ") === "mouseup 1" ? { ack: up.promise } : undefined));
    const desktop = await desktopFor(backend, fake);
    const base = fake.log.length;
    const press = track(desktop.perform({ type: "left_mouse_down", x: 3, y: 4 }));
    await until(() => expect(fake.log.at(-1)).toBe("mouseup 1"));
    const key = track(desktop.perform({ type: "key", keys: "a" }));
    const click = track(desktop.perform({ type: "click", x: 8, y: 9, button: "left", clicks: 1 }));
    await flush();
    expect(fake.log.slice(base)).toEqual([READ, "mousemove --sync 3 4", "mousedown 1", "mouseup 1"]);
    expect([press.outcome, key.outcome, click.outcome]).toEqual(["pending", "pending", "pending"]);
    up.resolve();
    await until(() => expect(click.outcome).toBe("ok"));
    expect([press.outcome, key.outcome]).toEqual(["ok", "ok"]);
    expect(fake.log.slice(base)).toEqual([READ, "mousemove --sync 3 4", "mousedown 1", "mouseup 1", "ack mouseup 1", KEY_A, CLICK]);
    expect(fake.held.size).toBe(0);
  });

  it("an in-flight drag admits no key, click or scoped hold until its chained command is acknowledged", async () => {
    const chain = deferred();
    const fake = display(args => (args.join(" ") === DRAG ? { ack: chain.promise } : undefined));
    const desktop = await desktopFor(backend, fake);
    const base = fake.log.length;
    const dragging = track(desktop.perform(drag));
    await until(() => expect(fake.log.at(-1)).toBe(DRAG));
    const key = track(desktop.perform({ type: "key", keys: "a" }));
    const click = track(desktop.perform({ type: "click", x: 8, y: 9, button: "left", clicks: 1 }));
    const hold = track(desktop.perform({ type: "hold_key", key: "shift", duration: 0 }));
    await flush();
    expect(fake.log.slice(base)).toEqual([READ, DRAG]);
    expect([dragging.outcome, key.outcome, click.outcome, hold.outcome]).toEqual(["pending", "pending", "pending", "pending"]);
    chain.resolve();
    await until(() => expect(hold.outcome).toBe("ok"));
    expect(fake.log.slice(base)).toEqual([READ, DRAG, `ack ${DRAG}`, KEY_A, CLICK, "keydown -- shift", "keyup -- shift"]);
    expect(fake.held.size).toBe(0);
  });

  it("two scoped actions never overlap: a second hold_key presses only after the first's keyup is acknowledged", async () => {
    const up = deferred();
    const fake = display(args => (args.join(" ") === "keyup -- ctrl" ? { ack: up.promise } : undefined));
    const desktop = await desktopFor(backend, fake);
    const base = fake.log.length;
    const abort = new AbortController();
    const ctrl = track(desktop.perform({ type: "hold_key", key: "ctrl", duration: 10 }, { signal: abort.signal }));
    await until(() => expect(fake.log.slice(base)).toEqual(["keydown -- ctrl"]));
    const shift = track(desktop.perform({ type: "hold_key", key: "shift", duration: 0 }));
    const click = track(desktop.perform({ type: "click", x: 8, y: 9, button: "left", clicks: 1, modifiers: ["alt"] }));
    await flush();
    expect(fake.log.slice(base)).toEqual(["keydown -- ctrl"]);
    abort.abort();
    await until(() => expect(fake.log.slice(base)).toEqual(["keydown -- ctrl", "keyup -- ctrl"]));
    await flush();
    expect([ctrl.outcome, shift.outcome, click.outcome]).toEqual(["pending", "pending", "pending"]);
    up.resolve();
    await until(() => expect(click.outcome).toBe("ok"));
    expect([ctrl.outcome, shift.outcome]).toEqual(["error", "ok"]);
    expect(fake.log.slice(base)).toEqual([
      "keydown -- ctrl", "keyup -- ctrl", "ack keyup -- ctrl", "keydown -- shift", "keyup -- shift",
      "keydown -- alt", READ, CLICK, "keyup -- alt"
    ]);
    expect(fake.held.size).toBe(0);
  });
});

describe("docker: the viewer waits for an active scope body, not only its release window (lens 4441 P2-c)", () => {
  it("does not start the viewer while a hold is still holding", async () => {
    const fake = display();
    const desktop = await desktopFor("docker", fake) as DockerDesktop;
    const base = fake.log.length;
    const abort = new AbortController();
    const hold = track(desktop.perform({ type: "hold_key", key: "ctrl", duration: 10 }, { signal: abort.signal }));
    await until(() => expect(fake.log.slice(base)).toEqual(["keydown -- ctrl"]));
    const viewer = desktop.openViewer().catch((error: unknown) => error);
    await flush();
    expect(fake.log.slice(base)).toEqual(["keydown -- ctrl"]);
    abort.abort();
    expect(await viewer).toBeInstanceOf(Error); // the fake's VNC port probe fails
    expect(hold.outcome).toBe("error");
    expect(fake.log.slice(base)).toEqual(["keydown -- ctrl", "keyup -- ctrl", "sh", "x11vnc", "sh", "sh"]);
  });
});

describe.each(BACKENDS)("%s: a pointer or failing action settles only after its release is acknowledged (lens 4441 P2-d)", backend => {
  it.each([
    ["left_mouse_down (normal)", { type: "left_mouse_down", x: 3, y: 4 }, "mouseup 1", undefined, "ok"],
    ["drag whose chain exits after pressing", drag, "mouseup 3", { line: DRAG, result: "exit" }, "error"],
    ["drag whose chain throws after pressing", drag, "mouseup 3", { line: DRAG, result: "throw" }, "error"],
    ["modified click whose click throws", { type: "click", x: 8, y: 9, button: "left", clicks: 1, modifiers: ["shift"] }, "keyup -- shift", { line: CLICK, result: "throw" }, "error"],
    ["hold_key whose keydown throws", { type: "hold_key", key: "Return", duration: 0 }, "keyup -- Return", { line: "keydown -- Return", result: "throw" }, "error"]
  ] as const)("%s", async (_name, action, release, failure, expected) => {
    const ack = deferred();
    const fake = display(args => {
      const line = args.join(" ");
      if (line === release) return { ack: ack.promise };
      return failure !== undefined && line === failure.line ? { result: failure.result, apply: "downs" } : undefined;
    });
    const desktop = await desktopFor(backend, fake);
    const outcome = track(desktop.perform(action));
    await until(() => expect(fake.log.at(-1)).toBe(release));
    await flush();
    expect(outcome.outcome).toBe("pending");
    ack.resolve();
    await until(() => expect(outcome.outcome).toBe(expected));
    expect(fake.log.slice(-2)).toEqual([release, `ack ${release}`]);
    expect(fake.log.filter(line => line === release)).toHaveLength(1);
    expect(fake.held.size).toBe(0);
  });
});

describe.each(BACKENDS)("%s: the drag guard is a tracked release obligation (lens 4441 P2-e)", backend => {
  it("a failed guard mouseup 3 blocks the next input, which retries it exactly once before running", async () => {
    let unavailable = true;
    const fake = display(args => {
      const line = args.join(" ");
      if (line === DRAG) return { result: "exit", apply: "downs" };
      return unavailable && line === "mouseup 3" ? { result: "exit", apply: "none" } : undefined;
    });
    const desktop = await desktopFor(backend, fake);
    const base = fake.log.length;
    await expect(desktop.perform(drag)).rejects.toThrow("release is unconfirmed");
    expect(fake.log.slice(base)).toEqual([READ, DRAG, "mouseup 3", "mouseup 3"]);
    expect([...fake.held]).toEqual(["button 3"]);
    await expect(desktop.perform({ type: "key", keys: "s" })).rejects.toThrow("further input is blocked");
    expect(fake.log.slice(base + 4)).toEqual(["mouseup 3"]);
    unavailable = false;
    await desktop.perform({ type: "key", keys: "s" });
    expect(fake.log.slice(base + 5)).toEqual(["mouseup 3", TAP]);
    expect(fake.held.size).toBe(0);
  });

  it("abort during an in-flight drag waits for the chained command and sends nothing else", async () => {
    const chain = deferred();
    const fake = display(args => (args.join(" ") === DRAG ? { ack: chain.promise } : undefined));
    const desktop = await desktopFor(backend, fake);
    const base = fake.log.length;
    const abort = new AbortController();
    const dragging = track(desktop.perform(drag, { signal: abort.signal }));
    await until(() => expect(fake.log.at(-1)).toBe(DRAG));
    abort.abort();
    await flush();
    expect(dragging.outcome).toBe("pending");
    expect(fake.log.slice(base)).toEqual([READ, DRAG]);
    chain.resolve();
    await until(() => expect(dragging.outcome).toBe("error"));
    expect(fake.log.slice(base)).toEqual([READ, DRAG, `ack ${DRAG}`]);
    await desktop.perform({ type: "key", keys: "s" });
    expect(fake.log.slice(base)).toEqual([READ, DRAG, `ack ${DRAG}`, TAP]);
    expect(fake.held.size).toBe(0);
  });
});

describe("docker: an old scope never reaches a later container (lens 4441 P2-a)", () => {
  const inContainer = (fake: ReturnType<typeof display>, container: number | undefined) =>
    fake.execs.filter(exec => exec.container === container).map(exec => exec.line);

  it("an old release deferred across stop() and a concurrent start() runs only in its own container", async () => {
    const first = deferred();
    let keyups = 0;
    const fake = display(args => {
      if (args[0] !== "keyup") return undefined;
      keyups += 1;
      if (keyups === 1) return { ack: first.promise, result: "exit", apply: "none" };
      return keyups === 2 ? { result: "exit", apply: "none" } : undefined;
    });
    const desktop = await desktopFor("docker", fake);
    const hold = track(desktop.perform({ type: "hold_key", key: "ctrl", duration: 10 }));
    await until(() => expect(fake.log).toEqual(["docker run", "keydown -- ctrl"]));
    const stopping = track(desktop.stop());
    await until(() => expect(fake.log.at(-1)).toBe("keyup -- ctrl"));
    // start() during the drain neither boots a second container nor lets the stop finish early. It waits for the
    // Stop (r8, lens-5910 P2-a): it never reports the container being removed as started.
    const restarting = track(desktop.start());
    await flush();
    expect(stopping.outcome).toBe("pending");
    expect(restarting.outcome).toBe("pending");
    expect(fake.log).toEqual(["docker run", "keydown -- ctrl", "keyup -- ctrl"]);
    first.resolve();
    await until(() => expect(stopping.outcome).toBe("ok"));
    expect(hold.outcome).toBe("error");
    await until(() => expect(restarting.outcome).toBe("ok"));
    // The second container is booted only after the first one's removal.
    expect(fake.log).toEqual(["docker run", "keydown -- ctrl", "keyup -- ctrl", "ack keyup -- ctrl", "keyup -- ctrl", "docker rm ok", "docker run"]);
    await desktop.start();
    await desktop.perform({ type: "key", keys: "s" });
    await desktop.perform({ type: "hold_key", key: "shift", duration: 0 });
    expect(inContainer(fake, 1)).toEqual(["keydown -- ctrl", "keyup -- ctrl", "keyup -- ctrl"]);
    expect(inContainer(fake, 2)).toEqual([TAP, "keydown -- shift", "keyup -- shift"]);
    expect(inContainer(fake, undefined)).toEqual([]);
  });

  it("after a timed-out release, start() stays refused until stop(), and the old scope never reaches the new container", async () => {
    let keyups = 0;
    const fake = display(args => (args[0] === "keyup" && ++keyups === 1 ? { result: "timeout", apply: "none" } : undefined));
    const desktop = await desktopFor("docker", fake);
    const abort = new AbortController();
    const hold = desktop.perform({ type: "hold_key", key: "ctrl", duration: 10 }, { signal: abort.signal });
    await until(() => expect(fake.log.at(-1)).toBe("keydown -- ctrl"));
    abort.abort();
    await expect(hold).rejects.toThrow("release is unconfirmed");
    expect(fake.log).toEqual(["docker run", "keydown -- ctrl", "keyup -- ctrl", "docker rm ok"]);
    expect(desktop.isRunning()).toBe(false);
    await expect(desktop.start()).rejects.toThrow(/timed out; call stop\(\)/);
    await expect(desktop.perform({ type: "key", keys: "s" })).rejects.toThrow(/not running/);
    await desktop.stop();
    await desktop.start();
    await desktop.perform({ type: "key", keys: "s" });
    expect(inContainer(fake, 1)).toEqual(["keydown -- ctrl", "keyup -- ctrl"]);
    expect(inContainer(fake, 2)).toEqual([TAP]);
    expect(inContainer(fake, undefined)).toEqual([]);
  });

  it.each(["exit", "timeout"] as const)("a failed removal (%s) keeps the retained release blocking in the same container; a retried stop() clears it", async rm => {
    const fake = display(args => (args[0] === "keyup" ? { result: "exit", apply: "none" } : undefined));
    const desktop = await desktopFor("docker", fake);
    await expect(desktop.perform({ type: "hold_key", key: "ctrl", duration: 0 })).rejects.toThrow("release is unconfirmed");
    fake.docker.rm = () => rm;
    await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
    expect(desktop.isRunning()).toBe(true);
    await expect(desktop.perform({ type: "key", keys: "s" })).rejects.toThrow("further input is blocked");
    expect(fake.log).toEqual(["docker run", "keydown -- ctrl", "keyup -- ctrl", "keyup -- ctrl", `docker rm ${rm}`, "keyup -- ctrl"]);
    fake.docker.rm = () => "ok";
    await desktop.stop();
    await desktop.start();
    await desktop.perform({ type: "key", keys: "s" });
    expect(inContainer(fake, 1)).toEqual(["keydown -- ctrl", "keyup -- ctrl", "keyup -- ctrl", "keyup -- ctrl"]);
    expect(inContainer(fake, 2)).toEqual([TAP]);
  });
});
