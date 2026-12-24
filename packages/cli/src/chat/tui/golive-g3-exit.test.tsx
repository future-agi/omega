import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ComponentProps, createElement, type ReactElement } from "react";
import { Terminal } from "@xterm/headless";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTelemetryClient } from "../../telemetry/index.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

const h = vi.hoisted(() => ({ bytes: [] as string[], input: undefined as unknown as NodeJS.ReadStream, output: undefined as unknown as NodeJS.WriteStream, busy: false, crash: false, handlers: undefined as TuiEventHandlers | undefined, unmount: undefined as (() => void) | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, writeSync: (...args: unknown[]) => {
    if (args[0] === 1) { const text = String(args[1]); h.bytes.push(text); return Buffer.byteLength(text); }
    return (actual.writeSync as (...a: unknown[]) => number)(...args);
  } };
});
vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return { ...actual, render: (element: ReactElement, options: Record<string, unknown>) => {
    const instance = actual.render(element, { ...options, stdin: h.input, stdout: h.output, stderr: h.output, exitOnCtrlC: false, debug: true });
    h.unmount = instance.unmount;
    return instance;
  } };
});
vi.mock("../session-switch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-switch.js")>()),
  currentLiveChatSessionRef: () => ({ sessionId: "chat-g3-exit", recordId: "record-g3-exit" }),
}));
vi.mock("./mock-controller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mock-controller.js")>()),
  createDemoTuiController: () => {
    let handlers: TuiEventHandlers | undefined; let stopped = false;
    return {
      start(next: TuiEventHandlers) {
        handlers = next; h.handlers = next;
        next.onMessage({ id: "saved-user", role: "user", text: "saved fixture turn" });
        next.onMessage({ id: "saved-answer", role: "assistant", text: "saved fixture answer" });
        next.onStatus({ busy: h.busy, statusLabel: h.busy ? "agent working" : "ready", turn: 1 });
        next.onModelOptions([]);
      },
      dispatchSlash() {}, submit() {}, interrupt() { handlers?.onStatus({ busy: false, statusLabel: "ready" }); },
      stop() { if (stopped) return; stopped = true; handlers?.onExit(); },
    } as unknown as ChatTuiController;
  },
}));
vi.mock("./components/Composer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/Composer.js")>();
  return { ...actual, Composer: (props: ComponentProps<typeof actual.Composer>) => {
    if (h.crash) throw new Error("kaboom while painting");
    return createElement(actual.Composer, props);
  } };
});
vi.mock("./components/PlainChatScreen.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/PlainChatScreen.js")>();
  return { ...actual, PlainChatScreen: (props: ComponentProps<typeof actual.PlainChatScreen>) => {
    if (h.crash) throw new Error("kaboom in plain text too");
    return createElement(actual.PlainChatScreen, props);
  } };
});
const { runChatTui } = await import("./entry.js");
const roots: string[] = [];
let tty: PropertyDescriptor | undefined;
let stdinTty: PropertyDescriptor | undefined;
afterEach(async () => {
  h.unmount?.(); h.unmount = undefined; h.crash = false;
  // Let the bounded exit callback observe the mocked process.exit before restoring it.
  await new Promise<void>(resolve => setImmediate(resolve));
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (tty !== undefined) Object.defineProperty(process.stdout, "isTTY", tty);
  else Reflect.deleteProperty(process.stdout, "isTTY");
  if (stdinTty !== undefined) Object.defineProperty(process.stdin, "isTTY", stdinTty);
  else Reflect.deleteProperty(process.stdin, "isTTY");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Start the real entry in full screen on a fake terminal. */
function launchFullScreen(busy = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-g3-exit-")); roots.push(root);
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega"));
  vi.stubEnv("OMEGA_NO_UPDATE_CHECK", "1");
  tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  h.bytes = ["shell history before chat\r\n"]; h.busy = busy;
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, ref() { return this; }, unref() { return this; }, setRawMode(value: boolean) { this.isRaw = value; return this; } });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  output.on("data", chunk => h.bytes.push(String(chunk)));
  h.input = input as unknown as NodeJS.ReadStream; h.output = output as unknown as NodeJS.WriteStream;
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...args: unknown[]) => {
    h.bytes.push(String(chunk));
    const callback = args.find(arg => typeof arg === "function") as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stdout.write);
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const launched = runChatTui(["--demo", "--fullscreen", "--no-onboarding"], { workspace: root, env: { HOME: root, OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain"), NO_COLOR: "1" } });
  return { input, output, exit, launched };
}

// Real entry + Ink's input parser + App + terminal escape bytes. Only the provider/session fixture
// and the terminal transport are substituted; xterm checks the restored normal buffer/scrollback.
describe("G3 CT-01 terminal-byte exit journeys", () => {
  it.each([["slash exit", false], ["idle double interrupt", false], ["interrupt of a turn, then idle double interrupt", true]] as const)("CT-01: %s leaves one resume line on the original terminal", async (route, busy) => {
    const { input, output, exit, launched } = launchFullScreen(busy);
    await vi.waitFor(() => expect(h.bytes.join("")).toContain("saved fixture answer"), { timeout: 10_000 });
    if (route === "slash exit") {
      for (const key of "/exit") input.write(key);
      input.write("\r");
    } else {
      // The press that stops a turn arms nothing: only a second press at the idle prompt exits (the /help text's rule).
      for (let press = busy ? 0 : 1; press < 2; press += 1) {
        input.write("\x03");
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(exit).not.toHaveBeenCalled();
      }
      input.write("\x03");
    }
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 10_000 });
    await launched;
    const bytes = h.bytes.join("");
    expect(bytes).toContain("\x1b[?1049h");
    const restored = bytes.slice(bytes.indexOf("\x1b[?1049l"));
    expect(restored).not.toContain("\x1b[3J");
    expect(restored.match(/session saved — resume:/g)).toHaveLength(1);
    expect(restored).not.toContain("saved fixture answer");
    const terminal = new Terminal({ cols: 80, rows: 24, scrollback: 100, allowProposedApi: true });
    try {
      await new Promise<void>(resolve => terminal.write(bytes, resolve));
      const screen = Array.from({ length: terminal.buffer.active.length }, (_, i) => terminal.buffer.active.getLine(i)?.translateToString(true)).join("\n");
      expect(screen).toContain("shell history before chat");
      expect(screen).toContain("session saved");
    } finally { terminal.dispose(); input.destroy(); output.destroy(); }
  }, 30_000);

  it("a crashed chat exits 1 on every path and leaves the reason on the original terminal", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The crash report is still being written when the crashed App unmounts, stops its controller and Ink's exit settles.
    let reported: () => void = () => {};
    const telemetry = getTelemetryClient({ env: process.env });
    vi.spyOn(telemetry, "flushDetached").mockReturnValue(new Promise<boolean>(resolve => { reported = () => resolve(false); }));
    const { input, output, exit, launched } = launchFullScreen();
    try {
      await vi.waitFor(() => expect(h.bytes.join("")).toContain("saved fixture answer"), { timeout: 10_000 });
      h.crash = true;
      h.handlers?.onStatus({ turn: 2 });
      await vi.waitFor(() => expect(h.bytes.join("")).toContain("omega chat crashed"), { timeout: 10_000 });
      h.unmount?.();
      await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 10_000 });
      reported();
      expect(await launched).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(exit.mock.calls.map(([code]) => code)).toEqual([1]);
      const bytes = h.bytes.join("");
      const restored = bytes.slice(bytes.indexOf("\x1b[?1049l"));
      expect(restored.match(/omega chat crashed/g)).toHaveLength(1);
      expect(restored.match(/session saved — resume:/g)).toHaveLength(1);
      expect(restored).toContain("run the resume command below. If the chat closes again, add --no-tui to that command and type /bug");
      expect(restored).toContain("[TUI-CRASH-001]");
    } finally { input.destroy(); output.destroy(); }
  }, 30_000);
});
