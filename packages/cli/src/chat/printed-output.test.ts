import type { SandboxCommandResult, SandboxRunCommand, ToolDefinition } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  forgetPrinted,
  keepPrinted,
  runPrinted,
  takeHeard,
  takePrinted,
  withPrintedOutput,
} from "./printed-output.js";

afterEach(forgetPrinted);

const result = (stdout: string): SandboxCommandResult =>
  ({ exitCode: 0, stdout, stderr: "", timedOut: false }) as SandboxCommandResult;
const sandboxRun = (command: SandboxRunCommand): Promise<SandboxCommandResult> => {
  void command.onStdoutChunk?.(`${command.args?.[0]} says one\n`);
  return Promise.resolve(result(`${command.args?.[0]} says one\n${command.args?.[0]} says two\n`));
};
/** A tool that runs its command, looks at something with a second one, and shortens the output. */
const tool = (name = "shell"): ToolDefinition =>
  withPrintedOutput({
    name,
    description: "",
    inputSchema: {},
    execute: async (input: unknown) => {
      const { stdout } = await runPrinted(
        { command: "bash", args: [String((input as { input: string }).input)] },
        sandboxRun,
      );
      await runPrinted({ command: "bash", args: ["a look"] }, sandboxRun);
      return { exitCode: 0, stdout: `${stdout.length} characters`, stderr: "" };
    },
  } as unknown as ToolDefinition);
const call = (one: ToolDefinition, input: string, toolCallId: string) =>
  one.execute({ input }, { toolCallId } as Parameters<ToolDefinition["execute"]>[1]);

describe("what a command of the chat printed", () => {
  it("is that of its own command, once, and heard while it runs", async () => {
    const listener = { hear: vi.fn(), heard: vi.fn(() => "one\ntwo"), end: vi.fn() };
    keepPrinted("a", listener);
    keepPrinted("b");
    const [a, b] = await Promise.all([call(tool(), "first", "a"), call(tool(), "second", "b")]);
    expect(listener.hear.mock.calls).toEqual([["stdout", "first says one\n"]]);
    expect(listener.end).not.toHaveBeenCalled();
    expect(takePrinted("a", a)).toEqual({ stdout: "first says one\nfirst says two\n", stderr: "" });
    expect(listener.end).toHaveBeenCalledOnce();
    expect(takePrinted("b", b)?.stdout).toContain("second says two");
    expect(takePrinted("a", a)).toBeUndefined();
  });

  it("is not kept when nobody asked, for another tool, or when the result was changed on its way", async () => {
    const unasked = await call(tool(), "x", "a");
    expect(takePrinted("a", unasked)).toBeUndefined();
    keepPrinted("b");
    expect(takePrinted("b", await call(tool("file_read"), "x", "b"))).toBeUndefined();
    keepPrinted("c");
    await call(tool(), "x", "c");
    expect(takePrinted("c", { exitCode: 0, stdout: "[withheld]", stderr: "" })).toBeUndefined();
  });

  it("has the number of lines that came when the sandbox kept only a part", async () => {
    keepPrinted("a");
    const long = withPrintedOutput({
      ...tool(),
      execute: async () => {
        const run = async (command: SandboxRunCommand) => {
          for (let n = 0; n < 50; n += 1) void command.onStdoutChunk?.("one\ntwo\n");
          return { ...result("one\n…\ntwo\n"), truncated: true };
        };
        return { stdout: (await runPrinted({ command: "bash" }, run)).stdout, stderr: "" };
      },
    } as unknown as ToolDefinition);
    expect(takePrinted("a", await call(long, "x", "a"))?.lines).toBe(100);
  });

  it("is not there when the command did not run to its end", async () => {
    const listener = { hear: vi.fn(), heard: vi.fn(() => "one\ntwo"), end: vi.fn() };
    keepPrinted("a", listener);
    const broken = withPrintedOutput({
      ...tool(),
      execute: () => runPrinted({ command: "bash" }, () => Promise.reject(new Error("stopped"))),
    } as unknown as ToolDefinition);
    await expect(call(broken, "x", "a")).rejects.toThrow("stopped");
    expect(takePrinted("a", undefined)).toBeUndefined();
    keepPrinted("b", listener);
    forgetPrinted();
    expect(listener.end).toHaveBeenCalledTimes(2);
  });

  it("is what was heard until then when it is stopped, once", () => {
    const listener = { hear: vi.fn(), heard: vi.fn(() => "one\ntwo"), end: vi.fn() };
    keepPrinted("a", listener);
    expect(takeHeard("a")).toBe("one\ntwo");
    expect(listener.end).toHaveBeenCalledOnce();
    expect(takeHeard("a")).toBeUndefined();
  });
});
