import { afterEach, describe, expect, it, vi } from "vitest";
import { closedTerminalEndsProcess, endOnClosedTerminal } from "./closed-terminal.js";

const failed = (code: string) => Object.assign(new Error(`write ${code}`), { code });

describe("a closed terminal", () => {
  afterEach(() => endOnClosedTerminal(undefined));

  it.each(["EIO", "EBADF"])(
    "ends the program that asked for it when a write fails with %s, and is no crash",
    (code) => {
      const end = vi.fn();
      endOnClosedTerminal(end);
      expect(closedTerminalEndsProcess({ isTTY: true }, failed(code))).toBe(true);
      expect(end).toHaveBeenCalledTimes(1);
    },
  );

  it("stays an error for a file, for another code, and when nobody asked", () => {
    const end = vi.fn();
    expect(closedTerminalEndsProcess({ isTTY: true }, failed("EIO"))).toBe(false);
    endOnClosedTerminal(end);
    expect(closedTerminalEndsProcess({}, failed("EIO"))).toBe(false);
    expect(closedTerminalEndsProcess({ isTTY: true }, failed("EPIPE"))).toBe(false);
    expect(end).not.toHaveBeenCalled();
  });
});
