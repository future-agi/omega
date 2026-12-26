import { describe, expect, it, vi } from "vitest";
import {
  installBrokenPipeHandlers,
  leaveExitToShutdown,
  type ErrorEventStream,
} from "./broken-pipe.js";
import { endOnClosedTerminal } from "./closed-terminal.js";

class FakeStream implements ErrorEventStream {
  private listener: ((error: NodeJS.ErrnoException) => void) | undefined;

  on(event: "error", listener: (error: NodeJS.ErrnoException) => void): void {
    expect(event).toBe("error");
    this.listener = listener;
  }

  emit(error: NodeJS.ErrnoException): void {
    this.listener?.(error);
  }
}

describe("broken pipe handlers", () => {
  it.each(["EPIPE", "EIO"] as const)("quietly exits for %s on stdout and stderr", (code) => {
    const stdout = new FakeStream();
    const stderr = new FakeStream();
    const exits: number[] = [];
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = 7;
      installBrokenPipeHandlers([stdout, stderr], (exitCode) => exits.push(exitCode));
      const error = Object.assign(new Error(code), { code });
      stdout.emit(error);
      stderr.emit(error);
      expect(exits).toEqual([7, 7]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("leaves a closed terminal to the program that finishes its own shutdown for it", () => {
    const terminal = Object.assign(new FakeStream(), { isTTY: true });
    const exits: number[] = [];
    let ended = 0;
    installBrokenPipeHandlers([terminal], (exitCode) => exits.push(exitCode));
    const error = Object.assign(new Error("write EIO"), { code: "EIO" });
    try {
      endOnClosedTerminal(() => (ended += 1));
      terminal.emit(error);
      expect([ended, exits.length]).toEqual([1, 0]);
    } finally {
      endOnClosedTerminal(undefined);
    }
    terminal.emit(error);
    expect([ended, exits.length]).toEqual([1, 1]);
  });

  it("re-throws unrelated stream errors", () => {
    const stream = new FakeStream();
    const error = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    installBrokenPipeHandlers([stream], () => undefined);
    expect(() => stream.emit(error)).toThrow(error);
  });

  it("a closed terminal ends as a hang-up where one is handled, so the reply so far is saved", () => {
    const stream = new FakeStream();
    const exits: number[] = [];
    const hangup = vi.fn();
    installBrokenPipeHandlers([stream], (exitCode) => exits.push(exitCode));
    process.once("SIGHUP", hangup);
    try {
      stream.emit(Object.assign(new Error("EPIPE"), { code: "EPIPE" })); // a closed pipe is no hang-up
      expect(hangup).not.toHaveBeenCalled();
      expect(exits).toHaveLength(1);
      stream.emit(Object.assign(new Error("EIO"), { code: "EIO" }));
      expect(hangup).toHaveBeenCalledTimes(1);
      expect(exits).toHaveLength(1);
    } finally {
      process.off("SIGHUP", hangup);
    }
  });

  it.each([
    ["a closed pipe", false, "EPIPE", 0],
    ["a terminal that is gone", true, "EIO", 129],
  ] as const)(
    "ends a command cut off by %s, or with the failure code it had set",
    (_name, isTTY, code, ends) => {
      const stream = Object.assign(new FakeStream(), { isTTY });
      const exits: number[] = [];
      const saved = process.exitCode;
      try {
        installBrokenPipeHandlers([stream], (exitCode) => exits.push(exitCode));
        for (const own of [undefined, 0, 2]) {
          process.exitCode = own;
          stream.emit(Object.assign(new Error(code), { code }));
        }
      } finally {
        process.exitCode = saved;
      }
      expect(exits).toEqual([ends, ends, 2]);
    },
  );

  it("leaves the exit to a shutdown that is under way", () => {
    const stdout = new FakeStream();
    const exits: number[] = [];
    installBrokenPipeHandlers([stdout], (exitCode) => exits.push(exitCode));
    leaveExitToShutdown();
    stdout.emit(Object.assign(new Error("EIO"), { code: "EIO" }));
    expect(exits).toEqual([]);
  });
});
