import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  disableKeyboardEnhance,
  enableKeyboardEnhance,
  type TtyControlStream,
} from "./terminal-input.js";
import {
  TUI_SUSPEND_FALLBACK_MS,
  shellCanResume,
  suspendTuiToShell,
  type TuiSuspendProcess,
} from "./suspend-to-shell.js";

const output: TtyControlStream & { readonly writes: string[] } = {
  isTTY: true,
  writes: [],
  write(value) {
    this.writes.push(value);
  },
};

afterEach(() => {
  output.writes.length = 0;
  disableKeyboardEnhance(output);
});

describe("suspendTuiToShell", () => {
  it("restores terminal modes and redraws after SIGCONT", () => {
    let onContinue: (() => void) | undefined;
    const signalProcess: TuiSuspendProcess = {
      prependOnceListener: vi.fn((_event, listener) => {
        onContinue = listener;
      }),
      kill: vi.fn(() => true),
      off: vi.fn(),
    };
    const setRawMode = vi.fn();
    const onResume = vi.fn();
    // Make the test match a live TUI, which enabled this terminal mode at mount.
    enableKeyboardEnhance(output);
    output.writes.length = 0;

    expect(
      suspendTuiToShell({
        stdout: output,
        isRawModeSupported: true,
        setRawMode,
        holdFrames: vi.fn(),
        canResume: () => true,
        fullscreen: true,
        mouseEnabled: true,
        onResume,
        process: signalProcess,
      }),
    ).toBe(true);

    expect(setRawMode).toHaveBeenNthCalledWith(1, false);
    // Process id 0 is the caller's whole process group, as a terminal's Ctrl-Z stops it.
    expect(signalProcess.kill).toHaveBeenCalledWith(0, "SIGTSTP");
    expect(output.writes.join("")).toContain("\x1b[?1049l");
    expect(output.writes.join("")).toContain("\x1b[?7h"); // a frame cut in two leaves the wrapping of long lines off
    expect(onResume).not.toHaveBeenCalled();

    onContinue!();
    expect(setRawMode).toHaveBeenNthCalledWith(2, true);
    expect(output.writes.join("")).toContain("\x1b[?1049h");
    expect(output.writes.join("")).toContain("\x1b[?2004h");
    expect(onResume).toHaveBeenCalledTimes(1);

    onContinue!();
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("restores the TUI itself when the stop is dropped and SIGCONT never comes", () => {
    vi.useFakeTimers();
    try {
      const signalProcess: TuiSuspendProcess = {
        prependOnceListener: vi.fn(),
        kill: vi.fn(() => true),
        off: vi.fn(),
      };
      const setRawMode = vi.fn();
      const onResume = vi.fn();
      expect(
        suspendTuiToShell({
          stdout: output,
          isRawModeSupported: true,
          setRawMode,
          holdFrames: vi.fn(),
          canResume: () => true,
          fullscreen: true,
          onResume,
          process: signalProcess,
        }),
      ).toBe(true);
      expect(onResume).not.toHaveBeenCalled();
      vi.advanceTimersByTime(TUI_SUSPEND_FALLBACK_MS);
      expect(signalProcess.off).toHaveBeenCalledWith("SIGCONT", expect.any(Function));
      expect(setRawMode).toHaveBeenLastCalledWith(true);
      expect(output.writes.join("")).toContain("\x1b[?1049h");
      expect(output.writes.join("")).toContain("\x1b[?2004h");
      expect(onResume).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a real resume clears the fallback, so the TUI is restored once", () => {
    vi.useFakeTimers();
    try {
      let onContinue: (() => void) | undefined;
      const signalProcess: TuiSuspendProcess = {
        prependOnceListener: vi.fn((_event, listener) => {
          onContinue = listener;
        }),
        kill: vi.fn(() => true),
        off: vi.fn(),
      };
      const onResume = vi.fn();
      suspendTuiToShell({
        stdout: output,
        isRawModeSupported: true,
        setRawMode: vi.fn(),
        holdFrames: vi.fn(),
        canResume: () => true,
        onResume,
        process: signalProcess,
      });
      onContinue!();
      vi.advanceTimersByTime(TUI_SUSPEND_FALLBACK_MS * 4);
      expect(onResume).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does nothing when raw TTY suspension is unavailable", () => {
    const setRawMode = vi.fn();
    const signalProcess: TuiSuspendProcess = {
      prependOnceListener: vi.fn(),
      kill: vi.fn(() => true),
    };

    expect(
      suspendTuiToShell({
        stdout: { isTTY: false, write: vi.fn() },
        isRawModeSupported: false,
        setRawMode,
        holdFrames: vi.fn(),
        canResume: () => true,
        onResume: vi.fn(),
        process: signalProcess,
      }),
    ).toBe(false);
    expect(setRawMode).not.toHaveBeenCalled();
    expect(signalProcess.kill).not.toHaveBeenCalled();
  });

  it("leaves the terminal and the process alone when no shell can bring the chat back", () => {
    const setRawMode = vi.fn();
    const holdFrames = vi.fn();
    const signalProcess: TuiSuspendProcess = {
      prependOnceListener: vi.fn(),
      kill: vi.fn(() => true),
    };
    expect(
      suspendTuiToShell({
        stdout: output,
        isRawModeSupported: true,
        setRawMode,
        holdFrames,
        canResume: () => false,
        fullscreen: true,
        onResume: vi.fn(),
        process: signalProcess,
      }),
    ).toBe(false);
    expect(output.writes).toEqual([]);
    expect(setRawMode).not.toHaveBeenCalled();
    expect(holdFrames).not.toHaveBeenCalled();
    expect(signalProcess.kill).not.toHaveBeenCalled();
  });
});

// Starts a command as the first process of a new terminal, prints the pid the command reports, waits for stdin to end.
const ON_A_TERMINAL = `
import os, pty, sys
pid, master = pty.fork()
if pid == 0:
  os.execvp(sys.argv[1], sys.argv[1:])
seen = b""
while b";" not in seen:
  seen += os.read(master, 1024)
print(seen.decode().split(";")[0].split()[-1], flush=True)
sys.stdin.read()
os.close(master)
`;

describe.skipIf(process.platform === "win32")("shellCanResume", () => {
  const program = 'echo "$$;"; exec sleep 60';
  it.each([
    [
      "started by a shell with job control",
      ["bash", "-c", `set -m; bash -c '${program}'; true`],
      true,
    ],
    ["started by a shell without job control", ["bash", "-c", `bash -c '${program}'; true`], false],
    ["the terminal's first process", ["bash", "-c", program], false],
  ] as const)(
    "%s",
    async (_name, command, expected) => {
      const terminal = spawn("python3", ["-I", "-c", ON_A_TERMINAL, ...command], {
        stdio: ["pipe", "pipe", "inherit"],
      });
      const exited = once(terminal, "exit");
      try {
        const [line] = (await once(terminal.stdout, "data")) as [Buffer];
        const pid = Number(line.toString());
        expect(pid).toBeGreaterThan(1);
        expect(shellCanResume(pid)).toBe(expected);
      } finally {
        terminal.stdin.end();
        await exited;
      }
    },
    30_000,
  );

  it("a process that is not there", () => {
    expect(shellCanResume(-1)).toBe(false);
  });
});
