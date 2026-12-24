import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutputMaskStream } from "../../output-mask-stream.js";
import { DA1_QUERY, nodeTerminalBackgroundIo, OSC11_QUERY } from "./terminal-background.js";

// A file stands for the terminal, so what reached it can be read.
vi.mock("node:tty", async (original) => ({
  ...(await original<typeof import("node:tty")>()),
  isatty: () => true,
}));

const QUESTION = OSC11_QUERY + DA1_QUERY;

describe("the question for the terminal's background", () => {
  let folder: string;
  let file: string;
  let fd: number;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "omega-terminal-question-"));
    file = path.join(folder, "terminal");
    fd = openSync(file, "w");
  });
  afterEach(() => {
    closeSync(fd);
    rmSync(folder, { recursive: true, force: true });
  });

  /** The chat's stdout: every write goes through the mask, which holds back what can be the start of a key. */
  function maskedStdout(): NodeJS.WriteStream {
    const mask = new OutputMaskStream({
      always: ["c0ffee-made-up-value"],
      triggers: [],
      gated: () => [],
      placeholder: "[hidden]",
    });
    const write = (text: string): boolean => {
      writeSync(fd, mask.push(text));
      return true;
    };
    return { isTTY: true, fd, write } as unknown as NodeJS.WriteStream;
  }

  it("reaches the terminal whole at once, with its last letter", () => {
    const stdin = { isTTY: true } as unknown as NodeJS.ReadStream;
    nodeTerminalBackgroundIo(stdin, maskedStdout()).write(QUESTION);
    expect(readFileSync(file, "latin1")).toBe(QUESTION);
  });

  it("control: the masked stream alone holds the last letter back", () => {
    maskedStdout().write(QUESTION);
    expect(readFileSync(file, "latin1")).toBe(QUESTION.slice(0, -1));
  });
});
