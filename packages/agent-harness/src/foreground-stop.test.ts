/** A real terminal with a shell and a script around the program: packages/cli/src/ctrl-z.pty.test.ts. */
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { goOnAfterStop, stopForegroundJob } from "./foreground-stop.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const kill = () => vi.spyOn(process, "kill").mockReturnValue(true);

it("stops only this process where it is not in front of the terminal on standard input", () => {
  const stopped = kill();
  stopForegroundJob(); // a test worker has no terminal there
  expect(stopped.mock.calls).toEqual([[process.pid, "SIGTSTP"]]);
});

function prompt(isRaw = true) {
  const rl = new EventEmitter();
  const input = {
    isRaw,
    setRawMode: vi.fn((mode: boolean) => Object.assign(input, { isRaw: mode })),
  };
  const handlers = { onStop: vi.fn(), onContinue: vi.fn() };
  goOnAfterStop(rl, input as never, handlers);
  return { rl, input, handlers };
}

it("goes on by itself after a Ctrl-Z that the system dropped, with single keys", async () => {
  const stopped = kill();
  const { rl, input, handlers } = prompt();
  rl.emit("SIGTSTP");
  rl.emit("SIGTSTP"); // held down: one stop
  expect(stopped).toHaveBeenCalledOnce();
  expect(handlers.onStop).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(handlers.onContinue.mock.calls).toEqual([[true]]));
  expect(input.isRaw).toBe(true);
  rl.emit("close");
  expect(process.listenerCount("SIGCONT")).toBe(0);
});

it("goes on after a stop from outside, and leaves the terminal alone while another program has it", () => {
  const mine = prompt();
  process.emit("SIGCONT");
  expect(mine.handlers.onContinue.mock.calls).toEqual([[false]]);
  expect(mine.input.setRawMode.mock.calls).toEqual([[false], [true]]);
  mine.rl.emit("close");
  const other = prompt(false);
  process.emit("SIGCONT");
  expect(other.handlers.onContinue).not.toHaveBeenCalled();
  expect(other.input.setRawMode).not.toHaveBeenCalled();
  other.rl.emit("close");
});
