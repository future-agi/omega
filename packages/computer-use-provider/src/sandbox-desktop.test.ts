import { describe, expect, it } from "vitest";

import { OPEN_APP_SCRIPT } from "./app-start.js";
import type { ComputerDesktop } from "./desktop.js";
import { COMPUTER_WRITE_FILE_SCRIPT, ComputerFileTransferError, writeFileArguments } from "./file-transfer.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { isAppLookup, TEST_PNG, writtenTag } from "./test-desktop.test-support.js";
import { XDOTOOL_TYPE_DELAY_MS, xdotoolCommand } from "./xdotool.js";

type ExecResult = Awaited<ReturnType<SandboxExec>>;
type InputAction = Parameters<ComputerDesktop["perform"]>[0];
interface ExecCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: Parameters<SandboxExec>[2];
}

function result(stdout: string | Uint8Array = "", exitCode = 0, stderr = ""): ExecResult {
  return { exitCode, stdout: typeof stdout === "string" ? new TextEncoder().encode(stdout) : stdout, stderr };
}

function fakeExec(...results: ExecResult[]): { exec: SandboxExec; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  const exec: SandboxExec = async (command, args, options) => {
    if (isAppLookup(args)) return result();
    calls.push({ command, args: [...args], options });
    const next = results.shift();
    if (next !== undefined) return next;
    // A write script that ran prints its tag after the rename.
    if (command === "sh" && options?.stdin !== undefined) return result("", 0, writtenTag(options.stdin));
    return result(command === "xdotool" && args[0] === "getdisplaygeometry" ? "1280 800\n" : "");
  };
  return { exec, calls };
}

