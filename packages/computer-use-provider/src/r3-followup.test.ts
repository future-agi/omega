import { describe, expect, it, vi } from "vitest";

import { normalizeKeyCombos, parseComputerAction } from "./actions.js";
import { ComputerUseController } from "./controller.js";
import { DockerDesktop } from "./docker-desktop.js";
import { runAnthropicComputerUse } from "./native-anthropic.js";
import { runGeminiComputerUse } from "./native-gemini.js";
import { runOpenAIComputerUse } from "./native-openai.js";
import type { ComputerUsePolicy } from "./policy.js";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";
import { RecordingDesktop } from "./test-desktop.test-support.js";

const screen = { width: 1280, height: 800 };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("key names are sent in the spelling X looks up", () => {
  it("canonicalizes a known name given in another case, and keeps aliases, letters and digits", () => {
    expect(normalizeKeyCombos("ctrl+f5 print caps_lock kp_enter super_l+e")).toEqual(["ctrl+F5", "Print", "Caps_Lock", "KP_Enter", "Super_L+e"]);
    expect(normalizeKeyCombos("CTRL+PAGE_DOWN")).toEqual(["ctrl+Page_Down"]);
    expect(normalizeKeyCombos("ENTER Cmd+S x f12 BACKSPACE xf86audiomute")).toEqual(["Return", "super+S", "x", "F12", "BackSpace", "XF86AudioMute"]);
  });

  it("gives a key action and a hold_key action the same spelling for the same name", () => {
    for (const name of ["caps_lock", "CTRL", "f5", "a", "A", "7", "enter", "control_r", "PRINT", "iso_left_tab", "Pageup"]) {
      const held = parseComputerAction({ type: "hold_key", key: name, duration: 0 }, screen);
      expect(held.type === "hold_key" ? held.key : undefined).toBe(normalizeKeyCombos(name)[0]);
    }
  });

  it("accepts exact-case vendor, ISO, dead, keypad-function and Latin-1 keysyms", () => {
    const names = ["XF86Copy", "XF86Paste", "XF86AudioMicMute", "ISO_Level3_Shift", "Mode_switch", "Multi_key", "KP_F1", "KP_F4",
      "dead_acute", "dead_circumflex", "eacute", "Eacute", "ssharp", "Odiaeresis", "ntilde", "THORN", "sterling"];
    expect(normalizeKeyCombos(names.slice(0, 8).join(" "))).toEqual(names.slice(0, 8));
    for (const name of names) expect(normalizeKeyCombos(`shift+${name}`)).toEqual([`shift+${name}`]);
    expect(normalizeKeyCombos("mode_switch multi_key kp_f2")).toEqual(["Mode_switch", "Multi_key", "KP_F2"]);
  });

  it("still refuses typos and wrong-case names outside the case-insensitive set", () => {
    for (const keys of ["Retun", "ctrl+Retun", "EACUTE", "xf86copy", "Dead_acute", "dead_", "XF86", "iso_level3_shift", "KP_F5", "eacut"]) {
      expect(() => normalizeKeyCombos(keys)).toThrow(/not a key name/);
    }
  });
});

/** A desktop whose `nth` screenshot waits until the test releases it. */
function deferredShotDesktop(nth: number) {
  const desktop = new RecordingDesktop();
  const entered = deferred();
  const release = deferred();
  const capture = desktop.screenshot.bind(desktop);
  let shots = 0;
  desktop.screenshot = async () => {
    if (++shots === nth) {
      entered.resolve();
      await release.promise;
    }
    return capture();
  };
  return { desktop, entered, release };
}

function jsonFetch(responses: readonly unknown[]) {
  let requests = 0;
  const fetchImpl = (async () => {
    const response = responses[requests++];
    if (response === undefined) throw new Error(`no response for request ${requests}`);
    return new Response(JSON.stringify(response), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests: () => requests };
}

const kinds = (controller: ComputerUseController) => controller.record.events().map((event) => event.kind);
const sessionsStarted = (controller: ComputerUseController) => kinds(controller).filter((kind) => kind === "session.started").length;

const openaiClick = (checks: unknown[] = []) => ({
  id: "r1",
  output: [{ type: "computer_call", call_id: "c1", actions: [{ type: "click", x: 10, y: 20 }], pending_safety_checks: checks }]
});
const openaiDone = { id: "r2", output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }] };
const anthropicClick = (id: string) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id, name: "left_click", toolset_name: "computer", input: { coordinate: [10, 20] } }] });
const geminiCall = (args: Record<string, unknown>) => ({ candidates: [{ content: { parts: [{ functionCall: { name: "click", args: { x: 10, y: 20, ...args } } }] } }] });
const geminiDone = { candidates: [{ content: { parts: [{ text: "done" }] } }] };
const geminiOptions = { url: "https://gemini.test/generateContent", headers: async () => ({}), task: "t" };

