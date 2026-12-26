import { describe, expect, it } from "vitest";
import { comesToTheScreen } from "./typing-held.js";

const comes = (
  args: readonly string[],
  more: Partial<Parameters<typeof comesToTheScreen>[0]> = {},
) =>
  comesToTheScreen({
    argv: ["node", "omega", ...args],
    isTerminal: true,
    term: "xterm-256color",
    platform: "linux",
    ...more,
  });

describe("a start that comes to the full screen", () => {
  it("is omega chat with what belongs to a screen", () => {
    for (const args of [["chat"], ["chat", "--continue"], ["chat", "--model", "gpt-5.5"]])
      expect(comes(args), args.join(" ")).toBe(true);
  });

  it("is none that prints lines, answers a script or does something else", () => {
    for (const args of [
      ...[
        ["chat", "--help"],
        ["chat", "--no-tui"],
        ["chat", "-p", "hi"],
        ["chat", "--json"],
      ],
      ...[["chat", "--", "hi"], ["login", "openai"], ["setup"], ["run", "x"]],
    ])
      expect(comes(args), args.join(" ")).toBe(false);
    expect(comes(["chat"], { isTerminal: false })).toBe(false);
    expect(comes(["chat"], { term: "dumb" })).toBe(false);
    expect(comes(["chat"], { platform: "win32" })).toBe(false);
  });
});
