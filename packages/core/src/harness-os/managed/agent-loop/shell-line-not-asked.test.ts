/**
 * `terminal_exec` runs one program and no shell line, unless its surface says so. Nobody is asked about a line that it does
 * not run: the model reads why at once and can send the line to the shell tool. Real loop, real tools, a scripted model.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, Message, ModelProvider, ModelResponse } from "../../../index.js";
import { createCorePersonalTools } from "../../../personal-tools.js";
import type { ManagedToolCallActionBinding } from "../types.js";
import { cleanupRealDrives, realLocalDrive } from "./real-drive.fixture.js";

afterEach(cleanupRealDrives);

const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const terminal = (asks: boolean, lines: "refuse" | "shell" = "refuse") =>
  createCorePersonalTools({
    terminalApproval: { mode: asks ? "always" : "never", reason: "Each command is asked about." },
    terminalExecShellLines: lines,
  }).filter((tool) => tool.name === "terminal_exec");

/** One managed run in which the model sends one command and then says that it is done. A question is answered with yes. */
async function runOf(tenant: string, args: JsonObject, tools: ReturnType<typeof terminal>) {
  const asked: ManagedToolCallActionBinding[] = [];
  const requests: (readonly Message[])[] = [];
  const drive = await realLocalDrive({
    tenant,
    goal: "Do it.",
    requestApproval: async (_step, _index, action) => {
      asked.push(action as ManagedToolCallActionBinding);
      return { status: "approved" };
    },
  });
  const model: ModelProvider = {
    id: "shell-line-scripted",
    supports: ["text"],
    async generate({ messages }) {
      requests.push([...messages]);
      const first = requests.length === 1;
      return {
        content: first ? "" : "Done.",
        usage,
        ...(first ? { toolCalls: [{ id: "c1", name: "terminal_exec", arguments: args }] } : {}),
      } as ModelResponse;
    },
  };
  await drive.run(model, { buildTools: () => tools });
  const told = requests[1]?.find(({ role }) => role === "tool")?.content;
  return { asked, told: String(told) };
}

describe("a managed run whose commands are asked about", { timeout: 60_000 }, () => {
  it.each(["echo a >> b", "a; b"])(
    "asks nobody about `%s`: the model reads why",
    async (command) => {
      const { asked, told } = await runOf("shell-line", { command }, terminal(true));
      expect(asked).toEqual([]);
      expect(told).toContain("does not evaluate shell syntax");
      expect(told).toContain("or run the line with a shell tool");
      expect(told).not.toMatch(/approval/iu);
      // Word for word what a run without questions gives the model.
      expect(told).toBe((await runOf("no-questions", { command }, terminal(false))).told);
    },
  );

  it.each([
    ["a program with arguments in one line", { command: "node --version" }],
    ["a program and its arguments", { command: process.execPath, args: ["--version", ">>", "b"] }],
  ])("asks about %s as before, and it runs after the yes", async (_name, args) => {
    const { asked, told } = await runOf("asked", args, terminal(true));
    expect(asked).toHaveLength(1);
    expect(told).toMatch(/v\d+\.\d+/u);
  });

  it("asks about a shell line where the surface runs it", async () => {
    const { asked } = await runOf("shell", { command: "echo a; echo b" }, terminal(true, "shell"));
    expect(asked).toHaveLength(1);
  });

  it("asks about it where the host puts an execute of its own around the tool, and that one runs", async () => {
    const own = terminal(true).map((tool) => ({
      ...tool,
      execute: async ({ command }: JsonObject) => ({ ranByTheHost: command ?? null }),
    }));
    const { asked, told } = await runOf("own", { command: "echo a; echo b" }, own);
    expect(asked).toHaveLength(1);
    expect(told).toContain('"ranByTheHost":"echo a; echo b"');
  });
});