describe("a Stop during a native call ends the vendor loop without restarting the desktop", () => {
  it("OpenAI: Stop during the post-action screenshot takes no recovery screenshot and sends no further request", async () => {
    const { desktop, entered, release } = deferredShotDesktop(1);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = jsonFetch([openaiClick(), openaiDone]);
    const run = runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    await entered.promise;
    await controller.stop();
    release.resolve();
    const result = await run;
    expect(result).toMatchObject({ finished: false, stopReason: "desktop control changed during the run" });
    expect(result.calls[0]?.outcome).toMatchObject({ ok: false, error: "desktop control changed during the call" });
    expect(sessionsStarted(controller)).toBe(1);
    expect(desktop.isRunning()).toBe(false);
    expect(desktop.screenshots).toBe(1);
    expect(wire.requests()).toBe(1);
  });

  it("Anthropic: Stop during the post-action screenshot sends no further request and does not restart the desktop", async () => {
    const { desktop, entered, release } = deferredShotDesktop(1);
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = jsonFetch([anthropicClick("a"), anthropicClick("b"), { stop_reason: "end_turn", content: [] }]);
    const run = runAnthropicComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
    await entered.promise;
    await controller.stop();
    release.resolve();
    const result = await run;
    expect(result).toMatchObject({ finished: false, stopReason: "desktop control changed during the run" });
    expect(sessionsStarted(controller)).toBe(1);
    expect(desktop.isRunning()).toBe(false);
    expect(desktop.performed).toHaveLength(1);
    expect(wire.requests()).toBe(1);
  });

  it("Gemini: Stop during the post-action screenshot sends no further request and does not restart the desktop", async () => {
    const { desktop, entered, release } = deferredShotDesktop(2); // the first is the task's opening screenshot
    const controller = new ComputerUseController({ desktop, settleMs: 0 });
    const wire = jsonFetch([geminiCall({}), geminiCall({}), geminiDone]);
    const run = runGeminiComputerUse({ controller, ...geminiOptions, fetch: wire.fetch });
    await entered.promise;
    await controller.stop();
    release.resolve();
    const result = await run;
    expect(result).toMatchObject({ finished: false, stopReason: "desktop control changed during the run" });
    expect(sessionsStarted(controller)).toBe(1);
    expect(desktop.isRunning()).toBe(false);
    expect(desktop.performed).toHaveLength(1);
    expect(wire.requests()).toBe(1);
  });
});

describe("a flagged batch approved across a Stop or a take-over does not run", () => {
  const interruptions = [
    ["Stop", (controller: ComputerUseController) => controller.stop()],
    ["take-over and hand-back", async (controller: ComputerUseController) => { await controller.startTakeover(); await controller.endTakeover(); }]
  ] as const;

  for (const [label, interrupt] of interruptions) {
    it(`OpenAI: the approver's ${label} before it says yes leaves the acknowledged call unperformed`, async () => {
      const desktop = new RecordingDesktop();
      let controller!: ComputerUseController;
      const policy: ComputerUsePolicy = { approve: async () => { await interrupt(controller); return true; } };
      controller = new ComputerUseController({ desktop, settleMs: 0, policy, viewerOnTakeover: false });
      const wire = jsonFetch([openaiClick([{ id: "s1", code: "malicious_instructions", message: "check" }]), openaiDone]);
      const result = await runOpenAIComputerUse({ controller, model: "m", apiKey: "k", task: "t", fetch: wire.fetch });
      expect(desktop.performed).toEqual([]);
      expect(result.calls[0]?.outcome).toMatchObject({ ok: false, error: "desktop control changed during the call", seqs: [] });
      expect(result).toMatchObject({ finished: false, stopReason: "desktop control changed during the run" });
      expect(sessionsStarted(controller)).toBe(1);
      expect(kinds(controller)).not.toContain("action");
      expect(wire.requests()).toBe(1);
    });

    it(`Gemini: the approver's ${label} before it confirms leaves the confirmed call unperformed`, async () => {
      const desktop = new RecordingDesktop();
      let controller!: ComputerUseController;
      const policy: ComputerUsePolicy = { approve: async () => { await interrupt(controller); return true; } };
      controller = new ComputerUseController({ desktop, settleMs: 0, policy, viewerOnTakeover: false });
      const wire = jsonFetch([geminiCall({ safety_decision: { decision: "require_confirmation", explanation: "check" } }), geminiDone]);
      const result = await runGeminiComputerUse({ controller, ...geminiOptions, fetch: wire.fetch });
      expect(desktop.performed).toEqual([]);
      expect(result.calls[0]?.outcome).toMatchObject({ ok: false, error: "desktop control changed during the call", seqs: [] });
      expect(result).toMatchObject({ finished: false, stopReason: "desktop control changed during the run" });
      expect(sessionsStarted(controller)).toBe(1);
      expect(wire.requests()).toBe(1);
    });
  }
});