describe("SandboxComputerDesktop", () => {
  it("verifies the display, records its geometry and starts only once", async () => {
    const fake = fakeExec(result("1920 1080\n"));
    const desktop: ComputerDesktop = new SandboxComputerDesktop({ exec: fake.exec });
    expect(desktop.isRunning()).toBe(false);
    await Promise.all([desktop.start(), desktop.start()]);
    await desktop.start();
    expect(desktop.isRunning()).toBe(true);
    expect(desktop.screen).toEqual({ width: 1920, height: 1080 });
    expect(fake.calls).toEqual([{
      command: "xdotool", args: ["getdisplaygeometry"],
      options: { env: { DISPLAY: ":99" }, timeoutMs: 20_000 }
    }]);
    expect(desktop.openViewer).toBeUndefined();
  });

  it("passes a configured DISPLAY and timeout to every exec", async () => {
    const fake = fakeExec();
    const desktop = new SandboxComputerDesktop({ exec: fake.exec, display: ":7", timeoutMs: 321 });
    await desktop.start();
    await desktop.perform({ type: "type", text: "hello" });
    await desktop.readFile("/tmp/input.txt");
    await desktop.writeFile("/tmp/output.txt", "answer");
    expect(fake.calls).toHaveLength(4);
    for (const call of fake.calls) {
      expect(call.options?.env).toEqual({ DISPLAY: ":7" });
      expect(call.options?.timeoutMs).toBe(321);
    }
  });

  it("does not mark a failed start as running and allows a new probe", async () => {
    const fake = fakeExec(result("", 1, "cannot open display"));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await expect(desktop.start()).rejects.toThrow(/xdotool.*cannot open display/);
    expect(desktop.isRunning()).toBe(false);
    await desktop.start();
    expect(desktop.isRunning()).toBe(true);
    expect(fake.calls).toHaveLength(2);
  });

  it.each(["", "0 800", "1280 -1", "1280 800 extra", "1.5 800"])("rejects invalid display geometry %j", async (geometry) => {
    const fake = fakeExec(result(geometry));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await expect(desktop.start()).rejects.toThrow(/display geometry/);
    expect(desktop.isRunning()).toBe(false);
  });

  it("captures a screenshot to the default absolute path and reads PNG bytes", async () => {
    const fake = fakeExec(result("1280 800"), result(), result(TEST_PNG));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    expect(await desktop.screenshot()).toEqual(TEST_PNG);
    expect(fake.calls.slice(1)).toEqual([
      { command: "scrot", args: ["--overwrite", "--pointer", "/tmp/omega-screen.png"], options: { env: { DISPLAY: ":99" }, timeoutMs: 20_000 } },
      { command: "cat", args: ["--", "/tmp/omega-screen.png"], options: { env: { DISPLAY: ":99" }, timeoutMs: 20_000 } }
    ]);
  });

  it("treats a configured screenshot path as one argument", async () => {
    const path = "/tmp/screen $(not-a-command); name.png";
    const fake = fakeExec(result("1280 800"), result(), result(TEST_PNG));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec, screenshotPath: path });
    await desktop.start();
    await desktop.screenshot();
    expect(fake.calls[1]?.args).toEqual(["--overwrite", "--pointer", path]);
    expect(fake.calls[2]?.args).toEqual(["--", path]);
  });

  it("rejects non-PNG screenshots without including file bytes in the error", async () => {
    const fake = fakeExec(result("1280 800"), result(), result("private file contents"));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    await expect(desktop.screenshot()).rejects.toThrow(/^the sandbox screenshot was not a PNG$/);
  });

  it("does not read an old screenshot when scrot fails", async () => {
    const fake = fakeExec(result("1280 800"), result("", 1, "capture failed"));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    await expect(desktop.screenshot()).rejects.toThrow(/scrot.*capture failed/);
    expect(fake.calls.map((call) => call.command)).toEqual(["xdotool", "scrot"]);
  });

  const actions: InputAction[] = [
    { type: "click", x: 100, y: 200, button: "left", clicks: 2 },
    { type: "type", text: "--literal $(not-a-command); 'text'\nnext" },
    { type: "key", keys: "CTRL+A" },
    { type: "scroll", x: 40, y: 50, direction: "down", amount: 3 },
    { type: "move", x: 20, y: 30 },
    { type: "drag", from: { x: 10, y: 20 }, to: { x: 50, y: 80 }, button: "right" }
  ];
  it.each(actions)("uses the shared xdotool argv for $type", async (action) => {
    const fake = fakeExec();
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    await desktop.perform(action);
    // + the one pointer read before a pointer action: the point is unknown at boot (this stand-in answers it with nothing, so --sync stays).
    const pointer = action.type !== "type" && action.type !== "key";
    if (pointer) {
      expect(fake.calls[1]).toEqual({
        command: "xdotool", args: ["getmouselocation", "--shell"], options: { env: { DISPLAY: ":99" }, timeoutMs: 20_000 }
      });
    }
    const call = fake.calls[pointer ? 2 : 1];
    expect(call).toBeDefined();
    expect([call?.command, ...(call?.args ?? [])]).toEqual(xdotoolCommand(action));
    expect(call?.options?.env).toEqual({ DISPLAY: ":99" });
  });

  it("budgets long typing using the shared delay unless a timeout is explicit", async () => {
    const text = "a".repeat(2000);
    const fake = fakeExec();
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    await desktop.perform({ type: "type", text });
    expect(fake.calls[1]?.options?.timeoutMs).toBe(text.length * XDOTOOL_TYPE_DELAY_MS + 5_000);
    const limited = new SandboxComputerDesktop({ exec: fake.exec, timeoutMs: 123 });
    await limited.start();
    await limited.perform({ type: "type", text });
    expect(fake.calls[3]?.options?.timeoutMs).toBe(123);
  });

  it("waits without exec and opens only fixed allow-listed apps, their arguments never as script text", async () => {
    const fake = fakeExec();
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    await desktop.perform({ type: "wait", ms: 0 });
    expect(fake.calls).toHaveLength(1);
    expect(desktop.apps).toEqual(["terminal", "editor", "calculator", "clock"]);
    await desktop.perform({ type: "open_app", app: "editor" });
    expect(fake.calls[1]?.command).toBe("sh");
    expect(fake.calls[1]?.args).toEqual(["-c", OPEN_APP_SCRIPT, "omega-open-app", "3000", "xdotool", "xedit"]);
    await expect(desktop.perform({ type: "open_app", app: "toString" })).rejects.toThrow(/not an allowed app/);
    expect(fake.calls).toHaveLength(2);
  });

  it("reads the active title and each visible window title using xdotool argv", async () => {
    const fake = fakeExec(result("1280 800"), result(" Editor \n"), result("11\n22\n33\n"), result(" Editor \n"), result("\n"), result(" Terminal\n"));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    expect(await desktop.activeWindowTitle()).toBe("Editor");
    expect(await desktop.windowTitles()).toEqual(["Editor", "Terminal"]);
    expect(fake.calls.slice(1).map((call) => [call.command, ...call.args])).toEqual([
      ["xdotool", "getactivewindow", "getwindowname"],
      ["xdotool", "search", "--onlyvisible", "--name", "."],
      ["xdotool", "getwindowname", "11"],
      ["xdotool", "getwindowname", "22"],
      ["xdotool", "getwindowname", "33"]
    ]);
    expect(fake.calls.every((call) => call.options?.env?.["DISPLAY"] === ":99")).toBe(true);
  });

  it("returns no titles for successful empty title queries", async () => {
    const fake = fakeExec();
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    expect(await desktop.activeWindowTitle()).toBeUndefined();
    expect(await desktop.windowTitles()).toEqual([]);
    expect(fake.calls).toHaveLength(3);
  });

  it("reads UTF-8 files via argv and writes them with a fixed script, the path, count and digest as arguments and the content on stdin", async () => {
    const path = "/tmp/a 'quoted' $(not-a-command).txt";
    const content = "Hello, 世界\n$(not-a-command)\n";
    const fake = fakeExec(result("1280 800"), result(content), result("", 0, writtenTag(new TextEncoder().encode(content))));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    expect(await desktop.readFile(path)).toBe(content);
    await desktop.writeFile(path, content);
    expect(fake.calls[1]).toEqual({ command: "cat", args: ["--", path], options: { env: { DISPLAY: ":99" }, timeoutMs: 20_000 } });
    const bytes = new TextEncoder().encode(content);
    expect(fake.calls[2]).toEqual({
      command: "sh", args: ["-c", COMPUTER_WRITE_FILE_SCRIPT, "sh", ...writeFileArguments(path, bytes)],
      options: { env: { DISPLAY: ":99" }, timeoutMs: 20_000, stdin: bytes }
    });
    expect(COMPUTER_WRITE_FILE_SCRIPT).not.toContain("not-a-command");
  });

  it.each(["relative.txt", "../relative.txt", "/tmp/../file", "/tmp/nul\0file"])("rejects unsafe file and screenshot paths %j", async (path) => {
    const fake = fakeExec();
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    await expect(desktop.readFile(path)).rejects.toThrow(/paths must be absolute/);
    await expect(desktop.writeFile(path, "content")).rejects.toThrow(/paths must be absolute/);
    expect(() => new SandboxComputerDesktop({ exec: fake.exec, screenshotPath: path })).toThrow(/paths must be absolute/);
    expect(fake.calls).toHaveLength(1);
  });

  it("reports a failed write with one fixed error that holds no stdout, stderr or content", async () => {
    const fake = fakeExec(result("1280 800"), result("private file contents", 17, `permission denied ${"x".repeat(1000)}`));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    const error = await desktop.writeFile("/tmp/file", "private file contents").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ComputerFileTransferError);
    expect((error as ComputerFileTransferError).reason).toBe("failed");
    expect((error as Error).message).toBe("the file write failed");
  });

  it.each([
    { operation: "screenshot capture", command: "scrot" },
    { operation: "screenshot read", command: "cat" },
    { operation: "perform", command: "xdotool" },
    { operation: "writeFile", command: "sh" }
  ])("sanitizes executor rejections during $operation", async ({ operation, command }) => {
    const content = "private file contents";
    const path = "/tmp/private-file.txt";
    const rawError = new Error(`transport failed: ${path} ${content} ${"x".repeat(1000)}`);
    const exec: SandboxExec = async (program, args) => {
      if (program === "xdotool" && args[0] === "getdisplaygeometry") return result("1280 800");
      if (program === command) throw rawError;
      return result();
    };
    const desktop = new SandboxComputerDesktop({ exec, screenshotPath: path });
    await desktop.start();
    const pending = operation === "perform"
      ? desktop.perform({ type: "type", text: content })
      : operation === "writeFile"
        ? desktop.writeFile(path, content)
        : desktop.screenshot();
    const error = await pending.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toBe(operation === "writeFile" ? "the file write failed" : `'${command}' in the sandbox desktop exec failed`);
    expect(message.length).toBeLessThan(100);
    expect(message).not.toContain(content);
    expect(message).not.toContain(path);
    expect(error).not.toBe(rawError);
    expect(error).not.toHaveProperty("cause");
  });

  it("propagates title-query failures instead of silently accepting nonzero exits", async () => {
    const fake = fakeExec(result("1280 800"), result("", 1, "no active window"), result("", 1, "query failed"));
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.start();
    await expect(desktop.activeWindowTitle()).rejects.toThrow(/xdotool.*no active window/);
    await expect(desktop.windowTitles()).rejects.toThrow(/xdotool.*query failed/);
  });

  it("refuses all desktop operations before start and after stop", async () => {
    const fake = fakeExec();
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    for (const stopped of [false, true]) {
      if (stopped) {
        await desktop.start();
        await desktop.stop();
      }
      await expect(desktop.screenshot()).rejects.toThrow(/not running/);
      await expect(desktop.perform({ type: "click", x: 1, y: 2, button: "left", clicks: 1 })).rejects.toThrow(/not running/);
      await expect(desktop.perform({ type: "wait", ms: 0 })).rejects.toThrow(/not running/);
      await expect(desktop.perform({ type: "open_app", app: "editor" })).rejects.toThrow(/not running/);
      await expect(desktop.activeWindowTitle()).rejects.toThrow(/not running/);
      await expect(desktop.windowTitles()).rejects.toThrow(/not running/);
      await expect(desktop.readFile("/tmp/file")).rejects.toThrow(/not running/);
      await expect(desktop.writeFile("/tmp/file", "content")).rejects.toThrow(/not running/);
    }
    expect(fake.calls).toHaveLength(1);
  });

  it("stops idempotently without destroying the caller's sandbox and can restart", async () => {
    const fake = fakeExec();
    const desktop = new SandboxComputerDesktop({ exec: fake.exec });
    await desktop.stop();
    expect(fake.calls).toEqual([]);
    await desktop.start();
    await desktop.stop();
    await desktop.stop();
    expect(desktop.isRunning()).toBe(false);
    expect(fake.calls).toHaveLength(1);
    await desktop.start();
    expect(desktop.isRunning()).toBe(true);
    expect(fake.calls.map((call) => [call.command, ...call.args])).toEqual([
      ["xdotool", "getdisplaygeometry"], ["xdotool", "getdisplaygeometry"]
    ]);
  });

  it("stays stopped when stop overlaps the display probe", async () => {
    let finishProbe: ((value: ExecResult) => void) | undefined;
    const calls: ExecCall[] = [];
    const exec: SandboxExec = (command, args, options) => {
      if (isAppLookup(args)) return Promise.resolve(result());
      calls.push({ command, args, options });
      return new Promise((resolve) => { finishProbe = resolve; });
    };
    const desktop = new SandboxComputerDesktop({ exec });
    const starting = desktop.start();
    const stopping = desktop.stop();
    expect(finishProbe).toBeDefined();
    finishProbe?.(result("1280 800"));
    await Promise.all([starting, stopping]);
    expect(desktop.isRunning()).toBe(false);
    expect(calls).toHaveLength(1);
  });
});