describe.each(["sandbox", "docker"] as const)("%s: a rejected input command blocks further input", (backend) => {
  const empty = new Uint8Array();
  const BLOCKED = /without confirmed termination/;
  type Failure = "throw" | "exit" | "timeout";

  /** `failure` is how the matching command fails: a thrown executor/runner, a nonzero exit, or (docker) a timed-out exec. */
  async function desktopRejecting(reject: (args: readonly string[]) => boolean, failure: Failure = "throw") {
    const log: string[] = [];
    /** Every docker CLI call but an xdotool exec, such as "rm --force r3-followup" and "run". */
    const cli: string[] = [];
    let rm: () => "ok" | "exit" | "timeout" = () => "ok";
    let armed = true;
    const xdotool = (args: readonly string[]) => {
      log.push(args.join(" "));
      if (armed && reject(args)) {
        armed = false;
        return false;
      }
      return true;
    };
    const desktop = backend === "sandbox"
      ? new SandboxComputerDesktop({ exec: async (command, args) => {
          if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800"), stderr: "" };
          if (!xdotool(args)) {
            if (failure === "exit") return { exitCode: 1, stdout: empty, stderr: "xdotool failed" };
            throw new Error("lost sandbox acknowledgement");
          }
          return { exitCode: 0, stdout: empty, stderr: "" };
        } })
      : new DockerDesktop({ name: "r3-followup", readyPollMs: 1, runner: async (argv) => {
          const ok = { code: 0, stdout: empty, stderr: "", timedOut: false };
          const rest = argv.slice(argv.indexOf("r3-followup") + 1);
          if (argv[1] !== "exec" || rest[0] !== "/usr/bin/xdotool") {
            if (argv[1] === "rm") {
              const outcome = rm();
              cli.push(`${argv.slice(1).join(" ")}: ${outcome}`);
              return outcome === "timeout" ? { ...ok, timedOut: true } : { ...ok, code: outcome === "ok" ? 0 : 1 };
            }
            if (argv[1] !== "exec") cli.push(argv[1]!);
            return ok;
          }
          if (!xdotool(rest.slice(1))) {
            if (failure === "exit") return { ...ok, code: 1, stderr: "xdotool failed" };
            if (failure === "timeout") return { ...ok, timedOut: true };
            throw new Error("lost docker exec acknowledgement");
          }
          return ok;
        } });
    await desktop.start();
    return { desktop, log, cli, setRm: (next: typeof rm) => { rm = next; } };
  }

  const rejections = [
    ["a key", { type: "key", keys: "ctrl+s" }, (args: readonly string[]) => args[0] === "key"],
    ["a plain click", { type: "click", x: 4, y: 5, button: "left", clicks: 1 }, (args: readonly string[]) => args.includes("click")],
    ["a scroll", { type: "scroll", x: 4, y: 5, direction: "down", amount: 2 }, (args: readonly string[]) => args.includes("click")],
    ["a type", { type: "type", text: "hello" }, (args: readonly string[]) => args[0] === "type"],
    ["a modified click's pointer command", { type: "click", x: 4, y: 5, button: "left", clicks: 1, modifiers: ["shift"] }, (args: readonly string[]) => args[0] === "mousemove"]
  ] as const;

  it.each(rejections)("refuses the next input after %s is rejected mid-flight, without dispatching it", async (_label, action, reject) => {
    const { desktop, log } = await desktopRejecting(reject);
    await expect(desktop.perform(action)).rejects.toThrow();
    const before = log.length;
    await expect(desktop.perform({ type: "key", keys: "a" })).rejects.toThrow(BLOCKED);
    await expect(desktop.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow(BLOCKED);
    expect(log.length).toBe(before);
  });

  // A nonzero exit ends the command, but a key, type, click or scroll may have pressed something before it
  // failed, and no release follows it: the state is as unknown as after a rejection (lens 4443 P2-1).
  it.each(rejections)("refuses the next input after %s exits nonzero, without dispatching it", async (_label, action, reject) => {
    const { desktop, log } = await desktopRejecting(reject, "exit");
    await expect(desktop.perform(action)).rejects.toThrow(/exit 1/);
    const before = log.length;
    await expect(desktop.perform({ type: "key", keys: "a" })).rejects.toThrow(BLOCKED);
    await expect(desktop.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow(BLOCKED);
    expect(log.length).toBe(before);
  });

  // The negative side of the exit rule (review r4): a press or a drag chain that exits nonzero is followed by
  // its tracked release, so input state is known and the next input runs.
  it.each([
    ["a held key's keydown", { type: "hold_key", key: "shift", duration: 0 }, (args: readonly string[]) => args[0] === "keydown"],
    ["a left_mouse_down's press", { type: "left_mouse_down", x: 3, y: 4 }, (args: readonly string[]) => args.includes("mousedown")],
    ["a drag's chained command", { type: "drag", from: { x: 1, y: 2 }, to: { x: 5, y: 6 }, button: "left" }, (args: readonly string[]) => args.includes("mousedown")]
  ] as const)("does not block after %s exits nonzero, once its release is confirmed", async (_label, action, reject) => {
    const { desktop, log } = await desktopRejecting(reject, "exit");
    await expect(desktop.perform(action)).rejects.toThrow(/exit 1/);
    await desktop.perform({ type: "key", keys: "a" });
    expect(log.at(-1)).toBe("key --clearmodifiers --delay 40 -- a");
  });

  it.each(["throw", "exit"] as const)("does not block after a pure pointer move fails (%s)", async (failure) => {
    const { desktop, log } = await desktopRejecting((args) => args[0] === "mousemove" && args.length === 4, failure);
    await expect(desktop.perform({ type: "move", x: 2, y: 3 })).rejects.toThrow();
    await desktop.perform({ type: "key", keys: "a" });
    expect(log.at(-1)).toBe("key --clearmodifiers --delay 40 -- a");
  });

  if (backend === "docker") {
    it.each(rejections)("refuses input after %s times out, until stop() confirms removal and a fresh container runs", async (_label, action, reject) => {
      const { desktop, log, cli } = await desktopRejecting(reject, "timeout");
      // A modified click reports its modifier's release, which cannot reach the removed container.
      await expect(desktop.perform(action)).rejects.toThrow(/timed out|release is unconfirmed/);
      expect(cli).toEqual(["run", "rm --force r3-followup: ok"]);
      const before = log.length;
      await expect(desktop.perform({ type: "key", keys: "a" })).rejects.toThrow();
      await expect(desktop.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow();
      await expect(desktop.start()).rejects.toThrow(/timed out/);
      expect(log.length).toBe(before);
      await desktop.stop();
      await desktop.start();
      expect(cli).toEqual(["run", "rm --force r3-followup: ok", "run"]);
      await desktop.perform({ type: "key", keys: "a" });
      expect(log.slice(before)).toEqual(["key --clearmodifiers --delay 40 -- a"]);
    });

    it("admits input again on a fresh container once stop() confirmed removal", async () => {
      const { desktop, log, cli } = await desktopRejecting((args) => args[0] === "key");
      await expect(desktop.perform({ type: "key", keys: "s" })).rejects.toThrow();
      await expect(desktop.perform({ type: "key", keys: "a" })).rejects.toThrow(BLOCKED);
      const before = log.length;
      await desktop.stop();
      expect(cli).toEqual(["run", "rm --force r3-followup: ok"]);
      expect(desktop.isRunning()).toBe(false);
      await desktop.start();
      expect(cli).toEqual(["run", "rm --force r3-followup: ok", "run"]);
      expect(desktop.isRunning()).toBe(true);
      await desktop.perform({ type: "key", keys: "a" });
      expect(log.slice(before)).toEqual(["key --clearmodifiers --delay 40 -- a"]);
    });

    it.each(["exit", "timeout"] as const)("stays blocked when stop() cannot confirm removal (rm %s), and recovers on a confirmed retry", async (failure) => {
      const { desktop, log, cli, setRm } = await desktopRejecting((args) => args[0] === "key");
      await expect(desktop.perform({ type: "key", keys: "s" })).rejects.toThrow();
      const before = log.length;
      setRm(() => failure);
      await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
      expect(desktop.isRunning()).toBe(true);
      await expect(desktop.perform({ type: "key", keys: "a" })).rejects.toThrow(BLOCKED);
      await expect(desktop.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow(BLOCKED);
      // r7 (lens-5595 P2-1): refused, not reused: no fresh container, still blocked.
      await expect(desktop.start()).rejects.toThrow(/removal is unconfirmed; call stop\(\)/);
      await expect(desktop.perform({ type: "key", keys: "a" })).rejects.toThrow(BLOCKED);
      expect(cli).toEqual(["run", `rm --force r3-followup: ${failure}`]);
      expect(log.length).toBe(before);
      setRm(() => "ok");
      await desktop.stop();
      await desktop.start();
      expect(cli).toEqual(["run", `rm --force r3-followup: ${failure}`, "rm --force r3-followup: ok", "run"]);
      await desktop.perform({ type: "key", keys: "a" });
      expect(log.slice(before)).toEqual(["key --clearmodifiers --delay 40 -- a"]);
    });
  }
});
